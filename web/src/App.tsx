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

  const accentTheme = useDeviceAccentTheme()
  const bootRun = useLogoVariant(accentTheme, 'run200', centaurRun)
  const bootStill = useLogoVariant(accentTheme, 'still', centaurStill)
  const [gate, setGate] = useState<Gate>('loading')
  const [username, setUsername] = useState('')
  const [isAdmin, setIsAdmin] = useState(false)

  const refresh = useCallback(async () => {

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
