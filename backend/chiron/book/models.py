"""
Book Engine data models
=======================

Pydantic models that describe the persistent state of a Book:

- ``BookInputs`` snapshot of the four sources captured at creation.
- ``BookProposal`` LLM-generated proposal (Stage 1 output).
- ``Spine`` / ``Chapter`` chapter tree (Stage 2 output).
- ``Page`` / ``Block`` content units (Stage 3-4 output).
- ``Progress`` user progress + quiz stats (Stage 5).
- ``Book`` aggregate metadata persisted in ``manifest.json``.
"""

from __future__ import annotations

from enum import Enum
import time
from typing import Any
import uuid

from pydantic import BaseModel, ConfigDict, Field


class BookStatus(str, Enum):
    DRAFT = "draft"
    SPINE_READY = "spine_ready"
    COMPILING = "compiling"


    PAUSED = "paused"
    READY = "ready"
    ERROR = "error"
    ARCHIVED = "archived"


class PageStatus(str, Enum):
    PENDING = "pending"
    PLANNING = "planning"
    GENERATING = "generating"
    READY = "ready"
    PARTIAL = "partial"
    ERROR = "error"


class BlockStatus(str, Enum):
    PENDING = "pending"
    GENERATING = "generating"
    READY = "ready"
    ERROR = "error"
    HIDDEN = "hidden"


class BlockType(str, Enum):

    TEXT = "text"
    CALLOUT = "callout"
    QUIZ = "quiz"
    USER_NOTE = "user_note"

    FIGURE = "figure"
    INTERACTIVE = "interactive"
    ANIMATION = "animation"
    CODE = "code"
    TIMELINE = "timeline"
    FLASH_CARDS = "flash_cards"

    DEEP_DIVE = "deep_dive"

    SECTION = "section"
    CONCEPT_GRAPH = "concept_graph"

    DIAGNOSTIC = "diagnostic"
    PRETEST = "pretest"
    RETRIEVAL_PRACTICE = "retrieval_practice"
    ERROR_DIAGNOSIS = "error_diagnosis"
    MODULE_TEST = "module_test"
    PROGRESS_DASHBOARD = "progress_dashboard"


class BookDepth(str, Enum):
    """How much prose the reader wants per chapter.

    Scales the ``target_words`` baked into the Section Architect's templates,
    which were previously fixed — a reference book and a weekend primer got the
    same 3,600 words per chapter.
    """

    BRIEF = "brief"
    STANDARD = "standard"
    DEEP = "deep"


DEPTH_WORD_SCALE: dict[BookDepth, float] = {
    BookDepth.BRIEF: 0.5,
    BookDepth.STANDARD: 1.0,
    BookDepth.DEEP: 1.6,
}


def depth_scale(depth: str | None) -> float:
    """Word-count multiplier for *depth*, tolerant of unknown values."""
    try:
        return DEPTH_WORD_SCALE[BookDepth(str(depth or "standard"))]
    except (ValueError, KeyError):
        return 1.0


class ContentType(str, Enum):
    """Hint that drives Page Planner template selection."""

    THEORY = "theory"
    DERIVATION = "derivation"
    HISTORY = "history"
    PRACTICE = "practice"
    CONCEPT = "concept"
    OVERVIEW = "overview"


def _new_id(prefix: str) -> str:
    return f"{prefix}_{uuid.uuid4().hex[:10]}"


def _now() -> float:
    return time.time()


class NotebookRef(BaseModel):
    """Reference to one notebook with selected record ids."""

    model_config = ConfigDict(extra="ignore")

    notebook_id: str
    record_ids: list[str] = Field(default_factory=list)


class ChatSelection(BaseModel):
    """Reference to one chat session with optional message-id filter.

    ``message_ids`` empty → use all (recent) messages of that session.
    """

    model_config = ConfigDict(extra="ignore")

    session_id: str
    message_ids: list[int] = Field(default_factory=list)


class ChatMessageSnapshot(BaseModel):
    """Lightweight snapshot of a chat message captured at book creation."""

    model_config = ConfigDict(extra="ignore")

    role: str = ""
    content: str = ""
    capability: str = ""
    created_at: float = 0.0


class BookInputs(BaseModel):
    """Four-source input snapshot captured when the book is created."""

    model_config = ConfigDict(extra="ignore")

    source_refs: list[dict[str, Any]] = Field(default_factory=list)
    source_context: str = ""
    user_intent: str = ""
    chat_session_id: str = ""
    chat_selections: list[ChatSelection] = Field(default_factory=list)
    chat_history: list[ChatMessageSnapshot] = Field(default_factory=list)
    notebook_refs: list[NotebookRef] = Field(default_factory=list)
    knowledge_bases: list[str] = Field(default_factory=list)
    question_categories: list[int] = Field(default_factory=list)
    question_entries: list[int] = Field(default_factory=list)
    language: str = "en"
    captured_at: float = Field(default_factory=_now)


class BookProposal(BaseModel):
    """LLM-generated proposal returned at the end of Stage 1 (Ideation)."""

    model_config = ConfigDict(extra="allow")

    title: str = ""
    description: str = ""
    scope: str = ""
    target_level: str = ""
    estimated_chapters: int = 0
    rationale: str = ""


class SourceAnchor(BaseModel):
    """Pointer back to the raw source(s) that anchor a chapter or block."""

    model_config = ConfigDict(extra="ignore")

    kind: str = ""
    kb_name: str = ""
    ref: str = ""
    snippet: str = ""


class Chapter(BaseModel):
    """A chapter in the spine. May be expanded into one or more pages."""

    model_config = ConfigDict(extra="allow")

    id: str = Field(default_factory=lambda: _new_id("ch"))
    title: str = ""
    learning_objectives: list[str] = Field(default_factory=list)
    content_type: ContentType = ContentType.THEORY
    source_anchors: list[SourceAnchor] = Field(default_factory=list)
    prerequisites: list[str] = Field(default_factory=list)
    page_ids: list[str] = Field(default_factory=list)
    summary: str = ""
    order: int = 0


class ConceptNode(BaseModel):
    """One concept in the directed concept graph behind the spine."""

    model_config = ConfigDict(extra="ignore")

    id: str = ""
    label: str = ""
    chapter_id: str = ""
    description: str = ""
    weight: float = 1.0


class ConceptEdge(BaseModel):
    """Directed edge ``from`` → ``to`` in the concept graph."""

    model_config = ConfigDict(extra="ignore")

    src: str = ""
    dst: str = ""
    relation: str = "depends_on"
    rationale: str = ""


class ConceptGraph(BaseModel):
    """Directed graph of concepts that grounds the spine."""

    model_config = ConfigDict(extra="ignore")

    nodes: list[ConceptNode] = Field(default_factory=list)
    edges: list[ConceptEdge] = Field(default_factory=list)

    def node_by_id(self, node_id: str) -> ConceptNode | None:
        for n in self.nodes:
            if n.id == node_id:
                return n
        return None

    def has_edge(self, src: str, dst: str) -> bool:
        return any(e.src == src and e.dst == dst for e in self.edges)


class LearningCaptureStatus(str, Enum):
    """Lifecycle state for one captured reading segment.

    ``captured`` is the first persisted state after user action.
    ``drafted`` is explicit editing or normalization.
    ``pending_confirmation`` enters UI review.
    ``approved`` is user-reviewed and ready for export.
    ``delivered`` means export task is created.
    ``imported`` means export task was imported/acknowledged in MN4.
    ``rejected`` is a terminal, user-declined state.
    """

    CAPTURED = "captured"
    DRAFTED = "drafted"
    PENDING_CONFIRMATION = "pending_confirmation"
    APPROVED = "approved"
    DELIVERED = "delivered"
    IMPORTED = "imported"
    REJECTED = "rejected"


class LearningCapture(BaseModel):
    """One captured reading segment for manual review before MN4 writeback."""

    model_config = ConfigDict(extra="ignore")

    id: str = Field(default_factory=lambda: _new_id("lc"))
    book_id: str
    page_id: str
    block_id: str = ""
    capture_type: str = "selection"
    source_text: str = ""
    context_before: str = ""
    context_after: str = ""
    source_locator: str = ""
    book_title: str = ""
    chapter_title: str = ""
    user_note: str = ""
    content_hash: str = ""
    status: LearningCaptureStatus = LearningCaptureStatus.CAPTURED
    version: int = 1
    rejected_reason: str = ""
    created_at: float = Field(default_factory=_now)
    updated_at: float = Field(default_factory=_now)


class Spine(BaseModel):
    """Full chapter tree of a book."""

    model_config = ConfigDict(extra="allow")

    book_id: str
    chapters: list[Chapter] = Field(default_factory=list)
    version: int = 1
    updated_at: float = Field(default_factory=_now)

    concept_graph: ConceptGraph = Field(default_factory=ConceptGraph)
    exploration_summary: str = ""

    def chapter_by_id(self, chapter_id: str) -> Chapter | None:
        for chapter in self.chapters:
            if chapter.id == chapter_id:
                return chapter
        return None


class SourceChunk(BaseModel):
    """A retrieved chunk that grounds spine / block generation.

    Persisted alongside the book so subsequent stages can reuse retrievals
    without re-hitting the RAG pipeline.
    """

    model_config = ConfigDict(extra="ignore")

    chunk_id: str = ""
    kb_name: str = ""
    source: str = ""
    ref: str = ""
    text: str = ""
    score: float = 0.0
    query: str = ""
    metadata: dict[str, Any] = Field(default_factory=dict)


class ExplorationReport(BaseModel):
    """Structured artefact produced by ``SourceExplorer``.

    Captures the multi-query parallel sweep across the user-provided sources
    (KBs, notebooks, chat selections, question entries…). Down-stream stages
    (SpineSynthesizer, SectionArchitect, BlockGenerators) read from this report
    instead of re-issuing retrievals — making generation deterministic and far
    cheaper after the first sweep.
    """

    model_config = ConfigDict(extra="ignore")

    book_id: str = ""
    queries: list[str] = Field(default_factory=list)
    chunks: list[SourceChunk] = Field(default_factory=list)
    summary: str = ""
    coverage: dict[str, int] = Field(default_factory=dict)
    candidate_concepts: list[str] = Field(default_factory=list)
    notes: list[str] = Field(default_factory=list)
    created_at: float = Field(default_factory=_now)


class Block(BaseModel):
    """Atomic content unit on a page. Rendered natively by the frontend."""

    model_config = ConfigDict(extra="allow")

    id: str = Field(default_factory=lambda: _new_id("blk"))
    type: BlockType
    status: BlockStatus = BlockStatus.PENDING
    title: str = ""

    params: dict[str, Any] = Field(default_factory=dict)

    payload: dict[str, Any] = Field(default_factory=dict)

    source_anchors: list[SourceAnchor] = Field(default_factory=list)

    metadata: dict[str, Any] = Field(default_factory=dict)
    error: str = ""
    created_at: float = Field(default_factory=_now)
    updated_at: float = Field(default_factory=_now)


class PageLink(BaseModel):
    """Cross-page relationship (deepens, references, prereq…)."""

    model_config = ConfigDict(extra="ignore")

    target_page_id: str
    relation: str = "references"
    label: str = ""


class Page(BaseModel):
    """A single page = ordered sequence of Blocks + state."""

    model_config = ConfigDict(extra="allow")

    id: str = Field(default_factory=lambda: _new_id("pg"))
    book_id: str = ""
    chapter_id: str = ""
    title: str = ""
    learning_objectives: list[str] = Field(default_factory=list)
    content_type: ContentType = ContentType.THEORY
    status: PageStatus = PageStatus.PENDING
    order: int = 0
    blocks: list[Block] = Field(default_factory=list)
    links: list[PageLink] = Field(default_factory=list)
    parent_page_id: str = ""
    error: str = ""
    created_at: float = Field(default_factory=_now)
    updated_at: float = Field(default_factory=_now)

    def block_by_id(self, block_id: str) -> Block | None:
        for block in self.blocks:
            if block.id == block_id:
                return block
        return None


class QuizAttempt(BaseModel):
    model_config = ConfigDict(extra="ignore")

    block_id: str
    page_id: str
    question_id: str = ""
    user_answer: str = ""


    is_correct: bool | None = None
    submission_id: str = ""
    timestamp: float = Field(default_factory=_now)


class Progress(BaseModel):
    """Per-user progress through the book."""

    model_config = ConfigDict(extra="ignore")

    book_id: str
    current_page_id: str = ""
    visited_page_ids: list[str] = Field(default_factory=list)
    bookmarked_page_ids: list[str] = Field(default_factory=list)
    quiz_attempts: list[QuizAttempt] = Field(default_factory=list)
    weak_chapters: list[str] = Field(default_factory=list)
    score: int = 0
    updated_at: float = Field(default_factory=_now)


class Book(BaseModel):
    """Top-level book metadata persisted in ``manifest.json``."""

    model_config = ConfigDict(extra="allow")

    id: str = Field(default_factory=lambda: _new_id("bk"))


    revision: int = 1
    title: str = ""
    description: str = ""
    status: BookStatus = BookStatus.DRAFT
    proposal: BookProposal | None = None
    knowledge_bases: list[str] = Field(default_factory=list)
    language: str = "en"
    depth: BookDepth = BookDepth.STANDARD
    page_count: int = 0
    chapter_count: int = 0
    created_at: float = Field(default_factory=_now)
    updated_at: float = Field(default_factory=_now)
    metadata: dict[str, Any] = Field(default_factory=dict)

    kb_fingerprints: dict[str, str] = Field(default_factory=dict)


    kb_document_fingerprints: dict[str, dict[str, str]] = Field(default_factory=dict)

    stale_page_ids: list[str] = Field(default_factory=list)

    stale_detected_at: float = 0.0


__all__ = [
    "BookStatus",
    "BookDepth",
    "DEPTH_WORD_SCALE",
    "depth_scale",
    "PageStatus",
    "BlockStatus",
    "BlockType",
    "ContentType",
    "NotebookRef",
    "ChatSelection",
    "ChatMessageSnapshot",
    "BookInputs",
    "BookProposal",
    "SourceAnchor",
    "Chapter",
    "ConceptNode",
    "ConceptEdge",
    "ConceptGraph",
    "Spine",
    "SourceChunk",
    "ExplorationReport",
    "Block",
    "LearningCaptureStatus",
    "LearningCapture",
    "Page",
    "PageLink",
    "QuizAttempt",
    "Progress",
    "Book",
]
