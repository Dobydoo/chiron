import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import DOMPurify from 'dompurify'
import { activateEmailAccount, getContacts, getEmailAccounts, ProviderLogo, type EmailAccount, type GoogleContact } from './emailAccount'
import { Icon, type IconName } from './icons'
import { relTime, useShell } from './wm'
import { tr, useT, type Lang, type StringKey, type TFunc } from './i18n'
import { noteLockedResponse } from './privacy'

// Email app (M3, multi-account Nov 2026): several IMAP/SMTP accounts
// per user, one active at a time (switcher in the toolbar; the account
// list itself lives in Settings, see emailAccount.tsx + settings.tsx);
// this window only reads the mailbox of the active account. While no
// account is connected it shows an inert mailbox skeleton with a card
// that jumps to Settings.
// Backend: /api/chiron/email/* (fork router chiron_email.py).

interface MailSummary {
  uid: string
  from: string
  subject: string
  date: string
  seen: boolean
  snippet: string
}

interface MailFull {
  uid: string
  folder: string
  from: string
  to: string
  subject: string
  date: string
  body: string
  html: string | null
  seen: boolean
}

async function reqJson<T>(path: string, init?: RequestInit): Promise<T> {
  const r = await fetch(path, { credentials: 'include', ...init })
  const d = (await r.json().catch(() => ({}))) as Record<string, unknown>
  if (!r.ok) {
    // A lapsed privacy grant surfaces as the PIN pad (the gate
    // re-renders), not as a bare "Request failed".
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

function fmtDate(iso: string, lang: Lang): string {
  if (!iso) return ''
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  return d.toLocaleString(lang === 'en' ? 'en-US' : 'id-ID', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })
}

function folderRank(name: string): number {
  const n = name.toLowerCase()
  if (n === 'inbox') return 0
  if (n.includes('sent')) return 1
  if (n.includes('draft')) return 2
  if (n.includes('trash') || n.includes('deleted')) return 3
  if (n.includes('spam') || n.includes('junk')) return 4
  return 5
}

/** Rail icon per folder, from the app's icon vocabulary. System
 *  report folders (DMARC / TLSRPT) get the shield; anything unknown
 *  falls back to a plain mail icon. */
export function folderIcon(name: string): IconName {
  const n = name.toLowerCase()
  if (n === 'inbox') return 'inbox'
  if (n.includes('sent')) return 'send'
  if (n.includes('draft')) return 'square-pen'
  if (n.includes('trash') || n.includes('deleted')) return 'trash-2'
  if (n.includes('spam') || n.includes('junk')) return 'alert-circle'
  if (n.includes('archive')) return 'archive'
  if (n.includes('dmarc') || n.includes('tlsrpt') || n.includes('report')) return 'shield-check'
  return 'mail'
}

// One folder as the backend reports it: `id` is the real IMAP path
// (message calls keep working), `kind` comes from the server's
// special-use attributes. Gmail accounts render by kind (localized
// names, Gmail's own order, labels last); other accounts keep the
// raw-name rendering they have always had.
export interface MailFolder {
  id: string
  name: string
  kind: 'inbox' | 'sent' | 'drafts' | 'trash' | 'spam' | 'all' | 'important' | 'starred' | 'label'
}

const GMAIL_KIND_RANK: Record<string, number> = {
  inbox: 0, starred: 1, important: 2, sent: 3, drafts: 4, all: 5, spam: 6, trash: 7, label: 8,
}

function folderKindIcon(kind: string): IconName {
  switch (kind) {
    case 'inbox': return 'inbox'
    case 'starred': return 'star'
    case 'important': return 'flag'
    case 'sent': return 'send'
    case 'drafts': return 'square-pen'
    case 'all': return 'mail'
    case 'spam': return 'alert-circle'
    case 'trash': return 'trash-2'
    default: return 'folder'
  }
}

// ── Empty skeleton (no account connected) ─────────────────────────────────
// The connected mailbox's layout, inert: folder rail, message list and
// reading pane rendered as muted placeholders, with one centered card
// whose button jumps to the Settings Email section. No data, nothing
// clickable except that button.

function skelFolders(t: TFunc): Array<{ label: string; icon: IconName }> {
  return [
    { label: t('email.folder.inbox'), icon: 'inbox' },
    { label: t('email.folder.sent'), icon: 'send' },
    { label: t('email.folder.drafts'), icon: 'file-text' },
    { label: t('email.folder.spam'), icon: 'alert-circle' },
    { label: t('email.folder.trash'), icon: 'trash-2' },
  ]
}

function EmailSkeleton({ onConnect }: { onConnect: () => void }) {
  const { t } = useT()
  return (
    <div className="email-skel">
      <div className="email-skel-ghost" aria-hidden="true">
        <div className="email-skel-toolbar">
          <span className="skel-pill accent" style={{ width: 104 }} />
          <span className="skel-pill" style={{ width: 78 }} />
          <span style={{ flex: 1 }} />
          <span className="skel-pill" style={{ width: 130 }} />
        </div>
        <div className="email-skel-body">
          <aside className="email-skel-folders">
            {skelFolders(t).map((f) => (
              <div key={f.label} className="email-skel-folder">
                <Icon name={f.icon} size={16} />
                <span className="sk-label">{f.label}</span>
              </div>
            ))}
          </aside>
          <div className="email-skel-list">
            {[88, 64, 92, 57, 79, 70, 84].map((w, i) => (
              <div key={i} className="email-skel-msg">
                <div className="skel-bar" style={{ width: `${w}%` }} />
                <div className="skel-bar" style={{ width: `${Math.max(34, w - 20)}%`, opacity: 0.7 }} />
                <div className="skel-bar" style={{ width: `${Math.max(26, w - 38)}%`, opacity: 0.45, marginBottom: 0 }} />
              </div>
            ))}
          </div>
          <div className="email-skel-read">
            <div className="skel-bar" style={{ width: '52%', height: 13, marginBottom: 12 }} />
            <div className="skel-bar" style={{ width: '34%', marginBottom: 8 }} />
            <div className="skel-bar" style={{ width: '27%', marginBottom: 22 }} />
            {[96, 100, 88, 100, 63].map((w, i) => (
              <div key={i} className="skel-bar" style={{ width: `${w}%`, marginBottom: 9 }} />
            ))}
          </div>
        </div>
      </div>
      <div className="email-skel-overlay">
        <div className="email-skel-card">
          <span className="sk-ico"><Icon name="mail" size={27} /></span>
          <h3>{t('email.skelTitle')}</h3>
          <p>{t('email.skelBody')}</p>
          <button type="button" className="btn-primary" style={{ width: 'auto', padding: '0 22px' }} onClick={onConnect}>
            <Icon name="settings" size={16} /> {t('email.skelBtn')}
          </button>
        </div>
      </div>
    </div>
  )
}

// ── Message body ──────────────────────────────────────────────────────────
// HTML mail is rendered formatted: sanitized with DOMPurify (the same
// library the Chat pipeline uses) plus an explicit ban on interactive
// and embedding tags. Remote images are blocked by default so senders
// cannot track opens silently; a per-message button loads them.
// Plain-text mail is rendered as-is with URLs turned into real links.

function sanitizeEmailHtml(raw: string): string {
  return DOMPurify.sanitize(raw, {
    FORBID_TAGS: ['form', 'input', 'button', 'textarea', 'select', 'iframe',
      'object', 'embed', 'link', 'meta', 'base', 'title', 'style', 'script', 'svg', 'math'],
  })
}

function processEmailHtml(clean: string, showImages: boolean): { html: string; blocked: number } {
  const doc = new DOMParser().parseFromString(clean, 'text/html')
  doc.querySelectorAll('a').forEach((a) => {
    a.setAttribute('target', '_blank')
    a.setAttribute('rel', 'noopener noreferrer')
  })
  let blocked = 0
  doc.querySelectorAll('img').forEach((img) => {
    const src = img.getAttribute('src') || ''
    if (/^https?:\/\//i.test(src) && !showImages) {
      img.setAttribute('data-blocked-src', src)
      img.removeAttribute('src')
      img.classList.add('email-img-blocked')
      blocked++
    }
  })
  return { html: doc.body.innerHTML, blocked }
}

const URL_SPLIT = /(https?:\/\/[^\s<]+)/g

function linkify(text: string): ReactNode[] {
  return text.split(URL_SPLIT).map((part, i) => {
    if (!/^https?:\/\//.test(part)) return part
    const trail = part.match(/[.,;:!?)\]]+$/)?.[0] ?? ''
    const url = trail ? part.slice(0, -trail.length) : part
    return (
      <span key={i}>
        <a href={url} target="_blank" rel="noopener noreferrer">{url}</a>
        {trail}
      </span>
    )
  })
}

function MailBody({ body, html }: { body: string; html: string | null }) {
  const { t } = useT()
  const [showImages, setShowImages] = useState(false)
  const processed = useMemo(
    () => (html ? processEmailHtml(sanitizeEmailHtml(html), showImages) : null),
    [html, showImages],
  )
  if (processed) {
    return (
      <div>
        {processed.blocked > 0 && (
          <div className="email-imgbar">
            <Icon name="image" size={15} />
            <span>{t('email.imagesBlocked')}</span>
            <button type="button" className="btn-ghost email-imgbar-btn" onClick={() => setShowImages(true)}>
              {t('email.showImages')}
            </button>
          </div>
        )}
        <div className="email-html" dangerouslySetInnerHTML={{ __html: processed.html }} />
      </div>
    )
  }
  return <div className="email-plain">{linkify(body || t('email.emptyBody'))}</div>
}

// ── Compose ───────────────────────────────────────────────────────────────

// Recipient field with address suggestions from the synced Google
// contacts: typing filters the address book, picking a suggestion
// completes the address being typed (earlier recipients stay put).
function RecipientInput({ value, onChange, placeholder, required }: {
  value: string
  onChange: (v: string) => void
  placeholder?: string
  required?: boolean
}) {
  const [sugs, setSugs] = useState<GoogleContact[]>([])
  const [open, setOpen] = useState(false)
  const [hi, setHi] = useState(0)
  const timer = useRef<number | undefined>(undefined)

  const query = (v: string) => {
    const frag = (v.split(/[,;]/).pop() ?? '').trim()
    window.clearTimeout(timer.current)
    if (!frag) { setSugs([]); setOpen(false); return }
    timer.current = window.setTimeout(async () => {
      try {
        const r = await getContacts(frag)
        setSugs(r.slice(0, 8))
        setHi(0)
        setOpen(r.length > 0)
      } catch { setSugs([]); setOpen(false) }
    }, 180)
  }

  const pick = (c: GoogleContact) => {
    const cut = Math.max(value.lastIndexOf(','), value.lastIndexOf(';'))
    const head = cut >= 0 ? `${value.slice(0, cut + 1)} ` : ''
    onChange(`${head}${c.email}, `)
    setOpen(false)
  }

  return (
    <div className="ac-wrap">
      <input type="text" value={value} placeholder={placeholder} required={required}
        autoComplete="off"
        onChange={(e) => { onChange(e.target.value); query(e.target.value) }}
        onFocus={() => { if (sugs.length) setOpen(true) }}
        onBlur={() => window.setTimeout(() => setOpen(false), 120)}
        onKeyDown={(e) => {
          if (!open || !sugs.length) return
          if (e.key === 'ArrowDown') { e.preventDefault(); setHi((h) => Math.min(h + 1, sugs.length - 1)) }
          else if (e.key === 'ArrowUp') { e.preventDefault(); setHi((h) => Math.max(h - 1, 0)) }
          else if (e.key === 'Enter') { e.preventDefault(); pick(sugs[hi]) }
          else if (e.key === 'Escape') { setOpen(false) }
        }} />
      {open && sugs.length > 0 && (
        <div className="ac-list" role="listbox">
          {sugs.map((c, i) => (
            <button type="button" key={`${c.account}-${c.email}`} role="option" aria-selected={i === hi}
              className={`ac-item${i === hi ? ' hi' : ''}`}
              onMouseDown={(e) => { e.preventDefault(); pick(c) }}
              onMouseEnter={() => setHi(i)}>
              <span className="ac-name">{c.name || c.email}</span>
              {c.name && <span className="ac-email">{c.email}</span>}
            </button>
          ))}
        </div>
      )}
    </div>
  )
}

function Compose({ onDone, onCancel }: { onDone: () => void; onCancel: () => void }) {
  const { t } = useT()
  const [to, setTo] = useState('')
  const [cc, setCc] = useState('')
  const [bcc, setBcc] = useState('')
  const [showCc, setShowCc] = useState(false)
  const [showBcc, setShowBcc] = useState(false)
  const [subject, setSubject] = useState('')
  const [body, setBody] = useState('')
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')

  const send = async (e: React.FormEvent) => {
    e.preventDefault()
    setBusy(true); setErr('')
    try {
      await reqJson('/api/chiron/email/send', jsonInit('POST', { to, cc, bcc, subject, body }))
      onDone()
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : t('email.sendFail'))
    } finally { setBusy(false) }
  }

  return (
    <div className="email-compose-wrap">
      <form className="email-compose" onSubmit={send}>
        <h2>{t('email.composeTitle')}</h2>
        <div className="field">
          <label style={{ display: 'flex', alignItems: 'baseline' }}>
            <span>{t('email.to')}</span>
            <span style={{ flex: 1 }} />
            {!showCc && (
              <button type="button" className="email-cc-toggle" onClick={() => setShowCc(true)}>{t('email.cc')}</button>
            )}
            {!showBcc && (
              <button type="button" className="email-cc-toggle" onClick={() => setShowBcc(true)}>{t('email.bcc')}</button>
            )}
          </label>
          <RecipientInput value={to} onChange={setTo} placeholder={t('email.toPlaceholder')} required />
        </div>
        {showCc && (
          <div className="field">
            <label>{t('email.cc')}</label>
            <RecipientInput value={cc} onChange={setCc} />
          </div>
        )}
        {showBcc && (
          <div className="field">
            <label>{t('email.bcc')}</label>
            <RecipientInput value={bcc} onChange={setBcc} />
          </div>
        )}
        <div className="field">
          <label>{t('email.subject')}</label>
          <input value={subject} onChange={(e) => setSubject(e.target.value)} />
        </div>
        <div className="field email-compose-body">
          <label>{t('email.body')}</label>
          <textarea value={body} onChange={(e) => setBody(e.target.value)} rows={14} />
        </div>
        {err && <p className="err">{err}</p>}
        <div className="email-compose-actions">
          <button type="submit" className="btn-primary" disabled={busy}>
            <Icon name="send" size={15} />
            {busy ? t('email.sending') : t('email.send')}
          </button>
          <button type="button" className="btn-ghost" onClick={onCancel}>{t('common.cancel')}</button>
        </div>
      </form>
    </div>
  )
}

// ── Mailbox ───────────────────────────────────────────────────────────────

export function EmailApp() {
  const { t, lang } = useT()
  const { openApp } = useShell()
  const [account, setAccount] = useState<EmailAccount | null>(null)
  const [accounts, setAccounts] = useState<EmailAccount[]>([])
  const [loadErr, setLoadErr] = useState('')
  const [view, setView] = useState<'mail' | 'compose'>('mail')
  const [folders, setFolders] = useState<MailFolder[]>([])
  const [folder, setFolder] = useState('INBOX')
  const [messages, setMessages] = useState<MailSummary[]>([])
  const [listBusy, setListBusy] = useState(false)
  const [listErr, setListErr] = useState('')
  const [current, setCurrent] = useState<MailFull | null>(null)
  const [reading, setReading] = useState(false)
  // Server-side paging of the message list: the folder can hold
  // tens of thousands of messages, so the list moves in pages and
  // the backend's total drives the pager. Page + page size live in
  // refs too, so the loader never goes stale; the page size is a
  // per-user localStorage preference (default 15).
  const PAGE_SIZES = [10, 15, 25, 50]
  const [page, setPage] = useState(1)
  const [total, setTotal] = useState(0)
  const [perPage, setPerPage] = useState(15)
  const pageRef = useRef(1)
  const perPageRef = useRef(15)
  const perPageKeyRef = useRef('chiron-email-perpage')
  const pageCount = Math.max(1, Math.ceil(total / perPage))

  const loadAccount = useCallback(async () => {
    try {
      const r = await getEmailAccounts()
      setAccounts(r.accounts)
      setAccount(r.accounts.find((a) => a.id === r.active_id) ?? r.accounts[0] ?? { configured: false })
      setLoadErr('')
    } catch (ex) {
      setLoadErr(ex instanceof Error ? ex.message : t('email.loadAccountFail'))
    }
  }, [])

  const switchAccount = async (id: string) => {
    try {
      await activateEmailAccount(id)
      setCurrent(null)
      await loadAccount()
    } catch (ex) {
      setListErr(ex instanceof Error ? ex.message : t('email.activateFail'))
    }
  }

  useEffect(() => { void loadAccount() }, [loadAccount])

  // The account is managed in Settings: when it is connected, edited or
  // disconnected there, Settings dispatches chiron-email-changed and this
  // window re-reads its status (mailbox appears / skeleton returns)
  // without waiting for a remount. Minimizing also unmounts the window,
  // so a restore re-reads the status via the mount effect above anyway.
  useEffect(() => {
    const onChanged = () => void loadAccount()
    window.addEventListener('chiron-email-changed', onChanged)
    return () => window.removeEventListener('chiron-email-changed', onChanged)
  }, [loadAccount])

  // Jump to Settings, Email section: stash the target in a pending
  // marker (Settings may mount only after openApp, mirroring the
  // chiron-load-session pattern), open/focus the window, then fire the
  // event for an already-mounted Settings.
  const goSettingsEmail = useCallback(() => {
    const w = window as unknown as { __chironPendingSettingsSection?: string }
    w.__chironPendingSettingsSection = 'email'
    openApp('settings')
    window.dispatchEvent(new CustomEvent('chiron-settings-goto', { detail: 'email' }))
  }, [openApp ])

  // Gmail accounts get the normalized treatment (kind names + Gmail
  // order); every other account keeps the raw-name list it has today.
  const isGmailAccount = account?.oauth_provider === 'google'
    || (account?.imap_host ?? '').toLowerCase() === 'imap.gmail.com'

  const loadFolders = useCallback(async () => {
    try {
      const r = await reqJson<{ folders: MailFolder[] }>('/api/chiron/email/folders')
      const list = r.folders ?? []
      const sorted = isGmailAccount
        ? [...list].sort((a, b) => (GMAIL_KIND_RANK[a.kind] ?? 9) - (GMAIL_KIND_RANK[b.kind] ?? 9) || a.name.localeCompare(b.name))
        : [...list].sort((a, b) => folderRank(a.name) - folderRank(b.name) || a.name.localeCompare(b.name))
      setFolders(sorted)
      setFolder((cur) => (sorted.some((f) => f.id === cur) ? cur
        : sorted.find((f) => f.kind === 'inbox')?.id
          ?? sorted.find((f) => f.id.toLowerCase() === 'inbox')?.id
          ?? sorted[0]?.id ?? 'INBOX'))
      return sorted
    } catch (ex) {
      setListErr(ex instanceof Error ? ex.message : t('email.foldersFail'))
      return []
    }
  }, [isGmailAccount])

  const loadMessages = useCallback(async (f: string) => {
    setListBusy(true); setListErr('')
    const pp = perPageRef.current
    const p = pageRef.current
    try {
      const r = await reqJson<{ messages: MailSummary[]; total: number }>(
        `/api/chiron/email/messages?folder=${encodeURIComponent(f)}&limit=${pp}&offset=${(p - 1) * pp}`)
      setMessages(r.messages)
      setTotal(r.total ?? r.messages.length)
    } catch (ex) {
      setMessages([])
      setTotal(0)
      setListErr(ex instanceof Error ? ex.message : t('email.messagesFail'))
    } finally { setListBusy(false) }
  }, [])

  const goToPage = (n: number) => {
    const target = Math.min(Math.max(1, n), pageCount)
    pageRef.current = target
    setPage(target)
    void loadMessages(folder)
  }

  const applyPerPage = (v: number) => {
    perPageRef.current = v
    setPerPage(v)
    try { localStorage.setItem(perPageKeyRef.current, String(v)) } catch { /* storage unavailable */ }
    pageRef.current = 1
    setPage(1)
    void loadMessages(folder)
  }

  // The page-size preference is stored per Chiron user; resolve the
  // username once, then adopt the stored value (reloading page 1 if
  // it differs from the default the first paint used).
  useEffect(() => {
    let dead = false
    void reqJson<{ username?: string | null }>('/api/auth/status').then((s) => {
      if (dead || !s.username) return
      perPageKeyRef.current = `chiron-email-perpage:${s.username}`
      try {
        const v = Number(localStorage.getItem(perPageKeyRef.current))
        if (PAGE_SIZES.includes(v) && v !== perPageRef.current) {
          perPageRef.current = v
          setPerPage(v)
          pageRef.current = 1
          setPage(1)
          void loadMessages(folder)
        }
      } catch { /* storage unavailable */ }
    }).catch(() => undefined)
    return () => { dead = true }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => {
    if (account?.configured && view === 'mail') {
      void loadFolders()
    }
  }, [account?.configured, account?.id, view, loadFolders])

  useEffect(() => {
    if (account?.configured && view === 'mail') {
      setCurrent(null)
      // A different folder or account always starts at page 1.
      pageRef.current = 1
      setPage(1)
      void loadMessages(folder)
    }
  }, [folder, account?.configured, account?.id, view, loadMessages])

  // If a refresh shrinks the folder below the current page, fall
  // back to the last page instead of showing an empty list.
  useEffect(() => {
    if (total > 0 && pageRef.current > pageCount) {
      pageRef.current = pageCount
      setPage(pageCount)
      void loadMessages(folder)
    }
  }, [total, pageCount, folder, loadMessages])

  const openMessage = async (m: MailSummary) => {
    setReading(true)
    try {
      const full = await reqJson<MailFull>(
        `/api/chiron/email/messages/${encodeURIComponent(m.uid)}?folder=${encodeURIComponent(folder)}`)
      setCurrent(full)
      setMessages((list) => list.map((x) => (x.uid === m.uid ? { ...x, seen: true } : x)))
    } catch (ex) {
      setListErr(ex instanceof Error ? ex.message : t('email.openFail'))
    } finally { setReading(false) }
  }

  if (account === null) {
    return <div className="app-pad"><p>{loadErr || t('common.loading')}</p></div>
  }

  if (!account.configured) {
    return <EmailSkeleton onConnect={goSettingsEmail} />
  }

  if (view === 'compose') {
    return <Compose onDone={() => { setView('mail'); void loadMessages(folder) }} onCancel={() => setView('mail')} />
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0 }}>
      <div style={{ display: 'flex', gap: 8, padding: '10px 12px', borderBottom: '1px solid var(--border)', alignItems: 'center' }}>
        <button className="btn-primary" style={{ width: 'auto', padding: '0 16px', height: 34 }} onClick={() => setView('compose')}>
          {t('email.composeTitle')}
        </button>
        <button className="btn-ghost" style={{ height: 34 }} disabled={listBusy}
          onClick={() => { void loadFolders(); void loadMessages(folder) }}>
          {listBusy ? t('common.loading') : t('email.refresh')}
        </button>
        <span style={{ flex: 1 }} />
        {accounts.length > 1 ? (
          <select aria-label={t('email.switchAccount')} value={account.id ?? ''}
            onChange={(e) => void switchAccount(e.target.value)}
            style={{ height: 34, border: '1px solid var(--border)', borderRadius: 8, background: 'var(--surface)', color: 'var(--ink)', fontSize: 13, padding: '0 8px', maxWidth: 220 }}>
            {accounts.map((a) => (
              <option key={a.id ?? a.email} value={a.id ?? ''}>{a.email || a.username || '-'}</option>
            ))}
          </select>
        ) : (
          <span style={{ fontSize: 12.5, color: 'var(--muted)' }}>{account.email}</span>
        )}
        <button className="btn-ghost" style={{ height: 34 }} onClick={goSettingsEmail}>{t('email.accountSettings')}</button>
      </div>
      {(() => {
        const g = accounts.find((a) => a.auth_type === 'oauth' && a.oauth_provider === 'google')
        if (!g) return null
        return (
          <div className="email-contacts-bar">
            <ProviderLogo provider="google" size={13} />
            <span>
              {g.contacts_sync_error === 'needs_reconnect'
                ? t('email.contactsReconnect')
                : g.last_contacts_sync
                  ? t('email.contactsSynced', { when: relTime(g.last_contacts_sync, lang) })
                  : t('email.contactsNever')}
            </span>
          </div>
        )
      })()}
      <div style={{ display: 'flex', flex: 1, minHeight: 0 }}>
        <aside className="email-folders">
          {folders.length === 0 && <p className="email-folders-empty">{t('email.noFolders')}</p>}
          {folders.map((f) => {
            const kindLabel = isGmailAccount && f.kind !== 'label'
              ? t(`email.folder.${f.kind}` as StringKey)
              : f.name
            return (
              <button key={f.id} type="button" onClick={() => setFolder(f.id)}
                className={`email-folder-btn${folder === f.id ? ' active' : ''}`}
                aria-current={folder === f.id ? 'true' : undefined}>
                <Icon name={isGmailAccount ? folderKindIcon(f.kind) : folderIcon(f.name)} size={16} />
                <span className="email-folder-label">{kindLabel}</span>
              </button>
            )
          })}
        </aside>
        <div style={{ width: 290, flex: '0 0 290px', borderRight: '1px solid var(--border)', display: 'flex', flexDirection: 'column', minHeight: 0 }}>
          <div key={`${folder}|${page}|${perPage}`} className="email-list-scroll" style={{ flex: 1, overflowY: 'auto', minHeight: 0 }}>
          {listErr && <p className="err" style={{ padding: '10px 12px 0' }}>{listErr}</p>}
          {!listBusy && !listErr && messages.length === 0 && (
            <p style={{ color: 'var(--muted)', fontSize: 13, padding: '14px 12px' }}>{t('email.folderEmpty')}</p>
          )}
          {messages.map((m) => (
            <div key={m.uid} onClick={() => void openMessage(m)}
              style={{ padding: '9px 12px', borderBottom: '1px solid var(--border)', cursor: 'pointer',
                background: current?.uid === m.uid ? 'var(--canvas)' : 'transparent' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                {!m.seen && <span style={{ width: 7, height: 7, borderRadius: '50%', background: 'var(--accent)', flex: '0 0 7px' }} />}
                <span style={{ flex: 1, minWidth: 0, fontSize: 13, fontWeight: m.seen ? 400 : 600, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                  {m.from || t('email.noSender')}
                </span>
                <span style={{ fontSize: 11.5, color: 'var(--muted)' }}>{fmtDate(m.date, lang)}</span>
              </div>
              <div style={{ fontSize: 13.5, fontWeight: m.seen ? 400 : 600, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', marginTop: 2 }}>
                {m.subject || t('email.noSubject')}
              </div>
              {m.snippet && (
                <div style={{ fontSize: 12.5, color: 'var(--muted)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', marginTop: 1 }}>
                  {m.snippet}
                </div>
              )}
            </div>
          ))}
          </div>
          <div className="email-pager">
            <button type="button" className="email-pager-btn" aria-label={t('email.prevPage')}
              disabled={listBusy || page <= 1} onClick={() => goToPage(page - 1)}>
              <Icon name="chevron-left" size={15} />
            </button>
            <span className="email-pager-info">{t('email.pageOf', { x: page, y: pageCount })}</span>
            <button type="button" className="email-pager-btn" aria-label={t('email.nextPage')}
              disabled={listBusy || page >= pageCount} onClick={() => goToPage(page + 1)}>
              <Icon name="chevron-right" size={15} />
            </button>
            <span style={{ flex: 1 }} />
            <span className="email-pager-total">
              {t('email.totalMessages', { n: total.toLocaleString(lang === 'en' ? 'en-US' : 'id-ID') })}
            </span>
            <select aria-label={t('email.perPage')} value={perPage}
              onChange={(e) => applyPerPage(Number(e.target.value))}
              className="email-pager-select">
              {PAGE_SIZES.map((n) => <option key={n} value={n}>{n}</option>)}
            </select>
            <span className="email-pager-perpage">{t('email.perPage')}</span>
          </div>
        </div>
        <div style={{ flex: 1, minWidth: 0, overflowY: 'auto', padding: '16px 18px' }}>
          {reading && <p style={{ color: 'var(--muted)', fontSize: 13.5 }}>{t('email.opening')}</p>}
          {!reading && !current && (
            <p style={{ color: 'var(--muted)', fontSize: 13.5 }}>{t('email.pickMessage')}</p>
          )}
          {!reading && current && (
            <div>
              <h3 style={{ margin: '0 0 6px', fontSize: 16.5, color: 'var(--ink)' }}>{current.subject || t('email.noSubject')}</h3>
              <p style={{ margin: '0 0 2px', fontSize: 13, color: 'var(--muted)' }}>{t('email.from')}{current.from}</p>
              <p style={{ margin: '0 0 2px', fontSize: 13, color: 'var(--muted)' }}>{t('email.toLine')}{current.to}</p>
              <p style={{ margin: '0 0 14px', fontSize: 13, color: 'var(--muted)' }}>{fmtDate(current.date, lang)}</p>
              <MailBody key={current.uid} body={current.body} html={current.html} />
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
