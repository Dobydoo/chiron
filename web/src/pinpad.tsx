// PIN pad + gates for the privacy locks. PinGate wraps a window's
// content: while the scope is locked it renders the pad instead of the
// content (the server also refuses the data, so nothing leaks).
// AppGate is the same idea stretched over the whole workspace.
import { useEffect, useState, type ReactNode } from 'react'
import { Icon } from './icons'
import { useT } from './i18n'
import { isLocked, usePrivacyStatus, verifyPin, type PrivacyScope } from './privacy'

export function PinPad({ onSubmit, error, errorNonce }: {
  onSubmit: (pin: string) => Promise<void>
  error?: string
  // Bumped by the parent on every failed attempt so the shake
  // replays even when the error text itself does not change.
  errorNonce?: number
}) {
  const { t } = useT()
  const [pin, setPin] = useState('')
  const [busy, setBusy] = useState(false)
  const [shakeKey, setShakeKey] = useState(0)
  useEffect(() => {
    if (errorNonce) setShakeKey((k) => k + 1)
  }, [errorNonce])

  const submit = async (value: string) => {
    if (value.length < 4 || busy) return
    setBusy(true)
    try {
      await onSubmit(value)
      setPin('')
    } finally {
      setBusy(false)
    }
  }

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (/^\d$/.test(e.key)) setPin((p) => (p.length < 8 ? p + e.key : p))
      else if (e.key === 'Backspace') setPin((p) => p.slice(0, -1))
      else if (e.key === 'Enter') void submit(pin)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  })

  const key = (label: string, action: () => void, aria: string) => (
    <button key={aria} type="button" className="pin-key" aria-label={aria} onClick={action}
      style={{
        width: 56, height: 48, borderRadius: 12, border: '1px solid var(--border)',
        background: 'var(--surface)', color: 'var(--text)', fontSize: 18, cursor: 'pointer',
      }}>
      {label}
    </button>
  )

  return (
    <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 14 }}>
      <div key={shakeKey} aria-hidden className={`pin-dots${error ? ' shake' : ''}`} style={{ display: 'flex', gap: 8, minHeight: 12 }}>
        {pin.split('').map((_, i) => (
          <span key={i} className="pin-dot" style={{ width: 11, height: 11, borderRadius: '50%', background: 'var(--accent)' }} />
        ))}
        {pin.length === 0 && <span style={{ width: 11, height: 11, borderRadius: '50%', border: '1.5px solid var(--muted)' }} />}
      </div>
      {error && <div style={{ color: 'var(--danger, #c0392b)', fontSize: 13 }}>{error}</div>}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 56px)', gap: 8 }}>
        {['1', '2', '3', '4', '5', '6', '7', '8', '9'].map((d) =>
          key(d, () => setPin((p) => (p.length < 8 ? p + d : p)), `digit ${d}`))}
        {key('⌫', () => setPin((p) => p.slice(0, -1)), 'backspace')}
        {key('0', () => setPin((p) => (p.length < 8 ? p + '0' : p)), 'digit 0')}
        <button type="button" className="pin-key" aria-label={t('pin.unlock')} disabled={pin.length < 4 || busy}
          onClick={() => void submit(pin)}
          style={{
            width: 56, height: 48, borderRadius: 12, border: 'none',
            background: 'var(--accent)', color: 'var(--on-accent, #fff)', fontSize: 14,
            cursor: pin.length < 4 ? 'default' : 'pointer', opacity: pin.length < 4 ? 0.5 : 1,
          }}>
          {t('pin.unlock')}
        </button>
      </div>
    </div>
  )
}

function PadCard({ scope, title }: { scope: PrivacyScope; title: string }) {
  const { t } = useT()
  const [error, setError] = useState('')
  const [errorNonce, setErrorNonce] = useState(0)
  return (
    <div style={{
      height: '100%', display: 'flex', flexDirection: 'column', alignItems: 'center',
      justifyContent: 'center', gap: 10, padding: 24, textAlign: 'center',
    }}>
      <Icon name="lock" size={30} />
      <div style={{ fontWeight: 600, fontSize: 16 }}>{title}</div>
      <div style={{ color: 'var(--muted)', fontSize: 13 }}>{t('pin.enter')}</div>
      <PinPad error={error} errorNonce={errorNonce} onSubmit={async (pin) => {
        const r = await verifyPin(scope, pin)
        if (!r.ok) {
          setError(r.throttled ? t('pin.tooMany') : t('pin.wrong'))
          setErrorNonce((n) => n + 1)
        }
      }} />
    </div>
  )
}

export function PinGate({ scope, children }: { scope: PrivacyScope; children: ReactNode }) {
  const { t } = useT()
  const status = usePrivacyStatus()
  if (status === null) return <div className="app-pad" style={{ color: 'var(--muted)' }}>...</div>
  if (isLocked(status, scope)) return <PadCard scope={scope} title={t('pin.title')} />
  return <>{children}</>
}

export function AppGate() {
  const { t } = useT()
  const status = usePrivacyStatus()
  if (!isLocked(status, 'app')) return null
  return (
    <div style={{
      position: 'fixed', inset: 0, zIndex: 2000, background: 'var(--bg-solid)',
      display: 'flex', alignItems: 'center', justifyContent: 'center',
    }}>
      <div style={{ width: 320, maxWidth: '92vw', height: 'auto' }}>
        <PadCard scope="app" title={t('pin.appTitle')} />
      </div>
    </div>
  )
}
