import { useEffect, useState } from 'react'
import { completeSetup, detectHermes, getOpenRegister, login, registerAccount, saveHermesChoice, setTelemetry, testSetupProvider, type HermesDetect } from './api'
import { TelemetryExplainer } from './telemetry'
import { useLang, useT, type Lang } from './i18n'
import { Dropdown, PasswordStrength, passwordOk } from './ui'
import { Icon } from './icons'
import chironLogo from './assets/chiron-logo.png'
import { useDeviceAccentTheme, useLogoVariant } from './logoAssets'

function BrandLogo({ height = 76 }: { height?: number }) {

  // surface (device prefs are the source on the auth screens).
  const logoUrl = useLogoVariant(useDeviceAccentTheme(), 'logo', chironLogo)
  return (
    <div style={{ textAlign: 'center', marginBottom: 14 }}>
      <img src={logoUrl} alt="Chiron" style={{ height, width: 'auto', maxWidth: '100%', display: 'block', margin: '0 auto' }} />
    </div>
  )
}

type TestState =
  | { kind: 'idle' }
  | { kind: 'testing' }
  | { kind: 'ok'; count: number; models: string[]; listed: boolean | null }
  | { kind: 'fail'; msg: string }

const SETUP_STEPS = 5

export function SetupScreen({ onDone }: { onDone: () => void }) {
  const { t } = useT()
  const [lang, setLang] = useLang()
  const [step, setStep] = useState(1)

  const [name, setName] = useState('')
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [confirm, setConfirm] = useState('')

  const [baseUrl, setBaseUrl] = useState('https://api.openai.com/v1')
  const [apiKey, setApiKey] = useState('')
  const [model, setModel] = useState('')
  const [test, setTest] = useState<TestState>({ kind: 'idle' })
  const [err, setErr] = useState('')
  const [busy, setBusy] = useState(false)

  const [telemetryOn, setTelemetryOn] = useState(true)

  const [hermes, setHermes] = useState<HermesDetect | null>(null)
  const [connectHermes, setConnectHermes] = useState(true)

  const goAccount = (e: React.FormEvent) => {
    e.preventDefault()
    setErr('')
    if (!username.trim()) { setErr(t('screens.setup.errUsername')); document.getElementById('su-username')?.focus(); return }
    if (!/^[a-z][a-z0-9_]{2,23}$/.test(username.trim().toLowerCase())) { setErr(t('screens.setup.errUsernameRule')); document.getElementById('su-username')?.focus(); return }
    if (!passwordOk(password)) { setErr(t('screens.setup.errShort')); document.getElementById('su-password')?.focus(); return }
    if (password !== confirm) { setErr(t('screens.setup.errMismatch')); document.getElementById('su-confirm')?.focus(); return }
    setStep(3)
  }

  const runTest = async () => {
    setTest({ kind: 'testing' })
    try {
      const r = await testSetupProvider(baseUrl.trim(), apiKey.trim(), model.trim())
      if (r.ok) {
        setTest({
          kind: 'ok',
          count: r.model_count ?? (r.models?.length ?? 0),
          models: r.models ?? [],
          listed: typeof r.model_listed === 'boolean' ? r.model_listed : null,
        })
      } else {
        setTest({ kind: 'fail', msg: r.error || t('screens.setup.testFailPrefix') })
      }
    } catch (ex) {
      setTest({ kind: 'fail', msg: ex instanceof Error ? ex.message : t('screens.setup.testFailPrefix') })
    }
  }

  const finishSetup = async (e: React.FormEvent) => {
    e.preventDefault()
    setErr('')
    setTest({ kind: 'idle' })
    if (!baseUrl.trim()) { setErr(t('screens.setup.errBaseUrl')); return }
    if (!model.trim()) { setErr(t('screens.setup.errModel')); return }
    setBusy(true)
    try {
      await completeSetup({
        name: name.trim(),
        username: username.trim(),
        password,
        baseUrl: baseUrl.trim(),
        apiKey: apiKey.trim(),
        model: model.trim(),
      })
      const h = await detectHermes().catch(() => null)
      setHermes(h)
      setStep(4)
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : t('screens.setup.createFail'))
    } finally { setBusy(false) }
  }

  const skipProvider = async () => {
    setErr('')
    setTest({ kind: 'idle' })
    setBusy(true)
    try {
      await completeSetup({
        name: name.trim(),
        username: username.trim(),
        password,
        baseUrl: '',
        apiKey: '',
        model: '',
      })
      const h = await detectHermes().catch(() => null)
      setHermes(h)
      setStep(4)
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : t('screens.setup.createFail'))
    } finally { setBusy(false) }
  }

  const finish = async () => {
    if (hermes?.detected) await saveHermesChoice(connectHermes)
    onDone()
  }

  return (
    <div className="auth-wrap">
      <div className="auth-card setup-card" style={{ position: 'relative' }}>
        <div style={{ position: 'absolute', top: 12, right: 12 }}>
          <Dropdown portal minWidth={180} value={lang} title="Language"
            options={[
              { value: 'en', label: 'English' },
              { value: 'id', label: 'Bahasa Indonesia' },
            ]}
            onChange={(v) => setLang(v as Lang)}
            trigger={(
              <span style={{
                display: 'inline-flex', alignItems: 'center', gap: 4, padding: '4px 9px',
                border: '1px solid var(--border)', borderRadius: 999, background: 'var(--surface)',
                color: 'var(--ink)', fontSize: 12.5, fontWeight: 700, letterSpacing: '0.04em',
              }}>
                {lang.toUpperCase()}
                <Icon name="chevron-down" size={13} style={{ color: 'var(--muted)' }} />
              </span>
            )} />
        </div>
        <BrandLogo />
        <div className="setup-steps" aria-hidden="true">
          {Array.from({ length: SETUP_STEPS }, (_, i) => (
            <span key={i} className={`setup-dot${step === i + 1 ? ' on' : ''}${step > i + 1 ? ' done' : ''}`} />
          ))}
          <span className="setup-step-label">{t('screens.setup.stepOf', { step, total: SETUP_STEPS })}</span>
        </div>
        {step === 1 && (
          <div className="setup-step" key="welcome">
            <h1>{t('screens.setup.title')}</h1>
            <p className="sub">{t('screens.setup.welcomeBody')}</p>
            <button className="btn-primary" onClick={() => setStep(2)} autoFocus>{t('screens.setup.startBtn')}</button>
          </div>
        )}
        {step === 2 && (
          <div className="setup-step" key="account">
            <h1>{t('screens.setup.accountTitle')}</h1>
            <p className="sub">{t('screens.setup.sub')}</p>
            <form className="setup-form" onSubmit={goAccount}>
              <div className="field">
                <label>{t('screens.setup.name')} <span style={{ color: 'var(--muted)', fontWeight: 400 }}>({t('screens.setup.optional')})</span></label>
                <input value={name} onChange={(e) => setName(e.target.value)} autoFocus autoComplete="name" />
                <p className="hint">{t('screens.setup.nameHint')}</p>
              </div>
              <div className="field">
                <label>{t('screens.username')} <span className="req-mark">*</span></label>
                <input id="su-username" value={username} onChange={(e) => setUsername(e.target.value)} autoComplete="username" />
                <p className="hint">{t('screens.setup.usernameHint')}</p>
              </div>
              <div className="field">
                <label>{t('screens.password')} <span className="req-mark">*</span></label>
                <input id="su-password" type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="new-password" />
                {password
                  ? <PasswordStrength value={password} />
                  : <p className="hint">{t('screens.setup.passwordHint')}</p>}
              </div>
              <div className="field">
                <label>{t('screens.confirm')} <span className="req-mark">*</span></label>
                <input id="su-confirm" type="password" value={confirm} onChange={(e) => setConfirm(e.target.value)} autoComplete="new-password" />
                <p className="hint">{t('screens.setup.confirmHint')}</p>
              </div>
              <div className="setup-nav">
                <button type="button" className="btn-ghost" onClick={() => setStep(1)}>{t('screens.setup.backBtn')}</button>
                <button className="btn-primary" type="submit">{t('screens.setup.nextBtn')}</button>
              </div>
              {err && <p className="err">{err}</p>}
            </form>
          </div>
        )}
        {step === 3 && (
          <div className="setup-step" key="provider">
            <h1>{t('screens.setup.providerTitle')}</h1>
            <p className="sub">{t('screens.setup.providerSub')}</p>
            <form className="setup-form" onSubmit={finishSetup}>
              <div className="field">
                <label>{t('screens.setup.baseUrl')} <span className="req-mark">*</span></label>
                <input value={baseUrl} onChange={(e) => { setBaseUrl(e.target.value); setTest({ kind: 'idle' }) }} autoFocus inputMode="url" autoComplete="url" placeholder="https://api.openai.com/v1" />
                <p className="hint">{t('screens.setup.baseUrlHint')}</p>
              </div>
              <div className="field">
                <label>{t('screens.setup.apiKey')} <span style={{ color: 'var(--muted)', fontWeight: 400 }}>({t('screens.setup.optional')})</span></label>
                <input type="password" value={apiKey} onChange={(e) => { setApiKey(e.target.value); setTest({ kind: 'idle' }) }} autoComplete="off" />
                <p className="hint">{t('screens.setup.apiKeyHint')}</p>
              </div>
              <div className="field">
                <label>{t('screens.setup.model')} <span className="req-mark">*</span></label>
                <input value={model} onChange={(e) => setModel(e.target.value)} autoComplete="off" placeholder="gpt-4o-mini" list="setup-provider-models" />
                {test.kind === 'ok' && test.models.length > 0 && (
                  <datalist id="setup-provider-models">
                    {test.models.map((m) => <option key={m} value={m} />)}
                  </datalist>
                )}
                <p className="hint">{t('screens.setup.modelHint')}</p>
              </div>
              <div className="field setup-test-field">
                <label>{t('screens.setup.testLabel')}</label>
                <button type="button" className="btn-ghost" disabled={test.kind === 'testing'} onClick={runTest}>
                  {test.kind === 'testing' ? t('screens.setup.testing') : t('screens.setup.testBtn')}
                </button>
                <p className="hint">{t('screens.setup.testHint')}</p>
              </div>
              {test.kind === 'ok' && (
                <p className="ok-msg">
                  {test.count > 0 ? t('screens.setup.testOk', { count: test.count }) : t('screens.setup.testOkPlain')}
                  {test.listed === false && <> {t('screens.setup.testModelMissing')}</>}
                </p>
              )}
              {test.kind === 'fail' && <p className="err">{test.msg}</p>}
              <div className="setup-nav" style={{ marginTop: 16 }}>
                <button type="button" className="btn-ghost" onClick={() => setStep(2)}>{t('screens.setup.backBtn')}</button>
                <button className="btn-primary" type="submit" disabled={busy}>{busy ? t('screens.setup.finishing') : t('screens.setup.finishBtn')}</button>
              </div>
              <button type="button" className="setup-skip" disabled={busy} onClick={skipProvider}>{t('screens.setup.skipBtn')}</button>
              {err && <p className="err">{err}</p>}
            </form>
          </div>
        )}
        {step === 4 && (
          <div className="setup-step" key="telemetry">
            <h1>{t('screens.setup.telemetryTitle')}</h1>
            <p className="sub">{t('screens.setup.telemetrySub')}</p>
            <TelemetryExplainer />
            <label className="telemetry-check-row">
              <input type="checkbox" checked={telemetryOn}
                onChange={(e) => setTelemetryOn(e.target.checked)} />
              <span>{t('telemetry.toggle')}</span>
            </label>
            <p className="telemetry-status">{telemetryOn ? t('telemetry.on') : t('telemetry.off')}</p>
            <div className="setup-nav">
              <button className="btn-primary" autoFocus onClick={async () => {

                if (telemetryOn) await setTelemetry(true).catch(() => undefined)
                setStep(5)
              }}>{t('screens.setup.nextBtn')}</button>
            </div>
          </div>
        )}
        {step === 5 && (
          <div className="setup-step" key="done">
            <h1>{t('screens.setup.doneTitle')}</h1>
            <p className="sub">{t('screens.setup.doneSub')}</p>
            {hermes?.detected ? (
              <div className="note-box">
                <b>{t('screens.setup.hermesDetected')}</b> ({hermes.path}). {t('screens.setup.hermesBody')}
                <label style={{ display: 'flex', gap: 8, marginTop: 10, alignItems: 'center' }}>
                  <input type="checkbox" checked={connectHermes} onChange={(e) => setConnectHermes(e.target.checked)} />
                  {t('screens.setup.hermesConnect')}
                </label>
              </div>
            ) : (
              <div className="note-box">
                {t('screens.setup.hermesMissing')}
              </div>
            )}
            <button className="btn-primary" onClick={finish} autoFocus>{t('screens.setup.enterBtn')}</button>
          </div>
        )}
      </div>
    </div>
  )
}

export function LoginScreen({ onDone }: { onDone: () => void }) {
  const { t } = useT()
  const [mode, setMode] = useState<'login' | 'register'>('login')
  const [openRegister, setOpenRegister] = useState(false)
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [confirm, setConfirm] = useState('')
  const [err, setErr] = useState('')
  const [busy, setBusy] = useState(false)

  useEffect(() => { void getOpenRegister().then(setOpenRegister) }, [])

  const switchMode = (next: 'login' | 'register') => {
    setMode(next); setErr(''); setPassword(''); setConfirm('')
  }

  const submit = async (e: React.FormEvent) => {
    e.preventDefault()
    setErr('')
    if (mode === 'register') {
      if (!/^[a-z][a-z0-9_]{2,23}$/.test(username.trim().toLowerCase())) { setErr(t('screens.setup.errUsernameRule')); return }
      if (!passwordOk(password)) { setErr(t('screens.setup.errShort')); return }
      if (password !== confirm) { setErr(t('screens.setup.errMismatch')); return }
    } else if (!username.trim() || !password) { setErr(t('screens.login.errEmpty')); return }
    setBusy(true)
    try {
      if (mode === 'register') await registerAccount(username.trim().toLowerCase(), password)
      await login(username.trim(), password)
      onDone()
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : t(mode === 'register' ? 'screens.register.fail' : 'screens.login.fail'))
    } finally { setBusy(false) }
  }

  return (
    <div className="auth-wrap">
      <div className="auth-card">
        <BrandLogo height={100} />
        <div className="setup-step" key={mode}>
          {mode === 'register' && <h1>{t('screens.register.title')}</h1>}
          <p className="sub">{t(mode === 'register' ? 'screens.register.sub' : openRegister ? 'screens.login.subOpen' : 'screens.login.sub')}</p>
          <form onSubmit={submit}>
            <div className="field">
              <label>{t('screens.username')}</label>
              <input value={username} onChange={(e) => setUsername(e.target.value)} autoFocus autoComplete="username" />
              {mode === 'register' && <p className="hint">{t('screens.setup.usernameHint')}</p>}
            </div>
            <div className="field">
              <label>{t('screens.password')}</label>
              <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete={mode === 'register' ? 'new-password' : 'current-password'} />
              {mode === 'register' && (password
                ? <PasswordStrength value={password} />
                : <p className="hint">{t('screens.setup.passwordHint')}</p>)}
            </div>
            {mode === 'register' && (
              <div className="field">
                <label>{t('screens.confirm')}</label>
                <input type="password" value={confirm} onChange={(e) => setConfirm(e.target.value)} autoComplete="new-password" />
                <p className="hint">{t('screens.setup.confirmHint')}</p>
              </div>
            )}
            <button className="btn-primary" disabled={busy}>
              {busy
                ? t(mode === 'register' ? 'screens.register.creating' : 'screens.login.signingIn')
                : t(mode === 'register' ? 'screens.login.createAccount' : 'screens.login.signIn')}
            </button>
            {err && <p className="err">{err}</p>}
          </form>
          {openRegister && (
            <p className="auth-switch">
              {t(mode === 'register' ? 'screens.login.haveAccount' : 'screens.login.noAccount')}{' '}
              <button type="button" className="auth-switch-btn" onClick={() => switchMode(mode === 'register' ? 'login' : 'register')}>
                {t(mode === 'register' ? 'screens.login.backToSignIn' : 'screens.login.createAccount')}
              </button>
            </p>
          )}
        </div>
      </div>
    </div>
  )
}
