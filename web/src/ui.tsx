// Shared UI primitives: theme handling, a popover Dropdown, and a modal
// Dialog. Kept dependency-free and styled through index.css variables so
// both light and dark themes work everywhere they are used.
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { Icon, type IconName } from './icons'
import { useT } from './i18n'

// Language primitives live in i18n.ts (they anchor the string table);
// re-exported here so existing `from './ui'` imports keep working.
export { applyLang, storedLang, useLang, type Lang } from './i18n'

// ---------- Theme ----------

export type Theme = 'light' | 'dark'

export function storedTheme(): Theme {
  try { return localStorage.getItem('chiron-theme') === 'dark' ? 'dark' : 'light' } catch { return 'light' }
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
  // Animated theme switches (page bar, user menu, Settings segmented) get
  // a brief .theme-anim class so colors cross-fade; the initial apply at
  // boot in main.tsx sets data-theme directly and never animates. Rapid
  // toggles just extend the same window.
  const reduced = typeof window !== 'undefined'
    && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
  if (!reduced) {
    root.classList.add('theme-anim')
    if (themeAnimTimer) clearTimeout(themeAnimTimer)
    themeAnimTimer = setTimeout(() => root.classList.remove('theme-anim'), 420)
  }
  root.dataset.theme = t
  try { localStorage.setItem('chiron-theme', t) } catch { /* ignore */ }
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

// ---------- UI size & fonts ----------
// Per-user display preferences, persisted exactly like theme/language
// (device mirror + `chiron-ui:<username>`), synced via CustomEvent.
// They drive three CSS variables only — --font-app, --font-base,
// --ui-scale — and NEVER a global zoom/transform: the window manager
// mixes getBoundingClientRect/clientX (visual px) with stored window
// geometry (layout px), so a real scale factor would corrupt drag,
// resize, and docking math. Variables change paint and chrome metrics
// inside the same layout coordinate space, which wm already tolerates
// (it re-measures the workspace whenever metrics shift).

export type UiSize = 'small' | 'medium' | 'large'
export type UiFont = 'sans' | 'serif' | 'mono'
export type UiFontSize = 'small' | 'medium' | 'large'
export type UiClockFormat = '24' | '12'

// Accent theme presets (Settings > Appearance). 'terracotta' is the
// stock look; the others only re-point the accent CSS variables (see
// the [data-accent] blocks in index.css) and swap the logo artwork
// variants (see logoVariants below).
export type UiAccentTheme = 'terracotta' | 'ocean' | 'forest' | 'plum' | 'rose' | 'amber'
export const ACCENT_THEMES: UiAccentTheme[] = ['terracotta', 'ocean', 'forest', 'plum', 'rose', 'amber']

// 'hidden' survives in the union only as a legacy stored value:
// parseUiPrefs maps it to 'rail' on load (desktop's smallest state).
export type UiSidebarMode = 'open' | 'rail' | 'hidden'

export interface UiPrefs {
  size: UiSize
  font: UiFont
  fontSize: UiFontSize
  clockFormat: UiClockFormat
  // Glass look of the whole UI: one opacity for every surface
  // (window bodies, panels, cards, sidebar, page bar, windows,
  // menus/popovers, dialogs, the mobile floating nav) applied via
  // --ui-opacity, and one Clear<->Blur strength (0..100, 50 = the
  // stock frosted look) applied via --glass-blur / --glass-sat.
  // Clarity also scales how much of the opacity slider's
  // see-through amount reaches the surfaces (--glass-alpha), so
  // moving it is visible at ordinary opacity values too. At the
  // centre the slider value IS the surface opacity (1 = fully
  // solid), so the stock frosted look lives at 0.85. Migrated from
  // the sidebar-only
  // sidebarOpacity / sidebarGlass pair, then from the capped mixes:
  // values stored before the 100% cap carry opacityV2=false and are
  // rescaled (old effective opacity was value*0.85) so the look on
  // screen does not change when the cap is raised.
  uiOpacity: number
  // True once the stored opacity has been rescaled to the 100% cap
  // (see parseUiPrefs); absent/false on values written before it.
  opacityV2: boolean
  glassBlur: number
  // Accent colour preset; applied via a data-accent attribute on
  // <html> plus per-theme logo artwork (public/centaur/<theme>/).
  accentTheme: UiAccentTheme
  // Main-sidebar state, dragged / toggled by the user: mode plus the
  // custom open width in rendered px (0 = the default 248px design
  // width). Applied via --sb-w on <html>; see wm.tsx + index.css.
  sidebarMode: UiSidebarMode
  sidebarWidth: number
  // How many conversation rows the sidebar list shows before it
  // scrolls (height cap in rows). 0 = no cap ("Semua").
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

// Exported so the server-appearance sync can run a stored copy
// through the same migrations (notably the 100%-cap opacity
// rescale) instead of re-applying a stale pre-cap value on load.
export function parseUiPrefs(raw: string | null): UiPrefs {
  try {
    const d = JSON.parse(raw ?? '') as Partial<UiPrefs> & {
      sidebarOpacity?: unknown; sidebarGlass?: unknown
    }
    // Opacity migration: the old sidebar-only value becomes the
    // global UI opacity verbatim (same 0.55..1 range).
    const rawOp = typeof d.uiOpacity === 'number' && Number.isFinite(d.uiOpacity) ? d.uiOpacity
      : typeof d.sidebarOpacity === 'number' && Number.isFinite(d.sidebarOpacity) ? d.sidebarOpacity
      : 1
    // 100%-cap migration (28 Nov 2026): before the cap the glass mixes
    // topped out at 85%, so a stored 1.0 looked 85% opaque. The mixes
    // now cap at 100%, so an unmigrated value is rescaled (x0.85) to
    // keep exactly the look the user already had; the stored prefs
    // self-heal to the new scale on the next applyUiPrefs write.
    const op = d.opacityV2 === true
      ? Math.min(1, Math.max(0.55, rawOp))
      : Math.min(1, Math.max(0.55, rawOp * 0.85))
    // Blur migration: the old Clear/Blur type becomes the slider —
    // Clear lands left-of-centre (25), Blur lands on the centre (50,
    // the stock frosted look).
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
      // Desktop has no fully-hidden sidebar state anymore: the
      // smallest state is the icon rail. A stored legacy 'hidden'
      // maps to 'rail' on load (and applyUiPrefs writes the mapped
      // value back, so the stored prefs self-heal).
      sidebarMode: d.sidebarMode === 'rail' || d.sidebarMode === 'hidden' ? 'rail'
        : d.sidebarMode === 'open' ? 'open'
        // Migrate the pre-UiPrefs device key the shell used to keep.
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
  // Glass system: one opacity + one Clear<->Blur strength for every
  // surface. The clarity slider maps linearly: 0 -> blur 0px / sat
  // 1.0 (clear glass), 50 -> blur 16px / sat 1.3 (the stock look),
  // 100 -> blur 32px / sat 1.6 (dense frost). It also scales the
  // see-through amount left by the opacity slider: Clear lets 45%
  // more of it through, Blur holds 45% of it back, and the centre
  // is exactly the opacity slider value. At the stock 85% opacity
  // that is an effective surface alpha of 0.78 (Clear) to 0.92
  // (Blur), so clarity is visible without dropping opacity first;
  // at 100% opacity every position stays fully solid. The floor
  // keeps text readable at the lowest opacity + Clear pairing.
  const clarity = p.glassBlur / 100
  const seeThrough = (1 - p.uiOpacity) * (1.45 - 0.9 * clarity)
  const glassAlpha = Math.min(1, Math.max(0.42, 1 - seeThrough))
  root.style.setProperty('--ui-opacity', String(p.uiOpacity))
  root.style.setProperty('--glass-alpha', glassAlpha.toFixed(3))
  root.style.setProperty('--glass-blur', `${(p.glassBlur * 0.32).toFixed(1)}px`)
  root.style.setProperty('--glass-sat', (1 + p.glassBlur * 0.006).toFixed(2))
  // Cross-fade surface colours while the sliders move (see the
  // html.glass-anim rule in index.css); skipped entirely under
  // prefers-reduced-motion.
  if (!window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
    root.classList.add('glass-anim')
    window.setTimeout(() => root.classList.remove('glass-anim'), 240)
  }
  root.style.removeProperty('--sb-opacity')
  delete root.dataset.sbGlass
  root.dataset.accent = p.accentTheme
  // Favicon follows the accent theme (per-theme recoloured variants,
  // loaded lazily through logoAssets so ui.tsx stays import-light).
  void import('./logoAssets').then((m) => m.applyFavicon(p.accentTheme)).catch(() => {})
  if (p.sidebarWidth > 0) root.style.setProperty('--sb-w', `${p.sidebarWidth}px`)
  else root.style.removeProperty('--sb-w')
  try {
    localStorage.setItem('chiron-ui', JSON.stringify(p))
    if (user) localStorage.setItem(`chiron-ui:${user}`, JSON.stringify(p))
  } catch { /* ignore */ }
  window.dispatchEvent(new CustomEvent('chiron-ui', { detail: p }))
  // Sidebar width and other chrome metrics may have changed; the window
  // manager re-measures the workspace on resize. The sidebar width is
  // transitioned (0.28s), so measure again after it settles.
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

// ---------- Dialog ----------

export function Dialog({ title, children, confirmLabel, cancelLabel, danger, busy, wide, onConfirm, onCancel }: {
  title: string
  // Landscape card for long forms (study plan): two columns on
  // desktop so the whole form fits without scrolling.
  wide?: boolean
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
          <button type="button" className="btn-ghost" onClick={onCancel} disabled={busy}>{cancel}</button>
          <button type="button" className={danger ? 'btn-danger' : 'btn-primary'} style={{ width: 'auto', padding: '0 18px' }}
            onClick={onConfirm} disabled={busy}>
            {busy ? t('common.processing') : confirm}
          </button>
        </div>
      </div>
    </div>
  )
}

// ---------- Dropdown ----------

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
  // Custom trigger content (e.g. the sidebar user chip). When given, it
  // replaces the standard value button; the trigger supplies its own
  // chevron affordance.
  trigger?: ReactNode
  // Root stretches to the full width of its container.
  stretch?: boolean
  // Panel takes the trigger's width instead of its min-width.
  panelMatchWidth?: boolean
  // Render the panel in a portal at document.body with fixed
  // positioning from the trigger's rect. Needed when an ancestor clips
  // or under-stacks the panel (the sidebar user menu: the absolutely
  // positioned panel stays inside the sidebar's stacking context and
  // gets covered by workspace windows where it spills past the rail).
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
