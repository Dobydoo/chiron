import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  listLibraryTrash, listNotesTrash, listRecycleBin,
  purgeLibraryFile, purgeNote, purgeSession,
  restoreLibraryFile, restoreNote, restoreSession,
  type LibraryTrashEntry, type NoteItem, type SessionSummary,
} from './api'
import { Icon } from './icons'
import { Dialog } from './ui'
import { useT, type TFunc } from './i18n'
import { relTime } from './wm'

// The Trash window: every soft-deleted thing in one place — Chat
// conversations (sessions recycle bin), Notes, and Library files —
// merged client-side from the three per-source trash endpoints. Each
// action is routed back to the endpoint of the item's own source.

type Source = 'session' | 'note' | 'library'
type Filter = 'all' | Source

interface TrashItem {
  key: string
  source: Source
  id: string
  title: string
  deletedAt: string | number | null
  meta: string
}

function fmtSize(n: number): string {
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`
}

function fileKind(e: LibraryTrashEntry, t: TFunc): string {
  const m = e.mime_type || ''
  if (m === 'application/pdf') return 'PDF'
  if (m.includes('epub')) return 'EPUB'
  if (m.startsWith('image/')) return t('library.kind.image')
  if (m.startsWith('video/')) return t('library.kind.video')
  if (m.startsWith('audio/')) return t('library.kind.audio')
  if (m.startsWith('text/')) return t('library.kind.text')
  const ext = e.filename.split('.').pop()?.toUpperCase() ?? 'File'
  return ext.slice(0, 6)
}

const restoreBySource: Record<Source, (id: string) => Promise<void>> = {
  session: restoreSession,
  note: restoreNote,
  library: restoreLibraryFile,
}
const purgeBySource: Record<Source, (id: string) => Promise<void>> = {
  session: purgeSession,
  note: purgeNote,
  library: purgeLibraryFile,
}

export function TrashApp() {
  const { t, lang } = useT()
  const [sessions, setSessions] = useState<SessionSummary[]>([])
  const [notes, setNotes] = useState<NoteItem[]>([])
  const [files, setFiles] = useState<LibraryTrashEntry[]>([])
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [filter, setFilter] = useState<Filter>('all')
  const [q, setQ] = useState('')
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [purgeTarget, setPurgeTarget] = useState<TrashItem | null>(null)
  const [confirmBulkPurge, setConfirmBulkPurge] = useState(false)
  const [confirmEmptyAll, setConfirmEmptyAll] = useState(false)
  const selectAllRef = useRef<HTMLInputElement>(null)

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const [s, n, f] = await Promise.all([listRecycleBin(), listNotesTrash(), listLibraryTrash()])
      setSessions(s)
      setNotes(n)
      setFiles(f)
    } catch { /* lists stay as-is */ } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => { void load() }, [load])

  // Keep the window fresh when items are deleted/restored elsewhere.
  useEffect(() => {
    const on = () => void load()
    window.addEventListener('chiron-sessions-refresh', on)
    window.addEventListener('chiron-notes-changed', on)
    window.addEventListener('chiron-library-changed', on)
    return () => {
      window.removeEventListener('chiron-sessions-refresh', on)
      window.removeEventListener('chiron-notes-changed', on)
      window.removeEventListener('chiron-library-changed', on)
    }
  }, [load])

  const items = useMemo<TrashItem[]>(() => {
    const out: TrashItem[] = []
    for (const s of sessions) {
      out.push({
        key: `session:${s.id}`, source: 'session', id: s.id,
        title: s.title?.trim() || t('shell.conversation'),
        deletedAt: s.deleted_at ?? s.updated_at,
        meta: s.message_count > 0 ? t('shell.trashMessages', { count: s.message_count }) : '',
      })
    }
    for (const n of notes) {
      const snippet = n.body.trim().replace(/\s+/g, ' ').slice(0, 90)
      out.push({
        key: `note:${n.id}`, source: 'note', id: n.id,
        title: n.title.trim() || t('notes.untitled'),
        deletedAt: n.deleted_at,
        meta: snippet || t('trash.noteEmpty'),
      })
    }
    for (const f of files) {
      out.push({
        key: `library:${f.id}`, source: 'library', id: f.id,
        title: f.filename,
        deletedAt: f.deleted_at,
        meta: `${fileKind(f, t)} · ${fmtSize(f.size_bytes)}`,
      })
    }
    const ms = (v: string | number | null): number => {
      if (v == null) return 0
      return typeof v === 'number' ? (v > 1e12 ? v : v * 1000) : new Date(v).getTime() || 0
    }
    return out.sort((a, b) => ms(b.deletedAt) - ms(a.deletedAt))
  }, [sessions, notes, files, t])

  const counts = useMemo(() => ({
    all: items.length,
    session: items.filter((i) => i.source === 'session').length,
    note: items.filter((i) => i.source === 'note').length,
    library: items.filter((i) => i.source === 'library').length,
  }), [items])

  const visible = useMemo(() => items.filter((i) => {
    if (filter !== 'all' && i.source !== filter) return false
    if (q && !i.title.toLowerCase().includes(q.toLowerCase())) return false
    return true
  }), [items, filter, q])

  // Selection only ever covers visible items.
  const selVisible = useMemo(
    () => visible.filter((i) => selected.has(i.key)),
    [visible, selected],
  )
  useEffect(() => {
    if (selectAllRef.current) {
      selectAllRef.current.indeterminate =
        selVisible.length > 0 && selVisible.length < visible.length
    }
  }, [selVisible.length, visible.length])

  const toggleOne = (key: string) => {
    setSelected((prev) => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }
  const toggleAll = () => {
    setSelected((prev) => {
      const next = new Set(prev)
      if (selVisible.length === visible.length && visible.length > 0) {
        visible.forEach((i) => next.delete(i.key))
      } else {
        visible.forEach((i) => next.add(i.key))
      }
      return next
    })
  }

  const notifySources = (srcs: Set<Source>) => {
    if (srcs.has('session')) window.dispatchEvent(new CustomEvent('chiron-sessions-refresh'))
    if (srcs.has('note')) window.dispatchEvent(new CustomEvent('chiron-notes-changed'))
    if (srcs.has('library')) window.dispatchEvent(new CustomEvent('chiron-library-changed'))
  }

  const runBulk = async (list: TrashItem[], mode: 'restore' | 'purge') => {
    if (busy || list.length === 0) return
    setBusy(true)
    const touched = new Set<Source>()
    try {
      for (const item of list) {
        try {
          await (mode === 'restore' ? restoreBySource : purgeBySource)[item.source](item.id)
          touched.add(item.source)
        } catch { /* a failed item stays in the bin; the reload shows it */ }
      }
      setSelected(new Set())
      await load()
      notifySources(touched)
    } finally {
      setBusy(false)
    }
  }

  const doSinglePurge = async () => {
    const item = purgeTarget
    if (!item || busy) return
    setBusy(true)
    try {
      await purgeBySource[item.source](item.id)
      setPurgeTarget(null)
      setSelected((prev) => {
        const next = new Set(prev)
        next.delete(item.key)
        return next
      })
      await load()
      notifySources(new Set([item.source]))
    } catch { /* keep the confirm dialog open on failure */ } finally {
      setBusy(false)
    }
  }

  const doSingleRestore = async (item: TrashItem) => {
    if (busy) return
    setBusy(true)
    try {
      await restoreBySource[item.source](item.id)
      setSelected((prev) => {
        const next = new Set(prev)
        next.delete(item.key)
        return next
      })
      await load()
      notifySources(new Set([item.source]))
    } catch { /* list stays as-is */ } finally {
      setBusy(false)
    }
  }

  const catLabel = (s: Source): string =>
    s === 'session' ? t('trash.cat.session') : s === 'note' ? t('trash.cat.note') : t('trash.cat.library')

  const chips: Array<{ id: Filter; label: string; count: number }> = [
    { id: 'all', label: t('trash.filter.all'), count: counts.all },
    { id: 'session', label: t('trash.filter.sessions'), count: counts.session },
    { id: 'note', label: t('trash.filter.notes'), count: counts.note },
    { id: 'library', label: t('trash.filter.library'), count: counts.library },
  ]

  return (
    <div className="trash-app">
      <div className="trash-head" style={{ marginBottom: 0 }}>
        <span className="trash-head-icon"><Icon name="trash-2" size={18} /></span>
        <div style={{ flex: 1, minWidth: 0 }}>
          <h3 className="dialog-title" style={{ margin: 0 }}>{t('shell.trashTitle')}</h3>
          {!loading && items.length > 0 && (
            <p className="trash-count">{t('trash.countItems', { count: items.length })}</p>
          )}
        </div>
        {items.length > 0 && (
          <button type="button" className="btn-ghost small trash-purge" disabled={busy}
            onClick={() => setConfirmEmptyAll(true)}>
            {t('shell.trashEmptyAll')}
          </button>
        )}
      </div>

      {loading ? (
        <p style={{ margin: 0 }}>{t('common.loading')}</p>
      ) : items.length === 0 ? (
        <div className="trash-empty">
          <span className="trash-empty-icon"><Icon name="trash-2" size={24} /></span>
          <h4 className="trash-empty-title">{t('shell.trashEmptyTitle')}</h4>
          <p>{t('trash.emptyHint')}</p>
        </div>
      ) : (
        <>
          <div className="trash-toolbar">
            <label className="trash-selectall">
              <input ref={selectAllRef} type="checkbox" className="trash-check"
                checked={visible.length > 0 && selVisible.length === visible.length}
                onChange={toggleAll} disabled={busy || visible.length === 0} />
              {t('trash.selectAll')}
            </label>
            <div className="trash-chips">
              {chips.map((c) => (
                <button key={c.id} type="button"
                  className={`trash-chip${filter === c.id ? ' active' : ''}`}
                  onClick={() => setFilter(c.id)}>
                  {c.label} · {c.count}
                </button>
              ))}
            </div>
            <input className="trash-search" type="search" value={q}
              placeholder={t('trash.searchPlaceholder')}
              onChange={(e) => setQ(e.target.value)} />
          </div>

          {selVisible.length > 0 && (
            <div className="trash-bulk">
              <span>{t('trash.selectedCount', { count: selVisible.length })}</span>
              <span style={{ flex: 1 }} />
              <button type="button" className="btn-ghost small trash-restore" disabled={busy}
                onClick={() => void runBulk(selVisible, 'restore')}>
                {t('trash.restoreN', { count: selVisible.length })}
              </button>
              <button type="button" className="btn-ghost small trash-purge" disabled={busy}
                onClick={() => setConfirmBulkPurge(true)}>
                {t('trash.purgeN', { count: selVisible.length })}
              </button>
            </div>
          )}

          {visible.length === 0 ? (
            <div className="trash-empty">
              <span className="trash-empty-icon"><Icon name="search" size={22} /></span>
              <h4 className="trash-empty-title">
                {q ? t('trash.emptySearchTitle') : t('trash.emptyFilterTitle')}
              </h4>
              <p>{q ? t('trash.emptySearchHint', { q }) : t('trash.emptyFilterHint')}</p>
            </div>
          ) : (
            <div className="trash-list">
              {visible.map((item) => (
                <div key={item.key} className="trash-row">
                  <input type="checkbox" className="trash-check"
                    checked={selected.has(item.key)} disabled={busy}
                    onChange={() => toggleOne(item.key)}
                    aria-label={item.title} />
                  <span className="trash-info">
                    <span className="trash-title">
                      {item.title}
                      <span className="trash-cat">{catLabel(item.source)}</span>
                    </span>
                    <span className="trash-time">
                      {t('shell.trashDeleted', { rel: relTime(item.deletedAt ?? 0, lang) })}
                      {item.meta ? ` · ${item.meta}` : ''}
                    </span>
                  </span>
                  <button type="button" className="btn-ghost small trash-restore" disabled={busy}
                    onClick={() => void doSingleRestore(item)}>
                    {t('shell.restore')}
                  </button>
                  <button type="button" className="btn-ghost small trash-purge" disabled={busy}
                    onClick={() => setPurgeTarget(item)}>
                    {t('shell.purge')}
                  </button>
                </div>
              ))}
            </div>
          )}
        </>
      )}

      {purgeTarget && (
        <Dialog title={t('shell.purgeTitle')} danger busy={busy}
          confirmLabel={t('shell.purge')} cancelLabel={t('common.cancel')}
          onConfirm={() => void doSinglePurge()}
          onCancel={() => setPurgeTarget(null)}>
          {t('trash.purgeItemBodyA')}<b>{purgeTarget.title}</b>{t('shell.purgeBodyB')}
          <b>{t('shell.purgeBodyBold')}</b>{t('shell.purgeBodyC')}
        </Dialog>
      )}
      {confirmBulkPurge && (
        <Dialog title={t('trash.bulkPurgeTitle', { count: selVisible.length })} danger busy={busy}
          confirmLabel={t('trash.purgeN', { count: selVisible.length })} cancelLabel={t('common.cancel')}
          onConfirm={() => { setConfirmBulkPurge(false); void runBulk(selVisible, 'purge') }}
          onCancel={() => setConfirmBulkPurge(false)}>
          {t('trash.bulkPurgeBody')}<b>{t('shell.purgeBodyBold')}</b>{t('shell.purgeBodyC')}
        </Dialog>
      )}
      {confirmEmptyAll && (
        <Dialog title={t('shell.trashEmptyAllTitle')} danger busy={busy}
          confirmLabel={t('shell.trashEmptyAll')} cancelLabel={t('common.cancel')}
          onConfirm={() => { setConfirmEmptyAll(false); void runBulk(items, 'purge') }}
          onCancel={() => setConfirmEmptyAll(false)}>
          {t('trash.emptyAllBodyA')}<b>{items.length}</b>{t('trash.emptyAllBodyB')}
          <b>{t('shell.purgeBodyBold')}</b>{t('shell.purgeBodyC')}
        </Dialog>
      )}
    </div>
  )
}
