import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import {
  cleanupSeedData, clearStorageCache, createSeedData, createUser, deleteUser, getAuthStatus, getProfile, getSeedStatus, getStorageMigration, getStorageStats, listUsers, namaTampil,
  renameOwnUsername, storageConfigClear, storageConfigInfo, storageConfigSave, storageConfigTest,
  renameUser, resetUserPassword, runStorageBackup, setOwnDisplayName, setUserDisplayName, setUserRole, startStorageMigration,
  type StorageConfigInfo, type ProfileInfo, type SeedStatus, type StorageMigrationInfo, type StorageStats,
} from './api'
import {
  fireTestNotification, getNotifSound, previewNotifSound, setNotifSound, toast, NOTIF_SOUND_IDS, type NotifSoundId,
} from './notify'
import { Icon, type IconName } from './icons'
import { ACCENT_THEMES, Dialog, Dropdown, PasswordStrength, passwordOk, useTheme, useUiPrefs, type UiAccentTheme, type UiClockFormat, type UiFont, type UiFontSize, type UiSize } from './ui'
import { useT, type StringKey, type TFunc } from './i18n'
import {
  fetchPrivacyStatus, isLocked, lockNow, privacyChanged, setAutoLock, usePrivacyStatus, verifyPin, type AutoLock, type PrivacyScope, type PrivacyStatus,
} from './privacy'
import { PinPad } from './pinpad'
import {
  activateEmailAccount, disconnectEmailAccount, EmailAccountForm, getEmailAccounts, getOAuthConfig, hasContactsScope, OAuthButtons, oauthStartUrl, patchEmailSyncPrefs, ProviderLogo, saveOAuthConfig, syncEmailAccountNow, type EmailAccount, type OAuthClientConfig,
} from './emailAccount'
import { relTime } from './wm'
import { discardTelemetryCrash, getOpenRegister, getTelemetry, sendTelemetryCrash, setOpenRegister, setTelemetry, type TelemetryState } from './api'
import { TelemetryExplainer, TelemetryToggle } from './telemetry'
import chironIcon from './assets/chiron-icon.png'
import { MemoryGraph } from './memoryGraph'
import { useDeviceAccentTheme, useLogoVariant } from './logoAssets'
import { APP_BUILD_HASH, APP_VERSION, APP_VERSION_LABEL } from './version'
import { UpdateDialog, UpdatePanel } from './update'
import { checkUpdate } from './api'

// connection, user administration, password, Hermes memory sync, about.

interface Catalog {
  version: number
  connections: Array<Record<string, unknown>>
  services: Record<string, {
    active_profile_id: string | null
    active_model_id: string | null
    profiles: Array<Record<string, unknown>>
  }>
}

const CONN_ID = 'conn-custom'
const PROF_ID = 'prof-custom'

function Section({ icon, title, children }: { icon: IconName; title: string; children: ReactNode }) {
  return (
    <section className="settings-card">
      <div className="settings-card-head">
        <span className="sc-ico"><Icon name={icon} size={17} /></span>
        <h2>{title}</h2>
      </div>
      {children}
    </section>
  )
}

// password), Tampilan (appearance), Koneksi (AI connection,

// window's "Hubungkan di Settings" button, the OAuth return)

type SettingsGroup = 'akun' | 'tampilan' | 'koneksi' | 'email' | 'memori' | 'storage' | 'pengguna' | 'alatuji' | 'tentang'

const SETTINGS_GROUPS: Array<{ id: SettingsGroup; icon: IconName; adminOnly?: boolean }> = [
  { id: 'akun', icon: 'user' },
  { id: 'tampilan', icon: 'palette' },
  { id: 'koneksi', icon: 'plug' },
  { id: 'email', icon: 'mail' },
  { id: 'memori', icon: 'brain' },
  { id: 'storage', icon: 'archive', adminOnly: true },
  { id: 'pengguna', icon: 'users', adminOnly: true },
  { id: 'alatuji', icon: 'flask-conical', adminOnly: true },
  { id: 'tentang', icon: 'info' },
]

function groupLabel(t: TFunc, id: SettingsGroup, isAdmin = true): string {
  const map: Record<SettingsGroup, string> = {
    akun: t('settings.group.akun'), tampilan: t('settings.group.tampilan'),

    koneksi: isAdmin ? t('settings.group.koneksi') : t('settings.group.ai'),
    email: t('settings.group.email'),
    memori: t('settings.group.memori'),
    storage: t('settings.group.storage'),
    pengguna: t('settings.group.pengguna'),
    alatuji: t('settings.group.alatuji'),
    tentang: t('settings.group.tentang'),
  }
  return map[id]
}

export function SettingsApp() {
  const { t } = useT()
  const [group, setGroup] = useState<SettingsGroup>('akun')
  // Auth status is fetched ONCE here and shared: it drives both the

  const [auth, setAuth] = useState<{ isAdmin: boolean; me: string } | null>(null)

  useEffect(() => {
    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const attempt = async (n: number) => {
      try {
        const st = await getAuthStatus()
        if (!cancelled) setAuth({ isAdmin: st.is_admin, me: st.username ?? '' })
      } catch {

        if (!cancelled && n < 3) timer = setTimeout(() => void attempt(n + 1), 1500 * (n + 1))
      }
    }
    void attempt(0)
    return () => { cancelled = true; if (timer) clearTimeout(timer) }
  }, [])

  useEffect(() => {
    const onGoto = (e: Event) => {
      if ((e as CustomEvent<string>).detail === 'email') setGroup('email')
    }
    window.addEventListener('chiron-settings-goto', onGoto)
    const w = window as unknown as { __chironPendingSettingsSection?: string }
    if (w.__chironPendingSettingsSection === 'email') setGroup('email')
    return () => window.removeEventListener('chiron-settings-goto', onGoto)
  }, [])

  const visibleGroups = SETTINGS_GROUPS.filter((g) => !g.adminOnly || auth?.isAdmin)
  const active = visibleGroups.some((g) => g.id === group) ? group : 'akun'

  return (
    <div className="app-pad settings-root">
      <div className="settings-shell">
        <nav className="settings-rail" aria-label={t('settings.railLabel')}>
          {visibleGroups.map((g) => (
            <button key={g.id} type="button"
              className={`settings-rail-item${active === g.id ? ' active' : ''}`}
              aria-current={active === g.id ? 'true' : undefined}
              title={groupLabel(t, g.id, auth?.isAdmin ?? true)}
              onClick={() => setGroup(g.id)}>
              <Icon name={g.id === 'koneksi' && auth && !auth.isAdmin ? 'sparkle' : g.icon} size={16} />
              <span>{groupLabel(t, g.id, auth?.isAdmin ?? true)}</span>
            </button>
          ))}
        </nav>
        <div className="settings-main" key={active}>
          {active === 'akun' && (
            <>
              <ProfilePanel />
              <PasswordPanel />
              <PrivacyPanel />
            </>
          )}
          {active === 'tampilan' && <AppearancePanel me={auth?.me ?? ''} />}
          {active === 'koneksi' && (
            <>
              {auth?.isAdmin && <DesktopConnectionPanel />}
              {auth?.isAdmin && <ConnectionPanel />}
              {auth?.isAdmin && <ChatGPTPanel />}
              <PersonalityPanel />
              <AIPrefsPanel onOpenMemory={() => setGroup('memori')} />
              <StoragePanel />
            </>
          )}
          {active === 'email' && <EmailPanel />}
          {active === 'memori' && (
            <>
              <MemoryPanel />
              {auth?.isAdmin && <HermesPanel />}
            </>
          )}
          {active === 'storage' && <StorageUsagePanel />}
          {active === 'pengguna' && auth && <UsersPanel isAdmin={auth.isAdmin} me={auth.me} />}
          {active === 'alatuji' && auth && <TestToolsPanel me={auth.me} />}
          {active === 'tentang' && (
            <>
              {auth?.isAdmin && <TelemetryPanel />}
              <TourCard />
              <AboutCard isAdmin={!!auth?.isAdmin} />
              {auth?.isAdmin && <UpdateCard />}
              <LegalCard />
            </>
          )}
        </div>
      </div>
    </div>
  )
}

function TestToolsPanel({ me }: { me: string }) {
  const { t } = useT()
  const [status, setStatus] = useState<SeedStatus | null>(null)
  const [busy, setBusy] = useState<'create' | 'cleanup' | null>(null)
  const [confirmClean, setConfirmClean] = useState(false)
  const [sound, setSound] = useState<NotifSoundId>(() => getNotifSound(me || 'admin'))

  const refresh = useCallback(async () => {
    try { setStatus(await getSeedStatus()) } catch { setStatus({ exists: false }) }
  }, [])
  useEffect(() => { void refresh() }, [refresh])
  useEffect(() => { setSound(getNotifSound(me || 'admin')) }, [me])

  const create = async () => {
    setBusy('create')
    try {
      const st = await createSeedData(Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC')
      setStatus(st)
      toast({ kind: 'success', body: t('seed.createdToast') })
      window.dispatchEvent(new CustomEvent('chiron-library-changed'))
      window.dispatchEvent(new CustomEvent('chiron-calendar-changed'))
    } catch {
      toast({ kind: 'error', body: t('seed.failed') })
    } finally { setBusy(null) }
  }

  const cleanup = async () => {
    setBusy('cleanup')
    try {
      await cleanupSeedData()
      setConfirmClean(false)
      await refresh()
      toast({ kind: 'success', body: t('seed.cleanedToast') })
      window.dispatchEvent(new CustomEvent('chiron-library-changed'))
      window.dispatchEvent(new CustomEvent('chiron-calendar-changed'))
    } catch {
      toast({ kind: 'error', body: t('seed.failed') })
    } finally { setBusy(null) }
  }

  const pickSound = (id: NotifSoundId) => {
    setSound(id)
    setNotifSound(me || 'admin', id)
  }

  const c = status?.counts
  return (
    <>
      <Section icon="sparkle" title={t('seed.title')}>
        <p className="settings-hint">{t('seed.desc')}</p>
        <p className="settings-hint">{t('seed.excluded')}</p>
        <p className="settings-hint" role="status">
          {status == null ? '' : status.exists && c
            ? t('seed.exists', {
                library: c.library, calendar: c.calendar, notes: c.notes,
                tasks: c.tasks, facts: c.memory_facts, chat: c.chat,
              })
            : t('seed.none')}
        </p>
        {status?.exists && <p className="settings-hint">{t('seed.taskGenerating')}</p>}
        <div className="settings-actions">
          <button type="button" className="btn-primary" disabled={busy != null || status?.exists}
            onClick={() => { void create() }}>
            {busy === 'create' ? t('seed.creating') : t('seed.create')}
          </button>
          <button type="button" className="btn-danger" disabled={busy != null || !status?.exists}
            onClick={() => setConfirmClean(true)}>
            {busy === 'cleanup' ? t('seed.cleaning') : t('seed.cleanup')}
          </button>
        </div>
      </Section>

      <Section icon="volume-2" title={t('sound.title')}>
        <p className="settings-hint">{t('sound.desc')}</p>
        <div className="sound-list" role="radiogroup" aria-label={t('sound.title')}>
          {NOTIF_SOUND_IDS.map((id) => (
            <div key={id} className={`sound-row${sound === id ? ' active' : ''}`}>
              <button type="button" className="sound-pick" role="radio" aria-checked={sound === id}
                onClick={() => pickSound(id)}>
                <span className={`sound-dot${sound === id ? ' on' : ''}`} aria-hidden="true" />
                <span>{t(`sound.${id}` as StringKey)}</span>
              </button>
              {id !== 'none' && (
                <button type="button" className="btn-ghost sound-preview"
                  onClick={() => previewNotifSound(id)}>
                  <Icon name="play" size={13} /> {t('sound.preview')}
                </button>
              )}
            </div>
          ))}
        </div>
      </Section>

      <Section icon="bell" title={t('testNotif.title')}>
        <p className="settings-hint">{t('testNotif.desc')}</p>
        <div className="settings-actions">
          <button type="button" className="btn-primary"
            onClick={() => fireTestNotification(t('testNotif.toastTitle'), t('testNotif.toastBody'))}>
            {t('testNotif.button')}
          </button>
        </div>
      </Section>

      {confirmClean && (
        <Dialog title={t('seed.confirmTitle')} danger busy={busy === 'cleanup'}
          confirmLabel={t('seed.cleanup')}
          onConfirm={() => { void cleanup() }} onCancel={() => setConfirmClean(false)}>
          <p style={{ margin: 0 }}>{t('seed.confirmBody')}</p>
        </Dialog>
      )}
    </>
  )
}

const ROLE_VALUES = ['admin', 'user', 'teacher', 'student']

function roleLabel(t: TFunc, role: string): string {
  const map: Record<string, string> = {
    admin: t('role.admin'), user: t('role.user'),
    teacher: t('role.teacher'), student: t('role.student'),
  }
  return map[role] ?? role
}

function roleOptions(t: TFunc) {
  return ROLE_VALUES.map((v) => ({ value: v, label: roleLabel(t, v) }))
}

function ProfilePanel() {
  const { t, locale } = useT()
  const [prof, setProf] = useState<ProfileInfo | null>(null)
  const [profErr, setProfErr] = useState('')
  const [dlg, setDlg] = useState(false)
  const [newName, setNewName] = useState('')
  const [dlgErr, setDlgErr] = useState('')
  const [dispDlg, setDispDlg] = useState(false)
  const [dispVal, setDispVal] = useState('')
  const [dispErr, setDispErr] = useState('')
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState('')
  const loadProf = useCallback(async () => {
    try {
      setProf(await getProfile())
      setProfErr('')
    } catch (ex) {
      setProfErr(ex instanceof Error ? ex.message : t('settings.profile.loadFail'))
    }
  }, [])
  useEffect(() => { void loadProf() }, [loadProf])

  const saveDisplayName = async () => {
    if (!prof) return
    setBusy(true); setDispErr(''); setMsg('')
    try {
      const updated = await setOwnDisplayName(dispVal.trim())
      setProf(updated)
      setDispDlg(false)
      setMsg(updated.display_name
        ? t('settings.profile.msgNameSet', { name: updated.display_name })
        : t('settings.profile.msgNameCleared'))
    } catch (ex) {
      setDispErr(ex instanceof Error ? ex.message : t('settings.profile.errName'))
    } finally { setBusy(false) }
  }

  const saveRename = async () => {
    const v = newName.trim()
    if (!prof || !v) return
    if (v === prof.username) { setDlg(false); return }
    setBusy(true); setDlgErr(''); setMsg('')
    try {
      const updated = await renameOwnUsername(v)
      setProf(updated)
      setDlg(false)
      setMsg(t('settings.profile.msgRenamed', { name: updated.username }))
    } catch (ex) {
      setDlgErr(ex instanceof Error ? ex.message : t('settings.profile.errUsername'))
    } finally { setBusy(false) }
  }

  return (
    <Section icon="user" title={t('settings.profile.title')}>
      {prof ? (
        <div>
          <div className="kv-row"><span className="k">{t('settings.profile.name')}</span><span className="v">{namaTampil(prof)}</span></div>
          <div className="kv-row"><span className="k">{t('settings.profile.username')}</span><span className="v">{prof.username} <span style={{ color: 'var(--muted)', fontSize: 12 }}>{t('settings.profile.usernameNote')}</span></span></div>
          <div className="kv-row"><span className="k">{t('settings.profile.role')}</span><span className="v">{roleLabel(t, prof.role)}</span></div>
          <div className="kv-row"><span className="k">{t('settings.profile.created')}</span><span className="v">{prof.created_at ? new Date(prof.created_at).toLocaleDateString(locale, { day: 'numeric', month: 'long', year: 'numeric' }) : '-'}</span></div>
          <div className="kv-row"><span className="k">{t('settings.profile.status')}</span><span className="v">{prof.disabled ? t('settings.profile.disabled') : t('settings.profile.active')}</span></div>
          <p className="desc" style={{ margin: '12px 0 0' }}>
            {t('settings.profile.desc')}
          </p>
          <div style={{ marginTop: 10, display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <button type="button" className="btn-ghost small"
              onClick={() => { setDispVal(prof.display_name ?? ''); setDispErr(''); setDispDlg(true) }}>
              <Icon name="square-pen" size={13} /> {t('settings.profile.changeName')}
            </button>
            <button type="button" className="btn-ghost small"
              onClick={() => { setNewName(prof.username); setDlgErr(''); setDlg(true) }}>
              <Icon name="square-pen" size={13} /> {t('settings.profile.changeUsername')}
            </button>
          </div>
          {msg && <p className="ok-msg">{msg}</p>}
        </div>
      ) : profErr ? (
        <div>
          <p className="err" style={{ margin: '0 0 6px' }}>{t('settings.profile.loadErr')}{profErr}</p>
          <button type="button" className="btn-ghost small" onClick={() => void loadProf()}>
            {t('common.retry')}
          </button>
        </div>
      ) : (
        <p className="desc" style={{ margin: 0 }}>{t('settings.profile.loading')}</p>
      )}
      {dlg && prof && (
        <Dialog title={t('settings.profile.changeUsername')} confirmLabel={t('common.save')} busy={busy}
          onCancel={() => setDlg(false)} onConfirm={() => void saveRename()}>
          <p className="desc">
            {t('settings.profile.renameDesc')}
          </p>
          <div className="field" style={{ marginBottom: 4 }}>
            <label>{t('settings.profile.newUsername')}</label>
            <input value={newName} onChange={(e) => setNewName(e.target.value)} autoComplete="off" autoFocus
              onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); void saveRename() } }} />
          </div>
          {dlgErr && <p className="err">{dlgErr}</p>}
        </Dialog>
      )}
      {dispDlg && prof && (
        <Dialog title={t('settings.profile.changeName')} confirmLabel={t('common.save')} busy={busy}
          onCancel={() => setDispDlg(false)} onConfirm={() => void saveDisplayName()}>
          <p className="desc">
            {t('settings.profile.dispDesc')}
          </p>
          <div className="field" style={{ marginBottom: 4 }}>
            <label>{t('settings.profile.dispLabel')}</label>
            <input value={dispVal} onChange={(e) => setDispVal(e.target.value)} autoComplete="off" autoFocus maxLength={80}
              onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); void saveDisplayName() } }} />
          </div>
          {dispErr && <p className="err">{dispErr}</p>}
        </Dialog>
      )}
    </Section>
  )
}

const ACCENT_SWATCH: Record<UiAccentTheme, string> = {
  terracotta: '#b0501e', ocean: '#1668a8', forest: '#2e7d32',
  plum: '#7e4fa3', rose: '#b83a5e', amber: '#9c6d00',
}

function AppearancePanel({ me }: { me: string }) {
  const [theme, setTheme] = useTheme()
  const { t, lang, setLang } = useT(me)
  const [ui, setUi] = useUiPrefs(me)

  const snapGlassBlur = () => {
    if (ui.glassBlur !== 50 && Math.abs(ui.glassBlur - 50) <= 7) {
      setUi({ ...ui, glassBlur: 50 })
    }
  }
  const seg = <K extends string>(current: K, options: Array<{ v: K; label: string }>, pick: (v: K) => void, aria: string) => (
    <div className="seg-control" role="group" aria-label={aria}>
      {options.map((o) => (
        <button key={o.v} type="button" className={`seg-btn${current === o.v ? ' active' : ''}`} onClick={() => pick(o.v)}>
          {o.label}
        </button>
      ))}
    </div>
  )
  const sizeOpts = (small: string, medium: string, large: string) => [
    { v: 'small' as const, label: small }, { v: 'medium' as const, label: medium }, { v: 'large' as const, label: large },
  ]
  return (
    <Section icon="palette" title={t('settings.appearance.title')}>
      <p className="desc">{t('settings.appearance.themeDesc')}</p>
      <div className="appearance-grid">
      <div className="settings-subgroup">
        <span className="settings-sub-label">{t('settings.appearance.themeLabel')}</span>
        <div className="seg-control" role="group" aria-label={t('settings.appearance.themeAria')}>
          <button type="button" className={`seg-btn${theme === 'light' ? ' active' : ''}`} onClick={() => setTheme('light')}>
            <Icon name="sun" size={15} /> {t('settings.appearance.light')}
          </button>
          <button type="button" className={`seg-btn${theme === 'dark' ? ' active' : ''}`} onClick={() => setTheme('dark')}>
            <Icon name="moon" size={15} /> {t('settings.appearance.dark')}
          </button>
        </div>
      </div>
      <div className="settings-subgroup">
        <span className="settings-sub-label">{t('settings.appearance.uiSizeLabel')}</span>
        {seg<UiSize>(ui.size, sizeOpts(t('settings.appearance.small'), t('settings.appearance.medium'), t('settings.appearance.large')),
          (v) => setUi({ ...ui, size: v }), t('settings.appearance.uiSizeAria'))}
      </div>
      <div className="settings-subgroup">
        <span className="settings-sub-label">{t('settings.appearance.fontLabel')}</span>
        {seg<UiFont>(ui.font, [
          { v: 'sans' as const, label: t('settings.appearance.fontSans') },
          { v: 'serif' as const, label: t('settings.appearance.fontSerif') },
          { v: 'mono' as const, label: t('settings.appearance.fontMono') },
        ], (v) => setUi({ ...ui, font: v }), t('settings.appearance.fontAria'))}
      </div>
      <div className="settings-subgroup">
        <span className="settings-sub-label">{t('settings.appearance.fontSizeLabel')}</span>
        {seg<UiFontSize>(ui.fontSize, sizeOpts(t('settings.appearance.small'), t('settings.appearance.medium'), t('settings.appearance.large')),
          (v) => setUi({ ...ui, fontSize: v }), t('settings.appearance.fontSizeAria'))}
        <p className="settings-help">{t('settings.appearance.displayHelp')}</p>
      </div>
      <div className="settings-subgroup">
        <span className="settings-sub-label">{t('settings.appearance.clockLabel')}</span>
        {seg<UiClockFormat>(ui.clockFormat, [
          { v: '24' as const, label: t('settings.appearance.clock24') },
          { v: '12' as const, label: t('settings.appearance.clock12') },
        ], (v) => setUi({ ...ui, clockFormat: v }), t('settings.appearance.clockAria'))}
      </div>
      <div className="settings-subgroup">
        <span className="settings-sub-label">{t('settings.appearance.langLabel')}</span>
        <div className="seg-control" role="group" aria-label={t('settings.appearance.langAria')}>
          <button type="button" className={`seg-btn${lang === 'id' ? ' active' : ''}`} onClick={() => setLang('id')}>
            {t('lang.id')}
          </button>
          <button type="button" className={`seg-btn${lang === 'en' ? ' active' : ''}`} onClick={() => setLang('en')}>
            {t('lang.en')}
          </button>
        </div>
        <p className="settings-help">{t('settings.appearance.langHelp')}</p>
      </div>
      <div className="settings-subgroup">
        <span className="settings-sub-label">{t('settings.appearance.accentLabel')}</span>
        <div className="accent-swatches" role="group" aria-label={t('settings.appearance.accentAria')}>
          {ACCENT_THEMES.map((name) => (
            <button key={name} type="button"
              className={`accent-swatch${ui.accentTheme === name ? ' active' : ''}`}
              style={{ background: ACCENT_SWATCH[name] }}
              title={t(`settings.accent.${name}`)} aria-label={t(`settings.accent.${name}`)}
              aria-pressed={ui.accentTheme === name}
              onClick={() => setUi({ ...ui, accentTheme: name as UiAccentTheme })}>
              {ui.accentTheme === name && <Icon name="check" size={16} />}
            </button>
          ))}
        </div>
        <p className="settings-help">{t('settings.appearance.accentHelp')}</p>
      </div>
      <div className="settings-subgroup">
        <span className="settings-sub-label">{t('settings.appearance.uiOpacityLabel')}</span>
        <input type="range" className="sb-range" min={0.55} max={1} step={0.01}
          value={ui.uiOpacity} aria-label={t('settings.appearance.uiOpacityAria')}
          onChange={(e) => setUi({ ...ui, uiOpacity: Number(e.target.value) })} />
        <p className="settings-help">{`${Math.round(ui.uiOpacity * 100)}%`}</p>
        <p className="settings-help">{t('settings.appearance.uiOpacityHelp')}</p>
      </div>
      <div className="settings-subgroup">
        <span className="settings-sub-label">{t('settings.appearance.glassBlurLabel')}</span>
        <div className="glass-slider-wrap">
          <input type="range" className="sb-range" min={0} max={100} step={1}
            value={ui.glassBlur} aria-label={t('settings.appearance.glassBlurAria')}
            onChange={(e) => setUi({ ...ui, glassBlur: Number(e.target.value) })}
            onPointerUp={snapGlassBlur} onKeyUp={snapGlassBlur} onBlur={snapGlassBlur} />
          <span className={`glass-slider-tick${ui.glassBlur === 50 ? ' on' : ''}`} aria-hidden="true" />
        </div>
        <div className="glass-slider-labels">
          <span>{t('settings.appearance.glassEndClear')}</span>
          <span>{t('settings.appearance.glassEndBlur')}</span>
        </div>
        <p className="settings-help">{t('settings.appearance.glassHelp')}</p>
      </div>
      <div className="settings-subgroup">
        <span className="settings-sub-label">{t('settings.appearance.chatLimitLabel')}</span>
        {seg<string>(String(ui.chatListLimit), [
          { v: '5', label: '5' },
          { v: '7', label: '7' },
          { v: '10', label: '10' },
          { v: '15', label: '15' },
          { v: '0', label: t('settings.appearance.chatLimitAll') },
        ], (v) => setUi({ ...ui, chatListLimit: Number(v) }), t('settings.appearance.chatLimitAria'))}
        <p className="settings-help">{t('settings.appearance.chatLimitHelp')}</p>
      </div>
      </div>
    </Section>
  )
}

function ModelCombobox({ value, onChange, options, placeholder, t }: {
  value: string
  onChange: (v: string) => void
  options: string[]
  placeholder: string
  t: TFunc
}) {
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [active, setActive] = useState(-1)
  const rootRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const listRef = useRef<HTMLDivElement>(null)

  const q = query.trim().toLowerCase()
  const filtered = q ? options.filter((m) => m.toLowerCase().includes(q)) : options

  const openPanel = useCallback(() => {
    setQuery('')
    setActive(-1)
    setOpen(true)
  }, [])

  useEffect(() => {
    if (!open) return
    const h = (e: PointerEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false)
    }
    document.addEventListener('pointerdown', h)
    return () => document.removeEventListener('pointerdown', h)
  }, [open ])

  useEffect(() => {
    if (!open || !listRef.current) return
    const el = listRef.current.querySelector('.model-opt.selected')
    if (el) el.scrollIntoView({ block: 'nearest' })
  }, [open ])

  const pick = (m: string) => {
    onChange(m)
    setOpen(false)
    inputRef.current?.focus()
  }

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Escape') { setOpen(false); return }
    if (!open && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) { openPanel(); return }
    if (!open) return
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault()
      if (filtered.length === 0) return
      const d = e.key === 'ArrowDown' ? 1 : -1
      setActive((a) => {
        const next = a < 0 ? (d > 0 ? 0 : filtered.length - 1) : (a + d + filtered.length) % filtered.length
        listRef.current?.querySelectorAll('.model-opt')[next]?.scrollIntoView({ block: 'nearest' })
        return next
      })
    } else if (e.key === 'Enter' && active >= 0 && filtered[active]) {
      e.preventDefault()
      pick(filtered[active])
    }
  }

  return (
    <div className="model-combo" ref={rootRef}>
      <input ref={inputRef} value={value} placeholder={placeholder} required autoComplete="off"
        role="combobox" aria-expanded={open} aria-haspopup="listbox" aria-controls="chiron-model-listbox"
        onChange={(e) => { onChange(e.target.value); setQuery(e.target.value); setActive(-1); if (!open) setOpen(true) }}
        onFocus={() => { if (!open) openPanel() }}
        onClick={() => { if (!open) openPanel() }}
        onKeyDown={onKeyDown} />
      <button type="button" className="model-combo-toggle" aria-label={t('settings.conn.modelToggle')}
        aria-expanded={open} tabIndex={-1}
        onClick={() => { if (open) setOpen(false); else { openPanel(); inputRef.current?.focus() } }}>
        <Icon name="chevron-down" size={15} />
      </button>
      {open && (
        <div className="model-combo-panel">
          <div className="model-combo-search">
            <Icon name="search" size={14} />
            <input value={query} placeholder={t('settings.conn.modelSearch')} autoComplete="off"
              aria-label={t('settings.conn.modelSearch')}
              onChange={(e) => { setQuery(e.target.value); setActive(-1) }}
              onKeyDown={onKeyDown} />
          </div>
          <div className="model-combo-list" ref={listRef} role="listbox" id="chiron-model-listbox"
            aria-label={t('settings.conn.modelListAria')}>
            {options.length === 0 && <p className="model-combo-empty">{t('settings.conn.modelNoList')}</p>}
            {options.length > 0 && filtered.length === 0 && <p className="model-combo-empty">{t('settings.conn.modelNoMatch')}</p>}
            {filtered.map((m, i) => (
              <button type="button" key={m} role="option" aria-selected={m === value}
                className={`model-opt${m === value ? ' selected' : ''}${i === active ? ' active' : ''}`}
                onMouseEnter={() => setActive(i)}
                onClick={() => pick(m)}>
                <span className="model-opt-name">{m}</span>
                {m === value && <Icon name="check" size={14} />}
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  )
}

function ConnectionPanel() {
  const { t } = useT()
  const [baseUrl, setBaseUrl] = useState('')
  const [model, setModel] = useState('')
  const [apiKey, setApiKey] = useState('')
  const [hasKey, setHasKey] = useState(false)
  const [status, setStatus] = useState('')
  const [err, setErr] = useState('')
  const [busy, setBusy] = useState(false)
  const [models, setModels] = useState<string[]>([])
  const [fetching, setFetching] = useState(false)
  const [fetchMsg, setFetchMsg] = useState('')
  const [loadErr, setLoadErr] = useState('')

  const fetchModels = async (url: string, key: string, quiet = false) => {
    if (!url.trim()) { if (!quiet) setFetchMsg(t('settings.conn.fetchFirst')); return }
    setFetching(true)
    if (!quiet) setFetchMsg('')
    try {
      const r = await fetch('/api/settings/fetch-models', {
        method: 'POST', credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          binding: 'openai', base_url: url.trim(),
          api_key: key, profile_id: PROF_ID, service: 'llm',
        }),
      })
      const d = await r.json().catch(() => ({}))
      if (!r.ok) throw new Error(d.detail || t('settings.conn.fetchFail'))
      const ids = ((d.models ?? []) as Array<unknown>)
        .map((m) => (typeof m === 'string' ? m : String((m as Record<string, unknown>)?.id ?? (m as Record<string, unknown>)?.name ?? '')))
        .filter(Boolean)
      setModels(ids)
      if (ids.length > 0) {
        setModel((cur) => (cur && ids.includes(cur) ? cur : ids[0]))
        setFetchMsg(t('settings.conn.fetchFound', { count: ids.length }))
      } else {
        setFetchMsg(t('settings.conn.fetchEmpty'))
      }
    } catch (ex) {
      if (!quiet) setFetchMsg(ex instanceof Error ? ex.message : t('settings.conn.fetchFail'))
    } finally { setFetching(false) }
  }

  const loadCatalog = async () => {
    try {
      const r = await fetch('/api/settings/catalog', { credentials: 'include' })
      if (!r.ok) throw new Error(`server menjawab ${r.status}`)
      const catalog: Catalog = (await r.json()).catalog
      const llm = catalog.services.llm
      const prof = llm.profiles.find((p) => p.id === llm.active_profile_id) ?? llm.profiles[0]
      if (prof) {
        const url = String(prof.base_url ?? '')
        setBaseUrl(url)
        const models = (prof.models as Array<Record<string, unknown>>) ?? []
        setModel(String(models[0]?.model ?? models[0]?.id ?? ''))
        setHasKey(Boolean(prof.api_key))
        if (prof.api_key === '***') setApiKey('***')
        if (url && prof.api_key) void fetchModels(url, '***', true)
      }
      setLoadErr('')
    } catch {
      setLoadErr(t('settings.conn.loadErr'))
    }
  }

  useEffect(() => {
    void loadCatalog()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const save = async (e: React.FormEvent) => {
    e.preventDefault()
    setErr(''); setStatus(''); setBusy(true)
    try {
      const r = await fetch('/api/settings/catalog', { credentials: 'include' })
      if (!r.ok) throw new Error(t('settings.conn.readFail'))
      const catalog: Catalog = (await r.json()).catalog
      const key = apiKey.trim()
      const conn = {
        id: CONN_ID, provider: 'openai', name: 'Custom URL',
        api_key: key, base_url: baseUrl.trim(), api_version: '', extra_headers: {},
      }
      const chosen = model.trim()
      const allModels = models.length > 0 ? [chosen, ...models.filter((m) => m !== chosen)] : [chosen]
      const profile = {
        id: PROF_ID, name: 'Custom URL', binding: 'openai', provider: 'openai',
        connection_id: CONN_ID, base_url: baseUrl.trim(), api_key: key,
        models: allModels.map((m) => ({ id: m, name: m, model: m })),
      }
      catalog.connections = [...catalog.connections.filter((c) => c.id !== CONN_ID), conn]
      for (const svc of ['llm', 'task']) {
        const s = catalog.services[svc]
        s.profiles = [...s.profiles.filter((p) => p.id !== PROF_ID), profile]
        s.active_profile_id = PROF_ID
        s.active_model_id = model.trim()
      }
      const put = await fetch('/api/settings/catalog', {
        method: 'PUT', credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ catalog }),
      })
      if (!put.ok) {
        const d = await put.json().catch(() => ({}))
        throw new Error(d.detail || t('settings.conn.saveFail'))
      }
      const rd = await fetch('/api/settings/readiness', { credentials: 'include' })
      if (rd.ok) {
        const rows = ((await rd.json()).rows ?? []) as Array<{ id: string; state: string }>
        const llmRow = rows.find((x) => x.id === 'catalog.llm')
        setStatus(llmRow ? t('settings.conn.savedStatus', { state: llmRow.state }) : t('settings.conn.saved'))
      } else {
        setStatus(t('settings.conn.saved'))
      }
      setHasKey(Boolean(key) && key !== '***' ? true : hasKey)
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : t('settings.conn.saveFail'))
    } finally { setBusy(false) }
  }

  return (
    <Section icon="plug" title={t('settings.conn.title')}>
      <p className="desc">
        {t('settings.conn.desc')}
      </p>
      {loadErr && (
        <div style={{ marginBottom: 10 }}>
          <p className="err" style={{ margin: '0 0 6px' }}>{loadErr}</p>
          <button type="button" className="btn-ghost small" onClick={() => void loadCatalog()}>
            {t('common.retry')}
          </button>
        </div>
      )}
      <form onSubmit={save}>
        <div className="field">
          <label>Base URL</label>
          <input value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} placeholder="https://ai.example.com/v1" required />
        </div>
        <div className="field">
          <label>Model</label>
          <ModelCombobox value={model} onChange={setModel} options={models}
            placeholder={t('settings.conn.modelPlaceholder')} t={t} />
          <div style={{ marginTop: 8, display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
            <button type="button" className="btn-ghost small" disabled={fetching}
              onClick={() => void fetchModels(baseUrl, apiKey === '' && hasKey ? '***' : apiKey)}>
              {fetching ? t('settings.conn.fetching') : t('settings.conn.fetchBtn')}
            </button>
            {fetchMsg && <span style={{ fontSize: 12.5, color: 'var(--muted)' }}>{fetchMsg}</span>}
          </div>
        </div>
        <div className="field">
          <label>API key {hasKey && apiKey === '***' ? t('settings.conn.apiKeySaved') : ''}</label>
          <input type="password" value={apiKey === '***' ? '' : apiKey} placeholder={hasKey ? '••••••••' : 'sk-...'}
            onChange={(e) => setApiKey(e.target.value)} autoComplete="off" />
        </div>
        <button className="btn-primary" disabled={busy} style={{ width: 'auto', padding: '0 22px' }}>
          {busy ? t('settings.conn.saving') : t('settings.conn.saveBtn')}
        </button>
        {status && <p className="ok-msg">{status}</p>}
        {err && <p className="err">{err}</p>}
      </form>
      <ModelSlots mainModels={models} />
    </Section>
  )
}



function DesktopConnectionPanel() {
  const { t } = useT()
  const [info, setInfo] = useState<{ desktop: boolean; mode?: string; server?: string | null } | null>(null)
  const [target, setTarget] = useState<'local' | 'client'>('local')
  const [server, setServer] = useState('')
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState('')
  const [err, setErr] = useState('')
  useEffect(() => {
    let cancelled = false
    fetch('/api/chiron/sync/desktop-connection', { credentials: 'include' })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => { if (!cancelled && d) { setInfo(d); if (d.mode) setTarget(d.mode === 'client' ? 'local' : 'client') } })
      .catch(() => {})
    return () => { cancelled = true }
  }, [])
  if (!info?.desktop) return null
  const save = async (e: React.FormEvent) => {
    e.preventDefault(); setBusy(true); setMsg(''); setErr('')
    try {
      const r = await fetch('/api/chiron/sync/desktop-connection', {
        method: 'POST', credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(target === 'client'
          ? { mode: 'client', server: server.trim(), username: username.trim(), password }
          : { mode: 'local' }),
      })
      if (!r.ok) throw new Error(String(r.status))
      setMsg(t('settings.desktop.saved')); setPassword('')
    } catch { setErr(t('settings.desktop.failed')) } finally { setBusy(false) }
  }
  return (
    <Section icon="plug" title={t('settings.desktop.title')}>
      <p className="desc">{t('settings.desktop.desc')}</p>
      <p className="desc">{info.mode === 'client' && info.server
        ? t('settings.desktop.currentClient', { server: info.server })
        : t('settings.desktop.currentLocal')}</p>
      <form onSubmit={save}>
        <div className="field">
          <label>{t('settings.desktop.title')}</label>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <button type="button" className={target === 'local' ? 'btn-primary' : 'btn-ghost'}
              style={{ width: 'auto', padding: '0 18px' }} onClick={() => setTarget('local')}>
              {t('settings.desktop.toLocal')}
            </button>
            <button type="button" className={target === 'client' ? 'btn-primary' : 'btn-ghost'}
              style={{ width: 'auto', padding: '0 18px' }} onClick={() => setTarget('client')}>
              {t('settings.desktop.toClient')}
            </button>
          </div>
        </div>
        {target === 'client' && (
          <>
            <div className="field">
              <label>{t('settings.desktop.server')}</label>
              <input value={server} onChange={(e) => setServer(e.target.value)}
                placeholder="https://chiron.example.com" required />
            </div>
            <div className="field">
              <label>{t('settings.desktop.username')}</label>
              <input value={username} onChange={(e) => setUsername(e.target.value)} autoComplete="username" required />
            </div>
            <div className="field">
              <label>{t('settings.desktop.password')}</label>
              <input type="password" value={password} onChange={(e) => setPassword(e.target.value)}
                autoComplete="current-password" required />
            </div>
          </>
        )}
        <button className="btn-primary" disabled={busy} style={{ width: 'auto', padding: '0 22px' }}>
          {busy ? t('settings.conn.saving') : t('settings.desktop.save')}
        </button>
        {msg && <p className="ok-msg">{msg}</p>}
        {err && <p className="err">{err}</p>}
      </form>
    </Section>
  )
}

interface ChatGPTStatus {
  connection: string
  connected: boolean
  operation_state: string | null
  authorize_url: string | null
  email: string | null
  plan: string | null
  plan_usage_enabled: boolean
  models: Array<{ model: string; name: string }>
  active_model: string | null
  error_code: string | null
  error_message: string | null
}

function ChatGPTPanel() {
  const { t } = useT()
  const [status, setStatus] = useState<ChatGPTStatus | null>(null)
  const [loadErr, setLoadErr] = useState('')
  const [err, setErr] = useState('')
  const [busy, setBusy] = useState('')
  const [callbackUrl, setCallbackUrl] = useState('')
  const [polling, setPolling] = useState(false)

  const applyStatus = useCallback((next: ChatGPTStatus) => {
    setStatus(next)
    const active = ['waiting', 'exchanging', 'fetching_models'].includes(next.operation_state ?? '')
    setPolling(active)
  }, [])

  const load = useCallback(async () => {
    try {
      const r = await fetch('/api/settings/providers/chatgpt/oauth/status', { credentials: 'include' })
      if (!r.ok) throw new Error(String(r.status))
      applyStatus(await r.json())
      setLoadErr('')
    } catch {
      setLoadErr(t('settings.chatgpt.loadFail'))
    }
  }, [applyStatus, t])

  useEffect(() => { void load() }, [load])

  useEffect(() => {
    if (!polling) return
    const timer = setInterval(() => { void load() }, 2000)
    return () => clearInterval(timer)
  }, [polling, load])

  const post = async (path: string, body?: unknown): Promise<ChatGPTStatus> => {
    const r = await fetch(path, {
      method: 'POST', credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const d = await r.json().catch(() => ({}))
    if (!r.ok) {
      const detail = (d as { detail?: { code?: string; message?: string } | string }).detail
      const message = typeof detail === 'object' && detail?.message ? detail.message : t('settings.chatgpt.actionFail')
      throw new Error(message)
    }
    return d as ChatGPTStatus
  }

  const act = async (name: string, run: () => Promise<void>) => {
    setErr(''); setBusy(name)
    try { await run() } catch (ex) {
      setErr(ex instanceof Error ? ex.message : t('settings.chatgpt.actionFail'))
      void load()
    } finally { setBusy('') }
  }

  const start = () => act('start', async () => {
    setCallbackUrl('')
    const started = await post('/api/settings/providers/chatgpt/oauth/start') as ChatGPTStatus & { authorize_url?: string }
    setStatus((prev) => ({
      connection: 'authorizing', connected: false, operation_state: 'waiting',
      authorize_url: started.authorize_url ?? null, email: null, plan: null,
      plan_usage_enabled: false, models: [], active_model: null,
      error_code: null, error_message: null,
      ...(prev?.connected ? { connected: true, email: prev.email, plan: prev.plan, plan_usage_enabled: prev.plan_usage_enabled, models: prev.models, active_model: prev.active_model } : {}),
    }))
    setPolling(true)
    if (started.authorize_url) window.open(started.authorize_url, '_blank', 'noopener')
    await load()
  })

  const complete = () => act('complete', async () => {
    await post('/api/settings/providers/chatgpt/oauth/complete', { callback_url: callbackUrl.trim() })
    setCallbackUrl('')
    setPolling(true)
    await load()
  })

  const authorizing = polling || status?.connection === 'authorizing'
  const statusError = !err && status?.error_code
    ? status.error_code === 'subscription_sharing_user_not_eligible'
      ? t('settings.chatgpt.eligibleError')
      : status.error_code === 'subscription_sharing_usage_limit_exceeded'
        ? t('settings.chatgpt.limitError')
        : status.error_code === 'token_exchange_invalid_grant'
          ? t('settings.chatgpt.invalidGrant')
          : status.error_message
    : null

  return (
    <Section icon="sparkle" title={t('settings.chatgpt.title')}>
      <div className="chatgpt-panel-body">
        <p className="desc">{t('settings.chatgpt.desc')}</p>
        <p className="desc">{t('settings.chatgpt.eligibility')}</p>
        {loadErr && (
          <div style={{ marginBottom: 10 }}>
            <p className="err" style={{ margin: '0 0 6px' }}>{loadErr}</p>
            <button type="button" className="btn-ghost small" onClick={() => void load()}>
              {t('common.retry')}
            </button>
          </div>
        )}
        {status?.connected && !authorizing && (
          <>
            <p className="ok-msg" style={{ marginTop: 0 }}>
              {status.email
                ? t('settings.chatgpt.connectedAs', { email: status.email })
                : t('settings.chatgpt.connected')}
              {status.plan ? ` ${t('settings.chatgpt.plan', { plan: status.plan })}` : ''}
            </p>
            <p className="desc">
              {status.plan_usage_enabled
                ? t('settings.chatgpt.planUsageOn')
                : t('settings.chatgpt.planUsageOff')}
            </p>
            {status.models.length > 0 && (
              <div className="field">
                <label>{t('settings.chatgpt.models')}</label>
                <ul className="chatgpt-model-list">
                  {status.models.map((m) => (
                    <li key={m.model}>
                      <span>{m.name}</span>
                      {status.active_model === m.model && (
                        <span className="chatgpt-model-active">
                          <Icon name="check" size={13} /> {t('settings.chatgpt.activeModel')}
                        </span>
                      )}
                    </li>
                  ))}
                </ul>
              </div>
            )}
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <button type="button" className="btn-ghost small" disabled={busy !== ''}
                onClick={() => act('refresh', async () => applyStatus(await post('/api/settings/providers/chatgpt/models/refresh')))}>
                <Icon name="refresh-cw" size={13} /> {busy === 'refresh' ? t('settings.chatgpt.refreshing') : t('settings.chatgpt.refreshModels')}
              </button>
              <button type="button" className="btn-ghost small" disabled={busy !== ''}
                onClick={() => act('logout', async () => applyStatus(await post('/api/settings/providers/chatgpt/oauth/logout')))}>
                <Icon name="log-out" size={13} /> {t('settings.chatgpt.logout')}
              </button>
            </div>
          </>
        )}
        {!status?.connected && !authorizing && (
          <>
            <p className="desc">{t('settings.chatgpt.notConnected')}</p>
            {status?.error_code && <p className="desc">{t('settings.chatgpt.restartHint')}</p>}
            <button type="button" className="btn-primary" disabled={busy !== ''} data-oai-siwc-button
              style={{ width: 'auto', padding: '0 22px' }} onClick={() => void start()}>
              {busy === 'start' ? t('settings.chatgpt.starting') : t('settings.chatgpt.continue')}
            </button>
          </>
        )}
        {authorizing && (
          <>
            <p className="desc">{t('settings.chatgpt.waiting')}</p>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 14 }}>
              {status?.authorize_url && (
                <a className="btn-ghost small" href={status.authorize_url} target="_blank" rel="noopener noreferrer">
                  <Icon name="external-link" size={13} /> {t('settings.chatgpt.openAgain')}
                </a>
              )}
              <button type="button" className="btn-ghost small" disabled={busy !== ''}
                onClick={() => act('cancel', async () => { setCallbackUrl(''); applyStatus(await post('/api/settings/providers/chatgpt/oauth/cancel')) })}>
                {t('settings.chatgpt.cancel')}
              </button>
            </div>
            <div className="field">
              <label>{t('settings.chatgpt.remoteTitle')}</label>
              <p className="desc">{t('settings.chatgpt.remoteDesc')}</p>
              <input value={callbackUrl} onChange={(e) => setCallbackUrl(e.target.value)}
                placeholder={t('settings.chatgpt.remotePlaceholder')} autoComplete="off" />
              <div style={{ marginTop: 8 }}>
                <button type="button" className="btn-ghost small" disabled={busy !== '' || !callbackUrl.trim()}
                  onClick={() => void complete()}>
                  {t('settings.chatgpt.remoteSubmit')}
                </button>
              </div>
            </div>
          </>
        )}
        {err && <p className="err">{err}</p>}
        {statusError && (
          <p className="err">
            {statusError}{' '}
            {status?.error_code === 'subscription_sharing_usage_limit_exceeded' && (
              <a href="https://chatgpt.com/settings/usage" target="_blank" rel="noopener noreferrer">
                {t('settings.chatgpt.usageLink')}
              </a>
            )}
          </p>
        )}
      </div>
    </Section>
  )
}

const SLOT_NAMES = ['chat', 'research', 'memory', 'image'] as const
type SlotName = (typeof SLOT_NAMES)[number]

interface SlotEdit {
  source: string
  model: string
  baseUrl: string
  apiKey: string
  hasKey: boolean
  options: string[]
  recommendation: string | null
  fetching: boolean
  fetchMsg: string
  overrideOpen: boolean
}

function ModelSlots({ mainModels }: { mainModels: string[] }) {
  const { t } = useT()
  const [slots, setSlots] = useState<Record<SlotName, SlotEdit> | null>(null)
  const [mainInfo, setMainInfo] = useState<{ model: string; base_url: string }>({ model: '', base_url: '' })
  const [loadErr, setLoadErr] = useState('')
  const [busy, setBusy] = useState(false)
  const [status, setStatus] = useState('')
  const [err, setErr] = useState('')

  const patch = useCallback((name: SlotName, p: Partial<SlotEdit>) => {
    setSlots((prev) => (prev ? { ...prev, [name]: { ...prev[name], ...p } } : prev))
  }, [])

  const fetchSlotModels = useCallback(async (name: SlotName, baseUrl: string, apiKey: string) => {
    patch(name, { fetching: true, fetchMsg: '' })
    try {
      const r = await fetch('/api/chiron/model-slots/models', {
        method: 'POST', credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ slot: name, base_url: baseUrl, api_key: apiKey }),
      })
      const d = await r.json().catch(() => ({}))
      if (!r.ok) throw new Error(d.detail || t('settings.conn.fetchFail'))
      const ids = (d.models ?? []) as string[]
      patch(name, {
        options: ids, fetching: false,
        fetchMsg: ids.length ? t('settings.conn.fetchFound', { count: ids.length }) : t('settings.conn.fetchEmpty'),
      })
      if (ids.length) {
        const rr = await fetch('/api/chiron/model-slots/recommend', {
          method: 'POST', credentials: 'include',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ task: name, models: ids }),
        })
        if (rr.ok) {
          const rd = await rr.json()
          patch(name, { recommendation: (rd.model as string) || null })
        }
      }
    } catch (ex) {
      patch(name, { fetching: false, fetchMsg: ex instanceof Error ? ex.message : t('settings.conn.fetchFail') })
    }
  }, [patch, t])

  useEffect(() => {
    void (async () => {
      try {
        const r = await fetch('/api/chiron/model-slots', { credentials: 'include' })
        if (!r.ok) throw new Error('bad')
        const d = await r.json()
        const recs = (d.recommendations ?? {}) as Record<string, string | null>
        const next = {} as Record<SlotName, SlotEdit>
        for (const name of SLOT_NAMES) {
          const s = d.slots?.[name] ?? { source: 'same', model: '', base_url: '', has_key: false }
          next[name] = {

            source: name === 'chat' && s.source === 'same' ? 'manual' : String(s.source ?? 'same'),
            model: String(s.model ?? ''),
            baseUrl: String(s.base_url ?? ''),
            apiKey: '',
            hasKey: Boolean(s.has_key),
            options: [],
            recommendation: recs[name] ?? null,
            fetching: false, fetchMsg: '',
            overrideOpen: Boolean(s.base_url),
          }
        }
        setSlots(next)
        setMainInfo({ model: String(d.main?.model ?? ''), base_url: String(d.main?.base_url ?? '') })
        setLoadErr('')
        for (const name of SLOT_NAMES) {
          if (next[name].baseUrl) void fetchSlotModels(name, next[name].baseUrl, '***')
        }
      } catch {
        setLoadErr(t('settings.slots.loadErr'))
      }
    })()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const save = async () => {
    if (!slots) return
    setBusy(true); setErr(''); setStatus('')
    try {
      const payload: Record<string, unknown> = {}
      for (const name of SLOT_NAMES) {
        const s = slots[name]
        const keyVal = s.apiKey || ''
        payload[name] = {
          source: s.source, model: s.model.trim(),
          base_url: name === 'chat' ? '' : s.baseUrl.trim(),
          api_key: keyVal,
        }
      }
      const r = await fetch('/api/chiron/model-slots', {
        method: 'PUT', credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ slots: payload }),
      })
      const d = await r.json().catch(() => ({}))
      if (!r.ok) throw new Error(d.detail || t('settings.slots.saveFail'))
      const recs = (d.recommendations ?? {}) as Record<string, string | null>
      setSlots((prev) => {
        if (!prev) return prev
        const next = { ...prev }
        for (const name of SLOT_NAMES) {
          const sv = d.slots?.[name]
          const ownEndpoint = prev[name].baseUrl && prev[name].baseUrl !== mainInfo.base_url
          next[name] = {
            ...prev[name],
            apiKey: '',
            hasKey: Boolean(sv?.has_key ?? prev[name].hasKey),
            recommendation: ownEndpoint ? prev[name].recommendation : (recs[name] ?? null),
          }
        }
        return next
      })
      setStatus(t('settings.slots.saved'))
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : t('settings.slots.saveFail'))
    } finally { setBusy(false) }
  }

  const slotMeta: Record<SlotName, { label: string; desc: string }> = {
    chat: { label: t('settings.slots.chat'), desc: t('settings.slots.chatDesc') },
    research: { label: t('settings.slots.research'), desc: t('settings.slots.researchDesc') },
    memory: { label: t('settings.slots.memory'), desc: t('settings.slots.memoryDesc') },
    image: { label: t('settings.slots.image'), desc: t('settings.slots.imageDesc') },
  }
  const sourceOptions = (name: SlotName) => {
    const all = [
      { value: 'auto', label: t('settings.slots.sourceAuto') },
      { value: 'same', label: t('settings.slots.sourceSame') },
      { value: 'manual', label: t('settings.slots.sourceManual') },
    ]
    return name === 'chat' ? all.filter((o) => o.value !== 'same') : all
  }

  return (
    <div className="slots-sub">
      <h3 className="slots-title">{t('settings.slots.title')}</h3>
      <p className="desc">{t('settings.slots.desc')}</p>
      {loadErr && <p className="err">{loadErr}</p>}
      {!slots && !loadErr && <p className="desc">…</p>}
      {slots && SLOT_NAMES.map((name) => {
        const s = slots[name]
        const meta = slotMeta[name]
        const ownEndpoint = Boolean(s.baseUrl) && s.baseUrl !== mainInfo.base_url
        const options = ownEndpoint ? s.options : (mainModels.length ? mainModels : s.options)
        return (
          <div key={name} className="slot-block">
            <div className="slot-head"><strong>{meta.label}</strong></div>
            <p className="desc" style={{ margin: '2px 0 10px' }}>{meta.desc}</p>
            <div className="field" style={{ marginBottom: 8 }}>
              <Dropdown value={s.source} options={sourceOptions(name)} stretch
                onChange={(v) => patch(name, { source: v })} />
            </div>
            {s.source === 'manual' && (
              <div className="field">
                <ModelCombobox value={s.model} onChange={(v) => patch(name, { model: v })}
                  options={options}
                  placeholder={name === 'chat' ? (mainInfo.model || t('settings.conn.modelPlaceholder')) : t('settings.conn.modelPlaceholder')}
                  t={t} />
                {ownEndpoint && (
                  <div style={{ marginTop: 8, display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                    <button type="button" className="btn-ghost small" disabled={s.fetching}
                      onClick={() => void fetchSlotModels(name, s.baseUrl, s.apiKey || '***')}>
                      {s.fetching ? t('settings.conn.fetching') : t('settings.slots.fetchBtn')}
                    </button>
                    {s.fetchMsg && <span style={{ fontSize: 12.5, color: 'var(--muted)' }}>{s.fetchMsg}</span>}
                  </div>
                )}
              </div>
            )}
            {name === 'chat' && mainInfo.model && (
              <p className="slot-line">{t('settings.slots.mainModel', { model: mainInfo.model })}</p>
            )}
            {s.recommendation ? (
              <p className="slot-line">
                {s.source === 'auto'
                  ? t('settings.slots.autoUses', { model: s.recommendation })
                  : t('settings.slots.recommended', { model: s.recommendation })}
                {s.source !== 'auto' && (
                  <button type="button" className="btn-ghost small" style={{ marginLeft: 8 }}
                    onClick={() => patch(name, { source: 'manual', model: s.recommendation ?? '' })}>
                    {t('settings.slots.useBtn')}
                  </button>
                )}
              </p>
            ) : (
              s.source !== 'same' && <p className="slot-line muted">{t('settings.slots.noRecommendation')}</p>
            )}
            {name !== 'chat' && (
              <>
                <button type="button" className="btn-ghost small"
                  onClick={() => patch(name, { overrideOpen: !s.overrideOpen })}>
                  {t('settings.slots.connOverride')}
                </button>
                {s.overrideOpen && (
                  <div style={{ marginTop: 8 }}>
                    <div className="field">
                      <label>{t('settings.slots.baseUrl')}</label>
                      <input value={s.baseUrl} onChange={(e) => patch(name, { baseUrl: e.target.value })}
                        placeholder={name === 'image' ? 'https://api.meta.ai/v1' : 'https://ai.example.com/v1'}
                        autoComplete="off" />
                    </div>
                    <div className="field">
                      <label>{t('settings.slots.apiKey')}{s.hasKey && !s.apiKey ? t('settings.slots.apiKeySaved') : ''}</label>
                      <input type="password" value={s.apiKey}
                        placeholder={s.hasKey ? '••••••••' : 'sk-...'}
                        onChange={(e) => { const v = e.target.value; patch(name, { apiKey: v }) }} autoComplete="off" />
                    </div>
                    <p className="desc" style={{ margin: 0 }}>{t('settings.slots.connOverrideHint')}</p>
                  </div>
                )}
              </>
            )}
          </div>
        )
      })}
      {slots && (
        <>
          <button type="button" className="btn-primary" disabled={busy} style={{ width: 'auto', padding: '0 22px' }}
            onClick={() => void save()}>
            {busy ? t('settings.conn.saving') : t('settings.slots.saveBtn')}
          </button>
          {status && <p className="ok-msg">{status}</p>}
          {err && <p className="err">{err}</p>}
        </>
      )}
    </div>
  )
}

// Admin-only: the server's Google/Microsoft OAuth clients behind the

// (secret obfuscated, never shown back); the section renders nothing

function OAuthConfigSection() {
  const { t } = useT()
  const [cfg, setCfg] = useState<Record<string, OAuthClientConfig> | null>(null)
  const [ids, setIds] = useState<Record<string, string>>({})
  const [secrets, setSecrets] = useState<Record<string, string>>({})
  const [busy, setBusy] = useState('')
  const [editing, setEditing] = useState('')
  const [result, setResult] = useState<{ ok: boolean; label: string; removed?: boolean; error?: string } | null>(null)

  const load = useCallback(async () => {
    try {
      const c = await getOAuthConfig()
      setCfg(c)
      setIds(Object.fromEntries(Object.entries(c).map(([k, v]) => [k, v.client_id])))
    } catch { setCfg(null) }
  }, [])

  useEffect(() => { void load() }, [load])
  if (!cfg) return null

  const save = async (provider: 'google' | 'microsoft', label: string) => {
    const removed = !(ids[provider] ?? '').trim() && !(secrets[provider] ?? '')
    setBusy(provider)
    try {
      await saveOAuthConfig(provider, ids[provider] ?? '', secrets[provider] ?? '')
      setSecrets((s) => ({ ...s, [provider]: '' }))
      setEditing('')
      await load()
      setResult({ ok: true, label, removed })
    } catch (ex) {
      setResult({ ok: false, label, error: ex instanceof Error ? ex.message : t('settings.oauth.saveFail') })
    } finally { setBusy('') }
  }

  const cancel = (provider: string) => {
    setIds((s) => ({ ...s, [provider]: cfg[provider]?.client_id ?? '' }))
    setSecrets((s) => ({ ...s, [provider]: '' }))
    setEditing('')
  }

  const block = (provider: 'google' | 'microsoft', label: string) => {
    const c = cfg[provider]
    if (!c) return null
    const isEditing = editing === provider
    const dirty = (ids[provider] ?? '') !== (c.client_id ?? '') || (secrets[provider] ?? '') !== ''
    return (
      <div key={provider} style={{ borderTop: '1px solid var(--border)', paddingTop: 12, marginTop: 12 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <ProviderLogo provider={provider} size={18} />
          <b>{label}</b>
          <span className="desc" style={{ margin: 0 }}>{c.configured ? t('settings.oauth.configured') : t('settings.oauth.notConfigured')}</span>
          {!c.env_configured && !isEditing && (
            <button type="button" className="btn-ghost small" style={{ marginLeft: 'auto', width: 'auto' }}
              onClick={() => setEditing(provider)}>
              {t('settings.oauth.edit')}
            </button>
          )}
        </div>
        {c.env_configured ? (
          <p className="desc" style={{ margin: '8px 0 0' }}>{t('settings.oauth.envConfigured')}</p>
        ) : isEditing ? (
          <>
            <div className="field">
              <label>{t('settings.oauth.clientId')}</label>
              <input value={ids[provider] ?? ''} autoComplete="off"
                onChange={(e) => setIds((s) => ({ ...s, [provider]: e.target.value }))} />
            </div>
            <div className="field">
              <label>{t('settings.oauth.clientSecret')}</label>
              <input type="password" value={secrets[provider] ?? ''} autoComplete="off"
                placeholder={c.secret_set ? '••••••••' : ''}
                onChange={(e) => setSecrets((s) => ({ ...s, [provider]: e.target.value }))} />
            </div>
            <button type="button" className="btn-primary" disabled={!dirty || busy === provider}
              style={{ width: 'auto', padding: '0 22px' }} onClick={() => void save(provider, label)}>
              {t('settings.oauth.save')}
            </button>
            <button type="button" className="btn-ghost" disabled={busy === provider}
              style={{ width: 'auto', padding: '0 16px', marginLeft: 8 }} onClick={() => cancel(provider)}>
              {t('common.cancel')}
            </button>
            <span className="desc" style={{ marginLeft: 10 }}>{t('settings.oauth.clearHint')}</span>
          </>
        ) : (
          <>
            <div className="field">
              <label>{t('settings.oauth.clientId')}</label>
              <input type="password" value={ids[provider] ?? ''} disabled autoComplete="off" />
            </div>
            <div className="field">
              <label>{t('settings.oauth.clientSecret')}</label>
              <input type="password" value={c.secret_set ? '••••••••' : ''} disabled autoComplete="off" />
            </div>
          </>
        )}
      </div>
    )
  }

  return (
    <Section icon="plug" title={t('settings.oauth.title')}>
      <p className="desc" style={{ marginTop: 0 }}>{t('settings.oauth.desc')}</p>
      <p className="desc" style={{ margin: 0 }}>{t('settings.oauth.redirect')}</p>
      <p className="desc" style={{ margin: '2px 0 0' }}><code>https://your-chiron-domain.example/api/email/oauth/google/callback</code></p>
      <p className="desc" style={{ margin: '2px 0 0' }}><code>https://your-chiron-domain.example/api/email/oauth/microsoft/callback</code></p>
      {block('google', 'Google')}
      {block('microsoft', 'Microsoft')}
      {result && (
        <Dialog title={result.ok ? t('settings.oauth.savedTitle') : t('settings.oauth.failedTitle')}
          danger={!result.ok} confirmLabel={t('common.close')}
          onConfirm={() => setResult(null)} onCancel={() => setResult(null)}>
          <p style={{ margin: 0 }}>
            {result.ok
              ? (result.removed
                ? t('settings.oauth.removedBody', { label: result.label })
                : t('settings.oauth.savedBody', { label: result.label }))
              : (result.error ?? t('settings.oauth.saveFail'))}
          </p>
        </Dialog>
      )}
    </Section>
  )
}

function GoogleSyncBlock({ account, onChanged }: { account: EmailAccount; onChanged: () => void }) {
  const { t, lang } = useT()
  const [busy, setBusy] = useState(false)
  const [note, setNote] = useState('')

  const contactsBlocked = account.contacts_sync_error === 'needs_reconnect'
    || ((account.scopes?.length ?? 0) > 0 && !hasContactsScope(account))
  const rows = [
    {
      kind: 'calendar' as const, label: t('settings.sync.calendar'), desc: t('settings.sync.calendarDesc'),
      on: account.sync_calendar !== false, last: account.last_calendar_sync,
      blocked: account.calendar_sync_error === 'needs_reconnect',
      error: account.calendar_sync_error,
    },
    {
      kind: 'contacts' as const, label: t('settings.sync.contacts'), desc: t('settings.sync.contactsDesc'),
      on: account.sync_contacts !== false, last: account.last_contacts_sync,
      blocked: contactsBlocked,
      error: account.contacts_sync_error,
    },
  ]

  const toggle = async (kind: 'calendar' | 'contacts', on: boolean) => {
    if (!account.id) return
    setBusy(true); setNote('')
    try {
      await patchEmailSyncPrefs(account.id, kind === 'calendar' ? { sync_calendar: on } : { sync_contacts: on })
      onChanged()
    } catch {
      setNote(t('settings.sync.partialFail'))
    } finally { setBusy(false) }
  }

  const syncNow = async () => {
    if (!account.id) return
    setBusy(true); setNote('')
    try {
      const r = await syncEmailAccountNow(account.id)
      onChanged()
      const errs = [r.result.calendar?.error, r.result.contacts?.error]
      setNote(errs.some((e) => e && e !== 'needs_reconnect')
        ? t('settings.sync.partialFail') : t('settings.sync.done'))
    } catch {
      setNote(t('settings.sync.partialFail'))
    } finally { setBusy(false) }
  }

  return (
    <div style={{ marginTop: 12, borderTop: '1px solid var(--border)', paddingTop: 12 }}>
      <div style={{ fontWeight: 600, fontSize: 13.5, marginBottom: 4 }}>{t('settings.sync.title')}</div>
      {rows.map((row) => (
        <div key={row.kind} style={{ padding: '7px 0' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <span style={{ fontSize: 13.5 }}>{row.label}</span>
            <span style={{ flex: 1 }} />
            <button type="button" role="switch" aria-checked={row.on} aria-label={row.label}
              className="switch" disabled={busy}
              onClick={() => void toggle(row.kind, !row.on)} />
          </div>
          <p className="desc" style={{ margin: '3px 0 0' }}>{row.desc}</p>
          <p className="desc" style={{ margin: '3px 0 0' }}>
            {row.last ? t('settings.sync.lastSync', { when: relTime(row.last, lang) }) : t('settings.sync.never')}
          </p>
          {row.blocked ? (
            <div style={{ marginTop: 6 }}>
              <p className="desc" style={{ margin: '0 0 6px' }}>{t('settings.sync.needReconnect')}</p>
              <button type="button" className="btn-ghost small"
                onClick={() => { window.location.href = oauthStartUrl('google') }}>
                {t('settings.sync.reconnect')}
              </button>
            </div>
          ) : row.error ? (
            <p className="err" style={{ margin: '3px 0 0', fontSize: 12.5 }}>{row.error}</p>
          ) : null}
        </div>
      ))}
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginTop: 6 }}>
        <button type="button" className="btn-ghost small" disabled={busy} onClick={() => void syncNow()}>
          {busy ? t('settings.sync.syncing') : t('settings.sync.now')}
        </button>
        {note && <span className="desc" style={{ margin: 0 }}>{note}</span>}
      </div>
    </div>
  )
}

function SyncSetupDialog({ account, onClose, onSaved }: {
  account: EmailAccount
  onClose: () => void
  onSaved: () => void
}) {
  const { t } = useT()
  const [cal, setCal] = useState(account.sync_calendar !== false)
  const [con, setCon] = useState(account.sync_contacts !== false)
  const [busy, setBusy] = useState(false)
  const contactsBlocked = (account.scopes?.length ?? 0) > 0 && !hasContactsScope(account)

  const save = async () => {
    if (!account.id) { onClose(); return }
    setBusy(true)
    try {
      await patchEmailSyncPrefs(account.id, { sync_calendar: cal, sync_contacts: con })
      onSaved()
    } catch {
      onClose()
    } finally { setBusy(false) }
  }

  const row = (checked: boolean, set: (v: boolean) => void, label: string, desc: string) => (
    <label style={{ display: 'flex', gap: 10, alignItems: 'flex-start', cursor: 'pointer', padding: '8px 0' }}>
      <input type="checkbox" checked={checked} onChange={(e) => set(e.target.checked)} style={{ marginTop: 2 }} />
      <span>
        <span style={{ display: 'block', fontWeight: 600, fontSize: 13.5 }}>{label}</span>
        <span className="desc" style={{ display: 'block', margin: '2px 0 0' }}>{desc}</span>
      </span>
    </label>
  )

  return (
    <Dialog title={t('settings.sync.setupTitle')} busy={busy}
      confirmLabel={t('common.save')} cancelLabel={t('common.cancel')}
      onConfirm={() => void save()} onCancel={onClose}>
      <p className="desc" style={{ marginTop: 0 }}>{t('settings.sync.setupIntro')}</p>
      {row(cal, setCal, t('settings.sync.calendar'), t('settings.sync.calendarDesc'))}
      {row(con, setCon, t('settings.sync.contacts'), t('settings.sync.contactsDesc'))}
      {con && contactsBlocked && (
        <div style={{ marginTop: 8 }}>
          <p className="desc" style={{ margin: '0 0 6px' }}>{t('settings.sync.needReconnect')}</p>
          <button type="button" className="btn-ghost small"
            onClick={() => { window.location.href = oauthStartUrl('google') }}>
            {t('settings.sync.reconnect')}
          </button>
        </div>
      )}
    </Dialog>
  )
}

function EmailPanel() {
  const { t } = useT()
  const [accounts, setAccounts] = useState<EmailAccount[]>([])
  const [activeId, setActiveId] = useState<string | null>(null)
  const [loaded, setLoaded] = useState(false)
  const [loadErr, setLoadErr] = useState('')
  const [adding, setAdding] = useState(false)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [msg, setMsg] = useState('')
  const [err, setErr] = useState('')
  const [confirmCut, setConfirmCut] = useState<string | null>(null)
  const [cutBusy, setCutBusy] = useState(false)
  const [syncSetup, setSyncSetup] = useState(false)
  const [flash, setFlash] = useState(false)
  const [manualOpen, setManualOpen] = useState(false)
  const [pinErr, setPinErr] = useState('')
  const [pinNonce, setPinNonce] = useState(0)
  const privacy = usePrivacyStatus()
  const emailLocked = isLocked(privacy, 'email')
  const rootRef = useRef<HTMLDivElement>(null)
  const flashTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)

  const load = useCallback(async () => {
    try {
      const r = await getEmailAccounts()
      setAccounts(r.accounts)
      setActiveId(r.active_id)
      setLoaded(true)
      setLoadErr('')
    } catch (ex) {
      setLoadErr(ex instanceof Error ? ex.message : t('settings.email.loadFail'))
    }
  }, [])

  useEffect(() => { if (!emailLocked) void load() }, [load, emailLocked])

  // Returning from an OAuth consent flow: wm.tsx stashed the outcome in
  // a window marker (the callback itself only redirects to /?oauth=...).
  const consumeOauthResult = useCallback(() => {
    const w = window as unknown as {
      __chironOauthResult?: { status: string; provider: string }
    }
    const r = w.__chironOauthResult
    if (!r) return
    w.__chironOauthResult = undefined
    const label = r.provider === 'google' ? 'Google'
      : r.provider === 'microsoft' ? 'Microsoft' : t('settings.email.oauthProvider')
    if (r.status === 'ok') {
      setMsg(t('settings.email.oauthOk', { label }))
      setErr('')
      setAdding(false)
      setEditingId(null)
      void load()

      if (r.provider === 'google') setSyncSetup(true)
    } else {
      setErr(t('settings.email.oauthFail', { label }))
    }
  }, [load])

  useEffect(() => { consumeOauthResult() }, [consumeOauthResult])

  const reveal = useCallback(() => {

    setTimeout(() => {
      rootRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' })
      setFlash(true)
      if (flashTimer.current) clearTimeout(flashTimer.current)
      flashTimer.current = setTimeout(() => setFlash(false), 1900)
    }, 90)
  }, [])

  useEffect(() => {
    const onGoto = (e: Event) => {
      if ((e as CustomEvent<string>).detail === 'email') {

        const w = window as unknown as { __chironPendingSettingsSection?: string }
        if (w.__chironPendingSettingsSection === 'email') {
          w.__chironPendingSettingsSection = undefined
        }
        consumeOauthResult()
        reveal()
      }
    }
    window.addEventListener('chiron-settings-goto', onGoto)
    const w = window as unknown as { __chironPendingSettingsSection?: string }
    if (w.__chironPendingSettingsSection === 'email') {
      w.__chironPendingSettingsSection = undefined
      reveal()
    }
    return () => window.removeEventListener('chiron-settings-goto', onGoto)
  }, [reveal, consumeOauthResult])

  useEffect(() => () => { if (flashTimer.current) clearTimeout(flashTimer.current) }, [])

  const notifyChanged = () => window.dispatchEvent(new CustomEvent('chiron-email-changed'))

  const doActivate = async (id: string) => {
    setErr(''); setMsg('')
    try {
      await activateEmailAccount(id)
      await load()
      notifyChanged()
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : t('email.activateFail'))
    }
  }

  const doDisconnect = async () => {
    if (!confirmCut) return
    setCutBusy(true); setErr(''); setMsg('')
    try {
      await disconnectEmailAccount(confirmCut)
      setConfirmCut(null)
      await load()
      setMsg(t('settings.email.disconnectMsg'))
      notifyChanged()
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : t('settings.email.disconnectFail'))
      setConfirmCut(null)
    } finally { setCutBusy(false) }
  }

  const editingAccount = accounts.find((a) => a.id === editingId) ?? null
  const cutAccount = accounts.find((a) => a.id === confirmCut) ?? null

  return (
    <div ref={rootRef} className={`settings-goto${flash ? ' flash' : ''}`}>
      <Section icon="mail" title={t('settings.email.title')}>
        {emailLocked && (
          <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 10, padding: '14px 0' }}>
            <Icon name="lock" size={26} />
            <div style={{ fontWeight: 600 }}>{t('pin.title')}</div>
            <p className="desc" style={{ margin: 0, textAlign: 'center' }}>{t('settings.email.lockedNote')}</p>
            <PinPad error={pinErr} errorNonce={pinNonce} onSubmit={async (pin) => {
              const r = await verifyPin('email', pin)
              if (!r.ok) {
                setPinErr(r.throttled ? t('pin.tooMany') : t('pin.wrong'))
                setPinNonce((n) => n + 1)
              }
            }} />
          </div>
        )}
        {!loaded && !loadErr && !emailLocked && <p className="desc" style={{ margin: 0 }}>{t('settings.email.loading')}</p>}
        {!loaded && loadErr && !emailLocked && (
          <div>
            <p className="err" style={{ margin: '0 0 6px' }}>{t('settings.email.loadErr')}{loadErr}</p>
            <button type="button" className="btn-ghost small" onClick={() => void load()}>
              {t('common.retry')}
            </button>
          </div>
        )}
        {loaded && accounts.length > 0 && !adding && !editingId && (
          <div>
            {accounts.map((a) => {

              // scopes: both OAuth providers are granted mail scopes

              const provider = a.auth_type === 'oauth'
                ? (a.oauth_provider === 'microsoft' ? 'microsoft' : 'google')
                : 'imap'
              const typeLabel = provider === 'google' ? 'Google'
                : provider === 'microsoft' ? 'Microsoft' : t('settings.email.typeImap')
              const isActive = a.id === activeId
              return (
                <div key={a.id ?? a.email} style={{ marginBottom: 16 }}>
                  <div className="email-acct-row">
                    <span className="email-acct-logo"><ProviderLogo provider={provider} size={21} /></span>
                    <div className="email-acct-main">
                      <div className="email-acct-addr">{a.email || a.username || '-'}</div>
                      <div className="email-acct-sub">
                        <span>{typeLabel}</span>
                        <span className="email-chip on">{t('settings.email.connected')}</span>
                        {isActive && <span className="email-chip on">{t('email.active')}</span>}
                        <span className="email-chip"><Icon name="mail" size={11} /> Email</span>
                      </div>
                    </div>
                  </div>
                  {a.auth_type !== 'oauth' && (
                    <>
                      <div className="kv-row" style={{ marginTop: 8 }}><span className="k">{t('settings.email.imapServer')}</span><span className="v">{a.imap_host}:{a.imap_port}</span></div>
                      <div className="kv-row"><span className="k">{t('settings.email.smtpServer')}</span><span className="v">{a.smtp_host}:{a.smtp_port}</span></div>
                      <div className="kv-row"><span className="k">{t('settings.email.username')}</span><span className="v">{a.username || '-'}</span></div>
                    </>
                  )}
                  {a.auth_type === 'oauth' && (
                    <p className="desc" style={{ marginTop: 10 }}>
                      {t('settings.email.oauthNote')}
                    </p>
                  )}
                  {a.auth_type === 'oauth' && a.oauth_provider === 'google' && (
                    <GoogleSyncBlock account={a} onChanged={() => void load()} />
                  )}
                  <div style={{ marginTop: 12, display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                    {!isActive && (
                      <button type="button" className="btn-ghost small" onClick={() => void doActivate(a.id ?? '')}>
                        {t('email.setActive')}
                      </button>
                    )}
                    {a.auth_type !== 'oauth' && (
                      <button type="button" className="btn-ghost small" onClick={() => { setMsg(''); setErr(''); setEditingId(a.id ?? null) }}>
                        <Icon name="square-pen" size={13} /> {t('settings.email.editSettings')}
                      </button>
                    )}
                    <button type="button" className="btn-danger small"
                      onClick={() => { setMsg(''); setErr(''); setConfirmCut(a.id ?? null) }}>
                      {t('settings.email.disconnect')}
                    </button>
                  </div>
                </div>
              )
            })}
            <button type="button" className="btn-ghost" style={{ width: '100%', marginTop: 2, height: 40 }}
              onClick={() => { setMsg(''); setErr(''); setAdding(true) }}>
              {t('email.addAccount')}
            </button>
            {msg && <p className="ok-msg">{msg}</p>}
            {err && <p className="err">{err}</p>}
          </div>
        )}
        {loaded && (adding || editingId) && (
          <div>
            {adding && (
              <p className="desc" style={{ fontWeight: 600, marginBottom: 10 }}>{t('ea.addTitle')}</p>
            )}
            <EmailAccountForm embedded hideOauth={false} mode={adding ? 'add' : 'edit'}
              account={adding ? { configured: false } : (editingAccount ?? { configured: false })}
              onSaved={() => {
                const wasAdding = adding
                setAdding(false)
                setEditingId(null)
                setMsg(wasAdding ? t('email.accountAdded') : t('settings.email.savedMsg'))
                setErr('')
                void load()
                notifyChanged()
              }}
              onCancel={() => { setAdding(false); setEditingId(null) }} />
            {msg && <p className="ok-msg">{msg}</p>}
            {err && <p className="err">{err}</p>}
          </div>
        )}
        {loaded && accounts.length === 0 && !adding && (
          <div>
            <p className="desc">
              {t('settings.email.notConnectedDesc')}
            </p>
            <OAuthButtons />
            <button type="button" className="btn-ghost" style={{ width: '100%', marginTop: 10, height: 40 }}
              aria-expanded={manualOpen}
              onClick={() => setManualOpen((o) => !o)}>
              {t('settings.email.manualBtn')}
              <Icon name="chevron-down" size={15}
                style={{ transform: manualOpen ? 'rotate(180deg)' : 'none', transition: 'transform 0.2s ease' }} />
            </button>
            <div className={`collapse-wrap${manualOpen ? ' open' : ''}`}>
              <div className="collapse-inner">
                <div style={{ paddingTop: 12 }}>
                  <p className="desc" style={{ margin: '0 0 10px' }}>{t('settings.email.manualIntro')}</p>
                  <EmailAccountForm embedded hideOauth mode="add" account={{ configured: false }}
                    onSaved={() => {
                      setManualOpen(false)
                      setMsg(t('email.accountAdded'))
                      setErr('')
                      void load()
                      notifyChanged()
                    }}
                    onCancel={() => setManualOpen(false)} />
                </div>
              </div>
            </div>
            {msg && <p className="ok-msg">{msg}</p>}
            {err && <p className="err">{err}</p>}
          </div>
        )}
        {confirmCut && cutAccount && (
          <Dialog title={t('settings.email.disconnectTitle')} danger busy={cutBusy}
            confirmLabel={t('settings.email.disconnect')} cancelLabel={t('common.cancel')}
            onConfirm={() => void doDisconnect()}
            onCancel={() => setConfirmCut(null)}>
            {t('settings.email.disconnectBodyA')}<b>{cutAccount.email || cutAccount.username}</b>{t('settings.email.disconnectBodyB')}
          </Dialog>
        )}
        {syncSetup && (() => {
          const g = accounts.find((a) => a.auth_type === 'oauth' && a.oauth_provider === 'google')
          return g ? (
            <SyncSetupDialog account={g}
              onClose={() => setSyncSetup(false)}
              onSaved={() => { setSyncSetup(false); void load() }} />
          ) : null
        })()}
      </Section>
      <OAuthConfigSection />
    </div>
  )
}

const USAGE_COLORS: Record<string, string> = {
  system: '#a08b6d',
  userData: '#b0501e',
  mediaLocal: '#d9a441',
  library: '#7d8c5c',
  cache: '#5c7d8c',
  mediaR2: '#a26769',
  libraryR2: '#4f772d',
  backupR2: '#6d597a',
  others: '#c9c2b8',
  othersR2: '#8d8578',
}

function fmtBytes(n: number): string {
  if (!n || n <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let v = n
  let i = 0
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++ }
  const s = v >= 100 ? v.toFixed(0) : v >= 10 ? v.toFixed(1) : v.toFixed(2)
  return `${s.replace(/\.0+$|(\.\d)0$/, '$1')} ${units[i]}`
}

function UsagePie({ cats }: { cats: Array<{ key: string; bytes: number }> }) {
  const total = cats.reduce((a, c) => a + c.bytes, 0)
  const target = cats.map((c) => (total > 0 ? c.bytes / total : 0))
  const targetKey = cats.map((c) => c.key).join(',')
  const [fracs, setFracs] = useState<number[]>(() => target.map(() => 0))
  const fracsRef = useRef<number[]>(target.map(() => 0))

  useEffect(() => {
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches
    if (reduced) {
      fracsRef.current = target
      setFracs(target)
      return
    }
    const from = fracsRef.current.length === target.length ? [...fracsRef.current] : target.map(() => 0)
    const start = performance.now()
    const durMs = 650
    let raf = 0
    const tick = (now: number) => {
      const p = Math.min(1, (now - start) / durMs)
      const e = 1 - Math.pow(1 - p, 3)
      const next = target.map((tv, i) => (from[i] ?? 0) + (tv - (from[i] ?? 0)) * e)
      fracsRef.current = next
      setFracs(next)
      if (p < 1) raf = requestAnimationFrame(tick)
    }
    raf = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(raf)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [targetKey, total])

  const R = 78
  const C = 2 * Math.PI * R
  let acc = 0
  const segs = cats.map((c, i) => {
    const f = fracs[i] ?? 0
    const startFrac = acc
    acc += f
    const gap = cats.length > 1 ? 1.5 : 0
    const len = Math.max(0, f * C - gap)
    return (
      <circle key={c.key} cx={95} cy={95} r={R} fill="none"
        stroke={USAGE_COLORS[c.key] || '#999'} strokeWidth={25}
        strokeDasharray={`${len} ${C - len}`}
        strokeDashoffset={-startFrac * C}
        transform="rotate(-90 95 95)" />
    )
  })
  return (
    <svg className="usage-pie" viewBox="0 0 190 190" width={190} height={190} role="img">
      {segs}
    </svg>
  )
}

function StorageUsagePanel() {
  const { t, locale } = useT()
  const [stats, setStats] = useState<StorageStats | null>(null)
  const [loadErr, setLoadErr] = useState('')
  const [backupBusy, setBackupBusy] = useState(false)
  const [backupMsg, setBackupMsg] = useState('')
  const [backupErr, setBackupErr] = useState('')
  const [cacheBusy, setCacheBusy] = useState(false)
  const [cacheConfirm, setCacheConfirm] = useState(false)
  const [cacheMsg, setCacheMsg] = useState('')
  const [cacheErr, setCacheErr] = useState('')

  const [mig, setMig] = useState<StorageMigrationInfo | null>(null)
  const [migConfirm, setMigConfirm] = useState(false)
  const [migErr, setMigErr] = useState('')
  const migWasRunning = useRef(false)

  const load = useCallback(async () => {
    try {
      setStats(await getStorageStats())
      setLoadErr('')
    } catch (ex) {
      setLoadErr(ex instanceof Error ? ex.message : t('settings.usage.loadFail'))
    }
  }, [])

  useEffect(() => { void load() }, [load])

  const loadMig = useCallback(async () => {
    try {
      const info = await getStorageMigration()
      setMig(info)
      if (migWasRunning.current && !info.running) void load()
      migWasRunning.current = info.running
    } catch {  }
  }, [load ])

  useEffect(() => { void loadMig() }, [loadMig])

  useEffect(() => {
    if (!mig?.running) return
    const id = window.setInterval(() => { void loadMig() }, 2000)
    return () => window.clearInterval(id)
  }, [mig?.running, loadMig])

  const startMig = async () => {
    setMigConfirm(false)
    setMigErr('')
    try {
      setMig(await startStorageMigration())
      migWasRunning.current = true
    } catch {
      setMigErr(t('settings.usage.migStartFail'))
    }
  }

  const doBackup = async () => {
    setBackupBusy(true); setBackupMsg(''); setBackupErr('')
    try {
      const r = await runStorageBackup()
      setBackupMsg(t('settings.usage.backupDone', { n: r.results.length }))
      await load()
    } catch (ex) {
      setBackupErr(ex instanceof Error ? ex.message : t('settings.usage.backupFail'))
    } finally { setBackupBusy(false) }
  }

  const doClearCache = async () => {
    setCacheConfirm(false)
    setCacheBusy(true); setCacheMsg(''); setCacheErr('')
    try {
      const r = await clearStorageCache()
      setCacheMsg(t('settings.usage.cacheFreed', { size: fmtBytes(r.freedBytes) }))
      await load()
    } catch (ex) {
      setCacheErr(ex instanceof Error ? ex.message : t('settings.usage.cacheFail'))
    } finally { setCacheBusy(false) }
  }

  const cats = stats?.categories ?? []
  const cacheBytes = cats.find((c) => c.key === 'cache')?.bytes ?? 0
  const total = stats?.totalBytes ?? 0
  const r2 = stats?.r2 ?? null
  const quotaLabel = r2 ? fmtBytes(r2.quotaBytes) : '10 GB'
  const pct = (b: number) => (total > 0 ? `${((b / total) * 100).toFixed(1).replace(/\.0$/, '')}%` : '0%')
  const r2Row = (label: string, bytes: number) => (
    <div className="usage-r2-row">
      <span className="usage-r2-label">{label}</span>
      <span className="usage-r2-bar">
        <span className="usage-r2-fill" style={{ width: `${r2 ? Math.min(100, (bytes / r2.quotaBytes) * 100) : 0}%` }} />
      </span>
    </div>
  )

  return (
    <>
      <Section icon="archive" title={t('settings.usage.title')}>
        <p className="desc">{t('settings.usage.desc')}</p>
        {stats === null && !loadErr && <p className="desc" style={{ margin: 0 }}>{t('settings.usage.loading')}</p>}
        {stats === null && loadErr && (
          <div>
            <p className="err" style={{ margin: '0 0 6px' }}>{loadErr}</p>
            <button type="button" className="btn-ghost small" onClick={() => void load()}>{t('common.retry')}</button>
          </div>
        )}
        {stats !== null && (
          <div>
            <div className="usage-headline">
              <span className="usage-total">{fmtBytes(total)}</span>
              <span className="usage-total-label">{t('settings.usage.total')}</span>
              <span style={{ flex: 1 }} />
              <button type="button" className="btn-ghost small" onClick={() => void load()}>
                <Icon name="refresh-cw" size={13} /> {t('settings.usage.refresh')}
              </button>
            </div>
            <div className="usage-main">
              <UsagePie cats={cats} />
              <div className="usage-legend">
                {cats.map((c) => (
                  <div key={c.key} className="usage-legend-row">
                    <span className="usage-dot" style={{ background: USAGE_COLORS[c.key] || '#999' }} />
                    <span className="usage-legend-name">{t(`settings.usage.cat.${c.key}` as never)}</span>
                    <span className="usage-legend-size">{fmtBytes(c.bytes)}</span>
                    <span className="usage-legend-pct">{pct(c.bytes)}</span>
                  </div>
                ))}
              </div>
            </div>
            {cacheBytes > 0 && (
              <div style={{ display: 'flex', gap: 10, alignItems: 'center', marginTop: 12 }}>
                <p className="desc" style={{ margin: 0, flex: 1 }}>{t('settings.usage.cacheNote')}</p>
                <button type="button" className="btn-ghost small" disabled={cacheBusy} onClick={() => setCacheConfirm(true)}>
                  {t('settings.usage.clearCache')} · {fmtBytes(cacheBytes)}
                </button>
              </div>
            )}
            {cacheMsg && <p className="desc" style={{ margin: '8px 0 0' }}>{cacheMsg}</p>}
            {cacheErr && <p className="err" style={{ margin: '8px 0 0' }}>{cacheErr}</p>}
            {cacheConfirm && (
              <Dialog title={t('settings.usage.clearCache')}
                confirmLabel={t('settings.usage.clearCache')} cancelLabel={t('common.cancel')}
                onConfirm={() => void doClearCache()} onCancel={() => setCacheConfirm(false)}>
                <p className="desc" style={{ margin: 0 }}>{t('settings.usage.cacheNote')}</p>
              </Dialog>
            )}
            {r2 && (
              <div className="usage-r2">
                <p className="desc" style={{ margin: '0 0 6px' }}>{t('settings.usage.r2Bucket', { bucket: r2.bucket })}</p>
                {r2Row(t('settings.usage.r2Media', { used: fmtBytes(r2.parts.media), quota: quotaLabel }), r2.parts.media)}
                {r2Row(t('settings.usage.r2Docs', { used: fmtBytes(r2.parts.library), quota: quotaLabel }), r2.parts.library)}
                {r2Row(t('settings.usage.r2Backup', { used: fmtBytes(r2.parts.backup), quota: quotaLabel }), r2.parts.backup)}
                {r2Row(t('settings.usage.r2Total', { used: fmtBytes(r2.totalBytes), quota: quotaLabel }), r2.totalBytes)}
                <p className="desc" style={{ margin: '6px 0 0' }}>{t('settings.usage.r2SharedNote')}</p>
              </div>
            )}
          </div>
        )}
      </Section>
      {mig?.configured && (mig.pending.files > 0 || mig.running || (mig.state?.failed ?? 0) > 0) && (
        <Section icon="archive" title={t('settings.usage.migTitle')}>
          {mig.pending.files > 0 && (
            <p className="desc" style={{ marginTop: 0 }}>
              {t('settings.usage.migPending', { files: mig.pending.files, size: fmtBytes(mig.pending.bytes) })}
            </p>
          )}
          {mig.state && (mig.running || mig.state.done > 0) && (
            <div style={{ marginBottom: 10 }}>
              <div className="usage-r2-row">
                <span className="usage-r2-label">
                  {t('settings.usage.migProgress', { done: mig.state.done, total: mig.state.total })}
                </span>
                <span className="usage-r2-bar">
                  <span className="usage-r2-fill" style={{
                    width: `${mig.state.total > 0 ? Math.min(100, (mig.state.done / mig.state.total) * 100) : 0}%`,
                    transition: 'width 0.4s ease',
                  }} />
                </span>
              </div>
            </div>
          )}
          {!mig.running && mig.state?.status === 'failed' && mig.state.failed > 0 && (
            <p className="desc">{t('settings.usage.migFailed', { n: mig.state.failed })}</p>
          )}
          {migErr && <p className="err">{migErr}</p>}
          <button type="button" className="btn-primary" disabled={mig.running}
            style={{ width: 'auto', padding: '0 22px' }} onClick={() => setMigConfirm(true)}>
            {t('settings.usage.migTitle')}
          </button>
          {migConfirm && (
            <Dialog title={t('settings.usage.migTitle')}
              confirmLabel={t('common.continue')} cancelLabel={t('common.cancel')}
              onConfirm={() => void startMig()} onCancel={() => setMigConfirm(false)}>
              <p className="desc" style={{ margin: 0 }}>{t('settings.usage.migConfirm')}</p>
            </Dialog>
          )}
        </Section>
      )}
      <Section icon="archive" title={t('settings.usage.backupTitle')}>
        <p className="desc">{t('settings.usage.backupDesc')}</p>
        {stats !== null && (
          <p className="desc" style={{ margin: '0 0 10px' }}>
            {stats.backup.lastAt
              ? t('settings.usage.lastBackup', {
                  when: new Intl.DateTimeFormat(locale, { day: 'numeric', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit' }).format(new Date(stats.backup.lastAt * 1000)),
                })
              : t('settings.usage.neverBackup')}
          </p>
        )}
        <button type="button" className="btn-primary" disabled={backupBusy}
          style={{ width: 'auto', padding: '0 22px' }} onClick={() => void doBackup()}>
          {backupBusy ? t('settings.usage.backupRunning') : t('settings.usage.backupNow')}
        </button>
        {backupMsg && <p className="ok-msg">{backupMsg}</p>}
        {backupErr && <p className="err">{backupErr}</p>}
      </Section>
    </>
  )
}

function StoragePanel() {
  const { t } = useT()
  const [hidden, setHidden] = useState(false)
  const [info, setInfo] = useState<StorageConfigInfo | null>(null)
  const [loadErr, setLoadErr] = useState('')
  const [editing, setEditing] = useState(false)
  const [endpoint, setEndpoint] = useState('')
  const [bucket, setBucket] = useState('')
  const [accountId, setAccountId] = useState('')
  const [accessKey, setAccessKey] = useState('')
  const [secretKey, setSecretKey] = useState('')
  const [busy, setBusy] = useState(false)
  const [testing, setTesting] = useState(false)
  const [msg, setMsg] = useState('')
  const [err, setErr] = useState('')
  const [testMsg, setTestMsg] = useState('')
  const [testOk, setTestOk] = useState<boolean | null>(null)
  const [confirmClear, setConfirmClear] = useState(false)
  const [clearBusy, setClearBusy] = useState(false)

  const load = useCallback(async () => {
    try {
      const inf = await storageConfigInfo()
      if (!inf) { setHidden(true); return }
      setInfo(inf)
      setLoadErr('')
      setEndpoint(inf.endpoint)
      setBucket(inf.bucket)
      setAccountId(inf.account_id)
      setAccessKey('')
      setSecretKey('')
    } catch (ex) {
      setLoadErr(ex instanceof Error ? ex.message : t('settings.storage.loadFail'))
    }
  }, [])

  useEffect(() => { void load() }, [load])

  if (hidden) return null

  const formBody = () => ({
    endpoint: endpoint.trim(), bucket: bucket.trim(), account_id: accountId.trim(),
    access_key: accessKey.trim(), secret_key: secretKey.trim(),
  })

  const doSave = async (e: React.FormEvent) => {
    e.preventDefault()
    setBusy(true); setMsg(''); setErr('')
    try {
      const inf = await storageConfigSave(formBody())
      setInfo(inf)
      setEditing(false)
      setAccessKey(''); setSecretKey('')
      setMsg(t('settings.storage.savedMsg'))
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : t('settings.storage.loadFail'))
    } finally { setBusy(false) }
  }

  const doTest = async () => {
    setTesting(true); setTestMsg(''); setTestOk(null)
    try {
      const r = await storageConfigTest(formBody())
      setTestOk(r.ok)
      setTestMsg(r.ok ? t('settings.storage.testOk', { detail: r.detail }) : t('settings.storage.testFail', { detail: r.detail }))
    } catch (ex) {
      setTestOk(false)
      setTestMsg(t('settings.storage.testFail', { detail: ex instanceof Error ? ex.message : '' }))
    } finally { setTesting(false) }
  }

  const doClear = async () => {
    setClearBusy(true); setMsg(''); setErr('')
    try {
      const inf = await storageConfigClear()
      setInfo(inf)
      setConfirmClear(false)
      setEditing(false)
      setEndpoint(''); setBucket(''); setAccountId(''); setAccessKey(''); setSecretKey('')
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : t('settings.storage.loadFail'))
      setConfirmClear(false)
    } finally { setClearBusy(false) }
  }

  const showForm = editing || (info !== null && !info.configured)
  return (
    <Section icon="archive" title={t('settings.storage.title')}>
      <p className="desc">{t('settings.storage.desc')}</p>
      {info === null && !loadErr && <p className="desc" style={{ margin: 0 }}>{t('common.loading')}</p>}
      {info === null && loadErr && (
        <div>
          <p className="err" style={{ margin: '0 0 6px' }}>{loadErr}</p>
          <button type="button" className="btn-ghost small" onClick={() => void load()}>{t('common.retry')}</button>
        </div>
      )}
      {info !== null && !showForm && (
        <div>
          <div className="kv-row"><span className="k">{t('settings.storage.mode')}</span>
            <span className="v" style={{ color: 'var(--ok)' }}>{t('settings.storage.modeR2')}</span></div>
          <div className="kv-row"><span className="k">{t('settings.storage.endpoint')}</span><span className="v">{info.endpoint || '-'}</span></div>
          <div className="kv-row"><span className="k">{t('settings.storage.bucket')}</span><span className="v">{info.bucket || '-'}</span></div>
          <div className="kv-row"><span className="k">{t('settings.storage.accountId')}</span><span className="v">{info.account_id || '-'}</span></div>
          <div className="kv-row"><span className="k">{t('settings.storage.accessKey')}</span><span className="v">{info.access_key_tail ? `••••${info.access_key_tail}` : '-'}</span></div>
          <div style={{ marginTop: 12, display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <button type="button" className="btn-ghost small" onClick={() => { setMsg(''); setErr(''); setTestMsg(''); setTestOk(null); setEditing(true) }}>
              <Icon name="square-pen" size={13} /> {t('settings.storage.editBtn')}
            </button>
            <button type="button" className="btn-ghost small" style={{ color: 'var(--danger)' }}
              onClick={() => { setMsg(''); setErr(''); setConfirmClear(true) }}>
              {t('settings.storage.clearBtn')}
            </button>
          </div>
          {msg && <p className="ok-msg">{msg}</p>}
          {err && <p className="err">{err}</p>}
        </div>
      )}
      {info !== null && showForm && (
        <form onSubmit={(e) => void doSave(e)}>
          <div className="kv-row" style={{ marginBottom: 10 }}><span className="k">{t('settings.storage.mode')}</span>
            <span className="v">{info.configured ? t('settings.storage.modeR2') : t('settings.storage.modeLocal')}</span></div>
          <div className="field">
            <label>{t('settings.storage.endpoint')}</label>
            <input value={endpoint} onChange={(e) => setEndpoint(e.target.value)}
              placeholder="https://&lt;account&gt;.r2.cloudflarestorage.com" autoComplete="off" />
            <p className="desc" style={{ margin: '4px 0 0' }}>{t('settings.storage.endpointHint')}</p>
          </div>
          <div className="field">
            <label>{t('settings.storage.bucket')}</label>
            <input value={bucket} onChange={(e) => setBucket(e.target.value)} placeholder="chiron-media" autoComplete="off" />
          </div>
          <div className="field">
            <label>{t('settings.storage.accountId')}</label>
            <input value={accountId} onChange={(e) => setAccountId(e.target.value)} autoComplete="off" />
          </div>
          <div className="field">
            <label>{t('settings.storage.accessKey')}{info.access_key_tail ? ` ${t('settings.storage.keySaved')}` : ''}</label>
            <input value={accessKey} onChange={(e) => setAccessKey(e.target.value)}
              placeholder={info.access_key_tail ? `••••${info.access_key_tail}` : ''} autoComplete="off" />
          </div>
          <div className="field">
            <label>{t('settings.storage.secretKey')}{info.has_secret ? ` ${t('settings.storage.keySaved')}` : ''}</label>
            <input type="password" value={secretKey} onChange={(e) => setSecretKey(e.target.value)}
              placeholder={info.has_secret ? '••••••••' : ''} autoComplete="off" />
          </div>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
            <button className="btn-primary" disabled={busy} style={{ width: 'auto', padding: '0 22px' }}>
              {busy ? t('settings.storage.saving') : t('settings.storage.saveBtn')}
            </button>
            <button type="button" className="btn-ghost small" disabled={testing} onClick={() => void doTest()}>
              {testing ? t('settings.storage.testing') : t('settings.storage.testBtn')}
            </button>
            {info.configured && (
              <button type="button" className="btn-ghost small" onClick={() => setEditing(false)}>{t('common.cancel')}</button>
            )}
          </div>
          {testMsg && <p className={testOk ? 'ok-msg' : 'err'}>{testMsg}</p>}
          {msg && <p className="ok-msg">{msg}</p>}
          {err && <p className="err">{err}</p>}
        </form>
      )}
      {confirmClear && (
        <Dialog title={t('settings.storage.clearTitle')} danger busy={clearBusy}
          confirmLabel={t('settings.storage.clearBtn')} cancelLabel={t('common.cancel')}
          onConfirm={() => void doClear()}
          onCancel={() => setConfirmClear(false)}>
          {t('settings.storage.clearBody')}
        </Dialog>
      )}
    </Section>
  )
}

function UsersPanel({ isAdmin, me: meProp }: { isAdmin: boolean; me: string }) {
  const { t } = useT()
  const [me, setMe] = useState(meProp)

  const [users, setUsers] = useState<ProfileInfo[] | null>(null)
  const [listErr, setListErr] = useState('')
  const [name, setName] = useState('')
  const [dispName, setDispName] = useState('')
  const [pass, setPass] = useState('')
  const [msg, setMsg] = useState('')
  const [err, setErr] = useState('')
  const [busy, setBusy] = useState(false)
  const [rowBusy, setRowBusy] = useState('')
  const [renameOf, setRenameOf] = useState<ProfileInfo | null>(null)
  const [renameVal, setRenameVal] = useState('')
  const [renameErr, setRenameErr] = useState('')
  const [dispOf, setDispOf] = useState<ProfileInfo | null>(null)
  const [dispVal, setDispVal] = useState('')
  const [dispErr, setDispErr] = useState('')
  const [resetOf, setResetOf] = useState<ProfileInfo | null>(null)
  const [resetVal, setResetVal] = useState('')
  const [resetErr, setResetErr] = useState('')
  const [deleteOf, setDeleteOf] = useState<ProfileInfo | null>(null)
  const [openReg, setOpenReg] = useState<boolean | null>(null)
  const [openRegBusy, setOpenRegBusy] = useState(false)
  const [dlgBusy, setDlgBusy] = useState(false)

  const load = useCallback(async () => {
    try {
      setUsers(await listUsers())
      setListErr('')
    } catch (ex) {

      setListErr(ex instanceof Error ? ex.message : t('settings.users.loadFail'))
    }
  }, [])

  useEffect(() => { void load() }, [load])
  useEffect(() => { void getOpenRegister().then(setOpenReg) }, [])

  const toggleOpenRegister = async () => {
    if (openReg === null || openRegBusy) return
    setOpenRegBusy(true); setErr('')
    try {
      setOpenReg(await setOpenRegister(!openReg))
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : t('settings.users.openRegisterFail'))
    } finally { setOpenRegBusy(false) }
  }

  if (!isAdmin) {

    return (
      <Section icon="users" title={t('settings.users.title')}>
        <p className="desc" style={{ margin: 0 }}>{t('settings.users.adminOnly')}</p>
      </Section>
    )
  }

  const submit = async (e: React.FormEvent) => {
    e.preventDefault()
    setMsg(''); setErr('')
    if (!passwordOk(pass)) { setErr(t('settings.users.errShortPass')); return }
    setBusy(true)
    try {
      await createUser(name.trim(), pass, dispName.trim())
      setMsg(t('settings.users.msgCreated', { name: name.trim() }))
      setName(''); setDispName(''); setPass('')
      await load()
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : t('settings.users.errCreate'))
    } finally { setBusy(false) }
  }

  const changeRole = async (u: ProfileInfo, role: string) => {
    if (role === u.role) return
    setRowBusy(u.username); setMsg(''); setErr('')
    try {
      await setUserRole(u.username, role)
      setMsg(t('settings.users.msgRole', { name: u.username, role: roleLabel(t, role) }))
      await load()
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : t('settings.users.errRole'))
      await load()
    } finally { setRowBusy('') }
  }

  const saveRename = async () => {
    if (!renameOf) return
    const v = renameVal.trim()
    if (!v) { setRenameErr(t('settings.users.errEmptyUsername')); return }
    if (v === renameOf.username) { setRenameOf(null); return }
    setDlgBusy(true); setRenameErr('')
    try {
      const updated = await renameUser(renameOf.username, v)
      if (renameOf.username === me) setMe(updated.username)
      setMsg(t('settings.users.msgRenamed', { old: renameOf.username, name: updated.username }))
      setRenameOf(null)
      await load()
    } catch (ex) {
      setRenameErr(ex instanceof Error ? ex.message : t('settings.users.errRename'))
    } finally { setDlgBusy(false) }
  }

  const saveDisp = async () => {
    if (!dispOf) return
    setDlgBusy(true); setDispErr('')
    try {
      const updated = await setUserDisplayName(dispOf.username, dispVal.trim())
      setMsg(updated.display_name
        ? t('settings.users.msgDispSet', { user: dispOf.username, name: updated.display_name })
        : t('settings.users.msgDispCleared', { user: dispOf.username }))
      setDispOf(null)
      await load()
    } catch (ex) {
      setDispErr(ex instanceof Error ? ex.message : t('settings.users.errDisp'))
    } finally { setDlgBusy(false) }
  }

  const saveReset = async () => {
    if (!resetOf) return
    if (!passwordOk(resetVal)) { setResetErr(t('settings.users.errShortNewPass')); return }
    setDlgBusy(true); setResetErr('')
    try {
      await resetUserPassword(resetOf.username, resetVal)
      setMsg(t('settings.users.msgReset', { user: resetOf.username }))
      setResetOf(null)
    } catch (ex) {
      setResetErr(ex instanceof Error ? ex.message : t('settings.users.errReset'))
    } finally { setDlgBusy(false) }
  }

  const doDelete = async () => {
    if (!deleteOf) return
    setDlgBusy(true)
    try {
      await deleteUser(deleteOf.username)
      setMsg(t('settings.users.msgDeleted', { user: deleteOf.username }))
      setDeleteOf(null)
      await load()
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : t('settings.users.errDelete'))
      setDeleteOf(null)
    } finally { setDlgBusy(false) }
  }

  return (
    <Section icon="users" title={t('settings.users.title')}>
      <p className="desc">{t('settings.users.desc')}</p>
      <div className="open-register-row">
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ fontWeight: 650 }}>{t('settings.users.openRegister')}</div>
          <p className="desc" style={{ margin: '4px 0 0' }}>{t('settings.users.openRegisterDesc')}</p>
          {openReg !== null && (
            <p className="desc" style={{ margin: '6px 0 0', fontWeight: 600 }}>
              {t(openReg ? 'settings.users.openRegisterOn' : 'settings.users.openRegisterOff')}
            </p>
          )}
        </div>
        <button
          type="button"
          role="switch"
          aria-checked={!!openReg}
          aria-label={t('settings.users.openRegister')}
          className="switch"
          disabled={openReg === null || openRegBusy}
          onClick={() => void toggleOpenRegister()}
        />
      </div>
      <div style={{ marginBottom: 14 }}>
        {users === null && !listErr && (
          <p className="desc" style={{ margin: 0 }}>{t('settings.users.loading')}</p>
        )}
        {listErr && (
          <div style={{ marginBottom: users === null ? 0 : 10 }}>
            <p className="err" style={{ margin: '0 0 6px' }}>
              {users === null
                ? t('settings.users.loadErrFirst', { err: listErr })
                : t('settings.users.loadErrRefresh', { err: listErr })}
            </p>
            <button type="button" className="btn-ghost small" onClick={() => void load()}>
              {t('common.retry')}
            </button>
          </div>
        )}
        {users !== null && users.map((u) => {
          const self = u.username === me
          return (
            <div key={u.id || u.username} className="user-row">
              <Icon name="user" size={15} style={{ color: 'var(--muted)', flex: '0 0 auto' }} />
              <span style={{ flex: 1, minWidth: 80, display: 'flex', flexDirection: 'column' }}>
                <span style={{ fontWeight: 600 }}>{namaTampil(u)}{self ? t('settings.users.youSuffix') : ''}</span>
                <span style={{ fontSize: 12, color: 'var(--muted)' }}>{t('settings.users.loginPrefix', { username: u.username })}</span>
              </span>
              <Dropdown value={u.role} options={roleOptions(t)} minWidth={150}
                disabled={self || rowBusy === u.username}
                title={self ? t('settings.users.ownRoleLocked') : t('settings.users.changeRole')}
                onChange={(role) => void changeRole(u, role)} />
              <span style={{ display: 'inline-flex', gap: 6, flexWrap: 'wrap' }}>
                <button type="button" className="btn-ghost small"
                  onClick={() => { setDispOf(u); setDispVal(u.display_name ?? ''); setDispErr('') }}>
                  <Icon name="square-pen" size={13} /> {t('settings.users.changeDisplay')}
                </button>
                <button type="button" className="btn-ghost small"
                  onClick={() => { setRenameOf(u); setRenameVal(u.username); setRenameErr('') }}>
                  <Icon name="square-pen" size={13} /> {t('settings.users.changeUsername')}
                </button>
                <button type="button" className="btn-ghost small"
                  onClick={() => { setResetOf(u); setResetVal(''); setResetErr('') }}>
                  <Icon name="key" size={13} /> {t('settings.users.resetPassword')}
                </button>
                <button type="button" className="btn-ghost small" disabled={self}
                  title={self ? t('settings.users.deleteOwnLocked') : t('settings.users.deleteUser')}
                  onClick={() => setDeleteOf(u)}>
                  <Icon name="trash-2" size={13} /> {t('common.delete')}
                </button>
              </span>
            </div>
          )
        })}
        {users !== null && users.length === 0 && !listErr && (
          <p className="desc" style={{ margin: 0 }}>{t('settings.users.empty')}</p>
        )}
      </div>
      {msg && <p className="ok-msg" style={{ margin: '0 0 12px' }}>{msg}</p>}
      {err && <p className="err" style={{ margin: '0 0 12px' }}>{err}</p>}
      <form onSubmit={submit}>
        <div className="field">
          <label>{t('settings.users.newUsername')}</label>
          <input value={name} onChange={(e) => setName(e.target.value)} required autoComplete="off" />
        </div>
        <div className="field">
          <label>{t('settings.users.nameOptional')}</label>
          <input value={dispName} onChange={(e) => setDispName(e.target.value)} autoComplete="off" maxLength={80}
            placeholder={t('settings.users.namePlaceholder')} />
        </div>
        <div className="field">
          <label>{t('settings.users.tempPassword')}</label>
          <input type="password" value={pass} onChange={(e) => setPass(e.target.value)} required autoComplete="new-password" />
          <PasswordStrength value={pass} />
        </div>
        <button className="btn-primary" type="submit" disabled={busy} style={{ width: 'auto', padding: '0 22px' }}>
          {busy ? t('settings.users.creating') : t('settings.users.createBtn')}
        </button>
      </form>
      {renameOf && (
        <Dialog title={t('settings.users.changeUsername')} confirmLabel={t('common.save')} busy={dlgBusy}
          onCancel={() => setRenameOf(null)} onConfirm={() => void saveRename()}>
          <p className="desc">
            {t('settings.users.renameDescA')}<b>{renameOf.username}</b>{t('settings.users.renameDescB')}
          </p>
          <div className="field" style={{ marginBottom: 4 }}>
            <label>{t('settings.users.newUsername')}</label>
            <input value={renameVal} onChange={(e) => setRenameVal(e.target.value)} autoComplete="off" autoFocus
              onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); void saveRename() } }} />
          </div>
          {renameErr && <p className="err">{renameErr}</p>}
        </Dialog>
      )}
      {dispOf && (
        <Dialog title={t('settings.users.dispTitle')} confirmLabel={t('common.save')} busy={dlgBusy}
          onCancel={() => setDispOf(null)} onConfirm={() => void saveDisp()}>
          <p className="desc">
            {t('settings.users.dispDescA')}<b>{dispOf.username}</b>{t('settings.users.dispDescB')}
          </p>
          <div className="field" style={{ marginBottom: 4 }}>
            <label>{t('settings.users.dispLabel')}</label>
            <input value={dispVal} onChange={(e) => setDispVal(e.target.value)} autoComplete="off" autoFocus maxLength={80}
              onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); void saveDisp() } }} />
          </div>
          {dispErr && <p className="err">{dispErr}</p>}
        </Dialog>
      )}
      {resetOf && (
        <Dialog title={t('settings.users.resetTitle')} confirmLabel={t('settings.users.resetPassword')} busy={dlgBusy}
          onCancel={() => setResetOf(null)} onConfirm={() => void saveReset()}>
          <p className="desc">
            {t('settings.users.resetDescA')}<b>{resetOf.username}</b>{t('settings.users.resetDescB')}
          </p>
          <div className="field" style={{ marginBottom: 4 }}>
            <label>{t('settings.users.resetLabel')}</label>
            <input type="password" value={resetVal} onChange={(e) => setResetVal(e.target.value)} autoComplete="new-password" autoFocus
              onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); void saveReset() } }} />
            <PasswordStrength value={resetVal} />
          </div>
          {resetErr && <p className="err">{resetErr}</p>}
        </Dialog>
      )}
      {deleteOf && (
        <Dialog title={t('settings.users.deleteUser')} danger confirmLabel={t('settings.users.deleteUser')} busy={dlgBusy}
          onCancel={() => setDeleteOf(null)} onConfirm={() => void doDelete()}>
          <p className="desc">
            {t('settings.users.deleteBodyA')}<b>{deleteOf.username}</b>{t('settings.users.deleteBodyB')}<b>{t('settings.users.deleteBodyBold')}</b>{t('settings.users.deleteBodyC')}
          </p>
        </Dialog>
      )}
    </Section>
  )
}

function PasswordPanel() {
  const { t } = useT()
  const [cur, setCur] = useState('')
  const [next, setNext] = useState('')
  const [confirm, setConfirm] = useState('')
  const [msg, setMsg] = useState('')
  const [err, setErr] = useState('')
  const [busy, setBusy] = useState(false)

  const submit = async (e: React.FormEvent) => {
    e.preventDefault()
    setMsg(''); setErr('')
    if (!passwordOk(next)) { setErr(t('settings.password.errShort')); return }
    if (next !== confirm) { setErr(t('settings.password.errMismatch')); return }
    setBusy(true)
    try {
      const r = await fetch('/api/auth/profile/password', {
        method: 'PUT', credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ current_password: cur, new_password: next }),
      })
      const d = await r.json().catch(() => ({}))
      if (!r.ok) throw new Error(d.detail ?? t('settings.password.errFail'))
      setMsg(t('settings.password.ok'))
      setCur(''); setNext(''); setConfirm('')
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : t('settings.password.errFail'))
    } finally { setBusy(false) }
  }

  return (
    <Section icon="shield-check" title={t('settings.password.title')}>
      <form onSubmit={submit}>
        <div className="field">
          <label>{t('settings.password.current')}</label>
          <input type="password" value={cur} onChange={(e) => setCur(e.target.value)} required autoComplete="current-password" />
        </div>
        <div className="field">
          <label>{t('settings.password.new')}</label>
          <input type="password" value={next} onChange={(e) => setNext(e.target.value)} required autoComplete="new-password" />
          <PasswordStrength value={next} />
        </div>
        <div className="field">
          <label>{t('settings.password.repeat')}</label>
          <input type="password" value={confirm} onChange={(e) => setConfirm(e.target.value)} required autoComplete="new-password" />
        </div>
        <button className="btn-primary" type="submit" disabled={busy} style={{ width: 'auto', padding: '0 22px' }}>
          {busy ? t('settings.password.saving') : t('settings.password.btn')}
        </button>
        {msg && <p className="ok-msg">{msg}</p>}
        {err && <p className="err">{err}</p>}
      </form>
    </Section>
  )
}

interface HermesStatus {
  detected: boolean
  connect: boolean
  source_files: number
  last_sync: { at: string; files: number; chars: number } | null
}

function HermesPanel() {
  const { t, locale } = useT()
  const [st, setSt] = useState<HermesStatus | null>(null)
  const [loadFailed, setLoadFailed] = useState(false)
  const [msg, setMsg] = useState('')
  const [busy, setBusy] = useState(false)

  const load = async () => {
    try {
      const r = await fetch('/api/chiron/hermes/sync-status', { credentials: 'include' })
      if (r.ok) { setSt(await r.json()); setLoadFailed(false) } else { setLoadFailed(true) }
    } catch { setLoadFailed(true) }
  }
  useEffect(() => { void load() }, [])

  if (loadFailed && !st) {
    return (
      <Section icon="refresh-cw" title={t('settings.hermes.title')}>
        <p className="err" style={{ margin: '0 0 6px' }}>{t('settings.hermes.loadErr')}</p>
        <button type="button" className="btn-ghost small" onClick={() => void load()}>
          {t('common.retry')}
        </button>
      </Section>
    )
  }

  if (!st || !st.detected) return null

  const syncNow = async () => {
    setBusy(true); setMsg('')
    try {
      const r = await fetch('/api/chiron/hermes/sync', { method: 'POST', credentials: 'include' })
      const d = await r.json()
      setMsg(d.files > 0 ? t('settings.hermes.msgSynced', { files: d.files, chars: d.chars }) : t('settings.hermes.msgNone'))
      await load()
    } catch { setMsg(t('settings.hermes.msgFail')) } finally { setBusy(false) }
  }

  return (
    <Section icon="refresh-cw" title={t('settings.hermes.title')}>
      <p className="desc">
        {t('settings.hermes.descA')}
        {st.connect ? t('settings.hermes.descActive') : t('settings.hermes.descInactive')}
        {st.last_sync ? t('settings.hermes.lastSync', { when: new Date(st.last_sync.at).toLocaleDateString(locale) }) : ''}
      </p>
      <button className="btn-primary" style={{ width: 'auto', padding: '0 22px' }} onClick={syncNow} disabled={busy}>{busy ? t('settings.hermes.syncing') : t('settings.hermes.syncNow')}</button>
      {msg && <p className="ok-msg">{msg}</p>}
    </Section>
  )
}

interface MemoryDocRow {
  layer: string
  key: string
  exists: boolean
  updated_at: string | null
  entry_count: number
  backlog: number
}

interface MemoryStatus {
  trace_events: number
  backlog: number
  running: boolean
  last_run: { at: string; ok: boolean; surfaces: string[]; slots: string[]; error: string | null } | null
  docs: MemoryDocRow[]
}

const MEMORY_SLOTS = ['recent', 'profile', 'scope', 'preferences'] as const

function memorySlotLabel(t: TFunc, slot: string): string {
  const map: Record<string, string> = {
    recent: t('settings.memory.slotRecent'),
    profile: t('settings.memory.slotProfile'),
    scope: t('settings.memory.slotScope'),
    preferences: t('settings.memory.slotPreferences'),
  }
  return map[slot] ?? slot
}

function parseMemoryEntries(content: string): { id: string; text: string }[] {
  const out: { id: string; text: string }[] = []
  const re = /^-\s+(.*?)\s*(?:\[\^\d+\]\s*)*<!--\s*(m_[A-Z0-9]+)\s*-->\s*$/gm
  let m: RegExpExecArray | null
  while ((m = re.exec(content)) !== null) out.push({ id: m[2], text: m[1] })
  return out
}

function MemoryPanel() {
  const { t, locale } = useT()
  const [st, setSt] = useState<MemoryStatus | null>(null)
  const [loadFailed, setLoadFailed] = useState(false)
  const [msg, setMsg] = useState('')
  const [slot, setSlot] = useState<string>('profile')
  const [content, setContent] = useState<string | null>(null)
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState('')
  const [busy, setBusy] = useState(false)
  const [resetDlg, setResetDlg] = useState(false)
  const [view, setView] = useState<'docs' | 'graph'>('docs')
  const pollRef = useRef<number | null>(null)

  const load = useCallback(async () => {
    try {
      const r = await fetch('/api/chiron/memory/status', { credentials: 'include' })
      if (r.ok) { setSt(await r.json()); setLoadFailed(false) } else { setLoadFailed(true) }
    } catch { setLoadFailed(true) }
  }, [])

  const loadDoc = useCallback(async (s: string) => {
    setContent(null); setEditing(false)
    try {
      const r = await fetch(`/api/memory/doc/L3/${s}`, { credentials: 'include' })
      if (r.ok) { const d = await r.json(); setContent(typeof d.content === 'string' ? d.content : '') }
      else setContent('')
    } catch { setContent('') }
  }, [])

  useEffect(() => { void load() }, [load])
  useEffect(() => { void loadDoc(slot) }, [loadDoc, slot])
  useEffect(() => () => { if (pollRef.current) window.clearInterval(pollRef.current) }, [])

  if (loadFailed && !st) {
    return (
      <Section icon="brain" title={t('settings.memory.title')}>
        <p className="err" style={{ margin: '0 0 6px' }}>{t('settings.memory.loadErr')}</p>
        <button type="button" className="btn-ghost small" onClick={() => void load()}>
          {t('common.retry')}
        </button>
      </Section>
    )
  }
  if (!st) return null

  const l3docs = st.docs.filter((d) => d.layer === 'L3')
  const entries = content ? parseMemoryEntries(content) : []

  const consolidate = async () => {
    setBusy(true); setMsg('')
    try {
      const r = await fetch('/api/chiron/memory/consolidate', { method: 'POST', credentials: 'include' })
      if (!r.ok) throw new Error('start failed')
      const d = await r.json()
      setSt(d)
      if (pollRef.current) window.clearInterval(pollRef.current)
      pollRef.current = window.setInterval(async () => {
        try {
          const rr = await fetch('/api/chiron/memory/status', { credentials: 'include' })
          if (!rr.ok) return
          const dd = await rr.json()
          setSt(dd)
          if (!dd.running) {
            if (pollRef.current) window.clearInterval(pollRef.current)
            setBusy(false)
            setMsg(dd.last_run?.ok ? t('settings.memory.doneMsg') : '')
            void loadDoc(slot)
          }
        } catch {  }
      }, 3000)
    } catch { setMsg(t('settings.memory.failMsg')); setBusy(false) }
  }

  const saveDoc = async () => {
    setBusy(true)
    try {
      const r = await fetch(`/api/memory/doc/L3/${slot}`, {
        method: 'PUT', credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: draft }),
      })
      if (r.ok) { setContent(draft); setEditing(false); await load() }
    } finally { setBusy(false) }
  }

  const deleteEntry = async (id: string) => {
    setBusy(true)
    try {
      const r = await fetch(`/api/memory/doc/L3/${slot}/entry/${id}`, { method: 'DELETE', credentials: 'include' })
      if (r.ok) { await loadDoc(slot); await load() }
    } finally { setBusy(false) }
  }

  const resetDoc = async () => {
    setBusy(true)
    try {
      const r = await fetch(`/api/memory/doc/L3/${slot}/reset`, { method: 'POST', credentials: 'include' })
      if (r.ok) { setResetDlg(false); await loadDoc(slot); await load() }
    } finally { setBusy(false) }
  }

  return (
    <Section icon="brain" title={t('settings.memory.title')}>
      <p className="desc">{t('settings.memory.desc')}</p>
      <div className="kv-row"><span className="k">{t('settings.memory.traceEvents', { count: st.trace_events })}</span>
        <span className="v">{t('settings.memory.backlog', { count: st.backlog })}</span></div>
      <div className="kv-row"><span className="k">{t('settings.memory.lastRun', { when: st.last_run ? new Date(st.last_run.at).toLocaleString(locale) : t('settings.memory.never') })}</span>
        <span className="v">{st.running ? t('settings.memory.running') : ''}</span></div>
      {st.last_run && !st.last_run.ok && st.last_run.error && (
        <p className="err" style={{ margin: '6px 0 0' }}>{t('settings.memory.lastFailed', { error: st.last_run.error })}</p>
      )}
      <div style={{ marginTop: 10 }}>
        <button className="btn-primary" style={{ width: 'auto', padding: '0 22px' }} onClick={consolidate} disabled={busy || st.running}>
          {st.running || busy ? t('settings.memory.consolidating') : t('settings.memory.consolidate')}
        </button>
        {msg && <p className="ok-msg">{msg}</p>}
      </div>

      <div className="seg-control" role="group" aria-label={t('settings.memory.docsTitle')} style={{ marginTop: 16 }}>
        <button type="button" className={`seg-btn${view === 'docs' ? ' active' : ''}`} onClick={() => setView('docs')}>
          {t('settings.memory.viewDocs')}
        </button>
        <button type="button" className={`seg-btn${view === 'graph' ? ' active' : ''}`} onClick={() => setView('graph')}>
          {t('settings.memory.viewGraph')}
        </button>
      </div>
      {view === 'graph' && <MemoryGraph docs={l3docs} />}
      {view === 'docs' && (<>
      <p className="desc" style={{ margin: '16px 0 6px', fontWeight: 600 }}>{t('settings.memory.docsTitle')}</p>
      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
        {MEMORY_SLOTS.map((s) => {
          const row = l3docs.find((d) => d.key === s)
          return (
            <button key={s} type="button"
              className={`btn-ghost small${slot === s ? ' active' : ''}`}
              onClick={() => setSlot(s)}>
              {memorySlotLabel(t, s)}{row?.exists ? ` · ${t('settings.memory.entries', { count: row.entry_count })}` : ''}
            </button>
          )
        })}
      </div>
      {(() => {
        const row = l3docs.find((d) => d.key === slot)
        return (
          <p className="desc" style={{ margin: '8px 0 0' }}>
            {row?.exists && row.updated_at
              ? t('settings.memory.updatedAt', { when: new Date(row.updated_at).toLocaleString(locale) })
              : t('settings.memory.docEmpty')}
          </p>
        )
      })()}
      {content !== null && content.trim() && !editing && (
        <pre style={{
          whiteSpace: 'pre-wrap', wordBreak: 'break-word', maxHeight: 320, overflow: 'auto',
          background: 'var(--surface2)', border: '1px solid var(--border)', borderRadius: 10,
          padding: '10px 12px', fontSize: 12.5, lineHeight: 1.6, margin: '8px 0 0',
        }}>{content}</pre>
      )}
      {editing && (
        <textarea className="inp" value={draft} onChange={(e) => setDraft(e.target.value)} rows={14}
          style={{ width: '100%', marginTop: 8, fontSize: 12.5, lineHeight: 1.6 }} />
      )}
      <div style={{ marginTop: 10, display: 'flex', gap: 8, flexWrap: 'wrap' }}>
        {!editing ? (
          <>
            <button type="button" className="btn-ghost small" disabled={content === null}
              onClick={() => { setDraft(content ?? ''); setEditing(true) }}>
              {t('settings.memory.edit')}
            </button>
            <button type="button" className="btn-ghost small" disabled={busy}
              onClick={() => setResetDlg(true)}>
              {t('settings.memory.reset')}
            </button>
          </>
        ) : (
          <>
            <button type="button" className="btn-primary small" disabled={busy} onClick={saveDoc}>
              {t('common.save')}
            </button>
            <button type="button" className="btn-ghost small" disabled={busy}
              onClick={() => setEditing(false)}>
              {t('common.cancel')}
            </button>
          </>
        )}
      </div>
      {!editing && entries.length > 0 && (
        <div style={{ marginTop: 10 }}>
          {entries.map((e) => (
            <div key={e.id} className="kv-row">
              <span className="v" style={{ flex: 1 }}>{e.text}</span>
              <button type="button" className="btn-ghost small" disabled={busy}
                onClick={() => void deleteEntry(e.id)}>
                {t('settings.memory.deleteEntry')}
              </button>
            </div>
          ))}
        </div>
      )}
      </>)}
      {resetDlg && (
        <Dialog title={t('settings.memory.resetTitle', { slot: memorySlotLabel(t, slot) })} danger
          confirmLabel={t('settings.memory.reset')} busy={busy}
          onCancel={() => setResetDlg(false)} onConfirm={resetDoc}>
          <p>{t('settings.memory.resetBody')}</p>
        </Dialog>
      )}
    </Section>
  )
}

const PERSONALITY_OPTIONS: Array<{ slug: string; nameKey: StringKey; descKey: StringKey }> = [
  { slug: 'default', nameKey: 'settings.personality.default', descKey: 'settings.personality.defaultDesc' },
  { slug: 'hangat-ramah', nameKey: 'settings.personality.hangat-ramah', descKey: 'settings.personality.hangat-ramahDesc' },
  { slug: 'santai', nameKey: 'settings.personality.santai', descKey: 'settings.personality.santaiDesc' },
  { slug: 'profesional', nameKey: 'settings.personality.profesional', descKey: 'settings.personality.profesionalDesc' },
  { slug: 'ringkas', nameKey: 'settings.personality.ringkas', descKey: 'settings.personality.ringkasDesc' },
  { slug: 'guru-sabar', nameKey: 'settings.personality.guru-sabar', descKey: 'settings.personality.guru-sabarDesc' },
]

function PersonalityPanel() {
  const { t } = useT()
  const [value, setValue] = useState<string | null>(null)
  const [loadFailed, setLoadFailed] = useState(false)
  const [msg, setMsg] = useState('')

  useEffect(() => {
    void (async () => {
      try {
        const r = await fetch('/api/chiron/preferences', { credentials: 'include' })
        if (!r.ok) throw new Error('load failed')
        const d = await r.json()
        setValue(typeof d.personality === 'string' ? d.personality : 'default')
      } catch { setLoadFailed(true) }
    })()
  }, [])

  const choose = async (slug: string) => {
    setMsg('')
    try {
      const r = await fetch('/api/chiron/preferences', {
        method: 'PUT', credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ personality: slug }),
      })
      if (!r.ok) throw new Error('save failed')
      setValue(slug)
      setMsg(t('settings.personality.saved'))
    } catch { setMsg(t('settings.personality.saveErr')) }
  }

  return (
    <Section icon="sparkle" title={t('settings.personality.title')}>
      <p className="desc">{t('settings.personality.desc')}</p>
      {loadFailed && <p className="err">{t('settings.personality.loadErr')}</p>}
      {value !== null && (
        <div role="radiogroup" style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          {PERSONALITY_OPTIONS.map(({ slug, nameKey, descKey }) => (
            <label key={slug} style={{
              display: 'flex', gap: 10, alignItems: 'flex-start', cursor: 'pointer',
              padding: '8px 10px', borderRadius: 10,
              border: `1px solid ${value === slug ? 'var(--accent)' : 'var(--border)'}`,
              background: value === slug ? 'var(--surface-muted)' : 'transparent',
            }}>
              <input type="radio" name="personality" checked={value === slug}
                onChange={() => void choose(slug)} style={{ marginTop: 3 }} />
              <span>
                <span style={{ display: 'block', fontWeight: 600 }}>{t(nameKey)}</span>
                <span style={{ display: 'block', color: 'var(--muted)', fontSize: 13 }}>{t(descKey)}</span>
              </span>
            </label>
          ))}
        </div>
      )}
      {msg && <p className="ok-msg" style={{ marginTop: 8 }}>{msg}</p>}
    </Section>
  )
}

const PRIVACY_LOCK_ROWS: Array<{ scope: PrivacyScope; labelKey: StringKey }> = [
  { scope: 'email', labelKey: 'settings.privacy.lockEmail' },
  { scope: 'notes', labelKey: 'settings.privacy.lockNotes' },
  { scope: 'library', labelKey: 'settings.privacy.lockLibrary' },
  { scope: 'gallery', labelKey: 'settings.privacy.lockGallery' },
  { scope: 'app', labelKey: 'settings.privacy.lockApp' },
]

const AI_MODE_OPTIONS = ['explain', 'solve', 'practice', 'search', 'research'] as const
const AI_MODE_LABELS: Record<string, string> = {
  explain: 'Explain', solve: 'Solve', practice: 'Practice', search: 'Search', research: 'Research',
}

function AIPrefsPanel({ onOpenMemory }: { onOpenMemory?: () => void }) {
  const { t } = useT()
  const [custom, setCustom] = useState('')
  const [replyLang, setReplyLang] = useState('auto')
  const [defMode, setDefMode] = useState('explain')
  const [memOn, setMemOn] = useState(true)
  const [loaded, setLoaded] = useState(false)
  const [loadFailed, setLoadFailed] = useState(false)
  const [msg, setMsg] = useState('')
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    void (async () => {
      try {
        const r = await fetch('/api/chiron/preferences', { credentials: 'include' })
        if (!r.ok) throw new Error('load failed')
        const d = await r.json()
        const ai = d.ai ?? {}
        setCustom(typeof ai.custom_instructions === 'string' ? ai.custom_instructions : '')
        setReplyLang(typeof ai.reply_language === 'string' ? ai.reply_language : 'auto')
        setDefMode(typeof ai.default_mode === 'string' ? ai.default_mode : 'explain')
        setMemOn(ai.memory_personalization !== false)
        setLoaded(true)
      } catch { setLoadFailed(true) }
    })()
  }, [])

  const save = async (patch: Record<string, unknown>) => {
    setBusy(true); setMsg('')
    try {
      const r = await fetch('/api/chiron/preferences/ai', {
        method: 'PUT', credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(patch),
      })
      if (!r.ok) throw new Error('save failed')
      const d = await r.json()
      const ai = d.ai ?? {}
      if (typeof ai.custom_instructions === 'string') setCustom(ai.custom_instructions)
      if (typeof ai.reply_language === 'string') setReplyLang(ai.reply_language)
      if (typeof ai.default_mode === 'string') setDefMode(ai.default_mode)
      setMemOn(ai.memory_personalization !== false)
      setMsg(t('settings.aiprefs.saved'))
    } catch { setMsg(t('settings.aiprefs.saveErr')) } finally { setBusy(false) }
  }

  const seg = <K extends string>(current: K, options: Array<{ v: K; label: string }>, pick: (v: K) => void, aria: string) => (
    <div className="seg-control" role="group" aria-label={aria}>
      {options.map((o) => (
        <button key={o.v} type="button" className={`seg-btn${current === o.v ? ' active' : ''}`} onClick={() => pick(o.v)}>
          {o.label}
        </button>
      ))}
    </div>
  )

  return (
    <Section icon="sparkle" title={t('settings.aiprefs.title')}>
      {loadFailed && <p className="err">{t('settings.aiprefs.loadErr')}</p>}
      <div className="settings-subgroup" style={{ marginTop: 6 }}>
        <span className="settings-sub-label">{t('settings.aiprefs.customLabel')}</span>
        <textarea className="inp" value={custom} onChange={(e) => setCustom(e.target.value)} rows={4} maxLength={2000}
          placeholder={t('settings.aiprefs.customPlaceholder')}
          style={{ width: '100%' }} />
        <p className="settings-help">{t('settings.aiprefs.customHint')}</p>
        <div style={{ marginTop: 10 }}>
          <button type="button" className="btn-primary small" disabled={!loaded || busy}
            onClick={() => void save({ custom_instructions: custom })}>
            {t('common.save')}
          </button>
        </div>
      </div>
      <div className="settings-subgroup">
        <span className="settings-sub-label">{t('settings.aiprefs.replyLangLabel')}</span>
        {seg(replyLang, [
          { v: 'auto', label: t('settings.aiprefs.replyLangAuto') },
          { v: 'id', label: t('lang.id') },
          { v: 'en', label: t('lang.en') },
        ], (v) => { setReplyLang(v); void save({ reply_language: v }) }, t('settings.aiprefs.replyLangLabel'))}
      </div>
      <div className="settings-subgroup">
        <span className="settings-sub-label">{t('settings.aiprefs.defaultModeLabel')}</span>
        {seg(defMode, AI_MODE_OPTIONS.map((m) => ({ v: m as string, label: AI_MODE_LABELS[m] })),
          (v) => { setDefMode(v); void save({ default_mode: v }) }, t('settings.aiprefs.defaultModeLabel'))}
      </div>
      <div className="settings-subgroup">
        <span className="settings-sub-label">{t('settings.aiprefs.memoryLabel')}</span>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
          <button type="button" role="switch" aria-checked={memOn} className="switch"
            aria-label={t('settings.aiprefs.memoryLabel')}
            onClick={() => { const v = !memOn; setMemOn(v); void save({ memory_personalization: v }) }} />
          {onOpenMemory && (
            <button type="button" className="btn-ghost small" onClick={onOpenMemory}>
              {t('settings.aiprefs.openMemory')}
            </button>
          )}
        </div>
        <p className="settings-help">{t('settings.aiprefs.memoryHint')}</p>
      </div>
      {msg && <p className="ok-msg">{msg}</p>}
    </Section>
  )
}

function PrivacyPanel() {
  const { t } = useT()
  const [st, setSt] = useState<PrivacyStatus | null>(null)
  const [loadFailed, setLoadFailed] = useState(false)
  const [msg, setMsg] = useState('')
  const [err, setErr] = useState('')
  const [newPin, setNewPin] = useState('')
  const [oldPin, setOldPin] = useState('')
  const [password, setPassword] = useState('')
  const [busy, setBusy] = useState(false)
  // Turning an active lock OFF asks for the account password in a

  // rendered from server state, so cancelling or a wrong password

  const [unlockTarget, setUnlockTarget] = useState<PrivacyScope | null>(null)
  const [unlockPw, setUnlockPw] = useState('')
  const [unlockErr, setUnlockErr] = useState('')
  const [unlockBusy, setUnlockBusy] = useState(false)

  const load = useCallback(async () => {
    const s = await fetchPrivacyStatus(true)
    if (s) { setSt(s); setLoadFailed(false) } else setLoadFailed(true)
  }, [])
  useEffect(() => { void load() }, [load])

  const call = async (path: string, method: string, body: unknown): Promise<boolean> => {
    setBusy(true); setMsg(''); setErr('')
    try {
      const r = await fetch(path, {
        method, credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })
      if (!r.ok) throw new Error('failed')
      await load()
      privacyChanged()
      return true
    } catch {
      setErr(t('settings.privacy.actionErr'))
      return false
    } finally { setBusy(false) }
  }

  if (loadFailed && !st) {
    return (
      <Section icon="lock" title={t('settings.privacy.title')}>
        <p className="err" style={{ margin: '0 0 6px' }}>{t('settings.privacy.loadErr')}</p>
        <button type="button" className="btn-ghost small" onClick={() => void load()}>{t('common.retry')}</button>
      </Section>
    )
  }
  if (!st) return null

  const putLocks = async (locks: Record<PrivacyScope, boolean>, pw?: string): Promise<boolean> => {
    try {
      const r = await fetch('/api/chiron/privacy/locks', {
        method: 'PUT', credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ locks, password: pw }),
      })
      if (!r.ok) return false
      await load()
      privacyChanged()
      return true
    } catch { return false }
  }

  const toggleLock = async (scope: PrivacyScope, on: boolean) => {
    if (on && !st.pin_set) { setErr(t('settings.privacy.needPin')); return }
    if (!on && st.locks[scope]) {
      setUnlockPw(''); setUnlockErr(''); setUnlockTarget(scope)
      return
    }
    setBusy(true); setMsg(''); setErr('')
    const ok = await putLocks({ ...st.locks, [scope]: on })
    setBusy(false)
    if (!ok) setErr(t('settings.privacy.actionErr'))
  }

  const submitUnlockOff = async () => {
    if (!unlockTarget || unlockBusy) return
    setUnlockBusy(true); setUnlockErr('')
    const ok = await putLocks({ ...st.locks, [unlockTarget]: false }, unlockPw)
    setUnlockBusy(false)
    if (ok) {
      setUnlockTarget(null); setUnlockPw('')
      setMsg(t('settings.privacy.lockDisabled'))
    } else {
      setUnlockErr(t('settings.privacy.unlockErr'))
    }
  }

  return (
    <Section icon="lock" title={t('settings.privacy.title')}>
      <p className="desc">{t('settings.privacy.desc')}</p>
      <p style={{ margin: '0 0 10px' }}>{st.pin_set ? t('settings.privacy.pinState') : t('settings.privacy.noPin')}</p>

      {!st.pin_set ? (
        <form onSubmit={async (e) => {
          e.preventDefault()
          if (await call('/api/chiron/privacy/set-pin', 'POST', { pin: newPin })) {
            setNewPin(''); setMsg(t('settings.privacy.pinSaved'))
          }
        }}>
          <div className="field">
            <label>{t('settings.privacy.newPin')}</label>
            <input type="password" inputMode="numeric" autoComplete="off" value={newPin}
              onChange={(e) => setNewPin(e.target.value)} />
          </div>
          <button type="submit" className="btn-primary" disabled={busy || newPin.length < 4}
            style={{ width: 'auto', padding: '0 22px' }}>
            {t('settings.privacy.setPin')}
          </button>
        </form>
      ) : (
        <form onSubmit={async (e) => {
          e.preventDefault()
          if (await call('/api/chiron/privacy/change-pin', 'POST', {
            new_pin: newPin, old_pin: oldPin || undefined, password: password || undefined,
          })) {
            setNewPin(''); setOldPin(''); setPassword(''); setMsg(t('settings.privacy.pinSaved'))
          }
        }}>
          <div className="field">
            <label>{t('settings.privacy.newPin')}</label>
            <input type="password" inputMode="numeric" autoComplete="off" value={newPin}
              onChange={(e) => setNewPin(e.target.value)} />
          </div>
          <div className="field">
            <label>{t('settings.privacy.oldPin')}</label>
            <input type="password" inputMode="numeric" autoComplete="off" value={oldPin}
              onChange={(e) => setOldPin(e.target.value)} />
          </div>
          <div className="field">
            <label>{t('settings.privacy.accountPassword')}</label>
            <input type="password" autoComplete="current-password" value={password}
              onChange={(e) => setPassword(e.target.value)} />
          </div>
          <p className="settings-help" style={{ margin: '-4px 0 12px' }}>{t('settings.privacy.changeHelp')}</p>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
            <button type="submit" className="btn-primary" disabled={busy || newPin.length < 4 || (!oldPin && !password)}
              style={{ width: 'auto', padding: '0 22px' }}>
              {t('settings.privacy.changePin')}
            </button>
            <button type="button" className="btn-ghost" disabled={busy || !password}
              onClick={async () => { if (await call('/api/chiron/privacy/delete-pin', 'POST', { password })) { setPassword(''); setMsg(t('settings.privacy.pinDeleted')) } }}>
              {t('settings.privacy.deletePin')}
            </button>
          </div>
        </form>
      )}

      <h3 style={{ margin: '16px 0 8px', fontSize: 14 }}>{t('settings.privacy.locksTitle')}</h3>
      {!st.pin_set && (
        <p className="settings-help" style={{ margin: '0 0 8px' }}>{t('settings.privacy.needPin')}</p>
      )}
      <div className="lock-grid">
        {PRIVACY_LOCK_ROWS.map(({ scope, labelKey }) => {
          const on = Boolean(st.locks[scope])
          return (
            <div key={scope} className={`lock-cell${st.pin_set ? '' : ' off'}`}>
              <span>{t(labelKey)}</span>
              <button type="button" role="switch" aria-checked={on} aria-label={t(labelKey)}
                className="switch" disabled={busy || !st.pin_set}
                onClick={() => void toggleLock(scope, !on)} />
            </div>
          )
        })}
      </div>
      {Object.values(st.locks).some(Boolean) && (
        <div style={{ display: 'flex', gap: 8, marginTop: 10, alignItems: 'center', flexWrap: 'wrap' }}>
          <button type="button" className="btn-ghost small" disabled={busy}
            onClick={async () => { await lockNow(); setMsg(t('settings.privacy.lockedNow')) }}>
            {t('settings.privacy.lockNow')}
          </button>
        </div>
      )}
      <div style={{ marginTop: 18, maxWidth: 340 }}>
        <div className="field" style={{ marginBottom: 6 }}>
          <label>{t('settings.privacy.autoLock')}</label>
          <Dropdown value={st.auto_lock ?? 'session'}
            options={(['immediate', '60', '300', '900', '1800', '3600', 'session'] as AutoLock[]).map((v) => ({
              value: v, label: t(`settings.privacy.autoLock.${v}` as StringKey),
            }))}
            onChange={(v) => { void (async () => { if (await setAutoLock(v as AutoLock)) await load() })() }} />
        </div>
        <p className="settings-help" style={{ margin: 0 }}>{t('settings.privacy.autoLockHelp')}</p>
      </div>
      {unlockTarget && (
        <Dialog title={t('settings.privacy.unlockTitle')}
          confirmLabel={t('settings.privacy.unlockConfirm')}
          busy={unlockBusy}
          onConfirm={() => void submitUnlockOff()}
          onCancel={() => { setUnlockTarget(null); setUnlockPw(''); setUnlockErr('') }}>
          <p style={{ margin: '0 0 10px' }}>
            {t('settings.privacy.unlockBody', { lock: t(PRIVACY_LOCK_ROWS.find((r) => r.scope === unlockTarget)?.labelKey ?? 'settings.privacy.lockApp') })}
          </p>
          <div className="field" style={{ marginBottom: 0 }}>
            <label>{t('settings.privacy.accountPassword')}</label>
            <input type="password" autoComplete="current-password" autoFocus value={unlockPw}
              onChange={(e) => setUnlockPw(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); void submitUnlockOff() } }} />
          </div>
          {unlockErr && <p className="err" style={{ margin: '8px 0 0' }}>{unlockErr}</p>}
        </Dialog>
      )}
      {msg && <p className="ok-msg" style={{ marginTop: 8 }}>{msg}</p>}
      {err && <p className="err" style={{ marginTop: 8 }}>{err}</p>}
    </Section>
  )
}

function TelemetryPanel() {
  const { t, locale } = useT()
  const [state, setState] = useState<TelemetryState | null>(null)
  const [busy, setBusy] = useState(false)
  const [crashBusy, setCrashBusy] = useState('')
  const [msg, setMsg] = useState('')
  const [err, setErr] = useState('')

  const load = useCallback(async () => {
    try {
      setState(await getTelemetry())
      setErr('')
    } catch {
      setErr(t('telemetry.loadErr'))
    }
  }, [t])

  useEffect(() => { void load() }, [load])

  const toggle = async (next: boolean) => {
    setBusy(true); setMsg(''); setErr('')
    try {
      setState(await setTelemetry(next))

      if (next) window.setTimeout(() => { void load() }, 2500)
    } catch {
      setErr(t('telemetry.actionErr'))
    } finally { setBusy(false) }
  }

  const sendCrash = async (id: string) => {
    setCrashBusy(id); setMsg(''); setErr('')
    try {
      setState(await sendTelemetryCrash(id))
      setMsg(t('telemetry.crashSent'))
    } catch {
      setErr(t('telemetry.crashSendErr'))
    } finally { setCrashBusy('') }
  }

  const discardCrash = async (id: string) => {
    setCrashBusy(id); setMsg(''); setErr('')
    try {
      setState(await discardTelemetryCrash(id))
    } catch {
      setErr(t('telemetry.actionErr'))
    } finally { setCrashBusy('') }
  }

  const fmtWhen = (iso: string | null) => {
    if (!iso) return ''
    const d = new Date(iso)
    return Number.isNaN(d.getTime()) ? iso : d.toLocaleString(locale)
  }
  const eventLabel = (ev: TelemetryState['last_event']) =>
    ev ? t(`telemetry.event.${ev}` as 'telemetry.event.startup') : ''

  return (
    <Section icon="bar-chart-3" title={t('telemetry.title')}>
      <TelemetryExplainer />
      {state && (
        <>
          <TelemetryToggle enabled={state.enabled} busy={busy} onChange={(next) => { void toggle(next) }} />
          <p className="telemetry-status" key={String(state.enabled)}>
            {state.enabled ? t('telemetry.on') : t('telemetry.off')}
            {' '}
            {state.last_sent_at
              ? t('telemetry.lastSent', { when: fmtWhen(state.last_sent_at), event: eventLabel(state.last_event) })
              : t('telemetry.neverSent')}
          </p>
          <p className="settings-help">{t('telemetry.adminOnly')}</p>
          {state.pending_crashes.length > 0 && (
            <div className="telemetry-pending">
              <h3><Icon name="alert-circle" size={15} /> {t('telemetry.pendingTitle')}</h3>
              <p className="desc" style={{ margin: 0 }}>{t('telemetry.pendingDesc')}</p>
              {!state.enabled && <p className="err">{t('telemetry.crashNeedsOn')}</p>}
              {state.pending_crashes.map((c) => (
                <div className="telemetry-crash" key={c.id}>
                  <span className="telemetry-crash-type">{c.crash_type}</span>
                  {c.captured_at && <span className="telemetry-crash-when">{fmtWhen(c.captured_at)}</span>}
                  {c.crash_message && <p className="telemetry-crash-msg">{c.crash_message}</p>}
                  <div className="telemetry-crash-actions">
                    <button type="button" className="btn-primary small"
                      disabled={!state.enabled || crashBusy === c.id}
                      onClick={() => { void sendCrash(c.id) }}>
                      <Icon name="send" size={14} /> {crashBusy === c.id ? t('telemetry.crashSending') : t('telemetry.crashSend')}
                    </button>
                    <button type="button" className="btn-ghost small"
                      disabled={crashBusy === c.id}
                      onClick={() => { void discardCrash(c.id) }}>
                      <Icon name="trash-2" size={14} /> {t('telemetry.crashDiscard')}
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </>
      )}
      {msg && <p className="ok-msg">{msg}</p>}
      {err && <p className="err">{err}</p>}
    </Section>
  )
}

function TourCard() {
  const { t } = useT()
  return (
    <Section icon="compass" title={t('settings.tour.title')}>
      <p className="desc">{t('settings.tour.desc')}</p>
      <button type="button" className="btn-ghost small"
        onClick={() => window.dispatchEvent(new CustomEvent('chiron-tour-start'))}>
        <Icon name="compass" size={14} /> {t('settings.tour.btn')}
      </button>
    </Section>
  )
}

function UpdateCard() {
  const { t } = useT()
  return (
    <Section icon="download" title={t('update.title')}>
      <UpdatePanel />
    </Section>
  )
}

function AboutCard({ isAdmin }: { isAdmin: boolean }) {
  const { t } = useT()
  const aboutIconUrl = useLogoVariant(useDeviceAccentTheme(), 'icon', chironIcon)
  const [checking, setChecking] = useState(false)
  const [updateReady, setUpdateReady] = useState(false)
  const [checked, setChecked] = useState(false)
  const [checkErr, setCheckErr] = useState('')
  const [updateOpen, setUpdateOpen] = useState(false)
  const check = async () => {
    setChecking(true); setCheckErr('')
    try {
      const info = await checkUpdate(APP_VERSION, APP_BUILD_HASH)
      setUpdateReady(info.update_available); setChecked(true)
    } catch (e) { setCheckErr(e instanceof Error ? e.message : t('update.checkFail')) }
    finally { setChecking(false) }
  }
  return (
    <Section icon="info" title={t('settings.about.title')}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: 10, flexWrap: 'wrap' }}>
        <img src={aboutIconUrl} alt="Chiron" style={{ width: 40, height: 40, borderRadius: 10, objectFit: 'cover', display: 'block' }} />
        <span style={{ fontSize: 16, fontWeight: 700 }}>{APP_VERSION_LABEL}</span>
        {isAdmin && (
          <span style={{ display: 'inline-flex', gap: 8, flexWrap: 'wrap' }}>
            <button type="button" className="btn-ghost small" disabled={checking} onClick={() => void check()}>
              {checking ? t('update.checking') : t('update.check')}
            </button>
            {updateReady && (
              <button type="button" className="btn-primary small" style={{ width: 'auto', padding: '0 16px' }}
                onClick={() => setUpdateOpen(true)}>
                {t('update.apply')}
              </button>
            )}
          </span>
        )}
      </div>
      {checked && !updateReady && <p className="desc" role="status">{t('update.upToDate')}</p>}
      {updateReady && <p className="ok-msg" role="status">{t('update.availableVersion')}</p>}
      {checkErr && <p className="err">{checkErr}</p>}
      <div className="kv-row"><span className="k">{t('settings.about.app')}</span><span className="v">{APP_VERSION_LABEL}</span></div>

      <p className="desc" style={{ margin: '12px 0 0' }}>
        {t('settings.about.desc')}
      </p>
      {updateOpen && <UpdateDialog isAdmin={isAdmin} onClose={() => setUpdateOpen(false)} />}
    </Section>
  )
}

function LegalItem({ id, title, openId, setOpenId, children }: {
  id: string
  title: string
  openId: string | null
  setOpenId: (id: string | null) => void
  children: ReactNode
}) {
  const open = openId === id
  return (
    <div className="legal-item">
      <button type="button" className="legal-head" aria-expanded={open}
        onClick={() => setOpenId(open ? null : id)}>
        <span>{title}</span>
        <span className={`legal-chev${open ? ' open' : ''}`}><Icon name="chevron-down" size={16} /></span>
      </button>
      {open && <div className="legal-body">{children}</div>}
    </div>
  )
}

function LegalCard() {
  const { t } = useT()
  const [openId, setOpenId] = useState<string | null>(null)
  const tncItems = [1, 2, 3, 4, 5, 6, 7, 8, 9].map((n) => ({
    h: t(`legal.tnc.${n}h` as 'legal.tnc.1h'),
    b: t(`legal.tnc.${n}b` as 'legal.tnc.1b'),
  }))
  const privacyItems = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((n) => ({
    h: t(`legal.privacy.${n}h` as 'legal.privacy.1h'),
    b: t(`legal.privacy.${n}b` as 'legal.privacy.1b'),
  }))
  // Proper nouns + license names: identical in both UI languages.
  const components: Array<[string, string]> = [
    ['React & React DOM', 'MIT'],
    ['KaTeX', 'MIT'],
    ['marked', 'MIT'],
    ['Tailwind CSS', 'MIT'],
    ['DOMPurify', 'MPL-2.0 / Apache-2.0'],
    ['PDF.js (pdfjs-dist)', 'Apache-2.0'],
    ['epub.js', 'BSD-2-Clause'],
    ['FastAPI', 'MIT'],
    ['LlamaIndex', 'MIT'],
    ['FAISS', 'MIT'],
  ]
  return (
    <Section icon="file-text" title={t('settings.legal.title')}>
      <p className="legal-updated" style={{ margin: '0 0 10px' }}>{t('legal.updated')}</p>

      <LegalItem id="syarat" title={t('legal.tnc.title')} openId={openId} setOpenId={setOpenId}>
        <ol className="legal-ol">
          {tncItems.map((it, i) => (
            <li key={i}><strong>{it.h}</strong> {it.b}</li>
          ))}
        </ol>
      </LegalItem>

      <LegalItem id="privasi" title={t('legal.privacy.title')} openId={openId} setOpenId={setOpenId}>
        <ol className="legal-ol">
          {privacyItems.map((it, i) => (
            <li key={i}><strong>{it.h}</strong> {it.b}</li>
          ))}
        </ol>
      </LegalItem>

      <LegalItem id="lisensi" title={t('legal.license.title')} openId={openId} setOpenId={setOpenId}>
        <p><strong>{t('legal.license.p1')}</strong></p>
        <p>
          {t('legal.license.p2a')}
          <a href="https://www.apache.org/licenses/LICENSE-2.0" target="_blank" rel="noreferrer">
            apache.org/licenses/LICENSE-2.0
          </a>.
        </p>
        <p>{t('legal.license.p3')}</p>
        <p>{t('legal.license.p4')}</p>
        <p>{t('legal.license.p5')}</p>
        <ul className="legal-ul">
          {components.map(([name, lic]) => (
            <li key={name}>{name} — {lic}</li>
          ))}
        </ul>
      </LegalItem>

      <LegalItem id="kontak" title={t('legal.contact.title')} openId={openId} setOpenId={setOpenId}>
        <p>
          {t('legal.contact.body')}
        </p>
      </LegalItem>
    </Section>
  )
}
