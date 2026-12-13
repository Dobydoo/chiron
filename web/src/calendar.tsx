import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  createCalendar, createEvent, deleteEvent, listCalendars, listOccurrences, patchEvent, undoCalendar, updateCalendar,
  type CalCalendar, type CalEventInput, type CalOccurrence,
} from './api'
import { Dialog, Dropdown } from './ui'
import { Icon } from './icons'
import { toast } from './notify'
import { useT, type Lang, type TFunc } from './i18n'
import { getEmailAccounts, ProviderLogo, syncEmailAccountNow, type EmailAccount } from './emailAccount'
import { relTime } from './wm'

const TZ = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
// Weekday header names (Monday first) in the active UI language.
const dayNames = (locale: string): string[] =>
  Array.from({ length: 7 }, (_, i) => new Date(2024, 0, 1 + i).toLocaleDateString(locale, { weekday: 'short' }))

const REMINDER_VALUES = ['', '0', '10', '30', '60', '1440', '10080']
const reminderOptions = (t: TFunc): Array<[string, string]> => [
  ['', t('cal.reminder.none')],
  ['0', t('cal.reminder.atTime')],
  ['10', t('cal.reminder.m10')],
  ['30', t('cal.reminder.m30')],
  ['60', t('cal.reminder.h1')],
  ['1440', t('cal.reminder.d1')],
  ['10080', t('cal.reminder.w1')],
]
const RRULE_VALUES = ['', 'FREQ=DAILY', 'FREQ=WEEKLY', 'FREQ=MONTHLY', 'FREQ=YEARLY']
const rruleOptions = (t: TFunc): Array<[string, string]> => [
  ['', t('cal.rrule.none')],
  ['FREQ=DAILY', t('cal.rrule.daily')],
  ['FREQ=WEEKLY', t('cal.rrule.weekly')],
  ['FREQ=MONTHLY', t('cal.rrule.monthly')],
  ['FREQ=YEARLY', t('cal.rrule.yearly')],
]

const pad = (n: number) => String(n).padStart(2, '0')
const keyOf = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
const parseKey = (k: string) => { const [y, m, d] = k.split('-').map(Number); return new Date(y, m - 1, d) }
const addDaysKey = (k: string, n: number) => { const d = parseKey(k); d.setDate(d.getDate() + n); return keyOf(d) }
const dayStartISO = (k: string) => new Date(`${k}T00:00:00`).toISOString()
const HOUR_H = 48 // px per hour in the week/day time grid

function occDayKeys(o: CalOccurrence): string[] {
  if (o.all_day) {
    const keys: string[] = []
    for (let k = o.start; k < o.end && keys.length < 62; k = addDaysKey(k, 1)) keys.push(k)
    return keys.length ? keys : [o.start]
  }
  return [keyOf(new Date(o.start))]
}

const localeOf = (lang: Lang) => (lang === 'en' ? 'en-US' : 'id-ID')
const fmtTime = (iso: string, lang: Lang) => new Date(iso).toLocaleTimeString(localeOf(lang), { hour: '2-digit', minute: '2-digit' })
const fmtDayLabel = (k: string, lang: Lang) => parseKey(k).toLocaleDateString(localeOf(lang), { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })
const fmtWhen = (iso: string, lang: Lang) => new Date(iso).toLocaleString(localeOf(lang), { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })

function timeRangeLabel(o: CalOccurrence, t: TFunc, lang: Lang): string {
  if (o.all_day) return t('cal.allDay')
  return `${fmtTime(o.start, lang)} - ${fmtTime(o.end, lang)}`
}

type CalView = 'month' | 'week' | 'day'

interface FormState {
  eventId: string | null // null = acara baru
  title: string
  calendarId: string
  allDay: boolean
  startLocal: string // datetime-local (timed) atau date (all-day, hari pertama)
  endLocal: string // datetime-local (timed) atau date (all-day, hari terakhir inklusif)
  location: string
  notes: string
  rrule: string // '' | FREQ=... | '__custom'
  rruleCustom: string | null
  reminder: string // '' | minutes | '__custom'
  remindersCustom: number[] | null
}

const emptyForm = (dayKey: string, calendarId: string): FormState => ({
  eventId: null, title: '', calendarId, allDay: false,
  startLocal: `${dayKey}T09:00`, endLocal: `${dayKey}T10:00`,
  location: '', notes: '', rrule: '', rruleCustom: null, reminder: '30', remindersCustom: null,
})

function formFromOcc(o: CalOccurrence): FormState {
  const toLocal = (iso: string) => { const d = new Date(iso); return `${keyOf(d)}T${pad(d.getHours())}:${pad(d.getMinutes())}` }
  const rruleKnown = RRULE_VALUES.includes(o.rrule ?? '')
  const firstReminder = o.reminders.length ? String(o.reminders[0]) : ''
  const reminderKnown = REMINDER_VALUES.includes(firstReminder)
  return {
    eventId: o.event_id,
    title: o.title, calendarId: o.calendar_id, allDay: o.all_day,
    startLocal: o.all_day ? o.start : toLocal(o.start),
    endLocal: o.all_day ? addDaysKey(o.end, -1) : toLocal(o.end),
    location: o.location, notes: o.notes,
    rrule: o.rrule ? (rruleKnown ? o.rrule : '__custom') : '',
    rruleCustom: o.rrule && !rruleKnown ? o.rrule : null,
    reminder: o.reminders.length ? (reminderKnown ? firstReminder : '__custom') : '',
    remindersCustom: o.reminders.length && !reminderKnown ? o.reminders : null,
  }
}

// Side-by-side layout for overlapping timed events in one day column.
interface Placed { o: CalOccurrence; start: number; end: number; col: number; ncols: number }
function layoutDay(events: CalOccurrence[]): Placed[] {
  const items = events.map((o) => {
    const s = new Date(o.start); const e = new Date(o.end)
    const start = s.getHours() * 60 + s.getMinutes()
    let end = e.getHours() * 60 + e.getMinutes()
    if (e.getDate() !== s.getDate() || end <= start) end = Math.max(end, start + 30)
    if (end - start < 30) end = start + 30
    return { o, start, end, col: 0, ncols: 1 }
  }).sort((a, b) => a.start - b.start || b.end - a.end)
  let cluster: typeof items = []
  let colEnds: number[] = []
  let clusterEnd = -1
  const flush = () => {
    const n = Math.max(1, colEnds.length)
    for (const it of cluster) it.ncols = n
    cluster = []; colEnds = []; clusterEnd = -1
  }
  for (const it of items) {
    if (cluster.length && it.start >= clusterEnd) flush()
    let c = colEnds.findIndex((end) => end <= it.start)
    if (c === -1) { colEnds.push(it.end); c = colEnds.length - 1 } else colEnds[c] = it.end
    it.col = c
    cluster.push(it)
    clusterEnd = Math.max(clusterEnd, it.end)
  }
  flush()
  return items
}

export function CalendarApp({ arg }: { arg?: string }) {
  const { t, lang, locale } = useT()
  const [calendars, setCalendars] = useState<CalCalendar[]>([])
  const [occs, setOccs] = useState<CalOccurrence[]>([])
  const [loading, setLoading] = useState(true)
  const [err, setErr] = useState('')
  const todayKey = keyOf(new Date())
  const [view, setView] = useState<CalView>('month')
  const [cursor, setCursor] = useState(() => { const d = new Date(); return { y: d.getFullYear(), m: d.getMonth() } })
  const [focus, setFocus] = useState<string>(() => keyOf(new Date()))
  const [form, setForm] = useState<FormState | null>(null)
  const [formOcc, setFormOcc] = useState<CalOccurrence | null>(null)
  const [googleAcct, setGoogleAcct] = useState<EmailAccount | null>(null)
  const [syncBusy, setSyncBusy] = useState(false)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [saving, setSaving] = useState(false)
  const [sideOpen, setSideOpen] = useState(false)
  const [nowTick, setNowTick] = useState(() => new Date())
  const timeScrollRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const id = window.setInterval(() => setNowTick(new Date()), 60000)
    return () => window.clearInterval(id)
  }, [])

  const pickDay = useCallback((key: string) => {
    const d = parseKey(key)
    setFocus(key)
    setCursor({ y: d.getFullYear(), m: d.getMonth() })
  }, [])

  // Jump-to-date: the Notification Center and the sidebar's weekly
  // reminder group open Calendar on a chosen day. wm passes it via the
  // window arg (fresh window), a pending window global (window not
  // mounted yet), or a live CustomEvent (window already open).
  useEffect(() => {
    const go = (key: unknown) => {
      if (typeof key !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(key)) return
      pickDay(key)
    }
    if (arg) go(arg)
    const w = window as unknown as { __chironCalGoto?: string }
    if (w.__chironCalGoto) { go(w.__chironCalGoto); w.__chironCalGoto = undefined }
    const h = (e: Event) => go((e as CustomEvent<string>).detail)
    window.addEventListener('chiron-calendar-goto', h)
    return () => window.removeEventListener('chiron-calendar-goto', h)
  }, [arg, pickDay])

  const gridKeys = useMemo(() => {
    const first = new Date(cursor.y, cursor.m, 1)
    const start = addDaysKey(keyOf(first), -((first.getDay() + 6) % 7))
    return Array.from({ length: 42 }, (_, i) => addDaysKey(start, i))
  }, [cursor])

  const weekKeys = useMemo(() => {
    const monday = addDaysKey(focus, -((parseKey(focus).getDay() + 6) % 7))
    return Array.from({ length: 7 }, (_, i) => addDaysKey(monday, i))
  }, [focus])

  const range = useMemo(() => {
    let startK: string; let endK: string
    if (view === 'month') { startK = gridKeys[0]; endK = addDaysKey(gridKeys[41], 1) }
    else if (view === 'week') { startK = weekKeys[0]; endK = addDaysKey(weekKeys[6], 1) }
    else { startK = focus; endK = addDaysKey(focus, 1) }
    const lo = [startK, addDaysKey(todayKey, -1)].sort()[0]
    const hi = [endK, addDaysKey(todayKey, 10)].sort()[1]
    return { startK: lo, endK: hi }
  }, [view, gridKeys, weekKeys, focus, todayKey])

  const refresh = useCallback(async () => {
    try {
      let cals = await listCalendars()
      if (cals.length === 0) {
        const created = await createCalendar(t('cal.defaultName'), '#b0501e')
        cals = [created]
      }
      setCalendars(cals)
      setOccs(await listOccurrences(dayStartISO(range.startK), dayStartISO(range.endK), TZ))
      setErr('')
      // The Google sync indicator is optional chrome: when a Google
      // account is connected it shows the last-sync time up top.
      try {
        const r = await getEmailAccounts()
        setGoogleAcct(r.accounts.find((a) => a.auth_type === 'oauth' && a.oauth_provider === 'google') ?? null)
      } catch { /* email scope may be PIN-locked; the indicator just hides */ }
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : t('cal.loadFail'))
    } finally { setLoading(false) }
  }, [range, t])

  const syncGoogleNow = async () => {
    if (!googleAcct?.id) return
    setSyncBusy(true)
    try {
      await syncEmailAccountNow(googleAcct.id)
    } catch { /* the indicator re-reads the outcome below either way */ }
    setSyncBusy(false)
    await refresh()
  }

  // Synced rows are owned by Google: view-only in this app.
  const isGoogleOcc = useCallback((o: CalOccurrence) => (
    o.external_id != null || o.source === 'import'
    || (!!googleAcct?.google_calendar_id && o.calendar_id === googleAcct.google_calendar_id)
  ), [googleAcct])

  useEffect(() => { void refresh() }, [refresh])

  const calById = useCallback((id: string) => calendars.find((c) => c.id === id), [calendars])
  const calName = (c?: CalCalendar) => (c ? (c.name.trim() || t('cal.defaultName')) : t('cal.defaultName'))
  const occColor = (o: CalOccurrence) => o.color || calById(o.calendar_id)?.color || '#b0501e'

  // Colour picker on each calendar row: paint the dot optimistically,
  // then save through the calendar update endpoint (debounced, since
  // a colour input fires change events while the user is picking).
  const colorSaveTimer = useRef<number | undefined>(undefined)
  const pickCalendarColor = (c: CalCalendar, color: string) => {
    setCalendars((prev) => prev.map((x) => (x.id === c.id ? { ...x, color } : x)))
    window.clearTimeout(colorSaveTimer.current)
    colorSaveTimer.current = window.setTimeout(() => {
      updateCalendar(c.id, { color })
        .then(() => { void refresh() })
        .catch(() => { toast({ kind: 'error', body: t('cal.colorFail') }); void refresh() })
    }, 350)
  }

  const byDay = useMemo(() => {
    const map = new Map<string, CalOccurrence[]>()
    for (const o of occs) for (const k of occDayKeys(o)) {
      const arr = map.get(k) ?? []; arr.push(o); map.set(k, arr)
    }
    for (const arr of map.values()) arr.sort((a, b) => Number(b.all_day) - Number(a.all_day) || a.start.localeCompare(b.start))
    return map
  }, [occs])

  const remindersSoon = useMemo(() => {
    const now = Date.now()
    const horizon = now + 24 * 3600 * 1000
    const items: Array<{ at: string; occ: CalOccurrence }> = []
    for (const o of occs) for (const rt of o.reminder_times) {
      const t = new Date(rt).getTime()
      if (t >= now && t <= horizon) items.push({ at: rt, occ: o })
    }
    return items.sort((a, b) => a.at.localeCompare(b.at))
  }, [occs])

  const upcoming = useMemo(() => {
    const items: Array<{ day: string; occ: CalOccurrence }> = []
    for (let i = 0; i < 7; i++) {
      const day = addDaysKey(todayKey, i)
      for (const o of byDay.get(day) ?? []) {
        if (!o.all_day && i === 0 && new Date(o.end).getTime() < Date.now()) continue
        items.push({ day, occ: o })
      }
    }
    return items.slice(0, 8)
  }, [byDay, todayKey])

  const moveCursorMonth = (delta: number) => setCursor((c) => {
    const d = new Date(c.y, c.m + delta, 1)
    return { y: d.getFullYear(), m: d.getMonth() }
  })

  const step = (delta: number) => {
    if (view === 'month') moveCursorMonth(delta)
    else pickDay(addDaysKey(focus, delta * (view === 'week' ? 7 : 1)))
  }

  const goToday = () => pickDay(todayKey)

  // Scroll the time grid so the morning is in view on view/week change.
  const scrollKey = view === 'month' ? '' : view === 'week' ? weekKeys[0] : focus
  useEffect(() => {
    const el = timeScrollRef.current
    if (!el || !scrollKey) return
    const days = view === 'week' ? weekKeys : [focus]
    const now = new Date()
    // The sticky day-head sits in flow at the top of the scroller,
    // so its height rides along in the scroll offset.
    const headH = (el.firstElementChild as HTMLElement | null)?.offsetHeight ?? 0
    el.scrollTop = headH + (days.includes(todayKey)
      ? Math.max(0, (now.getHours() - 1) * HOUR_H)
      : 7 * HOUR_H)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scrollKey])

  const saveForm = async () => {
    if (!form) return
    setSaving(true); setErr('')
    try {
      const reminders = form.reminder === '__custom' ? (form.remindersCustom ?? [])
        : form.reminder === '' ? [] : [parseInt(form.reminder, 10)]
      const rrule = form.rrule === '__custom' ? form.rruleCustom : (form.rrule || null)
      let input: CalEventInput
      if (form.allDay) {
        if (form.endLocal < form.startLocal) throw new Error(t('cal.endBeforeStartDay'))
        input = { calendar_id: form.calendarId || null, title: form.title.trim(), notes: form.notes, location: form.location.trim(),
          all_day: true, start: form.startLocal, end: addDaysKey(form.endLocal, 1), tzid: TZ, rrule, reminders }
      } else {
        const start = new Date(form.startLocal); const end = new Date(form.endLocal)
        if (!(end > start)) throw new Error(t('cal.endBeforeStartTime'))
        input = { calendar_id: form.calendarId || null, title: form.title.trim(), notes: form.notes, location: form.location.trim(),
          all_day: false, start: start.toISOString(), end: end.toISOString(), tzid: TZ, rrule, reminders }
      }
      if (form.eventId) await patchEvent(form.eventId, input)
      else await createEvent(input)
      window.dispatchEvent(new CustomEvent('chiron-calendar-changed'))
      setForm(null)
      await refresh()
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : t('cal.saveFail'))
    } finally { setSaving(false) }
  }

  const deleteFromForm = () => {
    if (!form?.eventId) return
    setConfirmDelete(true)
  }

  const doDelete = async () => {
    if (!form?.eventId) return
    setSaving(true)
    try {
      const token = await deleteEvent(form.eventId)
      window.dispatchEvent(new CustomEvent('chiron-calendar-changed'))
      setConfirmDelete(false)
      setForm(null)
      await refresh()
      toast({
        kind: 'success',
        body: t('cal.deletedToast'),
        duration: 12000,
        action: token ? {
          label: t('cal.undo'),
          onClick: async () => {
            try { await undoCalendar(token); await refresh() }
            catch { toast({ kind: 'error', body: t('cal.undoFail') }) }
          },
        } : undefined,
      })
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : t('cal.deleteFail'))
      setConfirmDelete(false)
    } finally { setSaving(false) }
  }

  const openNew = (dayKey: string, startMin?: number) => {
    setFormOcc(null)
    const f = emptyForm(dayKey, calendars[0]?.id ?? '')
    if (startMin !== undefined) {
      const endMin = Math.min(startMin + 60, 23 * 60 + 59)
      f.startLocal = `${dayKey}T${pad(Math.floor(startMin / 60))}:${pad(startMin % 60)}`
      f.endLocal = `${dayKey}T${pad(Math.floor(endMin / 60))}:${pad(endMin % 60)}`
    }
    setForm(f)
  }

  const formReadOnly = !!formOcc && isGoogleOcc(formOcc)
  const labelStyle: React.CSSProperties = { display: 'block', fontSize: 12, fontWeight: 600, color: 'var(--muted)', margin: '12px 0 5px' }
  const monthTitle = new Date(cursor.y, cursor.m, 1).toLocaleDateString(locale, { month: 'long', year: 'numeric' })
  const timeDays = view === 'week' ? weekKeys : [focus]
  const nowMin = nowTick.getHours() * 60 + nowTick.getMinutes()

  return (
    <div className="cal-root">
      <div className="cal-topbar">
        <div className="cal-top-left">
          <button className="btn-ghost small cal-icon-btn" aria-label={t('cal.prev')} title={t('cal.prev')} onClick={() => step(-1)}>
            <Icon name="chevron-left" size={16} />
          </button>
          <button className="btn-ghost small" onClick={goToday}>{t('cal.today')}</button>
          <button className="btn-ghost small cal-icon-btn" aria-label={t('cal.next')} title={t('cal.next')} onClick={() => step(1)}>
            <Icon name="chevron-right" size={16} />
          </button>
        </div>
        <div className="seg-control" role="tablist" aria-label={t('cal.viewLabel')}>
          {([['month', 'cal.view.month'], ['week', 'cal.view.week'], ['day', 'cal.view.day']] as Array<[CalView, 'cal.view.month' | 'cal.view.week' | 'cal.view.day']>).map(([v, k]) => (
            <button key={v} role="tab" aria-selected={view === v}
              className={`seg-btn${view === v ? ' active' : ''}`} onClick={() => setView(v)}>
              {t(k)}
            </button>
          ))}
        </div>
        <div className="cal-top-right">
          {googleAcct && (
            <span className="cal-google-sync">
              <ProviderLogo provider="google" size={13} />
              <span className="cal-google-sync-text">
                {googleAcct.last_calendar_sync
                  ? t('cal.googleSynced', { when: relTime(googleAcct.last_calendar_sync, lang) })
                  : t('cal.googleNever')}
              </span>
              <button type="button" className="btn-ghost small" disabled={syncBusy}
                onClick={() => void syncGoogleNow()}>
                {syncBusy ? t('cal.syncing') : t('cal.syncNow')}
              </button>
            </span>
          )}
          <button className="btn-ghost small cal-icon-btn cal-side-toggle" aria-label={t('cal.panel')} title={t('cal.panel')}
            onClick={() => setSideOpen((o) => !o)}>
            <Icon name="panel-left" size={16} />
          </button>
        </div>
      </div>

      {err && <p className="err" style={{ padding: '8px 14px 0' }}>{err}</p>}

      <div className="cal-body">
        {sideOpen && <div className="cal-side-scrim" onClick={() => setSideOpen(false)} />}
        <aside className={`cal-side${sideOpen ? ' open' : ''}`}>
          <div className="cal-side-scroll">
            <div className="cal-side-month-head">
              <span className="cal-side-month">{monthTitle}</span>
              <span className="cal-side-month-nav">
                <button type="button" className="cal-mini-nav" aria-label={t('cal.prevMonth')} onClick={() => moveCursorMonth(-1)}>
                  <Icon name="chevron-left" size={16} />
                </button>
                <button type="button" className="cal-mini-nav" aria-label={t('cal.nextMonth')} onClick={() => moveCursorMonth(1)}>
                  <Icon name="chevron-right" size={16} />
                </button>
              </span>
            </div>
            <div className="cal-mini-week">
              {dayNames(locale).map((d, i) => <span key={i}>{d}</span>)}
            </div>
            <div className="cal-mini-grid">
              {gridKeys.map((k) => {
                const d = parseKey(k)
                const cls = ['cal-mini-day',
                  d.getMonth() !== cursor.m ? 'outside' : '',
                  k === todayKey ? 'today' : '',
                  k === focus ? 'selected' : ''].filter(Boolean).join(' ')
                return (
                  <button key={k} type="button" className={cls}
                    onClick={() => { pickDay(k); setSideOpen(false) }}
                    aria-label={fmtDayLabel(k, lang)} aria-pressed={k === focus}>
                    {d.getDate()}
                  </button>
                )
              })}
            </div>

            <h3 className="cal-side-h">{t('cal.calendars')}</h3>
            <div>
              {calendars.map((c) => (
                <div key={c.id} className="cal-list-row">
                  <label className="cal-color-pick" title={t('cal.colorPick')}>
                    <span className="cal-dot" style={{ background: c.color || '#b0501e' }} />
                    <input
                      type="color"
                      value={/^#[0-9a-fA-F]{6}$/.test(c.color) ? c.color : '#b0501e'}
                      aria-label={t('cal.colorPick')}
                      onChange={(e) => pickCalendarColor(c, e.target.value)}
                    />
                  </label>
                  <span className="cal-list-title">{calName(c)}</span>
                </div>
              ))}
            </div>

            <h3 className="cal-side-h">{t('cal.reminders')}</h3>
            {remindersSoon.length === 0
              ? <p className="cal-side-empty">{t('cal.noReminders')}</p>
              : remindersSoon.map(({ at, occ }) => (
                <div key={`${occ.id}-${at}`} className="cal-side-reminder">
                  <div className="cal-list-title" style={{ fontWeight: 600 }}>{occ.title || t('cal.untitled')}</div>
                  <div className="cal-side-sub">{t('cal.remindedAt', { when: fmtWhen(at, lang), start: occ.all_day ? fmtDayLabel(occ.start, lang) : fmtWhen(occ.start, lang) })}</div>
                </div>
              ))}

            <h3 className="cal-side-h">{t('cal.upcoming')}</h3>
            {upcoming.length === 0
              ? <p className="cal-side-empty">{t('cal.noUpcoming')}</p>
              : upcoming.map(({ day, occ }) => (
                <button key={occ.id} className="cal-up-row" onClick={() => { setFormOcc(occ); setForm(formFromOcc(occ)) }}>
                  <span className="cal-dot" style={{ background: occColor(occ) }} />
                  <span className="cal-up-text">
                    <span className="cal-list-title">{occ.title || t('cal.untitled')}</span>
                    <span className="cal-side-sub">{fmtDayLabel(day, lang)} · {timeRangeLabel(occ, t, lang)}{isGoogleOcc(occ) ? ` · ${t('cal.googleChip')}` : ''}</span>
                  </span>
                </button>
              ))}
          </div>
          <div className="cal-side-foot">
            <button className="btn-primary" onClick={() => openNew(focus)}>
              <Icon name="plus" size={16} />
              {t('cal.newEvent')}
            </button>
          </div>
        </aside>

        <main className="cal-main">
          {loading ? <p style={{ color: 'var(--muted)', fontSize: 13.5, padding: 14 }}>{t('cal.loading')}</p>
            : view === 'month' ? (
              <div className="cal-view-wrap" key="month">
                <div className="cal-month-week">
                  {dayNames(locale).map((d) => <div key={d}>{d}</div>)}
                </div>
                <div className="cal-month-grid">
                  {gridKeys.map((k) => {
                    const dayEvents = byDay.get(k) ?? []
                    const inMonth = parseKey(k).getMonth() === cursor.m
                    const isToday = k === todayKey
                    const isFocus = k === focus
                    return (
                      <button key={k} className={`cal-month-cell${isFocus ? ' focus' : ''}`}
                        onClick={() => pickDay(k)}
                        onDoubleClick={() => openNew(k)}>
                        <span className={`cal-month-num${isToday ? ' today' : ''}${inMonth ? '' : ' outside'}`}>
                          {parseKey(k).getDate()}
                        </span>
                        {dayEvents.slice(0, 2).map((o) => (
                          <span key={o.id} className="cal-month-ev"
                            onClick={(e) => { e.stopPropagation(); setFormOcc(o); setForm(formFromOcc(o)) }}>
                            <span className="cal-dot small" style={{ background: occColor(o) }} />
                            <span className="cal-month-ev-title">{o.title || t('cal.untitled')}</span>
                          </span>
                        ))}
                        {dayEvents.length > 2 && <span className="cal-month-more">{t('cal.moreCount', { count: dayEvents.length - 2 })}</span>}
                      </button>
                    )
                  })}
                </div>
              </div>
            ) : (
              <div className="cal-view-wrap cal-time-wrap" key={view}>
                {/* Head + all-day row live INSIDE the scroll container,
                    sticky at its top: they then share the exact content
                    width of the time body below (which the vertical
                    scrollbar narrows), so day columns, grid lines and
                    event blocks stay on one axis. When the head sat
                    outside the scroller it was a scrollbar-width wider
                    and every column drifted further right than the
                    grid under it. */}
                <div className="cal-time-scroll" ref={timeScrollRef}>
                <div className="cal-time-sticky">
                <div className="cal-time-head" style={{ gridTemplateColumns: `52px repeat(${timeDays.length}, 1fr)` }}>
                  <div />
                  {timeDays.map((k) => {
                    const d = parseKey(k)
                    return (
                      <button key={k} className={`cal-time-dayhead${k === focus ? ' focus' : ''}`} onClick={() => pickDay(k)}>
                        <span className="cal-time-dow">{d.toLocaleDateString(locale, { weekday: 'short' })}</span>
                        <span className={`cal-time-dnum${k === todayKey ? ' today' : ''}`}>{d.getDate()}</span>
                      </button>
                    )
                  })}
                </div>
                <div className="cal-allday-row" style={{ gridTemplateColumns: `52px repeat(${timeDays.length}, 1fr)` }}>
                  <div className="cal-allday-label">{t('cal.allDay')}</div>
                  {timeDays.map((k) => (
                    <div key={k} className={`cal-allday-cell${k === focus ? ' focus' : ''}`}>
                      {(byDay.get(k) ?? []).filter((o) => o.all_day).slice(0, 3).map((o) => (
                        <button key={o.id} className="cal-allday-ev" style={{ borderColor: occColor(o), color: occColor(o) }}
                          onClick={() => { setFormOcc(o); setForm(formFromOcc(o)) }}>
                          {o.title || t('cal.untitled')}
                        </button>
                      ))}
                    </div>
                  ))}
                </div>
                </div>
                <div className="cal-time-body">
                    {Array.from({ length: 24 }, (_, h) => (
                      <div key={h} className="cal-hour-row" style={{ top: h * HOUR_H }}>
                        <span className="cal-hour-label">{h === 0 ? '' : `${pad(h)}:00`}</span>
                      </div>
                    ))}
                    {timeDays.map((k, i) => {
                      const timed = (byDay.get(k) ?? []).filter((o) => !o.all_day)
                      const placed = layoutDay(timed)
                      return (
                        <div key={k}
                          className={`cal-day-col${k === focus ? ' focus' : ''}`}
                          style={{ left: `calc(52px + (100% - 52px) * ${i} / ${timeDays.length})`, width: `calc((100% - 52px) / ${timeDays.length})` }}
                          onClick={(e) => {
                            const rect = (e.currentTarget as HTMLDivElement).getBoundingClientRect()
                            const mins = Math.max(0, Math.min(23 * 60 + 30, Math.floor(((e.clientY - rect.top) / HOUR_H) * 60 / 30) * 30))
                            openNew(k, mins)
                          }}>
                          {placed.map(({ o, start, end, col, ncols }) => (
                            <button key={o.id} className="cal-ev"
                              style={{
                                top: (start / 60) * HOUR_H + 1,
                                height: Math.max(20, ((end - start) / 60) * HOUR_H - 2),
                                left: `calc(${(col / ncols) * 100}% + 2px)`,
                                width: `calc(${100 / ncols}% - 4px)`,
                                borderColor: occColor(o),
                                color: occColor(o),
                              }}
                              onClick={(e) => { e.stopPropagation(); setFormOcc(o); setForm(formFromOcc(o)) }}>
                              <span className="cal-ev-title">{o.title || t('cal.untitled')}</span>
                              <span className="cal-ev-time">{fmtTime(o.start, lang)} - {fmtTime(o.end, lang)}</span>
                            </button>
                          ))}
                          {k === todayKey && (
                            <div className="cal-now-line" style={{ top: (nowMin / 60) * HOUR_H }}>
                              <span className="cal-now-dot" />
                            </div>
                          )}
                        </div>
                      )
                    })}
                  </div>
                </div>
              </div>
            )}
        </main>
      </div>

      {form && (
        <Dialog title={form.eventId ? t('cal.form.editTitle') : t('cal.newEvent')} busy={saving}
          confirmLabel={formReadOnly ? t('common.close') : (saving ? t('cal.form.saving') : t('common.save'))}
          cancelLabel={t('common.cancel')}
          onConfirm={formReadOnly ? () => setForm(null) : saveForm} onCancel={() => setForm(null)}>
          {form.eventId && form.rrule !== '' && <p style={{ fontSize: 12, color: 'var(--muted)', margin: 0 }}>{t('cal.form.recurringNote')}</p>}
          {formReadOnly && (
            <div style={{ marginBottom: 4 }}>
              <span className="email-chip"><ProviderLogo provider="google" size={11} /> {t('cal.googleChip')}</span>
              <p style={{ fontSize: 12.5, color: 'var(--muted)', margin: '8px 0 0' }}>{t('cal.googleEventNote')}</p>
            </div>
          )}

          <label style={labelStyle}>{t('cal.form.title')}</label>
          <input className="inp" style={{ width: '100%' }} value={form.title} disabled={formReadOnly} onChange={(e) => setForm({ ...form, title: e.target.value })} placeholder={t('cal.form.titlePlaceholder')} />

          <label style={labelStyle}>{t('cal.form.calendar')}</label>
          <Dropdown className="dd-full" value={form.calendarId} disabled={formReadOnly}
            options={calendars.map((c) => ({ value: c.id, label: calName(c) }))}
            onChange={(v) => setForm({ ...form, calendarId: v })} />

          <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13.5, marginTop: 14, cursor: 'pointer' }}>
            <input type="checkbox" checked={form.allDay} disabled={formReadOnly} onChange={(e) => {
              const allDay = e.target.checked
              const day = (form.startLocal || todayKey).slice(0, 10)
              setForm({ ...form, allDay, startLocal: allDay ? day : `${day}T09:00`, endLocal: allDay ? day : `${day}T10:00` })
            }} />
            {t('cal.allDay')}
          </label>

          <label style={labelStyle}>{form.allDay ? t('cal.form.startDate') : t('cal.form.start')}</label>
          <input className="inp" style={{ width: '100%' }} type={form.allDay ? 'date' : 'datetime-local'} value={form.startLocal} disabled={formReadOnly}
            onChange={(e) => setForm({ ...form, startLocal: e.target.value })} />
          <label style={labelStyle}>{form.allDay ? t('cal.form.endDate') : t('cal.form.end')}</label>
          <input className="inp" style={{ width: '100%' }} type={form.allDay ? 'date' : 'datetime-local'} value={form.endLocal} disabled={formReadOnly}
            onChange={(e) => setForm({ ...form, endLocal: e.target.value })} />

          <label style={labelStyle}>{t('cal.form.repeat')}</label>
          <Dropdown className="dd-full" value={form.rrule} disabled={formReadOnly}
            options={[
              ...rruleOptions(t).map(([v, l]) => ({ value: v, label: l })),
              ...(form.rrule === '__custom' ? [{ value: '__custom', label: t('cal.customKept') }] : []),
            ]}
            onChange={(v) => setForm({ ...form, rrule: v })} />

          <label style={labelStyle}>{t('cal.form.reminder')}</label>
          <Dropdown className="dd-full" value={form.reminder} disabled={formReadOnly}
            options={[
              ...reminderOptions(t).map(([v, l]) => ({ value: v, label: l })),
              ...(form.reminder === '__custom' ? [{ value: '__custom', label: t('cal.customKept') }] : []),
            ]}
            onChange={(v) => setForm({ ...form, reminder: v })} />

          <label style={labelStyle}>{t('cal.form.location')}</label>
          <input className="inp" style={{ width: '100%' }} value={form.location} disabled={formReadOnly} onChange={(e) => setForm({ ...form, location: e.target.value })} placeholder={t('cal.form.locationPlaceholder')} />

          <label style={labelStyle}>{t('cal.form.notes')}</label>
          <textarea className="inp" value={form.notes} disabled={formReadOnly} onChange={(e) => setForm({ ...form, notes: e.target.value })} rows={4}
            placeholder={t('cal.form.notesPlaceholder')} />

          {form.eventId && !formReadOnly && (
            <button className="btn-ghost" style={{ height: 36, width: '100%', marginTop: 14, color: 'var(--danger)' }} disabled={saving} onClick={deleteFromForm}>{t('cal.form.delete')}</button>
          )}
        </Dialog>
      )}

      {confirmDelete && form && (
        <Dialog title={t('cal.deleteTitle')} danger confirmLabel={t('common.delete')} busy={saving}
          onCancel={() => setConfirmDelete(false)} onConfirm={() => void doDelete()}>
          {t('cal.deleteBodyA')}<b>{form.title || t('cal.untitled')}</b>{t('cal.deleteBodyB')}{form.rrule ? t('cal.deleteBodySeries') : ''}{t('cal.deleteBodyC')}
        </Dialog>
      )}
    </div>
  )
}
