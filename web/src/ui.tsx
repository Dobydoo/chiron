

import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { Icon, type IconName } from './icons'
import { useT } from './i18n'

export { applyLang, storedLang, useLang, type Lang } from './i18n'

export type Theme = 'light' | 'dark'

export function storedTheme(): Theme {
  // A saved choice wins; first run follows the device theme so the
  // desktop Welcome screen and the setup wizard never jump between
  // dark and light.
  try {
    const saved = localStorage.getItem('chiron-theme')
    if (saved === 'dark' || saved === 'light') return saved
  } catch {  }
  try {
    return window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'
  } catch { return 'light' }
}

export function usePrefersReducedMotion(): boolean {
  const [reduced, setReduced] = useState<boolean>(() =>
    typeof window !== 'undefined'
    && !!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches)
  useEffect(() => {
    const mq = window.matchMedia('(prefers-reduced-motion: reduce)')
    const h = () => setReduced(mq.matches)
    h()
    mq.addEventListener('change', h)
    return () => mq.removeEventListener('change', h)
  }, [])
  return reduced
}

let themeAnimTimer: ReturnType<typeof setTimeout> | undefined

export function applyTheme(t: Theme): void {
  const root = document.documentElement

  const reduced = typeof window !== 'undefined'
    && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
  if (!reduced) {
    root.classList.add('theme-anim')
    if (themeAnimTimer) clearTimeout(themeAnimTimer)
    themeAnimTimer = setTimeout(() => root.classList.remove('theme-anim'), 420)
  }
  root.dataset.theme = t
  try { localStorage.setItem('chiron-theme', t) } catch {  }
  window.dispatchEvent(new CustomEvent('chiron-theme', { detail: t }))
}

export function useTheme(): [Theme, (t: Theme) => void] {
  const [theme, setTheme] = useState<Theme>(() =>
    document.documentElement.dataset.theme === 'dark' ? 'dark' : storedTheme())
  useEffect(() => {
    const h = (e: Event) => setTheme((e as CustomEvent<Theme>).detail === 'dark' ? 'dark' : 'light')
    window.addEventListener('chiron-theme', h)
    return () => window.removeEventListener('chiron-theme', h)
  }, [])
  return [theme, applyTheme]
}

export type UiSize = 'small' | 'medium' | 'large'
export type UiFont = 'sans' | 'serif' | 'mono'
export type UiFontSize = 'small' | 'medium' | 'large'
export type UiClockFormat = '24' | '12'

export type UiAccentTheme = 'terracotta' | 'ocean' | 'forest' | 'plum' | 'rose' | 'amber'
export const ACCENT_THEMES: UiAccentTheme[] = ['terracotta', 'ocean', 'forest', 'plum', 'rose', 'amber']

export type UiSidebarMode = 'open' | 'rail' | 'hidden'

export interface UiPrefs {
  size: UiSize
  font: UiFont
  fontSize: UiFontSize
  clockFormat: UiClockFormat

  uiOpacity: number

  opacityV2: boolean
  glassBlur: number

  accentTheme: UiAccentTheme

  sidebarMode: UiSidebarMode
  sidebarWidth: number

  chatListLimit: number
}

export const UI_FONT_STACKS: Record<UiFont, string> = {
  sans: '-apple-system, "SF Pro Text", "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif',
  serif: 'Georgia, "Times New Roman", "Songti SC", "Noto Serif", serif',
  mono: 'ui-monospace, "SF Mono", "Cascadia Mono", Menlo, Consolas, "Liberation Mono", monospace',
}
const UI_FONT_BASES: Record<UiFontSize, string> = { small: '13px', medium: '14.5px', large: '16px' }
const UI_SCALES: Record<UiSize, string> = { small: '0.92', medium: '1', large: '1.1' }
export const DEFAULT_UI_PREFS: UiPrefs = {
  size: 'medium', font: 'sans', fontSize: 'medium', clockFormat: '24',
  uiOpacity: 0.85, opacityV2: true, glassBlur: 50, accentTheme: 'terracotta',
  sidebarMode: 'open', sidebarWidth: 0,
  chatListLimit: 7,
}

export function parseUiPrefs(raw: string | null): UiPrefs {
  try {
    const d = JSON.parse(raw ?? '') as Partial<UiPrefs> & {
      sidebarOpacity?: unknown; sidebarGlass?: unknown
    }

    const rawOp = typeof d.uiOpacity === 'number' && Number.isFinite(d.uiOpacity) ? d.uiOpacity
      : typeof d.sidebarOpacity === 'number' && Number.isFinite(d.sidebarOpacity) ? d.sidebarOpacity
      : 1

    const op = d.opacityV2 === true
      ? Math.min(1, Math.max(0.55, rawOp))
      : Math.min(1, Math.max(0.55, rawOp * 0.85))

    const blur = typeof d.glassBlur === 'number' && Number.isFinite(d.glassBlur)
      ? Math.min(100, Math.max(0, Math.round(d.glassBlur)))
      : d.sidebarGlass === 'clear' ? 25 : 50
    return {
      size: d.size === 'small' || d.size === 'large' ? d.size : 'medium',
      font: d.font === 'serif' || d.font === 'mono' ? d.font : 'sans',
      fontSize: d.fontSize === 'small' || d.fontSize === 'large' ? d.fontSize : 'medium',
      clockFormat: d.clockFormat === '12' ? '12' : '24',
      uiOpacity: op,
      opacityV2: true,
      glassBlur: blur,
      accentTheme: ACCENT_THEMES.includes(d.accentTheme as UiAccentTheme)
        ? (d.accentTheme as UiAccentTheme) : 'terracotta',

      sidebarMode: d.sidebarMode === 'rail' || d.sidebarMode === 'hidden' ? 'rail'
        : d.sidebarMode === 'open' ? 'open'

        : (() => { try { return localStorage.getItem('chiron-sidebar-mode') === 'rail' ? 'rail' : 'open' } catch { return 'open' } })(),
      sidebarWidth: typeof d.sidebarWidth === 'number' && Number.isFinite(d.sidebarWidth)
        ? Math.min(360, Math.max(200, Math.round(d.sidebarWidth))) : 0,
      chatListLimit: typeof d.chatListLimit === 'number' && [0, 5, 7, 10, 15].includes(d.chatListLimit)
        ? d.chatListLimit : 7,
    }
  } catch { return DEFAULT_UI_PREFS }
}

export function storedUiPrefs(user?: string): UiPrefs {
  try {
    if (user) {
      const v = localStorage.getItem(`chiron-ui:${user}`)
      if (v) return parseUiPrefs(v)
    }
    return parseUiPrefs(localStorage.getItem('chiron-ui'))
  } catch { return DEFAULT_UI_PREFS }
}

export function applyUiPrefs(p: UiPrefs, user?: string): void {
  const root = document.documentElement
  root.style.setProperty('--font-app', UI_FONT_STACKS[p.font])
  root.style.setProperty('--font-base', UI_FONT_BASES[p.fontSize])
  root.style.setProperty('--ui-scale', UI_SCALES[p.size])

  const clarity = p.glassBlur / 100
  const seeThrough = (1 - p.uiOpacity) * (1.45 - 0.9 * clarity)
  const glassAlpha = Math.min(1, Math.max(0.42, 1 - seeThrough))
  root.style.setProperty('--ui-opacity', String(p.uiOpacity))
  root.style.setProperty('--glass-alpha', glassAlpha.toFixed(3))
  root.style.setProperty('--glass-blur', `${(p.glassBlur * 0.32).toFixed(1)}px`)
  root.style.setProperty('--glass-sat', (1 + p.glassBlur * 0.006).toFixed(2))

  if (!window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
    root.classList.add('glass-anim')
    window.setTimeout(() => root.classList.remove('glass-anim'), 240)
  }
  root.style.removeProperty('--sb-opacity')
  delete root.dataset.sbGlass
  root.dataset.accent = p.accentTheme

  void import('./logoAssets').then((m) => m.applyFavicon(p.accentTheme)).catch(() => {})
  if (p.sidebarWidth > 0) root.style.setProperty('--sb-w', `${p.sidebarWidth}px`)
  else root.style.removeProperty('--sb-w')
  try {
    localStorage.setItem('chiron-ui', JSON.stringify(p))
    if (user) localStorage.setItem(`chiron-ui:${user}`, JSON.stringify(p))
  } catch {  }
  window.dispatchEvent(new CustomEvent('chiron-ui', { detail: p }))

  window.dispatchEvent(new Event('resize'))
  setTimeout(() => window.dispatchEvent(new Event('resize')), 340)
}

export function useUiPrefs(user?: string): [UiPrefs, (p: UiPrefs) => void] {
  const [prefs, setPrefs] = useState<UiPrefs>(() => storedUiPrefs(user))
  useEffect(() => {
    if (!user) return
    const p = storedUiPrefs(user)
    setPrefs(p)
    applyUiPrefs(p, user)
  }, [user])
  useEffect(() => {
    const h = (e: Event) => setPrefs((e as CustomEvent<UiPrefs>).detail)
    window.addEventListener('chiron-ui', h)
    return () => window.removeEventListener('chiron-ui', h)
  }, [])
  const set = (p: UiPrefs) => { setPrefs(p); applyUiPrefs(p, user) }
  return [prefs, set]
}

export function Dialog({ title, children, confirmLabel, cancelLabel, danger, busy, wide, hideCancel, onConfirm, onCancel }: {
  title: string

  wide?: boolean
  hideCancel?: boolean
  children: ReactNode
  confirmLabel?: string
  cancelLabel?: string
  danger?: boolean
  busy?: boolean
  onConfirm: () => void
  onCancel: () => void
}) {
  const { t } = useT()
  const confirm = confirmLabel ?? t('common.delete')
  const cancel = cancelLabel ?? t('common.cancel')
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onCancel() }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [onCancel])

  return (
    <div className="dialog-backdrop" onMouseDown={(e) => { if (e.target === e.currentTarget) onCancel() }}>
      <div className={`dialog-card${wide ? ' dialog-card-wide' : ''}`} role="alertdialog" aria-label={title}>
        <h3 className="dialog-title">{title}</h3>
        <div className="dialog-body">{children}</div>
        <div className="dialog-actions">
          {!hideCancel && <button type="button" className="btn-ghost" onClick={onCancel} disabled={busy}>{cancel}</button>}
          <button type="button" className={danger ? 'btn-danger' : 'btn-primary'} style={{ width: 'auto', padding: '0 18px' }}
            onClick={onConfirm} disabled={busy}>
            {busy ? t('common.processing') : confirm}
          </button>
        </div>
      </div>
    </div>
  )
}

export interface DropdownOption {
  value: string
  label: string
  sub?: string
  icon?: IconName
  dividerBefore?: boolean
}

export function Dropdown({ value, options, onChange, disabled, direction = 'down', title, minWidth = 190, className, trigger, stretch, panelMatchWidth, portal }: {
  value: string
  options: DropdownOption[]
  onChange: (value: string) => void
  disabled?: boolean
  direction?: 'up' | 'down'
  title?: string
  minWidth?: number
  className?: string

  trigger?: ReactNode

  stretch?: boolean

  panelMatchWidth?: boolean

  portal?: boolean
}) {
  const [open, setOpen] = useState(false)
  const rootRef = useRef<HTMLDivElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  const [panelPos, setPanelPos] = useState<{ left: number; top?: number; bottom?: number } | null>(null)
  const active = options.find((o) => o.value === value) ?? options[0]

  useLayoutEffect(() => {
    if (!open || !portal) { setPanelPos(null); return }
    const update = () => {
      const rect = rootRef.current?.getBoundingClientRect()
      if (!rect) return
      const width = panelMatchWidth ? rect.width : minWidth
      const left = Math.max(8, Math.min(rect.left, window.innerWidth - width - 8))
      setPanelPos(direction === 'up'
        ? { left, bottom: window.innerHeight - rect.top + 6 }
        : { left, top: rect.bottom + 6 })
    }
    update()
    window.addEventListener('resize', update)
    return () => window.removeEventListener('resize', update)
  }, [open, portal, direction, minWidth, panelMatchWidth])

  useEffect(() => {
    if (!open) return
    const onDoc = (e: PointerEvent) => {
      const t = e.target as Node
      if (rootRef.current?.contains(t)) return
      if (panelRef.current?.contains(t)) return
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
    <div ref={rootRef} className={className} style={{ position: 'relative', display: stretch || className?.includes('dd-full') ? 'block' : 'inline-block' }}>
      {trigger ? (
        <button type="button" className="dd-trigger-custom" disabled={disabled} title={title}
          aria-haspopup="listbox" aria-expanded={open}
          onClick={() => setOpen((o) => !o)}>
          {trigger}
        </button>
      ) : (
        <button type="button" className="dd-btn" disabled={disabled} title={title}
          onClick={() => setOpen((o) => !o)}>
          {active?.icon && <Icon name={active.icon} size={15} />}
          <span>{active?.label ?? value}</span>
          <Icon name="chevron-down" size={14}
            style={{ transform: open ? 'rotate(180deg)' : 'none', transition: 'transform 0.15s ease', color: 'var(--muted)' }} />
        </button>
      )}
      {open && (() => {
        const panel = (
        <div ref={panelRef} className={`dd-panel ${direction}`} role="listbox" style={{
          minWidth,
          ...(panelMatchWidth ? { width: '100%' } : {}),
          ...(portal
            ? (panelPos ? { position: 'fixed', zIndex: 1000, left: panelPos.left, top: panelPos.top, bottom: panelPos.bottom } : { position: 'fixed', zIndex: 1000, visibility: 'hidden' })
            : (direction === 'up' ? { bottom: 'calc(100% + 6px)' } : { top: 'calc(100% + 6px)' })),
        }}>
          {options.map((o) => (
            <div key={o.value}>
              {o.dividerBefore && <div className="dd-divider" />}
              <button type="button" role="option" aria-selected={o.value === value}
                className={`dd-item${o.value === value ? ' active' : ''}`}
                onClick={() => { onChange(o.value); setOpen(false) }}>
                {o.icon && <Icon name={o.icon} size={15} />}
                <span className="dd-item-text">
                  <span>{o.label}</span>
                  {o.sub && <span className="dd-item-sub">{o.sub}</span>}
                </span>
                {o.value === value && <Icon name="check" size={14} style={{ color: 'var(--accent)' }} />}
              </button>
            </div>
          ))}
        </div>
        )
        return portal ? createPortal(panel, document.body) : panel
      })()}
    </div>
  )
}

// ---------- Password rule + strength meter ----------

/** The one account password rule, mirrored by the backend validator:
 *  at least 8 characters including both letters and numbers. */
export function passwordOk(value: string): boolean {
  return value.length >= 8 && /[A-Za-z]/.test(value) && /[0-9]/.test(value)
}

function passwordScore(value: string): number {
  if (!value) return 0
  let score = 0
  if (value.length >= 8) score += 1
  if (value.length >= 12) score += 1
  if (/[a-z]/.test(value) && /[A-Z]/.test(value)) score += 1
  else if (/[A-Za-z]/.test(value)) score += 0.5
  if (/[0-9]/.test(value)) score += 1
  if (/[^A-Za-z0-9]/.test(value)) score += 1
  return Math.min(4, Math.round(score))
}

/** Live strength meter for a new-password field. Guidance only: the
 *  gate stays passwordOk (8+ characters, letters and numbers). */
export function PasswordStrength({ value }: { value: string }) {
  const { t } = useT()
  if (!value) return null
  const score = passwordScore(value)
  const label = t(score <= 1 ? 'password.strength.weak'
    : score === 2 ? 'password.strength.fair'
    : score === 3 ? 'password.strength.good'
    : 'password.strength.strong')
  const reqs: [boolean, string][] = [
    [value.length >= 8, t('password.req.length')],
    [/[A-Za-z]/.test(value), t('password.req.letter')],
    [/[0-9]/.test(value), t('password.req.number')],
  ]
  return (
    <div className="pw-meter" aria-live="polite">
      <div className="pw-meter-row">
        <div className="pw-meter-track" role="meter" aria-valuemin={0} aria-valuemax={4} aria-valuenow={score} aria-label={label}>
          <div className={`pw-meter-fill pw-score-${score}`} style={{ width: `${Math.max(12, score * 25)}%` }} />
        </div>
        <span className={`pw-meter-label pw-score-${score}`}>{label}</span>
      </div>
      <ul className="pw-reqs">
        {reqs.map(([ok, text]) => (
          <li key={text} className={ok ? 'pw-req ok' : 'pw-req'}>
            <Icon name={ok ? 'check' : 'minus'} size={12} /> {text}
          </li>
        ))}
      </ul>
    </div>
  )
}
