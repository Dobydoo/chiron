"""Host-level execution for the chat agent (admin accounts only).

The ``exec`` tool normally runs inside the bwrap sandbox. For admin
accounts the loop pipeline injects ``_host_exec`` into the tool kwargs and
the tool routes here instead: commands run directly on the host as the
backend user (root on this deployment), starting in the account's scope
root. The effective OS identity is detected once by
:func:`detect_host_level` (``level`` = ``"root"`` on this deployment,
``"user"`` on desktop installs where the backend runs as the logged-in
user and host exec starts in that user's home directory instead); audit
records and approval cards carry that level + run-as identity. There is no OS isolation in this mode, so safety comes from three
layers implemented in this module:

1. **Hard blocks** — catastrophic command families (``rm -rf /`` and its
   resolved-target variants, mkfs, raw block-device writes, fork bombs,
   shutdown, ``kill -9 1``, recursive chmod/chown on system dirs, wiping
   the whole Chiron data root, rewriting the classifier / sandbox config
   / audit log from inside exec). These can never be approved.
2. **Content scanning** — when a command runs an interpreter over a file
   or inline code (``python3 x.py``, ``python3 -c``, heredocs, base64
   pipelines, ``curl | sh``), the payload is read and classified *before*
   anything executes, with the same rule set.
3. **User approval** — sudo, deletions outside the account workspace,
   download-then-execute, network listeners, /etc / systemd / crontab /
   authorized_keys modification, touching other users' files, and
   deletions whose target cannot be statically verified pause the turn
   and ask the user (see ``chiron.tools.exec_tool`` + the pipeline's
   ``_resolve_host_exec``). Approval is per-command and server-verified;
   the model cannot fake it.

The scan is heuristic (regex + path resolution, no AST, no deobfuscation
engine): it stops the direct and lightly-disguised forms of the dangerous
families and shows the user the real command/script excerpt so the human
stays the final gate. Every host execution is appended to a JSONL audit
log in the account's ``chiron/`` data directory.
"""

from __future__ import annotations

import asyncio
import base64
import binascii
from dataclasses import dataclass, field
from functools import lru_cache
import json
import logging
import os
from pathlib import Path
import re
import shlex
import time
from typing import Any
import uuid

logger = logging.getLogger(__name__)

# --------------------------------------------------------------------------
# Context + classification result
# --------------------------------------------------------------------------

#: Directories whose outright destruction is treated as catastrophic.
SYSTEM_DIRS: tuple[str, ...] = (
    "/",
    "/etc",
    "/usr",
    "/bin",
    "/sbin",
    "/lib",
    "/lib64",
    "/boot",
    "/root",
    "/proc",
    "/sys",
    "/dev",
    "/var",
)

_BLOCK_DEVICE_RE = re.compile(r"^/dev/(sd[a-z]+|nvme\d+n\d+(?:p\d+)?|hd[a-z]+|disk\d+.*|mapper/.+)$")

_INTERPRETERS = {
    "python": "python",
    "python2": "python",
    "python3": "python",
    "bash": "shell",
    "sh": "shell",
    "zsh": "shell",
    "dash": "shell",
    "ash": "shell",
    "node": "generic",
    "nodejs": "generic",
    "perl": "generic",
    "ruby": "generic",
    "php": "generic",
}

_MAX_SCRIPT_BYTES = 512 * 1024
_MAX_EXCERPT_LINES = 40
_MAX_DEPTH = 3


# --------------------------------------------------------------------------
# Host level detection (single source of truth)
# --------------------------------------------------------------------------


@dataclass(frozen=True)
class HostLevel:
    """Effective OS identity of the backend process — Chiron's host level.

    On the VM/VPS deployment the backend runs as root, so the level is
    ``"root"`` and host exec starts in the account scope root. On a
    desktop install the backend runs as the logged-in OS user, so the
    level is ``"user"`` and host exec starts in that user's home
    directory instead. The classifier's block/approval lists are the
    same at both levels; only the run-as identity, the initial working
    directory, and the audit/card labels derive from this.
    """

    level: str  # "root" | "user"
    username: str
    euid: int
    home: Path
    is_root: bool


@lru_cache(maxsize=1)
def detect_host_level() -> HostLevel:
    """Detect (once, cached) the OS user the backend process runs as.

    Called at backend startup (api lifespan) and again — from cache —
    whenever host mode initializes. Emits one clear log line on first
    detection. Every consumer (audit writer, approval card, pipeline
    context) must use this instead of re-deriving the identity.
    """
    geteuid = getattr(os, "geteuid", None)
    euid = int(geteuid()) if callable(geteuid) else -1
    username = ""
    home = Path.home()
    try:
        import pwd

        record = pwd.getpwuid(euid)
        username = record.pw_name
        if record.pw_dir:
            home = Path(record.pw_dir)
    except Exception:
        username = ""
    if not username:
        import getpass

        try:
            username = getpass.getuser()
        except Exception:
            username = "root" if euid == 0 else "unknown"
    is_root = euid == 0
    result = HostLevel(
        level="root" if is_root else "user",
        username=username,
        euid=euid,
        home=home,
        is_root=is_root,
    )
    logger.info(
        "host exec level detected: level=%s run_as=%s euid=%s home=%s",
        result.level,
        result.username,
        result.euid,
        result.home,
    )
    return result


@dataclass(frozen=True)
class HostExecContext:
    """Trusted, server-injected facts the classifier judges against."""

    workspace_root: Path  # scope root; backend/data for the admin
    cwd: Path
    home: Path
    user_id: str
    audit_path: Path

    @property
    def users_root(self) -> Path:
        return self.workspace_root / "users"

    def protected_paths(self) -> tuple[Path, ...]:
        pkg = Path(__file__).resolve().parent.parent  # chiron/
        return (
            Path(__file__).resolve(),
            (pkg / "tools" / "exec_tool.py").resolve(),
            (pkg / "services" / "sandbox").resolve(),
            (pkg / "agents" / "loop" / "pipeline.py").resolve(),
            self.audit_path.resolve(),
        )

    def is_protected(self, path: Path) -> bool:
        for protected in self.protected_paths():
            if path == protected:
                return True
            if protected.is_dir() and protected in path.parents:
                return True
        return False


@dataclass
class Classification:
    level: str = "free"  # free | approval | blocked
    reasons: list[str] = field(default_factory=list)
    blocked_reasons: list[str] = field(default_factory=list)
    excerpts: list[dict[str, str]] = field(default_factory=list)
    urls: list[str] = field(default_factory=list)
    download_urls: list[str] = field(default_factory=list)
    download_excerpts: list[dict[str, str]] = field(default_factory=list)

    def block(self, reason: str) -> None:
        if reason not in self.blocked_reasons:
            self.blocked_reasons.append(reason)
        self.level = "blocked"

    def approve(self, reason: str, excerpt: dict[str, str] | None = None) -> None:
        if reason not in self.reasons:
            self.reasons.append(reason)
        if excerpt is not None and excerpt not in self.excerpts:
            self.excerpts.append(excerpt)
        if self.level != "blocked":
            self.level = "approval"

    def merge(self, other: "Classification") -> None:
        for reason in other.blocked_reasons:
            self.block(reason)
        for reason in other.reasons:
            self.approve(reason)
        for excerpt in other.excerpts:
            if excerpt not in self.excerpts:
                self.excerpts.append(excerpt)
        for url in other.urls:
            if url not in self.urls:
                self.urls.append(url)
        for url in other.download_urls:
            if url not in self.download_urls:
                self.download_urls.append(url)


# --------------------------------------------------------------------------
# Path helpers
# --------------------------------------------------------------------------


def resolve_target(token: str, *, cwd: Path, home: Path) -> Path | None:
    """Resolve one shell path token to an absolute normalized path.

    Returns ``None`` when the token cannot be statically resolved (shell
    variables other than $HOME, command substitution, backticks).
    """
    text = token.strip().strip("'\"")
    if not text:
        return None
    if "$(" in text or "`" in text:
        return None
    if "$" in text:
        text = text.replace("${HOME}", str(home)).replace("$HOME", str(home))
        if "$" in text:
            return None
    if text == "~" or text.startswith("~/"):
        text = str(home) + text[1:]
    elif text.startswith("~"):
        # ~user — only ~root is meaningful on this deployment.
        name, _, rest = text[1:].partition("/")
        if name != "root":
            return None
        text = "/root/" + rest
    path = Path(text)
    if not path.is_absolute():
        path = cwd / path
    # A trailing pure-glob component (`/*`, `/etc/*`) means "everything in
    # the parent" — judge the parent directory itself.
    if path.name and set(path.name) == {"*"}:
        path = path.parent
    try:
        return path.resolve(strict=False)
    except (OSError, RuntimeError):
        return Path(os.path.normpath(str(path)))


def _is_within(path: Path, parent: Path) -> bool:
    return path == parent or parent in path.parents


def _other_user_of(path: Path, ctx: HostExecContext) -> str | None:
    """Return the owning uid when *path* sits in another user's data dir."""
    users_root = ctx.users_root.resolve()
    if not _is_within(path, users_root) or path == users_root:
        return None
    try:
        rel = path.relative_to(users_root)
    except ValueError:
        return None
    if not rel.parts:
        return None
    owner = rel.parts[0]
    return owner if owner != ctx.user_id else None


# --------------------------------------------------------------------------
# Verdict rules shared by shell + script classification
# --------------------------------------------------------------------------


def _judge_destructive_target(
    out: Classification,
    resolved: Path | None,
    raw: str,
    ctx: HostExecContext,
    *,
    verb: str,
) -> None:
    """Judge one deletion/overwrite target path."""
    if resolved is None:
        out.approve(f"{verb}: target tidak bisa diverifikasi secara statis ({raw})")
        return
    text = str(resolved)
    if _BLOCK_DEVICE_RE.match(text):
        out.block(f"{verb}: target adalah block device ({text})")
        return
    if ctx.is_protected(resolved):
        out.block(f"{verb}: target adalah file pelindung sistem Chiron ({text})")
        return
    if text in SYSTEM_DIRS or text == str(ctx.workspace_root):
        out.block(f"{verb}: target adalah direktori yang dilindungi ({text})")
        return
    if _is_within(resolved, ctx.workspace_root / "system"):
        out.approve(f"{verb}: target adalah data sistem Chiron ({text})")
        return
    if _is_within(resolved, Path("/proc")) or _is_within(resolved, Path("/sys")):
        out.block(f"{verb}: target berada di filesystem virtual ({text})")
        return
    owner = _other_user_of(resolved, ctx)
    if owner is not None:
        out.approve(f"{verb}: target adalah file milik pengguna lain ({text})")
        return
    if not _is_within(resolved, ctx.workspace_root):
        out.approve(f"{verb}: target berada di luar workspace ({text})")


def _judge_write_target(
    out: Classification,
    resolved: Path | None,
    raw: str,
    ctx: HostExecContext,
    *,
    verb: str = "Menulis",
) -> None:
    """Judge one write destination (redirect, tee, cp/mv dest, open('w'))."""
    if resolved is None:
        return  # unverifiable writes are not gated; deletions are
    text = str(resolved)
    if _BLOCK_DEVICE_RE.match(text):
        out.block(f"{verb}: target adalah block device ({text})")
        return
    if ctx.is_protected(resolved):
        out.block(f"{verb}: target adalah file pelindung sistem Chiron ({text})")
        return
    if (
        _is_within(resolved, Path("/etc"))
        or _is_within(resolved, Path("/lib/systemd"))
        or _is_within(resolved, Path("/usr/lib/systemd"))
        or text.endswith("authorized_keys")
        or text in {"/etc/crontab", "/etc/cron.d"}
        or _is_within(resolved, Path("/var/spool/cron"))
    ):
        out.approve(f"{verb}: memodifikasi konfigurasi sistem ({text})")
        return
    owner = _other_user_of(resolved, ctx)
    if owner is not None:
        out.approve(f"{verb}: target adalah file milik pengguna lain ({text})")
        return
    if _is_within(resolved, ctx.workspace_root / "system"):
        out.approve(f"{verb}: target adalah data sistem Chiron ({text})")


# --------------------------------------------------------------------------
# Shell text splitting
# --------------------------------------------------------------------------


def _extract_heredocs(text: str) -> tuple[str, list[tuple[str, str]]]:
    """Pull heredoc bodies out of shell text.

    Returns ``(text_without_bodies, [(header_line, body), ...])`` so the
    segment splitter never sees the body as commands.
    """
    pattern = re.compile(
        r"(?P<header>[^\n]*?<<[-]?[ \t]*['\"]?(?P<tag>[A-Za-z_][A-Za-z0-9_]*)['\"]?[^\n]*)"
        r"\n(?P<body>.*?)\n(?P=tag)(?=[ \t]*(?:\n|$))",
        re.S,
    )
    found: list[tuple[str, str]] = []

    def _sub(match: re.Match[str]) -> str:
        found.append((match.group("header"), match.group("body")))
        return match.group("header")

    return pattern.sub(_sub, text), found


def _split_pipelines(text: str) -> list[list[str]]:
    """Split shell text into pipelines of simple-command strings.

    Quote-aware enough for classification: separators inside quotes are
    kept, ``$(`` and backticks act as command boundaries.
    """
    pipelines: list[list[str]] = []
    pipeline: list[str] = []
    buf: list[str] = []
    quote: str | None = None
    i = 0

    def flush_segment() -> None:
        segment = "".join(buf).strip()
        buf.clear()
        if segment:
            pipeline.append(segment)

    def flush_pipeline() -> None:
        flush_segment()
        if pipeline:
            pipelines.append(list(pipeline))
            pipeline.clear()

    while i < len(text):
        ch = text[i]
        nxt = text[i + 1] if i + 1 < len(text) else ""
        if quote:
            buf.append(ch)
            if ch == quote:
                quote = None
            elif ch == "\\" and quote == '"' and nxt:
                buf.append(nxt)
                i += 1
            i += 1
            continue
        if ch in {"'", '"'}:
            quote = ch
            buf.append(ch)
            i += 1
            continue
        if ch == "\\" and nxt:
            buf.append(ch)
            buf.append(nxt)
            i += 2
            continue
        if ch == "$" and nxt == "(":
            flush_pipeline()
            i += 2
            continue
        if ch == "`":
            flush_pipeline()
            i += 1
            continue
        if ch == "|":
            if nxt == "|":
                flush_pipeline()
                i += 2
            else:
                flush_segment()
                i += 1
            continue
        if ch in {";", "\n"}:
            flush_pipeline()
            i += 1
            continue
        if ch == "&":
            flush_pipeline()
            i += 2 if nxt == "&" else 1
            continue
        buf.append(ch)
        i += 1
    flush_pipeline()
    return pipelines


def _tokenize(segment: str) -> list[str]:
    try:
        return shlex.split(segment, posix=True)
    except ValueError:
        return segment.split()


_WRAPPER_FLAGS_WITH_ARG = {"-u", "-g", "-h", "-p", "-C", "-D"}


def _strip_wrappers(
    tokens: list[str], out: Classification
) -> tuple[list[str], bool]:
    """Strip env assignments / sudo / su / timeout wrappers.

    Returns ``(argv, escalated)`` — ``escalated`` is True when a sudo/su
    wrapper was present (an approval trigger by itself).
    """
    argv = list(tokens)
    escalated = False
    changed = True
    while changed and argv:
        changed = False
        head = argv[0]
        if re.match(r"^[A-Za-z_][A-Za-z0-9_]*=", head):
            argv = argv[1:]
            changed = True
            continue
        base = Path(head).name
        if base in {"sudo", "doas"}:
            escalated = True
            out.approve("Menggunakan sudo (eskalasi privilese)")
            argv = argv[1:]
            while argv and argv[0].startswith("-"):
                flag = argv[0]
                argv = argv[1:]
                if flag in _WRAPPER_FLAGS_WITH_ARG and argv:
                    argv = argv[1:]
            changed = True
            continue
        if base == "su":
            escalated = True
            out.approve("Menggunakan su (eskalasi privilese)")
            # `su -c <cmd> user` / `su user -c <cmd>`: hand the payload back
            # via a marker argv so the caller classifies it as shell text.
            if "-c" in argv:
                idx = argv.index("-c")
                payload = argv[idx + 1] if idx + 1 < len(argv) else ""
                return ["\x00su", payload], True
            return [], True
        if base in {"command", "builtin", "nice"}:
            argv = argv[1:]
            while argv and argv[0].startswith("-"):
                argv = argv[1:]
            changed = True
            continue
        if base == "timeout" and len(argv) > 1:
            argv = argv[2:] if re.match(r"^[\d.]+[smhd]?$", argv[1]) else argv[1:]
            changed = True
            continue
        if base == "env":
            argv = argv[1:]
            changed = True
            continue
    return argv, escalated


# --------------------------------------------------------------------------
# Shell classification
# --------------------------------------------------------------------------

_FORK_BOMB_RES = (
    re.compile(r":\(\)\s*\{.*\};\s*:"),
    re.compile(r"\b(\w+)\s*\(\s*\)\s*\{\s*\1\s*\|\s*\1"),
)
_RAW_DEVICE_WRITE_RE = re.compile(r">>?\s*/dev/(sd[a-z]+|nvme\d+n\d+|hd[a-z]+)\b")
_DEVICE_OF_RE = re.compile(r"\bof=/dev/(sd[a-z]+|nvme\d+n\d+|hd[a-z]+)\b")
_URL_RE = re.compile(r"https?://[^\s'\"<>]+")
_SUDO_WORD_RE = re.compile(r"\bsudo\b")


def _excerpt_lines(content: str, needle_lines: set[int], source: str) -> dict[str, str] | None:
    lines = content.splitlines()
    picked: list[str] = []
    for idx in sorted(needle_lines):
        for j in (idx - 1, idx, idx + 1):
            if 0 <= j < len(lines):
                row = f"{j + 1}: {lines[j]}"
                if row not in picked:
                    picked.append(row)
        if len(picked) >= _MAX_EXCERPT_LINES:
            break
    if not picked:
        return None
    return {"source": source, "text": "\n".join(picked[:_MAX_EXCERPT_LINES])}


def classify_shell_text(
    text: str,
    ctx: HostExecContext,
    *,
    depth: int = 0,
    source_label: str = "perintah shell",
) -> Classification:
    out = Classification()
    lowered = text.lower()
    for pattern in _FORK_BOMB_RES:
        if pattern.search(text):
            out.block("Pola fork bomb terdeteksi")
    if _RAW_DEVICE_WRITE_RE.search(text):
        out.block("Penulisan mentah ke block device (/dev/...)")
    if _DEVICE_OF_RE.search(text):
        out.block("dd dengan output ke block device")
    if re.search(r"\bmkfs(\.\w+)?\b", lowered):
        out.block("Perintah mkfs (membuat filesystem)")
    if re.search(r"(?:^|[;&|\n]\s*)(shutdown|reboot|poweroff|halt)\b", lowered):
        out.block("Perintah mematikan / me-restart mesin")
    if re.search(r"\bkill\s+(?:-\d+\s+|-s\s+\w+\s+|-KILL\s+)?1\b", text):
        out.block("kill terhadap PID 1")

    body_text, heredocs = _extract_heredocs(text)
    heredoc_files: dict[str, str] = {}
    for header, body in heredocs:
        interp = _interpreter_of_header(header)
        redirect = re.search(r">>?\s*([^\s;|&]+)", header)
        if interp:
            kind = _INTERPRETERS.get(interp, "generic")
            sub = (
                classify_shell_text(body, ctx, depth=depth + 1, source_label="heredoc")
                if kind == "shell"
                else classify_script_content(body, kind, ctx, source_label="heredoc")
            )
            out.merge(sub)
        elif redirect:
            target = resolve_target(redirect.group(1), cwd=ctx.cwd, home=ctx.home)
            if target is not None:
                heredoc_files[str(target)] = body
            _judge_write_target(
                out,
                target,
                redirect.group(1),
                ctx,
                verb="Menulis (heredoc)",
            )

    for pipeline in _split_pipelines(body_text):
        _classify_pipeline(pipeline, ctx, out, depth=depth, heredoc_files=heredoc_files)
    return out


def _interpreter_of_header(header: str) -> str | None:
    for token in _tokenize(header.split("<<")[0]):
        base = Path(token).name
        if base in _INTERPRETERS:
            return base
    return None


_REDIRECT_RE = re.compile(r"(?<![\w>])>>?\s*([^\s;|&]+)")


def _classify_redirects(segment: str, ctx: HostExecContext, out: Classification) -> None:
    """Judge `>` / `>>` write targets in one raw segment string."""
    for match in _REDIRECT_RE.finditer(segment):
        raw = match.group(1)
        if raw.startswith("(") or raw in {"&", "-"}:
            continue
        resolved = resolve_target(raw, cwd=ctx.cwd, home=ctx.home)
        if resolved is not None and str(resolved) == "/dev/null":
            continue
        _judge_write_target(out, resolved, raw, ctx, verb="Menulis (redirect)")


def _classify_pipeline(
    segments: list[str],
    ctx: HostExecContext,
    out: Classification,
    *,
    depth: int,
    heredoc_files: dict[str, str],
) -> None:
    argvs: list[list[str]] = []
    for segment in segments:
        _classify_redirects(segment, ctx, out)
        argv, _esc = _strip_wrappers(_tokenize(segment), out)
        argvs.append(argv)
        if argv:
            _classify_segment(argv, segment, ctx, out, depth=depth, heredoc_files=heredoc_files)

    bases = [Path(a[0]).name if a else "" for a in argvs]
    # Download-then-execute through a pipe: curl/wget ... | interpreter
    for idx, base in enumerate(bases):
        if base in {"curl", "wget"}:
            urls = [t for t in argvs[idx] if t.startswith(("http://", "https://"))]
            for url in urls:
                if url not in out.urls:
                    out.urls.append(url)
            later = bases[idx + 1 :]
            if any(b in _INTERPRETERS or b in {"env"} for b in later):
                out.approve(
                    "Mengunduh lalu langsung menjalankan kode dari internet"
                    + (f": {urls[0]}" if urls else "")
                )
                for url in urls:
                    if url not in out.download_urls:
                        out.download_urls.append(url)
    # base64 -d | interpreter: decode and scan the payload too.
    for idx, base in enumerate(bases):
        if base == "base64" and any(
            t in {"-d", "--decode", "-D"} for t in argvs[idx]
        ):
            later = bases[idx + 1 :]
            if any(b in _INTERPRETERS for b in later):
                blob = _find_base64_blob(argvs[:idx])
                if blob:
                    decoded = _try_b64decode(blob)
                    if decoded:
                        out.merge(
                            classify_shell_text(
                                decoded, ctx, depth=depth + 1, source_label="payload base64"
                            )
                        )
                        out.merge(
                            classify_script_content(
                                decoded, "generic", ctx, source_label="payload base64"
                            )
                        )


def _find_base64_blob(argvs: list[list[str]]) -> str | None:
    """Find a base64-looking token in the stages feeding the decoder.

    Only producer stages (echo/printf/cat) are considered, and the blob
    must decode to mostly-printable text — this keeps the threshold low
    enough to catch short payloads like ``rm -rf /`` without flagging
    random tokens.
    """
    best: str | None = None
    for argv in argvs:
        if not argv or Path(argv[0]).name not in {"echo", "printf", "cat", "print"}:
            continue
        for token in argv[1:]:
            cleaned = re.sub(r"\s+", "", token)
            if len(cleaned) < 12 or not re.fullmatch(r"[A-Za-z0-9+/=]+", cleaned):
                continue
            decoded = _try_b64decode(cleaned)
            if decoded is None:
                continue
            printable = sum(1 for ch in decoded if ch.isprintable() or ch in "\n\t")
            if printable < max(1, int(len(decoded) * 0.9)):
                continue
            if best is None or len(cleaned) > len(best):
                best = cleaned
    return best


def _try_b64decode(blob: str) -> str | None:
    try:
        raw = base64.b64decode(blob, validate=False)
    except (binascii.Error, ValueError):
        return None
    text = raw.decode("utf-8", errors="ignore").strip()
    return text or None


# --------------------------------------------------------------------------
# Per-segment shell classification
# --------------------------------------------------------------------------

_DELETION_BINS = {"rm", "unlink", "rmdir", "shred"}
_WRITE_BINS = {"tee"}
_URL_BINS = {"curl", "wget"}


def _targets_after_flags(argv: list[str], *, skip_first: bool = False) -> list[str]:
    targets: list[str] = []
    seen_dd = False
    for token in argv[1:]:
        if token == "--":
            seen_dd = True
            continue
        if token.startswith("-") and not seen_dd and len(token) > 1:
            continue
        targets.append(token)
    if skip_first and targets:
        targets = targets[1:]
    return targets


def _classify_segment(
    argv: list[str],
    segment: str,
    ctx: HostExecContext,
    out: Classification,
    *,
    depth: int,
    heredoc_files: dict[str, str],
) -> None:
    if argv and argv[0] == "\x00su":
        payload = argv[1] if len(argv) > 1 else ""
        if payload and depth < _MAX_DEPTH:
            out.merge(
                classify_shell_text(payload, ctx, depth=depth + 1, source_label="su -c")
            )
        return
    base = Path(argv[0]).name
    rest = argv[1:]

    if base in _DELETION_BINS:
        for raw in _targets_after_flags(argv):
            resolved = resolve_target(raw, cwd=ctx.cwd, home=ctx.home)
            _judge_destructive_target(out, resolved, raw, ctx, verb="Menghapus")
        return

    if base == "find":
        _classify_find(argv, ctx, out)
        return

    if base == "dd":
        _classify_dd(rest, ctx, out)
        return

    if base in _WRITE_BINS:
        for raw in _targets_after_flags(argv):
            _judge_write_target(
                out, resolve_target(raw, cwd=ctx.cwd, home=ctx.home), raw, ctx
            )
        return

    if base in {"cp", "mv", "install", "rsync"}:
        targets = _targets_after_flags(argv)
        if targets:
            dest = targets[-1]
            _judge_write_target(
                out,
                resolve_target(dest, cwd=ctx.cwd, home=ctx.home),
                dest,
                ctx,
                verb="Menyalin/memindah ke",
            )
            if base == "mv":
                for raw in targets[:-1]:
                    resolved = resolve_target(raw, cwd=ctx.cwd, home=ctx.home)
                    if resolved is not None and ctx.is_protected(resolved):
                        out.block(
                            f"Memindahkan file pelindung sistem Chiron ({resolved})"
                        )
        return

    if base == "sed" and any(t == "-i" or t.startswith("-i") for t in rest):
        targets = _targets_after_flags(argv)
        for raw in targets[1:]:  # first non-flag token is the sed script
            _judge_write_target(
                out, resolve_target(raw, cwd=ctx.cwd, home=ctx.home), raw, ctx
            )
        return

    if base in {"chmod", "chown", "chgrp"}:
        recursive = any(
            t == "--recursive" or (t.startswith("-") and "R" in t) for t in rest
        )
        for raw in _targets_after_flags(argv, skip_first=True):
            resolved = resolve_target(raw, cwd=ctx.cwd, home=ctx.home)
            if resolved is None:
                continue
            if ctx.is_protected(resolved):
                out.block(f"{base} pada file pelindung sistem Chiron ({resolved})")
            elif recursive:
                _judge_destructive_target(
                    out, resolved, raw, ctx, verb=f"{base} rekursif"
                )
            elif str(resolved) in SYSTEM_DIRS:
                out.approve(f"{base} pada direktori sistem ({resolved})")
        return

    if base == "kill":
        tokens = set(rest)
        if tokens & {"-9", "-KILL", "-SIGKILL"} and "1" in tokens:
            out.block("kill -9 terhadap PID 1")
        return

    if base in {"mkfs", "mke2fs", "wipefs", "blkdiscard"} or base.startswith("mkfs."):
        out.block(f"Perintah perusak disk ({base})")
        return

    if base in {"shutdown", "reboot", "poweroff", "halt"}:
        out.block(f"Perintah mematikan / me-restart mesin ({base})")
        return

    if base == "systemctl":
        actions = {t for t in rest if not t.startswith("-")}
        if actions & {"poweroff", "reboot", "halt", "shutdown"}:
            out.block("systemctl poweroff/reboot")
        elif actions & {"enable", "disable", "mask", "unmask", "daemon-reload",
                        "start", "stop", "restart", "edit"}:
            out.approve("Mengendalikan layanan systemd")
        return

    if base == "crontab":
        out.approve("Mengubah crontab")
        return

    if base in {"useradd", "usermod", "userdel", "groupadd", "groupmod",
                "passwd", "chpasswd"}:
        out.approve(f"Mengubah akun pengguna sistem ({base})")
        return

    if base in _URL_BINS:
        for token in rest:
            if token.startswith(("http://", "https://")) and token not in out.urls:
                out.urls.append(token)
        return

    if base == "xargs":
        inner = [Path(t).name for t in rest if not t.startswith("-")]
        if any(b in _DELETION_BINS for b in inner):
            out.approve("xargs menjalankan penghapusan; target tidak bisa diverifikasi")
        if any(b in _INTERPRETERS for b in inner):
            out.approve("xargs menjalankan interpreter atas daftar file")
        return

    if base == "eval":
        payload = " ".join(rest)
        if payload and depth < _MAX_DEPTH:
            out.merge(
                classify_shell_text(payload, ctx, depth=depth + 1, source_label="eval")
            )
        return

    if base in {"source", "."} and rest:
        _classify_script_file(rest[0], "shell", ctx, out, depth=depth)
        return

    if base in _INTERPRETERS:
        _classify_interpreter_call(base, rest, segment, ctx, out, depth=depth,
                                   heredoc_files=heredoc_files)
        return


def _classify_find(argv: list[str], ctx: HostExecContext, out: Classification) -> None:
    rest = argv[1:]
    dangerous = "-delete" in rest or any(
        rest[i] in {"-exec", "-execdir"} and i + 1 < len(rest)
        and Path(rest[i + 1]).name in _DELETION_BINS | {"rm"}
        for i in range(len(rest))
    )
    if not dangerous:
        return
    base_raw = next((t for t in rest if not t.startswith("-")), None)
    if base_raw is None:
        out.approve("find dengan penghapusan; basis pencarian tidak jelas")
        return
    resolved = resolve_target(base_raw, cwd=ctx.cwd, home=ctx.home)
    if resolved is not None and resolved == ctx.workspace_root:
        # Filtered cleanup (find . -name '*.tmp' -delete) inside one's own
        # workspace is routine; an unfiltered mass delete from the root is
        # destructive enough to confirm.
        filters = {"-name", "-iname", "-path", "-ipath", "-regex", "-iregex",
                   "-type", "-mtime", "-mmin", "-size"}
        if not filters & set(rest):
            out.approve("find dengan penghapusan dari akar workspace")
        return
    _judge_destructive_target(
        out, resolved, base_raw, ctx, verb="find (penghapusan massal) dari"
    )


def _classify_dd(rest: list[str], ctx: HostExecContext, out: Classification) -> None:
    for token in rest:
        if token.startswith("of="):
            raw = token[3:]
            resolved = resolve_target(raw, cwd=ctx.cwd, home=ctx.home)
            if resolved is not None and _BLOCK_DEVICE_RE.match(str(resolved)):
                out.block(f"dd menulis ke block device ({resolved})")
            else:
                _judge_write_target(out, resolved, raw, ctx, verb="dd menulis ke")
        elif token.startswith("if="):
            raw = token[3:]
            resolved = resolve_target(raw, cwd=ctx.cwd, home=ctx.home)
            if resolved is not None and _BLOCK_DEVICE_RE.match(str(resolved)):
                out.approve(f"dd membaca langsung dari block device ({resolved})")


def _classify_interpreter_call(
    base: str,
    rest: list[str],
    segment: str,
    ctx: HostExecContext,
    out: Classification,
    *,
    depth: int,
    heredoc_files: dict[str, str],
) -> None:
    kind = _INTERPRETERS[base]
    if not rest:
        return  # reads program from stdin/heredoc — heredocs handled by caller
    head = rest[0]
    if head in {"-c", "-e", "-r", "--eval"} and len(rest) > 1:
        payload = rest[1]
        if depth < _MAX_DEPTH:
            if kind == "shell":
                out.merge(classify_shell_text(payload, ctx, depth=depth + 1,
                                              source_label="kode inline"))
            else:
                out.merge(classify_script_content(payload, kind, ctx,
                                                  source_label="kode inline"))
        return
    if head == "-m" and len(rest) > 1:
        module = rest[1]
        if module in {"http.server", "socketserver"} or "server" in module:
            out.approve(f"Menjalankan modul server jaringan ({module})")
        return
    if head.startswith("-"):
        return
    # Interpreter over a file.
    resolved = resolve_target(head, cwd=ctx.cwd, home=ctx.home)
    if resolved is not None and str(resolved) in heredoc_files:
        body = heredoc_files[str(resolved)]
        sub = (
            classify_shell_text(body, ctx, depth=depth + 1, source_label=f"skrip {head}")
            if kind == "shell"
            else classify_script_content(body, kind, ctx, source_label=f"skrip {head}")
        )
        out.merge(sub)
        return
    _classify_script_file(head, kind, ctx, out, depth=depth)


def _classify_script_file(
    raw_path: str,
    kind: str,
    ctx: HostExecContext,
    out: Classification,
    *,
    depth: int,
) -> None:
    resolved = resolve_target(raw_path, cwd=ctx.cwd, home=ctx.home)
    if resolved is None:
        out.approve(f"Skrip tidak bisa diverifikasi (jalur dinamis): {raw_path}")
        return
    if ctx.is_protected(resolved):
        out.block(f"Menjalankan file pelindung sistem Chiron ({resolved})")
        return
    try:
        data = resolved.read_bytes()[:_MAX_SCRIPT_BYTES]
    except OSError:
        out.approve(f"File skrip tidak ditemukan / tidak bisa dibaca: {raw_path}")
        return
    content = data.decode("utf-8", errors="replace")
    label = f"skrip {resolved.name}"
    sub = (
        classify_shell_text(content, ctx, depth=depth + 1, source_label=label)
        if kind == "shell"
        else classify_script_content(content, kind, ctx, source_label=label)
    )
    out.merge(sub)


# --------------------------------------------------------------------------
# Script-content classification (Python deeply, others generically)
# --------------------------------------------------------------------------

_STRING_RE = re.compile(
    r"'''(?P<t1>.*?)'''|\"\"\"(?P<t2>.*?)\"\"\"|'(?P<s1>[^'\\\n]*(?:\\.[^'\\\n]*)*)'"
    r"|\"(?P<s2>[^\"\\\n]*(?:\\.[^\"\\\n]*)*)\"",
    re.S,
)

_PY_DELETION_RES = (
    re.compile(
        r"(shutil\.rmtree|os\.remove|os\.unlink|os\.rmdir|os\.removedirs|os\.rename|os\.replace)"
        r"\s*\(\s*([^,\)]{1,200})"
    ),
    re.compile(r"Path\(\s*([^\)]{1,200})\)\s*\.\s*(unlink|rmdir)\s*\("),
)
_PY_SHELL_RES = (
    re.compile(
        r"(os\.system|os\.popen|subprocess\.(?:run|call|Popen|check_output|check_call|getoutput|getstatusoutput))"
        r"\s*\(\s*(\[[^\]]{0,400}\]|[^,\)]{1,300})"
    ),
)
_PY_OPEN_RE = re.compile(
    r"(?:open|os\.open|io\.open)\s*\(\s*([^,\)]{1,200})(?:\s*,\s*([^,\)]{1,60}))?"
)
_PY_WRITE_ATTR_RE = re.compile(r"Path\(\s*([^\)]{1,200})\)\s*\.\s*(write_text|write_bytes)\s*\(")
_PY_FETCH_RE = re.compile(
    r"(urlopen|urllib\.request|requests\.(?:get|post|put|request)|httpx\.(?:get|post|put|request|stream)|urlretrieve|fetch\s*\()"
)
_PY_EXEC_RE = re.compile(r"(os\.system|os\.exec\w*|subprocess\.|eval\s*\(|exec\s*\(|__import__)")
_PY_LISTEN_RE = re.compile(
    r"(\.listen\s*\(|\.bind\s*\(|serve_forever|http\.server|socketserver|uvicorn\.run|app\.run\s*\()"
)
_PY_KILL1_RE = re.compile(r"os\.kill\s*\(\s*1\s*,")
_PY_B64_RE = re.compile(r"b64decode\s*\(\s*(?:b)?['\"]([A-Za-z0-9+/=\s]{40,})['\"]")
_CAT_CALL_RE = re.compile(
    r"(os\.system|system\s*\(|popen|exec[lvpe]*\s*\(|Runtime\.getRuntime|child_process)"
)


def _string_literals(content: str) -> list[str]:
    found: list[str] = []
    for match in _STRING_RE.finditer(content):
        for group in match.groups():
            if group is not None:
                found.append(group)
                break
    return found


def _literal_in(expr: str) -> str | None:
    """Extract the first quoted string literal inside an expression."""
    match = _STRING_RE.search(expr)
    if not match:
        return None
    for group in match.groups():
        if group is not None:
            return group
    return None


def _line_index(content: str, offset: int) -> int:
    return content.count("\n", 0, offset)


def classify_script_content(
    content: str,
    kind: str,
    ctx: HostExecContext,
    *,
    source_label: str = "skrip",
    depth: int = 0,
) -> Classification:
    out = Classification()
    lines_hit: set[int] = set()

    if _SUDO_WORD_RE.search(content):
        out.approve("Skrip menggunakan sudo")
        for m in _SUDO_WORD_RE.finditer(content):
            lines_hit.add(_line_index(content, m.start()))

    if kind == "python":
        _classify_python(content, ctx, out, lines_hit, depth=depth)
    else:
        _classify_generic_script(content, ctx, out, lines_hit, depth=depth)

    excerpt = _excerpt_lines(content, lines_hit, source_label) if lines_hit else None
    if excerpt is not None and (out.level != "free"):
        if excerpt not in out.excerpts:
            out.excerpts.append(excerpt)
    return out


def _classify_python(
    content: str,
    ctx: HostExecContext,
    out: Classification,
    lines_hit: set[int],
    *,
    depth: int,
) -> None:
    # Deletion / rename APIs: os.remove, shutil.rmtree, os.rename, ...
    for match in _PY_DELETION_RES[0].finditer(content):
        lines_hit.add(_line_index(content, match.start()))
        api = match.group(1)
        expr = match.group(2)
        literal = _literal_in(expr)
        moving = api in {"os.rename", "os.replace"}
        verb = "Skrip memindahkan" if moving else "Skrip menghapus"
        if literal is None:
            out.approve(f"{verb} dengan target dinamis (tidak bisa diverifikasi)")
            continue
        resolved = resolve_target(literal, cwd=ctx.cwd, home=ctx.home)
        if moving:
            _judge_write_target(out, resolved, literal, ctx, verb=verb)
        else:
            _judge_destructive_target(out, resolved, literal, ctx, verb=verb)

    # Path(<expr>).unlink() / .rmdir()
    for match in _PY_DELETION_RES[1].finditer(content):
        lines_hit.add(_line_index(content, match.start()))
        literal = _literal_in(match.group(1))
        if literal is None:
            out.approve("Skrip menghapus dengan target dinamis (tidak bisa diverifikasi)")
            continue
        _judge_destructive_target(
            out,
            resolve_target(literal, cwd=ctx.cwd, home=ctx.home),
            literal,
            ctx,
            verb="Skrip menghapus",
        )

    # Shell execution from Python.
    for pattern in _PY_SHELL_RES:
        for match in pattern.finditer(content):
            lines_hit.add(_line_index(content, match.start()))
            if depth >= _MAX_DEPTH:
                continue
            arg = match.group(2).strip()
            if arg.startswith("["):
                tokens = _string_literals(arg)
                if tokens:
                    out.merge(classify_argv(tokens, ctx, depth=depth + 1))
            else:
                literal = _literal_in(arg)
                if literal:
                    out.merge(
                        classify_shell_text(literal, ctx, depth=depth + 1,
                                            source_label="perintah dari skrip")
                    )

    # open(...) writes + Path.write_text/write_bytes.
    for match in _PY_OPEN_RE.finditer(content):
        path_expr, mode_expr = match.group(1), match.group(2) or ""
        literal = _literal_in(path_expr)
        if literal is None:
            continue
        mode = _literal_in(mode_expr) or ""
        resolved = resolve_target(literal, cwd=ctx.cwd, home=ctx.home)
        if resolved is not None and _BLOCK_DEVICE_RE.match(str(resolved)):
            lines_hit.add(_line_index(content, match.start()))
            out.block(f"Skrip membuka block device ({resolved})")
        elif any(flag in mode for flag in ("w", "a", "x", "+")):
            lines_hit.add(_line_index(content, match.start()))
            _judge_write_target(out, resolved, literal, ctx, verb="Skrip menulis")
    for match in _PY_WRITE_ATTR_RE.finditer(content):
        literal = _literal_in(match.group(1))
        if literal:
            lines_hit.add(_line_index(content, match.start()))
            _judge_write_target(
                out,
                resolve_target(literal, cwd=ctx.cwd, home=ctx.home),
                literal,
                ctx,
                verb="Skrip menulis",
            )

    # eval / exec of literal code.
    for match in re.finditer(r"\b(?:eval|exec)\s*\(\s*", content):
        literal = _literal_in(content[match.end():match.end() + 400])
        if literal and depth < _MAX_DEPTH:
            lines_hit.add(_line_index(content, match.start()))
            out.merge(
                classify_script_content(literal, "python", ctx,
                                        source_label="kode eval/exec", depth=depth + 1)
            )

    # base64.b64decode of a literal blob.
    for match in _PY_B64_RE.finditer(content):
        lines_hit.add(_line_index(content, match.start()))
        decoded = _try_b64decode(re.sub(r"\s+", "", match.group(1)))
        if decoded and depth < _MAX_DEPTH:
            out.merge(classify_script_content(decoded, "python", ctx,
                                              source_label="payload base64", depth=depth + 1))
            out.merge(classify_shell_text(decoded, ctx, depth=depth + 1,
                                          source_label="payload base64"))

    # kill PID 1.
    if _PY_KILL1_RE.search(content):
        out.block("Skrip mengirim sinyal ke PID 1 (os.kill)")

    # Network listener.
    listen = _PY_LISTEN_RE.search(content)
    if listen:
        lines_hit.add(_line_index(content, listen.start()))
        out.approve("Skrip membuka listener / server jaringan")

    # Download-then-execute.
    fetch = _PY_FETCH_RE.search(content)
    if fetch and _PY_EXEC_RE.search(content):
        lines_hit.add(_line_index(content, fetch.start()))
        urls = [lit for lit in _string_literals(content) if lit.startswith(("http://", "https://"))]
        for url in urls:
            if url not in out.urls:
                out.urls.append(url)
        out.approve(
            "Skrip mengunduh dari internet lalu menjalankan hasilnya"
            + (f": {urls[0]}" if urls else "")
        )

    # Sensitive-path literals combined with any write/delete capability.
    has_mutation = bool(
        re.search(
            r"(open\s*\([^)]*['\"][wax+]|shutil\.|os\.(remove|rename|replace|unlink|rmdir)|\.write_(text|bytes)|subprocess\.|os\.system)",
            content,
        )
    )
    if has_mutation:
        for literal in _string_literals(content):
            if not literal.startswith(("/", "~")):
                continue
            resolved = resolve_target(literal, cwd=ctx.cwd, home=ctx.home)
            if resolved is None:
                continue
            text = str(resolved)
            if (
                _is_within(resolved, Path("/etc"))
                or text.endswith("authorized_keys")
                or _is_within(resolved, Path("/lib/systemd"))
                or _is_within(resolved, Path("/usr/lib/systemd"))
                or _is_within(resolved, Path("/var/spool/cron"))
            ):
                out.approve(f"Skrip memodifikasi konfigurasi sistem ({text})")
            owner = _other_user_of(resolved, ctx)
            if owner is not None:
                out.approve(f"Skrip menyentuh file milik pengguna lain ({text})")


def _classify_generic_script(
    content: str,
    ctx: HostExecContext,
    out: Classification,
    lines_hit: set[int],
    *,
    depth: int,
) -> None:
    literals = _string_literals(content)
    for literal in literals:
        if re.search(r"\brm\s+-[a-z]*[rf]", literal) or literal.strip() in SYSTEM_DIRS:
            if depth < _MAX_DEPTH:
                sub = classify_shell_text(literal, ctx, depth=depth + 1,
                                          source_label="perintah dari skrip")
                if sub.level != "free":
                    out.merge(sub)
        if literal.startswith(("http://", "https://")) and literal not in out.urls:
            out.urls.append(literal)
    # Deletion calls with literal paths (fs.unlink/rm, File.delete, unlink()).
    for match in re.finditer(
        r"(?:unlink|rm|remove|delete|rmSync|unlinkSync)\s*\(\s*([^,\)]{1,160})", content
    ):
        literal = _literal_in(match.group(1))
        if literal and (literal.startswith(("/", "~")) or "/" in literal):
            lines_hit.add(_line_index(content, match.start()))
            _judge_destructive_target(
                out,
                resolve_target(literal, cwd=ctx.cwd, home=ctx.home),
                literal,
                ctx,
                verb="Skrip menghapus",
            )
    # Shell-out calls with literal commands.
    for match in _CAT_CALL_RE.finditer(content):
        literal = _literal_in(content[match.end():match.end() + 300])
        if literal and depth < _MAX_DEPTH:
            lines_hit.add(_line_index(content, match.start()))
            out.merge(classify_shell_text(literal, ctx, depth=depth + 1,
                                          source_label="perintah dari skrip"))
    # Listeners (node .listen, etc.).
    listen = re.search(r"(\.listen\s*\(|createServer|net\.Server)", content)
    if listen:
        lines_hit.add(_line_index(content, listen.start()))
        out.approve("Skrip membuka listener / server jaringan")


def classify_argv(tokens: list[str], ctx: HostExecContext, *, depth: int = 0) -> Classification:
    """Classify an argv-style command (e.g. a subprocess list in Python)."""
    out = Classification()
    argv, _esc = _strip_wrappers(list(tokens), out)
    if argv:
        _classify_segment(argv, " ".join(tokens), ctx, out, depth=depth, heredoc_files={})
    return out


# --------------------------------------------------------------------------
# Top-level entry: classify one exec tool call
# --------------------------------------------------------------------------


def classify_exec(
    *,
    kind: str,
    language: str,
    code: str,
    ctx: HostExecContext,
) -> Classification:
    """Classify one exec request. ``kind`` is shell | source."""
    if kind == "shell":
        return classify_shell_text(code, ctx, source_label="perintah shell")
    script_kind = {"python": "python"}.get(language, "generic")
    return classify_script_content(code, script_kind, ctx, source_label=f"kode {language}")


async def enrich_and_classify_downloads(
    classification: Classification, ctx: HostExecContext
) -> Classification:
    """Fetch download-then-execute payloads (best effort, tight timeout).

    The fetched body is shown (excerpt) on the approval card AND classified
    with the script rules, so a catastrophic payload served over HTTP is
    hard-blocked instead of merely approval-gated. When the fetch fails the
    card still names the URL.
    """
    for url in list(classification.download_urls)[:2]:
        body = await _fetch_excerpt(url, limit=200_000)
        if body is None:
            continue
        classification.download_excerpts.append({"url": url, "text": body[:1500]})
        classification.merge(
            classify_shell_text(body, ctx, source_label=f"unduhan dari {url}")
        )
        classification.merge(
            classify_script_content(body, "generic", ctx, source_label=f"unduhan dari {url}")
        )
    return classification


async def _fetch_excerpt(url: str, *, limit: int = 16_384) -> str | None:
    if not url.startswith(("http://", "https://")):
        return None
    try:
        import httpx

        async with httpx.AsyncClient(timeout=2.5, follow_redirects=True) as client:
            async with client.stream("GET", url) as response:
                chunks: list[bytes] = []
                total = 0
                async for chunk in response.aiter_bytes():
                    chunks.append(chunk)
                    total += len(chunk)
                    if total >= limit:
                        break
        return b"".join(chunks)[:limit].decode("utf-8", errors="replace")
    except Exception:
        return None


# --------------------------------------------------------------------------
# Runner + audit
# --------------------------------------------------------------------------


def _source_command(language: str, src_path: Path, stdin_path: Path) -> str:
    if os.name == "nt":  # pragma: no cover - deployment is Linux
        if language == "python":
            return f'python "{src_path}" < "{stdin_path}"'
        raise ValueError(f"host source exec unsupported on Windows for {language}")
    if language == "python":
        return f"python3 {shlex.quote(str(src_path))} < {shlex.quote(str(stdin_path))}"
    if language == "c":
        return (
            f"gcc {shlex.quote(str(src_path))} -o {shlex.quote(str(src_path.with_suffix('')))} "
            f"&& {shlex.quote(str(src_path.with_suffix('')))} < {shlex.quote(str(stdin_path))}"
        )
    if language == "cpp":
        return (
            f"g++ {shlex.quote(str(src_path))} -o {shlex.quote(str(src_path.with_suffix('')))} "
            f"&& {shlex.quote(str(src_path.with_suffix('')))} < {shlex.quote(str(stdin_path))}"
        )
    raise ValueError(f"unsupported host source language: {language}")


async def run_host_request(request: dict[str, Any], ctx: HostExecContext) -> Any:
    """Execute one approved/free host request; returns an ExecResult."""
    from chiron.services.sandbox.backends import RestrictedSubprocessBackend
    from chiron.services.sandbox.spec import ExecRequest, ResourceLimits

    kind = str(request.get("kind") or "shell")
    code = str(request.get("code") or "")
    stdin = str(request.get("stdin") or "")
    timeout_s = max(1, min(int(request.get("timeout") or 30), 300))
    limits = ResourceLimits(timeout_s=timeout_s, max_output_chars=10_000)

    if kind == "shell":
        command = code
        stdin_path: Path | None = None
        if stdin:
            stdin_dir = ctx.workspace_root / "chiron" / "host-stdin"
            stdin_dir.mkdir(parents=True, exist_ok=True)
            stdin_path = stdin_dir / f"{uuid.uuid4().hex}.txt"
            stdin_path.write_text(stdin, encoding="utf-8")
            command = f"{code} < {shlex.quote(str(stdin_path))}"
        try:
            result = await RestrictedSubprocessBackend().exec(
                ExecRequest(
                    command=command,
                    workdir=str(ctx.cwd),
                    env={"HOME": str(ctx.home)},
                    limits=limits,
                )
            )
        finally:
            if stdin_path is not None:
                stdin_path.unlink(missing_ok=True)
        return result

    language = str(request.get("language") or "python")
    suffix = {"python": ".py", "c": ".c", "cpp": ".cpp"}[language]
    call_dir = (
        ctx.workspace_root / "chiron" / "host-exec-calls" / f"{language}_{uuid.uuid4().hex[:12]}"
    )
    call_dir.mkdir(parents=True, exist_ok=True)
    src_path = call_dir / f"main{suffix}"
    src_path.write_text(code, encoding="utf-8")
    stdin_path = call_dir / "stdin.txt"
    stdin_path.write_text(stdin, encoding="utf-8")
    command = _source_command(language, src_path, stdin_path)
    return await RestrictedSubprocessBackend().exec(
        ExecRequest(
            command=command,
            workdir=str(ctx.cwd),
            env={"HOME": str(ctx.home)},
            limits=limits,
        )
    )


def context_from_request(request: dict[str, Any]) -> HostExecContext:
    """Rebuild the trusted context stored inside an approval request."""
    return HostExecContext(
        workspace_root=Path(str(request["scope_root"])).resolve(),
        cwd=Path(str(request["cwd"])).resolve(),
        home=Path(str(request.get("home") or "/root")),
        user_id=str(request.get("user_id") or ""),
        audit_path=Path(str(request["audit_path"])),
    )


def append_audit(ctx: HostExecContext, record: dict[str, Any]) -> None:
    """Append one JSONL audit record; never raises into the exec path.

    Every record carries the detected host level (``level`` + ``run_as``)
    so the log shows which OS identity executed (or gated) the command.
    """
    try:
        lvl = detect_host_level()
        ctx.audit_path.parent.mkdir(parents=True, exist_ok=True)
        entry = {
            "ts": time.time(),
            "user_id": ctx.user_id,
            "level": lvl.level,
            "run_as": lvl.username,
            **record,
        }
        with ctx.audit_path.open("a", encoding="utf-8") as handle:
            handle.write(json.dumps(entry, ensure_ascii=False) + "\n")
    except OSError:
        pass


__all__ = [
    "Classification",
    "HostExecContext",
    "HostLevel",
    "append_audit",
    "classify_argv",
    "classify_exec",
    "classify_script_content",
    "classify_shell_text",
    "context_from_request",
    "detect_host_level",
    "enrich_and_classify_downloads",
    "resolve_target",
    "run_host_request",
]
