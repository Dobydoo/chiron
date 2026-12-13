// Notification system: one global toast channel, a persistent
// Notification Center store, and the Calendar reminder engine.
//
// - toast() is the single entry point for transient messages anywhere
//   in the app. Toasts render as a stack at the top-center of the
//   workspace, each with a countdown progress bar. Warning/error
//   toasts are also recorded in the Notification Center.
// - The Notification Center (opened from the date in the page bar)
//   keeps the last ±50 records per user in localStorage.
// - The reminder engine lives in the shell (mounted by wm.tsx), NOT
//   inside the Calendar window, so reminders fire while the app is
//   open even when the Calendar window is closed. It polls the same
//   occurrences API Calendar uses; the server computes each
//   occurrence's absolute reminder_times. Firing is once per
//   occurrence+reminder (tracked per user in localStorage), reminders
//   show as a centered dialog, and every fired reminder is recorded
//   in the Notification Center. There is no server push: reminders
//   only fire while Chiron is open in the browser.
import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import { listOccurrences, type CalOccurrence } from './api'
import { Icon, type IconName } from './icons'
import { useT, type Lang } from './i18n'

const TZ = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'

// ---------- Notification Center store ----------

export type NotifKind = 'reminder' | 'success' | 'info' | 'warning' | 'error'

export interface NotifItem {
  id: string
  kind: NotifKind
  title: string
  body: string
  at: number // epoch ms
  read: boolean
  eventId?: string // calendar event, for click-through
}

const MAX_NOTIFS = 50

class NotifStore {
  private items: NotifItem[] = []
  private user: string | null = null
  private listeners = new Set<() => void>()

  init(user: string): void {
    if (this.user === user) return
    this.user = user
    soundUser = user
    try {
      const raw = JSON.parse(localStorage.getItem(`chiron-notifications:${user}`) ?? '[]') as NotifItem[]
      this.items = Array.isArray(raw) ? raw.filter((i) => i && typeof i.at === 'number') : []
    } catch { this.items = [] }
    this.emit()
  }

  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn)
    return () => { this.listeners.delete(fn) }
  }

  getSnapshot = (): NotifItem[] => this.items

  private emit(): void {
    if (this.user) {
      try { localStorage.setItem(`chiron-notifications:${this.user}`, JSON.stringify(this.items)) } catch { /* ignore */ }
    }
    this.listeners.forEach((fn) => fn())
  }

  add(input: { kind: NotifKind; title: string; body: string; at?: number; read?: boolean; eventId?: string }): void {
    const item: NotifItem = {
      id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
      kind: input.kind,
      title: input.title,
      body: input.body,
      at: input.at ?? Date.now(),
      read: input.read ?? false,
      eventId: input.eventId,
    }
    this.items = [item, ...this.items].slice(0, MAX_NOTIFS)
    this.emit()
    // Audible cue for fresh attention-worthy records only: reminders
    // and warning/error records. Silent backfills (old reminder_times
    // recorded read on startup) never beep.
    const fresh = Date.now() - item.at < 5000
    if (fresh && (item.kind === 'reminder' || item.kind === 'warning' || item.kind === 'error')) {
      playNotifSound()
    }
  }

  markAllRead(): void {
    if (this.items.every((i) => i.read)) return
    this.items = this.items.map((i) => ({ ...i, read: true }))
    this.emit()
  }

  clear(): void {
    if (this.items.length === 0) return
    this.items = []
    this.emit()
  }
}

export const notifStore = new NotifStore()

export function useNotifications(): NotifItem[] {
  return useSyncExternalStore(notifStore.subscribe, notifStore.getSnapshot, notifStore.getSnapshot)
}

// ---------- Notification sounds ----------
// Five short synthesized WAVs shipped in /sounds/ (no external files)
// plus a silent option. The choice is a per-user preference in
// localStorage; playback goes through one shared Audio element.

export type NotifSoundId = 'lembut' | 'klasik' | 'ceria' | 'minimal' | 'lonceng' | 'none'

export const NOTIF_SOUND_IDS: NotifSoundId[] = ['lembut', 'klasik', 'ceria', 'minimal', 'lonceng', 'none']

const DEFAULT_SOUND: NotifSoundId = 'lembut'
const soundPrefKey = (user: string) => `chiron-notif-sound:${user}`

// Set by notifStore.init so add() can resolve the current user's
// preference without threading the username through every call site.
let soundUser: string | null = null

export function getNotifSound(user: string): NotifSoundId {
  try {
    const v = localStorage.getItem(soundPrefKey(user)) as NotifSoundId | null
    if (v && NOTIF_SOUND_IDS.includes(v)) return v
  } catch { /* ignore */ }
  return DEFAULT_SOUND
}

export function setNotifSound(user: string, id: NotifSoundId): void {
  try { localStorage.setItem(soundPrefKey(user), id) } catch { /* ignore */ }
  if (soundUser === user) previewNotifSound(id)
}

let soundAudio: HTMLAudioElement | null = null

function playSoundFile(id: NotifSoundId): void {
  if (id === 'none') return
  try {
    soundAudio ??= new Audio()
    soundAudio.src = `/sounds/${id}.wav`
    soundAudio.currentTime = 0
    void soundAudio.play().catch(() => { /* autoplay policy: ignore */ })
  } catch { /* no audio available */ }
}

/** Play the current user's chosen notification sound. */
export function playNotifSound(): void {
  if (soundUser) playSoundFile(getNotifSound(soundUser))
}

/** Play a specific sound (the Settings preview buttons). */
export function previewNotifSound(id: NotifSoundId): void {
  playSoundFile(id)
}

/** Fire a real test notification end to end: a Notification Center
 *  record, a toast, and the chosen sound. Used by the admin test
 *  tools in Settings. */
export function fireTestNotification(title: string, body: string): void {
  notifStore.add({ kind: 'info', title, body })
  toast({ kind: 'info', title, body })
  playNotifSound()
}

// ---------- Global toasts ----------

export type ToastKind = 'success' | 'info' | 'warning' | 'error'

export interface ToastAction { label: string; onClick: () => void | Promise<void> }

export interface ToastInput {
  kind?: ToastKind
  title?: string
  body: string
  action?: ToastAction
  duration?: number // ms; defaults per kind below
}

interface ToastItem {
  id: number
  kind: ToastKind
  title?: string
  body: string
  action?: ToastAction
  duration: number
}

const TOAST_DEFAULT_MS: Record<ToastKind, number> = { success: 5000, info: 5000, warning: 7000, error: 9000 }
const TOAST_ICONS: Record<ToastKind, IconName> = { success: 'check', info: 'info', warning: 'alert-circle', error: 'alert-circle' }

let toastSeq = 0

/** Fire a global toast. Warning/error toasts are also recorded in the
 *  Notification Center so they survive their own countdown. */
export function toast(input: ToastInput): void {
  const kind = input.kind ?? 'info'
  if (kind === 'warning' || kind === 'error') {
    notifStore.add({ kind, title: input.title ?? '', body: input.body })
  }
  const item: ToastItem = {
    id: ++toastSeq,
    kind,
    title: input.title,
    body: input.body,
    action: input.action,
    duration: input.duration ?? TOAST_DEFAULT_MS[kind],
  }
  window.dispatchEvent(new CustomEvent<ToastItem>('chiron-toast', { detail: item }))
}

function ToastCard({ item, closeLabel, onDone }: { item: ToastItem; closeLabel: string; onDone: (id: number) => void }) {
  const [remain, setRemain] = useState(1)
  const [paused, setPaused] = useState(false)
  const [leaving, setLeaving] = useState(false)
  const elapsedRef = useRef(0)
  const doneRef = useRef(onDone)
  doneRef.current = onDone

  useEffect(() => {
    if (paused || leaving) return
    let raf = 0
    let last: number | null = null
    const step = (ts: number) => {
      if (last == null) last = ts
      elapsedRef.current += ts - last
      last = ts
      const frac = Math.max(0, 1 - elapsedRef.current / item.duration)
      setRemain(frac)
      if (frac <= 0) {
        setLeaving(true)
        window.setTimeout(() => doneRef.current(item.id), 190)
        return
      }
      raf = requestAnimationFrame(step)
    }
    raf = requestAnimationFrame(step)
    return () => cancelAnimationFrame(raf)
  }, [paused, leaving, item.duration, item.id])

  const dismiss = useCallback(() => {
    setLeaving(true)
    window.setTimeout(() => doneRef.current(item.id), 190)
  }, [item.id])

  return (
    <div className={`toast toast-${item.kind}${leaving ? ' leaving' : ''}`} role="status"
      onMouseEnter={() => setPaused(true)} onMouseLeave={() => setPaused(false)}>
      <span className={`toast-icon ${item.kind}`}><Icon name={TOAST_ICONS[item.kind]} size={16} /></span>
      <span className="toast-text">
        {item.title && <span className="toast-title">{item.title}</span>}
        <span className="toast-body">{item.body}</span>
      </span>
      {item.action && (
        <button type="button" className="toast-action" onClick={() => { void item.action?.onClick(); dismiss() }}>
          {item.action.label}
        </button>
      )}
      <button type="button" className="toast-close" aria-label={closeLabel} title={closeLabel} onClick={dismiss}>
        <Icon name="x" size={13} />
      </button>
      <span className="toast-progress"><span className={`toast-progress-fill ${item.kind}`} style={{ width: `${remain * 100}%` }} /></span>
    </div>
  )
}

/** Toast stack, top-center of the workspace (below the page bar). The
 *  horizontal center is measured from the workspace canvas element so
 *  the stack centers on the workspace, not the whole window (the
 *  sidebar would otherwise pull it off-center). */
export function Toaster({ anchorRef }: { anchorRef: RefObject<HTMLElement | null> }) {
  const { t } = useT()
  const [items, setItems] = useState<ToastItem[]>([])
  const [cx, setCx] = useState<number | null>(null)

  useEffect(() => {
    const h = (e: Event) => {
      const item = (e as CustomEvent<ToastItem>).detail
      setItems((prev) => [...prev.slice(-3), item])
    }
    window.addEventListener('chiron-toast', h)
    return () => window.removeEventListener('chiron-toast', h)
  }, [])

  useEffect(() => {
    const update = () => {
      const r = anchorRef.current?.getBoundingClientRect()
      if (r && r.width > 0) setCx(r.left + r.width / 2)
    }
    update()
    window.addEventListener('resize', update)
    const id = window.setInterval(update, 1000)
    return () => { window.removeEventListener('resize', update); window.clearInterval(id) }
  }, [anchorRef])

  const done = useCallback((id: number) => setItems((prev) => prev.filter((x) => x.id !== id)), [])

  if (items.length === 0) return null
  return createPortal(
    <div className="toaster" style={cx != null ? { left: cx } : undefined} aria-live="polite">
      {items.map((item) => (
        <ToastCard key={item.id} item={item} closeLabel={t('common.close')} onDone={done} />
      ))}
    </div>,
    document.body,
  )
}

// ---------- Calendar reminder engine ----------

interface QueuedReminder { occ: CalOccurrence; reminderAt: string; key: string }

interface SnoozeEntry { at: number; occ: CalOccurrence; reminderAt: string }

const firedStorageKey = (user: string) => `chiron-reminders-fired:${user}`
const snoozeStorageKey = (user: string) => `chiron-reminders-snooze:${user}`

function loadFired(user: string): Set<string> {
  try {
    const raw = JSON.parse(localStorage.getItem(firedStorageKey(user)) ?? '[]') as string[]
    return new Set(Array.isArray(raw) ? raw : [])
  } catch { return new Set() }
}

function saveFired(user: string, fired: Set<string>): void {
  try { localStorage.setItem(firedStorageKey(user), JSON.stringify([...fired].slice(-500))) } catch { /* ignore */ }
}

function loadSnoozes(user: string): Record<string, SnoozeEntry> {
  try {
    const raw = JSON.parse(localStorage.getItem(snoozeStorageKey(user)) ?? '{}') as Record<string, SnoozeEntry>
    return raw && typeof raw === 'object' ? raw : {}
  } catch { return {} }
}

function saveSnoozes(user: string, snoozes: Record<string, SnoozeEntry>): void {
  try { localStorage.setItem(snoozeStorageKey(user), JSON.stringify(snoozes)) } catch { /* ignore */ }
}

const localeOf = (lang: Lang) => (lang === 'en' ? 'en-US' : 'id-ID')

export function fmtOccStart(occ: CalOccurrence, lang: Lang): string {
  if (occ.all_day) {
    const [y, m, d] = occ.start.split('-').map(Number)
    return new Date(y, (m || 1) - 1, d || 1).toLocaleDateString(localeOf(lang), {
      weekday: 'long', day: 'numeric', month: 'long', year: 'numeric',
    })
  }
  return new Date(occ.start).toLocaleString(localeOf(lang), {
    weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit',
  })
}

/**
 * Shell-level reminder engine + dialog queue. Polls occurrences every
 * ±30s; a reminder fires when its server-computed reminder_time passes.
 * Fires exactly once per occurrence+reminder (fired set in
 * localStorage), except snoozed reminders which fire again after
 * 10 minutes. Reminders that came due while the app was closed fire
 * as a dialog only if they are ≤15 minutes stale; older ones (up to
 * 24h) are recorded silently in the Notification Center, already read.
 */
export function ReminderEngine({ username, openApp }: { username: string; openApp: (appId: string) => void }) {
  const { t, lang } = useT(username)
  const [queue, setQueue] = useState<QueuedReminder[]>([])
  const tRef = useRef(t)
  tRef.current = t
  const langRef = useRef(lang)
  langRef.current = lang
  const openAppRef = useRef(openApp)
  openAppRef.current = openApp

  useEffect(() => {
    notifStore.init(username)
    let alive = true

    const fire = (occ: CalOccurrence, reminderAt: string, key: string) => {
      const tt = tRef.current
      const title = occ.title?.trim() || tt('cal.untitled')
      notifStore.add({
        kind: 'reminder',
        title,
        body: tt('notify.reminder.startsAt', { when: fmtOccStart(occ, langRef.current) }),
        eventId: occ.event_id,
      })
      setQueue((q) => (q.some((x) => x.key === key) ? q : [...q, { occ, reminderAt, key }]))
    }

    const check = async () => {
      const now = Date.now()
      // Snoozed reminders whose time has come fire again.
      const snoozes = loadSnoozes(username)
      let snoozeChanged = false
      for (const [key, s] of Object.entries(snoozes)) {
        if (s.at <= now && s.occ) {
          delete snoozes[key]
          snoozeChanged = true
          if (alive) fire(s.occ, s.reminderAt, `${key}:again:${s.at}`)
        }
      }
      if (snoozeChanged) saveSnoozes(username, snoozes)

      let occs: CalOccurrence[]
      try {
        occs = await listOccurrences(
          new Date(now - 24 * 3600 * 1000).toISOString(),
          new Date(now + 7 * 24 * 3600 * 1000).toISOString(),
          TZ,
        )
      } catch { return /* calendar unreachable; the next tick retries */ }
      if (!alive) return
      const fired = loadFired(username)
      let firedChanged = false
      for (const occ of occs) {
        for (const rt of occ.reminder_times ?? []) {
          const rtMs = new Date(rt).getTime()
          if (Number.isNaN(rtMs) || rtMs > now) continue
          const key = `${occ.id}@${rt}`
          if (fired.has(key)) continue
          fired.add(key)
          firedChanged = true
          const age = now - rtMs
          if (age <= 15 * 60 * 1000) {
            fire(occ, rt, key)
          } else if (age <= 24 * 3600 * 1000) {
            const tt = tRef.current
            notifStore.add({
              kind: 'reminder',
              title: occ.title?.trim() || tt('cal.untitled'),
              body: tt('notify.reminder.startsAt', { when: fmtOccStart(occ, langRef.current) }),
              at: rtMs,
              read: true,
              eventId: occ.event_id,
            })
          }
        }
      }
      if (firedChanged) saveFired(username, fired)
    }

    void check()
    const id = window.setInterval(() => { void check() }, 30000)
    return () => { alive = false; window.clearInterval(id) }
  }, [username])

  const current = queue[0]
  if (!current) return null
  const { occ } = current
  const title = occ.title?.trim() || t('cal.untitled')

  const pop = () => setQueue((q) => q.slice(1))
  const snooze = () => {
    const snoozes = loadSnoozes(username)
    snoozes[current.key] = { at: Date.now() + 10 * 60 * 1000, occ, reminderAt: current.reminderAt }
    saveSnoozes(username, snoozes)
    pop()
  }
  const openCalendar = () => { openAppRef.current('calendar'); pop() }

  return createPortal(
    <div className="dialog-backdrop reminder-backdrop">
      <div className="dialog-card reminder-card" role="alertdialog" aria-label={t('notify.reminder.label')}>
        <div className="reminder-head">
          <span className="reminder-ico"><Icon name="bell" size={17} /></span>
          <h3 className="dialog-title" style={{ margin: 0 }}>{title}</h3>
        </div>
        <div className="dialog-body">
          <p style={{ margin: '2px 0 0' }}>{t('notify.reminder.startsAt', { when: fmtOccStart(occ, lang) })}</p>
          {occ.location?.trim() && <p style={{ margin: '4px 0 0' }}>{occ.location}</p>}
          {queue.length > 1 && <p className="reminder-more">{`+${queue.length - 1}`}</p>}
        </div>
        <div className="dialog-actions reminder-actions">
          <button type="button" className="btn-ghost" onClick={snooze}>{t('notify.reminder.snooze')}</button>
          <button type="button" className="btn-ghost" onClick={pop}>{t('common.close')}</button>
          <button type="button" className="btn-primary" style={{ width: 'auto', padding: '0 18px' }} onClick={openCalendar}>
            {t('notify.reminder.openCalendar')}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  )
}

// Re-exported so wm.tsx can format record times without importing
// translate directly for this one helper.
export function notifTimeLabel(at: number, lang: Lang): string {
  return new Date(at).toLocaleString(localeOf(lang), {
    day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit',
  })
}

// ---------- Notification Center calendar helpers ----------
// Shared by the Notification Center panel in wm.tsx: local date keys,
// occurrence-to-day mapping (same rule the Calendar window uses), and
// the quick-add text parser.

const pad2 = (n: number) => String(n).padStart(2, '0')

export const ncDayKey = (d: Date): string =>
  `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`

export function ncAddDaysKey(k: string, n: number): string {
  const [y, m, d] = k.split('-').map(Number)
  const dt = new Date(y, (m || 1) - 1, d || 1)
  dt.setDate(dt.getDate() + n)
  return ncDayKey(dt)
}

/** Local day keys an occurrence covers (all-day spans expand; timed
 *  occurrences belong to their local start day). */
export function ncOccDayKeys(o: CalOccurrence): string[] {
  if (o.all_day) {
    const keys: string[] = []
    for (let k = o.start; k < o.end && keys.length < 62; k = ncAddDaysKey(k, 1)) keys.push(k)
    return keys.length ? keys : [o.start]
  }
  return [ncDayKey(new Date(o.start))]
}

/**
 * Parse a quick-add line like "Makan malam 19:00", "Dinner 7 PM" or
 * "Belanja 19.00": an optional clock time is lifted out of the text and
 * the rest becomes the title. No time found -> time is null (the caller
 * files the event as all-day on the selected date).
 */
export function parseQuickAdd(text: string): { title: string; time: { h: number; m: number } | null } {
  let time: { h: number; m: number } | null = null
  let rest = text
  // An explicit AM/PM marker wins over the plain HH:MM pattern, so
  // "Call 9:30 AM" does not leave a stray "AM" in the title.
  const ap = text.match(/(\d{1,2})(?:[:.](\d{2}))?\s*(am|pm)\b/i)
  if (ap) {
    let h = Number(ap[1]); const m = ap[2] ? Number(ap[2]) : 0
    if (h >= 1 && h <= 12 && m <= 59) {
      if (/pm/i.test(ap[3]) && h < 12) h += 12
      if (/am/i.test(ap[3]) && h === 12) h = 0
      time = { h, m }
      rest = text.replace(ap[0], ' ')
    }
  }
  if (!time) {
    const hm = text.match(/(\d{1,2})[:.](\d{2})/)
    if (hm) {
      const h = Number(hm[1]); const m = Number(hm[2])
      if (h <= 23 && m <= 59) {
        time = { h, m }
        rest = text.replace(hm[0], ' ')
      }
    }
  }
  const title = rest.replace(/\s+/g, ' ').replace(/^[\s·\-–—,;]+|[\s·\-–—,;]+$/g, '').trim()
  return { title, time }
}
