"""Build budgeted conversation history for unified chat sessions."""

from __future__ import annotations

from dataclasses import dataclass, field
import json
import logging
import os
import re
from typing import Any, Awaitable, Callable

from chiron.agents.base_agent import BaseAgent
from chiron.core.stream import StreamEvent, StreamEventType
from chiron.core.trace import build_trace_metadata, merge_trace_metadata, new_call_id
from chiron.services.llm.config import LLMConfig
from chiron.services.llm.context_window import (
    coerce_positive_int,
    resolve_effective_context_window,
)
from chiron.services.llm.image_replay import deduplicate_user_images
from chiron.services.llm.types import StreamOutcome
from chiron.services.prompt import get_prompt_manager
from chiron.services.prompt.language import language_label

from .ask_user_trace import (
    extract_ask_user_clarification_blocks,
    extract_ask_user_clarifications,
)
from .model_history import (
    SUMMARY_SNAPSHOT_NAME,
    history_groups,
    model_turn,
    replay_history,
    summary_snapshot,
)
from .protocol import SessionStoreProtocol
from .provider_response_state import normalize_provider_response_state
from .token_encoding import get_local_encoding

logger = logging.getLogger(__name__)

#: When the summarizer's output lands within this fraction of its hard token
#: cap, assume the provider cut it mid-sentence and trim the partial tail.
TRUNCATION_GUARD_RATIO = 0.95

# Retained-history projection caps. A single host-exec or shell tool result
# can be tens of thousands of characters; replayed verbatim into every later
# turn it single-handedly exhausts the history plan (the 7364-for-5734-token
# failure). The projection below bounds what the *request* retains per tool
# result — the stored conversation is never touched, and the marker says so,
# so the model knows the full output still exists in the stored history.
TOOL_RESULT_CHAR_CAP = 4_000
#: Emergency pass (a single exchange still overflows after group dropping):
#: shrink tool results and message texts hard before giving up.
AGGRESSIVE_TOOL_RESULT_CHAR_CAP = 800
AGGRESSIVE_TEXT_CHAR_CAP = 4_000


def _truncate_middle(text: str, cap: int, what: str) -> str:
    """Keep the head and tail of ``text`` with a plain-language marker."""
    head = max(120, int(cap * 0.7))
    tail = max(80, cap - head - 200)
    if len(text) <= head + tail:
        return text
    omitted = len(text) - head - tail
    marker = (
        f"\n\n[... {omitted} characters of {what} omitted from the retained "
        "conversation history to fit the context budget. The full content "
        "remains in the stored conversation. ...]\n\n"
    )
    return text[:head] + marker + text[-tail:]


def truncate_tool_outputs(
    messages: list[dict[str, Any]],
    tool_cap: int = TOOL_RESULT_CHAR_CAP,
    text_cap: int | None = None,
) -> list[dict[str, Any]]:
    """Bound tool results (and optionally message texts) in a replay list.

    Operates on the replayed projection only — replay output is a fresh
    copy, so stored rows are never mutated. Returns the same list.
    """
    for message in messages:
        content = message.get("content")
        if message.get("role") == "tool":
            if isinstance(content, str) and len(content) > tool_cap:
                message["content"] = _truncate_middle(content, tool_cap, "this tool output")
            elif isinstance(content, list):
                for block in content:
                    if isinstance(block, dict) and isinstance(block.get("text"), str) and len(block["text"]) > tool_cap:
                        block["text"] = _truncate_middle(block["text"], tool_cap, "this tool output")
        elif text_cap is not None and isinstance(content, str) and len(content) > text_cap:
            message["content"] = _truncate_middle(content, text_cap, "this message")
    return messages


def _digest_snippet(text: str, limit: int = 240) -> str:
    cleaned = " ".join((text or "").split())
    return cleaned if len(cleaned) <= limit else cleaned[:limit].rstrip() + "…"


def local_history_digest(rows: list[dict[str, Any]], char_cap: int = 8_000) -> str:
    """A no-LLM digest of whole exchanges, used when the summarizer cannot
    run or a single exchange overflows the plan on its own. Deliberately
    lossy but honest: it says it is a local compaction and that the full
    messages remain stored."""
    lines = [
        "[Earlier conversation compacted locally to fit the context budget. "
        "Full messages remain in the stored conversation.]"
    ]
    for group in history_groups(rows):
        user_text = ""
        assistant_text = ""
        tool_counts: dict[str, int] = {}
        for row in group:
            content = str(row.get("content", "") or "")
            if row.get("role") == "user" and not user_text:
                user_text = content
            if row.get("role") == "assistant":
                if not assistant_text:
                    assistant_text = content
                record = model_turn(row)
                if record is not None:
                    for message in record.get("messages", []):
                        for call in message.get("tool_calls") or []:
                            name = str((call.get("function") or {}).get("name") or "tool")
                            tool_counts[name] = tool_counts.get(name, 0) + 1
        if user_text:
            lines.append(f"User: {_digest_snippet(user_text)}")
        if tool_counts:
            tools = ", ".join(f"{name} ×{count}" for name, count in sorted(tool_counts.items()))
            lines.append(f"Tools used: {tools}")
        if assistant_text:
            lines.append(f"Assistant: {_digest_snippet(assistant_text)}")
    text = "\n".join(lines)
    if len(text) > char_cap:
        text = text[:char_cap].rstrip() + "\n[... digest truncated to fit the context budget ...]"
    return text

# Ratio-only budgets become impractical for models with very large context
# windows: a 1M-token window would otherwise reserve hundreds of thousands of
# tokens for chat history and ask the summarizer for a six-figure response.
# Keep the rolling-summary strategy, but bound its history plan, summary
# output, and raw-rebuild eligibility threshold. The summary ceiling is also
# constrained by the active generation limit when that setting is lower.
MAX_HISTORY_PLAN_TOKENS = 131_072
MAX_SUMMARY_OUTPUT_TOKENS = 16_384
MAX_RAW_REBUILD_TOKENS = 131_072

logger = logging.getLogger(__name__)


# Planning allowance per image, not provider-reported usage. Counting encoded
# image bytes as text can exhaust the entire history budget on one screenshot.
# Reserve nonzero headroom for vision while keeping it independent of PNG/JPEG
# compression and URL length. Apply request projection before counting so only
# images retained in the request consume this allowance; references remain text.
IMAGE_CONTEXT_TOKEN_ESTIMATE = 4096


# The summarizer's scratchpad has to be removed defensively: a custom
# OpenAI-compatible route can emit the model's reasoning inline instead of on a
# separate reasoning channel, and the observed output *began* with the drafting
# monologue under an unclosed tag. ``clean_thinking_tags`` removes an unclosed
# block through end of text, which here would have discarded the entire
# summary, so the tag is only trusted when it is closed.
_CLOSED_THINK_RE = re.compile(
    r"<\s*think(?:ing)?\b[^>]*>.*?<\s*/\s*think(?:ing)?\s*>", re.DOTALL | re.IGNORECASE
)
_OPEN_THINK_RE = re.compile(r"^<\s*think(?:ing)?\b[^>]*>", re.IGNORECASE | re.DOTALL)
_SUMMARY_SECTION_RE = re.compile(r"(?m)^[ \t]{0,3}#{1,6}[ \t]")
_MIN_SALVAGED_CHARS = 200


def sanitize_summary(text: str) -> str:
    """Drop a leaked reasoning scratchpad without ever losing the summary.

    A summary is replayed on every later turn until the next compaction, so
    scratchpad that leaks into it is paid for on every request — and, because
    the scratchpad is written first, it also eats the summarizer's generation
    budget and truncates the real content.
    """
    raw = (text or "").strip()
    if not raw:
        return ""
    cleaned = _CLOSED_THINK_RE.sub("", raw).strip()
    match = _OPEN_THINK_RE.match(cleaned)
    if match is None:
        return cleaned
    body = cleaned[match.end() :]
    # The tag was never closed: cut at the first heading the summarizer was
    # told to emit, and accept the cut only when a real body survives it.
    section = _SUMMARY_SECTION_RE.search(body)
    if section is not None and len(body) - section.start() >= _MIN_SALVAGED_CHARS:
        return body[section.start() :].strip()
    # Unstructured output: drop the marker itself rather than the content.
    return _OPEN_THINK_RE.sub("", cleaned).replace("</think>", "").strip() or raw


def count_tokens(text: str) -> int:
    """Estimate token count with a locally verified tiktoken when available.

    The encoding comes from :func:`token_encoding.get_local_encoding`, which
    never starts a download, never blocks, and only ever hands back a
    ``cl100k_base`` built from locally hash-verified ranks (acquired in the
    background): while that is pending, or with a cold, disabled or corrupt
    cache, this stays on the chars/4 heuristic instead of letting
    ``get_encoding`` hang the event loop on a no-timeout CDN fetch (#2522).
    """
    if not text:
        return 0
    encoding = get_local_encoding()
    if encoding is None:
        return max(1, len(text) // 4)
    try:
        return len(encoding.encode(text))
    except Exception:
        return max(1, len(text) // 4)


def _count_model_context_tokens(value: Any) -> int:
    """Measure a temporary accounting view; never alter the replay payload.

    Keep all text, tool arguments/results and provider replay state in the
    existing serialized-text estimate. Only recognized multimodal image blocks
    use a separate allowance; their encoded bytes/URLs are not language tokens.
    This is a context-planning heuristic, not an exact vision billing counter.
    """
    image_count = 0

    def accounting_view(item: Any) -> Any:
        nonlocal image_count
        if isinstance(item, dict):
            kind = item.get("type")
            is_image = (
                (kind == "image_url" and "image_url" in item)
                or (kind == "input_image" and ("image_url" in item or "file_id" in item))
                or (kind == "image" and "source" in item)
            )
            if is_image:
                image_count += 1
                return {"type": "image"}
            return {key: accounting_view(child) for key, child in item.items()}
        if isinstance(item, list):
            return [accounting_view(child) for child in item]
        return item

    serialized = json.dumps(accounting_view(value), ensure_ascii=False)
    return count_tokens(serialized) + image_count * IMAGE_CONTEXT_TOKEN_ESTIMATE


def _count_projected_model_tokens(replay: list[dict[str, Any]]) -> int:
    projected_tokens = _count_model_context_tokens(deduplicate_user_images(replay))
    if logger.isEnabledFor(logging.DEBUG):
        logger.debug(
            "History budget: raw_replay_tokens=%d projected_replay_tokens=%d",
            _count_model_context_tokens(replay),
            projected_tokens,
        )
    return projected_tokens


def trim_incomplete_tail(text: str) -> str:
    """Drop the trailing partial line from output that hit a hard token cap.

    A summary cut mid-sentence would otherwise be persisted as-is; losing the
    last line is cheaper than carrying a corrupted entry forward.
    """
    lines = text.rstrip().split("\n")
    if len(lines) > 1:
        return "\n".join(lines[:-1]).rstrip()
    return text.rstrip()


def expand_message_context(message: dict[str, Any]) -> list[dict[str, Any]]:
    """Expand one stored row into its true assistant/user chronology."""
    role = str(message.get("role", "user"))
    content = str(message.get("content", "") or "")
    blocks = extract_ask_user_clarification_blocks(message)
    if role != "assistant" or not blocks:
        return [{"role": role, "content": content}] if content.strip() else []

    expanded: list[dict[str, str]] = []
    cursor = 0
    for raw_offset, clarification in blocks:
        offset = min(len(content), max(cursor, raw_offset))
        prefix = content[cursor:offset]
        if prefix.strip():
            expanded.append({"role": "assistant", "content": prefix})
        expanded.append({"role": "user", "content": clarification})
        cursor = offset
    suffix = content[cursor:]
    if suffix.strip():
        expanded.append({"role": "assistant", "content": suffix})
    return expanded


def format_messages_as_transcript(messages: list[dict[str, Any]]) -> str:
    lines: list[str] = []
    role_map = {
        "user": "User",
        "assistant": "Assistant",
        "system": "System",
    }
    for item in messages:
        for expanded in expand_message_context(item):
            content = expanded["content"].strip()
            role = role_map.get(expanded["role"], "User")
            lines.append(f"{role}: {content}")
    return "\n\n".join(lines)


def build_history_text(history: list[dict[str, Any]]) -> str:
    lines: list[str] = []
    for item in history:
        role = str(item.get("role", "user"))
        content = str(item.get("content", "") or "").strip()
        if not content:
            continue
        if role == "system":
            lines.append(f"Conversation summary:\n{content}")
        elif role == "assistant":
            lines.append(f"Assistant: {content}")
        else:
            lines.append(f"User: {content}")
    return "\n\n".join(lines)


def _provider_response_state_tokens(message: dict[str, Any]) -> int:
    metadata = message.get("metadata")
    state = normalize_provider_response_state(
        metadata.get("provider_response_state") if isinstance(metadata, dict) else None
    )
    if state is None:
        return 0
    try:
        serialized = json.dumps(state, ensure_ascii=False, separators=(",", ":"))
    except (TypeError, ValueError):
        serialized = str(state)
    return count_tokens(serialized)


@dataclass
class ContextBuildResult:
    conversation_history: list[dict[str, Any]]
    conversation_summary: str
    context_text: str
    events: list[StreamEvent]
    token_count: int
    budget: int
    model_history: list[dict[str, Any]] | None = None
    previous_model_turn: dict[str, Any] | None = None
    history_sources: dict[str, str] = field(default_factory=dict)


class _ContextSummaryAgent(BaseAgent):
    """Small helper agent for compressing older conversation turns."""

    def __init__(self, language: str = "en") -> None:
        super().__init__(
            module_name="chat",
            agent_name="context_summary_agent",
            language=language,
        )

    async def process(self, *_args, **_kwargs) -> dict[str, Any]:
        raise NotImplementedError


class HistoryBudgetExceeded(ValueError):
    """Retained history cannot fit without cutting a complete exchange."""

    error_code = "history_budget_exceeded"
    retryable = False

    def __init__(self, token_count: int, budget: int) -> None:
        self.token_count = token_count
        self.budget = budget
        super().__init__(
            f"Retained conversation history exceeds its budget ({token_count} estimated tokens "
            f"for a {budget}-token plan). Start a new conversation or shorten the oversized "
            "earlier exchange. Stored messages have been preserved."
        )


class ContextBuilder:
    """Construct history against a bounded plan plus optional summary trace.

    Older whole exchanges can be omitted from the request. If the remaining
    exchange still exceeds the plan, fail explicitly and preserve stored data.
    """

    def __init__(
        self,
        store: SessionStoreProtocol,
        history_budget_ratio: float = 0.35,
        summary_target_ratio: float = 0.40,
    ) -> None:
        self.store = store
        self.history_budget_ratio = history_budget_ratio
        self.summary_target_ratio = summary_target_ratio

    def _effective_context_window(self, llm_config: LLMConfig) -> int:
        return resolve_effective_context_window(
            context_window=getattr(llm_config, "context_window", None),
            model=str(getattr(llm_config, "model", "") or ""),
            max_tokens=getattr(llm_config, "max_tokens", None),
        )

    def _history_budget(self, llm_config: LLMConfig) -> int:
        effective_context_window = self._effective_context_window(llm_config)
        ratio_budget = max(256, int(effective_context_window * self.history_budget_ratio))
        return min(ratio_budget, MAX_HISTORY_PLAN_TOKENS)

    def _summary_budget(self, budget: int, llm_config: LLMConfig | None = None) -> int:
        ratio_budget = max(96, int(budget * self.summary_target_ratio))
        output_cap = MAX_SUMMARY_OUTPUT_TOKENS
        if llm_config is not None:
            generation_limit = coerce_positive_int(getattr(llm_config, "max_tokens", None))
            if generation_limit is not None:
                output_cap = min(output_cap, generation_limit)
        return min(ratio_budget, output_cap)

    def _recent_budget(self, budget: int) -> int:
        # Keep the original ratio-based split independent of the summarizer's
        # output cap. Otherwise lowering that cap expands the verbatim tail and
        # leaves almost no headroom before the next compaction.
        return max(128, int(budget * (1 - self.summary_target_ratio)))

    def _rebuild_source_budget(self, llm_config: LLMConfig) -> int:
        # A raw prefix is eligible for drift-free rebuild up to this threshold;
        # beyond it we degrade to fold-in (existing summary + new turns).
        ratio_budget = max(1024, self._effective_context_window(llm_config) // 2)
        return min(ratio_budget, MAX_RAW_REBUILD_TOKENS)

    def _build_history(self, summary: str, messages: list[dict[str, Any]]) -> list[dict[str, Any]]:
        history: list[dict[str, Any]] = []
        cleaned_summary = summary.strip()
        if cleaned_summary:
            history.append({"role": "system", "content": cleaned_summary})
        for item in messages:
            expanded_start = len(history)
            for expanded in expand_message_context(item):
                if expanded["role"] in {"user", "assistant"}:
                    history.append(expanded)
            if item.get("role") != "assistant":
                continue
            metadata = item.get("metadata")
            provider_state = normalize_provider_response_state(
                metadata.get("provider_response_state") if isinstance(metadata, dict) else None
            )
            if provider_state is None:
                continue
            for expanded in reversed(history[expanded_start:]):
                if expanded.get("role") == "assistant" and expanded.get("content"):
                    expanded["_provider_response_state"] = provider_state
                    break
        return history

    async def _append_event(
        self,
        events: list[StreamEvent],
        event: StreamEvent,
        on_event: Callable[[StreamEvent], Awaitable[None]] | None = None,
    ) -> None:
        events.append(event)
        if on_event is not None:
            await on_event(event)

    def _select_recent_messages(
        self,
        messages: list[dict[str, Any]],
        recent_budget: int,
        route: dict[str, str] | None = None,
    ) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
        groups = history_groups(messages)
        if any(model_turn(row) is not None for row in messages):
            # Rebuild each group once, then find the longest fitting suffix.
            # Images are shared across turns: adding per-group costs overcounts
            # repeats, while replaying every growing tail is quadratic work.
            replay_groups = [
                truncate_tool_outputs(replay_history(group, route=route)) for group in groups
            ]
            start, end = 0, len(groups) - 1
            while start < end:
                middle = (start + end) // 2
                candidate = [message for group in replay_groups[middle:] for message in group]
                if _count_projected_model_tokens(candidate) <= recent_budget:
                    end = middle
                else:
                    start = middle + 1
            # Always retain the newest whole turn, even if it alone overflows.
            cutoff = sum(len(group) for group in groups[:start])
            return messages[:cutoff], messages[cutoff:]

        selected: list[dict[str, Any]] = []
        total = 0
        for group in reversed(groups):
            tokens = 0
            for item in group:
                content = str(item.get("content", "") or "")
                clarification = extract_ask_user_clarifications(item)
                tokens += count_tokens(f"{content}\n{clarification}" if clarification else content)
                tokens += _provider_response_state_tokens(item)
            if selected and total + tokens > recent_budget:
                break
            selected[0:0] = group
            total += tokens
        cutoff = len(messages) - len(selected)
        return messages[:cutoff], selected

    def _model_tokens(
        self,
        messages: list[dict[str, Any]],
        summary: str = "",
        route: dict[str, str] | None = None,
    ) -> int:
        if any(model_turn(row) is not None for row in messages):
            replayed = truncate_tool_outputs(replay_history(messages, route=route))
            tokens = _count_projected_model_tokens(replayed)
            # The answer loop appends the summary as a trailing snapshot, but
            # only when it differs from the revision already replayed with the
            # history. Count what the request will actually carry.
            pending = summary_snapshot(summary)
            previous_summary = next(
                (
                    item.get("content")
                    for item in reversed(replayed)
                    if item.get("_context_snapshot") == SUMMARY_SNAPSHOT_NAME
                ),
                None,
            )
            if pending is not None and previous_summary != pending["content"]:
                tokens += _count_model_context_tokens(pending)
            return tokens
        return count_tokens(build_history_text(self._build_history(summary, messages))) + sum(
            _provider_response_state_tokens(row) for row in messages
        )

    def _check_history_budget(self, token_count: int, budget: int) -> None:
        """Validate the final plan; exact-recall builders can defer until projection."""
        if token_count > budget:
            raise HistoryBudgetExceeded(token_count, budget)

    def _tokens_capped(
        self,
        messages: list[dict[str, Any]],
        summary: str,
        route: dict[str, str] | None,
        tool_cap: int,
        text_cap: int | None,
    ) -> int:
        """Token count of the retained projection under explicit caps.

        Mirrors :meth:`_model_tokens` but with caller-chosen truncation
        caps, so the emergency pass can price exactly what it would send.
        """
        if any(model_turn(row) is not None for row in messages):
            replayed = truncate_tool_outputs(
                replay_history(messages, route=route), tool_cap=tool_cap, text_cap=text_cap
            )
            tokens = _count_projected_model_tokens(replayed)
            pending = summary_snapshot(summary)
            previous_summary = next(
                (
                    item.get("content")
                    for item in reversed(replayed)
                    if item.get("_context_snapshot") == SUMMARY_SNAPSHOT_NAME
                ),
                None,
            )
            if pending is not None and previous_summary != pending["content"]:
                tokens += _count_model_context_tokens(pending)
            return tokens
        return count_tokens(build_history_text(self._build_history(summary, messages))) + sum(
            _provider_response_state_tokens(row) for row in messages
        )

    def _emergency_compact(
        self,
        retained_rows: list[dict[str, Any]],
        summary: str,
        budget: int,
        route: dict[str, str] | None,
    ) -> tuple[list[dict[str, Any]], str, int, int | None, int]:
        """Last-resort compaction before :class:`HistoryBudgetExceeded`.

        Reached only when the normal plan still overflows — in practice a
        single exchange (usually one giant tool result) that group dropping
        cannot split. Step A prices the retained rows under aggressive
        caps; step B replaces them, for this turn only, with a local
        no-LLM digest merged into the summary. Stored messages and the
        summary watermark are never touched here, so nothing is lost —
        the next turn retries the full material. Returns
        ``(rows, summary, tool_cap, text_cap, token_count)``.
        """
        tokens = self._tokens_capped(
            retained_rows,
            summary,
            route,
            AGGRESSIVE_TOOL_RESULT_CHAR_CAP,
            AGGRESSIVE_TEXT_CHAR_CAP,
        )
        if tokens <= budget:
            return (
                retained_rows,
                summary,
                AGGRESSIVE_TOOL_RESULT_CHAR_CAP,
                AGGRESSIVE_TEXT_CHAR_CAP,
                tokens,
            )
        digest = local_history_digest(retained_rows)
        merged = "\n\n".join(part for part in (summary.strip(), digest) if part)
        tokens = self._tokens_capped([], merged, route, TOOL_RESULT_CHAR_CAP, None)
        while tokens > budget and len(merged) > 256:
            merged = merged[: int(len(merged) * 0.7)].rstrip()
            tokens = self._tokens_capped([], merged, route, TOOL_RESULT_CHAR_CAP, None)
        return [], merged, TOOL_RESULT_CHAR_CAP, None, tokens

    async def compact_now(
        self,
        *,
        session_id: str,
        llm_config: LLMConfig,
        language: str = "en",
    ) -> dict[str, Any]:
        """User-invoked compaction behind the budget card's action button.

        Folds every exchange except the newest one into the stored
        summary and advances the watermark, so the next turn starts from
        the compacted plan. Uses the LLM summarizer when it runs; on any
        failure it persists a local digest instead of failing the user.
        Stored messages are never modified or deleted.
        """
        session = await self.store.get_session(session_id)
        if session is None:
            return {"compacted": False, "reason": "session_not_found"}
        messages = await self.store.get_messages_for_context(session_id)
        groups = history_groups(messages)
        if len(groups) <= 1:
            return {"compacted": False, "reason": "nothing_to_compact", "messages": len(messages)}
        fold_rows = [row for group in groups[:-1] for row in group]
        stored_summary = str(session.get("compressed_summary", "") or "").strip()
        budget = self._history_budget(llm_config)
        summary_budget = self._summary_budget(budget, llm_config)

        fold_transcript = format_messages_as_transcript(fold_rows)
        parts: list[str] = []
        if stored_summary and count_tokens(fold_transcript) > self._rebuild_source_budget(llm_config):
            # Too much raw material to rebuild from scratch: fold the
            # existing summary plus only the rows it does not cover yet.
            parts.append(f"Existing summary:\n{stored_summary}")
            mark = session.get("summary_up_to_msg_id", 0) or 0
            mark_index = next(
                (i for i, row in enumerate(messages) if mark and str(row.get("id")) == str(mark)),
                None,
            )
            uncovered = fold_rows
            if mark_index is not None:
                covered_ids = {id(row) for row in messages[: mark_index + 1]}
                uncovered = [row for row in fold_rows if id(row) not in covered_ids]
            rest = format_messages_as_transcript(uncovered)
            if rest:
                parts.append(f"Older turns to fold in:\n{rest}")
        else:
            # Same anti-drift rule as build(): while the raw prefix fits
            # the rebuild budget, summarize from the original messages
            # rather than folding the previous summary into itself.
            parts.append(f"Conversation history to summarize:\n{fold_transcript}")

        method = "llm"
        new_summary = ""
        try:
            new_summary, _events = await self._summarize(
                session_id=session_id,
                language=language,
                source_text="\n\n".join(part for part in parts if part.strip()),
                summary_budget=summary_budget,
            )
            if not new_summary.strip():
                raise RuntimeError("Context summarization returned an empty summary")
        except Exception as exc:
            logger.warning(
                "Manual compaction fell back to a local digest (%s)", type(exc).__name__
            )
            new_summary = local_history_digest(
                fold_rows, char_cap=max(2_000, summary_budget * 4)
            )
            method = "local"
        await self.store.update_summary(
            session_id, new_summary, fold_rows[-1].get("id", 0) or 0
        )
        return {
            "compacted": True,
            "method": method,
            "messages_folded": len(fold_rows),
            "summary_tokens": count_tokens(new_summary),
        }

    async def _summarize(
        self,
        *,
        session_id: str,
        language: str,
        source_text: str,
        summary_budget: int,
        generation_budget: int | None = None,
        on_event: Callable[[StreamEvent], Awaitable[None]] | None = None,
        replay_request: dict[str, Any] | None = None,
    ) -> tuple[str, list[StreamEvent]]:
        events: list[StreamEvent] = []
        if not source_text.strip():
            return "", events

        system_prompt = self._summary_instruction(language)
        agent = _ContextSummaryAgent(language=language)
        trace_meta = build_trace_metadata(
            call_id=new_call_id("context-summary"),
            phase="summarize_context",
            label="Summarize context",
            call_kind="llm_summarization",
            trace_id=session_id,
        )

        async def _trace_bridge(update: dict[str, Any]) -> None:
            if str(update.get("event", "")) != "llm_call":
                return
            state = str(update.get("state", "running"))
            metadata = {
                key: value
                for key, value in update.items()
                if key not in {"event", "state", "response", "chunk"}
            }
            if state == "running":
                await self._append_event(
                    events,
                    StreamEvent(
                        type=StreamEventType.PROGRESS,
                        source="context_builder",
                        stage="summarize_context",
                        content="Compressing conversation history...",
                        metadata=merge_trace_metadata(
                            metadata,
                            {"trace_kind": "call_status", "call_state": "running"},
                        ),
                    ),
                    on_event,
                )
            elif state == "complete":
                response = str(update.get("response", "") or "")
                if response:
                    await self._append_event(
                        events,
                        StreamEvent(
                            type=StreamEventType.CONTENT,
                            source="context_builder",
                            stage="summarize_context",
                            content=response,
                            metadata=merge_trace_metadata(
                                metadata,
                                {"trace_kind": "llm_output"},
                            ),
                        ),
                        on_event,
                    )
                await self._append_event(
                    events,
                    StreamEvent(
                        type=StreamEventType.PROGRESS,
                        source="context_builder",
                        stage="summarize_context",
                        content="",
                        metadata=merge_trace_metadata(
                            metadata,
                            {"trace_kind": "call_status", "call_state": "complete"},
                        ),
                    ),
                    on_event,
                )
            elif state == "error":
                await self._append_event(
                    events,
                    StreamEvent(
                        type=StreamEventType.ERROR,
                        source="context_builder",
                        stage="summarize_context",
                        content=str(update.get("response", "") or "Context summarization failed."),
                        metadata=merge_trace_metadata(metadata, {"call_state": "error"}),
                    ),
                    on_event,
                )

        agent.set_trace_callback(_trace_bridge)
        await self._append_event(
            events,
            StreamEvent(
                type=StreamEventType.STAGE_START,
                source="context_builder",
                stage="summarize_context",
                metadata=trace_meta,
            ),
            on_event,
        )
        # The instruction targets ~80% of the hard cap so the model's own
        # length control — not the max_tokens cut — is the binding limit.
        target_tokens = max(1, int(summary_budget * 0.8))
        # The summary is replayed as a system row on every later turn, so the
        # language it is written in keeps steering the answer long after the
        # turns it condensed have scrolled out. Unstated, a summary of a
        # foreign-language session comes back in the default language and the
        # reply follows it — #1511's drift "after a few rounds".
        user_prompt = (
            f"Update the summary using the material below. "
            f"Keep the total under {target_tokens} tokens.\n\n{source_text}"
        )
        if language.startswith("zh"):
            user_prompt = (
                f"请基于下面的材料更新摘要，总长度不超过 {target_tokens} tokens。\n\n{source_text}"
            )
        try:
            _chunks: list[str] = []
            outcome = StreamOutcome()
            replay_kwargs: dict[str, Any] = {}
            if replay_request is not None:
                # Reuse the conversation's warm prefix; only the instruction
                # is new. Tools are present for cache identity, never executed.
                instruction = (
                    f"{system_prompt}\n\nSummarize the conversation above in at most "
                    f"{target_tokens} tokens. Output only the summary; do not call tools."
                )
                replay_kwargs = {
                    "messages": deduplicate_user_images(
                        [
                            *replay_request["messages"],
                            {"role": "user", "content": instruction},
                        ]
                    ),
                    "tools": replay_request.get("tools"),
                }
            async for _c in agent.stream_llm(
                user_prompt=user_prompt,
                system_prompt=system_prompt,
                max_tokens=generation_budget or summary_budget,
                stage="summarize_context",
                trace_meta=trace_meta,
                outcome=outcome,
                **replay_kwargs,
            ):
                _chunks.append(_c)
            if outcome.finish_reason == "error":
                raise RuntimeError("Context summarization stream failed")
            summary = sanitize_summary("".join(_chunks))
            return self._finalize_summary(summary, summary_budget, outcome), events
        finally:
            await self._append_event(
                events,
                StreamEvent(
                    type=StreamEventType.STAGE_END,
                    source="context_builder",
                    stage="summarize_context",
                    metadata=trace_meta,
                ),
                on_event,
            )

    def _finalize_summary(self, summary: str, summary_budget: int, outcome: StreamOutcome) -> str:
        """Legacy prose summaries can trim a partial final sentence."""
        if count_tokens(summary) >= int(summary_budget * TRUNCATION_GUARD_RATIO):
            return trim_incomplete_tail(summary)
        return summary

    def _summary_instruction(self, language: str) -> str:
        """The summary task's policy, independently of a tutor's large prompt."""
        prompts = get_prompt_manager().load_prompts("chat", "context_summary_agent", language)
        system_prompt = prompts.get("system")
        if not isinstance(system_prompt, str) or not system_prompt.strip():
            raise ValueError("Context summary system prompt is not configured")
        return system_prompt.format(summary_language=language_label(language)).strip()

    async def build(
        self,
        *,
        session_id: str,
        llm_config: LLMConfig,
        language: str = "en",
        on_event: Callable[[StreamEvent], Awaitable[None]] | None = None,
        leaf_message_id: int | None = None,
    ) -> ContextBuildResult:
        session = await self.store.get_session(session_id)
        # When ``leaf_message_id`` is given (edit-branch turn), only the
        # ancestor path of that message is included in context — sibling
        # branches at any depth are excluded.
        messages = await self.store.get_messages_for_context(
            session_id, leaf_message_id=leaf_message_id
        )
        if session is None:
            return ContextBuildResult([], "", "", [], 0, self._history_budget(llm_config))

        budget = self._history_budget(llm_config)
        summary_budget = self._summary_budget(budget, llm_config)
        recent_budget = self._recent_budget(budget)

        stored_summary = str(session.get("compressed_summary", "") or "").strip()
        summary_up_to_msg_id = session.get("summary_up_to_msg_id", 0) or 0
        # Branch guard: the watermark must sit on this turn's ancestor chain.
        # After an edit-branch switch it may point into a sibling branch — the
        # stored summary would then carry content this branch never saw.
        # Discard both and rebuild from this branch's own messages.
        summary_position = next(
            (
                index
                for index, item in enumerate(messages)
                if summary_up_to_msg_id and str(item.get("id")) == str(summary_up_to_msg_id)
            ),
            None,
        )
        if summary_up_to_msg_id and summary_position is None:
            stored_summary = ""
            summary_up_to_msg_id = 0
        unsummarized = (
            messages[summary_position + 1 :] if summary_position is not None else messages
        )

        binding = getattr(llm_config, "binding", None)
        route = (
            {"provider": binding, "model": llm_config.model} if isinstance(binding, str) else None
        )
        if os.getenv("CHIRON_CHAT_ENGINE") == "typescript-native":
            from chiron.runtime.ts_engine.config import compatibility_reason

            if not compatibility_reason(llm_config):
                from .native_history import build_native_history

                return await build_native_history(
                    self,
                    session_id=session_id,
                    llm_config=llm_config,
                    language=language,
                    messages=messages,
                    unsummarized=unsummarized,
                    summary=stored_summary,
                    route=route,
                    on_event=on_event,
                )
        current_history = self._build_history(stored_summary, unsummarized)
        current_tokens = self._model_tokens(unsummarized, stored_summary, route)
        previous_model_turn = next(
            (record for row in reversed(messages) if (record := model_turn(row)) is not None),
            None,
        )
        if current_tokens <= budget:
            return ContextBuildResult(
                conversation_history=current_history,
                conversation_summary=stored_summary,
                context_text=build_history_text(current_history),
                events=[],
                token_count=current_tokens,
                budget=budget,
                model_history=truncate_tool_outputs(
                    replay_history(unsummarized, stored_summary, route)
                ),
                previous_model_turn=previous_model_turn,
            )

        older_unsummarized, recent_messages = self._select_recent_messages(
            unsummarized, recent_budget, route=route
        )
        # Everything not retained verbatim: previously summarized messages
        # plus the older unsummarized turns.
        prefix_messages = messages[: len(messages) - len(recent_messages)]
        prefix_transcript = format_messages_as_transcript(prefix_messages)

        # Anti-drift: while the raw prefix still fits the rebuild budget,
        # re-summarize from the original messages instead of folding the
        # previous summary into itself — summary-of-summary loses detail
        # monotonically. Only beyond that budget degrade to fold-in.
        rebuild_from_raw = bool(prefix_transcript) and count_tokens(
            prefix_transcript
        ) <= self._rebuild_source_budget(llm_config)
        merge_parts: list[str] = []
        if rebuild_from_raw:
            merge_parts.append(f"Conversation history to summarize:\n{prefix_transcript}")
        else:
            if stored_summary:
                merge_parts.append(f"Existing summary:\n{stored_summary}")
            older_transcript = format_messages_as_transcript(older_unsummarized)
            if older_transcript:
                merge_parts.append(f"Older turns to fold in:\n{older_transcript}")
        if not merge_parts and recent_messages:
            merge_parts.append(format_messages_as_transcript(recent_messages))

        summarize_ok = True
        replay_request = None
        if (
            previous_model_turn
            and older_unsummarized
            and isinstance(previous_model_turn.get("system"), str)
        ):
            # The current retained prefix is authoritative once model turns
            # exist; legacy sessions keep their raw-transcript rebuild path.
            replay_request = {
                "messages": [
                    {"role": "system", "content": previous_model_turn["system"]},
                    *[
                        {key: value for key, value in message.items() if key != "_context_snapshot"}
                        for message in replay_history(older_unsummarized, stored_summary, route)
                    ],
                ],
                "tools": previous_model_turn.get("tools"),
                "rows": older_unsummarized,
            }
            pending_summary = summary_snapshot(stored_summary)
            if pending_summary is not None and not any(
                message.get("content") == pending_summary["content"]
                for message in replay_request["messages"]
            ):
                replay_request["messages"].append(
                    {
                        key: value
                        for key, value in pending_summary.items()
                        if key != "_context_snapshot"
                    }
                )
        try:
            self._summary_rows = older_unsummarized
            self._summary_prior = stored_summary
            summary_kwargs: dict[str, Any] = (
                {"replay_request": replay_request} if replay_request else {}
            )
            new_summary, events = await self._summarize(
                session_id=session_id,
                language=language,
                source_text="\n\n".join(part for part in merge_parts if part.strip()),
                summary_budget=summary_budget,
                on_event=on_event,
                **summary_kwargs,
            )
        except Exception as exc:
            summarize_ok = False
            new_summary = ""
            events = []
            # Keep private transcript/provider details out of diagnostics.
            logger.warning(
                "Context condensation failed (%s); bounding recent history without advancing its watermark",
                type(exc).__name__,
            )

        if summarize_ok and new_summary:
            # Advance the watermark only on a successful summarize — never
            # past turns that were not actually folded in.
            up_to_msg_id = summary_up_to_msg_id
            if prefix_messages:
                up_to_msg_id = prefix_messages[-1].get("id", 0) or 0
            await self.store.update_summary(session_id, new_summary, up_to_msg_id)
            stored_summary = new_summary
            retained_rows = recent_messages
        else:
            # Degrade for this turn only: keep the stale summary and as many
            # unsummarized turns as fit; nothing is marked as summarized, so
            # the next turn retries with the full material.
            retained_rows = unsummarized
        retained_groups = history_groups(retained_rows)
        while (
            len(retained_groups) > 1
            and self._model_tokens(retained_rows, stored_summary, route) > budget
        ):
            retained_groups.pop(0)
            retained_rows = [row for group in retained_groups for row in group]
        final_tokens = self._model_tokens(retained_rows, stored_summary, route)
        tool_cap: int = TOOL_RESULT_CHAR_CAP
        text_cap: int | None = None
        try:
            self._check_history_budget(final_tokens, budget)
        except HistoryBudgetExceeded:
            # A single exchange that group dropping cannot split (the
            # classic case: one giant tool result). Compact harder —
            # aggressive caps, then a local digest — before giving up.
            # Only when even that cannot fit does the error reach the
            # user, where the frontend renders it as a friendly card.
            (
                retained_rows,
                stored_summary,
                tool_cap,
                text_cap,
                final_tokens,
            ) = self._emergency_compact(retained_rows, stored_summary, budget, route)
            self._check_history_budget(final_tokens, budget)
        final_history = self._build_history(stored_summary, retained_rows)

        final_text = build_history_text(final_history)
        return ContextBuildResult(
            conversation_history=final_history,
            conversation_summary=stored_summary,
            context_text=final_text,
            events=events,
            token_count=final_tokens,
            budget=budget,
            model_history=truncate_tool_outputs(
                replay_history(retained_rows, stored_summary, route),
                tool_cap=tool_cap,
                text_cap=text_cap,
            ),
            previous_model_turn=previous_model_turn,
        )


__all__ = [
    "ContextBuildResult",
    "ContextBuilder",
    "HistoryBudgetExceeded",
    "TRUNCATION_GUARD_RATIO",
    "build_history_text",
    "count_tokens",
    "format_messages_as_transcript",
    "extract_ask_user_clarifications",
    "local_history_digest",
    "trim_incomplete_tail",
    "truncate_tool_outputs",
]
