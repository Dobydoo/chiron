import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  createNote, deleteNote, listNotes, updateNote, type NoteItem,
} from './api'
import { Icon } from './icons'
import { useT } from './i18n'
import { relTime } from './wm'
import { RichText } from './markdown'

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

  const [loadedOnce, setLoadedOnce] = useState(false)
  const [err, setErr] = useState('')
  const [q, setQ] = useState('')
  const [selId, setSelId] = useState<string | null>(null)
  const [title, setTitle] = useState('')
  const [body, setBody] = useState('')
  const [saveState, setSaveState] = useState<SaveState>('saved')
  const [view, setView] = useState<'write' | 'preview'>('write')
  const bodyRef = useRef<HTMLTextAreaElement | null>(null)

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

  useEffect(() => {
    const on = () => void reload()
    window.addEventListener('chiron-notes-changed', on)
    return () => window.removeEventListener('chiron-notes-changed', on)
  }, [reload])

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
    } catch {  }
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
    } catch {  }
  }

  const onTitle = (v: string) => {
    setTitle(v)
    if (selId) scheduleSave(selId, v, body)
  }
  const onBody = (v: string) => {
    setBody(v)
    if (selId) scheduleSave(selId, title, v)
  }


  // --- Markdown editing helpers. The stored body stays plain markdown
  // text, so old notes keep working exactly as before.
  const applyBody = (next: string, selStart: number, selEnd: number) => {
    onBody(next)
    requestAnimationFrame(() => {
      const el = bodyRef.current
      if (!el) return
      el.focus()
      el.setSelectionRange(selStart, selEnd)
    })
  }
  const wrapSelection = (mark: string, placeholder: string) => {
    const el = bodyRef.current
    if (!el) return
    const { selectionStart: a, selectionEnd: b } = el
    const inner = body.slice(a, b) || placeholder
    const next = body.slice(0, a) + mark + inner + mark + body.slice(b)
    applyBody(next, a + mark.length, a + mark.length + inner.length)
  }
  const lineRange = () => {
    const el = bodyRef.current
    if (!el) return null
    const a = el.selectionStart, b = el.selectionEnd
    const start = body.lastIndexOf('\n', a - 1) + 1
    let end = body.indexOf('\n', b)
    if (end === -1) end = body.length
    return { a, b, start, end }
  }
  const prefixLines = (make: (i: number) => string, strip: RegExp) => {
    const r = lineRange(); if (!r) return
    const lines = body.slice(r.start, r.end).split('\n')
    const allHave = lines.every((l) => strip.test(l))
    const next = lines.map((l, i) => allHave ? l.replace(strip, '') : make(i) + l.replace(strip, '')).join('\n')
    applyBody(body.slice(0, r.start) + next + body.slice(r.end), r.start, r.start + next.length)
  }
  const indentLines = (dir: 1 | -1) => {
    const r = lineRange(); if (!r) return
    const lines = body.slice(r.start, r.end).split('\n')
    const next = lines.map((l) => dir === 1 ? '  ' + l : l.replace(/^ {1,2}/, '')).join('\n')
    applyBody(body.slice(0, r.start) + next + body.slice(r.end), r.start, r.start + next.length)
  }
  const insertLink = () => {
    const el = bodyRef.current; if (!el) return
    const { selectionStart: a, selectionEnd: b } = el
    const label = body.slice(a, b) || 'text'
    const next = body.slice(0, a) + `[${label}](https://)` + body.slice(b)
    const urlStart = a + label.length + 3
    applyBody(next, urlStart, urlStart + 8)
  }
  const onBodyKey = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    const el = e.currentTarget
    if ((e.ctrlKey || e.metaKey) && !e.altKey) {
      const k = e.key.toLowerCase()
      if (k === 'b') { e.preventDefault(); wrapSelection('**', 'bold'); return }
      if (k === 'i') { e.preventDefault(); wrapSelection('*', 'italic'); return }
      if (k === 'k') { e.preventDefault(); insertLink(); return }
    }
    if (e.key === 'Tab') {
      e.preventDefault()
      indentLines(e.shiftKey ? -1 : 1)
      return
    }
    if (e.key === 'Enter' && !e.shiftKey) {
      const pos = el.selectionStart
      if (pos !== el.selectionEnd) return
      const lineStart = body.lastIndexOf('\n', pos - 1) + 1
      const line = body.slice(lineStart, pos)
      const m = line.match(/^(\s*)([-*+]\s+\[[ xX]\]\s+|[-*+]\s+|(\d+)[.)]\s+)(.*)$/)
      if (!m) return
      e.preventDefault()
      const [, indent, marker, num, rest] = m
      if (!rest.trim()) {
        // Empty item: outdent one level, or leave the list entirely.
        if (indent.length >= 2) {
          const next = body.slice(0, lineStart) + indent.slice(2) + marker + body.slice(pos)
          applyBody(next, pos - 2, pos - 2)
        } else {
          const next = body.slice(0, lineStart) + body.slice(pos)
          applyBody(next, lineStart, lineStart)
        }
        return
      }
      const nextMarker = num ? `${Number(num) + 1}. ` : marker.replace(/\[[ xX]\]/, '[ ]')
      const insert = '\n' + indent + nextMarker
      applyBody(body.slice(0, pos) + insert + body.slice(pos), pos + insert.length, pos + insert.length)
    }
  }
  const toggleTask = (index: number) => {
    let seen = -1
    const next = body.replace(/^(\s*[-*+]\s+)\[([ xX])\]/gm, (whole, pre, mark) => {
      seen++
      return seen === index ? `${pre}[${mark === ' ' ? 'x' : ' '}]` : whole
    })
    if (next !== body) onBody(next)
  }
  const wordCount = body.trim() ? body.trim().split(/\s+/).length : 0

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
                  {n.body.replace(/[#>*`_\[\]()!-]/g, ' ').trim().replace(/\s+/g, ' ').slice(0, 90) || t('notes.emptySnippet')}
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
            <div className="notes-toolbar" role="toolbar" aria-label={t('notes.format')}>
              <button type="button" className="notes-tool" title={t('notes.bold')} onClick={() => wrapSelection('**', 'bold')}><strong>B</strong></button>
              <button type="button" className="notes-tool" title={t('notes.italic')} onClick={() => wrapSelection('*', 'italic')}><em>I</em></button>
              <button type="button" className="notes-tool" title={t('notes.heading')} onClick={() => prefixLines(() => '## ', /^#{1,6}\s+/)}>H</button>
              <button type="button" className="notes-tool" title={t('notes.quote')} onClick={() => prefixLines(() => '> ', /^>\s?/)}>&ldquo;</button>
              <button type="button" className="notes-tool" title={t('notes.code')} onClick={() => wrapSelection('`', 'code')}>&lt;/&gt;</button>
              <button type="button" className="notes-tool" title={t('notes.link')} onClick={insertLink}>Link</button>
              <span className="notes-tool-sep" />
              <button type="button" className="notes-tool" title={t('notes.bulletList')} onClick={() => prefixLines(() => '- ', /^\s*[-*+]\s+(\[[ xX]\]\s+)?/)}>&bull; List</button>
              <button type="button" className="notes-tool" title={t('notes.numberedList')} onClick={() => prefixLines((i) => `${i + 1}. `, /^\s*\d+[.)]\s+/)}>1. List</button>
              <button type="button" className="notes-tool" title={t('notes.checklist')} onClick={() => prefixLines(() => '- [ ] ', /^\s*[-*+]\s+(\[[ xX]\]\s+)?/)}>&#9744; Task</button>
              <button type="button" className="notes-tool" title={t('notes.outdent')} onClick={() => indentLines(-1)}>&#8676;</button>
              <button type="button" className="notes-tool" title={t('notes.indent')} onClick={() => indentLines(1)}>&#8677;</button>
              <span style={{ flex: 1 }} />
              <span className="notes-word-count">{wordCount} {t('notes.words')}</span>
              <span className="notes-view-toggle" role="tablist" aria-label={t('notes.view')}>
                <button type="button" role="tab" aria-selected={view === 'write'}
                  className={view === 'write' ? 'active' : ''} onClick={() => setView('write')}>{t('notes.write')}</button>
                <button type="button" role="tab" aria-selected={view === 'preview'}
                  className={view === 'preview' ? 'active' : ''} onClick={() => setView('preview')}>{t('notes.preview')}</button>
              </span>
            </div>
            {view === 'write' ? (
              <textarea ref={bodyRef} className="notes-body" value={body}
                placeholder={t('notes.bodyPlaceholder')}
                onChange={(e) => onBody(e.target.value)}
                onKeyDown={onBodyKey} />
            ) : (
              <div className="notes-preview" ref={(el) => { el?.querySelectorAll('input[type="checkbox"]').forEach((b) => { (b as HTMLInputElement).disabled = false }) }}
                onClick={(e) => {
                  const target = e.target as HTMLElement
                  if (target.tagName === 'INPUT' && (target as HTMLInputElement).type === 'checkbox') {
                    const boxes = Array.from(e.currentTarget.querySelectorAll('input[type="checkbox"]'))
                    toggleTask(boxes.indexOf(target as HTMLInputElement))
                  }
                }}>
                {body.trim()
                  ? <RichText text={body} />
                  : <p className="notes-pad">{t('notes.emptySnippet')}</p>}
              </div>
            )}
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
