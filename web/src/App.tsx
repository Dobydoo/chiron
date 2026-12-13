import { useCallback, useEffect, useState } from 'react'
import { getAuthStatus, getSetupStatus, isFirstUser } from './api'
import { useT } from './i18n'
import { usePrefersReducedMotion } from './ui'
import { LoginScreen, SetupScreen } from './screens'
import { Shell } from './wm'
import { prefetchApps } from './apps'
import centaurRun from './assets/centaur-run-200.webp'
import centaurStill from './assets/centaur-still.png'
import { useDeviceAccentTheme, useLogoVariant } from './logoAssets'

type Gate = 'loading' | 'setup' | 'login' | 'shell'

export default function App() {
  const { t } = useT()
  const reducedMotion = usePrefersReducedMotion()
  // The boot centaur follows the accent theme too (loading included,
  // per the user's requirement); the bundled original shows until
  // the themed variant arrives.
  const accentTheme = useDeviceAccentTheme()
  const bootRun = useLogoVariant(accentTheme, 'run200', centaurRun)
  const bootStill = useLogoVariant(accentTheme, 'still', centaurStill)
  const [gate, setGate] = useState<Gate>('loading')
  const [username, setUsername] = useState('')
  const [isAdmin, setIsAdmin] = useState(false)

  const refresh = useCallback(async () => {
    // A failed request here is usually a tunnel/network blip, not a
    // logged-out session: retry a few times with backoff before
    // falling back to the login screen, so a momentary drop does not
    // bounce a signed-in user out of the shell.
    for (let attempt = 0; ; attempt++) {
      try {
        const setup = await getSetupStatus().catch(() => null)
        const first = setup ? setup.setup_needed : await isFirstUser()
        if (first) { setGate('setup'); return }
        const st = await getAuthStatus()
        if (st.authenticated) {
          setUsername(st.username ?? '')
          setIsAdmin(Boolean(st.is_admin))
          setGate('shell')
        } else {
          setGate('login')
        }
        return
      } catch {
        if (attempt >= 3) { setGate('login'); return }
        await new Promise((r) => setTimeout(r, 600 * (attempt + 1)))
      }
    }
  }, [])

  // Once the shell is up, warm the lazy-app chunks while idle so the
  // first open of Library/Calendar/etc. is instant (see apps.tsx).
  useEffect(() => { if (gate === 'shell') prefetchApps() }, [gate])

  useEffect(() => { void refresh() }, [refresh])

  if (gate === 'loading') {
    return (
      <div className="auth-wrap">
        <div className="boot-splash">
          <img className="boot-centaur" src={reducedMotion ? bootStill : bootRun} alt="" aria-hidden="true" />
          <p style={{ color: 'var(--muted)', textAlign: 'center', margin: 0 }}>{t('app.loading')}</p>
        </div>
      </div>
    )
  }
  if (gate === 'setup') return <SetupScreen onDone={refresh} />
  if (gate === 'login') return <LoginScreen onDone={refresh} />
  return <Shell username={username} isAdmin={isAdmin} onLogout={refresh} />
}
