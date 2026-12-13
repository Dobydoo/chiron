r"""One streaming LLM call with protocol-label routing.

The core single-round-trip primitive. Given an OpenAI-compatible streaming
client, optional tool schemas, and a label protocol, this:

* Parses the first chunks for a ``\`\`LABEL\`\``` prefix.
* For *non-final* labels (e.g. ``THINK``, ``TOOL``, ``REPLAN``), streams
  post-label text live to ``stream.thinking`` under the supplied
  ``iter_meta`` — i.e. into a reasoning sub-trace.
* For *final* labels (e.g. ``FINISH``, ``PLAN``, ``SUMMARY``), buffers the
  post-label text and returns it to the caller; the caller decides whether
  to emit it as body content (so a mixed ``FINISH+TOOL`` reply never leaks
  prose into the answer area before the protocol is validated).
* Accumulates ``tool_calls`` deltas. Tool-call presence alone does not choose
  the action label: the formal content stream must still begin with the
  caller's tool label (e.g. ``TOOL``), otherwise the caller's protocol repair
  path handles the missing label.
* When a reasoning model prepends a literal ``<think>...</think>`` block
  *before* the protocol label, that prelude is detected and streamed live
  into the reasoning sub-trace (same routing as the ``THINK`` label).
  Label probing resumes on the content after ``</think>``: if the label
  resolves to an intermediate label (e.g. ``THINK``) the post-label text
  continues into the *same* sub-trace; if it resolves to a final label
  (e.g. ``FINISH``) the post-label text routes to the final-response area
  as usual. The ``<think>``/``</think>`` markers themselves are not emitted
  live, only kept in the accumulated buffer so ``clean_thinking_tags`` can
  strip the block from the returned text.

Returns the resolved label, the accumulated post-label text (with provider
``<think>`` tags stripped), and the parsed tool calls.
"""

from __future__ import annotations

import asyncio
from contextlib import suppress
from dataclasses import dataclass, field
import re
from typing import Any

from chiron.core.trace import merge_trace_metadata
from chiron.runtime.agentic.labels import (
    LABEL_PROBE_MAX_CHARS,
    LABEL_UNKNOWN,
    classify_label,
    strip_label_probe_prefix,
)
from chiron.runtime.agentic.think_stream import InlineThinkFilter
from chiron.runtime.agentic.tool_call_stream import ToolCallAccumulator
from chiron.runtime.agentic.usage import (
    UsageTracker,
    message_content_chars,
    record_streamed_usage,
)
from chiron.runtime.stream_bus import StreamBus
from chiron.services.llm import LLMProviderTransportError, clean_thinking_tags
from chiron.services.llm.multimodal import should_degrade_to_text, strip_image_parts_inplace
from chiron.services.llm.request_compat import (
    is_image_input_unsupported,
    is_stream_options_unsupported,
    is_tool_schema_unsupported,
)


_THINK_OPEN_RE = re.compile(
    r"\A(?:`<\s*think(?:ing)?\b[^>]*>`|<\s*think(?:ing)?\b[^>]*>)",
    re.IGNORECASE,
)
_THINK_CLOSE_RE = re.compile(
    r"(?:`<\s*/\s*think(?:ing)?\s*>`|<\s*/\s*think(?:ing)?\s*>)",
    re.IGNORECASE,
)


_THINK_CLOSE_TAIL_GUARD = 24

_STREAM_IDLE_TIMEOUT_S = 90.0


_USAGE_TRAILER_GRACE_TIMEOUT_S = 1.0


_FINAL_LABEL_IDLE_TIMEOUT_S = 8.0


@dataclass(frozen=True)
class LabeledStepResult:
    """Outcome of a single labeled LLM call."""

    label: str
    text: str
    tool_calls: list[dict[str, Any]] = field(default_factory=list)
    # ``finish_reason`` is authoritative when the provider sends it. Report


    finish_reason: str | None = None


    stream_idle_timeout: bool = False


    reasoning_content: str = ""


    thinking_blocks: tuple[dict[str, Any], ...] = ()


    reasoning_only: bool = False


async def run_labeled_step(
    *,
    client: Any,
    model: str | None,
    messages: list[dict[str, Any]],
    completion_kwargs: dict[str, Any],
    tool_schemas: list[dict[str, Any]] | None,
    allowed_labels: tuple[str, ...],
    final_labels: frozenset[str],
    tool_label: str | None,
    stream: StreamBus,
    source: str,
    stage: str,
    iter_meta: dict[str, Any],
    binding: str | None = None,
    usage: UsageTracker | None = None,
    final_meta: dict[str, Any] | None = None,
    eager_sub_trace: bool = False,
    implicit_think_label: str | None = None,
) -> LabeledStepResult:
    """Drive one streaming LLM call under the label protocol.

    ``final_meta`` opts the post-label stream into **live body streaming**:
    when set, every chunk that resolves under a label in ``final_labels``
    is emitted as a :py:meth:`StreamBus.content` event using ``final_meta``
    (with ``trace_kind="llm_chunk"``), so the chat bubble fills up
    chunk-by-chunk instead of appearing in one shot at the end. When
    ``final_meta`` is ``None`` (chat's existing behavior), final-label
    text is buffered and the caller emits it after protocol validation.

    ``eager_sub_trace=True`` opens the iteration's sub-trace card before
    the LLM stream begins, so the trace panel renders a "running" indicator
    immediately instead of after the first chunk arrives. This closes the
    visual gap during the time-to-first-token of each call (often 0.5–3s
    of network + model warm-up). Lazy default keeps chat's existing
    behavior — its cards only open when there is actual reasoning text to
    show, avoiding empty "Reasoning…" cards for direct FINISH replies.

    ``implicit_think_label`` is kept for API compatibility with older
    callers, but is intentionally ignored. Reasoning traces from
    ``reasoning_content`` or inline ``<think>`` are trace data, not loop
    actions; the formal content stream must still provide the protocol label.
    """
    kwargs: dict[str, Any] = {
        "model": model,
        "messages": messages,
        "stream": True,
        **completion_kwargs,
    }
    auto_stream_options_added = False
    if usage is not None and "stream_options" not in kwargs:
        kwargs["stream_options"] = {"include_usage": True}
        auto_stream_options_added = True
    if tool_schemas:
        kwargs["tools"] = tool_schemas
        kwargs["tool_choice"] = "auto"

    label: str | None = None
    label_buf = ""
    in_prelude_think = False


    prelude_tail = ""


    saw_pre_label_think = False


    never_labelled = False
    sub_trace_opened = False
    content_acc: list[str] = []


    post_label_think = InlineThinkFilter()
    final_content_seen = False
    tc_acc = ToolCallAccumulator()

    reasoning_acc: list[str] = []
    thinking_blocks: list[dict[str, Any]] = []
    usage_seen: Any = None
    output_chars_seen = 0
    finish_reason_seen: str | None = None
    usage_trailer_waited = False
    stream_idle_timeout = False

    async def _open_sub_trace() -> None:
        nonlocal sub_trace_opened
        if sub_trace_opened:
            return
        await stream.progress(
            iter_meta.get("label", ""),
            source=source,
            stage=stage,
            metadata=merge_trace_metadata(
                iter_meta,
                {"trace_kind": "call_status", "call_state": "running"},
            ),
        )
        sub_trace_opened = True

    async def _emit_final_segments(segments: list[tuple[str, str]]) -> None:
        """Route a final-label fragment, keeping inline reasoning out of it.

        Streamed as content, a post-label ``<think>`` block put the model's
        private deliberation into the reply — and ``clean_thinking_tags`` then
        removed it from the returned text, so it reached the reader live and
        existed nowhere afterwards. Sending it to the same reasoning sub-trace
        the pre-label prelude uses keeps the reply clean and the reasoning
        inspectable.
        """
        for kind, segment in segments:
            if not segment:
                continue
            if kind == "thinking":
                await _open_sub_trace()
                await stream.thinking(
                    segment,
                    source=source,
                    stage=stage,
                    metadata=merge_trace_metadata(iter_meta, {"trace_kind": "llm_chunk"}),
                )
                continue
            await stream.content(
                segment,
                source=source,
                stage=stage,
                metadata=merge_trace_metadata(final_meta, {"trace_kind": "llm_chunk"}),
            )

    async def _emit_text(text: str) -> None:
        """Route post-label fragments.

        * Final-label text: buffered. If ``final_meta`` was supplied, the
          fragment is *also* emitted live as a ``content`` event so the chat
          bubble streams chunk-by-chunk (call_kind ``llm_final_response``),
          with any inline ``<think>`` block split off to the reasoning trace.
        * Non-final labels: streamed into the reasoning sub-trace.
        """
        nonlocal output_chars_seen, final_content_seen
        if not text:
            return
        output_chars_seen += len(text)
        content_acc.append(text)
        if label in final_labels:


            final_content_seen = bool(clean_thinking_tags("".join(content_acc), binding, model))
            if final_meta is not None:
                await _emit_final_segments(post_label_think.feed(text))
            return
        await _open_sub_trace()
        await stream.thinking(
            text,
            source=source,
            stage=stage,
            metadata=merge_trace_metadata(iter_meta, {"trace_kind": "llm_chunk"}),
        )

    async def _emit_prelude_content(text: str) -> None:
        """Stream pre-label ``<think>`` body content into the reasoning
        sub-trace, identical to the routing used for the non-final ``THINK``
        label so a real ``THINK`` label that follows naturally merges into
        the same trace. The raw text is also retained in ``content_acc`` so
        :func:`clean_thinking_tags` can strip the entire prelude block from
        the returned text at the end.
        """
        nonlocal output_chars_seen
        if not text:
            return
        output_chars_seen += len(text)
        content_acc.append(text)
        await _open_sub_trace()
        await stream.thinking(
            text,
            source=source,
            stage=stage,
            metadata=merge_trace_metadata(iter_meta, {"trace_kind": "llm_chunk"}),
        )

    async def _emit_prelude_marker(tag_text: str) -> None:
        """Stream a ``<think>``/``</think>`` marker live into the reasoning
        sub-trace AND record it in ``content_acc``.

        The marker is visible in the trace UI (so users see the actual
        ``<think>...</think>`` structure the model emitted) and the
        accumulated buffer keeps the literal tag so downstream consumers
        — including the implicit-``THINK`` resolution path — can preserve
        or strip the prelude block as needed.
        """
        nonlocal output_chars_seen
        if not tag_text:
            return
        output_chars_seen += len(tag_text)
        content_acc.append(tag_text)
        await _open_sub_trace()
        await stream.thinking(
            tag_text,
            source=source,
            stage=stage,
            metadata=merge_trace_metadata(iter_meta, {"trace_kind": "llm_chunk"}),
        )

    async def _close_prelude_artificially() -> None:
        """Force-end an in-progress ``<think>`` prelude (used when tool
        calls arrive mid-prelude or the stream ends with no close tag).
        Flushes any held-back tail to the live sub-trace and emits a
        synthesized ``</think>`` marker so both the trace and the
        accumulated buffer reflect a clean close."""
        nonlocal in_prelude_think, prelude_tail
        if prelude_tail:
            await _emit_prelude_content(prelude_tail)
            prelude_tail = ""
        await _emit_prelude_marker("</think>")
        in_prelude_think = False

    async def _drain_prelude_or_close() -> None:
        """While ``in_prelude_think`` is set, scan ``prelude_tail`` for a
        ``</think>`` close tag. If found, emit the content before the tag
        live, emit the close marker live, and move whatever follows the
        tag into ``label_buf`` so label probing resumes. If not found,
        emit as much of the tail as we can while keeping a small guard
        window so a close tag split across chunks is still detectable
        next time."""
        nonlocal in_prelude_think, prelude_tail, label_buf
        close_m = _THINK_CLOSE_RE.search(prelude_tail)
        if close_m is None:
            if len(prelude_tail) > _THINK_CLOSE_TAIL_GUARD:
                split = len(prelude_tail) - _THINK_CLOSE_TAIL_GUARD
                safe = prelude_tail[:split]
                prelude_tail = prelude_tail[split:]
                await _emit_prelude_content(safe)
            return
        before = prelude_tail[: close_m.start()]
        if before:
            await _emit_prelude_content(before)
        await _emit_prelude_marker(close_m.group(0))
        in_prelude_think = False
        label_buf = prelude_tail[close_m.end() :]
        prelude_tail = ""

    async def _ingest_pre_label(text: str) -> None:
        """Drive the pre-label state machine for one streamed chunk.

        Handles, in a single chunk if the data permits: continuing an open
        ``<think>`` prelude, entering a new prelude when the buffer opens
        with ``<think>``, closing a prelude on ``</think>``, resolving the
        protocol label, and the probe-overflow fallback.
        """
        nonlocal label, label_buf, in_prelude_think, prelude_tail
        nonlocal saw_pre_label_think

        if in_prelude_think:
            prelude_tail += text
        elif text:
            label_buf += text


        while True:
            if in_prelude_think:
                await _drain_prelude_or_close()
                if in_prelude_think:
                    return


            stripped = strip_label_probe_prefix(label_buf)
            open_m = _THINK_OPEN_RE.match(stripped)
            if open_m:
                leading_len = len(label_buf) - len(stripped)
                if leading_len:


                    content_acc.append(label_buf[:leading_len])
                in_prelude_think = True
                saw_pre_label_think = True
                prelude_tail = stripped[open_m.end() :]
                label_buf = ""


                await _emit_prelude_marker(open_m.group(0))
                continue

            parsed = classify_label(label_buf, allowed_labels=allowed_labels)
            if parsed is not None:
                label, after_label = parsed
                label_buf = ""
                await _emit_text(after_label)
                return

            if len(label_buf) > LABEL_PROBE_MAX_CHARS:


                label = LABEL_UNKNOWN
                flushed = label_buf
                label_buf = ""
                await _emit_text(flushed)
                return

            return

    if eager_sub_trace:


        await _open_sub_trace()

    async def _create_response_stream() -> Any:
        try:
            return await client.chat.completions.create(**kwargs)
        except Exception as exc:
            if auto_stream_options_added and is_stream_options_unsupported(exc):
                retry_kwargs = dict(kwargs)
                retry_kwargs.pop("stream_options", None)
                return await client.chat.completions.create(**retry_kwargs)
            if tool_schemas and is_tool_schema_unsupported(exc):
                await stream.progress(
                    "Provider rejected native tool schemas; retrying without tools.",
                    source=source,
                    stage=stage,
                    metadata=merge_trace_metadata(
                        iter_meta,
                        {"trace_kind": "warning", "tool_schema_fallback": True},
                    ),
                )
                retry_kwargs = dict(kwargs)
                retry_kwargs.pop("tools", None)
                retry_kwargs.pop("tool_choice", None)
                return await client.chat.completions.create(**retry_kwargs)


            if is_image_input_unsupported(exc) and should_degrade_to_text(
                binding, model, kwargs.get("messages") or []
            ):
                strip_image_parts_inplace(kwargs["messages"])
                await stream.progress(
                    "Model does not support image input; retrying without images.",
                    source=source,
                    stage=stage,
                    metadata=merge_trace_metadata(
                        iter_meta,
                        {"trace_kind": "warning", "image_fallback": True},
                    ),
                )
                return await client.chat.completions.create(**kwargs)
            raise

    try:
        response_stream = await asyncio.wait_for(
            _create_response_stream(), timeout=_STREAM_IDLE_TIMEOUT_S
        )
    except asyncio.TimeoutError:
        raise LLMProviderTransportError("The model provider connection timed out.") from None
    try:
        stream_iter = response_stream.__aiter__()
        while True:
            timeout = _STREAM_IDLE_TIMEOUT_S
            if finish_reason_seen:
                if usage is not None and usage_seen is None and not usage_trailer_waited:
                    timeout = _USAGE_TRAILER_GRACE_TIMEOUT_S
                    usage_trailer_waited = True
                else:
                    break
            elif label in final_labels and final_content_seen:
                timeout = _FINAL_LABEL_IDLE_TIMEOUT_S
            try:
                chunk = await asyncio.wait_for(stream_iter.__anext__(), timeout=timeout)
            except StopAsyncIteration:
                break
            except asyncio.TimeoutError:


                if finish_reason_seen or (label in final_labels and final_content_seen):
                    if not finish_reason_seen:
                        stream_idle_timeout = True
                    break
                raise LLMProviderTransportError("The model provider stream timed out.") from None
            if getattr(chunk, "usage", None):
                usage_seen = chunk.usage
            choices = getattr(chunk, "choices", None) or []
            if not choices:
                continue
            choice = choices[0]
            if getattr(choice, "finish_reason", None):
                finish_reason_seen = str(choice.finish_reason)


            provider_fields = getattr(choice, "provider_specific_fields", None)
            if isinstance(provider_fields, dict):
                signed_blocks = provider_fields.get("thinking_blocks")
                if isinstance(signed_blocks, list) and signed_blocks:
                    thinking_blocks = [
                        dict(block) for block in signed_blocks if isinstance(block, dict)
                    ]
            delta = choice.delta
            if delta is None:
                continue


            reasoning_text = getattr(delta, "reasoning_content", None) or getattr(
                delta, "reasoning", None
            )


            if reasoning_text:
                reasoning_acc.append(str(reasoning_text))
            if reasoning_text and label is None:
                output_chars_seen += len(reasoning_text)
                saw_pre_label_think = True
                await _open_sub_trace()
                await stream.thinking(
                    reasoning_text,
                    source=source,
                    stage=stage,
                    metadata=merge_trace_metadata(iter_meta, {"trace_kind": "llm_chunk"}),
                )

            if delta.content:
                text = delta.content
                if label is None:
                    await _ingest_pre_label(text)
                else:
                    await _emit_text(text)

            for tc_delta in getattr(delta, "tool_calls", None) or []:
                output_chars_seen += tc_acc.feed(tc_delta)
    finally:
        close = getattr(response_stream, "close", None)
        if callable(close):
            with suppress(Exception):
                await close()


    if label is None:
        if in_prelude_think:


            await _close_prelude_artificially()
        final_parsed = classify_label(
            label_buf,
            allowed_labels=allowed_labels,
            final=True,
        )
        if final_parsed is not None:
            label, after_label = final_parsed
            label_buf = ""
            await _emit_text(after_label)
        if label is None:
            label = LABEL_UNKNOWN
            never_labelled = True
        if label_buf:
            await _emit_text(label_buf)
            label_buf = ""

    if final_meta is not None:

        await _emit_final_segments(post_label_think.flush())

    record_streamed_usage(
        usage,
        usage_seen,
        input_chars=sum(message_content_chars(message) for message in messages),
        output_chars=output_chars_seen,
    )

    if sub_trace_opened:
        await stream.progress(
            "",
            source=source,
            stage=stage,
            metadata=merge_trace_metadata(
                iter_meta,
                {"trace_kind": "call_status", "call_state": "complete"},
            ),
        )

    text = "".join(content_acc)


    if binding or saw_pre_label_think:
        text = clean_thinking_tags(text, binding, model)


    ordered_tool_calls = tc_acc.collected()
    reasoning_acc_text = "".join(reasoning_acc)
    return LabeledStepResult(
        label=label,
        text=text,
        tool_calls=ordered_tool_calls,
        finish_reason=finish_reason_seen,
        stream_idle_timeout=stream_idle_timeout,
        reasoning_content=reasoning_acc_text,
        thinking_blocks=tuple(thinking_blocks),


        reasoning_only=(
            never_labelled
            and not text
            and not ordered_tool_calls
            and bool(reasoning_acc_text or saw_pre_label_think)
        ),
    )
