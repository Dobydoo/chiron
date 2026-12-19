// Thin client for the Chiron/Chiron backend auth + setup endpoints.
import { tr, type Lang } from './i18n'
import type { UiPrefs } from './ui'
// Auth is cookie-based (HttpOnly JWT set by the server), so every call uses

export interface AuthStatus {
  enabled: boolean
  authenticated: boolean
  username: string | null
  role: string | null
  is_admin: boolean
}

async function req(path: string, init?: RequestInit): Promise<Response> {
  return fetch(path, { credentials: 'include', ...init })
}

export async function getAuthStatus(): Promise<AuthStatus> {
  const r = await req('/api/auth/status')
  if (!r.ok) throw new Error(tr('api.statusFail'))
  return r.json()
}

export async function isFirstUser(): Promise<boolean> {
  const r = await req('/api/auth/is_first_user')
  if (!r.ok) return false
  const d = await r.json()
  return Boolean(d.is_first_user)
}

export async function registerFirstAdmin(username: string, password: string): Promise<void> {
  const r = await req('/api/auth/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }),
  })
  if (!r.ok) {
    const d = await r.json().catch(() => ({}))
    throw new Error(d.detail || tr('api.registerFail'))
  }
}

export async function getOpenRegister(): Promise<boolean> {
  const r = await req('/api/auth/open-register').catch(() => null)
  if (!r || !r.ok) return false
  const d = await r.json().catch(() => ({}))
  return Boolean(d.enabled)
}

export async function setOpenRegister(enabled: boolean): Promise<boolean> {
  const r = await req('/api/auth/open-register', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ enabled }),
  })
  if (!r.ok) {
    const d = await r.json().catch(() => ({}))
    throw new Error(d.detail || tr('api.registerFail'))
  }
  const d = await r.json()
  return Boolean(d.enabled)
}

export async function registerAccount(username: string, password: string): Promise<void> {
  const r = await req('/api/auth/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }),
  })
  if (!r.ok) {
    const d = await r.json().catch(() => ({}))
    throw new Error(d.detail || tr('api.registerFail'))
  }
}

export async function login(username: string, password: string): Promise<void> {
  const r = await req('/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }),
  })
  if (!r.ok) {
    const d = await r.json().catch(() => ({}))
    throw new Error(d.detail || tr('api.loginFail'))
  }
}

export async function logout(): Promise<void> {
  // Desktop offline replica: logout revokes the sync token and wipes
  // the local copy. On a normal server this endpoint 404s harmlessly.
  await req('/api/chiron/sync/disconnect', { method: 'POST' }).catch(() => undefined)
  await req('/api/auth/logout', { method: 'POST' }).catch(() => undefined)
}

export interface SyncStatus {
  configured: boolean
  state: string
  pending: number
  server?: string
  last_sync_at?: number
  conflicts?: Array<{ path: string; kind: string; conflict_copy?: string }>
}

export async function getSyncStatus(): Promise<SyncStatus | null> {
  const r = await req('/api/chiron/sync/status').catch(() => null)
  if (!r || !r.ok) return null
  return r.json()
}

export async function syncNow(): Promise<SyncStatus> {
  const r = await req('/api/chiron/sync/now', { method: 'POST' })
  if (!r.ok) throw new Error('sync failed')
  const d = await r.json()
  return { configured: true, ...d }
}

export interface HermesDetect {
  detected: boolean
  path: string
  has_memory: boolean
}

export async function detectHermes(): Promise<HermesDetect> {
  const r = await req('/api/chiron/setup/hermes')
  if (!r.ok) return { detected: false, path: '', has_memory: false }
  return r.json()
}

export async function saveHermesChoice(connect: boolean): Promise<void> {
  await req('/api/chiron/setup/hermes-connect', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ connect }),
  }).catch(() => undefined)
}

export interface SetupStatus {
  setup_needed: boolean
  auth_enabled: boolean
  has_users: boolean
  provider_configured: boolean
}

export async function getSetupStatus(): Promise<SetupStatus> {
  const r = await req('/api/chiron/setup/status')
  if (!r.ok) throw new Error(tr('api.statusFail'))
  return r.json()
}

export interface ProviderTestResult {
  ok: boolean
  error?: string
  models?: string[]
  model_count?: number
  model_listed?: boolean
}

export async function testSetupProvider(baseUrl: string, apiKey: string, model: string): Promise<ProviderTestResult> {
  const r = await req('/api/chiron/setup/test-provider', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ base_url: baseUrl, api_key: apiKey, model }),
  })
  if (!r.ok) {
    const d = await r.json().catch(() => ({}))
    throw new Error(d.detail || tr('api.setupFail'))
  }
  return r.json()
}

export interface SetupCompletePayload {
  name: string
  username: string
  password: string
  baseUrl: string
  apiKey: string
  model: string
}

export async function completeSetup(p: SetupCompletePayload): Promise<void> {
  const r = await req('/api/chiron/setup/complete', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: p.name,
      username: p.username,
      password: p.password,
      base_url: p.baseUrl,
      api_key: p.apiKey,
      model: p.model,
    }),
  })
  if (!r.ok) {
    const d = await r.json().catch(() => ({}))
    throw new Error(d.detail || tr('api.setupFail'))
  }
}

export interface TelemetryCrash {
  id: string
  crash_type: string
  crash_message: string
  captured_at: string | null
}

export interface TelemetryState {
  enabled: boolean
  mode: 'server' | 'desktop'
  endpoint: string
  last_sent_at: string | null
  last_event: 'startup' | 'heartbeat' | 'crash' | null
  pending_crashes: TelemetryCrash[]
}

export async function getTelemetry(): Promise<TelemetryState> {
  const r = await req('/api/chiron/telemetry')
  if (!r.ok) throw new Error(tr('api.statusFail'))
  return r.json()
}

export async function setTelemetry(enabled: boolean): Promise<TelemetryState> {
  const r = await req('/api/chiron/telemetry', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ enabled }),
  })
  if (!r.ok) throw new Error(tr('api.statusFail'))
  return r.json()
}

export async function sendTelemetryCrash(id: string): Promise<TelemetryState> {
  const r = await req(`/api/chiron/telemetry/crash/${encodeURIComponent(id)}/send`, {
    method: 'POST',
  })
  if (!r.ok) throw new Error(tr('api.statusFail'))
  return r.json()
}

export async function discardTelemetryCrash(id: string): Promise<TelemetryState> {
  const r = await req(`/api/chiron/telemetry/crash/${encodeURIComponent(id)}`, {
    method: 'DELETE',
  })
  if (!r.ok) throw new Error(tr('api.statusFail'))
  return r.json()
}

export interface LibraryEntry {
  id: string
  filename: string
  mime_type: string
  size_bytes: number

  created_at: number
  deleted_at: string | null
}

export async function listLibrary(limit = 200, scope?: 'library' | 'gallery'): Promise<LibraryEntry[]> {
  const r = await req(`/files/library/?limit=${limit}`, scope ? { headers: { 'X-Chiron-Scope': scope } } : undefined)
  if (!r.ok) throw new Error(tr('api.libraryLoad'))
  return r.json()
}

export interface UploadProgress { loaded: number; total: number }

export function uploadLibrary(file: File, onProgress?: (p: UploadProgress) => void): Promise<LibraryEntry> {
  return new Promise((resolve, reject) => {
    const fd = new FormData()
    fd.append('file', file)
    const xhr = new XMLHttpRequest()
    xhr.open('POST', '/api/chiron/library/upload')
    xhr.withCredentials = true
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable) onProgress?.({ loaded: Math.min(e.loaded, file.size), total: file.size })
    }
    xhr.onload = () => {
      let data: unknown = null
      try { data = JSON.parse(xhr.responseText) } catch { /* handled below */ }
      if (xhr.status >= 200 && xhr.status < 300 && data) { resolve(data as LibraryEntry); return }
      const detail = (data as { detail?: string } | null)?.detail
      reject(new Error(detail || tr('api.upload')))
    }
    xhr.onerror = () => reject(new Error(tr('api.upload')))
    xhr.onabort = () => reject(new Error(tr('api.upload')))
    xhr.send(fd)
  })
}

export async function deleteLibrary(id: string): Promise<void> {

  const r = await req(`/api/chiron/library/${encodeURIComponent(id)}`, { method: 'DELETE' })
  if (!r.ok) throw new Error(tr('api.delete'))
}

export interface LibraryTrashEntry {
  id: string
  filename: string
  mime_type: string
  size_bytes: number
  created_at: string | number
  deleted_at: string | number | null
}

export async function listLibraryTrash(): Promise<LibraryTrashEntry[]> {
  const r = await req('/api/chiron/library/trash')
  if (!r.ok) return []
  const d = await r.json()
  return (d.files ?? []) as LibraryTrashEntry[]
}

export async function restoreLibraryFile(id: string): Promise<void> {
  const r = await req(`/api/chiron/library/${encodeURIComponent(id)}/restore`, { method: 'POST' })
  if (!r.ok) throw new Error(tr('api.sessionRestore'))
}

export async function purgeLibraryFile(id: string): Promise<void> {
  const r = await req(`/api/chiron/library/${encodeURIComponent(id)}/purge`, { method: 'DELETE' })
  if (!r.ok) throw new Error(tr('api.sessionPurge'))
}

export const libraryDownloadUrl = (id: string) => `/api/chiron/library/${encodeURIComponent(id)}/content`

// generated title/author cover.
export const libraryCoverUrl = (id: string) => `/api/chiron/library/${encodeURIComponent(id)}/cover`

export interface StorageStats {
  measuredAt: number
  totalBytes: number
  categories: Array<{ key: string; bytes: number }>
  r2: null | {
    bucket: string
    totalBytes: number
    quotaBytes: number
    parts: { media: number; library: number; backup: number; other: number }
    measuredAt: number
  }
  backup: { lastAt: number | null; count: number }

  localPending?: { files: number; bytes: number; media: number; docs: number } | null
}

export interface StorageMigrationInfo {
  configured: boolean
  running: boolean
  pending: { files: number; bytes: number; media: number; docs: number }
  state: null | {
    status: string
    total: number
    done: number
    failed: number
    bytesTotal: number
    bytesDone: number
    updatedAt?: number
  }
}

export async function getStorageMigration(): Promise<StorageMigrationInfo> {
  const r = await req('/api/chiron/storage/migration')
  if (!r.ok) throw new Error(tr('settings.usage.loadFail'))
  return (await r.json()) as StorageMigrationInfo
}

export async function startStorageMigration(): Promise<StorageMigrationInfo> {
  const r = await req('/api/chiron/storage/migrate', { method: 'POST' })
  if (!r.ok) throw new Error(tr('settings.usage.migStartFail'))
  return (await r.json()) as StorageMigrationInfo
}

export async function getStorageStats(): Promise<StorageStats> {
  const r = await req('/api/chiron/storage/stats')
  if (!r.ok) throw new Error(tr('settings.usage.loadFail'))
  return (await r.json()) as StorageStats
}

export async function clearStorageCache(): Promise<{ ok: boolean; freedBytes: number; filesRemoved: number }> {
  const r = await req('/api/chiron/storage/clear-cache', { method: 'POST' })
  if (!r.ok) throw new Error(tr('settings.usage.cacheFail'))
  return (await r.json()) as { ok: boolean; freedBytes: number; filesRemoved: number }
}

export async function runStorageBackup(): Promise<{ ok: boolean; results: Array<{ user: string; mode: string; size: number }> }> {
  const r = await req('/api/chiron/storage/backup', { method: 'POST' })
  if (!r.ok) throw new Error(tr('settings.usage.backupFail'))
  return (await r.json()) as { ok: boolean; results: Array<{ user: string; mode: string; size: number }> }
}

export interface LibraryMeta {
  folders: string[]
  assignments: Record<string, string>
}

export async function getLibraryMeta(): Promise<LibraryMeta> {
  const r = await req('/api/chiron/library/meta')
  if (!r.ok) return { folders: [], assignments: {} }
  return r.json()
}

export async function saveLibraryMeta(meta: LibraryMeta): Promise<void> {
  await req('/api/chiron/library/meta', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(meta),
  })
}

export interface RefMeta {
  source: string
  openalex_id: string
  doi: string
  title: string
  authors: string[]
  year: number | null
  venue: string
  volume: string
  issue: string
  pages: string
  note: boolean

  cover_url?: string
  book_key?: string
  publisher?: string
}

export interface OpenAlexWork extends RefMeta {
  cited_by_count: number
  is_oa: boolean
  has_pdf: boolean
  in_library: boolean
  library_file_id: string | null
}

export interface OpenAlexSearchPage {
  results: OpenAlexWork[]
  total: number
  page: number
  per_page: number
}

export async function searchOpenAlex(params: {
  q: string
  yearFrom?: string
  yearTo?: string
  oaOnly?: boolean
  page?: number
}): Promise<OpenAlexSearchPage> {
  const qs = new URLSearchParams({ q: params.q, page: String(params.page ?? 1) })
  if (params.yearFrom) qs.set('year_from', params.yearFrom)
  if (params.yearTo) qs.set('year_to', params.yearTo)
  if (params.oaOnly) qs.set('oa_only', 'true')
  const r = await req(`/api/chiron/openalex/search?${qs.toString()}`)
  if (!r.ok) {
    const d = await r.json().catch(() => null) as { detail?: string } | null
    throw new Error(d?.detail || tr('oa.searchFail'))
  }
  return r.json()
}

export interface OpenAlexIngestResult {
  entry: LibraryEntry
  ref: RefMeta
  already: boolean
}

async function openAlexPost(path: string, openalexId: string): Promise<OpenAlexIngestResult> {
  const r = await req(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ openalex_id: openalexId }),
  })
  if (!r.ok) {
    const d = await r.json().catch(() => null) as { detail?: string } | null
    throw new Error(d?.detail || tr('oa.fail'))
  }
  return r.json()
}

export function downloadOpenAlex(openalexId: string): Promise<OpenAlexIngestResult> {
  return openAlexPost('/api/chiron/openalex/download', openalexId)
}

export interface OADownload {
  id: string
  download_id?: string
  source?: string
  source_label?: string
  book_id?: string
  book_key?: string
  title: string
  authors?: string[]
  format?: string
  filename?: string
  received: number
  total: number | null
  size_bytes?: number | null
  percent?: number | null
  status: 'queued' | 'downloading' | 'processing' | 'done' | 'already' | 'failed'
  error?: string
  library_file_id?: string | null
  location?: string
  downloader?: string
  resolved_source?: string
  fallback_from?: string
}

export type BookDownload = OADownload & {
  download_id: string
  source: string
  book_id: string
  authors: string[]
  format: string
  location: string
  downloader: string
}

export async function getOpenAlexDownloads(): Promise<OADownload[]> {
  const r = await req('/api/chiron/openalex/downloads')
  if (!r.ok) return []
  const d = await r.json()
  return (d.downloads ?? []) as OADownload[]
}

export function saveOpenAlexReference(openalexId: string): Promise<OpenAlexIngestResult> {
  return openAlexPost('/api/chiron/openalex/save-reference', openalexId)
}

export async function getLibraryRefs(): Promise<Record<string, RefMeta>> {
  const r = await req('/api/chiron/openalex/refs')
  if (!r.ok) return {}
  const d = await r.json()
  return (d.refs ?? {}) as Record<string, RefMeta>
}

export interface BookResult {
  source: string
  book_id: string
  book_key: string
  title: string
  authors: string[]
  year: number | null
  language: string
  subjects: string[]
  cover_url: string
  page_url: string
  has_download: boolean
  formats: string[]
  in_library: boolean
  library_file_id: string | null
}

export interface BookSearchPage {
  results: BookResult[]
  total: number
  page: number
  per_page: number
}

export async function searchBooks(params: {
  q: string
  lang?: string
  page?: number
  source?: 'gutendex' | 'openlibrary' | 'archive'
}): Promise<BookSearchPage> {
  const qs = new URLSearchParams({ q: params.q, page: String(params.page ?? 1) })
  if (params.lang) qs.set('lang', params.lang)
  if (params.source) qs.set('source', params.source)
  const r = await req(`/api/chiron/books/search?${qs.toString()}`)
  if (!r.ok) {
    const d = await r.json().catch(() => null) as { detail?: string } | null
    throw new Error(d?.detail || tr('bk.searchFail'))
  }
  return r.json()
}

export async function downloadBook(source: string, bookId: string, title = '', authors: string[] = []): Promise<BookDownload> {
  const r = await req('/api/chiron/books/download', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ source, book_id: bookId, title, authors }),
  })
  if (!r.ok) {
    const d = await r.json().catch(() => null) as { detail?: string } | null
    throw new Error(d?.detail || tr('bk.fail'))
  }
  return r.json()
}

export async function getBookDownloads(): Promise<OADownload[]> {
  const r = await req('/api/chiron/books/downloads')
  if (!r.ok) return []
  const d = await r.json()
  return (d.downloads ?? []) as OADownload[]
}

export async function ensureLibraryKb(): Promise<void> {
  const r = await req('/api/knowledge-bases/library/files')
  if (r.ok) return
  const fd = new FormData()
  fd.append('name', 'library')
  await req('/api/knowledge-bases', { method: 'POST', body: fd }).catch(() => undefined)
}

export async function uploadToLibraryKb(file: File): Promise<void> {
  await ensureLibraryKb()
  const fd = new FormData()
  fd.append('files', file)
  const r = await req('/api/knowledge-bases/library/upload', { method: 'POST', body: fd })
  if (!r.ok) throw new Error(tr('api.kbSync'))
}

export interface ReadingPos {
  page?: number | null
  cfi?: string | null
  fraction?: number | null
}

export async function getReadingPositions(): Promise<Record<string, ReadingPos>> {
  const r = await req('/api/chiron/reading')
  if (!r.ok) return {}
  return r.json()
}

export async function saveReadingPosition(fileId: string, pos: ReadingPos): Promise<void> {
  await req(`/api/chiron/reading/${fileId}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...pos, updated_at: new Date().toISOString() }),
  }).catch(() => undefined)
}

export interface CalCalendar {
  id: string
  name: string
  color: string
  visible: boolean
  position: number
  is_default: boolean
}

export interface CalOccurrence {
  id: string
  event_id: string
  series_id: string | null
  recurring: boolean
  calendar_id: string
  title: string
  notes: string
  location: string
  all_day: boolean
  start: string
  end: string
  tzid: string
  rrule: string | null
  reminders: number[]
  color: string | null
  source: string
  external_id: string | null
  reminder_times: string[]
}

export interface CalEventInput {
  calendar_id?: string | null
  title: string
  notes: string
  location: string
  all_day: boolean
  start: string
  end: string
  tzid: string
  rrule: string | null
  reminders: number[]
}

async function calReq(path: string, init?: RequestInit): Promise<any> {
  const r = await req(path, init)
  if (!r.ok) {
    const d = await r.json().catch(() => ({}))
    throw new Error(d.detail || tr('api.calendarReq', { status: r.status }))
  }
  return r.status === 204 ? null : r.json().catch(() => null)
}

const calJson = (method: string, body: unknown): RequestInit => ({
  method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
})

export async function listCalendars(): Promise<CalCalendar[]> {
  const d = await calReq('/api/calendar/calendars')
  return d.calendars as CalCalendar[]
}

export async function createCalendar(name: string, color: string): Promise<CalCalendar> {
  const d = await calReq('/api/calendar/calendars', calJson('POST', { name, color }))
  return d.calendar as CalCalendar
}

export async function updateCalendar(id: string, patch: { name?: string; color?: string; visible?: boolean }): Promise<CalCalendar> {
  const d = await calReq(`/api/calendar/calendars/${encodeURIComponent(id)}`, calJson('PATCH', patch))
  return d.calendar as CalCalendar
}

export async function listOccurrences(startISO: string, endISO: string, tz: string): Promise<CalOccurrence[]> {
  const q = new URLSearchParams({ start: startISO, end: endISO, tz })
  const d = await calReq(`/api/calendar/events?${q}`)
  return d.occurrences as CalOccurrence[]
}

export async function createEvent(input: CalEventInput): Promise<void> {
  await calReq('/api/calendar/events', calJson('POST', input))
}

export async function patchEvent(eventId: string, changes: Partial<CalEventInput>): Promise<void> {
  await calReq(`/api/calendar/events/${encodeURIComponent(eventId)}`, calJson('PATCH', { changes, scope: 'all' }))
}

export async function deleteEvent(eventId: string): Promise<string | null> {
  const d = await calReq(`/api/calendar/events/${encodeURIComponent(eventId)}?scope=all`, { method: 'DELETE' })
  return (d && (d.undo_token as string)) || null
}

export async function undoCalendar(token: string): Promise<void> {
  await calReq(`/api/calendar/undo/${encodeURIComponent(token)}`, { method: 'POST' })
}

export interface ChironTask {
  id: string
  title: string
  topic: string
  document_id: string | null
  document_title: string
  count: number
  difficulty: string
  due_date: string | null
  status: 'generating' | 'ready' | 'in_progress' | 'done' | 'failed'
  gen_status: string
  error: string
  entry_ids: number[]
  answered: number
  total_questions: number
  score: number | null
  created_at: number
  updated_at: number
  practice_type: 'casual' | 'professional'
  level: string | null
  count_source: string
  recommendation_reason: string
  goal_type: string | null
  goal_text: string
  time_limit_minutes: number | null
  standard_basis: string
  skills?: string[]
  last_session: {
    finished_at: number; timed_out: boolean; total_seconds: number
    insights: SessionTimingInsights
  } | null
}

export interface SessionTimingInsights {
  avg_seconds: number | null
  total_seconds: number
  slow_but_correct: number
  fast_but_wrong: number
  unanswered: number
  timed_out: boolean
  per_question: Array<{ entry_id: number; correct: boolean | null; seconds: number }>
}

export interface TaskQuestion {
  entry_id: number
  question: string
  question_type: string
  options: Record<string, string> | null
  difficulty: string
  voice?: {
    kind: 'listening' | 'speaking'; has_audio?: boolean; has_script: boolean; rubric: string
    source?: {
      name: string; title: string; url: string
      license: string; license_url: string; attribution: string
    } | null
  } | null
  state: { version: number; review_count: number; due_at: number | null; is_mistake: boolean }
}

export interface ReviewQueueItem {
  entry_id: number
  question: string
  question_type: string
  has_options: boolean
  due_at: number | null
  snoozed_until: number | null
  excluded: boolean
  is_mistake: boolean
  review_count: number
  correct: number
  wrong: number
  last_review_at: number | null
  task_title: string
  topic: string
}

export interface ReviewQueue {
  items: ReviewQueueItem[]
  hidden: ReviewQueueItem[]
  disabled_categories: string[]
}

async function taskReq(path: string, init?: RequestInit): Promise<any> {
  const r = await req(path, init)
  if (!r.ok) {
    const d = await r.json().catch(() => ({}))
    throw new Error(d.detail || tr('api.taskReq', { status: r.status }))
  }
  return r.status === 204 ? null : r.json().catch(() => null)
}

const taskJson = (method: string, body: unknown): RequestInit => ({
  method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
})

export async function listTasks(): Promise<ChironTask[]> {
  const d = await taskReq('/api/chiron/tasks')
  return (d.tasks ?? []) as ChironTask[]
}

export async function createTask(payload: {
  title: string; topic: string; document_id: string | null; document_title: string
  count: number; difficulty: string; due_date: string | null; language: string
  practice_type: 'casual' | 'professional'
  level: string | null
  count_source: 'user' | 'agent'
  recommendation_reason: string
  goal_type: string | null
  goal_text: string
  skills?: string[]
}): Promise<ChironTask> {
  return taskReq('/api/chiron/tasks', taskJson('POST', payload)) as Promise<ChironTask>
}

export interface CasualRecommendation {
  count: number
  basis: {
    total_reviews: number; accuracy_pct: number | null
    per_active_day: number | null; bank_questions: number; sets: number
  }
}

export async function getCasualRecommendation(tz: string): Promise<CasualRecommendation> {
  return taskReq(`/api/chiron/tasks/recommendation?timezone=${encodeURIComponent(tz)}`)
}

export async function recordSessionResult(
  taskId: string,
  payload: {
    results: Array<{ entry_id: number; correct: boolean | null; seconds: number; answered: boolean }>
    timed_out: boolean; total_seconds: number
  },
): Promise<{ recorded: boolean; insights: SessionTimingInsights }> {
  return taskReq(`/api/chiron/tasks/${encodeURIComponent(taskId)}/session-result`, taskJson('POST', payload))
}

export async function deleteTask(id: string): Promise<void> {
  await taskReq(`/api/chiron/tasks/${encodeURIComponent(id)}`, { method: 'DELETE' })
}

export async function getTaskQuestions(id: string): Promise<TaskQuestion[]> {
  const d = await taskReq(`/api/chiron/tasks/${encodeURIComponent(id)}/questions`)
  return (d.questions ?? []) as TaskQuestion[]
}

export async function getSanitizedQuestions(entryIds: number[]): Promise<TaskQuestion[]> {
  const d = await taskReq('/api/chiron/tasks/questions/sanitized', taskJson('POST', { entry_ids: entryIds }))
  return (d.questions ?? []) as TaskQuestion[]
}

export async function getTaskSolution(entryId: number): Promise<{
  correct_answer: string; explanation: string; transcript?: string; rubric?: string
  source?: {
    name?: string; title?: string; url?: string
    license?: string; license_url?: string; attribution?: string
  }
}> {
  return taskReq(`/api/chiron/tasks/questions/${entryId}/solution`)
}

export async function getReviewQueue(tz: string): Promise<ReviewQueue> {
  const d = await taskReq(`/api/chiron/tasks/review-queue?timezone=${encodeURIComponent(tz)}`)
  return {
    items: (d.items ?? []) as ReviewQueueItem[],
    hidden: (d.hidden ?? []) as ReviewQueueItem[],
    disabled_categories: (d.disabled_categories ?? []) as string[],
  }
}

export async function setReviewDisabledCategories(categories: string[]): Promise<string[]> {
  const d = await taskReq('/api/chiron/tasks/review-prefs', taskJson('PUT', { disabled_categories: categories }))
  return (d.disabled_categories ?? []) as string[]
}

export async function deleteReviewCategory(category: string): Promise<number> {
  const d = await taskReq('/api/chiron/tasks/review-categories/delete', taskJson('POST', { category }))
  return Number(d.deleted ?? 0)
}

export async function controlReviewQuestion(
  entryId: number, action: 'snooze' | 'exclude' | 'restore' | 'unsnooze', days = 1,
): Promise<void> {
  await taskReq(`/api/chiron/tasks/review-queue/${entryId}/control`, taskJson('POST', { action, days }))
}

export interface StudyPlanReminders {
  in_app: boolean
  calendar: boolean
  email: boolean
}

export interface StudyPlan {
  id: string
  theme: string
  skills?: string[]
  practice_type: 'casual' | 'professional'
  level: string | null
  goal_type: string | null
  goal_text: string
  weekdays: number[]
  time: string
  timezone: string
  count: number | null
  count_source: string
  reminders: StudyPlanReminders
  active: boolean
  source: string
  created_at: number | string
  updated_at: number | string
}

export type StudySessionStatus =
  | 'upcoming' | 'ready' | 'done_early' | 'done'
  | 'shifted' | 'expired' | 'expired_done'

export interface StudySession {
  id: string
  plan_id: string
  theme: string
  practice_type: 'casual' | 'professional'
  level: string | null
  goal_text: string
  scheduled_at: number | string
  scheduled_date: string
  status: StudySessionStatus
  misses: number
  task_id: string | null
  task_status: string | null
  count: number | null
  completed_at: number | string | null
  expires_at: number | string | null
  can_start: boolean
}

export interface StudyReviewGroup {
  theme: string
  due_count: number
  scheduled_today: boolean
  next_session_at: number | string | null
}

export interface StudyPlanState {
  plans: StudyPlan[]
  sessions: StudySession[]
  weekly: {
    themes_total: number
    themes_covered: number
    missing_themes: string[]
    recommendation: string
  }
  due_today_count: number
  due_waiting_count: number
  review_groups: StudyReviewGroup[]
}

export interface StudyPlanInput {
  theme: string
  skills?: string[]
  practice_type: 'casual' | 'professional'
  level: string | null
  goal_type: string | null
  goal_text: string
  weekdays: number[]
  time: string
  timezone: string
  count: number | null
  count_source: 'user' | 'agent'
  reminders: StudyPlanReminders
  active: boolean
}

function normalizeStudyPlanState(d: any): StudyPlanState {
  const weekly = (d && d.weekly) || {}
  return {
    plans: ((d && d.plans) ?? []) as StudyPlan[],
    sessions: ((d && d.sessions) ?? []) as StudySession[],
    weekly: {
      themes_total: Number(weekly.themes_total ?? 0),
      themes_covered: Number(weekly.themes_covered ?? 0),
      missing_themes: (weekly.missing_themes ?? []) as string[],
      recommendation: String(weekly.recommendation ?? ''),
    },
    due_today_count: Number((d && d.due_today_count) ?? 0),
    due_waiting_count: Number((d && d.due_waiting_count) ?? 0),
    review_groups: ((d && d.review_groups) ?? []) as StudyReviewGroup[],
  }
}

export async function getStudyPlan(tz: string): Promise<StudyPlanState> {
  const d = await taskReq(`/api/chiron/tasks/study-plan?timezone=${encodeURIComponent(tz)}`)
  return normalizeStudyPlanState(d)
}

export async function createStudyPlan(payload: StudyPlanInput): Promise<StudyPlanState> {
  const d = await taskReq('/api/chiron/tasks/study-plan', taskJson('POST', payload))
  return normalizeStudyPlanState(d)
}

export async function updateStudyPlan(id: string, payload: StudyPlanInput): Promise<StudyPlanState> {
  const d = await taskReq(`/api/chiron/tasks/study-plan/${encodeURIComponent(id)}`, taskJson('PUT', payload))
  return normalizeStudyPlanState(d)
}

export async function deleteStudyPlan(id: string): Promise<StudyPlanState> {
  const d = await taskReq(`/api/chiron/tasks/study-plan/${encodeURIComponent(id)}`, { method: 'DELETE' })
  return normalizeStudyPlanState(d)
}

export async function prepareStudySession(
  sessionId: string,
): Promise<{ session: StudySession; task_id: string | null }> {
  const d = await taskReq(
    `/api/chiron/tasks/study-plan/sessions/${encodeURIComponent(sessionId)}/prepare`,
    taskJson('POST', {}),
  )
  return {
    session: d.session as StudySession,
    task_id: (d.task_id ?? (d.session && d.session.task_id) ?? null) as string | null,
  }
}

export async function practiceCheck(entryId: number, answer: string): Promise<{ correct: boolean | null }> {
  return taskReq(`/api/question-notebook/practice/questions/${entryId}/check`, taskJson('POST', { answer }))
}

export async function practiceReview(entryId: number, payload: {
  answer: string; self_report: boolean; request_id: string; version: number; rating: string
}): Promise<any> {
  return taskReq(`/api/question-notebook/practice/questions/${entryId}/review`, taskJson('POST', payload))
}

export interface PracticeAnalytics {
  totals: { questions: number; mistakes: number; reviews: number }
  daily: Array<{ date: string; questions: number; mistakes: number; reviews: number }>
}

export interface DocToolCreated { id: string; filename: string; mime_type: string; size_bytes: number }

async function docToolReq(path: string, body: unknown): Promise<any> {
  const r = await req(path, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  })
  if (!r.ok) {
    const d = await r.json().catch(() => ({}))
    throw new Error(typeof d.detail === 'string' ? d.detail : tr('api.taskReq', { status: r.status }))
  }
  return r.json().catch(() => null)
}

export async function convertPdfToDocx(fileId: string, lang: string): Promise<DocToolCreated> {
  const d = await docToolReq('/api/chiron/doctools/convert/pdf-to-docx', { file_id: fileId, lang })
  return d.created as DocToolCreated
}

export async function convertOfficeToPdf(fileId: string, lang: string): Promise<DocToolCreated> {
  const d = await docToolReq('/api/chiron/doctools/convert/office-to-pdf', { file_id: fileId, lang })
  return d.created as DocToolCreated
}

export async function convertPdfToImages(fileId: string, lang: string): Promise<DocToolCreated[]> {
  const d = await docToolReq('/api/chiron/doctools/convert/pdf-to-images', { file_id: fileId, lang })
  return (d.created_list ?? []) as DocToolCreated[]
}

export async function convertPdfToText(fileId: string, format: 'md' | 'txt', lang: string): Promise<DocToolCreated> {
  const d = await docToolReq('/api/chiron/doctools/convert/pdf-to-text', { file_id: fileId, format, lang })
  return d.created as DocToolCreated
}

export async function convertImagesToPdf(fileIds: string[], lang: string): Promise<DocToolCreated> {
  const d = await docToolReq('/api/chiron/doctools/convert/images-to-pdf', { file_ids: fileIds, lang })
  return d.created as DocToolCreated
}

export async function convertMergePdf(fileIds: string[], lang: string): Promise<DocToolCreated> {
  const d = await docToolReq('/api/chiron/doctools/convert/merge-pdf', { file_ids: fileIds, lang })
  return d.created as DocToolCreated
}

export async function convertSplitPdf(fileId: string, fromPage: number, toPage: number, lang: string): Promise<DocToolCreated> {
  const d = await docToolReq('/api/chiron/doctools/convert/split-pdf', { file_id: fileId, from_page: fromPage, to_page: toPage, lang })
  return d.created as DocToolCreated
}

export async function convertNoteToPdf(noteId: string, lang: string): Promise<DocToolCreated> {
  const d = await docToolReq('/api/chiron/doctools/convert/note-to-pdf', { note_id: noteId, lang })
  return d.created as DocToolCreated
}

// Signature gate: verify (PIN or account password) mints a 5-minute

export interface SignatureStatus { pin_set: boolean; has_signature: boolean; verified: boolean }

export async function getSignatureStatus(): Promise<SignatureStatus> {
  const r = await req('/api/chiron/doctools/signature/status')
  if (!r.ok) throw new Error(tr('api.taskReq', { status: r.status }))
  return r.json()
}

export async function verifySignature(payload: { pin?: string; password?: string }): Promise<void> {
  const r = await req('/api/chiron/doctools/signature/verify', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
  })
  if (!r.ok) {
    const d = await r.json().catch(() => ({}))
    throw new Error(typeof d.detail === 'string' ? d.detail : 'verify failed')
  }
}

export async function saveStoredSignature(imagePngBase64: string): Promise<void> {
  const r = await req('/api/chiron/doctools/signature', {
    method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ image_png_base64: imagePngBase64 }),
  })
  if (!r.ok) throw new Error('save failed')
}

export async function fetchStoredSignatureUrl(): Promise<string> {
  const r = await req('/api/chiron/doctools/signature/image')
  if (!r.ok) throw new Error('no stored signature')
  const blob = await r.blob()
  return URL.createObjectURL(blob)
}

export async function signPdf(payload: {
  file_id: string; page: number; x: number; y: number; w: number
  image_png_base64?: string; lang: string
}): Promise<DocToolCreated> {
  const d = await docToolReq('/api/chiron/doctools/sign', payload)
  return d.created as DocToolCreated
}

export async function getPracticeAnalytics(tz: string, days = 30): Promise<PracticeAnalytics> {
  return taskReq(`/api/question-notebook/practice/analytics?timezone=${encodeURIComponent(tz)}&days=${days}`)
}

export interface ReportEntry {
  entry_id: number
  question: string
  question_type: string
  has_options: boolean
  task_title: string
  topic: string
  material_title: string
  source: string
  review_count: number
  lapses: number
  is_mistake: boolean
  excluded: boolean
  snoozed_until: number | null
  due_at: number | null
  last_review_at: number | null
  correct: number
  wrong: number
}

export interface PracticeStreak {
  current: number
  longest: number
  active_today: boolean
  scheduled_today: boolean
  plan_aware: boolean
  scheduled_weekdays: number[] | null
  active_days_total: number
  last_active_date: string | null
  timezone: string
}

export interface SpeakingSummary {
  attempts: number
  avg_score: number | null
  latest_score: number | null
  avg_content: number | null
  avg_fluency: number | null
  avg_vocabulary_grammar: number | null
  recent: Array<{ at: number; score: number; mode: string }>
}

export interface PracticeReport {
  disabled_categories: string[]
  entries: ReportEntry[]
  daily_accuracy: Array<{ date: string; graded: number; correct: number }>
  total_reviews: number
  generated_at: number
  streak?: PracticeStreak
  speaking?: SpeakingSummary
  study_plan_adherence?: Array<Record<string, unknown>>
}

export async function getPracticeReport(tz: string): Promise<PracticeReport> {
  return taskReq(`/api/chiron/tasks/report?timezone=${encodeURIComponent(tz)}`)
}

export interface ReportAnalysis {
  status: 'ok' | 'empty' | 'unavailable'
  reason?: string
  cached: boolean
  generated_at: number | null
  analysis: {
    summary: string
    strengths?: string[]
    weaknesses: string[]
    patterns: string[]
    suggestions: Array<{ title: string; detail: string; action: 'review' | 'new' | null }>
  } | null
}

export async function getReportAnalysis(lang: string, tz: string, force = false): Promise<ReportAnalysis> {
  return taskReq('/api/chiron/tasks/report/analysis', taskJson('POST', { language: lang, timezone: tz, force }))
}

export interface SessionAnalysisPayload {
  language: string
  force?: boolean
  title: string
  practice_type: 'casual' | 'professional'
  level: string | null
  goal_text: string
  standard_basis: string
  timed_out: boolean
  results: Array<{
    question: string; category: string; correct: boolean | null
    rating: string | null; seconds: number; answered: boolean
    answer: string; explanation: string
    speaking_score?: number | null; speaking_feedback?: string; mode?: string
  }>
}

export async function getSessionAnalysis(payload: SessionAnalysisPayload): Promise<ReportAnalysis> {
  return taskReq('/api/chiron/tasks/session-analysis', taskJson('POST', payload))
}

// Listening plays real licensed recordings stored on the instance

export interface VoiceStatus {
  listening: { mode: string; note: string }
  stt: { configured: boolean; provider: string; model: string }
  settings_hint: string
}

export async function getVoiceStatus(): Promise<VoiceStatus> {
  return taskReq('/api/chiron/tasks/voice-status')
}

export class VoiceApiError extends Error {
  code: string
  playsUsed: number
  maxPlays: number
  constructor(code: string, message: string, playsUsed = 0, maxPlays = 0) {
    super(message)
    this.code = code
    this.playsUsed = playsUsed
    this.maxPlays = maxPlays
  }
}

export async function fetchListeningAudio(
  entryId: number,
  payload: { session_id: string; practice_type: string; goal_text: string; standard_basis: string },
): Promise<{ url: string; playsUsed: number; maxPlays: number }> {
  const r = await req(`/api/chiron/tasks/questions/${entryId}/audio`, taskJson('POST', payload))
  if (!r.ok) {
    const d = await r.json().catch(() => ({}))
    const detail = (d && typeof d.detail === 'object') ? d.detail : {}
    throw new VoiceApiError(
      detail.code || 'audio_failed',
      detail.message || (typeof d.detail === 'string' ? d.detail : tr('api.taskReq', { status: r.status })),
      Number(detail.plays_used ?? 0),
      Number(detail.max_plays ?? 0),
    )
  }
  const blob = await r.blob()
  return {
    url: URL.createObjectURL(blob),
    playsUsed: Number(r.headers.get('X-Chiron-Plays-Used') ?? 0),
    maxPlays: Number(r.headers.get('X-Chiron-Max-Plays') ?? 0),
  }
}

export interface SpeakingGrade {
  score: number
  content: number
  fluency: number
  vocabulary_grammar: number
  feedback: string
  strengths: string[]
  improvements: string[]
  words: number
  words_per_minute: number | null
  fillers: number
  graded_by: 'agent' | 'basic'
}

export interface SpeakingResult {
  attempt_id: string
  mode: 'voice' | 'typed'
  transcript: string
  grade: SpeakingGrade
  rating: string
}

export async function fetchReadingFallback(
  entryId: number,
): Promise<{ transcript: string; source: Record<string, string>; mode: string }> {
  return taskReq(`/api/chiron/tasks/questions/${entryId}/reading-fallback`, taskJson('POST', {}))
}

export async function submitSpeaking(
  entryId: number,
  payload: {
    audio?: Blob | null; transcript?: string; durationSeconds: number
    language: string; practiceType: string; goalText: string
  },
): Promise<SpeakingResult> {
  const form = new FormData()
  if (payload.audio) form.append('file', payload.audio, 'speaking.webm')
  form.append('transcript', payload.transcript ?? '')
  form.append('duration_seconds', String(payload.durationSeconds))
  form.append('language', payload.language)
  form.append('practice_type', payload.practiceType)
  form.append('goal_text', payload.goalText)
  const r = await req(`/api/chiron/tasks/questions/${entryId}/speaking`, {
    method: 'POST', body: form,
  })
  if (!r.ok) {
    const d = await r.json().catch(() => ({}))
    const detail = (d && typeof d.detail === 'object') ? d.detail : {}
    throw new VoiceApiError(
      detail.code || 'speaking_failed',
      detail.message || (typeof d.detail === 'string' ? d.detail : tr('api.taskReq', { status: r.status })),
    )
  }
  return r.json()
}

export async function getPracticeStreak(tz: string): Promise<PracticeStreak> {
  return taskReq(`/api/chiron/tasks/streak?timezone=${encodeURIComponent(tz)}`)
}

export interface ImportPreviewQuestion {
  question: string
  question_type: string
  options: Record<string, string> | null
  correct_answer: string
  explanation: string
  audio_text: string
  rubric: string
  audio_url?: string
  source?: { name?: string; license?: string; url?: string }
  duplicate: boolean
}

export interface ImportPreview {
  format: string
  total: number
  valid: number
  duplicates: number
  errors: Array<{ row: number; message: string }>
  questions: ImportPreviewQuestion[]
}

export interface ImportPayload {
  content: string
  filename: string
  format: string
  title: string
  practice_type: 'casual' | 'professional'
  level: string | null
  goal_type: string | null
  goal_text: string
  time_limit_minutes: number | null
  standard_basis: string
  language: string
}

export async function previewImport(payload: ImportPayload): Promise<ImportPreview> {
  return taskReq('/api/chiron/tasks/import/preview', taskJson('POST', payload))
}

export async function commitImport(
  payload: ImportPayload,
): Promise<ChironTask & { imported: number; duplicates_skipped: number }> {
  return taskReq('/api/chiron/tasks/import/commit', taskJson('POST', payload))
}

export async function downloadPracticeExport(
  format: 'md' | 'csv', tz: string, lang: string,
): Promise<void> {
  const r = await req(
    `/api/chiron/tasks/export?format=${format}&timezone=${encodeURIComponent(tz)}&language=${lang}`,
  )
  if (!r.ok) throw new Error(tr('api.taskReq', { status: r.status }))
  const blob = await r.blob()
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = `chiron-practice-report.${format}`
  document.body.appendChild(a)
  a.click()
  a.remove()
  window.setTimeout(() => URL.revokeObjectURL(url), 4000)
}

export interface SeedStatus {
  exists: boolean
  created_at?: number
  counts?: { library: number; calendar: number; notes: number; tasks: number; memory_facts: number; chat: number }
}

export async function getSeedStatus(): Promise<SeedStatus> {
  return taskReq('/api/chiron/seed/status')
}

export async function createSeedData(tz: string): Promise<SeedStatus> {
  return taskReq('/api/chiron/seed/create', taskJson('POST', { tz }))
}

export async function cleanupSeedData(): Promise<{ cleaned: boolean; removed?: Record<string, number> }> {
  return taskReq('/api/chiron/seed/cleanup', taskJson('POST', {}))
}

export interface ProfileInfo {
  id: string
  username: string
  display_name: string
  role: string
  created_at: string
  disabled: boolean
  preset: string
}

export function namaTampil(u: { username: string; display_name?: string }): string {
  return u.display_name?.trim() || u.username
}

export async function getProfile(): Promise<ProfileInfo> {
  const r = await req('/api/auth/profile')
  if (!r.ok) throw new Error(tr('api.profileLoad'))
  return r.json()
}

export async function listUsers(): Promise<ProfileInfo[]> {
  const r = await req('/api/auth/users')
  if (!r.ok) throw new Error(tr('api.usersLoad'))
  return r.json()
}

export async function createUser(username: string, password: string, displayName = ''): Promise<void> {
  const r = await req('/api/auth/users', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password, preset: 'standard', display_name: displayName }),
  })
  if (!r.ok) {
    const d = await r.json().catch(() => ({}))
    throw new Error(d.detail || tr('api.createUser'))
  }
}

async function userAdminReq(path: string, init: RequestInit, fallback: string): Promise<Response> {
  const r = await req(path, init)
  if (!r.ok) {
    const d = await r.json().catch(() => ({})) as { detail?: unknown }

    const msg = typeof d.detail === 'string'
      ? d.detail
      : Array.isArray(d.detail)
        ? d.detail.map((e) => (e as { msg?: string })?.msg ?? '').filter(Boolean).join('; ')
        : ''
    throw new Error(msg || fallback)
  }
  return r
}

export async function setUserRole(username: string, role: string): Promise<void> {
  await userAdminReq(`/api/auth/users/${encodeURIComponent(username)}/role`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ role }),
  }, tr('settings.users.errRole'))
}

export async function renameUser(username: string, newUsername: string): Promise<ProfileInfo> {
  const r = await userAdminReq(`/api/auth/users/${encodeURIComponent(username)}/username`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ new_username: newUsername }),
  }, tr('settings.users.errRename'))
  return r.json()
}

export async function deleteUser(username: string): Promise<void> {
  await userAdminReq(`/api/auth/users/${encodeURIComponent(username)}`, {
    method: 'DELETE',
  }, tr('settings.users.errDelete'))
}

export async function resetUserPassword(username: string, newPassword: string): Promise<void> {
  await userAdminReq(`/api/auth/users/${encodeURIComponent(username)}/password`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ new_password: newPassword }),
  }, tr('settings.users.errReset'))
}

export async function renameOwnUsername(newUsername: string): Promise<ProfileInfo> {
  const r = await userAdminReq('/api/auth/profile/username', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ new_username: newUsername }),
  }, tr('settings.users.errRename'))
  return r.json()
}

export async function setUserDisplayName(username: string, displayName: string): Promise<ProfileInfo> {
  const r = await userAdminReq(`/api/auth/users/${encodeURIComponent(username)}/display-name`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ display_name: displayName }),
  }, tr('settings.users.errDisp'))
  return r.json()
}

export async function setOwnDisplayName(displayName: string): Promise<ProfileInfo> {
  const r = await userAdminReq('/api/auth/profile/display-name', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ display_name: displayName }),
  }, tr('settings.users.errDisp'))
  return r.json()
}

export interface SessionSummary {
  id: string
  title: string | null

  created_at: string | number
  updated_at: string | number
  message_count: number

  pinned?: boolean
  archived?: boolean
  preferences?: { pinned?: boolean; archived?: boolean }

  deleted_at?: string | number | null
}

export const sessionPinned = (s: SessionSummary): boolean =>
  Boolean(s.pinned ?? s.preferences?.pinned)
export const sessionArchived = (s: SessionSummary): boolean =>
  Boolean(s.archived ?? s.preferences?.archived)

export interface SessionEvent {
  type?: string
  content?: unknown
  stage?: string
  source?: string
  metadata?: Record<string, unknown>
}

export interface SessionMessage {
  role: string
  content: unknown
  id?: number
  created_at?: number | string | null
  attachments?: { type?: string; filename?: string; mime_type?: string; url?: string }[]

  events?: SessionEvent[]
  trace?: { started_at?: number; ended_at?: number }
}

export async function listSessions(limit = 200, offset = 0): Promise<SessionSummary[]> {
  const r = await req(`/api/sessions?limit=${limit}&offset=${offset}`)
  if (!r.ok) return []
  const d = await r.json()
  return (d.sessions ?? []) as SessionSummary[]
}

export async function listAllSessions(): Promise<SessionSummary[]> {
  const page = 200
  const all: SessionSummary[] = []
  for (let offset = 0; offset < 2000; offset += page) {
    const rows = await listSessions(page, offset)
    all.push(...rows)
    if (rows.length < page) break
  }
  return all
}

export async function getSession(sessionId: string): Promise<{ messages: SessionMessage[] }> {
  const r = await req(`/api/sessions/${encodeURIComponent(sessionId)}`)
  if (!r.ok) throw new Error(tr('api.sessionLoad'))
  const d = await r.json()
  return { messages: (d.messages ?? []) as SessionMessage[] }
}

export async function patchSessionOrganization(
  sessionId: string,
  changes: { pinned?: boolean; archived?: boolean },
): Promise<void> {
  const r = await req(`/api/sessions/${encodeURIComponent(sessionId)}/organization`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(changes),
  })
  if (!r.ok) throw new Error(tr('api.sessionPatch'))
}

export async function deleteSession(sessionId: string): Promise<void> {
  const r = await req(`/api/sessions/${encodeURIComponent(sessionId)}`, { method: 'DELETE' })
  if (!r.ok) throw new Error(tr('api.sessionDelete'))
}

export async function compactSession(
  sessionId: string,
  language: string,
): Promise<{ compacted: boolean; method?: string; messages_folded?: number }> {
  const r = await req(`/api/sessions/${encodeURIComponent(sessionId)}/compact`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ language }),
  })
  if (!r.ok) throw new Error(tr('api.sessionPatch'))
  return (await r.json()) as { compacted: boolean; method?: string; messages_folded?: number }
}

export async function listRecycleBin(limit = 50): Promise<SessionSummary[]> {
  const r = await req(`/api/sessions/recycle-bin?limit=${limit}`)
  if (!r.ok) return []
  const d = await r.json()
  return (d.sessions ?? []) as SessionSummary[]
}

export async function restoreSession(sessionId: string): Promise<void> {
  const r = await req(`/api/sessions/${encodeURIComponent(sessionId)}/restore`, { method: 'POST' })
  if (!r.ok) throw new Error(tr('api.sessionRestore'))
}

export async function purgeSession(sessionId: string): Promise<void> {
  const r = await req(`/api/sessions/${encodeURIComponent(sessionId)}/purge`, { method: 'DELETE' })
  if (!r.ok) throw new Error(tr('api.sessionPurge'))
}

export interface NoteItem {
  id: string
  title: string
  body: string
  pinned: boolean
  created_at: number
  updated_at: number
  deleted_at: number | null
}

export async function listNotes(): Promise<NoteItem[]> {
  const r = await req('/api/chiron/notes')
  if (!r.ok) throw new Error(tr('notes.loadFail'))
  return (await r.json()).notes as NoteItem[]
}

export async function createNote(title = '', body = ''): Promise<NoteItem> {
  const r = await req('/api/chiron/notes', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ title, body }),
  })
  if (!r.ok) throw new Error(tr('notes.saveFail'))
  return (await r.json()) as NoteItem
}

export async function updateNote(
  id: string,
  changes: { title?: string; body?: string; pinned?: boolean },
): Promise<NoteItem> {
  const r = await req(`/api/chiron/notes/${encodeURIComponent(id)}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(changes),
  })
  if (!r.ok) throw new Error(tr('notes.saveFail'))
  return (await r.json()) as NoteItem
}

export async function deleteNote(id: string): Promise<void> {
  const r = await req(`/api/chiron/notes/${encodeURIComponent(id)}`, { method: 'DELETE' })
  if (!r.ok) throw new Error(tr('api.delete'))
}

export async function listNotesTrash(): Promise<NoteItem[]> {
  const r = await req('/api/chiron/notes/trash')
  if (!r.ok) return []
  return (await r.json()).notes as NoteItem[]
}

export async function restoreNote(id: string): Promise<void> {
  const r = await req(`/api/chiron/notes/${encodeURIComponent(id)}/restore`, { method: 'POST' })
  if (!r.ok) throw new Error(tr('api.sessionRestore'))
}

export async function purgeNote(id: string): Promise<void> {
  const r = await req(`/api/chiron/notes/${encodeURIComponent(id)}/purge`, { method: 'DELETE' })
  if (!r.ok) throw new Error(tr('api.sessionPurge'))
}

export interface SettingsCatalog {
  version: number
  connections: Array<Record<string, unknown>>
  services: Record<string, {
    active_profile_id: string | null
    active_model_id: string | null
    profiles: Array<Record<string, unknown>>
  }>
}

export async function getCatalog(): Promise<SettingsCatalog> {
  const r = await req('/api/settings/catalog')
  if (!r.ok) throw new Error(tr('api.catalogRead'))
  return (await r.json()).catalog as SettingsCatalog
}

export async function putCatalog(catalog: SettingsCatalog): Promise<void> {
  const r = await req('/api/settings/catalog', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ catalog }),
  })
  if (!r.ok) {
    const d = await r.json().catch(() => ({}))
    throw new Error(d.detail || tr('api.catalogSave'))
  }
}

export type ThinkingLevel = 'auto' | 'low' | 'medium' | 'high'

function activeModelEntry(
  catalog: SettingsCatalog,
  svcName: string,
): Record<string, unknown> | null {
  const svc = catalog.services[svcName]
  if (!svc) return null
  const prof = svc.profiles.find((p) => p.id === svc.active_profile_id) ?? svc.profiles[0]
  if (!prof) return null
  const models = (prof.models as Array<Record<string, unknown>>) ?? []
  return models.find((m) => m.id === svc.active_model_id) ?? models[0] ?? null
}

export function readThinkingLevel(catalog: SettingsCatalog): ThinkingLevel {
  const m = activeModelEntry(catalog, 'llm')
  const v = m?.reasoning_effort
  return v === 'low' || v === 'medium' || v === 'high' ? v : 'auto'
}

export function writeThinkingLevel(catalog: SettingsCatalog, level: ThinkingLevel): void {
  for (const svcName of ['llm', 'task']) {
    const m = activeModelEntry(catalog, svcName)
    if (!m) continue
    if (level === 'auto') delete m.reasoning_effort
    else m.reasoning_effort = level
  }
}

export interface StorageConfigInfo {
  configured: boolean
  mode: 'r2' | 'local'
  endpoint: string
  bucket: string
  account_id: string
  access_key_tail: string
  has_secret: boolean
}

export async function storageConfigInfo(): Promise<StorageConfigInfo | null> {
  const r = await req('/api/chiron/storage/config')
  if (r.status === 403 || r.status === 404) return null
  if (!r.ok) throw new Error(tr('settings.usage.loadFail'))
  return (await r.json()) as StorageConfigInfo
}

export async function storageConfigSave(body: {
  endpoint: string; bucket: string; account_id: string; access_key: string; secret_key: string
}): Promise<StorageConfigInfo> {
  const r = await req('/api/chiron/storage/config', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  if (!r.ok) throw new Error(tr('settings.usage.loadFail'))
  return (await r.json()) as StorageConfigInfo
}

export async function storageConfigClear(): Promise<StorageConfigInfo> {
  const r = await req('/api/chiron/storage/config', { method: 'DELETE' })
  if (!r.ok) throw new Error(tr('settings.usage.loadFail'))
  return (await r.json()) as StorageConfigInfo
}

export async function storageConfigTest(body: {
  endpoint: string; bucket: string; account_id: string; access_key: string; secret_key: string
}): Promise<{ ok: boolean; detail: string }> {
  const r = await req('/api/chiron/storage/config/test', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  if (!r.ok) throw new Error(tr('settings.usage.loadFail'))
  return (await r.json()) as { ok: boolean; detail: string }
}

export interface ServerAppearance {
  theme?: 'light' | 'dark'
  lang?: Lang
  ui?: UiPrefs
}

export async function getServerAppearance(): Promise<ServerAppearance | null> {
  const r = await req('/api/chiron/preferences/appearance')
  if (!r.ok) throw new Error(tr('api.statusFail'))
  const d = (await r.json()) as { appearance?: ServerAppearance | null }
  return d.appearance ?? null
}

export type TourState = 'pending' | 'done' | 'skipped' | 'none'

export interface TourInfo { state: TourState; pendingId: string | null }

export async function getTourState(): Promise<TourInfo> {
  const r = await req('/api/chiron/preferences/tour')
  if (!r.ok) throw new Error(tr('api.statusFail'))
  const d = (await r.json()) as { tour?: { state?: string; pending_id?: string | null } }
  const st = d.tour?.state
  return {
    state: st === 'pending' || st === 'done' || st === 'skipped' ? st : 'none',
    pendingId: typeof d.tour?.pending_id === 'string' && d.tour.pending_id ? d.tour.pending_id : null,
  }
}

export async function putTourState(state: 'done' | 'skipped'): Promise<void> {
  const r = await req('/api/chiron/preferences/tour', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ state }),
  })
  if (!r.ok) throw new Error(tr('api.statusFail'))
}

export async function putServerAppearance(app: ServerAppearance): Promise<void> {
  const r = await req('/api/chiron/preferences/appearance', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(app),
  })
  if (!r.ok) throw new Error(tr('api.statusFail'))
}

export interface UpdateInfo {
  mode: 'server' | 'desktop' | 'docker'
  current: { version: string; build: string }
  latest: {
    version: string; build: string; name: string | null
    published_at: string | null; url: string | null
    changelog_version: string
    changelog_commits: { sha: string; title: string; url: string }[]
  }
  update_available: boolean
  update_kind: 'version' | 'rebuild' | null
  last_backup: { name: string; size: number; at: string } | null
  pending_not_installed?: boolean
  state: { running: boolean; step: string; progress: number; error: string; error_code?: string; done: boolean; downloaded?: number; total?: number; speed?: number; eta?: number | null; cached?: boolean; restart_ready?: boolean; installer_opened?: boolean; started_at?: string | null }
}

export async function checkUpdate(version: string, build: string): Promise<UpdateInfo> {
  const r = await req(`/api/chiron/update/check?version=${encodeURIComponent(version)}&build=${encodeURIComponent(build)}`)
  if (!r.ok) throw new Error((await r.json().catch(() => ({}))).detail || tr('update.checkFail'))
  return r.json()
}

export async function updateStatus(): Promise<{ state: UpdateInfo['state']; last_backup: UpdateInfo['last_backup'] }> {
  const r = await req('/api/chiron/update/status')
  if (!r.ok) throw new Error(tr('update.checkFail'))
  return r.json()
}

export async function applyUpdate(): Promise<{ ok: boolean; manual?: boolean; commands?: string[]; note?: string }> {
  const r = await req('/api/chiron/update/apply', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ confirm: true }),
  })
  if (!r.ok) throw new Error((await r.json().catch(() => ({}))).detail || tr('update.fail'))
  return r.json()
}

export async function backupDataNow(): Promise<{ backup: { name: string; size: number; at: string }; download: string }> {
  const r = await req('/api/chiron/update/backup', { method: 'POST' })
  if (!r.ok) throw new Error((await r.json().catch(() => ({}))).detail || tr('update.backupFail'))
  return r.json()
}
