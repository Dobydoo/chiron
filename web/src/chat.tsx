import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { renderMarkdown } from './markdown'
import { usePrefersReducedMotion, useUiPrefs } from './ui'
import { toast } from './notify'
import { activeLang, translate, useT, type Lang, type TFunc } from './i18n'
import { detectLanguage } from './langdetect'
import { Icon, type IconName } from './icons'
import centaurRun from './assets/centaur-run-64.webp'
import centaurStill from './assets/centaur-still.png'
import { useDeviceAccentTheme, useLogoVariant } from './logoAssets'
import { useShell } from './wm'
import { pickInsight, type Insight } from './studyCards'
import {
  compactSession, getAuthStatus, getCatalog, getProfile, namaTampil, putCatalog, readThinkingLevel, writeThinkingLevel, type SessionEvent, type ThinkingLevel,
} from './api'

const THINK_LEVELS: ThinkingLevel[] = ['auto', 'low', 'medium', 'high']

interface Outline {
  topic: string
  items: Array<{ title: string; overview: string }>
  config: Record<string, unknown> | null
  state: 'editing' | 'researching' | 'done'
}

interface MsgAttachment { filename: string; type: string; url?: string; mime?: string }

// Host-exec approval card data (admin chat only): the backend pauses the
// turn when a host command needs the user's one-time approval and sends
// the exact command + trigger reasons + script excerpts to show.
interface HostExecCardData {
  command: string
  language: string
  cwd: string
  run_as?: string
  level?: string
  reasons: string[]
  excerpts: Array<{ source: string; text: string }>
  urls: string[]
  downloads: Array<{ url: string; text: string }>
}

interface AskQuestion {
  id: string
  prompt: string
  header?: string
  multiSelect: boolean
  allowFreeText: boolean
  placeholder?: string
  options: Array<{ label: string; description?: string }>
}

interface AskCardData {
  turnId: string
  intro?: string
  questions: AskQuestion[]
  // Recorded answers once submitted (live) or rebuilt from history.
  answers?: Record<string, string>
  state: 'pending' | 'submitted' | 'expired'
}

interface PendingInput {
  turnId: string
  questionId: string
  allowLabel: string
  denyLabel: string
  card: HostExecCardData
  // 'expired' = the turn ended (or the conversation was reloaded) with
  // no decision recorded, so the command never ran.
  decision?: 'approved' | 'denied' | 'expired'
}

interface ActivityStep {
  id: string
  label: string
  detail?: string
  status: 'active' | 'done'
  kind: 'stage' | 'tool' | 'progress' | 'sources'
  // Semantic merge key: consecutive steps with the same group collapse
  // into one timeline entry (e.g. the whole KB retrieval chatter —
  // tool call + "Retrieving..." + "Query: ..." + "Searching KB..." —
  // becomes a single "Mencari di Library" step).
  group?: string
  // Expandable payload (command steps): the full command text shown in
  // a mono block when the row is clicked open, plus the tool result
  // text (its summary/exit rides along) when one arrived.
  full?: string
  result?: string
}

// Everything needed to re-dispatch a user turn verbatim (resend after a
// failure, or as context for a server-side regenerate). Kept in memory
// only; history-loaded messages do not carry it (their attachments and
// exact request config are not reconstructible client-side).
interface TurnRetry {
  text: string
  capability: string
  config?: Record<string, unknown>
  modeLabel?: string
  wireAtts?: WireAttachment[]
  msgAtts?: MsgAttachment[]
  lang: string
}

interface TokenUsage {
  prompt: number
  completion: number
  total: number
  // True when the server reports at least one LLM call whose usage was
  // estimated by the transport instead of reported by the provider.
  estimated: boolean
  // Prompt-cache figures, present ONLY when the gateway actually
  // reported cache data for the turn (the backend collector counts
  // cache_reported_calls). Absent = not reported; the UI then shows
  // nothing instead of inventing a number. cacheRate is the share of
  // prompt tokens served from cache (0..1).
  cacheRead?: number
  cacheRate?: number
}

interface Msg {
  role: 'user' | 'assistant'
  text: string
  streaming?: boolean
  mode?: string
  outline?: Outline
  attachments?: MsgAttachment[]
  // Practice task saved by the save_practice_task tool in this turn
  // (live stream or history reload): opens Task & Practice.
  practiceTask?: { id: string; title: string; count: number }
  thinking?: string
  activity?: ActivityStep[]
  pendingInput?: PendingInput
  askCard?: AskCardData
  showThinking?: boolean
  showActivity?: boolean
  durationMs?: number
  // Client-or-server timestamp (ms epoch) shown under the bubble.
  ts?: number
  // Persisted session-store row id, once known (from the turn's done
  // event metadata, or from a history load).
  serverId?: number
  usage?: TokenUsage
  // 'send' = the user message never reached the server; 'answer' = the
  // turn was accepted but failed before completing.
  failed?: 'send' | 'answer'
  retry?: TurnRetry
  // Wall-clock start of the turn (ms epoch): drives the live elapsed
  // readout in the activity summary while the turn streams.
  startedAt?: number
  // The turn failed because the retained history exceeded its budget:
  // render the friendly budget card (compact / new conversation)
  // instead of the raw server error string.
  budgetExceeded?: boolean
  // Raw trace-preview payload on history-loaded rows only; applyLoad
  // converts it into activity steps + approval card and drops it.
  events?: SessionEvent[]
  trace?: { started_at?: number; ended_at?: number }
}

interface WireAttachment {
  type: string
  base64: string
  filename: string
  mime_type: string
  id: string
}

interface PendingFile { id: string; file: File }

interface Mode {
  id: string
  label: string
  icon: IconName
  capability: string
  config?: Record<string, unknown>
}

// Learning tasks live inside Chat as modes (the way Chiron itself does
// it): each mode sends the turn with a different backend capability.
// Mode labels are product names and stay as-is in both UI languages;
// placeholders and hints are translated (chat.mode.<id>.* keys).
const MODES: Mode[] = [
  { id: 'explain', label: 'Explain', icon: 'lightbulb', capability: 'chat' },
  { id: 'solve', label: 'Solve', icon: 'calculator', capability: 'deep_solve' },
  { id: 'practice', label: 'Practice', icon: 'list-checks', capability: 'deep_question' },
  { id: 'search', label: 'Search', icon: 'search', capability: 'deep_research', config: { depth: 'quick', mode: 'notes' } },
  { id: 'research', label: 'Research', icon: 'flask-conical', capability: 'deep_research', config: { depth: 'deep', mode: 'report' } },
]

const modePlaceholder = (t: TFunc, m: Mode): string => {
  const map: Record<string, string> = {
    explain: t('chat.mode.explain.placeholder'), solve: t('chat.mode.solve.placeholder'),
    practice: t('chat.mode.practice.placeholder'), search: t('chat.mode.search.placeholder'),
    research: t('chat.mode.research.placeholder'),
  }
  return map[m.id] ?? map.explain
}
const modeHint = (t: TFunc, m: Mode): string => {
  const map: Record<string, string> = {
    explain: t('chat.mode.explain.hint'), solve: t('chat.mode.solve.hint'),
    practice: t('chat.mode.practice.hint'), search: t('chat.mode.search.hint'),
    research: t('chat.mode.research.hint'),
  }
  return map[m.id] ?? map.explain
}

const MAX_ATTACH_BYTES = 10 * 1024 * 1024
const ACCEPT = 'image/*,.pdf,.doc,.docx,.txt,.md,.csv,.json'

// Friendly labels for the work-progress stream (stage_start / tool_call
// events), translated per UI language. Stage and tool ids arrive in
// whatever shape the emitting pipeline used (lowercase ids, display
// strings like "Exploring", namespaced names like "functions.web_fetch"),
// so every name is normalized before mapping — and anything unknown
// falls back to a generic human label. A raw stage id, display string,
// or tool name must never reach the timeline verbatim.
const normName = (s: string): string =>
  (s.trim().toLowerCase().split(/[:.]/).pop() ?? '').replace(/[\s-]+/g, '_')

const stageLabel = (t: TFunc, s: string): string => {
  const map: Record<string, string> = {
    rephrasing: t('chat.stage.rephrasing'), decomposing: t('chat.stage.decomposing'),
    researching: t('chat.stage.researching'), reporting: t('chat.stage.reporting'),
    exploring: t('chat.stage.exploring'), exploration: t('chat.stage.exploring'),
    responding: t('chat.stage.responding'), planning: t('chat.stage.planning'),
    ideation: t('chat.stage.ideation'), generation: t('chat.stage.generation'),
    generating: t('chat.stage.generation'),
    analyzing: t('chat.stage.analyzing'), thinking: t('chat.thinking'),
    solving: t('chat.stage.solving'), searching: t('chat.stage.researching'),
    reading: t('chat.act.reading'), writing: t('chat.stage.responding'),
    final_response: t('chat.stage.responding'),
    retrieve: t('chat.tool.rag'), retrieval: t('chat.tool.rag'),
    tool_call: t('chat.act.processing'),
  }
  return map[normName(s)] ?? t('chat.stage.processing')
}
const toolLabel = (t: TFunc, s: string): string => {
  const map: Record<string, string> = {
    rag: t('chat.tool.rag'), retrieve: t('chat.tool.rag'),
    web_search: t('chat.tool.web_search'), web_fetch: t('chat.tool.web_fetch'),
    paper_search: t('chat.tool.paper_search'), reason: t('chat.tool.reason'),
    brainstorm: t('chat.tool.brainstorm'), ask_user: t('chat.tool.ask_user'),
    exec: t('chat.tool.exec'),
    read_file: t('chat.tool.read_file'), write_file: t('chat.tool.write_file'),
    edit_file: t('chat.tool.edit_file'), list_dir: t('chat.tool.list_dir'),
    imagegen: t('chat.tool.imagegen'), videogen: t('chat.tool.videogen'),
    github_query: t('chat.tool.github'), write_note: t('chat.tool.write_note'),
    cron: t('chat.tool.cron'),
    workspace_read: t('chat.tool.read_file'), workspace_write: t('chat.tool.write_file'),
    workspace_list: t('chat.tool.list_dir'), workspace_search: t('chat.tool.workspace_search'),
    workspace_present: t('chat.tool.workspace_present'), workspace_export: t('chat.tool.workspace_export'),
  }
  return map[normName(s)] ?? t('chat.tool.fallback')
}

// Merge groups for the activity timeline. Thinking-ish stages share one
// group so a turn does not sprout near-identical steps; tool groups let
// a tool call and its progress chatter merge into a single step.
const stageGroup = (s: string): string => {
  const n = normName(s)
  if (n === 'exploring' || n === 'exploration' || n === 'planning' || n === 'analyzing' || n === 'thinking') return 'thinking'
  if (n === 'responding' || n === 'final_response' || n === 'writing') return 'respond'
  return `stage:${n}`
}
const toolGroup = (s: string): string => {
  const n = normName(s)
  if (n === 'rag' || n === 'retrieve') return 'kb'
  if (n === 'web_search') return 'web'
  if (n === 'web_fetch') return 'webfetch'
  if (n === 'paper_search') return 'paper'
  if (n === 'exec') return 'exec'
  if (n === 'ask_user') return 'wait'
  if (n === 'reason' || n === 'brainstorm') return 'thinking'
  if (n === 'read_file' || n === 'write_file' || n === 'edit_file' || n === 'list_dir') return 'file'
  return 'tool'
}

// Map a raw server progress string onto a human timeline step. The RAG
// tool narrates itself in English ("Retrieving from knowledge base
// 'library'...", "Query: ...", "Searching KB 'library' with query: ...",
// "Retrieve complete (79 chars)") — none of that may reach the UI as a
// label. Known chatter folds into the kb/web/thinking groups; "complete"
// notes only close their group; anything unknown folds into one generic
// step, never the raw text.
function mapProgress(raw: string, t: TFunc): { group: string; label: string; detail?: string; status: 'active' | 'done'; closeOnly?: boolean } {
  const s = raw.trim()
  const queryOf = (text: string): string | undefined => {
    const m = text.match(/query\s*:\s*(.+)$/i) ?? text.match(/^query\s*:\s*(.+)$/i)
    const q = (m?.[1] ?? '').trim().replace(/[…]+$/, '').trim()
    return q ? (q.length > 80 ? `${q.slice(0, 80)}…` : q) : undefined
  }
  if (/^query\s*:/i.test(s)) {
    return { group: 'kb', label: t('chat.tool.rag'), detail: queryOf(s), status: 'active' }
  }
  if (/^(retrieving from knowledge base|searching kb|querying knowledge base|searching knowledge base)/i.test(s)) {
    return { group: 'kb', label: t('chat.tool.rag'), detail: queryOf(s), status: 'active' }
  }
  if (/^(retrieve|retrieval|search) (complete|completed|done|finished)/i.test(s)) {
    return { group: 'kb', label: t('chat.tool.rag'), status: 'done', closeOnly: true }
  }
  if (/^retrieve\b/i.test(s)) {
    return { group: 'kb', label: t('chat.tool.rag'), status: 'active' }
  }
  if (/^(searching( the)? web|web search|searching online)/i.test(s)) {
    return { group: 'web', label: t('chat.tool.web_search'), detail: queryOf(s), status: 'active' }
  }
  // The agent loop narrates every LLM round with a display label
  // ("Exploring", "Final response", "Reasoning", "Plan", ...). None of
  // those may surface verbatim; each folds into a human step.
  if (/^rephras/i.test(s)) {
    return { group: 'thinking', label: t('chat.stage.rephrasing'), status: 'active' }
  }
  if (/^decompos/i.test(s)) {
    return { group: 'thinking', label: t('chat.stage.decomposing'), status: 'active' }
  }
  if (/^research step\b/i.test(s)) {
    return { group: 'research', label: t('chat.stage.researching'), status: 'active' }
  }
  if (/^report incomplete/i.test(s)) {
    return { group: 'respond', label: t('chat.stage.reporting'), status: 'done' }
  }
  if (/^repair/i.test(s)) {
    return { group: 'repair', label: t('chat.stage.generation'), status: 'active' }
  }
  if (/^(exploring|explore|thinking|planning|plan|analyzing|reasoning)\b/i.test(s)) {
    return { group: 'thinking', label: t('chat.thinking'), status: 'active' }
  }
  if (/^(final response|responding|writing)\b/i.test(s)) {
    return { group: 'respond', label: t('chat.stage.responding'), status: 'active' }
  }
  if (/^(tool call|using|calling)\b/i.test(s)) {
    return { group: 'tool', label: t('chat.tool.fallback'), status: 'active' }
  }
  if (/^reading\b/i.test(s)) {
    return { group: 'read', label: t('chat.act.reading'), status: 'active' }
  }
  // Anything else the server narrates is NOT echoed: raw progress
  // strings are server-side English chatter and must never surface as
  // a label. Unknown chatter folds into one generic step instead.
  return { group: 'progress', label: t('chat.act.processing'), status: 'done' }
}

function fmtDuration(ms: number, lang: Lang): string {
  const s = ms / 1000
  const sec = translate(lang, 'chat.durSec')
  const min = translate(lang, 'chat.durMin')
  if (s < 60) {
    const v = s < 10 ? s.toFixed(1) : String(Math.round(s))
    return `${lang === 'en' ? v : v.replace('.', ',')} ${sec}`
  }
  const mnt = Math.floor(s / 60)
  const rem = Math.round(s % 60)
  return rem ? `${mnt} ${min} ${rem} ${sec}` : `${mnt} ${min}`
}

// Streaming seam: one assistant turn is assembled from several LLM-call
// segments (commentary before a tool call, the answer after it, ...).
// The server streams every segment as raw content chunks with no
// separator, so naive concatenation glues the last sentence of one
// segment onto the first of the next ("...koneksinya.Ping langsung...").
// appendContent inserts a paragraph break ONLY at a segment boundary
// (the caller flags that tool/stage activity happened since the last
// content chunk) and only when neither side already carries whitespace.
// Token chunks inside one segment always stay glued — tokens are
// routinely split mid-word and must never gain separators.
export function appendContent(prev: string, delta: string, segmentBoundary: boolean): string {
  if (!delta) return prev
  if (segmentBoundary && prev && !/\s$/.test(prev) && !/^\s/.test(delta)) {
    return `${prev}\n\n${delta}`
  }
  return prev + delta
}

// The turn's done event carries metadata.usage_summary from the
// backend's transport-level TurnUsage collector (real provider usage,
// summed over every LLM call in the turn). Calls the provider did not
// report usage for are estimated server-side and counted in
// estimated_calls; that is surfaced honestly instead of hidden.
export function parseUsage(raw: unknown): TokenUsage | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const u = raw as Record<string, unknown>
  const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0)
  const prompt = num(u.prompt_tokens)
  const completion = num(u.completion_tokens)
  const total = num(u.total_tokens) || prompt + completion
  if (total <= 0) return undefined
  // Cache: the backend's TurnUsage collector normalises provider
  // dialects into cache_read_input_tokens + cache_hit_rate and counts
  // in cache_reported_calls how many calls actually carried cache
  // data. Accept the OpenAI-style prompt_tokens_details.cached_tokens
  // shape too, in case a gateway passes it through unnormalised.
  const details = (u.prompt_tokens_details && typeof u.prompt_tokens_details === 'object')
    ? u.prompt_tokens_details as Record<string, unknown> : {}
  const cacheRead = num(u.cache_read_input_tokens) || num(details.cached_tokens)
  const cacheReported = num(u.cache_reported_calls) > 0 || cacheRead > 0
  const rateRaw = u.cache_hit_rate
  const cacheRate = cacheReported
    ? (typeof rateRaw === 'number' && Number.isFinite(rateRaw) ? rateRaw : (prompt > 0 ? cacheRead / prompt : 0))
    : undefined
  return {
    prompt, completion, total, estimated: num(u.estimated_calls) > 0,
    ...(cacheReported ? { cacheRead, cacheRate } : {}),
  }
}

function fmtPercent(rate: number, lang: Lang): string {
  return new Intl.NumberFormat(lang === 'en' ? 'en-US' : 'id-ID', {
    style: 'percent', maximumFractionDigits: 0,
  }).format(rate)
}

function fmtCount(n: number, lang: Lang): string {
  return new Intl.NumberFormat(lang === 'en' ? 'en-US' : 'id-ID').format(n)
}

// Under-bubble timestamp: time only for today, plus a short date for
// older messages. Follows the UI language and the user's 12/24-hour
// clock preference.
function fmtMsgTime(ts: number, lang: Lang, clockFormat: '12' | '24'): string {
  const d = new Date(ts)
  const locale = lang === 'en' ? 'en-US' : 'id-ID'
  const time = new Intl.DateTimeFormat(locale, {
    hour: 'numeric', minute: '2-digit', hour12: clockFormat === '12',
  }).format(d)
  const now = new Date()
  const sameDay = d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate()
  if (sameDay) return time
  const date = new Intl.DateTimeFormat(locale, {
    day: 'numeric', month: 'short',
    ...(d.getFullYear() !== now.getFullYear() ? { year: 'numeric' as const } : {}),
  }).format(d)
  return `${date} · ${time}`
}

const uid = () => (typeof crypto !== 'undefined' && 'randomUUID' in crypto
  ? crypto.randomUUID()
  : `id-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`)

function greeting(t: TFunc, name?: string): string {
  const hour = Number(new Intl.DateTimeFormat('id-ID', { hour: 'numeric', hour12: false, timeZone: 'Asia/Jakarta' }).format(new Date()))
  const bucket = hour >= 4 && hour < 11 ? 'morning'
    : hour >= 11 && hour < 15 ? 'midday'
    : hour >= 15 && hour < 19 ? 'afternoon'
    : 'night'
  const n = (name ?? '').trim()
  // With a known name the greeting addresses the user ("Selamat pagi,
  // Widodo."); before the profile lands it stays the plain greeting.
  return n
    ? t(`chat.greetName.${bucket}` as 'chat.greetName.morning', { name: n })
    : t(`chat.greet.${bucket}` as 'chat.greet.morning')
}

function fmtSize(n: number): string {
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  return `${(n / (1024 * 1024)).toFixed(1)} MB`
}

function readBase64(f: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader()
    r.onload = () => {
      const s = String(r.result ?? '')
      resolve(s.includes(',') ? s.slice(s.indexOf(',') + 1) : s)
    }
    r.onerror = () => reject(new Error(translate(activeLang(), 'chat.readFileFailed', { name: f.name })))
    r.readAsDataURL(f)
  })
}

// Minimal Web Speech API surface (not in the standard TS DOM lib).
interface SpeechRec {
  lang: string
  interimResults: boolean
  continuous: boolean
  onresult: ((ev: { results: ArrayLike<ArrayLike<{ transcript: string }> & { isFinal: boolean }> }) => void) | null
  onend: (() => void) | null
  onerror: (() => void) | null
  start: () => void
  stop: () => void
}


// Auto-follow for the small live panels in a chat turn (work-progress
// steps and streamed thinking). While active and open, the panel
// scrolls to its newest content whenever `dep` changes. Following is
// intentionally not derived from "near the bottom" on every scroll
// event: content can grow (or the collapse animation can still be
// running) after a programmatic scroll, which used to make the panel
// look manually scrolled-up and permanently stop following. Only an
// upward manual scroll turns following off; scrolling back down to
// the bottom turns it on again.
function useFollowScroll(dep: string, active: boolean, open: boolean) {
  const reducedMotion = usePrefersReducedMotion()
  const ref = useRef<HTMLDivElement>(null)
  const followRef = useRef(true)
  const programmaticScrollUntilRef = useRef(0)
  const lastScrollTopRef = useRef(0)
  const touchStartYRef = useRef<number | null>(null)
  const wasActiveRef = useRef(active)
  useEffect(() => {
    if (active && !wasActiveRef.current) followRef.current = true
    wasActiveRef.current = active
  }, [active])
  useLayoutEffect(() => {
    if (!active || !open || !followRef.current) return
    let raf = 0
    let settleTimer = 0
    const scrollToLatest = () => {
      const el = ref.current
      if (!el || !followRef.current) return
      const target = Math.max(0, el.scrollHeight - el.clientHeight)
      if (Math.abs(el.scrollTop - target) < 1) return
      programmaticScrollUntilRef.current = Date.now() + (reducedMotion ? 80 : 400)
      el.scrollTo({ top: target, behavior: reducedMotion ? 'auto' : 'smooth' })
      lastScrollTopRef.current = target
    }
    raf = window.requestAnimationFrame(scrollToLatest)
    // The collapse/fade animations can change the scroll height after
    // the first frame; settle once more after they finish.
    settleTimer = window.setTimeout(scrollToLatest, reducedMotion ? 0 : 280)
    return () => {
      window.cancelAnimationFrame(raf)
      window.clearTimeout(settleTimer)
    }
  }, [dep, active, open, reducedMotion])
  const stopFollowing = () => {
    followRef.current = false
    const el = ref.current
    if (el) el.scrollTo({ top: el.scrollTop, behavior: 'auto' })
  }
  const handlers = {
    onWheel: (e: React.WheelEvent<HTMLDivElement>) => { if (e.deltaY < 0) stopFollowing() },
    onTouchStart: (e: React.TouchEvent<HTMLDivElement>) => {
      touchStartYRef.current = e.touches[0]?.clientY ?? null
    },
    onTouchMove: (e: React.TouchEvent<HTMLDivElement>) => {
      const startY = touchStartYRef.current
      const currentY = e.touches[0]?.clientY
      // Finger moving down scrolls the panel up, away from the newest
      // content: stop following until the user returns to the bottom.
      if (startY != null && currentY != null && currentY - startY > 8) stopFollowing()
    },
    onTouchEnd: () => { touchStartYRef.current = null },
    onScroll: (e: React.UIEvent<HTMLDivElement>) => {
      const el = e.currentTarget
      const previous = lastScrollTopRef.current
      const distanceToBottom = el.scrollHeight - el.scrollTop - el.clientHeight
      if (Date.now() > programmaticScrollUntilRef.current) {
        if (el.scrollTop < previous - 2) followRef.current = false
        else if (distanceToBottom < 24 && el.scrollTop >= previous - 1) followRef.current = true
      }
      lastScrollTopRef.current = el.scrollTop
    },
  }
  return { ref, handlers }
}

// Collapsible block with the model's streamed reasoning. Open while the
// turn is still thinking-only; the parent auto-closes it when answer text
// starts flowing or the turn ends (showThinking flips), and the user can
// reopen it any time.
function ThinkingBlock({ msg, onToggle, t }: { msg: Msg; onToggle: () => void; t: TFunc }) {
  const open = !!msg.showThinking
  const follow = useFollowScroll(msg.thinking ?? '', !!msg.streaming, open)
  if (!msg.thinking) return null
  return (
    <div className="think-card">
      <button type="button" className="think-head" onClick={onToggle} aria-expanded={open}>
        <Icon name="zap" size={14} style={{ color: 'var(--accent)' }} />
        <span style={{ flex: 1, textAlign: 'left' }}>{t('chat.thinking')}</span>
        {msg.streaming && <span className="mini-dots"><span /><span /><span /></span>}
        <Icon name="chevron-down" size={14}
          style={{ transform: open ? 'rotate(180deg)' : 'none', transition: 'transform 0.2s ease' }} />
      </button>
      <div className={`collapse-wrap${open ? ' open' : ''}`}>
        <div className="collapse-inner">
          <div className="think-body" ref={follow.ref} {...follow.handlers}>{msg.thinking}</div>
        </div>
      </div>
    </div>
  )
}

// Work-progress steps as a compact connected timeline under a one-line
// summary header. The header always shows the per-kind counts of what
// has run so far ("4 perintah dijalankan · 2 langkah") plus the elapsed
// time; the steps themselves live in a small scroll viewport (about
// three rows tall) whose left rail runs the full height of the area.
// While the turn streams the viewport is open and sticks to the newest
// step unless the user scrolled up by hand; once the turn ends it folds
// into the same header, and clicking the header reopens the viewport.
// A step with a payload (a command step) is itself a row button: it
// shows a one-line summary of the command, and clicking opens the full
// command in a mono block plus the result text, inside the same scroll
// area.
function ActivityBlock({ msg, onToggle, t, lang }: { msg: Msg; onToggle: () => void; t: TFunc; lang: Lang }) {
  const reducedMotion = usePrefersReducedMotion()
  // The running-step centaur follows the accent theme like the other
  // logo surfaces (bundled original until the variant loads).
  const accentTheme = useDeviceAccentTheme()
  const runUrl = useLogoVariant(accentTheme, 'run64', centaurRun)
  const stillUrl = useLogoVariant(accentTheme, 'still', centaurStill)
  const steps = msg.activity ?? []
  const count = steps.length
  const streaming = !!msg.streaming
  const [openSteps, setOpenSteps] = useState<ReadonlySet<string>>(new Set())
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!streaming) return
    const id = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(id)
  }, [streaming])
  const open = streaming ? msg.showActivity !== false : !!msg.showActivity
  // Merged steps often update in place (same count, new label/detail or
  // active -> done), so count alone is not a sufficient trigger.
  const activitySignature = steps
    .map((s) => `${s.id}:${s.status}:${s.label}:${s.detail ?? ''}:${s.result?.length ?? 0}`)
    .join('|')
  const follow = useFollowScroll(activitySignature, streaming, open)
  if (count === 0) {
    // A turn with no recorded work steps still gets its one-line
    // summary when it carries token usage or a duration.
    if (streaming || (!msg.usage && !msg.durationMs)) return null
    return (
      <div className="activity-summary static">
        <Icon name="check" size={13} style={{ color: 'var(--ok)' }} />
        <span>{msg.usage ? t('chat.tokensTotal', { count: fmtCount(msg.usage.total, lang) }) : ''}{msg.usage && msg.durationMs ? ' · ' : ''}{msg.durationMs ? fmtDuration(msg.durationMs, lang) : ''}{msg.usage?.cacheRate != null ? ` · ${t('chat.cacheLabel')} ${fmtPercent(msg.usage.cacheRate, lang)}` : ''}</span>
      </div>
    )
  }
  const execCount = steps.filter((s) => s.group === 'exec').length
  const countParts: string[] = []
  if (execCount > 0) countParts.push(t('chat.actCount.exec', { count: execCount }))
  if (count - execCount > 0) countParts.push(t('chat.actCount.steps', { count: count - execCount }))
  const src = steps.find((s) => s.kind === 'sources')
  const activeStep = streaming ? [...steps].reverse().find((s) => s.status === 'active') : undefined
  let summaryText = countParts.join(' · ')
  if (streaming) {
    if (msg.startedAt) summaryText += ` · ${fmtDuration(Math.max(0, now - msg.startedAt), lang)}`
  } else {
    if (src?.detail) summaryText += ` · ${src.detail}`
    if (msg.durationMs) summaryText += ` · ${fmtDuration(msg.durationMs, lang)}`
    if (msg.usage) summaryText += ` · ${t('chat.tokensTotal', { count: fmtCount(msg.usage.total, lang) })}`
    if (msg.usage?.cacheRate != null) summaryText += ` · ${t('chat.cacheLabel')} ${fmtPercent(msg.usage.cacheRate, lang)}`
  }
  const toggleStep = (id: string) => {
    setOpenSteps((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }
  const list = (
    <div className="tl-scroll" ref={follow.ref} {...follow.handlers}>
      {steps.map((s) => {
        const expandable = !!(s.full || s.result)
        const expanded = openSteps.has(s.id)
        return (
          <div key={s.id} className={`tl-step${s.status === 'active' ? ' active' : ''}${s.group === 'wait' ? ' waiting' : ''}`}>
            <span className="tl-node">
              {s.status === 'active'
                ? <img className="tl-centaur" src={reducedMotion ? stillUrl : runUrl} alt="" aria-hidden="true" />
                : <Icon name="check" size={11} />}
            </span>
            <div className="tl-main">
              {expandable ? (
                <button type="button" className="tl-rowbtn" onClick={() => toggleStep(s.id)}
                  aria-expanded={expanded} title={t('chat.actExpandStep')}>
                  <span className="tl-label">{s.label}</span>
                  {s.detail && <span className="tl-detail">{s.detail}</span>}
                  <Icon name="chevron-down" size={12}
                    style={{ transform: expanded ? 'rotate(180deg)' : 'none', transition: 'transform 0.2s ease', flex: '0 0 auto' }} />
                </button>
              ) : (
                <>
                  <span className="tl-label">{s.label}</span>
                  {s.detail && <span className="tl-detail" title={s.detail}>{s.detail}</span>}
                </>
              )}
              {expandable && (
                <div className={`collapse-wrap${expanded ? ' open' : ''}`}>
                  <div className="collapse-inner">
                    {s.full && <pre className="tl-full">{s.full}</pre>}
                    {s.result && (
                      <>
                        <p className="tl-result-label">{t('chat.actResult')}</p>
                        <pre className="tl-full result">{s.result}</pre>
                      </>
                    )}
                  </div>
                </div>
              )}
            </div>
          </div>
        )
      })}
    </div>
  )
  return (
    <div>
      <button type="button" className="activity-summary" onClick={onToggle} aria-expanded={open}>
        {streaming
          ? <img className="tl-centaur sm" src={reducedMotion ? stillUrl : runUrl} alt="" aria-hidden="true" />
          : <Icon name="check" size={13} style={{ color: 'var(--ok)' }} />}
        <span>{summaryText}</span>
        {streaming && !open && activeStep && <span className="tl-live-label">{activeStep.label}</span>}
        <Icon name="chevron-down" size={13}
          style={{ transform: open ? 'rotate(180deg)' : 'none', transition: 'transform 0.2s ease' }} />
      </button>
      <div className={`collapse-wrap${open ? ' open' : ''}`}>
        <div className="collapse-inner">{list}</div>
      </div>
      {open && !streaming && msg.usage && (
        <p className="tl-usage">
          {t('chat.usageIn')} {fmtCount(msg.usage.prompt, lang)} · {t('chat.usageOut')} {fmtCount(msg.usage.completion, lang)}
          {msg.usage.estimated ? ` · ${t('chat.usageEstimated')}` : ''}
          {msg.usage.cacheRead != null ? ` · ${t('chat.cacheDetail', { read: fmtCount(msg.usage.cacheRead, lang), prompt: fmtCount(msg.usage.prompt, lang) })}` : ''}
        </p>
      )}
    </div>
  )
}


// Parse the backend ask_user payload (metadata.ask_user on the
// wait_for_input event) into card data. Returns null for host-exec
// pauses (they carry host_exec and render the approval card instead)
// and for payloads with no usable question.
function parseAskCard(askUser: Record<string, unknown>, turnId: string): AskCardData | null {
  if (askUser.host_exec) return null
  const raw = Array.isArray(askUser.questions) ? askUser.questions : []
  const questions: AskQuestion[] = []
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue
    const q = entry as Record<string, unknown>
    const prompt = typeof q.prompt === 'string' ? q.prompt.trim() : ''
    if (!prompt) continue
    const options: AskQuestion['options'] = []
    for (const opt of Array.isArray(q.options) ? q.options : []) {
      if (typeof opt === 'string' && opt.trim()) options.push({ label: opt.trim() })
      else if (opt && typeof opt === 'object') {
        const o = opt as Record<string, unknown>
        const label = typeof o.label === 'string' ? o.label.trim() : ''
        if (label) options.push({ label, description: typeof o.description === 'string' && o.description.trim() ? o.description.trim() : undefined })
      }
    }
    questions.push({
      id: typeof q.id === 'string' && q.id ? q.id : `q${questions.length + 1}`,
      prompt,
      header: typeof q.header === 'string' && q.header.trim() ? q.header.trim() : undefined,
      multiSelect: q.multi_select === true,
      allowFreeText: q.allow_free_text !== false,
      placeholder: typeof q.placeholder === 'string' && q.placeholder.trim() ? q.placeholder.trim() : undefined,
      options,
    })
  }
  if (!questions.length) return null
  return {
    turnId,
    intro: typeof askUser.intro === 'string' && askUser.intro.trim() ? askUser.intro.trim() : undefined,
    questions,
    state: 'pending',
  }
}

// The ask_user tool result content is an internal placeholder
// ("[awaiting user reply to: ...]") that the pipeline overwrites once
// the user answers. It must never be shown as a tool RESULT.
function isInternalToolResult(content: string): boolean {
  return content.trimStart().startsWith('[awaiting user reply')
}

// Approval card for one host-level exec command. Shows the exact command,
// why it was flagged, and the script/download excerpts that triggered the
// gate, so the user judges the real content. Approval is one-time and
// server-verified; the buttons just send the chosen option label back.
// While the decision is still pending the card stays fully expanded;
// once resolved (approved, denied, expired) it folds to a one-line
// status row by default — including after a reload, because the fold is
// driven by the resolved state itself, not by session UI state — and a
// click reopens the full command and details.
function HostExecCard({ msg, onAnswer, t }: { msg: Msg; onAnswer: (approved: boolean) => void; t: TFunc }) {
  const pi = msg.pendingInput
  const [open, setOpen] = useState(false)
  if (!pi) return null
  const { card } = pi
  if (pi.decision) {
    const statusText = pi.decision === 'approved'
      ? t('chat.host.approved')
      : pi.decision === 'denied'
        ? t('chat.host.denied')
        : t('chat.host.expired')
    const cmdLine = (card.command ?? '').split('\n').map((l) => l.trim()).find((l) => l.length > 0) ?? ''
    return (
      <div className="host-card resolved">
        <button type="button" className="host-resolved-row" onClick={() => setOpen((o) => !o)}
          aria-expanded={open} title={t('chat.host.toggle')}>
          <Icon name={pi.decision === 'approved' ? 'check' : pi.decision === 'denied' ? 'x' : 'clock'} size={14}
            style={{ color: pi.decision === 'approved' ? 'var(--ok)' : pi.decision === 'denied' ? 'var(--danger)' : 'var(--muted)', flex: '0 0 auto' }} />
          <span className="host-resolved-status">{statusText}</span>
          {cmdLine && <span className="host-resolved-cmd">{cmdLine}</span>}
          <Icon name="chevron-down" size={14}
            style={{ transform: open ? 'rotate(180deg)' : 'none', transition: 'transform 0.2s ease', flex: '0 0 auto' }} />
        </button>
        <div className={`collapse-wrap${open ? ' open' : ''}`}>
          <div className="collapse-inner">
            <HostExecCardBody msg={msg} onAnswer={onAnswer} t={t} />
          </div>
        </div>
      </div>
    )
  }
  return (
    <div className="host-card">
      <HostExecCardBody msg={msg} onAnswer={onAnswer} t={t} />
    </div>
  )
}

// The full approval card content (header, reasons, command, excerpts,
// actions or decision line). Rendered directly while pending, and
// inside the collapse when a resolved card is reopened.
function HostExecCardBody({ msg, onAnswer, t }: { msg: Msg; onAnswer: (approved: boolean) => void; t: TFunc }) {
  const pi = msg.pendingInput
  if (!pi) return null
  const { card } = pi
  return (
    <>
      <div className="host-card-head">
        <Icon name="shield-check" size={15} style={{ color: 'var(--accent)', flex: '0 0 auto' }} />
        <span style={{ flex: 1 }}>{t('chat.host.title')}</span>
        <span className="host-badge">{card.run_as ? `${card.run_as} · ${t('chat.host.outsideSandbox')}` : t('chat.host.outsideSandbox')}</span>
      </div>
      <p className="host-card-sub">
        {t('chat.host.sub')}
      </p>
      {card.reasons.length > 0 && (
        <ul className="host-reasons">
          {card.reasons.map((r, j) => (
            <li key={j}>
              <Icon name="alert-circle" size={13} style={{ color: 'var(--danger)', flex: '0 0 auto', marginTop: 1 }} />
              <span>{r}</span>
            </li>
          ))}
        </ul>
      )}
      <pre className="host-cmd">{card.command}</pre>
      <p className="host-cwd">{t('chat.host.cwd', { cwd: card.cwd })}</p>
      {card.run_as && (
        <p className="host-cwd">
          {t('chat.host.runAs', { who: card.run_as === 'root' ? 'root' : `${card.run_as}${t('chat.host.runAsUserSuffix')}` })}
        </p>
      )}
      {card.excerpts.map((ex, j) => (
        <div key={j} className="host-excerpt">
          <p className="host-excerpt-label">{t('chat.host.excerpt', { source: ex.source })}</p>
          <pre className="host-cmd small">{ex.text}</pre>
        </div>
      ))}
      {card.downloads.map((d, j) => (
        <div key={j} className="host-excerpt">
          <p className="host-excerpt-label">{t('chat.host.download', { url: d.url })}</p>
          <pre className="host-cmd small">{d.text}</pre>
        </div>
      ))}
      {card.urls.length > 0 && card.downloads.length === 0 && (
        <p className="host-cwd">{t('chat.host.urls', { urls: card.urls.join(' · ') })}</p>
      )}
      {!pi.decision ? (
        <div className="host-actions">
          <button type="button" className="btn-primary" style={{ width: 'auto', height: 36, padding: '0 16px', fontSize: 13.5 }}
            onClick={() => onAnswer(true)}>
            {pi.allowLabel}
          </button>
          <button type="button" className="btn-ghost" style={{ height: 36, fontSize: 13.5, color: 'var(--danger)', borderColor: 'var(--danger)' }}
            onClick={() => onAnswer(false)}>
            {pi.denyLabel}
          </button>
        </div>
      ) : (
        <p className="host-decision">
          <Icon name={pi.decision === 'approved' ? 'check' : pi.decision === 'denied' ? 'x' : 'clock'} size={13}
            style={{ color: pi.decision === 'approved' ? 'var(--ok)' : pi.decision === 'denied' ? 'var(--danger)' : 'var(--muted)' }} />
          {pi.decision === 'approved'
            ? t('chat.host.approved')
            : pi.decision === 'denied'
              ? t('chat.host.denied')
              : t('chat.host.expired')}
        </p>
      )}
    </>
  )
}


// Question card for a generic ask_user pause: the agent bundled 1-4
// questions with clickable options (plus free text when allowed) and
// parked the turn until the user answers. Submitting sends every
// answer back in one submit_user_reply, which resumes the same turn.
// Once submitted or expired the card folds to the recorded answers.
function AskCard({ msg, onSubmit, t }: {
  msg: Msg
  onSubmit: (answers: Record<string, string>) => void
  t: TFunc
}) {
  const card = msg.askCard
  const [picked, setPicked] = useState<Record<string, string[]>>({})
  const [free, setFree] = useState<Record<string, string>>({})
  if (!card) return null
  if (card.state !== 'pending') {
    return (
      <div className="ask-card resolved">
        <div className="host-card-head">
          <Icon name={card.state === 'submitted' ? 'check' : 'clock'} size={15}
            style={{ color: card.state === 'submitted' ? 'var(--ok)' : 'var(--muted)', flex: '0 0 auto' }} />
          <span style={{ flex: 1 }}>{card.state === 'submitted' ? t('chat.ask.answered') : t('chat.ask.expired')}</span>
        </div>
        {card.questions.map((q) => (
          <p key={q.id} className="ask-resolved-line">
            <span className="ask-resolved-q">{q.prompt}</span>
            {card.answers?.[q.id] ? <span className="ask-resolved-a">{card.answers[q.id]}</span> : null}
          </p>
        ))}
      </div>
    )
  }
  const answerFor = (q: AskQuestion): string => {
    const freeText = (free[q.id] ?? '').trim()
    const chosen = picked[q.id] ?? []
    if (freeText && chosen.length) return `${chosen.join(', ')}; ${freeText}`
    return freeText || chosen.join(', ')
  }
  const complete = card.questions.every((q) => answerFor(q).length > 0)
  const toggle = (q: AskQuestion, label: string) => {
    setPicked((prev) => {
      const cur = prev[q.id] ?? []
      if (q.multiSelect) {
        return { ...prev, [q.id]: cur.includes(label) ? cur.filter((x) => x !== label) : [...cur, label] }
      }
      return { ...prev, [q.id]: cur.includes(label) ? [] : [label] }
    })
  }
  return (
    <div className="ask-card">
      <div className="host-card-head">
        <Icon name="message-circle" size={15} style={{ color: 'var(--accent)', flex: '0 0 auto' }} />
        <span style={{ flex: 1 }}>{t('chat.ask.title')}</span>
      </div>
      {card.intro && <p className="host-card-sub">{card.intro}</p>}
      {card.questions.map((q) => (
        <div key={q.id} className="ask-question">
          {q.header && <p className="ask-header">{q.header}</p>}
          <p className="ask-prompt">{q.prompt}</p>
          {q.options.length > 0 && (
            <div className="ask-options">
              {q.options.map((opt) => {
                const selected = (picked[q.id] ?? []).includes(opt.label)
                return (
                  <button key={opt.label} type="button"
                    className={`ask-option${selected ? ' selected' : ''}`}
                    aria-pressed={selected}
                    onClick={() => toggle(q, opt.label)}>
                    <span className="ask-option-label">{opt.label}</span>
                    {opt.description && <span className="ask-option-desc">{opt.description}</span>}
                  </button>
                )
              })}
            </div>
          )}
          {q.allowFreeText && (
            <input type="text" className="ask-free"
              value={free[q.id] ?? ''}
              placeholder={q.placeholder ?? t('chat.ask.freePlaceholder')}
              onChange={(e) => setFree((prev) => ({ ...prev, [q.id]: e.target.value }))} />
          )}
        </div>
      ))}
      <div className="host-actions">
        <button type="button" className="btn-primary"
          style={{ width: 'auto', height: 36, padding: '0 16px', fontSize: 13.5 }}
          disabled={!complete}
          onClick={() => {
            const answers: Record<string, string> = {}
            for (const q of card.questions) answers[q.id] = answerFor(q)
            onSubmit(answers)
          }}>
          {t('chat.ask.submit')}
        </button>
      </div>
    </div>
  )
}

// Friendly card for the history-budget failure: the retained history
// outgrew the model's context plan. Explains briefly, in the UI
// language, and offers the two ways out — compact the conversation
// (older turns fold into a summary; stored messages stay intact) or
// start a new conversation. Never shows the raw server error string.
function BudgetCard({ onCompact, onNewChat, t }: {
  onCompact: () => Promise<void>
  onNewChat: () => void
  t: TFunc
}) {
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  return (
    <div className="budget-card">
      <div className="host-card-head">
        <Icon name="alert-circle" size={15} style={{ color: 'var(--accent)', flex: '0 0 auto' }} />
        <span style={{ flex: 1 }}>{t('chat.budget.title')}</span>
      </div>
      <p className="host-card-sub">{t('chat.budget.body')}</p>
      {failed && <p className="budget-err">{t('chat.budget.compactFailed')}</p>}
      <div className="host-actions">
        <button type="button" className="btn-primary" style={{ width: 'auto', height: 36, padding: '0 16px', fontSize: 13.5 }}
          disabled={busy}
          onClick={() => {
            setBusy(true)
            setFailed(false)
            void onCompact()
              .catch(() => setFailed(true))
              .finally(() => setBusy(false))
          }}>
          {busy ? t('chat.budget.compacting') : t('chat.budget.compact')}
        </button>
        <button type="button" className="btn-ghost" style={{ height: 36, fontSize: 13.5 }}
          disabled={busy} onClick={onNewChat}>
          {t('chat.budget.newChat')}
        </button>
      </div>
    </div>
  )
}

// Combined mode + thinking-level menu living INSIDE the composer
// (replaces the old separate "Berpikir" toolbar bar and the mode chip
// row). One upward-opening panel, two labelled groups: chat modes
// (with the selected mode's description under the list, so the hint
// text survives the merge) and thinking levels. The trigger shows the
// current summary ("Solve · Otomatis").
// The thinking-level group is ADMIN-ONLY: regular accounts never see
// it (their turns always run on the server's automatic default), and
// their trigger shows just the mode name ("Solve").
function ModeThinkMenu({ mode, thinkLevel, thinkDisabled, thinkTitle, isAdmin, onPickMode, onPickThink, t }: {
  mode: Mode
  thinkLevel: ThinkingLevel
  thinkDisabled: boolean
  thinkTitle: string
  isAdmin: boolean
  onPickMode: (m: Mode) => void
  onPickThink: (v: ThinkingLevel) => void
  t: TFunc
}) {
  const [open, setOpen] = useState(false)
  const rootRef = useRef<HTMLDivElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  // The panel renders in a portal at document.body with fixed
  // positioning (the Dropdown portal pattern): absolutely positioned
  // it was clipped twice over — by the .dd-panel max-height, which cut
  // the thinking-level section behind a hidden scroll, and by the
  // overflow of the ancestors between the composer and the window.
  // Position is measured from the trigger rect; the side with room
  // wins, and the box is clamped inside the viewport.
  const [pos, setPos] = useState<{ left: number; top: number; dir: 'up' | 'down'; maxH?: number } | null>(null)

  useLayoutEffect(() => {
    if (!open) { setPos(null); return }
    const update = () => {
      const root = rootRef.current
      const panel = panelRef.current
      if (!root || !panel) return
      const rect = root.getBoundingClientRect()
      const w = panel.offsetWidth
      const h = panel.offsetHeight
      const avail = window.innerHeight - 16
      const capped = h > avail
      const effH = capped ? avail : h
      const above = rect.top - 6
      const below = window.innerHeight - rect.bottom - 6
      const dir: 'up' | 'down' = above >= effH || above >= below ? 'up' : 'down'
      let top = dir === 'up' ? rect.top - 6 - effH : rect.bottom + 6
      top = Math.max(8, Math.min(top, window.innerHeight - effH - 8))
      const left = Math.max(8, Math.min(rect.left, window.innerWidth - w - 8))
      setPos({ left, top, dir, maxH: capped ? avail : undefined })
    }
    update()
    window.addEventListener('resize', update)
    window.addEventListener('scroll', update, true)
    return () => {
      window.removeEventListener('resize', update)
      window.removeEventListener('scroll', update, true)
    }
  }, [open ])

  useEffect(() => {
    if (!open) return
    const onDoc = (e: PointerEvent) => {
      const target = e.target as Node
      if (rootRef.current?.contains(target)) return
      if (panelRef.current?.contains(target)) return
      setOpen(false)
    }
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false) }
    document.addEventListener('pointerdown', onDoc)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('pointerdown', onDoc)
      document.removeEventListener('keydown', onKey)
    }
  }, [open ])

  return (
    <div ref={rootRef} style={{ position: 'relative', display: 'inline-block' }}>
      <button type="button" className="composer-dd-btn" aria-haspopup="menu" aria-expanded={open}
        title={thinkTitle} onClick={() => setOpen((o) => !o)}>
        <Icon name={mode.icon} size={15} />
        <span>{isAdmin ? `${mode.label} · ${t(`chat.thinkShort.${thinkLevel}` as 'chat.thinkShort.auto')}` : mode.label}</span>
        <Icon name="chevron-down" size={14}
          style={{ transform: open ? 'rotate(180deg)' : 'none', transition: 'transform 0.15s ease', color: 'var(--muted)' }} />
      </button>
      {open && createPortal((
        <div ref={panelRef} className={`dd-panel ${pos?.dir === 'down' ? '' : 'up'}`} role="menu"
          style={{
            position: 'fixed', zIndex: 1000, minWidth: 252, maxWidth: '86vw',
            maxHeight: pos?.maxH ?? 'none', overflowY: pos?.maxH ? 'auto' : 'visible',
            ...(pos ? { left: pos.left, top: pos.top } : { left: 0, top: 0, visibility: 'hidden' }),
          }}>
          <div className="dd-group-label">{t('chat.menuMode')}</div>
          {MODES.map((m) => (
            <button key={m.id} type="button" role="menuitemradio" aria-checked={m.id === mode.id}
              className={`dd-item${m.id === mode.id ? ' active' : ''}`}
              onClick={() => { onPickMode(m); setOpen(false) }}>
              <Icon name={m.icon} size={15} />
              <span className="dd-item-text"><span>{m.label}</span></span>
              {m.id === mode.id && <Icon name="check" size={14} style={{ color: 'var(--accent)' }} />}
            </button>
          ))}
          <p className="dd-mode-desc">{modeHint(t, mode)}</p>
          {isAdmin && (
            <>
              <div className="dd-divider" />
              <div className="dd-group-label">{t('chat.menuThink')}</div>
              {THINK_LEVELS.map((v) => (
                <button key={v} type="button" role="menuitemradio" aria-checked={v === thinkLevel}
                  className={`dd-item${v === thinkLevel ? ' active' : ''}`}
                  disabled={thinkDisabled}
                  onClick={() => { onPickThink(v); setOpen(false) }}>
                  <Icon name="zap" size={15} />
                  <span className="dd-item-text">
                    <span>{t(`chat.think.${v}` as 'chat.think.auto')}</span>
                    <span className="dd-item-sub">{t(`chat.think.${v}Sub` as 'chat.think.autoSub')}</span>
                  </span>
                  {v === thinkLevel && <Icon name="check" size={14} style={{ color: 'var(--accent)' }} />}
                </button>
              ))}
            </>
          )}
        </div>
      ), document.body)}
    </div>
  )
}

// Rebuild a history-loaded assistant row's activity timeline and
// host-exec approval card from the store's trace preview (terminal +
// tool + card events). Live turns build the same shapes from the
// stream; after a reload the shapes must come back too — most visibly
// the approval card, which returns in its resolved (folded) form: the
// recorded answer decides approved/denied, and a card with no recorded
// answer is expired. The raw events/trace are dropped afterwards.
function loadedMsgFromEvents(m: Msg, t: TFunc): Msg {
  if (m.role !== 'assistant' || !m.events?.length) return m
  const steps: ActivityStep[] = []
  let seq = 0
  const nid = () => `h${(seq += 1)}`
  const waits: Array<{ card: HostExecCardData; allow: string; deny: string; questionId: string }> = []
  const resolutions: string[] = []
  const askWaits: AskCardData[] = []
  const askResolutions: Array<Record<string, string>> = []
  let usage: TokenUsage | undefined
  let practiceTask: { id: string; title: string; count: number } | undefined
  for (const ev of m.events) {
    const meta = (ev.metadata ?? {}) as Record<string, unknown>
    if (ev.type === 'tool_call') {
      let rawName = String(meta.tool_name ?? meta.tool ?? meta.name ?? '')
      if (!rawName && typeof ev.content === 'string' && ev.content && !ev.content.includes(' ')) rawName = ev.content
      if (!rawName) rawName = 'tool'
      let detail: string | undefined
      let full: string | undefined
      let args: unknown = meta.arguments ?? meta.args ?? meta.input
      if (typeof args === 'string' && args.trim().startsWith('{')) {
        try { args = JSON.parse(args) as unknown } catch { /* keep the raw string */ }
      }
      if (typeof args === 'string') detail = args
      else if (args && typeof args === 'object') {
        const a = args as Record<string, unknown>
        const code = a.code ?? a.command ?? a.cmd
        if (typeof code === 'string' && code.trim()) {
          full = code.length > 8000 ? `${code.slice(0, 8000)}…` : code
          const firstLine = code.split('\n').map((l) => l.trim()).find((l) => l.length > 0) ?? ''
          detail = firstLine.length > 72 ? `${firstLine.slice(0, 72)}…` : firstLine
        } else {
          const q = a.query ?? a.q ?? a.question ?? a.input ?? a.prompt
          if (typeof q === 'string') detail = q
        }
      }
      if (detail && detail.length > 80) detail = `${detail.slice(0, 80)}…`
      steps.push({ id: nid(), kind: 'tool', label: toolLabel(t, rawName), detail, full, status: 'done', group: toolGroup(rawName) })
    } else if (ev.type === 'tool_result' || ev.type === 'observation') {
      const content = typeof ev.content === 'string' ? ev.content : ''
      if (!practiceTask) {
        const tm = (meta.tool_metadata ?? {}) as Record<string, unknown>
        const pt = tm.practice_task as Record<string, unknown> | undefined
        if (pt && typeof pt === 'object' && typeof pt.id === 'string' && typeof pt.count === 'number' && pt.count > 0) {
          practiceTask = { id: pt.id, title: typeof pt.title === 'string' ? pt.title : '', count: pt.count }
        }
      }
      if (content && !isInternalToolResult(content)) {
        for (let i = steps.length - 1; i >= 0; i--) {
          if (steps[i].kind === 'tool' && !steps[i].result) {
            steps[i] = { ...steps[i], result: content.length > 4000 ? `${content.slice(0, 4000)}…` : content }
            break
          }
        }
      }
    } else if (ev.type === 'sources') {
      let count: number | undefined
      if (Array.isArray(meta.sources)) count = meta.sources.length
      else if (typeof meta.count === 'number') count = meta.count
      steps.push({
        id: nid(), kind: 'sources', label: t('chat.sourcesFound'), status: 'done',
        detail: count !== undefined ? t('chat.sourcesCount', { count }) : undefined,
      })
    } else if (ev.type === 'wait_for_input') {
      const askUser = (meta.ask_user ?? {}) as Record<string, unknown>
      if (askUser.host_exec) {
        const questions = (askUser.questions ?? []) as Array<Record<string, unknown>>
        const q = questions[0] ?? {}
        const options = (q.options ?? []) as Array<{ label?: string }>
        waits.push({
          card: askUser.host_exec as unknown as HostExecCardData,
          allow: String(options[0]?.label ?? t('chat.host.allowFallback')),
          deny: String(options[1]?.label ?? t('chat.host.denyFallback')),
          questionId: String(q.id ?? ''),
        })
        steps.push({ id: nid(), kind: 'progress', label: t('chat.waitingApproval'), status: 'done', group: 'wait' })
      } else {
        const askCard = parseAskCard(askUser, '')
        if (askCard) {
          askWaits.push(askCard)
          steps.push({ id: nid(), kind: 'progress', label: t('chat.waitingAnswer'), status: 'done', group: 'wait' })
        }
      }
    } else if (ev.type === 'progress' && meta.ask_user_resolved) {
      const answers = (meta.answers ?? []) as Array<{ questionId?: string; text?: string }>
      if (answers[0]?.text) resolutions.push(String(answers[0].text))
      const byId: Record<string, string> = {}
      for (const a of answers) {
        if (a.questionId && a.text) byId[String(a.questionId)] = String(a.text)
      }
      if (Object.keys(byId).length) askResolutions.push(byId)
    } else if (ev.type === 'done') {
      usage = parseUsage(meta.usage_summary) ?? usage
    }
  }
  let pendingInput: PendingInput | undefined
  if (waits.length > 0) {
    // One card per bubble in the live UI (a later wait replaces the
    // earlier one), so the last wait + its recorded answer wins.
    const idx = waits.length - 1
    const w = waits[idx]
    const answer = resolutions[idx]
    pendingInput = {
      turnId: '',
      questionId: w.questionId,
      allowLabel: w.allow,
      denyLabel: w.deny,
      card: w.card,
      decision: answer ? (answer === w.allow ? 'approved' : 'denied') : 'expired',
    }
  }
  let askCard: AskCardData | undefined
  if (askWaits.length > 0) {
    const idx = askWaits.length - 1
    const answers = askResolutions[idx]
    askCard = {
      ...askWaits[idx],
      ...(answers ? { answers } : {}),
      state: answers ? 'submitted' as const : 'expired' as const,
    }
  }
  const durationMs = m.trace?.started_at && m.trace?.ended_at
    ? Math.round((m.trace.ended_at - m.trace.started_at) * 1000)
    : undefined
  const { events: _events, trace: _trace, ...rest } = m
  return {
    ...rest,
    ...(steps.length ? { activity: steps } : {}),
    ...(practiceTask ? { practiceTask } : {}),
    ...(pendingInput ? { pendingInput } : {}),
    ...(askCard ? { askCard } : {}),
    ...(usage ? { usage } : {}),
    ...(durationMs ? { durationMs } : {}),
  }
}

// Chat app: talks to the backend over the unified WebSocket (/ws,
// protocol 2.0). Auth rides on the session cookie automatically.
export function ChatApp() {
  const [msgs, setMsgs] = useState<Msg[]>([])
  const [input, setInput] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [mode, setMode] = useState<Mode>(MODES[0])
  // Agent thinking level (reasoning_effort of the active model profile).
  // Persisted server-side in the settings catalog, so it survives across
  // sessions and devices; 'unavailable' = the catalog could not be read.
  const [thinkLevel, setThinkLevel] = useState<ThinkingLevel>('auto')
  const [thinkState, setThinkState] = useState<'loading' | 'ready' | 'saving' | 'unavailable'>('loading')
  const [thinkErr, setThinkErr] = useState('')
  // Interface language from Settings > Tampilan (per user,
  // chiron-lang:<user>). It drives this window's strings and the STT
  // locale ONLY — the AI reply language is detected per message from
  // the text the user sends (see startTurn).
  const [me, setMe] = useState('')
  // Admin accounts get the thinking-level picker in the composer menu;
  // regular accounts run on the server's automatic default and never
  // see it (user decision, 28 Nov 2026).
  const [isAdmin, setIsAdmin] = useState(false)
  // Who to address in the empty-state greeting: the account's display
  // name ("Nama") when set, else the username (namaTampil's rule).
  const [myName, setMyName] = useState('')
  const { t, lang } = useT(me)
  const { openApp } = useShell()
  // Clock format preference (12/24h) drives the under-bubble timestamps.
  const [uiPrefs] = useUiPrefs(me)
  const tRef = useRef(t)
  tRef.current = t
  // Last confidently detected language in THIS conversation: the
  // fallback when a new message is too short or mixed to detect.
  const lastDetectedRef = useRef<string | null>(null)
  // AI personalization (Settings > AI): a locked reply language wins
  // over per-message detection; the default mode is applied on mount.
  const replyLangRef = useRef<string | null>(null)
  const [pending, setPending] = useState<PendingFile[]>([])
  const [listening, setListening] = useState(false)
  const wsRef = useRef<WebSocket | null>(null)
  const sessionRef = useRef<string | null>(null)
  const firstUserTextRef = useRef('')
  const turnStartRef = useRef(0)
  // Streaming seam state: segBreakRef is set by any tool/stage activity
  // that lands between two content segments of the running turn;
  // streamTextRef mirrors the accumulated answer text so the seam
  // decision is made once, outside the state updater.
  const segBreakRef = useRef(false)
  const streamTextRef = useRef('')
  // True between dispatching a turn and its terminal event; lets a
  // socket close mid-turn be recognised as an answer failure.
  const turnActiveRef = useRef(false)
  // A regenerate whose old answer was already cleared from the UI: if
  // the server rejects it, the old answer is restored from here. The
  // payload is kept so a "still recovering" rejection (the server
  // briefly refuses regenerate right after a turn's done event) can be
  // retried automatically (up to twice, with growing waits).
  const pendingRegenRef = useRef<{ idx: number; old: Msg; payload?: string; sessionId?: string; retried?: number } | null>(null)
  // A failed-turn resend running through the server regenerate path:
  // if the server answers "nothing_to_regenerate", the turn's user row
  // was never persisted and the resend falls back to a plain dispatch.
  const resendFallbackRef = useRef<{ userIdx: number; retry: TurnRetry; payload?: string; sessionId?: string; retried?: number } | null>(null)
  const stepSeqRef = useRef(0)
  const bottomRef = useRef<HTMLDivElement>(null)
  const taRef = useRef<HTMLTextAreaElement>(null)
  const fileRef = useRef<HTMLInputElement>(null)
  const recRef = useRef<SpeechRec | null>(null)
  const recBaseRef = useRef('')

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth' })
  }, [msgs])

  useEffect(() => () => { wsRef.current?.close(); recRef.current?.stop() }, [])

  useEffect(() => {
    let alive = true
    getAuthStatus()
      .then((st) => { if (alive) { setMe(st.username ?? ''); setIsAdmin(!!st.is_admin) } })
      .catch(() => { /* language stays on the device-level value */ })
    getProfile()
      .then((p) => { if (alive) setMyName(namaTampil(p)) })
      .catch(() => { /* greeting falls back to the username */ })
    fetch('/api/chiron/preferences', { credentials: 'include' })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (!alive || !d?.ai) return
        if (d.ai.reply_language === 'id' || d.ai.reply_language === 'en') {
          replyLangRef.current = d.ai.reply_language
        }
        const m = MODES.find((x) => x.id === d.ai.default_mode)
        if (m && d.ai.default_mode !== 'explain') setMode(m)
      })
      .catch(() => { /* personalization stays on defaults */ })
    return () => { alive = false }
  }, [])

  // Load the current thinking level from the settings catalog once.
  useEffect(() => {
    let alive = true
    getCatalog()
      .then((cat) => { if (alive) { setThinkLevel(readThinkingLevel(cat)); setThinkState('ready') } })
      .catch(() => { if (alive) setThinkState('unavailable') })
    return () => { alive = false }
  }, [])

  const changeThinkLevel = async (v: string) => {
    const level = v as ThinkingLevel
    if (level === thinkLevel || thinkState === 'saving') return
    const prev = thinkLevel
    setThinkLevel(level) // optimistic
    setThinkErr('')
    setThinkState('saving')
    try {
      // Re-read the catalog first so a concurrent Settings save is not
      // clobbered; only the active model's reasoning_effort changes.
      const cat = await getCatalog()
      writeThinkingLevel(cat, level)
      await putCatalog(cat)
      setThinkState('ready')
    } catch {
      setThinkLevel(prev)
      setThinkState('ready')
      setThinkErr(t('chat.thinkSaveFailed'))
    }
  }

  // Textarea auto-grow.
  useEffect(() => {
    const ta = taRef.current
    if (!ta) return
    ta.style.height = 'auto'
    ta.style.height = `${Math.min(ta.scrollHeight, 180)}px`
  }, [input])

  const resetConversation = useCallback(() => {
    setMsgs([])
    setInput('')
    setPending([])
    setError('')
    setBusy(false)
    sessionRef.current = null
    lastDetectedRef.current = null
    turnActiveRef.current = false
    segBreakRef.current = false
    streamTextRef.current = ''
    pendingRegenRef.current = null
    resendFallbackRef.current = null
    wsRef.current?.close()
    wsRef.current = null
    window.dispatchEvent(new CustomEvent('chiron-session-active', { detail: null }))
  }, [])

  const applyLoad = useCallback((detail: { sessionId: string; messages: Msg[] } | null) => {
    if (!detail) return
    ;(window as unknown as { __chironPendingLoad?: unknown }).__chironPendingLoad = null
    setMsgs(detail.messages.map((m) => loadedMsgFromEvents(m, tRef.current)))
    setInput('')
    setPending([])
    setError('')
    setBusy(false)
    sessionRef.current = detail.sessionId
    lastDetectedRef.current = null
    turnActiveRef.current = false
    segBreakRef.current = false
    streamTextRef.current = ''
    pendingRegenRef.current = null
    resendFallbackRef.current = null
    wsRef.current?.close()
    wsRef.current = null
    window.dispatchEvent(new CustomEvent('chiron-session-active', { detail: detail.sessionId }))
  }, [])

  // Sidebar integration: "Percakapan baru" resets us; clicking a past
  // conversation loads it (live event, or a stash when we remount).
  useEffect(() => {
    const onNew = () => resetConversation()
    const onLoad = (e: Event) => applyLoad((e as CustomEvent).detail as { sessionId: string; messages: Msg[] })
    window.addEventListener('chiron-new-chat', onNew)
    window.addEventListener('chiron-load-session', onLoad)
    const stash = (window as unknown as { __chironPendingLoad?: { sessionId: string; messages: Msg[] } }).__chironPendingLoad
    if (stash) applyLoad(stash)
    return () => {
      window.removeEventListener('chiron-new-chat', onNew)
      window.removeEventListener('chiron-load-session', onLoad)
    }
  }, [resetConversation, applyLoad])

  const ensureWs = (): Promise<WebSocket> => {
    const existing = wsRef.current
    if (existing && existing.readyState === WebSocket.OPEN) return Promise.resolve(existing)
    return new Promise((resolve, reject) => {
      const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:'
      const ws = new WebSocket(`${proto}//${window.location.host}/ws`)
      wsRef.current = ws
      ws.onopen = () => resolve(ws)
      ws.onerror = () => reject(new Error(tRef.current('chat.wsFailed')))
      ws.onclose = () => {
        if (wsRef.current === ws) wsRef.current = null
        // A socket that dies mid-turn never delivers a terminal event:
        // surface it as an answer failure on the streaming bubble so the
        // user gets a Resend instead of an endlessly spinning turn.
        if (wsRef.current === null && turnActiveRef.current) {
          turnActiveRef.current = false
          pendingRegenRef.current = null
          resendFallbackRef.current = null
          setBusy(false)
          setMsgs((prev) => prev.map((x, i) => (i === prev.length - 1 && x.role === 'assistant' && x.streaming
            ? { ...x, streaming: false, failed: 'answer' as const, ts: x.ts ?? Date.now() }
            : x)))
        }
      }
      ws.onmessage = (ev) => {
        let m: Record<string, unknown>
        try { m = JSON.parse(ev.data as string) } catch { return }
        const t = m.type as string
        const meta = (m.metadata ?? {}) as Record<string, unknown>
        // --- Thinking / work-progress patch helpers (last assistant msg) ---
        const nextId = () => `s${(stepSeqRef.current += 1)}`
        const patchLast = (fn: (msg: Msg) => Msg) => {
          setMsgs((prev) => {
            if (prev.length === 0) return prev
            const copy = [...prev]
            const last = copy[copy.length - 1]
            if (!last || last.role !== 'assistant') return prev
            copy[copy.length - 1] = fn(last)
            return copy
          })
        }
        const closeActives = (msg: Msg): Msg => (msg.activity?.some((s) => s.status === 'active')
          ? { ...msg, activity: msg.activity.map((s) => (s.status === 'active' ? { ...s, status: 'done' as const } : s)) }
          : msg)
        // A turn that ends while an approval card is still undecided
        // expires the card: the command never ran, and the card folds
        // into its resolved one-line form.
        const expirePending = (msg: Msg): Msg => {
          let next = msg
          if (next.pendingInput && !next.pendingInput.decision) {
            next = { ...next, pendingInput: { ...next.pendingInput, decision: 'expired' as const } }
          }
          if (next.askCard && next.askCard.state === 'pending') {
            next = { ...next, askCard: { ...next.askCard, state: 'expired' as const } }
          }
          return next
        }
        // Generated images (imagegen tool artifacts) ride tool_result /
        // sources events; collect them onto the bubble so the picture
        // shows inline, not just as a filename in the answer text.
        const collectImages = (msg: Msg): Msg => {
          const raw: unknown[] = []
          if (t === 'sources' && Array.isArray(meta.sources)) raw.push(...(meta.sources as unknown[]))
          const tm = (meta.tool_metadata ?? {}) as Record<string, unknown>
          if (Array.isArray(tm.artifacts)) raw.push(...(tm.artifacts as unknown[]))
          if (Array.isArray(tm.workspace_items)) raw.push(...(tm.workspace_items as unknown[]))
          const imgs: MsgAttachment[] = []
          for (const e of raw) {
            if (!e || typeof e !== 'object') continue
            const r = e as Record<string, unknown>
            const url = typeof r.url === 'string' ? r.url : ''
            const mime = typeof r.mime_type === 'string' ? r.mime_type : ''
            if (!url || !mime.startsWith('image/')) continue
            imgs.push({ filename: typeof r.filename === 'string' ? r.filename : 'image', type: 'image', url, mime })
          }
          if (!imgs.length) return msg
          const existing = msg.attachments ?? []
          const seen = new Set(existing.map((a) => a.url).filter(Boolean))
          const fresh = imgs.filter((a) => !seen.has(a.url))
          if (!fresh.length) return msg
          return { ...msg, attachments: [...existing, ...fresh] }
        }
        // Practice task saved by the save_practice_task tool in this
        // turn: attach it to the bubble so the card (count + open in
        // Task & Practice) renders under the reply, instead of the
        // questions being printed as text.
        const collectPracticeTask = (msg: Msg): Msg => {
          if (msg.practiceTask) return msg
          const tm = (meta.tool_metadata ?? {}) as Record<string, unknown>
          const pt = tm.practice_task as Record<string, unknown> | undefined
          if (!pt || typeof pt !== 'object') return msg
          const id = typeof pt.id === 'string' ? pt.id : ''
          const count = typeof pt.count === 'number' ? pt.count : 0
          if (!id || count <= 0) return msg
          return { ...msg, practiceTask: { id, title: typeof pt.title === 'string' ? pt.title : '', count } }
        }
        const addStep = (msg: Msg, step: ActivityStep, closePrev: boolean): Msg => {
          let acts = msg.activity ?? []
          if (closePrev) {
            acts = acts.map((s) => (s.status === 'active' && (s.kind === 'stage' || s.kind === 'tool')
              ? { ...s, status: 'done' as const }
              : s))
          }
          return { ...msg, activity: [...acts, step] }
        }
        // Timeline upsert: a step whose group matches the LAST step's
        // group merges into it (latest label/detail win) instead of
        // appending a near-duplicate row.
        const upsertStep = (msg: Msg, step: ActivityStep, closePrev: boolean): Msg => {
          const acts = msg.activity ?? []
          const last = acts[acts.length - 1]
          if (step.group && last && last.group === step.group) {
            const merged: ActivityStep = {
              ...last,
              label: step.label || last.label,
              detail: step.detail ?? last.detail,
              full: step.full ?? last.full,
              result: step.result ?? last.result,
              kind: last.kind === 'tool' || step.kind === 'tool' ? 'tool' : last.kind,
              status: step.status === 'active' || last.status === 'active' ? 'active' : 'done',
            }
            return { ...msg, activity: [...acts.slice(0, -1), merged] }
          }
          return addStep(msg, step, closePrev)
        }
        const closeGroup = (msg: Msg, group: string): Msg => {
          const acts = msg.activity ?? []
          const idx = acts.map((s, i) => (s.group === group && s.status === 'active' ? i : -1)).filter((i) => i >= 0).pop()
          if (idx === undefined) return msg
          return { ...msg, activity: acts.map((s, i) => (i === idx ? { ...s, status: 'done' as const } : s)) }
        }
        if (t === 'session' && typeof m.session_id === 'string') {
          sessionRef.current = m.session_id
          window.dispatchEvent(new CustomEvent('chiron-session-active', { detail: m.session_id }))
          // Provisional title from the first user message so the list
          // names the conversation immediately; the LLM title arrives
          // later as session_meta and replaces it.
          const provisional = firstUserTextRef.current.trim().replace(/\s+/g, ' ')
          if (provisional) {
            window.dispatchEvent(new CustomEvent('chiron-session-title', {
              detail: { id: m.session_id, title: provisional.length > 50 ? `${provisional.slice(0, 50)}…` : provisional, provisional: true },
            }))
          }
          window.dispatchEvent(new CustomEvent('chiron-sessions-refresh'))
        }
        if (t === 'session_meta') {
          const title = typeof meta.title === 'string' ? meta.title : (typeof m.content === 'string' ? m.content : '')
          const sid = typeof meta.session_id === 'string' ? meta.session_id : sessionRef.current
          if (title && sid) {
            window.dispatchEvent(new CustomEvent('chiron-session-title', { detail: { id: sid, title } }))
          }
          window.dispatchEvent(new CustomEvent('chiron-sessions-refresh'))
        }
        if (t === 'thinking' && typeof m.content === 'string' && m.content) {
          const delta = m.content
          patchLast((msg) => ({
            ...msg,
            thinking: (msg.thinking ?? '') + delta,
            // Open while only reasoning exists; never force-open over an
            // answer that is already flowing.
            showThinking: msg.text ? msg.showThinking : true,
          }))
        }
        if (t === 'stage_start') {
          segBreakRef.current = true
          const stage = String(m.stage ?? meta.stage ?? meta.stage_name ?? '')
          const group = stageGroup(stage)
          const label = group === 'thinking' ? tRef.current('chat.thinking') : stageLabel(tRef.current, stage)
          patchLast((msg) => upsertStep(msg, { id: nextId(), kind: 'stage', label, status: 'active', group }, true))
        }
        if (t === 'stage_end') {
          segBreakRef.current = true
          const label = stageLabel(tRef.current, String(m.stage ?? meta.stage ?? meta.stage_name ?? ''))
          patchLast((msg) => {
            const acts = msg.activity ?? []
            let idx = -1
            for (let i = acts.length - 1; i >= 0; i--) {
              if (acts[i].status === 'active' && acts[i].label === label) { idx = i; break }
            }
            if (idx < 0) {
              for (let i = acts.length - 1; i >= 0; i--) {
                if (acts[i].status === 'active' && acts[i].kind === 'stage') { idx = i; break }
              }
            }
            if (idx < 0) return msg
            return { ...msg, activity: acts.map((s, i) => (i === idx ? { ...s, status: 'done' as const } : s)) }
          })
        }
        if (t === 'tool_call') {
          segBreakRef.current = true
          let rawName = String(meta.tool_name ?? meta.tool ?? meta.name ?? '')
          if (!rawName && typeof m.source === 'string' && m.source.includes(':')) {
            rawName = m.source.split(':').pop() ?? ''
          }
          if (!rawName) rawName = 'tool'
          let detail: string | undefined
          let full: string | undefined
          let args = (meta.arguments ?? meta.args ?? meta.input) as unknown
          if (typeof args === 'string' && args.trim().startsWith('{')) {
            try { args = JSON.parse(args) as unknown } catch { /* keep the raw string */ }
          }
          if (typeof args === 'string') detail = args
          else if (args && typeof args === 'object') {
            const a = args as Record<string, unknown>
            // Command-shaped tools (exec and friends): the row shows a
            // one-line summary of the command; the full command rides
            // along so the row can be clicked open (mono block).
            const code = a.code ?? a.command ?? a.cmd
            if (typeof code === 'string' && code.trim()) {
              full = code.length > 8000 ? `${code.slice(0, 8000)}…` : code
              const firstLine = code.split('\n').map((l) => l.trim()).find((l) => l.length > 0) ?? ''
              detail = firstLine.length > 72 ? `${firstLine.slice(0, 72)}…` : firstLine
            } else {
              const q = a.query ?? a.q ?? a.question ?? a.input ?? a.prompt
              if (typeof q === 'string') detail = q
            }
          }
          if (detail && detail.length > 80) detail = `${detail.slice(0, 80)}…`
          patchLast((msg) => upsertStep(msg, { id: nextId(), kind: 'tool', label: toolLabel(tRef.current, rawName), detail, full, status: 'active', group: toolGroup(rawName) }, true))
        }
        if (t === 'tool_result' || t === 'observation') {
          segBreakRef.current = true
          patchLast((msg) => collectImages(msg))
          patchLast((msg) => collectPracticeTask(msg))
          const content = typeof m.content === 'string' ? m.content : ''
          patchLast((msg) => {
            const acts = msg.activity ?? []
            let idx = -1
            for (let i = acts.length - 1; i >= 0; i--) {
              if (acts[i].status === 'active' && acts[i].kind === 'tool') { idx = i; break }
            }
            if (idx < 0) return msg
            return {
              ...msg,
              activity: acts.map((s, i) => {
                if (i !== idx) return s
                const doneStep: ActivityStep = { ...s, status: 'done' }
                if (t === 'observation' && !doneStep.detail && content && content.length <= 120) doneStep.detail = content
                // The result text (capped for the UI) rides on the step
                // so the expanded row can show its summary/exit.
                if (content && !isInternalToolResult(content)) doneStep.result = content.length > 4000 ? `${content.slice(0, 4000)}…` : content
                return doneStep
              }),
            }
          })
        }
        if (t === 'progress' && typeof m.content === 'string' && m.content.trim()) {
          segBreakRef.current = true
          const mapped = mapProgress(m.content, tRef.current)
          if (mapped.closeOnly) {
            patchLast((msg) => closeGroup(msg, mapped.group))
          } else {
            patchLast((msg) => upsertStep(msg, {
              id: nextId(), kind: 'progress', label: mapped.label,
              detail: mapped.detail, status: mapped.status, group: mapped.group,
            }, false))
          }
        }
        if (t === 'sources') {
          segBreakRef.current = true
          patchLast((msg) => collectImages(msg))
          patchLast((msg) => collectPracticeTask(msg))
          let count: number | undefined
          if (Array.isArray(meta.sources)) count = meta.sources.length
          else if (Array.isArray(m.sources)) count = (m.sources as unknown[]).length
          else if (typeof meta.count === 'number') count = meta.count
          else if (typeof meta.source_count === 'number') count = meta.source_count
          else if (typeof meta.total === 'number') count = meta.total
          patchLast((msg) => {
            const acts = msg.activity ?? []
            const detail = count !== undefined ? tRef.current('chat.sourcesCount', { count }) : undefined
            const idx = acts.findIndex((s) => s.kind === 'sources')
            if (idx >= 0) {
              return { ...msg, activity: acts.map((s, i) => (i === idx ? { ...s, detail: detail ?? s.detail } : s)) }
            }
            return { ...msg, activity: [...acts, { id: nextId(), kind: 'sources' as const, label: tRef.current('chat.sourcesFound'), detail, status: 'done' as const }] }
          })
        }
        if (t === 'wait_for_input') {
          segBreakRef.current = true
          // The turn parked for user input. Host-exec approvals carry the
          // card data inside metadata.ask_user.host_exec; generic ask_user
          // pauses carry questions the user answers on the AskCard.
          const askUser = (meta.ask_user ?? {}) as Record<string, unknown>
          const isHost = !!askUser.host_exec
          patchLast((msg) => addStep(msg, {
            id: nextId(), kind: 'progress',
            label: isHost ? tRef.current('chat.waitingApproval') : tRef.current('chat.waitingAnswer'),
            status: 'active', group: 'wait',
          }, false))
          if (isHost) {
            const questions = (askUser.questions ?? []) as Array<Record<string, unknown>>
            const q = questions[0] ?? {}
            const options = (q.options ?? []) as Array<{ label?: string }>
            const card = askUser.host_exec as unknown as HostExecCardData
            patchLast((msg) => ({
              ...msg,
              pendingInput: {
                turnId: String(m.turn_id ?? ''),
                questionId: String(q.id ?? ''),
                allowLabel: String(options[0]?.label ?? tRef.current('chat.host.allowFallback')),
                denyLabel: String(options[1]?.label ?? tRef.current('chat.host.denyFallback')),
                card,
              },
            }))
          } else {
            const askCard = parseAskCard(askUser, String(m.turn_id ?? ''))
            if (askCard) patchLast((msg) => ({ ...msg, askCard }))
          }
        }
        if (t === 'content' && typeof m.content === 'string') {
          // Segment seam: if tool/stage activity landed since the last
          // content chunk, this chunk opens a NEW segment of the answer;
          // appendContent joins it with a paragraph break when needed.
          // The decision is computed once here (not inside the updater)
          // against the mirrored accumulated text.
          const joined = appendContent(streamTextRef.current, m.content, segBreakRef.current)
          const delta = joined.slice(streamTextRef.current.length)
          if (m.content) segBreakRef.current = false
          streamTextRef.current = joined
          setMsgs((prev) => {
            const copy = [...prev]
            const last = copy[copy.length - 1]
            if (last && last.role === 'assistant' && last.streaming) {
              const first = last.text.length === 0 && delta.length > 0
              let next: Msg = { ...last, text: last.text + delta }
              if (first) {
                // The answer is flowing: work steps finish and the thinking
                // block folds itself away (the user can reopen it).
                next = closeActives(next)
                if (next.thinking) next = { ...next, showThinking: false }
              }
              copy[copy.length - 1] = next
            }
            return copy
          })
        }
        if (t === 'result') {
          if (meta.outline_preview) {
            const outline: Outline = {
              topic: String(meta.topic ?? ''),
              items: ((meta.sub_topics ?? []) as Array<{ title: string; overview: string }>),
              config: (meta.research_config as Record<string, unknown> | null) ?? null,
              state: 'editing',
            }
            setMsgs((prev) => {
              const copy = [...prev]
              const last = copy[copy.length - 1]
              if (last && last.role === 'assistant') {
                copy[copy.length - 1] = {
                  ...last,
                  outline,
                  text: last.text || tRef.current('chat.outlineIntro'),
                }
              }
              return copy
            })
          } else {
            // A finished research (or other capability) result: close any
            // open outline and adopt the report text if nothing streamed.
            const response = typeof meta.response === 'string' ? meta.response : ''
            if (response && !streamTextRef.current) streamTextRef.current = response
            setMsgs((prev) => prev.map((x) => {
              if (x.role !== 'assistant') return x
              const outline = x.outline && x.outline.state === 'researching'
                ? { ...x.outline, state: 'done' as const }
                : x.outline
              return { ...x, outline, text: x.text || response || x.text }
            }))
          }
        }
        if (t === 'error') {
          turnActiveRef.current = false
          pendingRegenRef.current = null
          resendFallbackRef.current = null
          // The history-budget failure gets the friendly card on the
          // bubble, never the raw server string in the error line.
          const isBudget = meta.error_code === 'history_budget_exceeded'
          if (!isBudget) {
            setError(typeof m.content === 'string' ? m.content : tRef.current('chat.errorTurn'))
          }
          setBusy(false)
          const dur = turnStartRef.current ? Date.now() - turnStartRef.current : undefined
          setMsgs((prev) => prev.map((x, i) => {
            if (i !== prev.length - 1 || x.role !== 'assistant') return { ...x, streaming: false }
            return {
              ...expirePending(closeActives(x)),
              streaming: false,
              failed: 'answer' as const,
              ...(isBudget ? { budgetExceeded: true } : {}),
              ts: x.ts ?? Date.now(),
              showThinking: x.thinking ? false : x.showThinking,
              durationMs: x.durationMs ?? dur,
            }
          }))
        }
        if (t === 'protocol_error') {
          // WS-level rejection (no turn was started/continued). The one
          // expected case is a regenerate the server refuses: a failed
          // turn resend falls back to a plain dispatch when the user row
          // was never persisted; a plain regenerate restores the old
          // answer it had already cleared from the UI.
          const code = typeof m.error_code === 'string' ? m.error_code : ''
          const message = typeof m.message === 'string' ? m.message : ''
          const fallback = resendFallbackRef.current
          const pendingRegen = pendingRegenRef.current
          resendFallbackRef.current = null
          pendingRegenRef.current = null
          // The server briefly refuses regenerate while the previous
          // turn is still in its recovery window (retryable). Retry
          // the exact same payload instead of failing the click; the
          // streaming placeholder stays up. Live probing measured the
          // window at a little over 3s after the previous turn's done,
          // longer than a single 2.5s retry reliably covers, so the
          // retry now runs up to twice with growing waits (2.5s, then
          // 4s). Only when both retries are refused does the caller
          // fall through to restoring the old answer.
          if (code === 'regenerate_rejected' && message.includes('active or recovering')) {
            const holder = pendingRegen?.payload ? pendingRegen : (fallback?.payload ? fallback : null)
            if (holder && (holder.retried ?? 0) < 2 && holder.sessionId === sessionRef.current) {
              holder.retried = (holder.retried ?? 0) + 1
              if (holder === pendingRegen) pendingRegenRef.current = pendingRegen
              else resendFallbackRef.current = fallback
              const payload = holder.payload as string
              const wait = holder.retried === 1 ? 2500 : 4000
              window.setTimeout(() => {
                const sock = wsRef.current
                if (sock && sock.readyState === WebSocket.OPEN && sessionRef.current === holder.sessionId) {
                  sock.send(payload)
                } else if (pendingRegenRef.current === holder || resendFallbackRef.current === holder) {
                  pendingRegenRef.current = null
                  resendFallbackRef.current = null
                  turnActiveRef.current = false
                  setBusy(false)
                  if (pendingRegen && holder === pendingRegen) {
                    setMsgs((prev) => prev.map((x, i) => (i === pendingRegen.idx ? pendingRegen.old : x)))
                  }
                }
              }, wait)
              return
            }
          }
          if (code === 'regenerate_rejected' && fallback && message.includes('nothing_to_regenerate')) {
            toast({ kind: 'info', body: tRef.current('chat.regenRejected') })
            void dispatchStartTurn(fallback.retry).catch(() => {
              turnActiveRef.current = false
              setBusy(false)
              setMsgs((prev) => prev.map((x, i) => (i === prev.length - 1 && x.role === 'assistant'
                ? { ...x, streaming: false, failed: 'answer' as const, ts: x.ts ?? Date.now() }
                : x)))
            })
          } else if (pendingRegen || fallback) {
            turnActiveRef.current = false
            setBusy(false)
            setError(message || tRef.current('chat.errorTurn'))
            if (pendingRegen) {
              setMsgs((prev) => prev.map((x, i) => (i === pendingRegen.idx ? pendingRegen.old : x)))
            } else {
              setMsgs((prev) => prev.map((x, i) => (i === prev.length - 1 && x.role === 'assistant'
                ? { ...x, streaming: false, failed: 'answer' as const, ts: x.ts ?? Date.now() }
                : x)))
            }
          } else if (code === 'regenerate_rejected' && turnActiveRef.current) {
            // A rejection with no tracked regenerate/resend (e.g. a
            // history-loaded turn without a stored payload): never
            // leave the placeholder streaming forever.
            turnActiveRef.current = false
            setBusy(false)
            setError(message || tRef.current('chat.errorTurn'))
            setMsgs((prev) => prev.map((x, i) => (i === prev.length - 1 && x.role === 'assistant'
              ? { ...x, streaming: false, failed: 'answer' as const, ts: x.ts ?? Date.now() }
              : x)))
          }
        }
        if (t === 'done') {
          // The list must reflect the finished turn (title, time,
          // order) without a manual refresh; session_meta follows
          // with the generated title when there is one.
          window.dispatchEvent(new CustomEvent('chiron-sessions-refresh'))
          turnActiveRef.current = false
          pendingRegenRef.current = null
          resendFallbackRef.current = null
          setBusy(false)
          const dur = turnStartRef.current ? Date.now() - turnStartRef.current : undefined
          const usage = parseUsage(meta.usage_summary)
          const turnStatus = typeof meta.status === 'string' ? meta.status : 'completed'
          const turnFailed = turnStatus === 'failed' || turnStatus === 'cancelled'
          const isBudget = meta.error_code === 'history_budget_exceeded'
          if (turnFailed && !isBudget && typeof meta.error === 'string' && meta.error) setError(meta.error)
          const userMid = typeof meta.user_message_id === 'number' ? meta.user_message_id : undefined
          const asstMid = typeof meta.assistant_message_id === 'number' ? meta.assistant_message_id : undefined
          setMsgs((prev) => prev.map((x, i) => {
            if (i === prev.length - 2 && x.role === 'user' && userMid !== undefined) {
              return { ...x, serverId: userMid }
            }
            if (i !== prev.length - 1 || x.role !== 'assistant') return { ...x, streaming: false }
            return {
              ...expirePending(closeActives(x)),
              streaming: false,
              ...(turnFailed ? { failed: 'answer' as const } : { failed: undefined }),
              ...(isBudget ? { budgetExceeded: true } : {}),
              ...(usage ? { usage } : {}),
              ...(asstMid !== undefined ? { serverId: asstMid } : {}),
              ts: x.ts ?? Date.now(),
              showThinking: x.thinking ? false : x.showThinking,
              durationMs: x.durationMs ?? dur,
            }
          }))
        }
      }
    })
  }

  // Wire dispatch shared by a fresh send and by resends that reuse the
  // bubbles already on screen. Throws when the socket cannot be opened
  // or written; callers translate that into their failure state.
  const dispatchStartTurn = async (r: TurnRetry): Promise<void> => {
    const ws = await ensureWs()
    ws.send(JSON.stringify({
      type: 'start_turn',
      protocol_version: '2.0',
      content: r.text,
      capability: r.capability,
      language: r.lang,
      ...(r.config ? { config: r.config } : {}),
      ...(r.wireAtts && r.wireAtts.length > 0 ? { attachments: r.wireAtts } : {}),
      session_id: sessionRef.current,
      knowledge_bases: ['library'],
      // Opt in to long-term memory: without memory_references the
      // turn executor never injects the consolidated L3 docs.
      memory_references: ['recent', 'profile', 'scope', 'preferences'],
    }))
    turnActiveRef.current = true
  }

  const startTurn = async (
    text: string,
    capability: string,
    config: Record<string, unknown> | undefined,
    modeLabel?: string,
    wireAtts?: WireAttachment[],
    msgAtts?: MsgAttachment[],
  ) => {
    setError('')
    if (!sessionRef.current) firstUserTextRef.current = text
    turnStartRef.current = Date.now()
    segBreakRef.current = false
    streamTextRef.current = ''
    // The reply language follows THIS message: detect it from the text
    // being sent; when detection is unsure, keep the conversation's
    // last detected language, and only then the interface language.
    const detected = detectLanguage(text)
    if (detected) lastDetectedRef.current = detected
    const turnLang = replyLangRef.current ?? detected ?? lastDetectedRef.current ?? lang
    const retry: TurnRetry = { text, capability, config, modeLabel, wireAtts, msgAtts, lang: turnLang }
    setMsgs((prev) => [...prev,
      { role: 'user', text, mode: modeLabel, attachments: msgAtts, ts: Date.now(), retry },
      { role: 'assistant', text: '', streaming: true, thinking: '', activity: [], startedAt: Date.now(), showActivity: true }])
    setBusy(true)
    try {
      await dispatchStartTurn(retry)
    } catch (ex) {
      // The message never reached the server: drop the empty assistant
      // placeholder and pin the failure (with a Resend) on the user
      // bubble itself.
      setError(ex instanceof Error ? ex.message : t('chat.sendFailed'))
      setBusy(false)
      setMsgs((prev) => {
        const copy = [...prev]
        const last = copy[copy.length - 1]
        if (last && last.role === 'assistant' && last.streaming && !last.text) copy.pop()
        const u = copy[copy.length - 1]
        if (u && u.role === 'user') copy[copy.length - 1] = { ...u, failed: 'send' as const }
        return copy
      })
    }
  }

  const send = async (e?: React.FormEvent) => {
    e?.preventDefault()
    const text = input.trim()
    if ((!text && pending.length === 0) || busy) return
    const files = pending
    try {
      const wireAtts: WireAttachment[] = []
      const msgAtts: MsgAttachment[] = []
      for (const p of files) {
        const base64 = await readBase64(p.file)
        const type = p.file.type.startsWith('image/') ? 'image' : p.file.type === 'application/pdf' ? 'pdf' : 'file'
        wireAtts.push({ type, base64, filename: p.file.name, mime_type: p.file.type || 'application/octet-stream', id: uid() })
        msgAtts.push({ filename: p.file.name, type })
      }
      // Clear the composer only once the attachments are safely read;
      // a read failure keeps the draft intact for another try.
      setInput('')
      setPending([])
      await startTurn(text, mode.capability, mode.config,
        mode.id === 'explain' ? undefined : mode.label,
        wireAtts, msgAtts.length > 0 ? msgAtts : undefined)
    } catch (ex) {
      setError(ex instanceof Error ? ex.message : t('chat.attachFailed'))
    }
  }

  const copyAnswer = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text)
      toast({ kind: 'success', body: t('chat.copied') })
    } catch {
      toast({ kind: 'error', body: t('chat.copyFailed') })
    }
  }

  // "Jawab ulang": the server's native regenerate re-runs the session's
  // last user message in place (the old answer is deleted server-side,
  // the question row is kept, attachments replay from the stored row).
  // The bubble is swapped for a fresh streaming placeholder; if the
  // server rejects the request, the old answer is restored untouched.
  const regenerate = async (idx: number) => {
    // pendingRegenRef is assigned synchronously below, before the
    // first await, so it doubles as the in-flight guard: a second
    // invocation in the same tick (double click before the busy state
    // lands) returns here instead of dispatching a duplicate
    // regenerate that the server would reject mid-stream, which
    // could restore the old answer over the streaming bubble.
    if (busy || pendingRegenRef.current || idx !== msgs.length - 1) return
    const sid = sessionRef.current
    const old = msgs[idx]
    if (!sid || !old || old.role !== 'assistant') return
    const userMsg = msgs[idx - 1]
    const turnLang = replyLangRef.current ?? userMsg?.retry?.lang ?? lastDetectedRef.current ?? lang
    setError('')
    turnStartRef.current = Date.now()
    segBreakRef.current = false
    streamTextRef.current = ''
    pendingRegenRef.current = { idx, old }
    setMsgs((prev) => prev.map((x, i) => (i === idx
      ? { role: 'assistant' as const, text: '', streaming: true, thinking: '', activity: [], startedAt: Date.now(), showActivity: true }
      : x)))
    setBusy(true)
    try {
      const ws = await ensureWs()
      const payload = JSON.stringify({
        type: 'regenerate',
        protocol_version: '2.0',
        session_id: sid,
        overrides: {
          knowledge_bases: ['library'],
          language: turnLang,
          ...(userMsg?.retry?.config ? { config: userMsg.retry.config } : {}),
        },
      })
      pendingRegenRef.current = { idx, old, payload, sessionId: sid }
      ws.send(payload)
      turnActiveRef.current = true
    } catch (ex) {
      pendingRegenRef.current = null
      setBusy(false)
      setError(ex instanceof Error ? ex.message : t('chat.sendFailed'))
      setMsgs((prev) => prev.map((x, i) => (i === idx ? old : x)))
    }
  }

  // "Kirim ulang" for a failed turn. A send failure never reached the
  // server, so the stored payload is dispatched again as-is. An answer
  // failure did reach it: the server's persisted-turn resend (the
  // regenerate path with replay_snapshot) re-runs the exact original
  // request against the stored question row; only when the server
  // reports the row was never persisted does the protocol_error
  // handler fall back to a plain dispatch of the stored payload.
  const resend = async (idx: number) => {
    if (busy) return
    const m = msgs[idx]
    if (!m?.failed) return
    setError('')
    turnStartRef.current = Date.now()
    segBreakRef.current = false
    streamTextRef.current = ''
    if (m.failed === 'send') {
      const r = m.retry
      if (!r) return
      setMsgs((prev) => {
        const copy = [...prev]
        copy[idx] = { ...copy[idx], failed: undefined }
        copy.splice(idx + 1, 0, { role: 'assistant' as const, text: '', streaming: true, thinking: '', activity: [], startedAt: Date.now(), showActivity: true })
        return copy
      })
      setBusy(true)
      try {
        await dispatchStartTurn(r)
      } catch (ex) {
        setBusy(false)
        setError(ex instanceof Error ? ex.message : t('chat.sendFailed'))
        setMsgs((prev) => {
          const copy = [...prev]
          const a = copy[idx + 1]
          if (a && a.role === 'assistant' && a.streaming && !a.text) copy.splice(idx + 1, 1)
          if (copy[idx]) copy[idx] = { ...copy[idx], failed: 'send' as const }
          return copy
        })
      }
      return
    }
    // Answer failure on the assistant bubble at idx; its question is at idx-1.
    const userMsg = msgs[idx - 1]
    const sid = sessionRef.current
    setMsgs((prev) => prev.map((x, i) => (i === idx
      ? { role: 'assistant' as const, text: '', streaming: true, thinking: '', activity: [], startedAt: Date.now(), showActivity: true }
      : x)))
    setBusy(true)
    if (sid && userMsg?.role === 'user') {
      try {
        const ws = await ensureWs()
        const payload = JSON.stringify({
          type: 'regenerate',
          protocol_version: '2.0',
          session_id: sid,
          overrides: {
            replay_snapshot: true,
            knowledge_bases: ['library'],
            ...(userMsg.retry?.lang ? { language: userMsg.retry.lang } : {}),
          },
        })
        resendFallbackRef.current = userMsg.retry
          ? { userIdx: idx - 1, retry: userMsg.retry, payload, sessionId: sid }
          : null
        ws.send(payload)
        turnActiveRef.current = true
        return
      } catch {
        resendFallbackRef.current = null
        // fall through to the plain dispatch below
      }
    }
    if (userMsg?.retry) {
      try {
        await dispatchStartTurn(userMsg.retry)
      } catch (ex) {
        setBusy(false)
        setError(ex instanceof Error ? ex.message : t('chat.sendFailed'))
        setMsgs((prev) => prev.map((x, i) => (i === idx
          ? { ...x, streaming: false, failed: 'answer' as const, ts: x.ts ?? Date.now() }
          : x)))
      }
    } else {
      // Nothing to replay with (history-loaded turn without a stored
      // payload and no session): put the failure marker back.
      setBusy(false)
      setMsgs((prev) => prev.map((x, i) => (i === idx ? { ...m } : x)))
    }
  }

  // Budget card action: fold the older exchanges into the stored
  // summary on the server, then resend the failed turn against the
  // compacted history. Throws when the compact call itself fails so
  // the card can show its retry note; the resend path reports its own
  // failures on the bubble as usual.
  const compactAndResend = async (idx: number) => {
    const sid = sessionRef.current
    if (!sid) throw new Error('no active session')
    const out = await compactSession(sid, lang)
    if (out.compacted) toast({ kind: 'success', body: t('chat.budget.compacted') })
    await resend(idx)
  }

  const addFiles = (files: File[]) => {
    const next: PendingFile[] = []
    for (const raw of files) {
      // Clipboard blobs can arrive nameless; give them a usable name so
      // the chip and the wire attachment carry one.
      const f = raw.name
        ? raw
        : new File([raw], `paste-${new Date().toISOString().replace(/[:.]/g, '-')}.${(raw.type.split('/')[1] || 'bin').replace('jpeg', 'jpg')}`, { type: raw.type })
      if (f.size > MAX_ATTACH_BYTES) {
        setError(t('chat.tooBig', { name: f.name }))
        continue
      }
      next.push({ id: uid(), file: f })
    }
    if (next.length > 0) setPending((prev) => [...prev, ...next])
  }

  const onPickFiles = (list: FileList | null) => {
    if (!list) return
    addFiles(Array.from(list))
    if (fileRef.current) fileRef.current.value = ''
  }

  // Paste + drag-drop of files into the chat window. Pasted file data
  // (screenshots, copied files) becomes attachments through the same
  // path as the + button. A paste that is only TEXT shaped like local
  // file paths (what Linux file managers put on the clipboard as text)
  // must not land in the message: block it and hint at the + button /
  // drag-drop instead. Ordinary text paste is never touched.
  const [dragOver, setDragOver] = useState(false)
  // The path-paste hint goes through the global toast system now.
  const showPasteHint = () => toast({ kind: 'info', body: t('chat.paste.pathHint'), duration: 5000 })
  const looksLikePathList = (text: string): boolean => {
    const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
    if (lines.length === 0) return false
    const hasExt = (l: string) => /\.[A-Za-z0-9]{1,10}$/.test(l)
    return lines.every((l) =>
      /^file:\/\//i.test(l)
      || (/^\/(home|Users|tmp|var|mnt|media|opt|root)\//.test(l) && hasExt(l))
      || (/^[A-Za-z]:[\\/]/.test(l) && hasExt(l))
      || (/^~\//.test(l) && hasExt(l)))
  }
  const onPasteCapture = (e: React.ClipboardEvent) => {
    const cd = e.clipboardData
    if (!cd) return
    const files: File[] = []
    for (const item of Array.from(cd.items ?? [])) {
      if (item.kind === 'file') {
        const f = item.getAsFile()
        if (f) files.push(f)
      }
    }
    if (files.length === 0 && cd.files && cd.files.length > 0) files.push(...Array.from(cd.files))
    if (files.length > 0) {
      e.preventDefault()
      addFiles(files)
      return
    }
    const text = cd.getData('text') ?? ''
    if (text && looksLikePathList(text)) {
      e.preventDefault()
      showPasteHint()
    }
  }
  const onDragOverCapture = (e: React.DragEvent) => {
    if (Array.from(e.dataTransfer?.types ?? []).includes('Files')) {
      e.preventDefault()
      setDragOver(true)
    }
  }
  const onDragLeaveCapture = (e: React.DragEvent) => {
    if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragOver(false)
  }
  const onDropCapture = (e: React.DragEvent) => {
    if (Array.from(e.dataTransfer?.types ?? []).includes('Files')) {
      e.preventDefault()
      setDragOver(false)
      addFiles(Array.from(e.dataTransfer.files ?? []))
    }
  }

  const toggleMic = () => {
    if (listening) { recRef.current?.stop(); return }
    const w = window as unknown as { SpeechRecognition?: new () => SpeechRec; webkitSpeechRecognition?: new () => SpeechRec }
    const Ctor = w.SpeechRecognition ?? w.webkitSpeechRecognition
    if (!Ctor) { setError(t('chat.noVoice')); return }
    setError('')
    const rec = new Ctor()
    rec.lang = lang === 'en' ? 'en-US' : 'id-ID'
    rec.interimResults = true
    rec.continuous = true
    recBaseRef.current = input ? `${input.replace(/\s+$/, '')} ` : ''
    rec.onresult = (ev) => {
      let finalStr = ''
      let interimStr = ''
      for (let i = 0; i < ev.results.length; i++) {
        const r = ev.results[i]
        if (r.isFinal) finalStr += r[0].transcript
        else interimStr += r[0].transcript
      }
      setInput(recBaseRef.current + finalStr + interimStr)
    }
    rec.onend = () => setListening(false)
    rec.onerror = () => setListening(false)
    recRef.current = rec
    setListening(true)
    try { rec.start() } catch { setListening(false) }
  }

  // Stage two of a research mode: the user confirmed the proposed outline,
  // so resubmit the topic with confirmed_outline attached (the backend
  // then runs the full research instead of returning another preview).
  const confirmOutline = async (msgIndex: number) => {
    const msg = msgs[msgIndex]
    if (!msg?.outline || busy) return
    const outline = msg.outline
    setMsgs((prev) => prev.map((x, i) => (i === msgIndex && x.outline
      ? { ...x, outline: { ...x.outline, state: 'researching' as const } }
      : x)))
    const base = outline.config ?? mode.config ?? {}
    await startTurn(outline.topic, 'deep_research', { ...base, confirmed_outline: outline.items })
  }

  const dismissOutline = (msgIndex: number) => {
    setMsgs((prev) => prev.map((x, i) => (i === msgIndex && x.outline
      ? { ...x, outline: { ...x.outline, state: 'done' as const } }
      : x)))
  }

  const toggleThinking = (msgIndex: number) => {
    setMsgs((prev) => prev.map((x, i) => (i === msgIndex ? { ...x, showThinking: !x.showThinking } : x)))
  }

  const toggleActivity = (msgIndex: number) => {
    setMsgs((prev) => prev.map((x, i) => (i === msgIndex ? { ...x, showActivity: !x.showActivity } : x)))
  }

  // Answer a host-exec approval card: send the exact option label the
  // server put on the card; the backend verifies it against its own copy
  // of the request before running anything.
  const answerHostExec = (msgIndex: number, approved: boolean) => {
    const pi = msgs[msgIndex]?.pendingInput
    if (!pi || pi.decision) return
    const ws = wsRef.current
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      setError(t('chat.connLost'))
      return
    }
    ws.send(JSON.stringify({
      type: 'submit_user_reply',
      protocol_version: '2.0',
      turn_id: pi.turnId,
      command_id: uid(),
      answers: [{ questionId: pi.questionId, text: approved ? pi.allowLabel : pi.denyLabel }],
    }))
    setMsgs((prev) => prev.map((x, i) => (i === msgIndex && x.pendingInput
      ? {
          ...x,
          pendingInput: { ...x.pendingInput, decision: approved ? 'approved' as const : 'denied' as const },
          activity: (x.activity ?? []).map((s) => (s.status === 'active' && s.label === t('chat.waitingApproval')
            ? { ...s, status: 'done' as const }
            : s)),
        }
      : x)))
  }

  // Answer a generic ask_user card: every question's answer goes back
  // in one submit_user_reply and the parked turn resumes with them.
  const answerAskCard = (msgIndex: number, answers: Record<string, string>) => {
    const card = msgs[msgIndex]?.askCard
    if (!card || card.state !== 'pending') return
    const ws = wsRef.current
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      setError(t('chat.connLost'))
      return
    }
    ws.send(JSON.stringify({
      type: 'submit_user_reply',
      protocol_version: '2.0',
      turn_id: card.turnId,
      command_id: uid(),
      answers: card.questions.map((q) => ({ questionId: q.id, text: answers[q.id] ?? '' })),
    }))
    setMsgs((prev) => prev.map((x, i) => (i === msgIndex && x.askCard
      ? {
          ...x,
          askCard: { ...x.askCard, answers, state: 'submitted' as const },
          activity: (x.activity ?? []).map((s) => (s.status === 'active' && s.label === t('chat.waitingAnswer')
            ? { ...s, status: 'done' as const }
            : s)),
        }
      : x)))
  }

  const pickMode = (m: Mode) => {
    setMode(m)
    taRef.current?.focus()
  }

  const canSend = (input.trim().length > 0 || pending.length > 0) && !busy
  const empty = msgs.length === 0

  // Empty-state rotating card: a fresh random tip / fun fact / quote
  // each time the empty screen opens (and when the UI language
  // changes while it is open); the shuffle button re-rolls in place.
  const [insight, setInsight] = useState<Insight | null>(null)
  useEffect(() => {
    if (empty) setInsight((cur) => pickInsight(lang, cur))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [empty, lang])

  const composer = (
    <div className="fade-up" style={{ width: '100%', maxWidth: 760, margin: '0 auto', animationDelay: '0.14s' }}>
      <form className="composer-card" onSubmit={(e) => void send(e)}>
        {pending.length > 0 && (
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, paddingBottom: 8 }}>
            {pending.map((p) => (
              <span key={p.id} className="attach-chip">
                <Icon name={p.file.type.startsWith('image/') ? 'image' : 'file-text'} size={14} style={{ color: 'var(--muted)' }} />
                <span className="ac-name">{p.file.name}</span>
                <span className="ac-size">{fmtSize(p.file.size)}</span>
                <button type="button" aria-label={t('chat.removeAttach', { name: p.file.name })}
                  onClick={() => setPending((prev) => prev.filter((x) => x.id !== p.id))}>
                  <Icon name="x" size={13} />
                </button>
              </span>
            ))}
          </div>
        )}
        <textarea ref={taRef} rows={1} value={input}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); void send() }
          }}
          placeholder={modePlaceholder(t, mode)} />
        <div className="composer-tools">
          <button type="button" className="composer-btn" title={t('chat.attachFile')} aria-label={t('chat.attachFile')}
            onClick={() => fileRef.current?.click()}>
            <Icon name="plus" size={20} />
          </button>
          <ModeThinkMenu mode={mode} thinkLevel={thinkLevel} isAdmin={isAdmin}
            thinkDisabled={busy || thinkState === 'loading' || thinkState === 'saving' || thinkState === 'unavailable'}
            thinkTitle={!isAdmin
              ? t('chat.menuMode')
              : thinkState === 'unavailable'
                ? t('chat.thinkTitleUnavailable')
                : t('chat.thinkTitleReady')}
            onPickMode={pickMode}
            onPickThink={(v) => void changeThinkLevel(v)}
            t={t} />
          {thinkState === 'saving' && <span style={{ fontSize: 11, color: 'var(--muted)' }}>{t('chat.saving')}</span>}
          {thinkErr && <span style={{ fontSize: 11, color: 'var(--danger)' }}>{thinkErr}</span>}
          <span style={{ flex: 1 }} />
          <button type="button" className={`composer-btn${listening ? ' recording' : ''}`}
            title={listening ? t('chat.micStop') : t('chat.micStart')} aria-label={t('chat.micStart')}
            onClick={toggleMic}>
            <Icon name="mic" size={19} />
          </button>
          <button type="submit" className="composer-send" disabled={!canSend}
            title={t('chat.send')} aria-label={t('chat.send')}>
            <Icon name="arrow-up" size={19} strokeWidth={2.2} />
          </button>
        </div>
        <input ref={fileRef} type="file" hidden multiple accept={ACCEPT}
          onChange={(e) => onPickFiles(e.target.files)} />
      </form>
    </div>
  )

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%', background: 'var(--bg)', position: 'relative' }}
      onPaste={onPasteCapture} onDragOver={onDragOverCapture} onDragLeave={onDragLeaveCapture} onDrop={onDropCapture}>
      {dragOver && (
        <div className="chat-drop-overlay">
          <Icon name="image" size={30} />
          <span>{t('chat.dropHint')}</span>
        </div>
      )}
      {empty ? (
        <div style={{ flex: 1, overflowY: 'auto', display: 'flex', flexDirection: 'column', alignItems: 'center', padding: '20px 18px' }}>
          {/* The whole start block (icon, greeting, composer, insight
              card) is one unit, centred vertically in the chat area by
              the auto margins: margin auto absorbs the free space
              equally above and below while the block is shorter than
              the area, and collapses to 0 (plain top flow + scroll)
              when it is taller. */}
          <div className="chat-empty-block" style={{ margin: 'auto 0', display: 'flex', flexDirection: 'column', alignItems: 'center', width: '100%' }}>
          <div className="fade-up" style={{ color: 'var(--accent)', marginBottom: 14 }}>
            <Icon name="book-open" size={40} strokeWidth={1.4} />
          </div>
          <h1 className="chat-greet fade-up" style={{ animationDelay: '0.07s' }}>{greeting(t, myName || me)}</h1>
          <div style={{ height: 30 }} />
          {composer}
          {error && <p className="err" style={{ maxWidth: 760, width: '100%' }}>{error}</p>}
          {insight && (
            <div className="chat-insight" key={insight.text}>
              <span className="chat-insight-label">
                {insight.kind === 'tip' ? t('chat.insight.tip') : insight.kind === 'fact' ? t('chat.insight.fact') : t('chat.insight.quote')}
              </span>
              <p className="chat-insight-text">{insight.kind === 'quote' ? `"${insight.text}"` : insight.text}</p>
              {insight.author && <span className="chat-insight-author">— {insight.author}</span>}
              <button type="button" className="chat-insight-shuffle"
                onClick={() => setInsight((cur) => pickInsight(lang, cur))}
                aria-label={t('chat.insight.shuffle')} title={t('chat.insight.shuffle')}>
                <Icon name="refresh-cw" size={14} />
              </button>
            </div>
          )}
          </div>
        </div>
      ) : (
        <>
          <div style={{ flex: 1, overflowY: 'auto', padding: '16px 18px' }}>
            <div style={{ maxWidth: 860, margin: '0 auto' }}>
              {msgs.map((m, i) => (
                <div key={i} className="msg-in">
                  {m.role === 'assistant' && (m.thinking || (m.activity && m.activity.length > 0)) && (
                    <div style={{ maxWidth: '82%' }}>
                      <ActivityBlock msg={m} onToggle={() => toggleActivity(i)} t={t} lang={lang} />
                      <ThinkingBlock msg={m} onToggle={() => toggleThinking(i)} t={t} />
                    </div>
                  )}
                  <div style={{ marginBottom: m.outline ? 6 : 14, display: 'flex', justifyContent: m.role === 'user' ? 'flex-end' : 'flex-start' }}>
                    <div style={{
                      maxWidth: '82%', padding: '10px 13px', borderRadius: 14, fontSize: 'var(--font-base)', lineHeight: 1.6,
                      whiteSpace: m.role === 'user' ? 'pre-wrap' : 'normal', wordBreak: 'break-word',
                      background: m.role === 'user' ? 'var(--accent)' : 'var(--surface2)',
                      color: m.role === 'user' ? 'var(--on-accent)' : 'var(--ink)',
                    }}>
                      {m.mode && <span style={{ display: 'block', fontSize: 11, fontWeight: 700, letterSpacing: '0.05em', textTransform: 'uppercase', opacity: 0.75, marginBottom: 3 }}>{m.mode}</span>}
                      {m.attachments && m.attachments.length > 0 && (
                        <span style={{ display: 'block', marginBottom: m.text ? 4 : 0 }}>
                          {m.attachments.map((a, j) => (
                            a.url && (a.type === 'image' || (a.mime ?? '').startsWith('image/')) ? (
                              <a key={j} href={a.url} target="_blank" rel="noreferrer" style={{ display: 'block', marginBottom: 6 }}>
                                <img className="att-img" src={a.url} alt={a.filename} loading="lazy" />
                              </a>
                            ) : (
                              <span key={j} className="bubble-attach">
                                <Icon name={a.type === 'image' ? 'image' : 'file-text'} size={13} />
                                <span>{a.filename}</span>
                              </span>
                            )
                          ))}
                        </span>
                      )}
                      {m.practiceTask && m.role === 'assistant' && (
                        <span style={{ display: 'block', marginBottom: m.text ? 8 : 0, padding: '8px 10px', border: '1px solid var(--border)', borderRadius: 10, background: 'var(--surface)' }}>
                          <span style={{ display: 'flex', alignItems: 'center', gap: 6, fontWeight: 700 }}>
                            <Icon name="list-checks" size={14} /> {t('chat.practiceSaved', { count: m.practiceTask.count })}
                          </span>
                          {m.practiceTask.title && (
                            <span style={{ display: 'block', fontSize: 13, opacity: 0.85, marginTop: 2 }}>{m.practiceTask.title}</span>
                          )}
                          <button type="button" className="btn-primary small" style={{ marginTop: 8 }} onClick={() => openApp('tasks')}>
                            {t('chat.practiceOpen')}
                          </button>
                        </span>
                      )}
                      {m.role === 'assistant' && m.text
                        ? <div className="md" dangerouslySetInnerHTML={{ __html: renderMarkdown(m.text) }} />
                        : m.text
                          ? m.text
                          : m.streaming
                            ? <span className="typing-dots" aria-label={t('chat.typing')}><span /><span /><span /></span>
                            : ''}
                    </div>
                  </div>
                  {(m.ts || m.failed || (m.role === 'assistant' && !m.streaming && m.text)) && (
                    <div className="msg-meta" style={{ justifyContent: m.role === 'user' ? 'flex-end' : 'flex-start' }}>
                      {m.role === 'assistant' && !m.streaming && !m.failed && m.text && (
                        <>
                          <button type="button" className="msg-act" onClick={() => void copyAnswer(m.text)}>
                            <Icon name="copy" size={13} /> {t('chat.copy')}
                          </button>
                          {i === msgs.length - 1 && (
                            <button type="button" className="msg-act" disabled={busy} onClick={() => void regenerate(i)}>
                              <Icon name="refresh-cw" size={13} /> {t('chat.regenerate')}
                            </button>
                          )}
                        </>
                      )}
                      {m.failed && !m.budgetExceeded && (
                        <span className="msg-failed">
                          <Icon name="alert-circle" size={13} />
                          {m.failed === 'send' ? t('chat.failedSend') : t('chat.failedAnswer')}
                          <button type="button" className="msg-act danger" disabled={busy} onClick={() => void resend(i)}>
                            <Icon name="refresh-cw" size={13} /> {t('chat.resend')}
                          </button>
                        </span>
                      )}
                      {m.ts && <span className="msg-time">{fmtMsgTime(m.ts, lang, uiPrefs.clockFormat)}</span>}
                    </div>
                  )}
                  {m.pendingInput && (
                    <HostExecCard msg={m} onAnswer={(approved) => answerHostExec(i, approved)} t={t} />
                  )}
                  {m.askCard && (
                    <AskCard msg={m} onSubmit={(answers) => answerAskCard(i, answers)} t={t} />
                  )}
                  {m.budgetExceeded && (
                    <BudgetCard
                      onCompact={() => compactAndResend(i)}
                      onNewChat={resetConversation}
                      t={t} />
                  )}
                  {m.outline && (
                    <div style={{
                      marginBottom: 14, maxWidth: '88%', border: '1px solid var(--border)', borderRadius: 14,
                      background: 'var(--surface)', padding: '12px 14px',
                    }}>
                      <p style={{ margin: '0 0 8px', fontSize: 12, fontWeight: 700, letterSpacing: '0.05em', textTransform: 'uppercase', color: 'var(--accent)' }}>
                        {t('chat.outlineTitle', { topic: m.outline.topic })}
                      </p>
                      <ol style={{ margin: 0, paddingLeft: 20, fontSize: 13.5, lineHeight: 1.55, listStyle: 'decimal outside' }}>
                        {m.outline.items.map((it, j) => (
                          <li key={j} style={{ marginBottom: 5 }}>
                            <b>{it.title}</b>
                            {it.overview ? <span style={{ color: 'var(--muted)' }}>: {it.overview}</span> : null}
                          </li>
                        ))}
                      </ol>
                      {m.outline.state === 'editing' && (
                        <div style={{ display: 'flex', gap: 8, marginTop: 10 }}>
                          <button type="button" className="btn-primary" style={{ width: 'auto', height: 36, padding: '0 16px', fontSize: 13.5 }}
                            disabled={busy} onClick={() => void confirmOutline(i)}>
                            {t('chat.startResearch')}
                          </button>
                          <button type="button" className="btn-ghost" style={{ height: 36, fontSize: 13.5 }}
                            disabled={busy} onClick={() => dismissOutline(i)}>
                            {t('chat.dismiss')}
                          </button>
                        </div>
                      )}
                      {m.outline.state === 'researching' && (
                        <p style={{ margin: '10px 0 0', fontSize: 12.5, color: 'var(--muted)' }}>{t('chat.researchRunning')}</p>
                      )}
                      {m.outline.state === 'done' && (
                        <p style={{ margin: '10px 0 0', fontSize: 12.5, color: 'var(--muted)' }}>{t('chat.outlineDone')}</p>
                      )}
                    </div>
                  )}
                </div>
              ))}
              <div ref={bottomRef} />
            </div>
          </div>
          {error && <p className="err" style={{ padding: '0 18px' }}>{error}</p>}
          <div style={{ padding: '8px 14px 12px' }}>{composer}</div>
        </>
      )}
    </div>
  )
}
