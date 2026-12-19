import { useCallback, useEffect, useRef, useState } from 'react'
import {
  convertImagesToPdf, convertMergePdf, convertNoteToPdf, convertOfficeToPdf, convertPdfToDocx,
  convertPdfToImages, convertPdfToText, convertSplitPdf,
  deleteLibrary, downloadBook, downloadOpenAlex, getBookDownloads, getLibraryMeta, getLibraryRefs, getOpenAlexDownloads, libraryCoverUrl, libraryDownloadUrl, listLibrary,
  listNotes, saveLibraryMeta, saveOpenAlexReference, searchBooks, searchOpenAlex, uploadLibrary,
  type BookResult, type LibraryEntry, type LibraryMeta, type NoteItem, type OADownload, type OpenAlexWork, type RefMeta,
} from './api'
import { useShell } from './wm'
import { Dialog, Dropdown } from './ui'
import { useT, type TFunc } from './i18n'
import { Icon } from './icons'
import { toast } from './notify'
import { CiteDialog, toCitationMeta } from './cite'
import type { CitationMeta } from './citations'

function fmtSize(n: number): string {
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`
}

interface UploadItem {
  id: string
  file: File
  folder: string
  loaded: number
  status: 'queued' | 'uploading' | 'processing' | 'done' | 'error'
  error?: string
}

function uploadPct(u: UploadItem): number {
  if (u.status === 'done') return 100
  if (!u.file.size) return u.status === 'queued' ? 0 : 100
  return Math.min(100, Math.floor((u.loaded / u.file.size) * 100))
}

function kindOf(e: LibraryEntry, t: TFunc): string {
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

function pageList(cur: number, total: number): (number | 'gap')[] {
  if (total <= 7) return Array.from({ length: total }, (_, i) => i + 1)
  const keep = new Set([1, total, cur - 1, cur, cur + 1])
  const nums = [...keep].filter((n) => n >= 1 && n <= total).sort((a, b) => a - b)
  const out: (number | 'gap')[] = []
  nums.forEach((n, i) => {
    if (i > 0 && n - nums[i - 1] > 1) out.push('gap')
    out.push(n)
  })
  return out
}

let libraryCache: {
  entries: LibraryEntry[]
  meta: LibraryMeta
  refs: Record<string, RefMeta>
} | null = null

// from the title and author. A broken image advances the chain

const COVER_PALETTES: Array<[string, string, string]> = [
  ['#b0501e', '#7e3712', '#fdf3e7'],
  ['#5c6b3c', '#3d4a26', '#f2f4e4'],
  ['#33566b', '#20394a', '#e8f0f4'],
  ['#6b3a54', '#47253a', '#f6e9f0'],
  ['#a87b1f', '#75550f', '#fdf6e0'],
  ['#2f6b62', '#1d4741', '#e6f2ef'],
  ['#7a4a2b', '#52301a', '#f7ece1'],
  ['#4a4e7a', '#30335c', '#ececf6'],
]

function coverPalette(seed: string): [string, string, string] {
  let h = 0
  for (let i = 0; i < seed.length; i++) h = (h * 31 + seed.charCodeAt(i)) >>> 0
  return COVER_PALETTES[h % COVER_PALETTES.length]
}

function cleanCoverTitle(raw: string): string {
  return raw
    .replace(/\.(pdf|epub|txt|md|docx?|odt)$/i, '')
    .replace(/[_]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function GeneratedCover({ title, authors, kind, variant }: {
  title: string
  authors: string[]
  kind?: string
  variant: 'sm' | 'lg'
}) {
  const clean = cleanCoverTitle(title) || 'Untitled'
  const [bg1, bg2, ink] = coverPalette(`${clean}|${authors[0] ?? ''}`)
  const words = clean.split(' ').filter((w) => w.length > 1)
  const monogram = (words.slice(0, 2).map((w) => w[0]).join('') || clean.slice(0, 2)).toUpperCase()
  const authorLine = authors.length > 0 ? authors.join(', ') : ''
  return (
    <span
      className={`lib-cover lib-cover-${variant} lib-cover-gen`}
      style={{ background: `linear-gradient(150deg, ${bg1}, ${bg2})`, color: ink }}
      aria-hidden="true"
    >
      <span className="lib-cover-spine" />
      {variant === 'sm' ? (
        <>
          <span className="lib-cover-mono">{monogram}</span>
          {authorLine && <span className="lib-cover-gen-author-sm">{authorLine}</span>}
        </>
      ) : (
        <>
          {kind && <span className="lib-cover-gen-kind">{kind}</span>}
          <span className="lib-cover-gen-title">{clean}</span>
          <span className="lib-cover-gen-rule" />
          {authorLine && <span className="lib-cover-gen-author">{authorLine}</span>}
        </>
      )}
    </span>
  )
}

function BookCover({ coverUrl, fallbackUrl, title, authors, kind, variant = 'sm' }: {
  coverUrl?: string
  fallbackUrl?: string
  title: string
  authors: string[]
  kind?: string
  variant?: 'sm' | 'lg'
}) {
  const sources = [coverUrl, fallbackUrl].filter(
    (u, i, arr): u is string => !!u && arr.indexOf(u) === i,
  )
  const [stage, setStage] = useState(0)
  const [loaded, setLoaded] = useState(false)
  useEffect(() => { setStage(0); setLoaded(false) }, [coverUrl, fallbackUrl])
  const src = sources[stage]
  if (!src) {
    return <GeneratedCover title={title} authors={authors} kind={kind} variant={variant} />
  }
  return (
    <span className={`lib-cover lib-cover-${variant}${loaded ? ' loaded' : ''}`} aria-hidden="true">
      <img
        src={src}
        alt=""
        loading="lazy"
        onLoad={() => setLoaded(true)}
        onError={() => { setLoaded(false); setStage((s) => s + 1) }}
      />
    </span>
  )
}

function entryCoverProps(e: LibraryEntry, ref: RefMeta | undefined, kind: string) {
  const name = e.filename.toLowerCase()
  const renderable = e.mime_type === 'application/pdf' || e.mime_type.includes('epub')
    || name.endsWith('.pdf') || name.endsWith('.epub')
  return {
    coverUrl: ref?.cover_url || (e.mime_type.startsWith('image/') ? libraryDownloadUrl(e.id) : undefined),
    fallbackUrl: renderable ? libraryCoverUrl(e.id) : undefined,
    title: ref?.title || e.filename,
    authors: ref?.authors ?? [],
    kind,
  }
}

export function LibraryApp() {
  const { t, locale } = useT()
  const { openApp } = useShell()
  const [entries, setEntries] = useState<LibraryEntry[]>(() => libraryCache?.entries ?? [])
  const [meta, setMeta] = useState<LibraryMeta>(() => libraryCache?.meta ?? { folders: [], assignments: {} })
  const metaRef = useRef(meta)
  useEffect(() => { metaRef.current = meta }, [meta])
  const [folder, setFolder] = useState<string>('__all')
  const [q, setQ] = useState('')
  const [uploads, setUploads] = useState<UploadItem[]>([])
  const uploadSeq = useRef(0)
  const [err, setErr] = useState('')
  const busy = uploads.some((u) => u.status === 'queued' || u.status === 'uploading' || u.status === 'processing')
  const [loading, setLoading] = useState(() => libraryCache === null)
  const [confirmDel, setConfirmDel] = useState<{ id: string; name: string } | null>(null)
  const [delBusy, setDelBusy] = useState(false)

  const [folderName, setFolderName] = useState<string | null>(null)
  const [folderBusy, setFolderBusy] = useState(false)
  const [mode, setMode] = useState<'files' | 'journals' | 'books'>('files')

  const [downloads, setDownloads] = useState<OADownload[]>([])
  const fetchDownloads = useCallback(async (): Promise<OADownload[]> => {
    const [oa, bk] = await Promise.all([getOpenAlexDownloads(), getBookDownloads()])
    return [...oa, ...bk]
  }, [])
  const [dlOpen, setDlOpen] = useState(false)
  const [dlWatch, setDlWatch] = useState(false)
  const dlWrapRef = useRef<HTMLDivElement>(null)
  const seenDownloadDoneRef = useRef<Set<string>>(new Set())
  const refreshRef = useRef<() => Promise<void>>(async () => {})
  const hasActiveDownload = downloads.some((d) => ['queued', 'downloading', 'processing'].includes(d.status))
  useEffect(() => {
    let alive = true
    const tick = async () => {
      const list = await fetchDownloads()
      if (!alive) return
      setDownloads(list)
      const landed = list.filter((d) => ['done', 'already'].includes(d.status)
        && !seenDownloadDoneRef.current.has(d.id))
      if (landed.length > 0) {
        landed.forEach((d) => seenDownloadDoneRef.current.add(d.id))
        window.dispatchEvent(new CustomEvent('chiron-library-changed'))
        await refreshRef.current()
      }
      if (!list.some((d) => ['queued', 'downloading', 'processing'].includes(d.status))) {
        setDlWatch(false)
      }
    }
    void tick()
    const iv = setInterval(() => { void tick() }, dlWatch || hasActiveDownload ? 800 : 5000)
    return () => { alive = false; clearInterval(iv) }
  }, [dlWatch, hasActiveDownload, fetchDownloads])
  useEffect(() => {
    if (!dlOpen) return
    const onDoc = (e: MouseEvent) => {
      if (dlWrapRef.current && !dlWrapRef.current.contains(e.target as Node)) setDlOpen(false)
    }
    document.addEventListener('mousedown', onDoc)
    return () => document.removeEventListener('mousedown', onDoc)
  }, [dlOpen])
  const dlActive = downloads.filter((d) => ['queued', 'downloading', 'processing'].includes(d.status)).length
  const [refs, setRefs] = useState<Record<string, RefMeta>>(() => libraryCache?.refs ?? {})
  const [citeMeta, setCiteMeta] = useState<CitationMeta | null>(null)
  const fileRef = useRef<HTMLInputElement>(null)

  const [sel, setSel] = useState<ReadonlySet<string>>(new Set())
  const [page, setPage] = useState(1)
  const [pageSize, setPageSize] = useState(10)
  const [confirmBulk, setConfirmBulk] = useState(false)
  const [bulkBusy, setBulkBusy] = useState(false)

  const [selectMode, setSelectMode] = useState(false)
  const [view, setView] = useState<'list' | 'grid'>(() => {
    try { return localStorage.getItem('chiron-library-view') === 'grid' ? 'grid' : 'list' } catch { return 'list' }
  })
  const changeView = (v: 'list' | 'grid') => {
    setView(v)
    try { localStorage.setItem('chiron-library-view', v) } catch {  }
  }
  const exitSelectMode = useCallback(() => { setSelectMode(false); setSel(new Set()) }, [])

  type SortKey = 'title' | 'author' | 'kind' | 'folder' | 'added' | 'size'
  const [sort, setSort] = useState<{ key: SortKey; dir: 1 | -1 }>({ key: 'added', dir: -1 })
  const toggleSort = (key: SortKey) =>
    setSort((s) => (s.key === key ? { key, dir: s.dir === 1 ? -1 : 1 } : { key, dir: 1 }))

  const [toolBusy, setToolBusy] = useState('')
  const [toolsPanel, setToolsPanel] = useState<{ mode: 'merge' | 'images' | 'split' | 'note'; fileId?: string } | null>(null)

  const refresh = useCallback(async () => {

    setLoading((v) => v || libraryCache === null)
    for (let attempt = 0; ; attempt++) {
      const [listR, metaR, refsR] = await Promise.allSettled([
        listLibrary(), getLibraryMeta(), getLibraryRefs(),
      ])
      if (metaR.status === 'fulfilled') setMeta(metaR.value)
      if (refsR.status === 'fulfilled') setRefs(refsR.value)
      if (listR.status === 'fulfilled') {
        const list = listR.value.filter((e) => !e.deleted_at)
        setEntries(list)
        libraryCache = {
          entries: list,
          meta: metaR.status === 'fulfilled' ? metaR.value : (libraryCache?.meta ?? { folders: [], assignments: {} }),
          refs: refsR.status === 'fulfilled' ? refsR.value : (libraryCache?.refs ?? {}),
        }
        setErr('')
        break
      }
      if (attempt >= 1) {
        setErr(listR.reason instanceof Error ? listR.reason.message : t('library.loadFail'))
        break
      }
      await new Promise((r) => setTimeout(r, 1200))
    }
    setLoading(false)
  }, [])

  refreshRef.current = refresh
  useEffect(() => { void refresh() }, [refresh])

  const visible = entries.filter((e) => {
    const f = meta.assignments[e.id] ?? ''
    if (folder === '__none' && f) return false
    if (folder !== '__all' && folder !== '__none' && f !== folder) return false
    if (q && !e.filename.toLowerCase().includes(q.toLowerCase())) return false
    return true
  })

  const sortedVisible = [...visible].sort((a, b) => {
    const refA = refs[a.id]; const refB = refs[b.id]
    let cmp = 0
    switch (sort.key) {
      case 'title': cmp = a.filename.localeCompare(b.filename); break
      case 'author': cmp = (refA?.authors?.join(', ') ?? '').localeCompare(refB?.authors?.join(', ') ?? ''); break
      case 'kind': cmp = kindOf(a, t).localeCompare(kindOf(b, t)); break
      case 'folder': cmp = (meta.assignments[a.id] ?? '').localeCompare(meta.assignments[b.id] ?? ''); break
      case 'added': cmp = a.created_at - b.created_at; break
      case 'size': cmp = a.size_bytes - b.size_bytes; break
    }
    return cmp * sort.dir
  })

  useEffect(() => { setPage(1); setSel(new Set()) }, [folder, q, pageSize, sort])
  const totalPages = Math.max(1, Math.ceil(sortedVisible.length / pageSize))
  useEffect(() => { if (page > totalPages) setPage(totalPages) }, [page, totalPages])
  const pageItems = sortedVisible.slice((page - 1) * pageSize, page * pageSize)
  const pageAllSelected = pageItems.length > 0 && pageItems.every((e) => sel.has(e.id))
  const pageSomeSelected = pageItems.some((e) => sel.has(e.id))

  const toggleOne = (id: string) => setSel((prev) => {
    const next = new Set(prev)
    if (next.has(id)) next.delete(id); else next.add(id)
    return next
  })
  const togglePage = () => setSel((prev) => {
    const next = new Set(prev)
    if (pageAllSelected) pageItems.forEach((e) => next.delete(e.id))
    else pageItems.forEach((e) => next.add(e.id))
    return next
  })

  const folderCount = (key: string) => entries.filter((e) => {
    const f = meta.assignments[e.id] ?? ''
    if (key === '__all') return true
    if (key === '__none') return !f
    return f === key
  }).length

  const folderLabel = folder === '__all' ? t('library.allFiles')
    : folder === '__none' ? t('library.noFolder') : folder

  const patchUpload = useCallback((id: string, patch: Partial<UploadItem>) => {
    setUploads((prev) => prev.map((u) => (u.id === id ? { ...u, ...patch } : u)))
  }, [])

  const runUpload = useCallback(async (item: UploadItem): Promise<boolean> => {
    patchUpload(item.id, { status: 'uploading', loaded: 0, error: undefined })
    try {
      const entry = await uploadLibrary(item.file, ({ loaded }) => {
        patchUpload(item.id, {
          loaded,
          status: loaded >= item.file.size ? 'processing' : 'uploading',
        })
      })
      if (item.folder) {
        const m: LibraryMeta = {
          folders: [...metaRef.current.folders],
          assignments: { ...metaRef.current.assignments, [entry.id]: item.folder },
        }
        metaRef.current = m
        setMeta(m)
        await saveLibraryMeta(m)
      }
      setEntries((prev) => (prev.some((e) => e.id === entry.id) ? prev : [entry, ...prev]))
      patchUpload(item.id, { status: 'done', loaded: item.file.size })
      window.setTimeout(() => setUploads((prev) => prev.filter((u) => u.id !== item.id)), 700)
      return true
    } catch (ex) {
      patchUpload(item.id, {
        status: 'error',
        error: ex instanceof Error ? ex.message : t('library.uploadFail'),
      })
      return false
    }
  }, [patchUpload, t])

  const onUpload = async (files: FileList | null) => {
    if (!files || files.length === 0) return
    setErr('')
    if (fileRef.current) fileRef.current.value = ''
    const targetFolder = folder !== '__all' && folder !== '__none' ? folder : ''
    const items: UploadItem[] = Array.from(files).map((file) => ({
      id: `up-${++uploadSeq.current}`,
      file,
      folder: targetFolder,
      loaded: 0,
      status: 'queued',
    }))
    setUploads((prev) => [...items, ...prev])
    const queue = [...items]
    let anyDone = false
    const worker = async () => {
      for (;;) {
        const item = queue.shift()
        if (!item) return
        if (await runUpload(item)) anyDone = true
      }
    }
    await Promise.all(Array.from({ length: Math.min(3, items.length) }, () => worker()))
    if (anyDone) {
      window.dispatchEvent(new CustomEvent('chiron-library-changed'))
      await refresh()
    }
  }

  const retryUpload = async (item: UploadItem) => {
    if (await runUpload(item)) {
      window.dispatchEvent(new CustomEvent('chiron-library-changed'))
      await refresh()
    }
  }

  const newFolder = () => setFolderName('')

  const createFolder = async () => {
    const name = (folderName || '').trim()
    if (!name) return
    setFolderBusy(true)
    try {
      const m: LibraryMeta = { folders: [...meta.folders, name], assignments: { ...meta.assignments } }
      setMeta(m); await saveLibraryMeta(m)
      setFolderName(null)
    } finally { setFolderBusy(false) }
  }

  const moveTo = async (id: string, dest: string) => {
    const assignments = { ...meta.assignments }
    if (dest) assignments[id] = dest; else delete assignments[id]
    const m = { folders: meta.folders, assignments }
    setMeta(m); await saveLibraryMeta(m)
  }

  const moveMany = async (dest: string) => {
    const assignments = { ...meta.assignments }
    sel.forEach((id) => { if (dest) assignments[id] = dest; else delete assignments[id] })
    const m = { folders: meta.folders, assignments }
    setMeta(m); await saveLibraryMeta(m)
    setSel(new Set())
  }

  const remove = (id: string, name: string) => setConfirmDel({ id, name })

  const doRemove = async () => {
    if (!confirmDel) return
    setDelBusy(true)
    try {
      await deleteLibrary(confirmDel.id)
      setConfirmDel(null)

      window.dispatchEvent(new CustomEvent('chiron-library-changed'))
      await refresh()
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : t('library.deleteFail'))
      setConfirmDel(null)
    } finally { setDelBusy(false) }
  }

  const doBulkRemove = async () => {
    setBulkBusy(true)
    try {
      for (const id of sel) await deleteLibrary(id)
      setConfirmBulk(false)
      exitSelectMode()
      window.dispatchEvent(new CustomEvent('chiron-library-changed'))
      await refresh()
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : t('library.deleteFail'))
      setConfirmBulk(false)
    } finally { setBulkBusy(false) }
  }

  const stop = (e: React.MouseEvent) => e.stopPropagation()

  const langCode = locale.startsWith('en') ? 'en' : 'id'
  const runTool = async (key: string, fn: () => Promise<{ filename: string } | Array<{ filename: string }>>) => {
    if (toolBusy) return
    setToolBusy(key)
    try {
      const res = await fn()
      const list = Array.isArray(res) ? res : [res]
      toast({
        kind: 'success',
        body: list.length === 1
          ? t('tools.doneOne', { name: list[0].filename })
          : t('tools.doneMany', { count: list.length }),
      })
      window.dispatchEvent(new CustomEvent('chiron-library-changed'))
      await refresh()
    } catch {
      toast({ kind: 'error', body: t('tools.fail') })
    } finally { setToolBusy('') }
  }

  const isPdf = (e: LibraryEntry) => e.mime_type === 'application/pdf' || e.filename.toLowerCase().endsWith('.pdf')
  const isImage = (e: LibraryEntry) => e.mime_type.startsWith('image/')
  const OFFICE_EXTS = ['.doc', '.docx', '.odt', '.rtf', '.xls', '.xlsx', '.ods', '.ppt', '.pptx', '.odp']
  const isOffice = (e: LibraryEntry) => OFFICE_EXTS.some((x) => e.filename.toLowerCase().endsWith(x))

  const toolOptionsFor = (e: LibraryEntry) => {
    const opts: Array<{ value: string; label: string; sub?: string }> = []
    if (isPdf(e)) {
      opts.push({ value: 'pdf-word', label: t('tools.pdfToWord'), sub: t('tools.pdfWordNote') })
      opts.push({ value: 'pdf-images', label: t('tools.pdfToImages') })
      opts.push({ value: 'pdf-md', label: t('tools.pdfToText') })
      opts.push({ value: 'pdf-txt', label: t('tools.pdfToTxt') })
      opts.push({ value: 'split', label: t('tools.split') })
    }
    if (isOffice(e)) opts.push({ value: 'office-pdf', label: t('tools.officeToPdf') })
    if (isImage(e)) opts.push({ value: 'images-pdf', label: t('tools.imagesToPdf') })
    return opts
  }

  const runRowTool = (e: LibraryEntry, action: string) => {
    if (action === 'split') { setToolsPanel({ mode: 'split', fileId: e.id }); return }
    if (action === 'images-pdf') { setToolsPanel({ mode: 'images', fileId: e.id }); return }
    if (action === 'pdf-word') void runTool(`pdf-word:${e.id}`, () => convertPdfToDocx(e.id, langCode))
    else if (action === 'office-pdf') void runTool(`office-pdf:${e.id}`, () => convertOfficeToPdf(e.id, langCode))
    else if (action === 'pdf-images') void runTool(`pdf-images:${e.id}`, () => convertPdfToImages(e.id, langCode))
    else if (action === 'pdf-md') void runTool(`pdf-md:${e.id}`, () => convertPdfToText(e.id, 'md', langCode))
    else if (action === 'pdf-txt') void runTool(`pdf-txt:${e.id}`, () => convertPdfToText(e.id, 'txt', langCode))
  }
  const uploadTotalBytes = uploads.reduce((n, u) => n + u.file.size, 0)
  const uploadLoadedBytes = uploads.reduce((n, u) => n + (u.status === 'done' ? u.file.size : u.loaded), 0)
  const uploadTotalPct = uploadTotalBytes > 0 ? Math.min(100, Math.floor((uploadLoadedBytes / uploadTotalBytes) * 100)) : 0
  const uploadDoneCount = uploads.filter((u) => u.status === 'done').length
  const from = visible.length === 0 ? 0 : (page - 1) * pageSize + 1
  const to = Math.min(visible.length, page * pageSize)

  const uploadStatusText = (u: UploadItem) => {
    const pct = uploadPct(u)
    if (u.status === 'error') return u.error || t('library.uploadFail')
    if (u.status === 'queued') return `${t('library.uploadQueued')} · ${fmtSize(u.file.size)}`
    if (u.status === 'processing') return `${t('library.uploadProcessing')} · ${fmtSize(u.file.size)} · ${pct}%`
    if (u.status === 'done') return `${t('library.uploadDone')} · ${fmtSize(u.file.size)} · 100%`
    return `${fmtSize(u.loaded)} ${t('dl.of')} ${fmtSize(u.file.size)} · ${pct}%`
  }
  const uploadBar = (u: UploadItem) => (
    <span className={`lib-upload-bar${u.status === 'error' ? ' error' : ''}`} role="progressbar"
      aria-valuemin={0} aria-valuemax={100} aria-valuenow={uploadPct(u)} aria-label={u.file.name}>
      <span className="lib-upload-bar-fill" style={{ width: `${uploadPct(u)}%` }} />
    </span>
  )
  const uploadActions = (u: UploadItem) => u.status === 'error' ? (
    <span className="lib-upload-actions">
      <button type="button" className="btn-ghost small" onClick={() => void retryUpload(u)}>{t('common.retry')}</button>
      <button type="button" className="lib-icon-btn" title={t('common.close')} aria-label={t('common.close')}
        onClick={() => setUploads((prev) => prev.filter((x) => x.id !== u.id))}>
        <Icon name="x" size={15} />
      </button>
    </span>
  ) : null

  const visibleDownloads = downloads.filter((d) => {
    if (!['queued', 'downloading', 'processing', 'failed', 'done', 'already'].includes(d.status)) return false
    if (['done', 'already'].includes(d.status) && d.library_file_id
      && entries.some((e) => e.id === d.library_file_id)) return false
    if (folder !== '__all' && folder !== '__none') return false
    if (q && !d.title.toLowerCase().includes(q.toLowerCase())) return false
    return true
  })
  const downloadPct = (d: OADownload): number => {
    if (['done', 'already'].includes(d.status)) return 100
    if (typeof d.percent === 'number') return Math.min(100, Math.max(0, d.percent))
    if (d.total && d.total > 0) return Math.min(100, Math.round((d.received / d.total) * 100))
    return 0
  }
  const downloadStatusText = (d: OADownload) => {
    const pct = downloadPct(d)
    if (d.status === 'failed') return d.error || t('dl.failed')
    if (d.status === 'queued') return t('dl.queued')
    if (d.status === 'processing') return `${t('dl.processing')} · ${fmtSize(d.received)} · ${pct}%`
    if (d.status === 'done') return `${t('dl.done')} · ${fmtSize(d.size_bytes ?? d.received)} · 100%`
    if (d.status === 'already') return `${t('dl.already')} · ${fmtSize(d.size_bytes ?? d.received)} · 100%`
    return `${t('dl.downloading')} ${fmtSize(d.received)}${d.total ? ` ${t('dl.of')} ${fmtSize(d.total)} · ${pct}%` : ''}`
  }
  const downloadBar = (d: OADownload) => (
    <span className={`lib-upload-bar${d.status === 'failed' ? ' error' : ''}`} role="progressbar"
      aria-valuemin={0} aria-valuemax={100} aria-valuenow={downloadPct(d)} aria-label={d.title}>
      <span className="lib-upload-bar-fill" style={{ width: `${downloadPct(d)}%` }} />
    </span>
  )
  const retryDownload = async (d: OADownload) => {
    if (!d.source || !d.book_id) return
    setDlWatch(true)
    try {
      await downloadBook(d.source, d.book_id, d.title === d.book_id ? '' : d.title, d.authors ?? [])
      setDownloads(await fetchDownloads())
    } catch (ex) {
      toast({ kind: 'error', body: ex instanceof Error ? ex.message : t('bk.fail') })
    }
  }
  // A finished download's title opens the book in the reader, the
  // same window pattern as clicking a Library entry. Titles still
  // downloading or processing stay plain text: there is no book to
  // open yet, and a dead-looking link would only confuse.
  const downloadTitle = (d: OADownload, className: string) => (
    ['done', 'already'].includes(d.status) && d.library_file_id ? (
      <button type="button" className={`${className} lib-dl-title-link`}
        title={t('dl.openBook')} aria-label={`${t('dl.openBook')}: ${d.title}`}
        onClick={() => { setDlOpen(false); setMode('files'); openApp('reader', d.library_file_id!, d.title) }}>
        {d.title}
      </button>
    ) : (
      <span className={className} title={['queued', 'downloading', 'processing'].includes(d.status) ? t('dl.notReady') : undefined}>{d.title}</span>
    )
  )
  const downloadActions = (d: OADownload) => d.status === 'failed' && d.source && d.book_id ? (
    <span className="lib-upload-actions">
      <button type="button" className="btn-ghost small" onClick={() => void retryDownload(d)}>{t('common.retry')}</button>
    </span>
  ) : null

  return (
    <div className="lib-root" style={{ display: 'flex', height: '100%', minHeight: 0 }}>
      <aside className="lib-rail">
        <div className="lib-rail-head">{t('library.foldersTitle')}</div>
        {([['__all', t('library.allFiles'), 'books'], ...meta.folders.map((f) => [f, f, 'folder'] as [string, string, string]), ['__none', t('library.noFolder'), 'inbox']] as [string, string, string][]).map(([key, label, icon]) => (
          <button key={key} onClick={() => setFolder(key)}
            className={`lib-folder-row${folder === key ? ' active' : ''}`}>
            <span className="lib-folder-ico"><Icon name={icon} size={16} /></span>
            <span className="lib-folder-label">{label}</span>
            <span className="lib-folder-count">{folderCount(key)}</span>
          </button>
        ))}
        <button onClick={newFolder} className="btn-ghost lib-new-folder">
          <Icon name="plus" size={14} /> {t('library.newFolderBtn')}
        </button>
      </aside>
      <div style={{ flex: 1, display: 'flex', flexDirection: 'column', minWidth: 0 }}>
        <div style={{ display: 'flex', gap: 6, padding: '10px 14px 0' }}>
          {([['files', t('library.tabFiles')], ['journals', t('oa.tab')], ['books', t('bk.tab')]] as const).map(([key, label]) => (
            <button key={key} onClick={() => setMode(key)}
              style={{ height: 32, padding: '0 13px', borderRadius: 999, border: '1px solid var(--border)', cursor: 'pointer', fontSize: 13,
                background: mode === key ? 'var(--surface2)' : 'transparent', fontWeight: mode === key ? 600 : 400 }}>
              {label}
            </button>
          ))}
          <div className="lib-dl-wrap" ref={dlWrapRef}>
            <button type="button" className="lib-dl-btn"
              onClick={() => {
                if (!dlOpen) void fetchDownloads().then(setDownloads)
                setDlOpen((o) => !o)
              }}
              title={t('dl.title')} aria-label={t('dl.title')}>
              <Icon name="download" size={16} />
              {dlActive > 0 && <span className="lib-dl-badge">{dlActive}</span>}
              <Icon name="chevron-down" size={13} />
            </button>
            {dlOpen && (
              <div className="lib-dl-panel">
                <div className="lib-dl-panel-title">{t('dl.title')}</div>
                {downloads.length === 0 && <p className="lib-dl-empty">{t('dl.empty')}</p>}
                {downloads.map((d) => {
                  const pct = d.total && d.total > 0 ? Math.min(100, Math.round((d.received / d.total) * 100)) : d.percent ?? null
                  return (
                    <div key={d.id} className="lib-dl-item">
                      {downloadTitle(d, 'lib-dl-item-title')}
                      <div className={`lib-dl-bar${pct === null && ['queued', 'downloading', 'processing'].includes(d.status) ? ' indet' : ''}`}>
                        <div className="lib-dl-bar-fill" style={{ width: ['done', 'already'].includes(d.status) ? '100%' : pct !== null ? `${pct}%` : '40%' }} />
                      </div>
                      <div className="lib-dl-item-status">
                        {['queued', 'downloading', 'processing'].includes(d.status) && <>{downloadStatusText(d)}</>}
                        {['done', 'already'].includes(d.status) && <span className="ok">{downloadStatusText(d)}</span>}
                        {d.status === 'failed' && <span className="bad">{t('dl.failed')}{d.error ? ` · ${d.error}` : ''}</span>}
                      </div>
                    </div>
                  )
                })}
              </div>
            )}
          </div>
        </div>
        {mode === 'files' && (<>
        <div className="lib-head">
          <div className="lib-head-title">{folderLabel}<span className="lib-head-count">{visible.length}</span></div>
          <div className="lib-head-tools">
            <input className="lib-search" value={q} onChange={(e) => setQ(e.target.value)} placeholder={t('library.searchPlaceholder')} />
            <input ref={fileRef} type="file" multiple hidden onChange={(e) => onUpload(e.target.files)} />
            <button className="btn-ghost" style={{ height: 36 }} onClick={() => setToolsPanel({ mode: 'merge' })}>
              <Icon name="refresh-cw" size={15} />{t('tools.open')}
            </button>
            <button className="btn-primary" style={{ height: 36, width: 'auto', padding: '0 18px' }} disabled={busy} onClick={() => fileRef.current?.click()}>
              <Icon name="plus" size={15} />{busy ? `${t('library.uploading')} ${uploadTotalPct}%` : t('library.upload')}
            </button>
          </div>
        </div>
        <div className="lib-select-row">
          <button type="button" className={`lib-select-toggle${selectMode ? ' active' : ''}`}
            onClick={() => (selectMode ? exitSelectMode() : setSelectMode(true))}>
            {selectMode ? t('library.selectDone') : t('library.select')}
          </button>
          <span className="lib-view-toggle" role="group" aria-label={t('library.viewGrid')}>
            <button type="button" className={view === 'list' ? 'active' : ''}
              title={t('library.viewList')} aria-label={t('library.viewList')}
              aria-pressed={view === 'list'} onClick={() => changeView('list')}>
              <Icon name="list" size={15} />
            </button>
            <button type="button" className={view === 'grid' ? 'active' : ''}
              title={t('library.viewGrid')} aria-label={t('library.viewGrid')}
              aria-pressed={view === 'grid'} onClick={() => changeView('grid')}>
              <Icon name="layout-grid" size={15} />
            </button>
          </span>
        </div>
        {err && (
          <p className="err" style={{ padding: '8px 14px 0', display: 'flex', alignItems: 'center', gap: 10 }}>
            <span>{err}</span>
            <button type="button" className="btn-ghost small" onClick={() => void refresh()}>{t('common.retry')}</button>
          </p>
        )}
        {selectMode && sel.size > 0 && (
          <div className="lib-bulkbar">
            <span className="lib-bulk-count">{t('library.selectedCount', { n: sel.size })}</span>
            <Dropdown value="" minWidth={150}
              options={[{ value: '', label: t('library.moveTo') }, ...meta.folders.map((f) => ({ value: f, label: f })), { value: '__none', label: t('library.noFolder') }]}
              onChange={(v) => { if (v) void moveMany(v === '__none' ? '' : v) }} />
            <button className="btn-danger small" onClick={() => setConfirmBulk(true)}>
              <Icon name="trash-2" size={14} /> {t('common.delete')}
            </button>
            <button className="btn-ghost small" onClick={() => setSel(new Set())}>{t('library.clearSelection')}</button>
          </div>
        )}
        {uploads.length > 0 && (
          <div className="lib-upload-summary" role="status">
            <span className="lib-upload-summary-text">
              {t('library.uploadSummary', { done: uploadDoneCount, total: uploads.length })}
              {' · '}{fmtSize(uploadLoadedBytes)} {t('dl.of')} {fmtSize(uploadTotalBytes)} · {uploadTotalPct}%
            </span>
            <span className="lib-upload-bar lib-upload-summary-bar" role="progressbar"
              aria-valuemin={0} aria-valuemax={100} aria-valuenow={uploadTotalPct}>
              <span className="lib-upload-bar-fill" style={{ width: `${uploadTotalPct}%` }} />
            </span>
          </div>
        )}
        {view === 'grid' && (
          <div className="lib-table-scroll">
            {visible.length === 0 && uploads.length === 0 && visibleDownloads.length === 0 ? (
              <p style={{ color: 'var(--muted)', fontSize: 13.5, padding: '14px' }}>
                {loading ? t('common.loading') : t('library.empty')}
              </p>
            ) : (
              <div className="lib-grid">
                {visibleDownloads.map((d) => (
                  <div key={d.id} className={`lib-card lib-upload-card${d.status === 'failed' ? ' error' : ''}`} aria-busy={!['done', 'already', 'failed'].includes(d.status)}>
                    <span className="lib-cover lib-cover-lg lib-upload-skeleton" aria-hidden="true">
                      <span className="lib-upload-skel-line wide" />
                      <span className="lib-upload-skel-line" />
                      <span className="lib-upload-skel-line short" />
                    </span>
                    {downloadTitle(d, 'lib-card-title')}
                    {d.authors && d.authors.length > 0 && <span className="lib-card-author">{d.authors.join(', ')}</span>}
                    {downloadBar(d)}
                    <span className="lib-upload-status">{downloadStatusText(d)}</span>
                    {downloadActions(d)}
                  </div>
                ))}
                {uploads.map((u) => (
                  <div key={u.id} className={`lib-card lib-upload-card${u.status === 'error' ? ' error' : ''}`} aria-busy={u.status !== 'error'}>
                    <span className="lib-cover lib-cover-lg lib-upload-skeleton" aria-hidden="true">
                      <span className="lib-upload-skel-line wide" />
                      <span className="lib-upload-skel-line" />
                      <span className="lib-upload-skel-line short" />
                    </span>
                    <span className="lib-card-title">{u.file.name}</span>
                    {uploadBar(u)}
                    <span className="lib-upload-status">{uploadStatusText(u)}</span>
                    {uploadActions(u)}
                  </div>
                ))}
                {pageItems.map((e) => {
                  const ref = refs[e.id]
                  const authors = ref?.authors?.length ? ref.authors.join(', ') : ''
                  return (
                    <div key={e.id} className={`lib-card${sel.has(e.id) ? ' selected' : ''}`}
                      onClick={() => openApp('reader', e.id, e.filename)}>
                      {selectMode && (
                        <span className="lib-card-check" onClick={stop}>
                          <input type="checkbox" className="lib-check" checked={sel.has(e.id)}
                            onChange={() => toggleOne(e.id)} aria-label={e.filename} />
                        </span>
                      )}
                      {e.mime_type?.startsWith('video/')
                        ? (
                          <span className="lib-cover lib-cover-lg" aria-hidden="true">
                            <video src={libraryDownloadUrl(e.id)} preload="metadata" muted />
                          </span>
                        )
                        : <BookCover variant="lg" {...entryCoverProps(e, ref, kindOf(e, t))} />}
                      <span className="lib-card-title">{ref?.title || cleanCoverTitle(e.filename)}</span>
                      {authors && <span className="lib-card-author">{authors}</span>}
                      <span className="lib-card-meta">
                        <span className="lib-kind-chip">{kindOf(e, t)}</span>
                        <span>{fmtSize(e.size_bytes)}</span>
                      </span>
                      <span className="lib-card-actions" onClick={stop}>
                        <button className="lib-icon-btn" title={t('library.open')} aria-label={t('library.open')}
                          onClick={() => openApp('reader', e.id, e.filename)}>
                          <Icon name="book-open" size={16} />
                        </button>
                        <a className="lib-icon-btn" title={t('library.download')} aria-label={t('library.download')}
                          href={libraryDownloadUrl(e.id)} download>
                          <Icon name="download" size={16} />
                        </a>
                        {ref && (
                          <button className="lib-icon-btn" title={t('cite.action')} aria-label={t('cite.action')}
                            onClick={() => setCiteMeta(toCitationMeta(ref))}>
                            <Icon name="quote" size={15} />
                          </button>
                        )}
                        <button className="lib-icon-btn danger" title={t('common.delete')} aria-label={t('common.delete')}
                          onClick={() => remove(e.id, e.filename)}>
                          <Icon name="trash-2" size={16} />
                        </button>
                      </span>
                    </div>
                  )
                })}
              </div>
            )}
          </div>
        )}
        {view === 'list' && (
        <div className="lib-table-scroll">
          <div className={`lib-table${selectMode ? '' : ' lib-table-nosel'}`}>
            <div className="lib-thead">
              {selectMode && (
                <span>
                  <input type="checkbox" className="lib-check" checked={pageAllSelected}
                    ref={(el) => { if (el) el.indeterminate = pageSomeSelected && !pageAllSelected }}
                    onChange={togglePage} aria-label={t('library.colTitle')} />
                </span>
              )}
              {([['title', t('library.colTitle')], ['author', t('library.colAuthor')], ['kind', t('library.colKind')],
                 ['folder', t('library.colFolder')], ['added', t('library.colAdded')], ['size', t('library.colSize')]] as Array<[SortKey, string]>).map(([key, label]) => (
                <span key={key}>
                  <button type="button" className={`lib-th-sort${sort.key === key ? ' active' : ''}`}
                    onClick={() => toggleSort(key)} title={label}>
                    {label}
                    {sort.key === key && (
                      <Icon name="chevron-down" size={12}
                        style={sort.dir === 1 ? { transform: 'rotate(180deg)' } : undefined} />
                    )}
                  </button>
                </span>
              ))}
              <span>{t('library.colActions')}</span>
            </div>
            {visible.length === 0 && uploads.length === 0 && visibleDownloads.length === 0 && (
              <p style={{ color: 'var(--muted)', fontSize: 13.5, padding: '14px' }}>
                {loading ? t('common.loading') : t('library.empty')}
              </p>
            )}
            {visibleDownloads.map((d) => (
              <div key={d.id} className={`lib-trow lib-upload-row${d.status === 'failed' ? ' error' : ''}`} aria-busy={!['done', 'already', 'failed'].includes(d.status)}>
                {selectMode && <span className="lib-tcell" />}
                <span className="lib-tcell lib-title-cell">
                  <span className="lib-cover lib-cover-sm lib-upload-skeleton" aria-hidden="true">
                    <span className="lib-upload-skel-line wide" />
                    <span className="lib-upload-skel-line short" />
                  </span>
                  <span className="lib-title-text lib-upload-title">
                    {downloadTitle(d, 'lib-title-name')}
                    {downloadBar(d)}
                  </span>
                </span>
                <span className="lib-tcell dim"><span className="lib-ellipsis">{d.authors?.join(', ') || '—'}</span></span>
                <span className="lib-tcell"><span className="lib-kind-chip">{d.format || 'BOOK'}</span></span>
                <span className="lib-tcell dim">{t('library.noFolder')}</span>
                <span className="lib-tcell dim">{downloadStatusText(d)}</span>
                <span className="lib-tcell dim">{fmtSize(d.size_bytes ?? d.total ?? d.received)}</span>
                <span className="lib-tcell lib-row-actions">{downloadActions(d)}</span>
              </div>
            ))}
            {uploads.map((u) => (
              <div key={u.id} className={`lib-trow lib-upload-row${u.status === 'error' ? ' error' : ''}`} aria-busy={u.status !== 'error'}>
                {selectMode && <span className="lib-tcell" />}
                <span className="lib-tcell lib-title-cell">
                  <span className="lib-cover lib-cover-sm lib-upload-skeleton" aria-hidden="true">
                    <span className="lib-upload-skel-line wide" />
                    <span className="lib-upload-skel-line short" />
                  </span>
                  <span className="lib-title-text lib-upload-title">
                    <span className="lib-title-name">{u.file.name}</span>
                    {uploadBar(u)}
                  </span>
                </span>
                <span className="lib-tcell dim"><span className="lib-upload-skel-line" aria-hidden="true" /></span>
                <span className="lib-tcell"><span className="lib-kind-chip">{(u.file.name.split('.').pop() || 'File').toUpperCase().slice(0, 6)}</span></span>
                <span className="lib-tcell dim">{u.folder || t('library.noFolder')}</span>
                <span className="lib-tcell dim">{uploadStatusText(u)}</span>
                <span className="lib-tcell dim">{fmtSize(u.file.size)}</span>
                <span className="lib-tcell lib-row-actions">{uploadActions(u)}</span>
              </div>
            ))}
            {pageItems.map((e) => {
              const ref = refs[e.id]
              const authors = ref?.authors?.length ? ref.authors.join(', ') : '—'
              const refSub = ref ? `${ref.source || t('oa.sourceBadge')}${ref.venue ? ` · ${ref.venue}` : ''}${ref.year ? ` · ${ref.year}` : ''}` : ''
              return (
                <div key={e.id} className={`lib-trow${sel.has(e.id) ? ' selected' : ''}`}
                  onClick={() => openApp('reader', e.id, e.filename)}>
                  {selectMode && (
                    <span className="lib-tcell" onClick={stop}>
                      <input type="checkbox" className="lib-check" checked={sel.has(e.id)} onChange={() => toggleOne(e.id)} />
                    </span>
                  )}
                  <span className="lib-tcell lib-title-cell">
                    {e.mime_type?.startsWith('video/')
                      ? (
                        <span className="lib-cover lib-cover-sm" aria-hidden="true">
                          <video src={libraryDownloadUrl(e.id)} preload="metadata" muted />
                        </span>
                      )
                      : <BookCover {...entryCoverProps(e, ref, kindOf(e, t))} />}
                    <span className="lib-title-text">
                      <span className="lib-title-name">{e.filename}</span>
                      {refSub && <span className="lib-title-sub">{refSub}</span>}
                    </span>
                  </span>
                  <span className="lib-tcell dim"><span className="lib-ellipsis">{authors}</span></span>
                  <span className="lib-tcell"><span className="lib-kind-chip">{kindOf(e, t)}</span></span>
                  <span className="lib-tcell" onClick={stop}>
                    <Dropdown value={meta.assignments[e.id] ?? ''} minWidth={130}
                      options={[{ value: '', label: t('library.noFolder') }, ...meta.folders.map((f) => ({ value: f, label: f }))]}
                      onChange={(v) => void moveTo(e.id, v)} />
                  </span>
                  {
}
                  <span className="lib-tcell dim">{new Date(e.created_at > 1e12 ? e.created_at : e.created_at * 1000).toLocaleDateString(locale, { day: 'numeric', month: 'short', year: 'numeric' })}</span>
                  <span className="lib-tcell dim">{fmtSize(e.size_bytes)}</span>
                  <span className="lib-tcell lib-row-actions" onClick={stop}>
                    <button className="lib-icon-btn" title={t('library.open')} aria-label={t('library.open')}
                      onClick={() => openApp('reader', e.id, e.filename)}>
                      <Icon name="book-open" size={16} />
                    </button>
                    <a className="lib-icon-btn" title={t('library.download')} aria-label={t('library.download')}
                      href={libraryDownloadUrl(e.id)} download>
                      <Icon name="download" size={16} />
                    </a>
                    {toolOptionsFor(e).length > 0 && (
                      <Dropdown value="" portal minWidth={230} title={t('tools.title')}
                        trigger={<Icon name="refresh-cw" size={16} />}
                        options={toolOptionsFor(e)}
                        onChange={(v) => runRowTool(e, v)} />
                    )}
                    {ref && (
                      <button className="lib-icon-btn" title={t('cite.action')} aria-label={t('cite.action')}
                        onClick={() => setCiteMeta(toCitationMeta(ref))}>
                        <Icon name="quote" size={15} />
                      </button>
                    )}
                    <button className="lib-icon-btn danger" title={t('common.delete')} aria-label={t('common.delete')}
                      onClick={() => remove(e.id, e.filename)}>
                      <Icon name="trash-2" size={16} />
                    </button>
                  </span>
                </div>
              )
            })}
          </div>
        </div>
        )}
        <div className="lib-pager">
          <span>{t('library.showing', { from, to, total: visible.length })}</span>
          <div className="lib-pager-pages">
            <button className="lib-page-btn" disabled={page <= 1} aria-label={t('library.prevPage')}
              onClick={() => setPage((p) => Math.max(1, p - 1))}>
              <Icon name="chevron-left" size={15} />
            </button>
            {pageList(page, totalPages).map((n, i) => n === 'gap'
              ? <span key={`gap-${i}`} className="lib-page-ellipsis">…</span>
              : (
                <button key={n} className={`lib-page-btn${n === page ? ' active' : ''}`}
                  onClick={() => setPage(n)}>{n}</button>
              ))}
            <button className="lib-page-btn" disabled={page >= totalPages} aria-label={t('library.nextPage')}
              onClick={() => setPage((p) => Math.min(totalPages, p + 1))}>
              <Icon name="chevron-right" size={15} />
            </button>
          </div>
          <div className="lib-pager-size">
            <Dropdown value={String(pageSize)} minWidth={64}
              options={[{ value: '10', label: '10' }, { value: '20', label: '20' }]}
              onChange={(v) => setPageSize(Number(v))} />
            <span>{t('library.perPage')}</span>
          </div>
        </div>
        </>)}
        {mode === 'journals' && (
          <JournalPanel t={t} locale={locale} onCite={(m) => setCiteMeta(m)} onChanged={() => void refresh()}
            onDownloadStart={() => { setDlWatch(true) }}
            onOpen={(id, title) => openApp('reader', id, title)} />
        )}
        {mode === 'books' && (
          <BooksPanel t={t} onChanged={() => void refresh()}
            onDownloadStart={() => { setDlWatch(true) }}
            onOpen={(id, title) => openApp('reader', id, title)} />
        )}
      </div>
      {confirmDel && (
        <Dialog title={t('library.deleteTitle')} danger confirmLabel={t('common.delete')} busy={delBusy}
          onCancel={() => setConfirmDel(null)} onConfirm={() => void doRemove()}>
          {t('library.deleteBodyA')}<b>{confirmDel.name}</b>{t('library.deleteBodyB')}
        </Dialog>
      )}
      {confirmBulk && (
        <Dialog title={t('library.bulkDeleteTitle', { n: sel.size })} danger confirmLabel={t('common.delete')} busy={bulkBusy}
          onCancel={() => setConfirmBulk(false)} onConfirm={() => void doBulkRemove()}>
          {t('library.bulkDeleteBody')}
        </Dialog>
      )}
      {folderName !== null && (
        <Dialog title={t('library.newFolderTitle')} confirmLabel={t('library.newFolderCreate')}
          cancelLabel={t('common.cancel')} busy={folderBusy}
          onCancel={() => setFolderName(null)} onConfirm={() => void createFolder()}>
          <div className="field" style={{ marginBottom: 0 }}>
            <label>{t('library.newFolderPrompt')}</label>
            <input value={folderName} autoFocus maxLength={80}
              placeholder={t('library.newFolderPlaceholder')}
              onChange={(e) => setFolderName(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); void createFolder() } }} />
          </div>
        </Dialog>
      )}
      {citeMeta && <CiteDialog meta={citeMeta} onClose={() => setCiteMeta(null)} />}
      {toolsPanel && (
        <DocToolsPanel entries={entries} initial={toolsPanel} langCode={langCode} busyKey={toolBusy}
          run={runTool} onClose={() => setToolsPanel(null)} />
      )}
    </div>
  )
}

type ToolsMode = 'merge' | 'images' | 'split' | 'note'

function DocToolsPanel({ entries, initial, langCode, busyKey, run, onClose }: {
  entries: LibraryEntry[]
  initial: { mode: ToolsMode; fileId?: string }
  langCode: string
  busyKey: string
  run: (key: string, fn: () => Promise<{ filename: string } | Array<{ filename: string }>>) => Promise<void>
  onClose: () => void
}) {
  const { t } = useT()
  const [mode, setMode] = useState<ToolsMode>(initial.mode)
  const [picked, setPicked] = useState<ReadonlySet<string>>(() => new Set(initial.fileId ? [initial.fileId] : []))
  const [splitId, setSplitId] = useState(initial.mode === 'split' ? (initial.fileId ?? '') : '')
  const [fromPage, setFromPage] = useState('1')
  const [toPage, setToPage] = useState('2')
  const [notes, setNotes] = useState<NoteItem[]>([])
  const [noteId, setNoteId] = useState('')
  const [err, setErr] = useState('')

  useEffect(() => {
    if (mode !== 'note' || notes.length) return
    listNotes().then((ns) => setNotes(ns.filter((n) => !n.deleted_at))).catch(() => setNotes([]))
  }, [mode, notes.length])

  const isPdf = (e: LibraryEntry) => e.mime_type === 'application/pdf' || e.filename.toLowerCase().endsWith('.pdf')
  const isImage = (e: LibraryEntry) => e.mime_type.startsWith('image/')
  const pdfs = entries.filter(isPdf)
  const images = entries.filter(isImage)
  const busy = !!busyKey

  const toggle = (id: string) => setPicked((prev) => {
    const next = new Set(prev)
    if (next.has(id)) next.delete(id); else next.add(id)
    return next
  })

  const runCurrent = async () => {
    setErr('')
    if (mode === 'merge') {
      const ids = pdfs.filter((e) => picked.has(e.id)).map((e) => e.id)
      if (ids.length < 2) { setErr(t('tools.needTwo')); return }
      await run('merge', () => convertMergePdf(ids, langCode))
    } else if (mode === 'images') {
      const ids = images.filter((e) => picked.has(e.id)).map((e) => e.id)
      if (!ids.length) { setErr(t('tools.needOne')); return }
      await run('images', () => convertImagesToPdf(ids, langCode))
    } else if (mode === 'split') {
      if (!splitId) { setErr(t('tools.needOne')); return }
      await run('split', () => convertSplitPdf(splitId, Math.max(1, parseInt(fromPage, 10) || 1), Math.max(1, parseInt(toPage, 10) || 1), langCode))
    } else {
      if (!noteId) { setErr(t('tools.needOne')); return }
      await run('note', () => convertNoteToPdf(noteId, langCode))
    }
    onClose()
  }

  const pickList = (list: LibraryEntry[]) => (
    list.length === 0 ? <p className="tasks-muted">{t('tools.none')}</p> : (
      <div className="tools-pick-list">
        {list.map((e) => (
          <label key={e.id} className="tools-pick-row">
            <input type="checkbox" checked={picked.has(e.id)} onChange={() => toggle(e.id)} />
            <span>{e.filename}</span>
          </label>
        ))}
      </div>
    )
  )

  const labelStyle: React.CSSProperties = { display: 'block', fontSize: 12, fontWeight: 600, color: 'var(--muted)', margin: '12px 0 5px' }

  return (
    <Dialog title={t('tools.title')} busy={busy}
      confirmLabel={busy ? t('tools.working') : t('tools.run')}
      cancelLabel={t('common.cancel')}
      onConfirm={() => void runCurrent()} onCancel={onClose}>
      <p style={{ fontSize: 12.5, color: 'var(--muted)', lineHeight: 1.5 }}>{t('tools.panelIntro')}</p>
      <p style={{ fontSize: 12.5, color: 'var(--muted)', lineHeight: 1.5 }}>{t('tools.pdfWordNote')}</p>

      <div className="seg-control" style={{ display: 'flex', flexWrap: 'wrap', marginTop: 10 }}>
        {([['merge', 'tools.merge'], ['images', 'tools.imagesToPdf'], ['split', 'tools.split'], ['note', 'tools.noteToPdf']] as Array<[ToolsMode, 'tools.merge' | 'tools.imagesToPdf' | 'tools.split' | 'tools.noteToPdf']>).map(([m, k]) => (
          <button key={m} className={`seg-btn${mode === m ? ' active' : ''}`} onClick={() => setMode(m)}>{t(k)}</button>
        ))}
      </div>

      {mode === 'merge' && (<>
        <label style={labelStyle}>{t('tools.mergePick')}</label>
        {pickList(pdfs)}
      </>)}
      {mode === 'images' && (<>
        <label style={labelStyle}>{t('tools.imagesPick')}</label>
        {pickList(images)}
      </>)}
      {mode === 'split' && (<>
        <label style={labelStyle}>{t('tools.splitPick')}</label>
        <Dropdown className="dd-full" value={splitId}
          options={pdfs.map((e) => ({ value: e.id, label: e.filename }))}
          onChange={setSplitId} />
        <div style={{ display: 'flex', gap: 8 }}>
          <div style={{ flex: 1 }}>
            <label style={labelStyle}>{t('tools.splitFrom')}</label>
            <input className="inp" style={{ width: '100%' }} type="number" min={1} value={fromPage} onChange={(e) => setFromPage(e.target.value)} />
          </div>
          <div style={{ flex: 1 }}>
            <label style={labelStyle}>{t('tools.splitTo')}</label>
            <input className="inp" style={{ width: '100%' }} type="number" min={1} value={toPage} onChange={(e) => setToPage(e.target.value)} />
          </div>
        </div>
      </>)}
      {mode === 'note' && (<>
        <label style={labelStyle}>{t('tools.notePick')}</label>
        <Dropdown className="dd-full" value={noteId}
          options={notes.map((n) => ({ value: n.id, label: n.title || t('notes.untitled') }))}
          onChange={setNoteId} />
      </>)}

      {err && <p className="err">{err}</p>}
    </Dialog>
  )
}

function JournalPanel({ t, locale, onCite, onChanged, onOpen, onDownloadStart }: {
  t: TFunc
  locale: string
  onCite: (m: CitationMeta) => void
  onChanged: () => void
  onOpen: (id: string, title: string) => void
  onDownloadStart: () => void
}) {
  const [jq, setJq] = useState('')
  const [yearFrom, setYearFrom] = useState('')
  const [yearTo, setYearTo] = useState('')
  const [oaOnly, setOaOnly] = useState(false)
  const [results, setResults] = useState<OpenAlexWork[]>([])
  const [total, setTotal] = useState(0)
  const [page, setPage] = useState(1)
  const [searching, setSearching] = useState(false)
  const [searched, setSearched] = useState(false)
  const [jErr, setJErr] = useState('')
  const [acting, setActing] = useState<{ id: string; kind: 'dl' | 'ref' } | null>(null)

  const shownResults = oaOnly ? results.filter((w) => w.is_oa) : results

  const runSearch = async (nextPage: number) => {
    if (!jq.trim()) return
    setSearching(true); setJErr('')
    try {
      const data = await searchOpenAlex({
        q: jq.trim(),
        yearFrom: yearFrom.trim() || undefined,
        yearTo: yearTo.trim() || undefined,
        oaOnly,
        page: nextPage,
      })
      setResults((prev) => (nextPage === 1 ? data.results : [...prev, ...data.results]))
      setTotal(data.total)
      setPage(nextPage)
      setSearched(true)
    } catch (ex) {
      setJErr(ex instanceof Error ? ex.message : t('oa.searchFail'))
    } finally { setSearching(false) }
  }

  const ingest = async (w: OpenAlexWork, kind: 'dl' | 'ref') => {
    setActing({ id: w.openalex_id, kind })
    if (kind === 'dl') onDownloadStart()
    try {
      const res = kind === 'dl' ? await downloadOpenAlex(w.openalex_id) : await saveOpenAlexReference(w.openalex_id)
      setResults((prev) => prev.map((x) => (x.openalex_id === w.openalex_id
        ? { ...x, in_library: true, library_file_id: res.entry.id }
        : x)))
      toast({
        kind: 'success',
        body: res.already ? t('oa.alreadyOk') : kind === 'dl' ? t('oa.downloadedOk') : t('oa.refSavedOk'),
      })
      window.dispatchEvent(new CustomEvent('chiron-library-changed'))
      onChanged()
    } catch (ex) {
      toast({ kind: 'error', body: ex instanceof Error ? ex.message : t('oa.fail') })
    } finally { setActing(null) }
  }

  const pubBits = (w: OpenAlexWork) => {
    const bits: string[] = []
    if (w.venue) bits.push(w.venue)
    if (w.volume) bits.push(`Vol. ${w.volume}`)
    if (w.issue) bits.push(`No. ${w.issue}`)
    if (w.pages) bits.push(`pp. ${w.pages.replace('-', '–')}`)
    return bits.join(' · ')
  }

  return (
    <>
      <form
        onSubmit={(e) => { e.preventDefault(); void runSearch(1) }}
        style={{ display: 'flex', flexDirection: 'column', gap: 8, padding: '12px 14px', borderBottom: '1px solid var(--border)', alignItems: 'stretch' }}
      >
        <input className="inp" value={jq} onChange={(e) => setJq(e.target.value)} placeholder={t('oa.searchPlaceholder')}
          style={{ width: '100%' }} aria-label={t('oa.searchPlaceholder')} />
        <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
          <input className="inp" value={yearFrom} onChange={(e) => setYearFrom(e.target.value.replace(/[^0-9]/g, ''))}
            placeholder={t('oa.yearFrom')} inputMode="numeric" style={{ width: 104 }} />
          <input className="inp" value={yearTo} onChange={(e) => setYearTo(e.target.value.replace(/[^0-9]/g, ''))}
            placeholder={t('oa.yearTo')} inputMode="numeric" style={{ width: 104 }} />
          <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 13, cursor: 'pointer' }}>
            <input type="checkbox" checked={oaOnly} onChange={(e) => setOaOnly(e.target.checked)} />
            {t('oa.oaOnly')}
          </label>
        </div>
        <div>
          <button type="submit" className="btn-primary" style={{ width: 'auto', padding: '0 22px', height: 36 }} disabled={searching || !jq.trim()}>
            <Icon name="search" size={14} /> {searching ? t('oa.searching') : t('oa.searchBtn')}
          </button>
        </div>
      </form>
      {searching && (
        <div className="search-progress" role="progressbar" aria-label={t('oa.searching')}>
          <div className="search-progress-fill" />
        </div>
      )}
      {jErr && <p className="err" style={{ padding: '8px 14px 0' }}>{jErr}</p>}
      <div style={{ flex: 1, overflow: 'auto', minHeight: 0, padding: '10px 14px' }}>
        {!searched && !searching && (
          <p style={{ color: 'var(--muted)', fontSize: 13.5, padding: '6px 2px', maxWidth: 560 }}>{t('oa.startHint')}</p>
        )}
        {searched && results.length === 0 && !searching && (
          <p style={{ color: 'var(--muted)', fontSize: 13.5, padding: '6px 2px' }}>{t('oa.noResults')}</p>
        )}
        {searched && results.length > 0 && shownResults.length === 0 && !searching && (
          <p style={{ color: 'var(--muted)', fontSize: 13.5, padding: '6px 2px' }}>{t('oa.noOaResults')}</p>
        )}
        {results.length > 0 && (
          <p style={{ fontSize: 12.5, color: 'var(--muted)', margin: '0 0 8px' }}>
            {oaOnly && shownResults.length !== results.length
              ? t('oa.filteredCount', { shown: shownResults.length, loaded: results.length })
              : t('oa.resultsCount', { n: total })}
          </p>
        )}
        {shownResults.length > 0 && (
          <div className="lib-table lib-table-journal">
            <div className="lib-thead">
              <span>{t('library.colTitle')}</span>
              <span>{t('library.colAuthor')}</span>
              <span>{t('library.colYear')}</span>
              <span>{t('library.colCited')}</span>
              <span>{t('library.colStatus')}</span>
              <span>{t('library.colActions')}</span>
            </div>
            {shownResults.map((w) => (
              <div key={w.openalex_id} className="lib-trow">
                <span className="lib-tcell">
                  <span style={{ display: 'flex', gap: 10, alignItems: 'flex-start' }}>
                    <BookCover
                      coverUrl={w.in_library && w.library_file_id ? libraryCoverUrl(w.library_file_id) : undefined}
                      title={w.title || w.openalex_id}
                      authors={w.authors}
                      kind={w.venue || 'OpenAlex'}
                    />
                    <span style={{ minWidth: 0 }}>
                  <span style={{ display: 'block', fontWeight: 600, lineHeight: 1.35 }}>{w.title || w.openalex_id}</span>
                  {pubBits(w) && <span className="lib-title-sub">{pubBits(w)}</span>}
                  {w.doi && (
                    <a href={`https://doi.org/${w.doi}`} target="_blank" rel="noreferrer"
                      style={{ display: 'block', fontSize: 12, color: 'var(--muted)', marginTop: 1 }}>
                      doi.org/{w.doi}
                    </a>
                  )}
                    </span>
                  </span>
                </span>
                <span className="lib-tcell dim"><span className="lib-ellipsis">{w.authors.length > 0 ? w.authors.join(', ') : '—'}</span></span>
                <span className="lib-tcell dim">{w.year ?? '—'}</span>
                <span className="lib-tcell dim">{w.cited_by_count > 0 ? w.cited_by_count.toLocaleString(locale) : '—'}</span>
                <span className="lib-tcell">
                  <span className="lib-badges">
                    {w.is_oa && <span className="lib-badge oa">{t('oa.badgeOa')}</span>}
                    {w.in_library && <span className="lib-badge">{t('oa.badgeInLibrary')}</span>}
                    {!w.is_oa && !w.in_library && <span style={{ color: 'var(--muted)' }}>—</span>}
                  </span>
                </span>
                <span className="lib-tcell">
                  <span style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                    {w.in_library && w.library_file_id ? (
                      <button className="btn-ghost small" onClick={() => onOpen(w.library_file_id!, w.title || w.openalex_id)}>
                        <Icon name="book-open" size={13} /> {t('library.open')}
                      </button>
                    ) : (w.has_pdf ? (
                      <button className="btn-primary small" disabled={acting !== null}
                        onClick={() => void ingest(w, 'dl')}>
                        <Icon name="download" size={13} />
                        {acting?.id === w.openalex_id && acting.kind === 'dl' ? t('oa.downloading') : t('oa.download')}
                      </button>
                    ) : (
                      <button className="btn-primary small" disabled={acting !== null}
                        onClick={() => void ingest(w, 'ref')}>
                        {acting?.id === w.openalex_id && acting.kind === 'ref' ? t('oa.saving') : t('oa.saveRef')}
                      </button>
                    ))}
                    <button className="btn-ghost small"
                      onClick={() => onCite(toCitationMeta(w))}>
                      <Icon name="quote" size={13} /> {t('cite.action')}
                    </button>
                  </span>
                </span>
              </div>
            ))}
          </div>
        )}
        {results.length > 0 && results.length < total && (
          <button className="btn-ghost" style={{ height: 34, width: '100%', marginTop: 10 }} disabled={searching}
            onClick={() => void runSearch(page + 1)}>
            {searching ? t('oa.searching') : t('oa.loadMore')}
          </button>
        )}
      </div>
    </>
  )
}

type BookSortKey = 'title' | 'author' | 'year' | 'language'

function BooksPanel({ t, onChanged, onOpen, onDownloadStart }: {
  t: TFunc
  onChanged: () => void
  onOpen: (id: string, title: string) => void
  onDownloadStart: () => void
}) {
  const [bq, setBq] = useState('')
  const [lang, setLang] = useState('')
  const [results, setResults] = useState<BookResult[]>([])
  const [total, setTotal] = useState(0)
  const [page, setPage] = useState(1)
  const [searching, setSearching] = useState(false)
  const [searched, setSearched] = useState(false)
  const [bErr, setBErr] = useState('')
  const [acting, setActing] = useState<string | null>(null)
  const [freeOnly, setFreeOnly] = useState(false)
  const [bsort, setBsort] = useState<{ key: BookSortKey; dir: 1 | -1 } | null>(null)

  const toggleBSort = (key: BookSortKey) =>
    setBsort((s) => (s && s.key === key ? { key, dir: s.dir === 1 ? -1 : 1 } : { key, dir: 1 }))

  const shownBooks = (() => {
    const base = freeOnly ? results.filter((b) => b.has_download) : results
    if (!bsort) return base
    const sb = bsort
    const cmpStr = (x: string, y: string) => x.localeCompare(y) * sb.dir
    return [...base].sort((a, b) => {
      switch (sb.key) {
        case 'title': return cmpStr((a.title || '').toLowerCase(), (b.title || '').toLowerCase())
        case 'author': return cmpStr((a.authors[0] || '').toLowerCase(), (b.authors[0] || '').toLowerCase())
        case 'language': return cmpStr(a.language || '', b.language || '')
        case 'year':
          if (a.year == null && b.year == null) return 0
          if (a.year == null) return 1
          if (b.year == null) return -1
          return (a.year - b.year) * sb.dir
      }
    })
  })()

  const [foundCount, setFoundCount] = useState(0)
  // Each catalog answers on its own; results appear as soon as one
  // source returns, capped at BOOKS_PER_SEARCH per page so a slow
  // source never leaves the user staring at a bare loading bar.
  const BOOKS_PER_SEARCH = 20
  const runSearch = async (nextPage: number) => {
    if (!bq.trim()) return
    setSearching(true); setBErr('')
    if (nextPage === 1) { setResults([]); setFoundCount(0) }
    const base = nextPage === 1 ? 0 : results.length
    let found = 0
    let totalSum = 0
    let failures = 0
    const take = (data: { results: BookResult[]; total: number }) => {
      totalSum += data.total
      setTotal(totalSum)
      setResults((prev) => {
        const seen = new Set(prev.map((b) => b.book_key))
        const fresh = data.results.filter((b) => !seen.has(b.book_key))
        const room = Math.max(0, base + BOOKS_PER_SEARCH - prev.length)
        const next = [...prev, ...fresh.slice(0, room)]
        found = next.length - base
        setFoundCount(found)
        return next
      })
      setSearched(true)
    }
    try {
      const query = { q: bq.trim(), lang: lang || undefined, page: nextPage }
      await Promise.all((['gutendex', 'openlibrary'] as const).map(async (source) => {
        try { take(await searchBooks({ ...query, source })) }
        catch { failures += 1 }
      }))
      if (found === 0) {
        try { take(await searchBooks({ ...query, source: 'archive' })) }
        catch { failures += 1 }
      }
      if (found === 0 && failures >= 3) throw new Error(t('bk.searchFail'))
      setPage(nextPage)
      setSearched(true)
    } catch (ex) {
      setBErr(ex instanceof Error ? ex.message : t('bk.searchFail'))
    } finally { setSearching(false) }
  }

  const download = async (b: BookResult) => {

    const src = b.source === 'Project Gutenberg' ? 'gutenberg' : b.source === 'Internet Archive' ? 'archive' : 'openlibrary'
    const dlId = src === 'gutenberg' ? b.book_id : b.book_key.replace(/^(openlibrary|archive):/, '')
    setActing(b.book_key)
    onDownloadStart()
    try {
      const res = await downloadBook(src, dlId, b.title, b.authors)
      if (['done', 'already'].includes(res.status) && res.library_file_id) {
        setResults((prev) => prev.map((x) => (x.book_key === b.book_key
          ? { ...x, in_library: true, library_file_id: res.library_file_id ?? null }
          : x)))
        toast({ kind: 'success', body: res.status === 'already' ? t('bk.alreadyOk') : t('bk.downloadedOk') })
        window.dispatchEvent(new CustomEvent('chiron-library-changed'))
        onChanged()
      } else if (res.status === 'failed') {
        toast({ kind: 'error', body: res.error || t('bk.fail') })
      } else {
        toast({ kind: 'success', body: t('bk.downloadStarted') })
      }
    } catch (ex) {
      toast({ kind: 'error', body: ex instanceof Error ? ex.message : t('bk.fail') })
    } finally { setActing(null) }
  }

  return (
    <>
      <form
        onSubmit={(e) => { e.preventDefault(); void runSearch(1) }}
        style={{ display: 'flex', flexDirection: 'column', gap: 8, padding: '12px 14px', borderBottom: '1px solid var(--border)', alignItems: 'stretch' }}
      >
        <input className="inp" value={bq} onChange={(e) => setBq(e.target.value)} placeholder={t('bk.searchPlaceholder')}
          style={{ width: '100%' }} aria-label={t('bk.searchPlaceholder')} />
        <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
          <Dropdown value={lang} minWidth={170}
            options={[
              { value: '', label: t('bk.langAll') },
              { value: 'id', label: t('bk.langId') },
              { value: 'en', label: t('bk.langEn') },
            ]}
            onChange={(v) => setLang(v)} />
          <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 13, cursor: 'pointer' }}>
            <input type="checkbox" checked={freeOnly} onChange={(e) => setFreeOnly(e.target.checked)} />
            {t('bk.freeOnly')}
          </label>
        </div>
        <div>
          <button type="submit" className="btn-primary" style={{ width: 'auto', padding: '0 22px', height: 36 }} disabled={searching || !bq.trim()}>
            <Icon name="search" size={14} /> {searching ? t('bk.searchingProgress', { found: foundCount, limit: BOOKS_PER_SEARCH }) : t('bk.searchBtn')}
          </button>
        </div>
      </form>
      {searching && (
        <>
          <div className="search-progress" role="progressbar"
            aria-label={t('bk.searchingProgress', { found: foundCount, limit: BOOKS_PER_SEARCH })}
            aria-valuemin={0} aria-valuemax={BOOKS_PER_SEARCH} aria-valuenow={foundCount}>
            <div className="search-progress-fill" style={foundCount > 0
              ? { width: `${Math.min(100, (foundCount / BOOKS_PER_SEARCH) * 100)}%`, animation: 'none' }
              : undefined} />
          </div>
          <p role="status" style={{ fontSize: 12.5, color: 'var(--muted)', margin: 0, padding: '6px 14px 0' }}>
            {t('bk.searchingProgress', { found: foundCount, limit: BOOKS_PER_SEARCH })}
          </p>
        </>
      )}
      {bErr && <p className="err" style={{ padding: '8px 14px 0' }}>{bErr}</p>}
      {results.length > 0 && (
        <p style={{ fontSize: 12.5, color: 'var(--muted)', margin: 0, padding: '10px 14px 2px' }}>
          {freeOnly && shownBooks.length !== results.length
            ? t('bk.filteredCount', { shown: shownBooks.length, loaded: results.length })
            : t('bk.resultsCount', { n: total })}
        </p>
      )}
      <div className="lib-table-scroll">
        {!searched && !searching && (
          <p style={{ color: 'var(--muted)', fontSize: 13.5, padding: '6px 14px', maxWidth: 560 }}>{t('bk.startHint')}</p>
        )}
        {searched && results.length === 0 && !searching && (
          <p style={{ color: 'var(--muted)', fontSize: 13.5, padding: '6px 14px' }}>{t('bk.noResults')}</p>
        )}
        {searched && results.length > 0 && shownBooks.length === 0 && !searching && (
          <p style={{ color: 'var(--muted)', fontSize: 13.5, padding: '6px 14px' }}>{t('bk.noFreeResults')}</p>
        )}
        {shownBooks.length > 0 && (
          <div className="lib-table lib-table-books">
            <div className="lib-thead">
              {([['title', t('library.colTitle')], ['author', t('library.colAuthor')], ['year', t('library.colYear')],
                 ['language', t('bk.colLang')]] as Array<[BookSortKey, string]>).map(([key, label]) => (
                <span key={key}>
                  <button type="button" className={`lib-th-sort${bsort?.key === key ? ' active' : ''}`}
                    onClick={() => toggleBSort(key)} title={label}>
                    {label}
                    {bsort?.key === key && (
                      <Icon name="chevron-down" size={12}
                        style={bsort.dir === 1 ? { transform: 'rotate(180deg)' } : undefined} />
                    )}
                  </button>
                </span>
              ))}
              <span>{t('library.colStatus')}</span>
              <span>{t('library.colActions')}</span>
            </div>
            {shownBooks.map((b, i) => (
              <div key={b.book_key} className="lib-trow book-row-in"
                style={{ animationDelay: `${Math.min(i, 10) * 40}ms` }}>
                <span className="lib-tcell">
                  <span style={{ display: 'flex', gap: 10, alignItems: 'flex-start' }}>
                    <BookCover
                      coverUrl={b.cover_url || undefined}
                      fallbackUrl={b.in_library && b.library_file_id ? libraryCoverUrl(b.library_file_id) : undefined}
                      title={b.title || b.book_id}
                      authors={b.authors}
                      kind={b.source}
                    />
                    <span style={{ minWidth: 0 }}>
                      <span style={{ display: 'block', fontWeight: 600, lineHeight: 1.35 }}>{b.title || b.book_id}</span>
                      {b.subjects.length > 0 && (
                        <span className="lib-title-sub">{b.subjects.slice(0, 2).join(' · ')}</span>
                      )}
                      <span className="lib-title-sub">{b.source}</span>
                    </span>
                  </span>
                </span>
                <span className="lib-tcell dim"><span className="lib-ellipsis">{b.authors.length > 0 ? b.authors.join(', ') : '—'}</span></span>
                <span className="lib-tcell dim">{b.year ?? '—'}</span>
                <span className="lib-tcell dim">{b.language ? b.language.toUpperCase() : '—'}</span>
                <span className="lib-tcell">
                  <span className="lib-badges">
                    {b.has_download && <span className="lib-badge oa">{t('bk.badgeFree')}</span>}
                    {b.in_library && <span className="lib-badge">{t('oa.badgeInLibrary')}</span>}
                    {!b.has_download && !b.in_library && <span style={{ color: 'var(--muted)' }}>—</span>}
                  </span>
                </span>
                <span className="lib-tcell">
                  <span style={{ display: 'flex', gap: 6, flexWrap: 'nowrap', alignItems: 'center', justifyContent: 'flex-end' }}>
                    {b.in_library && b.library_file_id ? (
                      <button className="btn-ghost small" style={{ whiteSpace: 'nowrap' }} onClick={() => onOpen(b.library_file_id!, b.title || b.book_id)}>
                        <Icon name="book-open" size={13} /> {t('library.open')}
                      </button>
                    ) : b.has_download ? (
                      <button className="btn-primary small" style={{ whiteSpace: 'nowrap' }} disabled={acting !== null}
                        onClick={() => void download(b)}>
                        <Icon name="download" size={13} />
                        {acting === b.book_key ? t('bk.downloading') : t('bk.download')}
                      </button>
                    ) : null}
                    <a className="lib-icon-btn" href={b.page_url} target="_blank" rel="noreferrer"
                      title={t('bk.viewSource')} aria-label={t('bk.viewSource')}>
                      <Icon name="external-link" size={15} />
                    </a>
                  </span>
                </span>
              </div>
            ))}
          </div>
        )}
        {results.length > 0 && results.length < total && (
          <div style={{ padding: '10px 14px' }}>
            <button className="btn-ghost" style={{ height: 34, width: '100%' }} disabled={searching}
              onClick={() => void runSearch(page + 1)}>
              {searching ? t('bk.searching') : t('bk.loadMore')}
            </button>
          </div>
        )}
      </div>
    </>
  )
}
