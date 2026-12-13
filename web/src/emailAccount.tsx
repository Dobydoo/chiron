// Shared email-account pieces: the account type, the /api/chiron/email
// account calls, and the connect/edit form. Used by the Settings "Email"
// section (where the form now lives) — the Email window itself only reads
// account status from here. Backend: fork router chiron_email.py; the
// server never returns the stored password, only password_set, and
// sending "" or "***" as the password keeps the stored one.
import { useEffect, useRef, useState } from 'react'
import { tr, useT } from './i18n'
import { noteLockedResponse } from './privacy'

export interface EmailAccount {
  id?: string
  configured: boolean
  email?: string
  display_name?: string
  imap_host?: string
  imap_port?: number
  smtp_host?: string
  smtp_port?: number
  username?: string
  password_set?: boolean
  auth_type?: string
  oauth_provider?: string
  // Google sync state (Google OAuth accounts only; the server fills
  // defaults for the rest). *_sync_error "needs_reconnect" means the
  // permission is missing and only reconnecting can fix it.
  scopes?: string[]
  sync_calendar?: boolean
  sync_contacts?: boolean
  last_calendar_sync?: string | null
  last_contacts_sync?: string | null
  calendar_sync_error?: string | null
  contacts_sync_error?: string | null
  google_calendar_id?: string
}

interface AccountFormState {
  email: string
  display_name: string
  imap_host: string
  imap_port: number
  smtp_host: string
  smtp_port: number
  username: string
  password: string
}

async function reqJson<T>(path: string, init?: RequestInit): Promise<T> {
  const r = await fetch(path, { credentials: 'include', ...init })
  const d = (await r.json().catch(() => ({}))) as Record<string, unknown>
  if (!r.ok) {
    if (noteLockedResponse(r.status, d)) throw new Error(tr('common.requestFailed'))
    throw new Error(typeof d.detail === 'string' ? d.detail : tr('common.requestFailed'))
  }
  return d as T
}

const jsonInit = (method: string, body: unknown): RequestInit => ({
  method,
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
})

export async function getEmailAccount(): Promise<EmailAccount> {
  return reqJson<EmailAccount>('/api/chiron/email/account')
}

export interface EmailAccounts {
  accounts: EmailAccount[]
  active_id: string | null
}

export async function getEmailAccounts(): Promise<EmailAccounts> {
  return reqJson<EmailAccounts>('/api/chiron/email/accounts')
}

export async function activateEmailAccount(id: string): Promise<EmailAccount> {
  return reqJson<EmailAccount>(`/api/chiron/email/accounts/${encodeURIComponent(id)}/activate`, { method: 'POST' })
}

export async function deleteEmailAccount(id: string): Promise<void> {
  await reqJson(`/api/chiron/email/accounts/${encodeURIComponent(id)}`, { method: 'DELETE' })
}

// ── Google sync ───────────────────────────────────────────────────────────

export async function patchEmailSyncPrefs(
  id: string,
  prefs: { sync_calendar?: boolean; sync_contacts?: boolean },
): Promise<EmailAccount> {
  return reqJson<EmailAccount>(
    `/api/chiron/email/accounts/${encodeURIComponent(id)}/sync-prefs`,
    jsonInit('PATCH', prefs))
}

export interface SyncNowResult {
  result: {
    calendar: { events?: number; synced_at?: string; error?: string } | null
    contacts: { contacts?: number; synced_at?: string; error?: string } | null
    error?: string
  }
  account: EmailAccount | null
}

export async function syncEmailAccountNow(id: string): Promise<SyncNowResult> {
  return reqJson<SyncNowResult>(
    `/api/chiron/email/accounts/${encodeURIComponent(id)}/sync`, { method: 'POST' })
}

export interface GoogleContact {
  name: string
  email: string
  phone: string
  source: string
  account: string
}

export async function getContacts(q: string): Promise<GoogleContact[]> {
  const r = await reqJson<{ contacts: GoogleContact[] }>(
    `/api/chiron/contacts?q=${encodeURIComponent(q)}`)
  return r.contacts ?? []
}

/** True when the account's granted scopes include Google contacts. */
export function hasContactsScope(a: EmailAccount): boolean {
  return (a.scopes ?? []).some((s) => s.includes('contacts'))
}

// ── OAuth sign-in ─────────────────────────────────────────────────────────
// The buttons navigate the whole page to the backend start endpoint,
// which 302s to the provider's consent page and eventually back to the
// SPA with an ?oauth= marker. A provider whose client credentials are
// not configured on the server reports false here and its button stays
// disabled.

export async function getOAuthProviders(): Promise<{ google: boolean; microsoft: boolean }> {
  return reqJson<{ google: boolean; microsoft: boolean }>('/api/chiron/email/oauth/providers')
}

export interface OAuthClientConfig {
  client_id: string
  secret_set: boolean
  env_configured: boolean
  configured: boolean
}

export async function getOAuthConfig(): Promise<Record<string, OAuthClientConfig>> {
  return reqJson<Record<string, OAuthClientConfig>>('/api/email/oauth/config')
}

export async function saveOAuthConfig(provider: string, clientId: string, clientSecret: string): Promise<{ ok: boolean; configured: boolean }> {
  return reqJson<{ ok: boolean; configured: boolean }>(`/api/email/oauth/config/${provider}`, jsonInit('PUT', { client_id: clientId, client_secret: clientSecret }))
}

export function oauthStartUrl(provider: 'google' | 'microsoft'): string {
  return `/api/email/oauth/${provider}/start`
}

// Official provider marks, inline SVG (item 7): the multicolour
// Google "G" and the Microsoft four-square mark. The fallback mark
// for a manual IMAP account is a plain envelope tile.
export function ProviderLogo({ provider, size = 20 }: { provider: 'google' | 'microsoft' | 'imap'; size?: number }) {
  if (provider === 'google') {
    return (
      <svg width={size} height={size} viewBox="0 0 48 48" aria-hidden="true">
        <path fill="#FFC107" d="M43.6 20.1H42V20H24v8h11.3C33.7 32.7 29.2 36 24 36c-6.6 0-12-5.4-12-12s5.4-12 12-12c3.1 0 5.8 1.2 8 3l5.7-5.7C34.3 6.1 29.3 4 24 4 13 4 4 13 4 24s9 20 20 20 20-9 20-20c0-1.3-.1-2.6-.4-3.9z" />
        <path fill="#FF3D00" d="M6.3 14.7l6.6 4.8C14.7 15.1 19 12 24 12c3.1 0 5.8 1.2 8 3l5.7-5.7C34.3 6.1 29.3 4 24 4 16.3 4 9.7 8.3 6.3 14.7z" />
        <path fill="#4CAF50" d="M24 44c5.2 0 9.9-2 13.4-5.2l-6.2-5.2C29.2 35.1 26.7 36 24 36c-5.2 0-9.6-3.3-11.3-8l-6.5 5C9.5 39.6 16.2 44 24 44z" />
        <path fill="#1976D2" d="M43.6 20.1H42V20H24v8h11.3c-.8 2.2-2.2 4.2-4.1 5.6l6.2 5.2C36.9 39.2 44 34 44 24c0-1.3-.1-2.6-.4-3.9z" />
      </svg>
    )
  }
  if (provider === 'microsoft') {
    return (
      <svg width={size} height={size} viewBox="0 0 23 23" aria-hidden="true">
        <rect x="1" y="1" width="10" height="10" fill="#f25022" />
        <rect x="12" y="1" width="10" height="10" fill="#7fba00" />
        <rect x="1" y="12" width="10" height="10" fill="#00a4ef" />
        <rect x="12" y="12" width="10" height="10" fill="#ffb900" />
      </svg>
    )
  }
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="var(--muted)" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="2" y="4" width="20" height="16" rx="2" /><path d="m22 7-10 6L2 7" />
    </svg>
  )
}

// The two OAuth connect buttons with provider logos. A provider the
// server has no client credentials for stays disabled, and when
// neither is configured one short honest line says so.
export function OAuthButtons() {
  const { t } = useT()
  const [oauth, setOauth] = useState<{ google: boolean; microsoft: boolean } | null>(null)
  useEffect(() => {
    let on = true
    getOAuthProviders()
      .then((r) => { if (on) setOauth(r) })
      .catch(() => { if (on) setOauth({ google: false, microsoft: false }) })
    return () => { on = false }
  }, [])
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
      <button type="button" className="oauth-btn"
        disabled={!oauth?.google}
        onClick={() => { window.location.href = oauthStartUrl('google') }}>
        <ProviderLogo provider="google" size={19} /> {t('ea.connectGoogle')}
      </button>
      <button type="button" className="oauth-btn"
        disabled={!oauth?.microsoft}
        onClick={() => { window.location.href = oauthStartUrl('microsoft') }}>
        <ProviderLogo provider="microsoft" size={18} /> {t('ea.connectMicrosoft')}
      </button>
      {oauth && !oauth.google && !oauth.microsoft && (
        <p style={{ fontSize: 12.5, color: 'var(--muted)', margin: 0 }}>
          {t('ea.oauthNotConfigured')}
        </p>
      )}
    </div>
  )
}

// ── Server autodiscovery ──────────────────────────────────────────────────
// Two layers: an instant static map for the big providers (no network),
// then the backend endpoint (Mozilla ISPDB -> the domain's own autoconfig
// -> RFC 6186 SRV records) for everything else. Detection only ever fills
// fields the user has not edited by hand; the form's own "Tes koneksi"
// stays the final validator.

export interface AutodiscoverResult {
  found: boolean
  provider: string
  imap_host: string | null
  imap_port: number | null
  smtp_host: string | null
  smtp_port: number | null
  username_pattern?: string | null
}

export async function autodiscoverEmail(email: string): Promise<AutodiscoverResult> {
  return reqJson<AutodiscoverResult>(
    `/api/chiron/email/autodiscover?email=${encodeURIComponent(email)}`)
}

interface ServerPreset {
  provider: string
  imap_host: string
  imap_port: number
  smtp_host: string
  smtp_port: number
}

const PRESET_GMAIL: ServerPreset = { provider: 'Gmail', imap_host: 'imap.gmail.com', imap_port: 993, smtp_host: 'smtp.gmail.com', smtp_port: 465 }
const PRESET_OUTLOOK: ServerPreset = { provider: 'Outlook', imap_host: 'outlook.office365.com', imap_port: 993, smtp_host: 'smtp.office365.com', smtp_port: 587 }
const PRESET_YAHOO: ServerPreset = { provider: 'Yahoo Mail', imap_host: 'imap.mail.yahoo.com', imap_port: 993, smtp_host: 'smtp.mail.yahoo.com', smtp_port: 465 }
const PRESET_ICLOUD: ServerPreset = { provider: 'iCloud Mail', imap_host: 'imap.mail.me.com', imap_port: 993, smtp_host: 'smtp.mail.me.com', smtp_port: 587 }
const PRESET_GMX: ServerPreset = { provider: 'GMX', imap_host: 'imap.gmx.com', imap_port: 993, smtp_host: 'smtp.gmx.com', smtp_port: 587 }
const PRESET_YANDEX: ServerPreset = { provider: 'Yandex Mail', imap_host: 'imap.yandex.com', imap_port: 993, smtp_host: 'smtp.yandex.com', smtp_port: 465 }

const PROVIDER_PRESETS: Record<string, ServerPreset> = {
  'gmail.com': PRESET_GMAIL, 'googlemail.com': PRESET_GMAIL,
  'outlook.com': PRESET_OUTLOOK, 'hotmail.com': PRESET_OUTLOOK,
  'live.com': PRESET_OUTLOOK, 'msn.com': PRESET_OUTLOOK,
  'yahoo.com': PRESET_YAHOO, 'yahoo.co.id': PRESET_YAHOO, 'ymail.com': PRESET_YAHOO,
  'icloud.com': PRESET_ICLOUD, 'me.com': PRESET_ICLOUD, 'mac.com': PRESET_ICLOUD,
  'aol.com': { provider: 'AOL Mail', imap_host: 'imap.aol.com', imap_port: 993, smtp_host: 'smtp.aol.com', smtp_port: 465 },
  'zoho.com': { provider: 'Zoho Mail', imap_host: 'imap.zoho.com', imap_port: 993, smtp_host: 'smtp.zoho.com', smtp_port: 465 },
  'fastmail.com': { provider: 'Fastmail', imap_host: 'imap.fastmail.com', imap_port: 993, smtp_host: 'smtp.fastmail.com', smtp_port: 465 },
  'gmx.com': PRESET_GMX, 'gmx.net': PRESET_GMX,
  'mail.com': { provider: 'mail.com', imap_host: 'imap.mail.com', imap_port: 993, smtp_host: 'smtp.mail.com', smtp_port: 587 },
  'yandex.com': PRESET_YANDEX, 'yandex.ru': PRESET_YANDEX,
}

const EMAIL_LOOSE_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

type DetectState =
  | { kind: 'idle' }
  | { kind: 'detecting' }
  | { kind: 'found'; provider: string }
  | { kind: 'notfound' }

// Disconnect = DELETE the account. Without an id it falls back to the
// old PUT-an-empty-config trick, which clears the active account; the
// password field gets a placeholder on purpose: sending "" or "***"
// would KEEP the stored password, while any other value overwrites it
// — the placeholder makes sure the credential is erased.
export async function disconnectEmailAccount(id?: string): Promise<void> {
  if (id) {
    await deleteEmailAccount(id)
    return
  }
  await reqJson('/api/chiron/email/account', jsonInit('PUT', {
    email: '', display_name: '', imap_host: '', imap_port: 993,
    smtp_host: '', smtp_port: 465, username: '', password: ' ',
  }))
}

// ── Connect / edit form ───────────────────────────────────────────────────
// `embedded` renders the bare form for the Settings card (no scroll
// wrapper, no own heading — the card supplies the title).

export function EmailAccountForm({ account, onSaved, onCancel, embedded = false, hideOauth = false, mode = 'edit' }: {
  account: EmailAccount
  onSaved: () => void
  onCancel?: () => void
  embedded?: boolean
  hideOauth?: boolean
  // 'add' creates a second (or first) account via POST /accounts;
  // 'edit' updates the active account via PUT /account.
  mode?: 'add' | 'edit'
}) {
  const { t } = useT()
  const [form, setForm] = useState<AccountFormState>({
    email: account.email ?? '',
    display_name: account.display_name ?? '',
    imap_host: account.imap_host ?? '',
    imap_port: account.imap_port ?? 993,
    smtp_host: account.smtp_host ?? '',
    smtp_port: account.smtp_port ?? 465,
    username: account.username ?? '',
    password: '',
  })
  const [busy, setBusy] = useState(false)
  const [testing, setTesting] = useState(false)
  const [msg, setMsg] = useState('')
  const [err, setErr] = useState('')
  const [errTech, setErrTech] = useState('')
  // Autodiscovery bookkeeping: fields the user typed in by hand are never
  // overwritten; auto-filled values may be replaced when the address
  // changes and a new detection runs.
  const dirtyRef = useRef<Set<keyof AccountFormState>>(new Set())
  const detectSeq = useRef(0)
  const lastDetected = useRef(account.email ?? '')
  const [detect, setDetect] = useState<DetectState>({ kind: 'idle' })

  const set = (k: keyof AccountFormState) => (e: React.ChangeEvent<HTMLInputElement>) => {
    dirtyRef.current.add(k)
    setForm((f) => ({ ...f, [k]: e.target.type === 'number' ? Number(e.target.value) : e.target.value }))
  }

  const applyDetected = (d: {
    imap_host?: string; imap_port?: number; smtp_host?: string; smtp_port?: number
    username?: string
  }) => {
    setForm((f) => {
      const next = { ...f }
      if (d.imap_host && !dirtyRef.current.has('imap_host')) next.imap_host = d.imap_host
      if (d.imap_port && !dirtyRef.current.has('imap_port')) next.imap_port = d.imap_port
      if (d.smtp_host && !dirtyRef.current.has('smtp_host')) next.smtp_host = d.smtp_host
      if (d.smtp_port && !dirtyRef.current.has('smtp_port')) next.smtp_port = d.smtp_port
      // Username only ever fills an untouched, still-empty field.
      if (d.username && !dirtyRef.current.has('username') && !f.username.trim()) {
        next.username = d.username
      }
      return next
    })
  }

  const runDetect = async (addr: string) => {
    const seq = ++detectSeq.current
    lastDetected.current = addr
    const domain = addr.split('@')[1]?.toLowerCase() ?? ''
    const preset = PROVIDER_PRESETS[domain]
    if (preset) {
      applyDetected({ ...preset, username: addr })
      setDetect({ kind: 'found', provider: preset.provider })
      return
    }
    setDetect({ kind: 'detecting' })
    try {
      const r = await autodiscoverEmail(addr)
      if (detectSeq.current !== seq) return // a newer detection superseded this one
      if (r.found) {
        const username = r.username_pattern?.includes('%EMAILLOCALPART%')
          ? addr.split('@')[0]
          : addr
        applyDetected({
          imap_host: r.imap_host ?? undefined,
          imap_port: r.imap_port ?? undefined,
          smtp_host: r.smtp_host ?? undefined,
          smtp_port: r.smtp_port ?? undefined,
          username,
        })
        setDetect({ kind: 'found', provider: r.provider || domain })
      } else {
        setDetect({ kind: 'notfound' })
      }
    } catch {
      if (detectSeq.current === seq) setDetect({ kind: 'notfound' })
    }
  }

  // Debounced detection while typing; leaving the field triggers it too
  // (onBlur on the email input below).
  useEffect(() => {
    const addr = form.email.trim()
    if (addr === lastDetected.current) return
    if (!EMAIL_LOOSE_RE.test(addr)) {
      setDetect((d) => (d.kind === 'idle' ? d : { kind: 'idle' }))
      return
    }
    const t = setTimeout(() => { void runDetect(addr) }, 600)
    return () => clearTimeout(t)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [form.email])

  const payload = () => ({ ...form, password: form.password || '***' })

  // A WRONG_VERSION_NUMBER failure means the peer answered in plaintext
  // where TLS was expected — explain that in plain words and keep the
  // technical detail small underneath.
  const showTestFailure = (imapOk: boolean, smtpOk: boolean, raw: string) => {
    const parts = [`IMAP ${imapOk ? t('ea.connected') : t('ea.failed')}`, `SMTP ${smtpOk ? t('ea.connected') : t('ea.failed')}`]
    if (raw.includes('WRONG_VERSION_NUMBER')) {
      setErr(t('ea.tlsError'))
      setErrTech(t('ea.techDetail', { parts: parts.join(', ') }) + (raw ? ` ${raw}` : ''))
    } else {
      setErr(t('ea.testFail', { parts: parts.join(', ') }) + (raw ? ` ${raw}` : ''))
      setErrTech('')
    }
  }

  const test = async () => {
    setTesting(true); setErr(''); setErrTech(''); setMsg('')
    try {
      const r = await reqJson<{ imap: boolean; smtp: boolean; error?: string }>(
        '/api/chiron/email/test', jsonInit('POST', payload()))
      const parts = [`IMAP ${r.imap ? t('ea.connected') : t('ea.failed')}`, `SMTP ${r.smtp ? t('ea.connected') : t('ea.failed')}`]
      if (r.imap && r.smtp) setMsg(t('ea.testOk', { parts: parts.join(', ') }))
      else showTestFailure(r.imap, r.smtp, r.error ?? '')
    } catch (ex) {
      showTestFailure(false, false, ex instanceof Error ? ex.message : t('ea.testFailFallback'))
    } finally { setTesting(false) }
  }

  const save = async (e: React.FormEvent) => {
    e.preventDefault()
    setBusy(true); setErr(''); setErrTech(''); setMsg('')
    try {
      if (mode === 'add') {
        await reqJson('/api/chiron/email/accounts', jsonInit('POST', payload()))
      } else {
        await reqJson('/api/chiron/email/account', jsonInit('PUT', payload()))
      }
      onSaved()
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : t('ea.saveFail'))
    } finally { setBusy(false) }
  }

  const body = (
    <form className={embedded ? undefined : 'app-pad'} onSubmit={save}
      style={embedded ? undefined : { maxWidth: 520 }}>
      {!embedded && (
        <h2>{mode === 'add' ? t('ea.addTitle') : account.configured ? t('ea.editTitle') : t('ea.connectTitle')}</h2>
      )}
      {!hideOauth && (
        <>
          <OAuthButtons />
          <div style={{
            display: 'flex', alignItems: 'center', gap: 10, margin: '14px 0',
            color: 'var(--muted)', fontSize: 12.5,
          }}>
            <span style={{ flex: 1, height: 1, background: 'var(--border)' }} />
            {t('ea.orManual')}
            <span style={{ flex: 1, height: 1, background: 'var(--border)' }} />
          </div>
          <p style={{ marginBottom: 14 }}>
            {t('ea.intro')}
          </p>
        </>
      )}
      <div className="field">
        <label>{t('ea.emailLabel')}</label>
        <input type="email" value={form.email} onChange={set('email')}
          onBlur={() => {
            const addr = form.email.trim()
            if (addr && addr !== lastDetected.current && EMAIL_LOOSE_RE.test(addr)) {
              void runDetect(addr)
            }
          }}
          placeholder={t('ea.emailPlaceholder')} required />
        {detect.kind === 'detecting' && (
          <p style={{ fontSize: 12.5, color: 'var(--muted)', marginTop: 6 }}>{t('ea.detecting')}</p>
        )}
        {detect.kind === 'found' && (
          <p style={{ fontSize: 12.5, color: 'var(--muted)', marginTop: 6 }}>
            {t('ea.detected', { provider: detect.provider })}
          </p>
        )}
        {detect.kind === 'notfound' && (
          <p style={{ fontSize: 12.5, color: 'var(--muted)', marginTop: 6 }}>
            {t('ea.notDetected')}
          </p>
        )}
      </div>
      <div className="field">
        <label>{t('ea.displayName')}</label>
        <input value={form.display_name} onChange={set('display_name')} placeholder={t('ea.displayNamePlaceholder')} />
      </div>
      <div style={{ display: 'flex', gap: 12 }}>
        <div className="field" style={{ flex: 2 }}>
          <label>{t('ea.imapServer')}</label>
          <input value={form.imap_host} onChange={set('imap_host')} placeholder="imap.gmail.com" required />
        </div>
        <div className="field" style={{ flex: 1 }}>
          <label>{t('ea.imapPort')}</label>
          <input type="number" value={form.imap_port} onChange={set('imap_port')} />
        </div>
      </div>
      <div style={{ display: 'flex', gap: 12 }}>
        <div className="field" style={{ flex: 2 }}>
          <label>{t('ea.smtpServer')}</label>
          <input value={form.smtp_host} onChange={set('smtp_host')} placeholder="smtp.gmail.com" required />
        </div>
        <div className="field" style={{ flex: 1 }}>
          <label>{t('ea.smtpPort')}</label>
          <input type="number" value={form.smtp_port} onChange={set('smtp_port')} />
        </div>
      </div>
      <div className="field">
        <label>{t('ea.username')}</label>
        <input value={form.username} onChange={set('username')} placeholder={t('ea.usernamePlaceholder')} />
      </div>
      <div className="field">
        <label>Password{account.password_set ? t('ea.passwordSavedSuffix') : ''}</label>
        <input type="password" value={form.password} onChange={set('password')}
          placeholder={account.password_set ? t('ea.passwordPlaceholderSaved') : 'Password / App Password'} autoComplete="new-password" />
      </div>
      {msg && <p style={{ color: 'var(--ok)', fontSize: 13 }}>{msg}</p>}
      {err && <p className="err">{err}</p>}
      {errTech && <p style={{ fontSize: 12, color: 'var(--muted)', marginTop: -6 }}>{errTech}</p>}
      <div style={{ display: 'flex', gap: 8, marginTop: 6, flexWrap: 'wrap' }}>
        <button type="submit" className="btn-primary" disabled={busy} style={{ width: 'auto', padding: '0 22px' }}>
          {busy ? t('ea.savingBtn') : t('ea.saveBtn')}
        </button>
        <button type="button" className="btn-ghost" disabled={testing} onClick={test} style={{ height: 38 }}>
          {testing ? t('ea.testingBtn') : t('ea.testBtn')}
        </button>
        {onCancel && (
          <button type="button" className="btn-ghost" onClick={onCancel} style={{ height: 38 }}>{t('common.cancel')}</button>
        )}
      </div>
    </form>
  )

  if (embedded) return body
  return <div style={{ overflowY: 'auto', height: '100%' }}>{body}</div>
}
