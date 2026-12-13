import { createContext, Suspense, useCallback, useContext, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { APPS, appById, appTitle } from './apps'
import {
  createCalendar, createEvent, deleteSession, getProfile, getSession, listCalendars, listOccurrences,
  listAllSessions, logout, namaTampil, patchSessionOrganization,
  sessionArchived, sessionPinned, type CalCalendar, type CalEventInput, type CalOccurrence, type SessionSummary,
} from './api'
import { Icon, type IconName } from './icons'
import { Dialog, Dropdown, useTheme, useUiPrefs } from './ui'
import { initAppearanceSync } from './prefsync'
import { AppGate } from './pinpad'
import { AppErrorBoundary } from './boundary'
import { fetchPrivacyStatus, lockNow, startPrivacyAutoLock, type PrivacyScope } from './privacy'
import {
  ReminderEngine, Toaster, ncAddDaysKey, ncDayKey, ncOccDayKeys, notifStore, notifTimeLabel,
  parseQuickAdd, toast, useNotifications,
} from './notify'
import { translate, useT, type Lang } from './i18n'
import chironIcon from './assets/chiron-icon.png'
import { useLogoVariant } from './logoAssets'
import { APP_NAME, APP_VERSION_LABEL } from './version'
import { Tour } from './tour'

export interface ShellApi {
  openApp: (appId: string, arg?: string, label?: string) => void
}
export const ShellCtx = createContext<ShellApi>({ openApp: () => undefined })
export const useShell = () => useContext(ShellCtx)

function tsMs(ts: string | number): number {
  if (typeof ts === 'number') return ts > 1e12 ? ts : ts * 1000
  const n = Number(ts)
  if (ts.trim() !== '' && !ts.includes('T') && !Number.isNaN(n)) return n > 1e12 ? n : n * 1000
  return new Date(ts).getTime()
}

export function relTime(ts: string | number, lang: Lang): string {
  const t = tsMs(ts)
  if (Number.isNaN(t)) return ''
  const s = Math.max(0, Math.floor((Date.now() - t) / 1000))
  const locale = lang === 'en' ? 'en-US' : 'id-ID'
  if (s < 60) return translate(lang, 'time.justNow')
  const rtf = new Intl.RelativeTimeFormat(locale, { style: 'narrow', numeric: 'always' })
  if (s < 3600) return rtf.format(-Math.floor(s / 60), 'minute')
  if (s < 86400) return rtf.format(-Math.floor(s / 3600), 'hour')
  if (s < 7 * 86400) return rtf.format(-Math.floor(s / 86400), 'day')
  return new Date(t).toLocaleDateString(locale, { day: 'numeric', month: 'short' })
}

function PageTime({ username }: { username: string }) {
  const { lang } = useT()
  const [ui] = useUiPrefs(username)
  const [now, setNow] = useState(() => new Date())
  useEffect(() => {
    const id = window.setInterval(() => setNow(new Date()), 1000)
    return () => window.clearInterval(id)
  }, [])
  const locale = lang === 'en' ? 'en-US' : 'id-ID'
  const parts = new Intl.DateTimeFormat(locale, {
    hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: ui.clockFormat === '12',
  }).formatToParts(now)

  const secIdx = parts.findIndex((p) => p.type === 'second')
  const main = parts.slice(0, secIdx - 1).map((p) => p.value).join('')
  const secSep = secIdx > 0 ? parts[secIdx - 1].value : ''
  const sec = parts[secIdx]?.value ?? ''
  let tail = parts.slice(secIdx + 1).map((p) => p.value).join('')
  if (ui.clockFormat === '12' && !parts.some((p) => p.type === 'dayPeriod')) {
    tail += ` ${now.getHours() < 12 ? 'AM' : 'PM'}`
  }
  return (
    <span className="pagebar-time" aria-hidden="true">
      {main}<span className="time-sec">{secSep}{sec}</span>
      {tail && <span className="time-period">{tail}</span>}
    </span>
  )
}

function PageBarCenter({ username, onOpenCalendar }: { username: string; onOpenCalendar: (dateKey?: string) => void }) {
  const { t, lang } = useT(username)
  const [ui] = useUiPrefs(username)
  const items = useNotifications()
  const unread = items.filter((i) => !i.read).length
  const [open, setOpen] = useState(false)
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null)
  const [now, setNow] = useState(() => new Date())
  const btnRef = useRef<HTMLButtonElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)

  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
  const todayKey = ncDayKey(now)
  const [view, setView] = useState(() => { const d = new Date(); return { y: d.getFullYear(), m: d.getMonth() } })
  const [selected, setSelected] = useState<string>(() => ncDayKey(new Date()))
  const [monthOccs, setMonthOccs] = useState<CalOccurrence[]>([])
  const [calendars, setCalendars] = useState<CalCalendar[]>([])
  const [calErr, setCalErr] = useState(false)
  const [quick, setQuick] = useState('')
  const [quickBusy, setQuickBusy] = useState(false)

  const loadMonth = useCallback(async (y: number, m: number) => {
    const first = new Date(y, m, 1)
    const start = new Date(y, m, 1 - ((first.getDay() + 6) % 7))
    const end = new Date(start.getFullYear(), start.getMonth(), start.getDate() + 42)
    try {
      setMonthOccs(await listOccurrences(start.toISOString(), end.toISOString(), tz))
      setCalErr(false)
    } catch { setCalErr(true) }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => { if (open) void loadMonth(view.y, view.m) }, [open, view, loadMonth])
  useEffect(() => {
    if (!open) return
    listCalendars().then(setCalendars).catch(() => undefined)
  }, [open ])

  useEffect(() => {
    const id = window.setInterval(() => setNow(new Date()), 1000)
    return () => window.clearInterval(id)
  }, [])

  useEffect(() => {
    if (!open) return
    const onDown = (e: PointerEvent) => {
      const target = e.target as Node
      if (panelRef.current?.contains(target) || btnRef.current?.contains(target)) return
      setOpen(false)
    }
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false) }
    document.addEventListener('pointerdown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('pointerdown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [open ])

  const toggle = () => {
    if (open) { setOpen(false); return }
    const r = btnRef.current?.getBoundingClientRect()
    if (r) {
      const width = Math.min(600, window.innerWidth - 16)
      const left = Math.max(8, Math.min(r.left + r.width / 2 - width / 2, window.innerWidth - width - 8))
      setPos({ left, top: r.bottom + 6 })
    }
    setOpen(true)
    notifStore.markAllRead()
  }

  const locale = lang === 'en' ? 'en-US' : 'id-ID'
  const full = new Intl.DateTimeFormat(locale, {
    weekday: 'long', day: 'numeric', month: 'long', year: 'numeric',
  }).format(now)
  const short = new Intl.DateTimeFormat(locale, {
    weekday: 'short', day: 'numeric', month: 'short',
  }).format(now)

  const timeHM = new Intl.DateTimeFormat(locale, {
    hour: '2-digit', minute: '2-digit', hour12: ui.clockFormat === '12',
  }).format(now)
  const kindIcon = (kind: string): IconName => (kind === 'reminder' ? 'bell'
    : kind === 'success' ? 'check'
    : kind === 'warning' || kind === 'error' ? 'alert-circle' : 'info')

  const firstOfMonth = new Date(view.y, view.m, 1)
  const gridStart = new Date(view.y, view.m, 1 - ((firstOfMonth.getDay() + 6) % 7))
  const cells = Array.from({ length: 42 }, (_, i) =>
    new Date(gridStart.getFullYear(), gridStart.getMonth(), gridStart.getDate() + i))
  const dotDays = new Set(monthOccs.flatMap((o) => ncOccDayKeys(o)))
  const monthTitle = new Intl.DateTimeFormat(locale, { month: 'long', year: 'numeric' }).format(firstOfMonth)
  const dowNames = Array.from({ length: 7 }, (_, i) =>
    new Intl.DateTimeFormat(locale, { weekday: 'narrow' }).format(new Date(2024, 0, 1 + i)))
  const dayEvents = monthOccs
    .filter((o) => ncOccDayKeys(o).includes(selected))
    .sort((a, b) => Number(b.all_day) - Number(a.all_day) || a.start.localeCompare(b.start))
  const selParts = selected.split('-').map(Number)
  const selDate = new Date(selParts[0], (selParts[1] || 1) - 1, selParts[2] || 1)
  const detailTitle = selected === todayKey
    ? `${t('notify.nc.todayWord')}, ${new Intl.DateTimeFormat(locale, { day: 'numeric', month: 'long' }).format(selDate)}`
    : new Intl.DateTimeFormat(locale, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' }).format(selDate)
  const evColor = (o: CalOccurrence): string =>
    o.color || calendars.find((c) => c.id === o.calendar_id)?.color || 'var(--accent)'
  const evTime = (o: CalOccurrence): string => (o.all_day
    ? t('cal.allDay')
    : new Date(o.start).toLocaleTimeString(locale, {
      hour: '2-digit', minute: '2-digit', hour12: ui.clockFormat === '12',
    }))

  const shiftMonth = (n: number) => {
    setView((v) => { const d = new Date(v.y, v.m + n, 1); return { y: d.getFullYear(), m: d.getMonth() } })
  }

  const quickAdd = async () => {
    const parsed = parseQuickAdd(quick)
    if (!parsed.title && !parsed.time) return
    setQuickBusy(true)
    try {
      let cals = calendars
      if (cals.length === 0) {
        const created = await createCalendar(t('cal.defaultName'), '#b0501e')
        cals = [created]
        setCalendars(cals)
      }
      const cal = cals.find((c) => c.is_default) ?? cals[0]
      const title = parsed.title || t('cal.untitled')
      const input: CalEventInput = parsed.time
        ? (() => {
          const start = new Date(selParts[0], (selParts[1] || 1) - 1, selParts[2] || 1, parsed.time.h, parsed.time.m)
          return {
            calendar_id: cal.id, title, notes: '', location: '', all_day: false,
            start: start.toISOString(), end: new Date(start.getTime() + 3600_000).toISOString(),
            tzid: tz, rrule: null, reminders: [],
          }
        })()
        : {
          calendar_id: cal.id, title, notes: '', location: '', all_day: true,
          start: selected, end: ncAddDaysKey(selected, 1),
          tzid: tz, rrule: null, reminders: [],
        }
      await createEvent(input)
      window.dispatchEvent(new CustomEvent('chiron-calendar-changed'))
      setQuick('')
      toast({ kind: 'success', body: t('notify.nc.eventAdded') })
      await loadMonth(view.y, view.m)
    } catch {
      toast({ kind: 'error', body: t('notify.nc.eventAddFail') })
    } finally { setQuickBusy(false) }
  }

  const gotoCalendar = (key?: string) => { onOpenCalendar(key); setOpen(false) }

  return (
    <div className="pagebar-center">
      <button ref={btnRef} type="button" className="pagebar-date" onClick={toggle}
        title={t('notify.center.title')} aria-label={t('notify.center.open')} aria-expanded={open}>
        <span className="date-full">{full}</span>
        <span className="date-short">{short}</span>
        <span className="date-mobile">{short} · {timeHM}</span>
        <span className="date-bell"><Icon name="bell" size={13} /></span>
        {unread > 0 && <span className="notif-badge">{unread > 9 ? '9+' : unread}</span>}
      </button>
      {open && pos && createPortal(
        <div ref={panelRef} className="notif-panel" style={{ left: pos.left, top: pos.top }} role="dialog" aria-label={t('notify.center.title')}>
          <div className="notif-top">
            <div className="nc-cal">
              <div className="nc-cal-head">
                <span className="nc-cal-title">{monthTitle}</span>
                <span className="nc-cal-nav">
                  <button type="button" className="nc-nav-btn" aria-label={t('cal.prevMonth')} title={t('cal.prevMonth')}
                    onClick={() => shiftMonth(-1)}>
                    <Icon name="chevron-left" size={15} />
                  </button>
                  <button type="button" className="nc-nav-btn" aria-label={t('cal.nextMonth')} title={t('cal.nextMonth')}
                    onClick={() => shiftMonth(1)}>
                    <Icon name="chevron-right" size={15} />
                  </button>
                </span>
              </div>
              <div className="nc-dow" aria-hidden="true">
                {dowNames.map((d, i) => <span key={i}>{d}</span>)}
              </div>
              <div className="nc-grid">
                {cells.map((d) => {
                  const k = ncDayKey(d)
                  return (
                    <button key={k} type="button"
                      className={`nc-day${d.getMonth() === view.m ? '' : ' dim'}${k === todayKey ? ' today' : ''}${k === selected ? ' sel' : ''}`}
                      onClick={() => setSelected(k)} aria-label={k}>
                      {d.getDate()}
                      {dotDays.has(k) && <span className="nc-dot" />}
                    </button>
                  )
                })}
              </div>
            </div>
            <div className="nc-detail">
              <p className="nc-detail-title">{detailTitle}</p>
              <div className="nc-quick">
                <input value={quick} placeholder={t('notify.nc.addPlaceholder')}
                  onChange={(e) => setQuick(e.target.value)}
                  onKeyDown={(e) => { if (e.key === 'Enter') void quickAdd() }} />
                <button type="button" disabled={quickBusy || !quick.trim()} aria-label={t('notify.nc.addAria')}
                  title={t('notify.nc.addAria')} onClick={() => void quickAdd()}>
                  <Icon name="plus" size={16} />
                </button>
              </div>
              {calErr ? (
                <p className="nc-empty-events">{t('notify.nc.loadFail')}</p>
              ) : dayEvents.length === 0 ? (
                <p className="nc-empty-events">{t('notify.nc.noEvents')}</p>
              ) : (
                <div className="nc-events">
                  {dayEvents.map((o) => (
                    <button key={o.id} type="button" className="nc-ev" onClick={() => gotoCalendar(selected)}>
                      <span className="nc-ev-dot" style={{ background: evColor(o) }} />
                      <span className="nc-ev-text">
                        <span className="nc-ev-title">{o.title?.trim() || t('cal.untitled')}</span>
                        <span className="nc-ev-meta">
                          {evTime(o)}
                          {o.location?.trim() ? ` · ${o.location}` : ''}
                          {(o.reminders?.length ?? 0) > 0 ? ` · ${t('notify.nc.reminderTag')}` : ''}
                        </span>
                      </span>
                    </button>
                  ))}
                </div>
              )}
            </div>
          </div>
          <div className="notif-section-head">
            <span className="notif-section-title">{t('notify.nc.notifications')}</span>
            {items.length > 0 && (
              <button type="button" className="notif-clear" onClick={() => notifStore.clear()}>{t('notify.center.clear')}</button>
            )}
          </div>
          {items.length === 0 ? (
            <div className="notif-empty">
              <span className="notif-empty-ico"><Icon name="bell" size={20} /></span>
              <p className="notif-empty-title">{t('notify.center.empty')}</p>
              <p className="notif-empty-body">{t('notify.center.emptyBody')}</p>
            </div>
          ) : (
            <div className="notif-list">
              {items.map((item) => (
                <button key={item.id} type="button" className={`notif-item kind-${item.kind}`}
                  onClick={() => { if (item.kind === 'reminder') gotoCalendar() }}>
                  <span className={`notif-ico ${item.kind}`}><Icon name={kindIcon(item.kind)} size={14} /></span>
                  <span className="notif-text">
                    <span className="notif-item-title">{item.title || item.body}</span>
                    {item.title && item.body && <span className="notif-item-body">{item.body}</span>}
                    <span className="notif-item-time">{relTime(item.at, lang)} · {notifTimeLabel(item.at, lang)}</span>
                  </span>
                </button>
              ))}
            </div>
          )}
        </div>,
        document.body,
      )}
    </div>
  )
}

export interface WinState {
  id: number
  appId: string
  arg?: string
  label?: string
  x: number
  y: number
  w: number
  h: number
  z: number
  minimized: boolean
  maximized: boolean
  prev?: { x: number; y: number; w: number; h: number }
}

interface Geom { x: number; y: number; w: number; h: number }

const GROUPS: Array<'Belajar' | 'Ruang Kerja' | 'Sistem'> = ['Belajar', 'Ruang Kerja', 'Sistem']

function loadLayout(user: string): WinState[] {
  try {
    const raw = localStorage.getItem(`chiron-layout3:${user}`)
    if (raw) return JSON.parse(raw) as WinState[]
  } catch {  }
  return []
}

const APP_PRIVACY_SCOPE: Record<string, PrivacyScope> = {
  email: 'email', notes: 'notes', library: 'library', gallery: 'gallery',
}

const MOBILE_NAV_APPS = ['chat', 'library', 'notes', 'calendar']

function ChatHistoryMenu({ variant, label, icon, navActive, openDot, convs, archived, activeConv, lang, onOpenApp, onPick, onNew, onPin, onArchive, onUnarchive, onDelete }: {
  variant: 'nav' | 'title'
  label: string
  icon?: IconName
  navActive?: boolean
  openDot?: boolean
  convs: SessionSummary[]
  archived: SessionSummary[]
  activeConv: string | null
  lang: Lang
  onOpenApp?: () => void
  onPick: (s: SessionSummary) => void
  onNew: () => void
  onPin: (s: SessionSummary) => void
  onArchive: (s: SessionSummary) => void
  onUnarchive: (s: SessionSummary) => void
  onDelete: (s: SessionSummary) => void
}) {
  const { t } = useT()
  const [open, setOpen] = useState(false)
  const [showArchived, setShowArchived] = useState(false)
  const wrapRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!open || variant !== 'title') return
    const onDown = (e: PointerEvent) => {
      if (!wrapRef.current?.contains(e.target as Node)) setOpen(false)
    }
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false) }
    document.addEventListener('pointerdown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('pointerdown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [open, variant])

  const row = (s: SessionSummary, tabbable: boolean, isArchived: boolean) => {
    const pinned = sessionPinned(s)
    return (
      <div key={s.id} className={`conv-item chat-menu-row${activeConv === s.id ? ' active' : ''}`}>
        <button type="button" role="menuitem" tabIndex={tabbable ? undefined : -1}
          className="conv-main"
          title={s.title ?? t('shell.conversation')}
          onClick={() => { if (variant === 'title') setOpen(false); onPick(s) }}>
          {pinned && <Icon name="pin" size={12} style={{ color: 'var(--accent)', flex: '0 0 auto' }} />}
          <span className="conv-title">{s.title?.trim() || t('shell.conversation')}</span>
          <span className="conv-time">{relTime(s.updated_at, lang)}</span>
        </button>
        <span className="conv-actions">
          <button type="button" className="conv-act" tabIndex={tabbable ? undefined : -1}
            aria-label={pinned ? t('shell.unpin') : t('shell.pinChat')}
            title={pinned ? t('shell.unpin') : t('shell.pin')}
            onClick={(e) => { e.stopPropagation(); onPin(s) }}>
            <Icon name={pinned ? 'pin-off' : 'pin'} size={13} />
          </button>
          {isArchived ? (
            <button type="button" className="conv-act" tabIndex={tabbable ? undefined : -1}
              aria-label={t('shell.unarchiveChat')} title={t('shell.unarchive')}
              onClick={(e) => { e.stopPropagation(); onUnarchive(s) }}>
              <Icon name="archive-restore" size={13} />
            </button>
          ) : (
            <button type="button" className="conv-act" tabIndex={tabbable ? undefined : -1}
              aria-label={t('shell.archiveChat')} title={t('shell.archive')}
              onClick={(e) => { e.stopPropagation(); onArchive(s) }}>
              <Icon name="archive" size={13} />
            </button>
          )}
          <button type="button" className="conv-act danger" tabIndex={tabbable ? undefined : -1}
            aria-label={t('shell.deleteChat')} title={t('common.delete')}
            onClick={(e) => { e.stopPropagation(); onDelete(s) }}>
            <Icon name="trash-2" size={13} />
          </button>
        </span>
      </div>
    )
  }
  const list = (tabbable: boolean, head = true) => (
    <>
      {head && <div className="chat-menu-head">
        <span>{t('shell.chatHistory')}</span>
        <button type="button" className="chat-menu-new" tabIndex={tabbable ? undefined : -1}
          onClick={() => { if (variant === 'title') setOpen(false); onNew() }}>
          <Icon name="square-pen" size={13} />
          {t('shell.newChat')}
        </button>
      </div>}
      <div className="chat-menu-list">
        {convs.length === 0 ? (
          <p className="chat-menu-empty">{t('shell.noChats')}</p>
        ) : convs.map((s) => row(s, tabbable, false))}
        {archived.length > 0 && (
          <>
            <button type="button" className="chat-menu-archived-toggle"
              tabIndex={tabbable ? undefined : -1} aria-expanded={showArchived}
              onClick={() => setShowArchived((v) => !v)}>
              <Icon name="archive" size={12} />
              <span>{t('shell.archivedChats', { count: archived.length })}</span>
              <span className={`chat-menu-chev-ico${showArchived ? ' open' : ''}`}><Icon name="chevron-down" size={13} /></span>
            </button>
            {showArchived && archived.map((s) => row(s, tabbable, true))}
          </>
        )}
      </div>
    </>
  )
  if (variant === 'title') {
    return (
      <div className="chat-menu-wrap title" ref={wrapRef}>
        <button type="button" className="win-title-btn"
          aria-haspopup="menu" aria-expanded={open}
          title={t('shell.chatHistory')}
          onPointerDown={(e) => e.stopPropagation()}
          onDoubleClick={(e) => e.stopPropagation()}
          onClick={() => setOpen((o) => !o)}>
          <span className="win-title">{label}</span>
          <span className={`chat-menu-chev-ico${open ? ' open' : ''}`}><Icon name="chevron-down" size={14} /></span>
        </button>
        {open && (
          <div className="chat-menu-panel" role="menu" aria-label={t('shell.chatHistory')}>
            {list(true)}
          </div>
        )}
      </div>
    )
  }
  return (
    <div className="chat-acc" data-tour="app-chat">
      <button type="button" className={`nav-item${navActive ? ' active' : ''}`}
        aria-expanded={open} title={label}
        onClick={() => { onOpenApp?.(); setOpen((o) => !o) }}>
        <span className="nav-ico">{icon && <Icon name={icon} size={18} />}</span>
        <span className="nav-label">{label}</span>
        {openDot && <span className="open-dot" />}
        <span className={`chat-menu-chev-ico${open ? ' open' : ''}`}><Icon name="chevron-down" size={15} /></span>
      </button>
      <div className={`chat-acc-body${open ? ' open' : ''}`} aria-hidden={!open}>
        <div className="chat-acc-inner" role="menu" aria-label={t('shell.chatHistory')}>
          {list(open, false)}
        </div>
      </div>
    </div>
  )
}

function WeeklyReminders({ lang, clock, onOpenDate }: { lang: Lang; clock: '12' | '24'; onOpenDate: (key: string) => void }) {
  const { t } = useT()
  const [occs, setOccs] = useState<CalOccurrence[]>([])
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
  const load = useCallback(async () => {
    try {
      const now = new Date()
      const end = new Date(now.getTime() + 7 * 24 * 3600_000)
      const all = await listOccurrences(now.toISOString(), end.toISOString(), tz)
      const startToday = new Date(now.getFullYear(), now.getMonth(), now.getDate())
      const items = all.filter((o) => {
        const s = o.all_day ? parseDateKey(o.start) : new Date(o.start)
        if (o.all_day) return s >= startToday && s < end
        return s >= now && s < end
      }).sort((a, b) => occInstant(a).getTime() - occInstant(b).getTime())
      setOccs(items)
    } catch {  }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  useEffect(() => {
    void load()
    const iv = setInterval(() => void load(), 60_000)
    const onChanged = () => void load()
    window.addEventListener('chiron-calendar-changed', onChanged)
    window.addEventListener('focus', onChanged)
    return () => {
      clearInterval(iv)
      window.removeEventListener('chiron-calendar-changed', onChanged)
      window.removeEventListener('focus', onChanged)
    }
  }, [load])

  const locale = lang === 'en' ? 'en-US' : 'id-ID'
  const now = new Date()
  const startToday = new Date(now.getFullYear(), now.getMonth(), now.getDate())
  const diffOf = (o: CalOccurrence): number => {
    const d = occInstant(o)
    const dayStart = new Date(d.getFullYear(), d.getMonth(), d.getDate())
    return Math.round((dayStart.getTime() - startToday.getTime()) / 86_400_000)
  }

  const relLabel = (o: CalOccurrence): string => {
    const diffDays = diffOf(o)
    if (diffDays <= 0) {
      if (o.all_day) return t('cal.today')
      const mins = Math.round((new Date(o.start).getTime() - now.getTime()) / 60_000)
      if (mins < 1) return t('shell.inShort.now')
      if (mins < 60) return t('shell.inShort.minute', { n: mins })
      return t('shell.inShort.hour', { n: Math.round(mins / 60) })
    }
    if (diffDays % 7 === 0) return t('shell.inShort.week', { n: diffDays / 7 })
    return t('shell.inShort.day', { n: diffDays })
  }
  const timeLabel = (o: CalOccurrence): string => {
    if (o.all_day) return t('cal.allDay')
    const f = (iso: string) => new Date(iso).toLocaleTimeString(locale, {
      hour: '2-digit', minute: '2-digit', hour12: clock === '12',
    })
    return `${f(o.start)} \u2013 ${f(o.end)}`
  }
  const keyOf = (o: CalOccurrence): string => (o.all_day ? o.start : dateKeyOf(occInstant(o)))

  const dateLabel = (o: CalOccurrence): string =>
    occInstant(o).toLocaleDateString(locale, { day: 'numeric', month: 'short' })

  return (
    <div className="nav-group weekly-group">
      <p className="nav-group-title">Reminder - Weekly</p>
      <button type="button" className="weekly-rail"
        title={`Reminder - Weekly: ${occs.length}`}
        aria-label={`Reminder - Weekly: ${occs.length}`}
        onClick={() => onOpenDate(dateKeyOf(new Date()))}>
        <Icon name="bell" size={18} />
        {occs.length > 0 && <span className="weekly-badge">{occs.length}</span>}
      </button>
      <div className="weekly-list">
        {occs.length === 0 ? (
          <p className="weekly-empty">{t('shell.weeklyEmpty')}</p>
        ) : occs.map((o, i) => (
          <button key={`${o.id}:${o.start}`} type="button"
            className={`weekly-item${i === 0 ? ' next' : ''}`}
            onClick={() => onOpenDate(keyOf(o))} title={o.title}>
            <span className="weekly-item-title">
              {i > 0 && diffOf(o) === 0 && <span className="weekly-dot" aria-hidden="true" />}
              <span className="weekly-item-text">{o.title}</span>
              <span className="weekly-item-rel">{relLabel(o)}</span>
            </span>
            <span className="weekly-item-whenrow">
              <span className="weekly-item-when">{timeLabel(o)}</span>
              <span className="weekly-item-date">{dateLabel(o)}</span>
            </span>
          </button>
        ))}
      </div>
    </div>
  )
}

function parseDateKey(k: string): Date {
  const [y, m, d] = k.split('-').map(Number)
  return new Date(y, (m || 1) - 1, d || 1)
}
function dateKeyOf(d: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}
function occInstant(o: CalOccurrence): Date {
  return o.all_day ? parseDateKey(o.start) : new Date(o.start)
}

export function Shell({ username, isAdmin, onLogout }: { username: string; isAdmin: boolean; onLogout: () => void }) {
  const { t, lang } = useT(username)
  const [wins, setWins] = useState<WinState[]>(() => loadLayout(username))
  const [drawerOpen, setDrawerOpen] = useState(false)

  const [ui, setUi] = useUiPrefs(username)
  const sidebarMode = ui.sidebarMode

  const iconUrl = useLogoVariant(ui.accentTheme, 'icon', chironIcon)
  const [convs, setConvs] = useState<SessionSummary[]>([])
  const [activeConv, setActiveConv] = useState<string | null>(null)
  const [confirmDelete, setConfirmDelete] = useState<SessionSummary | null>(null)
  const [deleteBusy, setDeleteBusy] = useState(false)

  const [selectMode, setSelectMode] = useState(false)
  const [selectedConvs, setSelectedConvs] = useState<string[]>([])
  const [confirmBulk, setConfirmBulk] = useState(false)
  const [bulkBusy, setBulkBusy] = useState(false)
  const [theme, setTheme] = useTheme()

  const [myDisplayName, setMyDisplayName] = useState('')
  useEffect(() => {
    getProfile().then((p) => setMyDisplayName(p.display_name ?? '')).catch(() => undefined)
  }, [])

  useEffect(() => { void initAppearanceSync(username) }, [username])
  const [wsGeom, setWsGeom] = useState<Geom>({ x: 0, y: 0, w: window.innerWidth, h: window.innerHeight })
  const layerRef = useRef<HTMLDivElement>(null)
  const workspaceRef = useRef<HTMLDivElement>(null)
  const sidebarRef = useRef<HTMLElement>(null)
  const winsRef = useRef<WinState[]>(wins)
  winsRef.current = wins
  const ghostRef = useRef<HTMLDivElement>(null)
  const zTop = useRef(wins.reduce((m, w) => Math.max(m, w.z), 0))
  const idSeq = useRef(wins.reduce((m, w) => Math.max(m, w.id), 0))

  const cascadeSeq = useRef(0)
  const dragRef = useRef<{
    id: number; mode: 'move' | 'resize'
    dx: number; dy: number; sw: number; sh: number
    layer: DOMRect; moved: boolean; z: number
  } | null>(null)
  const openedDefault = useRef(false)

  const measure = useCallback(() => {
    const layer = layerRef.current?.getBoundingClientRect()
    const ws = workspaceRef.current?.getBoundingClientRect()
    if (!layer || !ws) return
    setWsGeom({ x: ws.left - layer.left, y: ws.top - layer.top, w: ws.width, h: ws.height })
  }, [])

  useEffect(() => {
    measure()
    const t = setTimeout(measure, 120)
    window.addEventListener('resize', measure)
    return () => { clearTimeout(t); window.removeEventListener('resize', measure) }
  }, [measure])

  useEffect(() => {
    try { localStorage.setItem(`chiron-layout3:${username}`, JSON.stringify(wins)) } catch {  }
  }, [wins, username])

  useEffect(() => {
    try { localStorage.removeItem('chiron-sidebar-hidden') } catch {  }
    measure()
    let raf = 0
    const start = performance.now()
    const loop = () => {
      measure()
      if (performance.now() - start < 340) raf = requestAnimationFrame(loop)
    }
    raf = requestAnimationFrame(loop)
    return () => cancelAnimationFrame(raf)
  }, [sidebarMode, ui.sidebarWidth, measure])

  const onLogoToggle = useCallback(() => {
    if (window.innerWidth <= 900) setDrawerOpen((o) => !o)
    else setUi({ ...ui, sidebarMode: ui.sidebarMode === 'open' ? 'rail' : 'open' })
  }, [ui, setUi])

  useEffect(() => { startPrivacyAutoLock() }, [])

  const [kbOpen, setKbOpen] = useState(false)
  useEffect(() => {
    const vv = window.visualViewport
    if (!vv) return
    const onVv = () => setKbOpen(window.innerHeight - vv.height > 120)
    vv.addEventListener('resize', onVv)
    onVv()
    return () => vv.removeEventListener('resize', onVv)
  }, [])

  const onSidebarResizeDown = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    if (window.innerWidth <= 900) return
    const aside = sidebarRef.current
    if (!aside) return
    e.preventDefault()
    const startX = e.clientX
    const startW = aside.getBoundingClientRect().width
    let lastW = startW
    aside.classList.add('dragging')
    const onMove = (ev: PointerEvent) => {

      lastW = Math.min(380, Math.max(58, startW + (ev.clientX - startX)))
      aside.style.width = `${lastW}px`
      aside.style.flexBasis = `${lastW}px`
      measure()
    }
    const onUp = () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      aside.classList.remove('dragging')
      aside.style.width = ''
      aside.style.flexBasis = ''
      if (lastW >= 180) {
        setUi({ ...ui, sidebarMode: 'open', sidebarWidth: Math.min(360, Math.max(200, Math.round(lastW))) })
      } else {
        setUi({ ...ui, sidebarMode: 'rail' })
      }
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
  }, [ui, setUi, measure])

  const focus = useCallback((id: number) => {
    zTop.current += 1
    const z = zTop.current
    setWins((ws) => ws.map((w) => (w.id === id ? { ...w, z, minimized: false } : w)))
  }, [])

  const [closing, setClosing] = useState<number[]>([])
  const closeTimers = useRef(new Map<number, ReturnType<typeof setTimeout>>())
  useEffect(() => () => { closeTimers.current.forEach((t) => clearTimeout(t)) }, [])
  const cancelClose = useCallback((id: number) => {
    const t = closeTimers.current.get(id)
    if (!t) return
    clearTimeout(t)
    closeTimers.current.delete(id)
    setClosing((c) => c.filter((x) => x !== id))
  }, [])
  const closeWin = useCallback((id: number) => {
    if (closeTimers.current.has(id)) return

    const scope = APP_PRIVACY_SCOPE[winsRef.current.find((w) => w.id === id)?.appId ?? '']
    if (scope) {
      void (async () => {
        const st = await fetchPrivacyStatus()
        if (st?.auto_lock === 'immediate' && st.unlocked.includes(scope)) await lockNow(scope)
      })()
    }
    setClosing((c) => [...c, id])
    const t = setTimeout(() => {
      closeTimers.current.delete(id)
      setClosing((c) => c.filter((x) => x !== id))
      setWins((ws) => ws.filter((w) => w.id !== id))
    }, 160)
    closeTimers.current.set(id, t)
  }, [])

  const centeredGeom = useCallback((w: number, h: number, cascadeStep: number): Geom => {
    const cw = Math.min(w, Math.max(200, wsGeom.w - 8))
    const ch = Math.min(h, Math.max(160, wsGeom.h - 8))
    const off = (cascadeStep % 5) * 28
    const minX = wsGeom.x + 4
    const minY = wsGeom.y + 4
    const maxX = Math.max(minX, wsGeom.x + wsGeom.w - cw - 4)
    const maxY = Math.max(minY, wsGeom.y + wsGeom.h - ch - 4)
    return {
      x: Math.round(Math.min(Math.max(wsGeom.x + (wsGeom.w - cw) / 2 + off, minX), maxX)),
      y: Math.round(Math.min(Math.max(wsGeom.y + (wsGeom.h - ch) / 2 + off, minY), maxY)),
      w: cw,
      h: ch,
    }
  }, [wsGeom])

  const openApp = useCallback((appId: string, arg?: string, label?: string) => {
    setDrawerOpen(false)
    setWins((ws) => {
      const existing = ws.find((w) => w.appId === appId && w.arg === arg)
      if (existing) {
        cancelClose(existing.id)
        zTop.current += 1
        return ws.map((w) => (w.id === existing.id ? { ...w, z: zTop.current, minimized: false } : w))
      }
      idSeq.current += 1
      zTop.current += 1
      cascadeSeq.current += 1
      const narrow = wsGeom.w < 720
      const g = centeredGeom(
        Math.min(880, Math.max(320, wsGeom.w - 52)),
        Math.min(600, Math.max(240, wsGeom.h - 44)),
        cascadeSeq.current - 1,
      )
      const win: WinState = {
        id: idSeq.current,
        appId,
        arg,
        label,
        x: g.x,
        y: g.y,
        w: g.w,
        h: g.h,
        z: zTop.current,
        minimized: false,
        maximized: narrow,
      }
      return [...ws, win]
    })
  }, [wsGeom, cancelClose, centeredGeom])

  useEffect(() => {
    if (openedDefault.current) return
    openedDefault.current = true
    if (wins.length === 0) {
      let hadSaved = false
      try { hadSaved = localStorage.getItem(`chiron-layout3:${username}`) != null } catch {  }
      openApp('chat')
      if (!hadSaved) {
        setWins((ws) => ws.map((w) => (w.appId === 'chat' ? { ...w, maximized: true, prev: undefined } : w)))
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wsGeom.w])

  // Returning from an email OAuth consent flow: the backend callback
  // redirects to /?oauth=ok|error&provider=... — stash the outcome for

  const oauthHandled = useRef(false)
  useEffect(() => {
    if (oauthHandled.current) return
    oauthHandled.current = true
    let params: URLSearchParams | null = null
    try { params = new URLSearchParams(window.location.search) } catch {  }
    const status = params?.get('oauth')
    if (status !== 'ok' && status !== 'error') return
    const w = window as unknown as {
      __chironPendingSettingsSection?: string
      __chironOauthResult?: { status: string; provider: string }
    }
    w.__chironOauthResult = { status, provider: params?.get('provider') || '' }
    w.__chironPendingSettingsSection = 'email'
    try { window.history.replaceState(null, '', window.location.pathname) } catch {  }
    openApp('settings')
    window.dispatchEvent(new CustomEvent('chiron-settings-goto', { detail: 'email' }))
    window.dispatchEvent(new CustomEvent('chiron-email-changed'))
  }, [openApp])

  const provisionalTitles = useRef(new Map<string, string>())
  const loadConvs = useCallback(async () => {
    try {
      const rows = await listAllSessions()
      setConvs(rows.map((r) => {
        const prov = provisionalTitles.current.get(r.id)
        if (!prov) return r
        if (r.title?.trim() && r.title.trim() !== 'New conversation') {
          provisionalTitles.current.delete(r.id)
          return r
        }
        return { ...r, title: prov }
      }))
    } catch {  }
  }, [])

  useEffect(() => {
    void loadConvs()
    const onRefresh = () => void loadConvs()
    const onActive = (e: Event) => setActiveConv((e as CustomEvent<string | null>).detail ?? null)
    const onTitle = (e: Event) => {
      const d = (e as CustomEvent<{ id?: string; title?: string; provisional?: boolean }>).detail
      if (!d?.id || !d.title) return
      const title = d.title
      if (d.provisional) provisionalTitles.current.set(d.id, title)
      else provisionalTitles.current.delete(d.id)
      setConvs((prev) => {
        if (prev.some((r) => r.id === d.id)) {
          return prev.map((r) => (r.id === d.id ? { ...r, title } : r))
        }

        void loadConvs()
        return prev
      })
    }
    window.addEventListener('chiron-sessions-refresh', onRefresh)
    window.addEventListener('chiron-session-active', onActive)
    window.addEventListener('chiron-session-title', onTitle)
    return () => {
      window.removeEventListener('chiron-sessions-refresh', onRefresh)
      window.removeEventListener('chiron-session-active', onActive)
      window.removeEventListener('chiron-session-title', onTitle)
    }
  }, [loadConvs])

  const newChat = useCallback(() => {
    openApp('chat')
    setActiveConv(null)
    window.dispatchEvent(new CustomEvent('chiron-new-chat'))
  }, [openApp ])

  const openConversation = useCallback(async (s: SessionSummary) => {
    try {
      const full = await getSession(s.id)
      const messages = full.messages
        .filter((m) => m.role === 'user' || m.role === 'assistant')
        .map((m) => ({
          role: m.role as 'user' | 'assistant',
          text: typeof m.content === 'string' ? m.content : '',

          ...(typeof m.id === 'number' ? { serverId: m.id } : {}),
          ...(m.created_at != null && tsMs(m.created_at) > 0 ? { ts: tsMs(m.created_at) } : {}),

          ...((m.events ?? []).length ? { events: m.events } : {}),
          ...(m.trace ? { trace: m.trace } : {}),

          ...((m.attachments ?? []).length ? {
            attachments: (m.attachments ?? []).map((a) => ({
              filename: a.filename ?? 'image',
              type: a.type ?? 'file',
              ...(a.url ? { url: a.url } : {}),
              ...(a.mime_type ? { mime: a.mime_type } : {}),
            })),
          } : {}),
        }))
        .filter((m) => m.text.trim().length > 0 || (m.attachments?.length ?? 0) > 0)
      const detail = { sessionId: s.id, messages }
      openApp('chat')
      setActiveConv(s.id)
      setDrawerOpen(false)
      ;(window as unknown as { __chironPendingLoad?: unknown }).__chironPendingLoad = detail
      window.dispatchEvent(new CustomEvent('chiron-load-session', { detail }))
    } catch {  }
  }, [openApp])

  const togglePinConv = useCallback(async (s: SessionSummary) => {
    try {
      await patchSessionOrganization(s.id, { pinned: !sessionPinned(s) })
      await loadConvs()
    } catch {  }
  }, [loadConvs])

  const archiveConv = useCallback(async (s: SessionSummary) => {
    try {
      await patchSessionOrganization(s.id, { archived: true })
      if (activeConv === s.id) setActiveConv(null)
      await loadConvs()
    } catch {  }
  }, [loadConvs, activeConv])

  const unarchiveConv = useCallback(async (s: SessionSummary) => {
    try {
      await patchSessionOrganization(s.id, { archived: false })
      await loadConvs()
    } catch {  }
  }, [loadConvs])

  const doDeleteConv = useCallback(async () => {
    const s = confirmDelete
    if (!s || deleteBusy) return
    setDeleteBusy(true)
    try {
      await deleteSession(s.id)
      setConfirmDelete(null)

      window.dispatchEvent(new CustomEvent('chiron-sessions-refresh'))
      if (activeConv === s.id) {
        setActiveConv(null)
        window.dispatchEvent(new CustomEvent('chiron-new-chat'))
      }
      await loadConvs()
    } catch {  } finally {
      setDeleteBusy(false)
    }
  }, [confirmDelete, deleteBusy, activeConv, loadConvs])

  const exitSelectMode = useCallback(() => {
    setSelectMode(false)
    setSelectedConvs([])
  }, [])

  useEffect(() => {
    if (sidebarMode === 'rail' && selectMode) exitSelectMode()
  }, [sidebarMode, selectMode, exitSelectMode])

  const toggleConvSelection = useCallback((id: string) => {
    setSelectedConvs((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]))
  }, [])

  const doBulkDelete = useCallback(async () => {
    if (bulkBusy || selectedConvs.length === 0) return
    setBulkBusy(true)
    const ids = [...selectedConvs]
    let deleted = 0
    let activeWasDeleted = false
    for (const id of ids) {
      try {
        await deleteSession(id)
        deleted += 1
        if (id === activeConv) activeWasDeleted = true
      } catch {  }
    }
    setBulkBusy(false)
    setConfirmBulk(false)
    exitSelectMode()
    if (deleted > 0) {

      window.dispatchEvent(new CustomEvent('chiron-sessions-refresh'))
      if (activeWasDeleted) {
        setActiveConv(null)
        window.dispatchEvent(new CustomEvent('chiron-new-chat'))
      }
      toast({ kind: 'success', body: t('shell.bulkDeleted', { count: deleted }) })
    }
    await loadConvs()
  }, [bulkBusy, selectedConvs, activeConv, loadConvs, exitSelectMode, t])

  const minimize = useCallback((id: number) => setWins((ws) => ws.map((w) => (w.id === id ? { ...w, minimized: true } : w))), [])

  const [animating, setAnimating] = useState<number[]>([])
  const animTimers = useRef(new Map<number, ReturnType<typeof setTimeout>>())
  useEffect(() => () => { animTimers.current.forEach((t) => clearTimeout(t)) }, [])
  const animateWin = useCallback((id: number) => {
    setAnimating((a) => (a.includes(id) ? a : [...a, id]))
    const prev = animTimers.current.get(id)
    if (prev) clearTimeout(prev)
    animTimers.current.set(id, setTimeout(() => {
      animTimers.current.delete(id)
      setAnimating((a) => a.filter((x) => x !== id))
    }, 300))
  }, [])
  const toggleMax = useCallback((id: number) => {
    animateWin(id)
    setWins((ws) => ws.map((w) => {
      if (w.id !== id) return w
      if (w.maximized) {
        const p = w.prev ?? centeredGeom(760, 520, 0)
        return { ...w, maximized: false, ...p, prev: undefined }
      }
      return { ...w, maximized: true, prev: { x: w.x, y: w.y, w: w.w, h: w.h } }
    }))
  }, [wsGeom, animateWin])

  const snapTarget = useCallback((px: number, py: number): Geom | null => {
    const g = wsGeom
    const insideWs = px >= g.x && px <= g.x + g.w && py >= g.y && py <= g.y + g.h
    if (!insideWs) return null
    const half = Math.floor(g.w / 2)
    if (py - g.y <= 14) return { x: g.x, y: g.y, w: g.w, h: g.h }
    if (px - g.x <= 26) return { x: g.x, y: g.y, w: half, h: g.h }
    if (g.x + g.w - px <= 26) return { x: g.x + g.w - half, y: g.y, w: half, h: g.h }
    return null
  }, [wsGeom])

  const hideGhost = useCallback(() => {
    if (ghostRef.current) ghostRef.current.style.display = 'none'
  }, [])

  const onPointerDownTitle = (e: React.PointerEvent, w: WinState) => {
    if ((e.target as HTMLElement).closest('.win-btns')) return
    focus(w.id)
    if (w.maximized) return
    const layer = layerRef.current?.getBoundingClientRect()
    if (!layer) return
    hideGhost()

    let win = w
    if (w.prev) {
      const p = w.prev
      win = { ...w, ...p, prev: undefined, x: Math.max(0, e.clientX - layer.left - p.w / 2), y: Math.max(0, e.clientY - layer.top - 16) }
      setWins((ws) => ws.map((x) => (x.id === w.id ? win : x)))
    }
    dragRef.current = {
      id: w.id, mode: 'move',
      dx: e.clientX - layer.left - win.x, dy: e.clientY - layer.top - win.y,
      sw: win.w, sh: win.h, layer, moved: false, z: zTop.current,
    }
    ;(e.currentTarget as HTMLElement).setPointerCapture(e.pointerId)
  }

  const onPointerDownResize = (e: React.PointerEvent, w: WinState) => {
    if (w.maximized) return
    focus(w.id)
    const layer = layerRef.current?.getBoundingClientRect()
    if (!layer) return
    dragRef.current = { id: w.id, mode: 'resize', dx: e.clientX, dy: e.clientY, sw: w.w, sh: w.h, layer, moved: true, z: w.z }
    ;(e.currentTarget as HTMLElement).setPointerCapture(e.pointerId)
    e.stopPropagation()
  }

  const onPointerMove = (e: React.PointerEvent) => {
    const d = dragRef.current
    if (!d) return
    d.moved = true

    const ghost = ghostRef.current
    if (ghost) {
      const t = d.mode === 'move'
        ? snapTarget(e.clientX - d.layer.left, e.clientY - d.layer.top)
        : null
      if (t) {
        ghost.style.display = 'block'
        ghost.style.left = `${t.x}px`
        ghost.style.top = `${t.y}px`
        ghost.style.width = `${t.w}px`
        ghost.style.height = `${t.h}px`
        ghost.style.zIndex = String(d.z - 1)
      } else {
        ghost.style.display = 'none'
      }
    }
    setWins((ws) => ws.map((w) => {
      if (w.id !== d.id) return w
      if (d.mode === 'move') {
        return {
          ...w,
          x: Math.max(-w.w + 140, Math.min(e.clientX - d.layer.left - d.dx, d.layer.width - 90)),
          y: Math.max(0, Math.min(e.clientY - d.layer.top - d.dy, d.layer.height - 44)),
        }
      }
      return { ...w, w: Math.max(300, d.sw + (e.clientX - d.dx)), h: Math.max(200, d.sh + (e.clientY - d.dy)) }
    }))
  }

  const endDrag = (e: React.PointerEvent) => {
    const d = dragRef.current
    dragRef.current = null
    hideGhost()
    if (!d || d.mode !== 'move' || !d.moved) return

    const px = e.clientX - d.layer.left
    const py = e.clientY - d.layer.top
    const g = wsGeom
    const insideWs = px >= g.x && px <= g.x + g.w && py >= g.y && py <= g.y + g.h
    if (!insideWs) return
    const willDock = py - g.y <= 14 || px - g.x <= 26 || g.x + g.w - px <= 26
    if (willDock) animateWin(d.id)
    setWins((ws) => ws.map((w) => {
      if (w.id !== d.id || w.maximized) return w
      if (py - g.y <= 14) {
        return { ...w, maximized: true, prev: { x: w.x, y: w.y, w: w.w, h: w.h } }
      }
      if (px - g.x <= 26) {
        const half = Math.floor(g.w / 2)
        return { ...w, prev: w.prev ?? { x: w.x, y: w.y, w: w.w, h: w.h }, x: g.x, y: g.y, w: half, h: g.h }
      }
      if (g.x + g.w - px <= 26) {
        const half = Math.floor(g.w / 2)
        return { ...w, prev: w.prev ?? { x: w.x, y: w.y, w: w.w, h: w.h }, x: g.x + g.w - half, y: g.y, w: half, h: g.h }
      }
      return w
    }))
  }

  const topZ = wins.filter((w) => !w.minimized).reduce((m, w) => Math.max(m, w.z), 0)
  const focusedWin = wins.filter((w) => !w.minimized).sort((a, b) => b.z - a.z)[0]

  const allMinimized = wins.length > 0 && wins.every((w) => w.minimized)
  const isOpen = (appId: string) => wins.some((w) => w.appId === appId && !w.arg)

  const tsOf = (s: SessionSummary): number => tsMs(s.updated_at)
  const visibleConvs = convs
    .filter((s) => !sessionArchived(s))
    .sort((a, b) => Number(sessionPinned(b)) - Number(sessionPinned(a)) || tsOf(b) - tsOf(a))
  const archivedConvs = convs
    .filter((s) => sessionArchived(s))
    .sort((a, b) => tsOf(b) - tsOf(a))

  const allConvsChecked = visibleConvs.length > 0 && visibleConvs.every((s) => selectedConvs.includes(s.id))
  const someConvsChecked = !allConvsChecked && visibleConvs.some((s) => selectedConvs.includes(s.id))
  const toggleAllConvs = () => {
    if (allConvsChecked) {
      const ids = new Set(visibleConvs.map((s) => s.id))
      setSelectedConvs((prev) => prev.filter((id) => !ids.has(id)))
    } else {
      setSelectedConvs((prev) => [...new Set([...prev, ...visibleConvs.map((s) => s.id)])])
    }
  }

  return (
    <ShellCtx.Provider value={{ openApp }}>
      <AppGate />
      {

}
      <Tour username={username} isAdmin={isAdmin} onDrawer={setDrawerOpen} />
      <Toaster anchorRef={workspaceRef} />
      <ReminderEngine username={username} openApp={openApp} />
      {

}
      {!kbOpen && (
        <nav className="mnav" data-tour="mnav">
          <div className="mnav-bar">
            {MOBILE_NAV_APPS.map((id) => {
              const app = appById(id)
              const active = focusedWin?.appId === id
              return (
                <button key={id} type="button"
                  className={`mnav-item${active ? ' active' : ''}`}
                  aria-current={active ? 'page' : undefined}
                  onClick={() => openApp(id)}>
                  <Icon name={app.icon} size={20} />
                  <span>{appTitle(app, t)}</span>
                </button>
              )
            })}
          </div>
          <button type="button" className="mnav-new" onClick={newChat}
            aria-label={t('shell.newChat')} title={t('shell.newChat')}>
            <Icon name="square-pen" size={20} />
          </button>
        </nav>
      )}
      <div className="shell">
        <div className="shell-row">
          {drawerOpen && <div className="scrim" onClick={() => setDrawerOpen(false)} />}
          <aside ref={sidebarRef} className={`sidebar${drawerOpen ? ' open' : ''}${sidebarMode === 'rail' ? ' rail' : ''}`}>
            <div className="brand">
              <span className="brand-mark" style={{ background: 'transparent', overflow: 'hidden' }}>
                <img src={iconUrl} alt="Chiron" style={{ width: '100%', height: '100%', objectFit: 'cover', display: 'block' }} />
              </span>
              <span className="brand-text">
                <span className="brand-name">Chiron</span>
                <span className="brand-sub">{t('shell.brandSub')}</span>
              </span>
            </div>
            <div className="side-user" data-tour="user-menu">
              <Dropdown direction="down" stretch portal value="" minWidth={220}
                trigger={(
                  <span className="user-trigger">
                    <Icon name="user" size={16} />
                    <span className="user-name">{namaTampil({ username, display_name: myDisplayName })}</span>
                    <span className="user-chev"><Icon name="chevrons-up-down" size={15} /></span>
                  </span>
                )}
                options={[
                  { value: 'settings', label: t('app.settings'), icon: 'settings' },
                  { value: 'theme', label: theme === 'dark' ? t('shell.menu.themeLight') : t('shell.menu.themeDark'), icon: theme === 'dark' ? 'sun' : 'moon' },
                  { value: 'trash', label: t('shell.menu.trash'), icon: 'trash-2', dividerBefore: true },
                  { value: 'logout', label: t('shell.menu.logout'), icon: 'log-out' },
                ]}
                onChange={(v) => {
                  if (v === 'settings') openApp('settings')
                  else if (v === 'theme') setTheme(theme === 'dark' ? 'light' : 'dark')
                  else if (v === 'trash') openApp('trash', undefined, t('shell.trashTitle'))
                  else if (v === 'logout') { void (async () => { await logout(); onLogout() })() }
                }} />
            </div>
            <nav className="side-nav" data-tour="nav">
              {GROUPS.map((g) => {

                const apps = APPS.filter((a) => a.group === g && !a.hidden && a.id !== 'settings')
                if (apps.length === 0) return null
                return (
                  <div key={g} className="nav-group" data-tour={g === 'Ruang Kerja' ? 'workspace-group' : undefined}>
                    <p className="nav-group-title">{t(`shell.group.${g}`)}</p>
                    {apps.map((a) => a.id === 'chat' ? (
                      <ChatHistoryMenu key={a.id} variant="nav" label={appTitle(a, t)} icon={a.icon}
                        navActive={focusedWin?.appId === a.id && !focusedWin?.arg}
                        openDot={isOpen(a.id)}
                        convs={visibleConvs} archived={archivedConvs} activeConv={activeConv} lang={lang}
                        onOpenApp={() => openApp(a.id)}
                        onPick={(s) => void openConversation(s)}
                        onNew={newChat}
                        onPin={(s) => void togglePinConv(s)}
                        onArchive={(s) => void archiveConv(s)}
                        onUnarchive={(s) => void unarchiveConv(s)}
                        onDelete={(s) => setConfirmDelete(s)} />
                    ) : (
                      <button key={a.id} data-tour={`app-${a.id}`} className={`nav-item${focusedWin?.appId === a.id && !focusedWin?.arg ? ' active' : ''}`}
                        onClick={() => openApp(a.id)} title={appTitle(a, t)}>
                        <span className="nav-ico"><Icon name={a.icon} size={18} /></span>
                        <span className="nav-label">{appTitle(a, t)}</span>
                        {isOpen(a.id) && <span className="open-dot" />}
                      </button>
                    ))}
                  </div>
                )
              })}
              <WeeklyReminders lang={lang} clock={ui.clockFormat} onOpenDate={(key) => {
                (window as unknown as { __chironCalGoto?: string }).__chironCalGoto = key
                window.dispatchEvent(new CustomEvent('chiron-calendar-goto', { detail: key }))
                openApp('calendar')
              }} />
              {visibleConvs.length > 0 && (
                <div className="nav-group conv-group">
                  <div className="conv-clip">
                  <div className="conv-head">
                    <p className="nav-group-title">{t('shell.conversations')}</p>
                    {selectMode ? (
                      <span className="conv-select-all">
                        <button type="button" className={`conv-check head${allConvsChecked ? ' on' : ''}${someConvsChecked ? ' some' : ''}`}
                          role="checkbox" aria-checked={allConvsChecked ? true : someConvsChecked ? 'mixed' : false}
                          aria-label={allConvsChecked ? t('shell.deselectAll') : t('shell.selectAll')}
                          onClick={toggleAllConvs}>
                          {allConvsChecked && <Icon name="check" size={12} />}
                          {someConvsChecked && <Icon name="minus" size={12} />}
                        </button>
                        <button type="button" className="conv-head-btn" onClick={toggleAllConvs}>
                          {allConvsChecked ? t('shell.deselectAll') : t('shell.selectAll')}
                        </button>
                      </span>
                    ) : (
                      <button type="button" className="conv-head-btn" onClick={() => setSelectMode(true)}>
                        {t('shell.select')}
                      </button>
                    )}
                  </div>
                  <div className={`conv-items${ui.chatListLimit > 0 ? ' limited' : ''}`}
                    style={ui.chatListLimit > 0 ? ({ '--conv-limit': ui.chatListLimit } as React.CSSProperties) : undefined}>
                  {visibleConvs.map((s) => {
                    const pinned = sessionPinned(s)
                    const checked = selectMode && selectedConvs.includes(s.id)
                    return (
                      <div key={s.id} className={`conv-item${activeConv === s.id ? ' active' : ''}${checked ? ' checked' : ''}${selectMode ? ' selecting' : ''}`}
                        onClick={selectMode ? () => toggleConvSelection(s.id) : undefined}
                        role={selectMode ? 'checkbox' : undefined} aria-checked={selectMode ? checked : undefined}>
                        {selectMode && (
                          <span className={`conv-check${checked ? ' on' : ''}`} aria-hidden="true">
                            {checked && <Icon name="check" size={12} />}
                          </span>
                        )}
                        <button className="conv-main" tabIndex={selectMode ? -1 : undefined}
                          onClick={() => { if (!selectMode) void openConversation(s) }} title={s.title ?? t('shell.conversation')}>
                          {pinned && <Icon name="pin" size={12} style={{ color: 'var(--accent)' }} />}
                          <span className="conv-title">{s.title?.trim() || t('shell.conversation')}</span>
                          <span className="conv-time">{relTime(s.updated_at, lang)}</span>
                        </button>
                        {!selectMode && (
                        <span className="conv-actions">
                          <button type="button" className="conv-act" aria-label={pinned ? t('shell.unpin') : t('shell.pinChat')}
                            title={pinned ? t('shell.unpin') : t('shell.pin')}
                            onClick={(e) => { e.stopPropagation(); void togglePinConv(s) }}>
                            <Icon name={pinned ? 'pin-off' : 'pin'} size={13} />
                          </button>
                          <button type="button" className="conv-act" aria-label={t('shell.archiveChat')} title={t('shell.archive')}
                            onClick={(e) => { e.stopPropagation(); void archiveConv(s) }}>
                            <Icon name="archive" size={13} />
                          </button>
                          <button type="button" className="conv-act danger" aria-label={t('shell.deleteChat')} title={t('common.delete')}
                            onClick={(e) => { e.stopPropagation(); setConfirmDelete(s) }}>
                            <Icon name="trash-2" size={13} />
                          </button>
                        </span>
                        )}
                      </div>
                    )
                  })}
                  </div>
                  {selectMode && (
                    <div className="conv-bulkbar">
                      <span className="conv-bulk-count">{t('shell.selectedCount', { count: selectedConvs.length })}</span>
                      <span className="conv-bulk-actions">
                        <button type="button" className="conv-bulk-del" disabled={selectedConvs.length === 0 || bulkBusy}
                          onClick={() => setConfirmBulk(true)}>
                          <Icon name="trash-2" size={13} /> {t('shell.deleteSelected', { count: selectedConvs.length })}
                        </button>
                        <button type="button" className="conv-bulk-cancel" onClick={exitSelectMode}>
                          {t('common.cancel')}
                        </button>
                      </span>
                    </div>
                  )}
                  </div>
                </div>
              )}
            </nav>
            <div className="side-foot">
              <button className="new-chat-btn" onClick={newChat} title={t('shell.newChat')}>
                <Icon name="square-pen" size={16} />
                {t('shell.newChat')}
              </button>
            </div>
            <div className="side-resize" onPointerDown={onSidebarResizeDown} aria-hidden="true" />
          </aside>

          <div className="main-col">
            <header className="pagebar" data-tour="pagebar">
              <button className="logo-toggle" onClick={onLogoToggle}
                title={t('shell.toggleSidebar')} aria-label={t('shell.toggleSidebar')}>
                <Icon name={sidebarMode === 'open' ? 'panel-left-close' : 'panel-left-open'} size={19} />
                {
}
                <img className="logo-toggle-mark" src={iconUrl} alt="" aria-hidden="true" />
              </button>
              <div className="win-chips">
                {wins.map((w) => (
                  <span key={w.id} className={`chip${w.z === topZ && !w.minimized ? ' active' : ''}${w.minimized ? ' minimized' : ''}`}>
                    {

}
                    <button className="chip-main" onClick={() => (!w.minimized && w.z === topZ ? minimize(w.id) : focus(w.id))}>
                      {w.label ?? appTitle(appById(w.appId), t)}
                    </button>
                    <button className="chip-x" aria-label={t('shell.closeWin')} onClick={() => closeWin(w.id)}><Icon name="x" size={12} /></button>
                  </span>
                ))}
              </div>
              <PageBarCenter username={username} onOpenCalendar={(key) => {
                if (key) {

                  (window as unknown as { __chironCalGoto?: string }).__chironCalGoto = key
                  window.dispatchEvent(new CustomEvent('chiron-calendar-goto', { detail: key }))
                }
                openApp('calendar')
              }} />
              <PageTime username={username} />
            </header>

            <div className="canvas" ref={workspaceRef}>
              {wins.length === 0 && (
                <div className="canvas-empty">
                  <img className="canvas-empty-logo" src={iconUrl} alt={APP_NAME} />
                  <p className="canvas-empty-name">{APP_NAME}</p>
                  <p className="canvas-empty-title">{t('shell.emptyTitle')}</p>
                  <p>{t('shell.emptyBody')}</p>
                </div>
              )}
              {allMinimized && (
                <div className="canvas-min">
                  <p className="canvas-min-title">{t('shell.allMinTitle')}</p>
                  <div className="min-pills">
                    {wins.map((w) => {
                      const app = appById(w.appId)
                      return (
                        <button key={w.id} type="button" className="min-pill" onClick={() => focus(w.id)}>
                          <Icon name={app.icon} size={15} />
                          <span>{w.label ?? appTitle(app, t)}</span>
                        </button>
                      )
                    })}
                  </div>
                  <p className="canvas-min-hint">{t('shell.allMinHint')}</p>
                </div>
              )}
              {(wins.length === 0 || allMinimized) && (
                <div className="canvas-version">{APP_VERSION_LABEL}</div>
              )}
            </div>
          </div>

          <div className="win-layer" ref={layerRef} onPointerMove={onPointerMove} onPointerUp={endDrag}>
            {wins.filter((w) => !w.minimized).map((w) => {
              const app = appById(w.appId)
              const Body = app.component
              const style: React.CSSProperties = w.maximized
                ? { left: wsGeom.x, top: wsGeom.y, width: wsGeom.w, height: wsGeom.h, zIndex: w.z }
                : { left: w.x, top: w.y, width: w.w, height: w.h, zIndex: w.z }
              return (
                <section key={w.id} className={`win${w.maximized ? ' maximized' : ''}${w.z !== topZ ? ' unfocused' : ''}${closing.includes(w.id) ? ' closing' : ''}${animating.includes(w.id) ? ' animating' : ''}`} style={style}
                  onPointerDown={() => focus(w.id)}>
                  <header className="win-titlebar" onPointerDown={(e) => onPointerDownTitle(e, w)} onDoubleClick={() => toggleMax(w.id)}>
                    {w.appId === 'chat' && !w.label ? (
                      <ChatHistoryMenu variant="title" label={appTitle(app, t)}
                        convs={visibleConvs} archived={archivedConvs} activeConv={activeConv} lang={lang}
                        onPick={(s) => void openConversation(s)}
                        onNew={newChat}
                        onPin={(s) => void togglePinConv(s)}
                        onArchive={(s) => void archiveConv(s)}
                        onUnarchive={(s) => void unarchiveConv(s)}
                        onDelete={(s) => setConfirmDelete(s)} />
                    ) : (
                      <span className="win-title">{w.label ?? appTitle(app, t)}</span>
                    )}
                    <span className="win-btns">
                      {w.appId === 'chat' && (
                        <button className="win-btn" aria-label={w.maximized ? t('shell.unstickShort') : t('shell.stick')}
                          title={w.maximized ? t('shell.unstick') : t('shell.stick')}
                          onClick={() => toggleMax(w.id)}>
                          <Icon name={w.maximized ? 'pin-off' : 'pin'} size={15} />
                        </button>
                      )}
                      <button className="win-btn" aria-label="Minimize" onClick={() => minimize(w.id)}><Icon name="minus" size={15} /></button>
                      <button className="win-btn" aria-label="Maximize" onClick={() => toggleMax(w.id)}>
                        <Icon name={w.maximized ? 'minimize-2' : 'square'} size={14} />
                      </button>
                      <button className="win-btn close" aria-label="Close" onClick={() => closeWin(w.id)}><Icon name="x" size={15} /></button>
                    </span>
                  </header>
                  <div className="win-body">
                    <AppErrorBoundary key={w.id}>
                      <Suspense fallback={<div className="win-loading"><div className="shimmer-bar" /><div className="shimmer-bar short" /></div>}>
                        <Body arg={w.arg} />
                      </Suspense>
                    </AppErrorBoundary>
                  </div>
                  {!w.maximized && <div className="win-resize" onPointerDown={(e) => onPointerDownResize(e, w)} />}
                </section>
              )
            })}
            <div ref={ghostRef} className="snap-ghost" aria-hidden="true" />
          </div>
        </div>
        {confirmDelete && (
          <Dialog title={t('shell.deleteTitle')} danger busy={deleteBusy}
            confirmLabel={t('common.delete')} cancelLabel={t('common.cancel')}
            onConfirm={() => void doDeleteConv()}
            onCancel={() => setConfirmDelete(null)}>
            {t('shell.deleteBodyA')}<b>{confirmDelete.title?.trim() || t('shell.conversation')}</b>{t('shell.deleteBodyB')}
          </Dialog>
        )}
        {confirmBulk && (
          <Dialog title={t('shell.bulkDeleteTitle')} danger busy={bulkBusy}
            confirmLabel={t('common.delete')} cancelLabel={t('common.cancel')}
            onConfirm={() => void doBulkDelete()}
            onCancel={() => setConfirmBulk(false)}>
            {t('shell.bulkDeleteBody', { count: selectedConvs.length })}
          </Dialog>
        )}
      </div>
    </ShellCtx.Provider>
  )
}
