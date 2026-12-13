import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  createNote, deleteNote, listNotes, updateNote, type NoteItem,
} from './api'
import { Icon } from './icons'
import { useT } from './i18n'
import { relTime } from './wm'

// Notes: a two-pane window. The list comes from GET /api/chiron/notes
// (server order: pinned first, then most recently updated). The editor
// autosaves title/body with a debounce and shows the save state; pin
// and delete act immediately. Deleting is a soft delete — the note
// lands in the Trash window under the Notes category.

type SaveState = 'saved' | 'saving' | 'unsaved'

function sortNotes(list: NoteItem[]): NoteItem[] {
  return [...list].sort(
    (a, b) => Number(b.pinned) - Number(a.pinned) || b.updated_at - a.updated_at,
  )
}

export function NotesApp() {
  const { t, lang } = useT()
  const [notes, setNotes] = useState<NoteItem[]>([])
  const [loading, setLoading] = useState(true)
  // Full-list "Loading..." is a first-load state only: once any load
  // has completed, background refreshes keep showing the current list
  // until the new data lands (no flicker back to a loading pane).
  const [loadedOnce, setLoadedOnce] = useState(false)
  const [err, setErr] = useState('')
  const [q, setQ] = useState('')
  const [selId, setSelId] = useState<string | null>(null)
  const [title, setTitle] = useState('')
  const [body, setBody] = useState('')
  const [saveState, setSaveState] = useState<SaveState>('saved')

  const selIdRef = useRef<string | null>(null)
  selIdRef.current = selId
  const saveTimer = useRef<number | null>(null)
  const pendingRef = useRef<{ id: string; title: string; body: string } | null>(null)

  const flushSave = useCallback(async () => {
    const p = pendingRef.current
    if (!p) return
    pendingRef.current = null
    if (saveTimer.current) {
      window.clearTimeout(saveTimer.current)
      saveTimer.current = null
    }
    setSaveState('saving')
    try {
      const updated = await updateNote(p.id, { title: p.title, body: p.body })
      setNotes((prev) => sortNotes(prev.map((n) => (n.id === updated.id ? updated : n))))
      setSaveState('saved')
    } catch {
      pendingRef.current = p
      setSaveState('unsaved')
    }
  }, [])

  const scheduleSave = useCallback((id: string, nextTitle: string, nextBody: string) => {
    pendingRef.current = { id, title: nextTitle, body: nextBody }
    setSaveState('unsaved')
    if (saveTimer.current) window.clearTimeout(saveTimer.current)
    saveTimer.current = window.setTimeout(() => { void flushSave() }, 700)
  }, [flushSave])

  const reload = useCallback(async (keepLoading = false) => {
    if (keepLoading) setLoading(true)
    try {
      const list = sortNotes(await listNotes())
      setNotes(list)
      setErr('')
      const sel = selIdRef.current
      if (sel && !list.some((n) => n.id === sel)) {
        setSelId(null)
        setTitle('')
        setBody('')
        setSaveState('saved')
      }
    } catch {
      setErr(t('notes.loadFail'))
    } finally {
      setLoadedOnce(true)
      if (keepLoading) setLoading(false)
    }
  }, [t])

  useEffect(() => { void reload(true) }, [reload])

  // A note restored or purged in the Trash window changes this list.
  useEffect(() => {
    const on = () => void reload()
    window.addEventListener('chiron-notes-changed', on)
    return () => window.removeEventListener('chiron-notes-changed', on)
  }, [reload])

  // Flush a pending autosave when the window closes.
  useEffect(() => () => { void flushSave() }, [flushSave])

  const filtered = useMemo(() => {
    const needle = q.trim().toLowerCase()
    if (!needle) return notes
    return notes.filter(
      (n) => n.title.toLowerCase().includes(needle) || n.body.toLowerCase().includes(needle),
    )
  }, [notes, q])

  const selected = useMemo(
    () => notes.find((n) => n.id === selId) ?? null,
    [notes, selId],
  )

  const selectNote = (n: NoteItem) => {
    if (pendingRef.current && pendingRef.current.id !== n.id) void flushSave()
    setSelId(n.id)
    setTitle(n.title)
    setBody(n.body)
    setSaveState(pendingRef.current?.id === n.id ? 'unsaved' : 'saved')
  }

  const newNote = async () => {
    if (pendingRef.current) void flushSave()
    try {
      const n = await createNote()
      setNotes((prev) => sortNotes([n, ...prev]))
      setSelId(n.id)
      setTitle(n.title)
      setBody(n.body)
      setSaveState('saved')
    } catch {
      setErr(t('notes.loadFail'))
    }
  }

  const togglePin = async (n: NoteItem) => {
    try {
      const updated = await updateNote(n.id, { pinned: !n.pinned })
      setNotes((prev) => sortNotes(prev.map((x) => (x.id === updated.id ? updated : x))))
    } catch { /* list stays as-is */ }
  }

  const removeNote = async (n: NoteItem) => {
    try {
      await deleteNote(n.id)
      window.dispatchEvent(new CustomEvent('chiron-notes-changed'))
      const rest = notes.filter((x) => x.id !== n.id)
      setNotes(rest)
      if (selIdRef.current === n.id) {
        if (pendingRef.current?.id === n.id) {
          pendingRef.current = null
          if (saveTimer.current) window.clearTimeout(saveTimer.current)
        }
        const next = rest[0] ?? null
        setSelId(next?.id ?? null)
        setTitle(next?.title ?? '')
        setBody(next?.body ?? '')
        setSaveState('saved')
      }
    } catch { /* list stays as-is */ }
  }

  const onTitle = (v: string) => {
    setTitle(v)
    if (selId) scheduleSave(selId, v, body)
  }
  const onBody = (v: string) => {
    setBody(v)
    if (selId) scheduleSave(selId, title, v)
  }

  const saveLabel =
    saveState === 'saving' ? t('notes.saving')
    : saveState === 'unsaved' ? t('notes.unsaved')
    : t('notes.saved')

  return (
    <div className={`notes-app${selId ? ' show-editor' : ''}`}>
      <div className="notes-list">
        <div className="notes-list-head">
          <input className="notes-search" type="search" value={q}
            placeholder={t('notes.searchPlaceholder')}
            onChange={(e) => setQ(e.target.value)} />
          <button type="button" className="btn-primary small" onClick={() => void newNote()}>
            <Icon name="plus" size={14} /> {t('notes.new')}
          </button>
        </div>
        <div className="notes-items">
          {loading && !loadedOnce ? (
            <p className="notes-pad">{t('common.loading')}</p>
          ) : err && notes.length === 0 ? (
            <div className="notes-pad">
              <p style={{ margin: '0 0 8px' }}>{err}</p>
              <button type="button" className="btn-ghost small" onClick={() => void reload(true)}>
                {t('common.retry')}
              </button>
            </div>
          ) : notes.length === 0 ? (
            <div className="trash-empty" style={{ paddingTop: 36 }}>
              <span className="trash-empty-icon"><Icon name="sticky-note" size={22} /></span>
              <h4 className="trash-empty-title">{t('notes.emptyTitle')}</h4>
              <p>{t('notes.emptyHint')}</p>
            </div>
          ) : filtered.length === 0 ? (
            <p className="notes-pad">{t('notes.noResults')}</p>
          ) : (
            filtered.map((n) => (
              <button key={n.id} type="button"
                className={`notes-item${n.id === selId ? ' active' : ''}`}
                onClick={() => selectNote(n)}>
                <span className="notes-item-top">
                  {n.pinned && <Icon name="pin" size={12} />}
                  <span className="notes-item-title">{n.title.trim() || t('notes.untitled')}</span>
                </span>
                <span className="notes-item-snippet">
                  {n.body.trim().replace(/\s+/g, ' ').slice(0, 90) || t('notes.emptySnippet')}
                </span>
                <span className="notes-item-time">{relTime(n.updated_at, lang)}</span>
              </button>
            ))
          )}
        </div>
      </div>

      <div className="notes-editor">
        {selected ? (
          <>
            <div className="notes-editor-bar">
              <button type="button" className="btn-ghost small notes-back"
                onClick={() => { void flushSave(); setSelId(null) }}>
                <Icon name="chevron-left" size={14} /> {t('notes.back')}
              </button>
              <span className={`notes-save-state ${saveState}`}>
                {saveState === 'saved' && <Icon name="check" size={12} />}
                {saveLabel}
              </span>
              <span style={{ flex: 1 }} />
              <button type="button" className={`btn-ghost small${selected.pinned ? ' notes-pin-on' : ''}`}
                aria-pressed={selected.pinned} title={t('notes.pin')}
                onClick={() => void togglePin(selected)}>
                <Icon name="pin" size={14} /> {t('notes.pin')}
              </button>
              <button type="button" className="btn-ghost small trash-purge"
                onClick={() => void removeNote(selected)}>
                <Icon name="trash-2" size={14} /> {t('notes.delete')}
              </button>
            </div>
            <input className="notes-title-input" value={title}
              placeholder={t('notes.titlePlaceholder')}
              onChange={(e) => onTitle(e.target.value)} />
            <textarea className="notes-body" value={body}
              placeholder={t('notes.bodyPlaceholder')}
              onChange={(e) => onBody(e.target.value)} />
          </>
        ) : (
          <div className="trash-empty" style={{ margin: 'auto' }}>
            <span className="trash-empty-icon"><Icon name="sticky-note" size={22} /></span>
            <h4 className="trash-empty-title">{t('notes.selectHint')}</h4>
          </div>
        )}
      </div>
    </div>
  )
}
