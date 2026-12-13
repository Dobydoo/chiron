

import { useCallback, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { getTourState, putTourState } from './api'
import { Icon } from './icons'
import { useT, type StringKey } from './i18n'
import { usePrefersReducedMotion } from './ui'

interface TourStep {
  id: string

  targets: string[]
  titleKey: StringKey
  bodyKey: StringKey
  bodyMobileKey?: StringKey

  drawer?: boolean
}

function buildSteps(isAdmin: boolean): TourStep[] {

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

  useEffect(() => {
    let alive = true
    let timer: ReturnType<typeof setTimeout> | undefined
    const attempt = async (n: number) => {
      try {
        const info = await getTourState()
        if (!alive || info.state !== 'pending') return
        pendingIdRef.current = info.pendingId
        const closed = localClosed(username)

        if (closed && closed.pendingId === info.pendingId) {

          void putTourState(closed.state).catch(() => undefined)
          return
        }

        timer = setTimeout(() => { if (alive) start() }, 650)
      } catch {
        if (alive && n < 2) timer = setTimeout(() => void attempt(n + 1), 1500 * (n + 1))
      }
    }
    void attempt(0)
    return () => { alive = false; if (timer) clearTimeout(timer) }
  }, [username, start])

  useEffect(() => {
    const onStart = () => start()
    window.addEventListener('chiron-tour-start', onStart)
    return () => window.removeEventListener('chiron-tour-start', onStart)
  }, [start])

  const finish = useCallback((state: 'done' | 'skipped') => {
    setOpen(false)
    onDrawer(false)
    try { localStorage.setItem(localKey(username), JSON.stringify({ state, pendingId: pendingIdRef.current })) } catch {  }
    void putTourState(state).catch(() => undefined)
    const prev = prevFocusRef.current as HTMLElement | null
    if (prev && typeof prev.focus === 'function') prev.focus()
  }, [username, onDrawer])

  const next = useCallback(() => {
    if (isLast) finish('done')
    else setStepIdx((i) => i + 1)
  }, [isLast, finish])
  const back = useCallback(() => setStepIdx((i) => Math.max(0, i - 1)), [])

  useEffect(() => {
    if (!open) return
    onDrawer(Boolean(step.drawer) && window.innerWidth <= 900)
  }, [open, step, onDrawer])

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

  useEffect(() => {
    if (open && cardRef.current) setCardH(cardRef.current.offsetHeight)
  }, [open, stepIdx, rect])

  useEffect(() => {
    if (open) nextRef.current?.focus()
  }, [open, stepIdx])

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
      {

}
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
