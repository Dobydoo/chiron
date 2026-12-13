// First-run UI tour (13 Dec 2026): a short spotlight walkthrough that
// shows a brand-new account where the apps live and how windows work,
// once, right after the setup wizard / first sign-in.
//
// Who sees it is decided by the server (chiron_prefs.py): account
// creation marks the tour "pending" for that account only, so existing
// users (no stored state, reads back "none") are never interrupted.
// Closing it — finishing, skipping, Esc, or the X — writes done/skipped
// back per user, so it survives refresh, restart, and device changes.
// A localStorage mirror covers the case where that write itself fails
// (backend unreachable): the next sign-in replays the write instead of
// re-showing the tour. Settings > About replays it any time through the
// 'chiron-tour-start' window event; replaying never re-arms the
// auto-show, it just ends in "done" again.
//
// The first step points at the user button, where Settings hides.
// Steps point at real shell elements through data-tour attributes in
// wm.tsx (sidebar nav, per-app items, the workspace group, the user
// menu, the page bar / mobile nav). On narrow screens the sidebar is a
// drawer, so drawer steps ask the Shell to open it (onDrawer) and the
// card docks to the bottom (or top, when the highlighted element sits
// low) instead of covering the whole screen; Skip and the X stay
// visible in the card at all times.
import { useCallback, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { getTourState, putTourState } from './api'
import { Icon } from './icons'
import { useT, type StringKey } from './i18n'
import { usePrefersReducedMotion } from './ui'

interface TourStep {
  id: string
  // data-tour values to try, first visible one wins; empty = centred card.
  targets: string[]
  titleKey: StringKey
  bodyKey: StringKey
  bodyMobileKey?: StringKey
  // The target lives in the sidebar: open the drawer on narrow screens.
  drawer?: boolean
}

function buildSteps(isAdmin: boolean): TourStep[] {
  // Settings first: it hides inside the user button, so a new account
  // learns where it lives before anything else.
  return [
    {
      id: 'settings', targets: ['user-menu'], drawer: true,
      titleKey: 'tour.settings.title',
      bodyKey: isAdmin ? 'tour.settings.body' : 'tour.settings.bodyUser',
    },
    {
      id: 'sidebar', targets: ['nav'], drawer: true,
      titleKey: 'tour.sidebar.title', bodyKey: 'tour.sidebar.body', bodyMobileKey: 'tour.sidebar.bodyMobile',
    },
    { id: 'chat', targets: ['app-chat'], drawer: true, titleKey: 'tour.chat.title', bodyKey: 'tour.chat.body' },
    { id: 'library', targets: ['app-library'], drawer: true, titleKey: 'tour.library.title', bodyKey: 'tour.library.body' },
    { id: 'tasks', targets: ['app-tasks'], drawer: true, titleKey: 'tour.tasks.title', bodyKey: 'tour.tasks.body' },
    {
      id: 'workspace', targets: ['workspace-group'], drawer: true,
      titleKey: 'tour.workspace.title', bodyKey: 'tour.workspace.body',
    },
    {
      id: 'windows', targets: ['pagebar', 'mnav'],
      titleKey: 'tour.windows.title', bodyKey: 'tour.windows.body', bodyMobileKey: 'tour.windows.bodyMobile',
    },
  ]
}

interface Rect { left: number; top: number; width: number; height: number }

const localKey = (username: string) => `chiron-tour:${username}`

interface LocalClosed { state: 'done' | 'skipped'; pendingId: string | null }

function localClosed(username: string): LocalClosed | null {
  try {
    const v = localStorage.getItem(localKey(username))
    if (!v) return null
    // Legacy mirrors were a bare state string with no pending id.
    if (v === 'done' || v === 'skipped') return { state: v, pendingId: null }
    const d = JSON.parse(v) as { state?: string; pendingId?: string | null }
    if (d.state !== 'done' && d.state !== 'skipped') return null
    return { state: d.state, pendingId: typeof d.pendingId === 'string' ? d.pendingId : null }
  } catch { return null }
}

export function Tour({ username, isAdmin, onDrawer }: {
  username: string
  isAdmin: boolean
  onDrawer: (open: boolean) => void
}) {
  const { t } = useT()
  const reducedMotion = usePrefersReducedMotion()
  const [open, setOpen] = useState(false)
  const [stepIdx, setStepIdx] = useState(0)
  const [rect, setRect] = useState<Rect | null>(null)
  const [cardH, setCardH] = useState(220)
  const cardRef = useRef<HTMLDivElement>(null)
  const nextRef = useRef<HTMLButtonElement>(null)
  const prevFocusRef = useRef<Element | null>(null)
  const pendingIdRef = useRef<string | null>(null)
  const steps = buildSteps(isAdmin)
  const step = steps[Math.min(stepIdx, steps.length - 1)]
  const isLast = stepIdx >= steps.length - 1
  const vw = typeof window !== 'undefined' ? window.innerWidth : 1024
  const vh = typeof window !== 'undefined' ? window.innerHeight : 768
  const narrow = vw <= 700

  const start = useCallback(() => {
    prevFocusRef.current = document.activeElement
    setStepIdx(0)
    setRect(null)
    setOpen(true)
  }, [])

  // Auto-show once for accounts the server marked pending. Anything
  // else (done/skipped/none, or an unreachable backend after retries)
  // leaves the shell untouched.
  useEffect(() => {
    let alive = true
    let timer: ReturnType<typeof setTimeout> | undefined
    const attempt = async (n: number) => {
      try {
        const info = await getTourState()
        if (!alive || info.state !== 'pending') return
        pendingIdRef.current = info.pendingId
        const closed = localClosed(username)
        // The mirror only suppresses this exact pending tour. A reset
        // instance or recreated account gets a fresh pending id, so a
        // mirror left by the previous account must not hide the tour.
        // Legacy mirrors without an id only match legacy pending state.
        if (closed && closed.pendingId === info.pendingId) {
          // The closing write never landed last time; replay it
          // instead of showing the tour again.
          void putTourState(closed.state).catch(() => undefined)
          return
        }
        // Let the shell settle (default Chat window, sidebar measure)
        // before the spotlight lands.
        timer = setTimeout(() => { if (alive) start() }, 650)
      } catch {
        if (alive && n < 2) timer = setTimeout(() => void attempt(n + 1), 1500 * (n + 1))
      }
    }
    void attempt(0)
    return () => { alive = false; if (timer) clearTimeout(timer) }
  }, [username, start])

  // Replay from Settings > About.
  useEffect(() => {
    const onStart = () => start()
    window.addEventListener('chiron-tour-start', onStart)
    return () => window.removeEventListener('chiron-tour-start', onStart)
  }, [start])

  const finish = useCallback((state: 'done' | 'skipped') => {
    setOpen(false)
    onDrawer(false)
    try { localStorage.setItem(localKey(username), JSON.stringify({ state, pendingId: pendingIdRef.current })) } catch { /* ignore */ }
    void putTourState(state).catch(() => undefined)
    const prev = prevFocusRef.current as HTMLElement | null
    if (prev && typeof prev.focus === 'function') prev.focus()
  }, [username, onDrawer])

  const next = useCallback(() => {
    if (isLast) finish('done')
    else setStepIdx((i) => i + 1)
  }, [isLast, finish])
  const back = useCallback(() => setStepIdx((i) => Math.max(0, i - 1)), [])

  // Drawer choreography: sidebar steps need the drawer on narrow
  // screens; every other step (and closing) puts it away again.
  useEffect(() => {
    if (!open) return
    onDrawer(Boolean(step.drawer) && window.innerWidth <= 900)
  }, [open, step, onDrawer])

  // Spotlight geometry: measure the step's target, re-measuring while
  // the drawer slide / scroll-into-view settles, and on resize.
  useEffect(() => {
    if (!open) return
    if (step.targets.length === 0) { setRect(null); return }
    let alive = true
    const measure = (scroll: boolean) => {
      if (!alive) return
      for (const name of step.targets) {
        const el = document.querySelector<HTMLElement>(`[data-tour="${name}"]`)
        if (!el) continue
        const r = el.getBoundingClientRect()
        if (r.width < 4 || r.height < 4) continue
        // Off-canvas (closed drawer) or fully outside the viewport.
        if (r.right < 0 || r.left > window.innerWidth || r.bottom < 0 || r.top > window.innerHeight) continue
        if (scroll) el.scrollIntoView({ block: 'nearest', behavior: reducedMotion ? 'auto' : 'smooth' })
        const pad = 6
        setRect({
          left: Math.max(4, r.left - pad),
          top: Math.max(4, r.top - pad),
          width: Math.min(window.innerWidth - 8, r.width + pad * 2),
          height: Math.min(window.innerHeight - 8, r.height + pad * 2),
        })
        return
      }
      setRect(null)
    }
    measure(true)
    const timers = [70, 200, 380].map((ms) => setTimeout(() => measure(false), ms))
    const onResize = () => measure(false)
    window.addEventListener('resize', onResize)
    return () => {
      alive = false
      timers.forEach(clearTimeout)
      window.removeEventListener('resize', onResize)
    }
  }, [open, step, reducedMotion])

  // Card height feeds the placement clamp below.
  useEffect(() => {
    if (open && cardRef.current) setCardH(cardRef.current.offsetHeight)
  }, [open, stepIdx, rect])

  // Focus the primary action on open and on every step change, so
  // keyboard and screen-reader users land inside the dialog.
  useEffect(() => {
    if (open) nextRef.current?.focus()
  }, [open, stepIdx])

  // Keyboard: arrows move, Esc skips, Tab stays inside the card.
  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { e.preventDefault(); finish('skipped') }
      else if (e.key === 'ArrowRight') { e.preventDefault(); next() }
      else if (e.key === 'ArrowLeft') { e.preventDefault(); back() }
      else if (e.key === 'Tab' && cardRef.current) {
        const focusables = cardRef.current.querySelectorAll<HTMLElement>('button:not(:disabled)')
        if (focusables.length === 0) return
        const first = focusables[0]
        const last = focusables[focusables.length - 1]
        if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus() }
        else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus() }
      }
    }
    document.addEventListener('keydown', onKey, true)
    return () => document.removeEventListener('keydown', onKey, true)
  }, [open, next, back, finish])

  if (!open) return null

  // Card placement. Desktop: beside the spotlight (right, then left,
  // then below/above), clamped to the viewport. Narrow: docked to the
  // bottom, or to the top when the spotlight itself sits low (the
  // mobile nav step), so the card never swallows the whole screen.
  const cardW = Math.min(360, vw - 24)
  let cardStyle: React.CSSProperties
  if (!rect) {
    cardStyle = {
      left: Math.max(12, (vw - cardW) / 2),
      top: Math.max(12, (vh - cardH) / 2),
      width: cardW,
    }
  } else if (narrow) {
    const lowTarget = rect.top > vh * 0.55
    cardStyle = lowTarget
      ? { left: 12, right: 12, top: 12 }
      : { left: 12, right: 12, bottom: 12 }
  } else {
    const gap = 16
    let left: number
    let top: number
    if (rect.left + rect.width + gap + cardW <= vw - 12) {
      left = rect.left + rect.width + gap
      top = rect.top
    } else if (rect.left - gap - cardW >= 12) {
      left = rect.left - gap - cardW
      top = rect.top
    } else if (rect.top + rect.height + gap + cardH <= vh - 12) {
      left = rect.left
      top = rect.top + rect.height + gap
    } else {
      left = rect.left
      top = rect.top - gap - cardH
    }
    cardStyle = {
      left: Math.min(Math.max(12, left), Math.max(12, vw - cardW - 12)),
      top: Math.min(Math.max(12, top), Math.max(12, vh - cardH - 12)),
      width: cardW,
    }
  }

  const bodyKey = narrow && step.bodyMobileKey ? step.bodyMobileKey : step.bodyKey

  return createPortal(
    <div className="tour-root">
      {/* Click shield: the shell behind the tour is inert while it runs.
          The dimming itself comes from the spotlight's shadow (or the
          plain backdrop on the centred welcome step). */}
      <div className={`tour-shield${rect ? '' : ' dim'}`} aria-hidden="true" />
      {rect && (
        <div className="tour-spot" aria-hidden="true" style={{
          left: rect.left, top: rect.top, width: rect.width, height: rect.height,
        }} />
      )}
      <div ref={cardRef} className="tour-card" style={cardStyle} role="dialog" aria-modal="true"
        aria-label={t('tour.label')} aria-describedby="tour-body">
        <div className="tour-head">
          <span className="tour-step" aria-live="polite">
            {t('tour.stepOf', { step: stepIdx + 1, total: steps.length })}
          </span>
          <button type="button" className="tour-x" aria-label={t('tour.skip')} title={t('tour.skip')}
            onClick={() => finish('skipped')}>
            <Icon name="x" size={15} />
          </button>
        </div>
        <div key={step.id} className="tour-content">
          <h2 className="tour-title">{t(step.titleKey)}</h2>
          <p id="tour-body" className="tour-body">{t(bodyKey)}</p>
        </div>
        <div className="tour-dots" aria-hidden="true">
          {steps.map((s, i) => (
            <span key={s.id} className={`tour-dot${i === stepIdx ? ' on' : ''}${i < stepIdx ? ' done' : ''}`} />
          ))}
        </div>
        <div className="tour-actions">
          <button type="button" className="tour-skip" onClick={() => finish('skipped')}>
            {t('tour.skip')}
          </button>
          <span className="tour-nav">
            {stepIdx > 0 && (
              <button type="button" className="btn-ghost small" onClick={back}>
                <Icon name="chevron-left" size={14} /> {t('tour.back')}
              </button>
            )}
            <button ref={nextRef} type="button" className="btn-primary small" onClick={next}>
              {stepIdx === 0 ? t('tour.start') : isLast ? t('tour.finish') : t('tour.next')}
              {!isLast && <Icon name="chevron-right" size={14} />}
            </button>
          </span>
        </div>
      </div>
    </div>,
    document.body,
  )
}
