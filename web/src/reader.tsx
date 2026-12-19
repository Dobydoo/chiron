import { useCallback, useEffect, useRef, useState } from 'react'
import * as pdfjsLib from 'pdfjs-dist'
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url'
import ePub from 'epubjs'
import {
  fetchStoredSignatureUrl, getReadingPositions, getSignatureStatus, libraryDownloadUrl,
  saveReadingPosition, saveStoredSignature, signPdf, verifySignature,
} from './api'
import { Dialog, useTheme } from './ui'
import { Icon } from './icons'
import { toast } from './notify'
import { activeLang, translate, useT } from './i18n'

pdfjsLib.GlobalWorkerOptions.workerSrc = workerUrl

const READER_SPREAD_MIN_WIDTH = 880

interface EntryMeta { id: string; filename: string; mime_type: string }

async function fetchEntry(id: string): Promise<EntryMeta> {
  const r = await fetch(`/files/library/${id}`, { credentials: 'include' })
  if (!r.ok) throw new Error(translate(activeLang(), 'reader.notFound'))
  return r.json()
}

export function ReaderApp({ arg }: { arg?: string }) {
  const { t } = useT()
  const [entry, setEntry] = useState<EntryMeta | null>(null)
  const [err, setErr] = useState('')
  const fileId = arg ?? ''

  useEffect(() => {
    if (!fileId) return
    fetchEntry(fileId).then(setEntry).catch((ex) => setErr(ex instanceof Error ? ex.message : t('reader.openFail')))
  }, [fileId])

  if (!fileId) return <div className="app-pad"><p>{t('reader.openFromLibrary')}</p></div>
  if (err) return <div className="app-pad"><p className="err">{err}</p></div>
  if (!entry) return <div className="app-pad"><p>{t('reader.loading')}</p></div>

  const name = entry.filename.toLowerCase()
  if (entry.mime_type === 'application/pdf' || name.endsWith('.pdf')) return <PdfBook fileId={fileId} />
  if (entry.mime_type.includes('epub') || name.endsWith('.epub')) return <EpubBook fileId={fileId} />
  if (entry.mime_type.startsWith('image/')) {
    return <div style={{ height: '100%', display: 'grid', placeItems: 'center', background: '#111', overflow: 'auto' }}>
      <img src={libraryDownloadUrl(fileId)} alt={entry.filename} style={{ maxWidth: '100%', maxHeight: '100%', objectFit: 'contain' }} />
    </div>
  }
  if (entry.mime_type.startsWith('video/')) {
    return <div style={{ height: '100%', display: 'grid', placeItems: 'center', background: '#111' }}>
      <video src={libraryDownloadUrl(fileId)} controls style={{ maxWidth: '100%', maxHeight: '100%' }} />
    </div>
  }
  if (entry.mime_type.startsWith('audio/')) {
    return <div className="app-pad"><h2>{entry.filename}</h2><audio src={libraryDownloadUrl(fileId)} controls style={{ width: '100%' }} /></div>
  }
  if (entry.mime_type.startsWith('text/') || name.endsWith('.md') || name.endsWith('.txt')) return <TextView fileId={fileId} />
  return (
    <div className="app-pad">
      <h2>{entry.filename}</h2>
      <p>{t('reader.noViewer')}</p>
      <p style={{ marginTop: 10 }}><a href={libraryDownloadUrl(fileId)} download>{t('reader.downloadFile')}</a></p>
    </div>
  )
}

function TextView({ fileId }: { fileId: string }) {
  const { t } = useT()
  const [text, setText] = useState(() => translate(activeLang(), 'reader.loading'))
  useEffect(() => {
    fetch(libraryDownloadUrl(fileId), { credentials: 'include' }).then((r) => r.text()).then(setText).catch(() => setText(t('reader.loadTextFail')))
  }, [fileId, t])
  return <pre style={{ padding: 18, fontSize: 13.5, lineHeight: 1.65, whiteSpace: 'pre-wrap', wordBreak: 'break-word', margin: 0 }}>{text}</pre>
}

function PdfBook({ fileId }: { fileId: string }) {
  const { t } = useT()
  const [signing, setSigning] = useState(false)
  const [doc, setDoc] = useState<pdfjsLib.PDFDocumentProxy | null>(null)
  const [numPages, setNumPages] = useState(0)
  const [page, setPage] = useState(1)
  const [spread, setSpread] = useState(true)
  const [err, setErr] = useState('')
  const [flipping, setFlipping] = useState(false)
  const cacheRef = useRef(new Map<number, string>())
  const [, force] = useState(0)
  const wrapRef = useRef<HTMLDivElement>(null)
  const [pdfCurl, setPdfCurl] = useState<(CurlState & { front: string; reveal: string; frontX: number; frontW: number; revealX: number; revealW: number; target: number }) | null>(null)
  const pdfCurlRef = useRef<typeof pdfCurl>(null)
  const pdfDragRef = useRef<{ id: number; startX: number; startY: number; dir: 0 | 1 | -1; active: boolean } | null>(null)
  const pdfSettleRef = useRef(0)
  const saveTimer = useRef<number | undefined>(undefined)

  const [stage, setStage] = useState({ w: 0, h: 0 })
  const [pageAspect, setPageAspect] = useState(0.707)
  const aspectsRef = useRef(new Map<number, number>())
  const geometryRef = useRef({ leftW: 0, rightW: 0, pageH: 0 })

  useEffect(() => {
    let cancelled = false
    ;(async () => {
      try {
        const buf = await (await fetch(libraryDownloadUrl(fileId), { credentials: 'include' })).arrayBuffer()
        const pdf = await pdfjsLib.getDocument({ data: buf }).promise
        if (cancelled) return
        try {
          const p1 = await pdf.getPage(1)
          const vp = p1.getViewport({ scale: 1 })
          if (vp.height > 0) {
            setPageAspect(vp.width / vp.height)
            aspectsRef.current.set(1, vp.width / vp.height)
          }
        } catch {  }
        setDoc(pdf); setNumPages(pdf.numPages)
        const positions = await getReadingPositions()
        const saved = positions[fileId]?.page
        if (saved && saved >= 1 && saved <= pdf.numPages) setPage(saved)
      } catch {
        if (!cancelled) setErr(t('reader.pdfFail'))
      }
    })()
    return () => { cancelled = true }
  }, [fileId])

  useEffect(() => {
    const el = wrapRef.current
    if (!el) return
    const measure = () => {
      setSpread(el.clientWidth >= READER_SPREAD_MIN_WIDTH + 112)
      setStage({ w: el.clientWidth, h: el.clientHeight })
    }
    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    return () => ro.disconnect()
  }, [doc])

  useEffect(() => {
    if (!doc || !spread) return
    setPage((p) => (p <= 1 || p % 2 === 0 ? p : p - 1))
  }, [doc, spread])

  const renderPage = useCallback(async (n: number): Promise<string> => {
    const cache = cacheRef.current
    if (cache.has(n)) return cache.get(n)!
    if (!doc || n < 1 || n > doc.numPages) return ''
    const p = await doc.getPage(n)
    const viewport = p.getViewport({ scale: 1.7 })
    if (viewport.height > 0) aspectsRef.current.set(n, viewport.width / viewport.height)
    const canvas = document.createElement('canvas')
    canvas.width = viewport.width; canvas.height = viewport.height
    const ctx = canvas.getContext('2d')!
    await p.render({ canvas, canvasContext: ctx, viewport }).promise
    const url = canvas.toDataURL('image/jpeg', 0.86)
    cache.set(n, url)
    return url
  }, [doc])

  useEffect(() => {
    if (!doc) return
    let live = true
    ;(async () => {
      await renderPage(page)
      if (spread && page > 1) await renderPage(page + 1)
      await renderPage(page + (spread ? 2 : 1))
      if (live) force((x) => x + 1)
    })()
    return () => { live = false }
  }, [doc, page, spread, renderPage])

  useEffect(() => {
    if (!doc) return
    window.clearTimeout(saveTimer.current)
    saveTimer.current = window.setTimeout(() => { void saveReadingPosition(fileId, { page }) }, 450)
  }, [page, doc, fileId])

  const img = (n: number) => cacheRef.current.get(n) ?? ''

  const applyPdfCurl = (c: typeof pdfCurl) => { pdfCurlRef.current = c; setPdfCurl(c) }

  const animatePdfCurlTo = (c: NonNullable<typeof pdfCurl>, toFx: number, turnPage: boolean, dur: number) => {
    const landing = (fx: number) => Math.abs(fx - toFx) <= c.w * 0.1
    let turned = false
    const doTurn = () => { if (turnPage && !turned) { turned = true; setPage(c.target) } }
    if (landing(c.fx)) doTurn()
    const fromFx = c.fx
    const fromFy = c.fy
    const t0 = performance.now()
    const step = (now: number) => {
      const k = Math.min(1, (now - t0) / dur)
      const e = k < 0.5 ? 2 * k * k : 1 - Math.pow(-2 * k + 2, 2) / 2
      const fx = fromFx + (toFx - fromFx) * e
      const fy = fromFy + (c.cy - fromFy) * e - Math.sin(k * Math.PI) * c.h * 0.03
      applyPdfCurl({ ...c, fx, fy })
      if (landing(fx)) doTurn()
      if (k < 1) pdfSettleRef.current = requestAnimationFrame(step)
      else { doTurn(); window.setTimeout(() => { applyPdfCurl(null); setFlipping(false) }, 30) }
    }
    pdfSettleRef.current = requestAnimationFrame(step)
  }

  // Same curl geometry as EPUB: the flap is the turning page reflected
  // across the fold (mirrored text), the corner reveals the page beneath.
  const buildPdfCurl = async (dir: 1 | -1, fx: number, fy: number) => {
    if (!doc) return null
    const target = !spread ? page + dir : dir === 1 ? (page === 1 ? 2 : page + 2) : (page === 2 ? 1 : page - 2)
    if (target < 1 || target > numPages) return null
    const g = geometryRef.current
    const w = g.leftW + g.rightW
    const h = g.pageH
    if (w < 50 || h < 50) return null
    const frontPage = dir === 1 ? (spread && page > 1 ? page + 1 : page) : page
    const revealPage = dir === 1 ? (spread ? target + 1 : target) : (spread && target === 1 ? 0 : target)
    const [front, reveal] = await Promise.all([
      renderPage(frontPage),
      revealPage >= 1 && revealPage <= numPages ? renderPage(revealPage) : Promise.resolve(''),
      renderPage(target),
      spread && target + 1 <= numPages ? renderPage(target + 1) : Promise.resolve(''),
    ])
    const rightRect = { x: g.leftW, w: g.rightW }
    const leftRect = { x: 0, w: g.leftW }
    const frontRect = spread && dir === 1 ? rightRect : leftRect
    const revealRect = spread && dir === 1 ? rightRect : leftRect
    const cx = dir === 1 ? w : 0
    return {
      dir, cx, cy: Math.max(0, Math.min(h, fy)), fx, fy, w, h,
      ox: frontRect.x, pw: frontRect.w, reduced: false,
      front, reveal, frontX: frontRect.x, frontW: frontRect.w,
      revealX: revealRect.x, revealW: revealRect.w, target,
    } as NonNullable<typeof pdfCurl>
  }

  const flip = useCallback(async (dir: 1 | -1) => {
    if (!doc || flipping || pdfCurlRef.current) return
    const target = !spread ? page + dir : dir === 1 ? (page === 1 ? 2 : page + 2) : (page === 2 ? 1 : page - 2)
    if (target < 1 || target > numPages) return
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) { setPage(target); return }
    const g = geometryRef.current
    const w = g.leftW + g.rightW
    setFlipping(true)
    const c = await buildPdfCurl(dir, dir === 1 ? w : 0, g.pageH * 0.85)
    if (!c) { setFlipping(false); setPage(target); return }
    applyPdfCurl(c)
    requestAnimationFrame(() => animatePdfCurlTo(c, dir === 1 ? 0 : w, true, 640))
  }, [doc, flipping, page, spread, numPages, renderPage])

  const pdfPointerDown = (e: React.PointerEvent) => {
    if (!doc || flipping || pdfCurlRef.current) return
    if (e.pointerType === 'mouse' && e.button !== 0) return
    const rect = (e.currentTarget as HTMLElement).getBoundingClientRect()
    pdfDragRef.current = { id: e.pointerId, startX: e.clientX - rect.left, startY: e.clientY - rect.top, dir: 0, active: false }
  }
  const pdfPointerMove = (e: React.PointerEvent) => {
    const drag = pdfDragRef.current
    if (!drag || drag.id !== e.pointerId) return
    const rect = (e.currentTarget as HTMLElement).getBoundingClientRect()
    const x = e.clientX - rect.left
    const y = e.clientY - rect.top
    const dx = x - drag.startX
    const dy = y - drag.startY
    const g = geometryRef.current
    const w = g.leftW + g.rightW
    const bookLeft = (rect.width - w) / 2
    const bookTop = (rect.height - g.pageH) / 2
    if (!drag.active) {
      if (Math.abs(dx) < 14 || Math.abs(dx) < Math.abs(dy) * 1.15) return
      drag.active = true
      drag.dir = dx < 0 ? 1 : -1
      const dir = drag.dir
      const startFy = Math.max(0, Math.min(g.pageH, drag.startY - bookTop))
      void buildPdfCurl(dir, dir === 1 ? w + dx : dx, startFy + dy * 0.6).then((c) => {
        if (c && pdfDragRef.current === drag) { setFlipping(true); applyPdfCurl(c) }
      })
      return
    }
    const c = pdfCurlRef.current
    if (!c) return
    e.preventDefault()
    applyPdfCurl({
      ...c,
      fx: c.cx + dx,
      fy: Math.max(-c.h * 0.2, Math.min(c.h * 1.2, c.cy + dy * 0.6)),
    })
    void bookLeft
  }
  const pdfPointerUp = (e: React.PointerEvent) => {
    const drag = pdfDragRef.current
    pdfDragRef.current = null
    if (!drag || drag.id !== e.pointerId || !drag.active) return
    const c = pdfCurlRef.current
    if (!c) { setFlipping(false); return }
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      applyPdfCurl(null); setFlipping(false)
      if (c.dir === 1 ? c.fx < c.w / 2 : c.fx > c.w / 2) setPage(c.target)
      return
    }
    const pastMiddle = c.dir === 1 ? c.fx < c.w / 2 : c.fx > c.w / 2
    animatePdfCurlTo(c, pastMiddle ? (c.dir === 1 ? 0 : c.w) : c.cx, pastMiddle, 340)
  }

  const flipRef = useRef(flip)
  flipRef.current = flip
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return
      if (e.metaKey || e.ctrlKey || e.altKey) return
      const el = document.activeElement as HTMLElement | null
      if (el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || el.isContentEditable)) return
      if (document.querySelector('.dialog-backdrop')) return
      const win = wrapRef.current?.closest('.win')
      if (win?.classList.contains('unfocused')) return
      e.preventDefault()
      void flipRef.current(e.key === 'ArrowRight' ? 1 : -1)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  if (err) return <div className="app-pad"><p className="err">{err}</p></div>
  if (!doc) return <div className="app-pad"><p>{t('reader.loadingBook')}</p></div>

  const coverSpread = spread && page === 1
  const left = coverSpread ? '' : img(page)
  const right = spread ? img(coverSpread ? 1 : page + 1) : ''

  const PAD_X = stage.w > 0 && stage.w <= 640 ? 14 : 28, PAD_Y = 14
  const availW = Math.max(0, stage.w - PAD_X * 2)
  const availH = Math.max(0, stage.h - PAD_Y * 2)
  const aL = aspectsRef.current.get(coverSpread ? 1 : page) ?? pageAspect
  const aR = spread ? (aspectsRef.current.get(coverSpread ? 1 : page + 1) ?? pageAspect) : 0
  let pageH = availH
  let leftW = pageH * aL
  let rightW = spread ? pageH * aR : 0
  if (leftW + rightW > availW && aL + aR > 0) {
    pageH = availW / (aL + aR)
    leftW = pageH * aL
    rightW = pageH * aR
  }
  geometryRef.current = { leftW, rightW, pageH }
  const measured = stage.w > 0 && stage.h > 0

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%', background: 'var(--canvas)', position: 'relative' }}>
      <div ref={wrapRef} className="pdf-stage" style={{ flex: 1, position: 'relative', overflow: 'hidden', touchAction: 'none', userSelect: 'none' }}
        tabIndex={0}
        onPointerDown={pdfPointerDown} onPointerMove={pdfPointerMove}
        onPointerUp={pdfPointerUp} onPointerCancel={pdfPointerUp}
        onKeyDown={(e) => { if (e.key === 'ArrowRight') void flip(1); if (e.key === 'ArrowLeft') void flip(-1) }}>
        <div style={{ position: 'absolute', inset: 0, display: 'flex', justifyContent: 'center', alignItems: 'center', padding: `${PAD_Y}px ${PAD_X}px` }}>
          {measured && (
            <div style={{ display: 'flex', position: 'relative', perspective: 2000, width: leftW + rightW, height: pageH, flex: 'none', boxShadow: '0 10px 34px rgba(28,25,16,0.28)', background: '#fff' }}>
              <div style={{ width: leftW, height: pageH, flex: 'none', background: '#fff' }}>
                {left && <img src={left} alt={t('reader.pageAlt', { n: page })} style={{ width: '100%', height: '100%', objectFit: 'contain', display: 'block', background: '#fff' }} draggable={false} />}
              </div>
              {spread && (
                <div style={{ width: rightW, height: pageH, flex: 'none', background: '#fff', borderLeft: '1px solid rgba(0,0,0,0.07)' }}>
                  {right && <img src={right} alt={t('reader.pageAlt', { n: coverSpread ? 1 : page + 1 })} style={{ width: '100%', height: '100%', objectFit: 'contain', display: 'block', background: '#fff' }} draggable={false} />}
                </div>
              )}
              {

}
              {pdfCurl && (() => {
                const geo = curlPolygons(pdfCurl)
                const pageImg = (url: string, x: number, w: number) => (
                  <div style={{ position: 'absolute', left: x, top: 0, width: w, height: pdfCurl.h, background: '#fff', overflow: 'hidden' }}>
                    {url && <img src={url} alt="" draggable={false} style={{ width: '100%', height: '100%', objectFit: 'contain', display: 'block' }} />}
                  </div>
                )
                return (
                  <>
                    <div aria-hidden="true" style={{ position: 'absolute', inset: 0, zIndex: 4, pointerEvents: 'none', overflow: 'hidden', clipPath: clipPath(geo.corner) }}>
                      {pageImg(pdfCurl.reveal, pdfCurl.revealX, pdfCurl.revealW)}
                    </div>
                    <div aria-hidden="true" style={{ position: 'absolute', inset: 0, zIndex: 5, pointerEvents: 'none', overflow: 'hidden', clipPath: clipPath(geo.flap), filter: 'drop-shadow(0 6px 14px rgba(0,0,0,.28))' }}>
                      <div style={{ position: 'absolute', inset: 0, transformOrigin: '0 0', transform: reflectionMatrix(pdfCurl) }}>
                        {pageImg(pdfCurl.front, pdfCurl.frontX, pdfCurl.frontW)}
                      </div>
                      <div style={{ position: 'absolute', inset: 0, background: foldShade(pdfCurl, false) }} />
                    </div>
                    <svg aria-hidden="true" viewBox={`0 0 ${pdfCurl.w} ${pdfCurl.h}`} preserveAspectRatio="none"
                      style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', zIndex: 6, pointerEvents: 'none' }}>
                      <polygon points={pts(geo.flap)} fill="rgba(0,0,0,.10)" transform={`translate(${pdfCurl.dir === 1 ? -16 : 16} 8)`} />
                      {geo.fold && <line x1={geo.fold[0].x} y1={geo.fold[0].y} x2={geo.fold[1].x} y2={geo.fold[1].y} stroke="rgba(0,0,0,.30)" strokeWidth="2" />}
                      {geo.fold && <line x1={geo.fold[0].x} y1={geo.fold[0].y} x2={geo.fold[1].x} y2={geo.fold[1].y} stroke="rgba(255,255,255,.38)" strokeWidth="1" transform={`translate(${pdfCurl.dir === 1 ? 2 : -2} 0)`} />}
                    </svg>
                  </>
                )
              })()}
            </div>
          )}
        </div>
      </div>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '8px 14px', borderTop: '1px solid var(--border)', background: 'var(--titlebar)' }}>
        <button className="btn-ghost" style={{ height: 32 }} onClick={() => setSigning(true)}>
          <Icon name="square-pen" size={15} />{t('sign.open')}
        </button>
        <span style={{ flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 14 }}>
          <button className="reader-nav-bottom" aria-label={t('reader.prev')} title={t('reader.prev')}
            onClick={() => void flip(-1)} disabled={page <= 1 || flipping}>
            <Icon name="chevron-left" size={18} />
          </button>
          <span style={{ fontSize: 13, color: 'var(--muted)', minWidth: 110, textAlign: 'center' }}>
            {t('reader.pageOf', { label: spread && page > 1 && page + 1 <= numPages ? `${page}–${page + 1}` : String(page), total: numPages })}
          </span>
          <button className="reader-nav-bottom" aria-label={t('reader.next')} title={t('reader.next')}
            onClick={() => void flip(1)} disabled={(spread ? (page === 1 ? 2 : page + 2) : page + 1) > numPages || flipping}>
            <Icon name="chevron-right" size={18} />
          </button>
        </span>
        <span style={{ width: 92 }} />
      </div>
      {signing && (
        <SignatureStudio fileId={fileId} numPages={numPages} initialPage={page}
          renderPage={renderPage} onClose={() => setSigning(false)} />
      )}
    </div>
  )
}

// or the account password when no PIN is set): the backend mints a

type SignAction = 'save' | 'apply' | 'stored'

function SignatureStudio({ fileId, numPages, initialPage, renderPage, onClose }: {
  fileId: string
  numPages: number
  initialPage: number
  renderPage: (n: number) => Promise<string>
  onClose: () => void
}) {
  const { t, lang } = useT()
  const [sig, setSig] = useState('')
  const [sigSource, setSigSource] = useState<'draw' | 'upload' | 'stored'>('draw')
  const [aspect, setAspect] = useState(0.4)
  const [pageNo, setPageNo] = useState(initialPage)
  const [pageImg, setPageImg] = useState('')
  const [pos, setPos] = useState({ x: 0.55, y: 0.76, w: 0.3 })
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')
  const [hasStored, setHasStored] = useState(false)
  const [pending, setPending] = useState<{ action: SignAction; pinSet: boolean } | null>(null)
  const [secret, setSecret] = useState('')
  const [verifyErr, setVerifyErr] = useState('')
  const [verifyBusy, setVerifyBusy] = useState(false)
  const padRef = useRef<HTMLCanvasElement>(null)
  const drawingRef = useRef(false)
  const drewRef = useRef(false)
  const wrapRef = useRef<HTMLDivElement>(null)
  const fileRef = useRef<HTMLInputElement>(null)
  const dragRef = useRef<{ kind: 'move' | 'resize'; startX: number; startY: number; orig: { x: number; y: number; w: number } } | null>(null)

  useEffect(() => {
    getSignatureStatus().then((st) => setHasStored(st.has_signature)).catch(() => undefined)
  }, [])

  useEffect(() => {
    let live = true
    renderPage(pageNo).then((url) => { if (live) setPageImg(url) }).catch(() => undefined)
    return () => { live = false }
  }, [pageNo, renderPage])

  const adoptImage = (url: string, source: 'draw' | 'upload' | 'stored') => {
    const im = new Image()
    im.onload = () => { setAspect(im.naturalHeight / Math.max(1, im.naturalWidth)); setSig(url); setSigSource(source) }
    im.src = url
  }

  const padPos = (e: React.PointerEvent) => {
    const canvas = padRef.current!
    const rect = canvas.getBoundingClientRect()
    return {
      x: ((e.clientX - rect.left) / rect.width) * canvas.width,
      y: ((e.clientY - rect.top) / rect.height) * canvas.height,
    }
  }
  const padDown = (e: React.PointerEvent) => {
    const canvas = padRef.current
    if (!canvas) return
    canvas.setPointerCapture(e.pointerId)
    const ctx = canvas.getContext('2d')!
    const p = padPos(e)
    ctx.beginPath(); ctx.moveTo(p.x, p.y)
    drawingRef.current = true
  }
  const padMove = (e: React.PointerEvent) => {
    if (!drawingRef.current) return
    const canvas = padRef.current!
    const ctx = canvas.getContext('2d')!
    const p = padPos(e)
    ctx.lineTo(p.x, p.y)
    ctx.strokeStyle = '#1c2f6e'; ctx.lineWidth = 3.4; ctx.lineCap = 'round'; ctx.lineJoin = 'round'
    ctx.stroke()
    drewRef.current = true
  }
  const padUp = () => {
    drawingRef.current = false
    if (drewRef.current && padRef.current) adoptImage(padRef.current.toDataURL('image/png'), 'draw')
  }
  const padClear = () => {
    const canvas = padRef.current
    if (canvas) canvas.getContext('2d')!.clearRect(0, 0, canvas.width, canvas.height)
    drewRef.current = false
    if (sigSource === 'draw') setSig('')
  }

  const onUpload = (f: File | null) => {
    if (!f) return
    const reader = new FileReader()
    reader.onload = () => adoptImage(String(reader.result), 'upload')
    reader.readAsDataURL(f)
  }

  const runAction = async (action: SignAction) => {
    setBusy(true); setErr('')
    try {
      if (action === 'save') {
        await saveStoredSignature(sig)
        setHasStored(true)
        toast({ kind: 'success', body: t('sign.storedSaved') })
      } else if (action === 'stored') {
        const url = await fetchStoredSignatureUrl()
        adoptImage(url, 'stored')
      } else {
        const created = await signPdf({
          file_id: fileId, page: pageNo, x: pos.x, y: pos.y, w: pos.w,
          image_png_base64: sigSource === 'stored' ? undefined : sig,
          lang,
        })
        toast({ kind: 'success', body: t('sign.done', { name: created.filename }) })
        window.dispatchEvent(new CustomEvent('chiron-library-changed'))
        onClose()
      }
    } catch {
      setErr(t('sign.fail'))
    } finally { setBusy(false) }
  }

  const gated = async (action: SignAction) => {
    if ((action === 'save' || action === 'apply') && !sig) { setErr(t('sign.needImage')); return }
    try {
      const st = await getSignatureStatus()
      setHasStored(st.has_signature)
      if (st.verified) { await runAction(action); return }
      setSecret(''); setVerifyErr('')
      setPending({ action, pinSet: st.pin_set })
    } catch { setErr(t('sign.fail')) }
  }

  const doVerify = async () => {
    if (!pending) return
    setVerifyBusy(true); setVerifyErr('')
    try {
      await verifySignature(pending.pinSet ? { pin: secret } : { password: secret })
      const action = pending.action
      setPending(null)
      await runAction(action)
    } catch (ex) {
      const msg = ex instanceof Error ? ex.message : ''
      if (msg.includes('429') || msg.toLowerCase().includes('too many')) setVerifyErr(t('sign.tooMany'))
      else if (pending.pinSet) setVerifyErr(t('sign.wrongPin'))
      else setVerifyErr(t('sign.wrongPw'))
    } finally { setVerifyBusy(false) }
  }

  const overlayDown = (e: React.PointerEvent, kind: 'move' | 'resize') => {
    e.preventDefault(); e.stopPropagation()
    ;(e.target as HTMLElement).setPointerCapture(e.pointerId)
    dragRef.current = { kind, startX: e.clientX, startY: e.clientY, orig: { ...pos } }
  }
  const overlayMove = (e: React.PointerEvent) => {
    const drag = dragRef.current
    const wrap = wrapRef.current
    if (!drag || !wrap) return
    const rect = wrap.getBoundingClientRect()
    const dx = (e.clientX - drag.startX) / rect.width
    const dy = (e.clientY - drag.startY) / rect.height
    if (drag.kind === 'move') {
      const h = drag.orig.w * aspect * (rect.width / rect.height)
      setPos({
        x: Math.max(0, Math.min(1 - drag.orig.w, drag.orig.x + dx)),
        y: Math.max(0, Math.min(1 - h, drag.orig.y + dy)),
        w: drag.orig.w,
      })
    } else {
      setPos({ ...drag.orig, w: Math.max(0.08, Math.min(0.95, drag.orig.w + dx)) })
    }
  }
  const overlayUp = () => { dragRef.current = null }

  const labelStyle: React.CSSProperties = { display: 'block', marginBottom: 5 }
  return (
    <div className="sign-studio">
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '10px 14px', borderBottom: '1px solid var(--border)', background: 'var(--titlebar)' }}>
        <span style={{ fontWeight: 700, fontSize: 15.5 }}>{t('sign.title')}</span>
        <span style={{ flex: 1 }} />
        <button className="btn-ghost small" onClick={onClose}>{t('sign.close')}</button>
      </div>
      <div className="sign-body">
        <div className="sign-controls">
          <p style={{ margin: 0, fontSize: 13, color: 'var(--muted)', lineHeight: 1.55 }}>{t('sign.intro')}</p>
          <div>
            <span className="sign-label" style={labelStyle}>{t('sign.draw')}</span>
            <canvas ref={padRef} className="sign-pad" width={560} height={300}
              onPointerDown={padDown} onPointerMove={padMove} onPointerUp={padUp} />
            <div style={{ display: 'flex', gap: 8, marginTop: 8 }}>
              <button className="btn-ghost small" onClick={padClear}>{t('sign.clear')}</button>
              <button className="btn-ghost small" onClick={() => fileRef.current?.click()}>{t('sign.upload')}</button>
              <input ref={fileRef} type="file" hidden accept="image/*" onChange={(e) => onUpload(e.target.files?.[0] ?? null)} />
            </div>
          </div>
          {hasStored && (
            <button className="btn-ghost" disabled={busy} onClick={() => void gated('stored')}>
              {t('sign.useStored')}
            </button>
          )}
          {sig && sigSource !== 'stored' && (
            <button className="btn-ghost" disabled={busy} onClick={() => void gated('save')}>
              {t('sign.saveStored')}
            </button>
          )}
          <div>
            <span className="sign-label" style={labelStyle}>{t('sign.page')}</span>
            <div className="sign-page-nav">
              <button className="btn-ghost small" disabled={pageNo <= 1} onClick={() => setPageNo((p) => Math.max(1, p - 1))}>
                <Icon name="chevron-left" size={15} />
              </button>
              <input className="inp" type="number" min={1} max={numPages} value={pageNo}
                onChange={(e) => setPageNo(Math.max(1, Math.min(numPages, parseInt(e.target.value, 10) || 1)))} />
              <span style={{ color: 'var(--muted)', fontSize: 13 }}>/ {numPages}</span>
              <button className="btn-ghost small" disabled={pageNo >= numPages} onClick={() => setPageNo((p) => Math.min(numPages, p + 1))}>
                <Icon name="chevron-right" size={15} />
              </button>
            </div>
          </div>
          {err && <p className="err" style={{ margin: 0 }}>{err}</p>}
          <span style={{ flex: 1 }} />
          <button className="btn-primary" disabled={busy} onClick={() => void gated('apply')}>
            {t('sign.apply')}
          </button>
        </div>
        <div className="sign-stage">
          {pageImg && (
            <div className="sign-page-wrap" ref={wrapRef}>
              <img className="page" src={pageImg} alt="" draggable={false} />
              {sig && (
                <div className="sign-overlay"
                  style={{ left: `${pos.x * 100}%`, top: `${pos.y * 100}%`, width: `${pos.w * 100}%`, aspectRatio: `${1 / Math.max(0.05, aspect)}` }}
                  onPointerDown={(e) => overlayDown(e, 'move')} onPointerMove={overlayMove} onPointerUp={overlayUp}>
                  <img src={sig} alt="" draggable={false} />
                  <span className="sign-resize"
                    onPointerDown={(e) => overlayDown(e, 'resize')} onPointerMove={overlayMove} onPointerUp={overlayUp} />
                </div>
              )}
            </div>
          )}
        </div>
      </div>

      {pending && (
        <Dialog title={pending.pinSet ? t('sign.verifyPinTitle') : t('sign.verifyPwTitle')}
          confirmLabel={t('sign.verifyBtn')} busy={verifyBusy}
          onCancel={() => setPending(null)} onConfirm={() => void doVerify()}>
          <p style={{ marginTop: 0 }}>{t('sign.verifyBody')}</p>
          <input className="inp" style={{ width: '100%' }} autoFocus
            type={pending.pinSet ? 'password' : 'password'}
            inputMode={pending.pinSet ? 'numeric' : undefined}
            autoComplete={pending.pinSet ? 'off' : 'current-password'}
            placeholder={pending.pinSet ? t('sign.pinPlaceholder') : t('sign.pwPlaceholder')}
            value={secret} onChange={(e) => setSecret(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); void doVerify() } }} />
          {verifyErr && <p className="err">{verifyErr}</p>}
        </Dialog>
      )}
    </div>
  )
}

interface EpubRendition {
  display: (target?: string) => Promise<void>
  next: () => void
  prev: () => void
  on: (event: string, cb: (loc: { start: { cfi: string; percentage: number; index?: number }; end?: { cfi: string } }) => void) => void
  resize: (width: number, height: number) => void
  themes: {
    register: (name: string, rules: Record<string, Record<string, string>>) => void
    select: (name: string) => void
    override: (name: string, value: string, priority?: boolean) => void
  }
  destroy: () => void
}
interface EpubBookHandle {
  renderTo: (el: HTMLElement, opts: Record<string, unknown>) => EpubRendition
  ready: Promise<void>
  destroy: () => void
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return Promise.race([
    promise,
    new Promise<T>((_, reject) => window.setTimeout(() => reject(new Error('timeout')), ms)),
  ])
}


interface CurlState { dir: 1 | -1; fx: number; fy: number; cx: number; cy: number; w: number; h: number; ox: number; pw: number; reduced: boolean }
type Pt = { x: number; y: number }

function clipPolygon(poly: Pt[], keep: (p: Pt) => number): Pt[] {
  const out: Pt[] = []
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i]
    const b = poly[(i + 1) % poly.length]
    const da = keep(a)
    const db = keep(b)
    if (da >= 0) out.push(a)
    if ((da >= 0) !== (db >= 0)) {
      const t = da / (da - db)
      out.push({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t })
    }
  }
  return out
}

function curlPolygons(c: CurlState): { flap: Pt[]; corner: Pt[]; fold: [Pt, Pt] | null } {
  const rect: Pt[] = [{ x: c.ox, y: 0 }, { x: c.ox + c.pw, y: 0 }, { x: c.ox + c.pw, y: c.h }, { x: c.ox, y: c.h }]
  const mx = (c.fx + c.cx) / 2
  const my = (c.fy + c.cy) / 2
  const nx = c.cx - c.fx
  const ny = c.cy - c.fy
  const len = Math.hypot(nx, ny) || 1
  const ux = nx / len
  const uy = ny / len
  const corner = clipPolygon(rect, (p) => (p.x - mx) * ux + (p.y - my) * uy)
  const reflected = corner.map((p) => {
    const d = (p.x - mx) * ux + (p.y - my) * uy
    return { x: p.x - 2 * d * ux, y: p.y - 2 * d * uy }
  })
  let flap = clipPolygon(reflected, (p) => p.x)
  flap = clipPolygon(flap, (p) => c.w - p.x)
  flap = clipPolygon(flap, (p) => p.y)
  flap = clipPolygon(flap, (p) => c.h - p.y)
  const onLine = corner.filter((p) => Math.abs((p.x - mx) * ux + (p.y - my) * uy) < 1.5)
  const fold: [Pt, Pt] | null = onLine.length >= 2 ? [onLine[0], onLine[onLine.length - 1]] : null
  return { flap, corner, fold }
}

const pts = (poly: Pt[]) => poly.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ')

const clipPath = (poly: Pt[]) => (poly.length >= 3 ? `polygon(${poly.map((p) => `${p.x.toFixed(1)}px ${p.y.toFixed(1)}px`).join(',')})` : 'polygon(0 0,0 0,0 0)')

// Reflection across the fold line (the perpendicular bisector of the
// corner-to-finger segment). Applying it to a snapshot of the current
// spread makes the flap show the turning page's own text mirrored, the
// way the underside of a lifting sheet reads in Apple Books.
function reflectionMatrix(c: CurlState): string {
  const mx = (c.fx + c.cx) / 2
  const my = (c.fy + c.cy) / 2
  const nx = c.cx - c.fx
  const ny = c.cy - c.fy
  const len = Math.hypot(nx, ny) || 1
  const ux = nx / len
  const uy = ny / len
  const a = 1 - 2 * ux * ux
  const b = -2 * ux * uy
  const d = 1 - 2 * uy * uy
  const m = mx * ux + my * uy
  return `matrix(${a.toFixed(5)},${b.toFixed(5)},${b.toFixed(5)},${d.toFixed(5)},${(2 * m * ux).toFixed(2)},${(2 * m * uy).toFixed(2)})`
}

// Paper shading across the flap: bright near the fold crest, darker
// toward the lifted corner, following the drag direction.
function foldShade(c: CurlState, dark: boolean): string {
  const ang = (Math.atan2(c.cy - c.fy, c.cx - c.fx) * 180) / Math.PI + 90
  const hi = dark ? 'rgba(255,240,210,.14)' : 'rgba(255,255,255,.55)'
  const lo = dark ? 'rgba(0,0,0,.34)' : 'rgba(96,74,40,.17)'
  return `linear-gradient(${ang.toFixed(1)}deg, ${lo} 0%, rgba(0,0,0,0) 38%, ${hi} 72%, rgba(0,0,0,0) 92%)`
}

// Snapshot a rendition host as live DOM: each section iframe is rebuilt
// at the same offset and size with its document copied, so text, cover
// art, and theme render exactly as on screen. Blob resource URLs from
// epubjs stay valid in the clone; scripts stay off via sandbox.
function cloneHostSnapshot(host: HTMLElement, origin: { left: number; top: number }, w: number, h: number, bg: string, dark: boolean): { node: HTMLDivElement; ready: Promise<void> } {
  const wrap = document.createElement('div')
  wrap.style.cssText = `position:absolute;left:0;top:0;width:${w}px;height:${h}px;overflow:hidden;background:${bg};pointer-events:none`
  const loads: Array<Promise<void>> = []
  host.querySelectorAll('iframe').forEach((frame) => {
    const rect = frame.getBoundingClientRect()
    const doc = frame.contentDocument
    if (!doc?.documentElement || rect.width < 10 || rect.height < 10) return
    const clone = document.createElement('iframe')
    clone.setAttribute('sandbox', 'allow-same-origin')
    clone.setAttribute('aria-hidden', 'true')
    clone.style.cssText = `position:absolute;left:${(rect.left - origin.left).toFixed(1)}px;top:${(rect.top - origin.top).toFixed(1)}px;width:${rect.width.toFixed(1)}px;height:${rect.height.toFixed(1)}px;border:0;pointer-events:none;background:${bg}`
    // epubjs injects theme rules through CSSOM, which outerHTML does
    // not serialize, so a cloned page kept the book's own light paper
    // after switching to the dark theme. Restate the reader theme
    // explicitly inside the snapshot.
    const themeCss = dark
      ? 'body{background:#211d17 !important;color:#ece5d8 !important}a{color:#e0a458 !important}'
      : 'body{background:#fffdf7 !important;color:#26221c !important}'
    const html = doc.documentElement.outerHTML.replace(
      /<\/head>/i, `<style data-chiron-reader-theme>${themeCss}</style></head>`)
    loads.push(new Promise<void>((resolve) => {
      const timer = window.setTimeout(resolve, 1200)
      clone.addEventListener('load', () => { window.clearTimeout(timer); resolve() }, { once: true })
    }))
    clone.srcdoc = `<!DOCTYPE html>${html}`
    wrap.appendChild(clone)
  })
  // A srcdoc iframe paints asynchronously. Showing the flap or reveal
  // before its document loads is what put blank and stale text frames
  // over the destination page during a turn, so callers must await
  // this before the snapshot layer becomes visible.
  return { node: wrap, ready: Promise.all(loads).then(() => undefined) }
}

interface ReaderPrefs { fontSize: number; font: 'serif' | 'sans'; lineHeight: number; margin: number }
const READER_PREFS_KEY = 'chiron-reader-prefs'
const DEFAULT_READER_PREFS: ReaderPrefs = { fontSize: 100, font: 'serif', lineHeight: 1.6, margin: 28 }
function loadReaderPrefs(): ReaderPrefs {
  try {
    const raw = JSON.parse(localStorage.getItem(READER_PREFS_KEY) ?? '{}') as Partial<ReaderPrefs>
    return {
      fontSize: Math.min(160, Math.max(70, Number(raw.fontSize) || DEFAULT_READER_PREFS.fontSize)),
      font: raw.font === 'sans' ? 'sans' : 'serif',
      lineHeight: Math.min(2.1, Math.max(1.25, Number(raw.lineHeight) || DEFAULT_READER_PREFS.lineHeight)),
      margin: Math.min(72, Math.max(0, Number.isFinite(raw.margin) ? Number(raw.margin) : DEFAULT_READER_PREFS.margin)),
    }
  } catch { return DEFAULT_READER_PREFS }
}
const READER_FONTS = {
  serif: "Georgia, 'Times New Roman', 'Nimbus Roman', serif",
  sans: "system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif",
}

function registerReaderThemes(rendition: EpubRendition, prefs: ReaderPrefs = DEFAULT_READER_PREFS) {
  const imgRules = {
    width: 'auto !important', height: 'auto !important',
    'max-width': '100% !important', 'max-height': '100% !important',
    'object-fit': 'contain !important', display: 'block !important',
    'margin-left': 'auto !important', 'margin-right': 'auto !important',
  }
  // Page margins belong to the reader, not the book: Gutenberg and
  // friends ship body margins and indents that differ per chapter and
  // per column count, which made some pages sit closer to the edge
  // than others. Neutralize the book's page box and paragraph rhythm;
  // headings, quotes, and images keep their own styling. The visible
  // margin is the host inset the user controls.
  const textRules = {
    'font-size': `${prefs.fontSize}% !important`,
    'font-family': `${READER_FONTS[prefs.font]} !important`,
    'line-height': `${prefs.lineHeight} !important`,
  }
  const pageBox = {
    margin: '0 !important', padding: '0 !important', 'touch-action': 'none', ...textRules,
  }
  const para = { 'line-height': `${prefs.lineHeight} !important`, 'margin-top': '0 !important', 'margin-bottom': '0.7em !important' }
  rendition.themes.register('dark', {
    body: { background: '#211d17 !important', color: '#ece5d8 !important', ...pageBox },
    'body > div': { margin: '0 !important', padding: '0 !important' },
    p: para, li: para,
    a: { color: '#e0a458 !important' },
    img: imgRules, svg: imgRules,
  })
  rendition.themes.register('light', {
    body: { background: '#fffdf7 !important', color: '#26221c !important', ...pageBox },
    'body > div': { margin: '0 !important', padding: '0 !important' },
    p: para, li: para,
    img: imgRules, svg: imgRules,
  })
}

function EpubBook({ fileId }: { fileId: string }) {
  const { t } = useT()
  const [theme, setTheme] = useTheme()
  const tRef = useRef(t)
  tRef.current = t
  const themeRef = useRef(theme)
  themeRef.current = theme
  const hostRef = useRef<HTMLDivElement>(null)
  const stageRef = useRef<HTMLDivElement>(null)
  const spreadRef = useRef(false)
  const rendRef = useRef<EpubRendition | null>(null)
  const displayedRef = useRef(false)
  const sizeRef = useRef({ w: 0, h: 0 })
  const [err, setErr] = useState('')
  const [attempt, setAttempt] = useState(0)
  const [progress, setProgress] = useState<number | null>(0)
  const [label, setLabel] = useState(() => translate(activeLang(), 'reader.loadingBook'))
  const [curl, setCurl] = useState<CurlState | null>(null)
  const [spread, setSpreadState] = useState(false)
  const setSpread = (v: boolean) => { spreadRef.current = v; setSpreadState(v) }
  const [atCover, setAtCover] = useState(false)
  const dragRef = useRef<{ id: number; startX: number; startY: number; dir: 0 | 1 | -1; active: boolean; hasTarget?: boolean } | null>(null)
  const curlRef = useRef<CurlState | null>(null)
  const settleRef = useRef(0)
  const bufRef = useRef<ArrayBuffer | null>(null)
  const locationRef = useRef<{ start: string; end: string; index: number }>({ start: '', end: '', index: -1 })
  const shadowRef = useRef<{ book: EpubBookHandle; rendition: EpubRendition; host: HTMLDivElement; loc: string; waiters: Array<() => void> } | null>(null)
  const revealLayerRef = useRef<HTMLDivElement>(null)
  const flapInnerRef = useRef<HTMLDivElement>(null)
  const flapCacheRef = useRef<{ key: string; node: HTMLDivElement; ready: Promise<void> } | null>(null)
  const revealCacheRef = useRef<{ key: string; node: HTMLDivElement; ready: Promise<void> } | null>(null)
  const rootRef = useRef<HTMLDivElement>(null)
  const [prefs, setPrefs] = useState<ReaderPrefs>(loadReaderPrefs)
  const prefsRef = useRef(prefs); prefsRef.current = prefs
  const [showTextPanel, setShowTextPanel] = useState(false)
  const [isFullscreen, setIsFullscreen] = useState(false)
  const turnWaitersRef = useRef<Array<() => void>>([])
  const prepBusyRef = useRef(false)
  const prefsTimerRef = useRef<number | undefined>(undefined)
  const prepTokenRef = useRef(0)
  const [snap, setSnap] = useState({ flap: false, reveal: false })

  useEffect(() => {
    rendRef.current?.themes.select(theme)
    shadowRef.current?.rendition.themes.select(theme)
    // Snapshots cloned under the old theme must never be reused for
    // the next page turn.
    flapCacheRef.current?.node.remove()
    revealCacheRef.current?.node.remove()
    flapCacheRef.current = null
    revealCacheRef.current = null
    setSnap({ flap: false, reveal: false })
  }, [theme])

  // Text settings apply live to both renditions and are remembered
  // on this device. Repagination keeps the reading position by
  // redisplaying the current CFI once the change settles.
  useEffect(() => {
    try { localStorage.setItem(READER_PREFS_KEY, JSON.stringify(prefs)) } catch {  }
    for (const r of [rendRef.current, shadowRef.current?.rendition]) {
      if (!r) continue
      registerReaderThemes(r, prefs)
      r.themes.select(themeRef.current)
      r.themes.override('font-size', `${prefs.fontSize}%`, true)
      r.themes.override('font-family', READER_FONTS[prefs.font], true)
      r.themes.override('line-height', String(prefs.lineHeight), true)
    }
    if (shadowRef.current) shadowRef.current.host.style.inset = `${prefs.margin}px`
    flapCacheRef.current?.node.remove(); revealCacheRef.current?.node.remove()
    flapCacheRef.current = null; revealCacheRef.current = null
    window.clearTimeout(prefsTimerRef.current)
    prefsTimerRef.current = window.setTimeout(() => {
      const cfi = locationRef.current.start
      if (cfi && displayedRef.current) {
        void rendRef.current?.display(cfi).catch(() => undefined)
        void shadowRef.current?.rendition.display(cfi).catch(() => undefined)
      }
    }, 300)
  }, [prefs])

  useEffect(() => {
    const onFs = () => setIsFullscreen(Boolean(document.fullscreenElement))
    document.addEventListener('fullscreenchange', onFs)
    return () => document.removeEventListener('fullscreenchange', onFs)
  }, [])

  const toggleFullscreen = async () => {
    try {
      if (document.fullscreenElement) await document.exitFullscreen()
      else if (rootRef.current?.requestFullscreen) await rootRef.current.requestFullscreen()
      else throw new Error('unsupported')
    } catch { toast({ kind: 'error', body: tRef.current('reader.fullscreenFail') }) }
  }

  // epubjs only listens to browser-window resize; Chiron windows are
  // floating divs, so observe the host and resize the rendition ourselves.
  // Rendition.resize redisplays the current CFI, preserving position.
  useEffect(() => {
    const host = hostRef.current
    if (!host) return
    let timer: number | undefined
    const apply = () => {
      const w = Math.floor(host.clientWidth)
      const h = Math.floor(host.clientHeight)
      if (w < 50 || h < 50) return
      if (Math.abs(w - sizeRef.current.w) <= 1 && Math.abs(h - sizeRef.current.h) <= 1) return
      sizeRef.current = { w, h }
      setSpread(w >= READER_SPREAD_MIN_WIDTH)
      if (displayedRef.current) rendRef.current?.resize(w, h)
      shadowRef.current?.rendition.resize(w, h)
    }
    const ro = new ResizeObserver(() => {
      window.clearTimeout(timer)
      timer = window.setTimeout(apply, 90)
    })
    ro.observe(host)
    return () => { window.clearTimeout(timer); ro.disconnect() }
  }, [])

  useEffect(() => {
    let book: EpubBookHandle | null = null
    let cancelled = false
    displayedRef.current = false
    setErr('')
    setProgress(0)
    setLabel(tRef.current('reader.loadingBook'))
    ;(async () => {
      try {
        const resp = await fetch(libraryDownloadUrl(fileId), { credentials: 'include' })
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`)
        const total = Number(resp.headers.get('content-length') ?? 0)
        let buf: ArrayBuffer
        if (resp.body && total > 0) {
          const reader = resp.body.getReader()
          const chunks: Uint8Array[] = []
          let got = 0
          for (;;) {
            const { done, value } = await reader.read()
            if (done) break
            chunks.push(value)
            got += value.byteLength
            if (!cancelled) setProgress(Math.min(99, Math.round((got / total) * 100)))
          }
          const merged = new Uint8Array(got)
          let off = 0
          for (const c of chunks) { merged.set(c, off); off += c.byteLength }
          buf = merged.buffer
        } else {
          buf = await resp.arrayBuffer()
        }
        const head = new Uint8Array(buf.slice(0, 4))
        if (buf.byteLength < 1024 || head[0] !== 0x50 || head[1] !== 0x4b) {
          throw new Error('not an epub archive')
        }
        if (cancelled || !hostRef.current) return
        bufRef.current = buf
        if (!cancelled) setProgress(null)
        book = (ePub as (d: ArrayBuffer) => unknown)(buf) as EpubBookHandle
        const host = hostRef.current
        const initW = Math.max(50, Math.floor(host.clientWidth))
        const initH = Math.max(50, Math.floor(host.clientHeight))
        sizeRef.current = { w: initW, h: initH }
        setSpread(initW >= READER_SPREAD_MIN_WIDTH)
        const rendition = book.renderTo(host, { width: initW, height: initH, flow: 'paginated', spread: 'auto', minSpreadWidth: READER_SPREAD_MIN_WIDTH })
        rendRef.current = rendition
        registerReaderThemes(rendition, prefsRef.current)
        rendition.themes.select(themeRef.current)
        rendition.on('relocated', (loc) => {
          locationRef.current = { start: loc.start.cfi, end: loc.end?.cfi ?? '', index: loc.start.index ?? -1 }
          turnWaitersRef.current.splice(0).forEach((fn) => fn())
          setAtCover((loc.start.index ?? -1) === 0)
          setLabel(tRef.current('reader.epubPosition', { pct: (Math.round((loc.start.percentage ?? 0) * 1000) / 10).toFixed(0) }))
          void saveReadingPosition(fileId, { cfi: loc.start.cfi, fraction: loc.start.percentage })
        })
        await withTimeout(book.ready, 20000)
        const positions = await getReadingPositions().catch((): Record<string, { cfi?: string }> => ({}))
        const saved = positions[fileId]
        try {
          await withTimeout(rendition.display(saved?.cfi ?? undefined), 20000)
        } catch {
          if (!saved?.cfi) throw new Error('display failed')
          await withTimeout(rendition.display(undefined), 20000)
        }
        displayedRef.current = true
        const hostNow = hostRef.current
        if (hostNow) {
          const w = Math.floor(hostNow.clientWidth)
          const h = Math.floor(hostNow.clientHeight)
          if (w >= 50 && h >= 50 && (Math.abs(w - sizeRef.current.w) > 1 || Math.abs(h - sizeRef.current.h) > 1)) {
            sizeRef.current = { w, h }
            setSpread(w >= READER_SPREAD_MIN_WIDTH)
            rendition.resize(w, h)
          }
        }
        if (!cancelled) setLabel((cur) => (cur === tRef.current('reader.loadingBook') ? tRef.current('reader.epubHint') : cur))
        // Shadow rendition of the same book, kept offscreen at the same
        // size. Before a turn it is parked on the neighbouring spread so
        // the page under the fold can be revealed during the curl.
        try {
          const stage = stageRef.current
          if (!cancelled && stage && bufRef.current) {
            const shadowHost = document.createElement('div')
            shadowHost.className = 'epub-shadow-host'
            shadowHost.style.inset = `${prefsRef.current.margin}px`
            shadowHost.setAttribute('aria-hidden', 'true')
            stage.appendChild(shadowHost)
            const shadowBook = (ePub as (d: ArrayBuffer) => unknown)(bufRef.current.slice(0)) as EpubBookHandle
            const { w: sw, h: sh } = sizeRef.current
            const shadowRendition = shadowBook.renderTo(shadowHost, { width: sw, height: sh, flow: 'paginated', spread: 'auto', minSpreadWidth: READER_SPREAD_MIN_WIDTH })
            registerReaderThemes(shadowRendition, prefsRef.current)
            shadowRendition.themes.select(themeRef.current)
            const shadow = { book: shadowBook, rendition: shadowRendition, host: shadowHost, loc: '', waiters: [] as Array<() => void> }
            shadowRendition.on('relocated', (loc) => {
              shadow.loc = loc.start.cfi
              shadow.waiters.splice(0).forEach((fn) => fn())
            })
            shadowRef.current = shadow
            await withTimeout(shadowBook.ready, 20000).catch(() => undefined)
            if (!cancelled && locationRef.current.start) {
              await withTimeout(shadowRendition.display(locationRef.current.start), 10000).catch(() => undefined)
            }
          }
        } catch {  }
      } catch {
        if (!cancelled) { setProgress(null); setErr(tRef.current('reader.epubFail')) }
      }
    })()
    return () => {
      cancelled = true; displayedRef.current = false; rendRef.current = null; book?.destroy()
      shadowRef.current?.book.destroy()
      shadowRef.current?.host.remove()
      shadowRef.current = null
      flapCacheRef.current = null
      revealCacheRef.current = null
    }
  }, [fileId, attempt])

  const turn = useCallback((dir: 1 | -1) => { if (dir === 1) rendRef.current?.next(); else rendRef.current?.prev() }, [])

  const applyCurl = (c: CurlState | null) => {
    curlRef.current = c
    setCurl(c)
    if (!c) {
      prepTokenRef.current++
      flapCacheRef.current?.node.remove()
      revealCacheRef.current?.node.remove()
      setSnap({ flap: false, reveal: false })
    }
  }

  const pageBg = () => (themeRef.current === 'dark' ? '#211d17' : '#fffdf7')

  // Build the two snapshot layers for a turn: the flap (current spread,
  // reflected across the fold at render time) and the reveal (the
  // neighbouring spread from the shadow rendition, shown under the
  // fold). Resolves false when there is no page in that direction.
  const prepareCurl = async (dir: 1 | -1): Promise<boolean> => {
    const host = hostRef.current
    const stage = stageRef.current
    if (!host || !stage) return false
    const token = ++prepTokenRef.current
    const { w, h } = sizeRef.current
    const loc = locationRef.current
    const flapKey = `${loc.start}|${w}x${h}|${themeRef.current}|${JSON.stringify(prefsRef.current)}`
    if (flapCacheRef.current?.key !== flapKey) {
      const snapShot = cloneHostSnapshot(host, host.getBoundingClientRect(), w, h, pageBg(), themeRef.current === 'dark')
      flapCacheRef.current = { key: flapKey, ...snapShot }
    }
    if (flapInnerRef.current) {
      flapInnerRef.current.appendChild(flapCacheRef.current.node)
      await flapCacheRef.current.ready
      if (token === prepTokenRef.current) setSnap((s) => ({ ...s, flap: true }))
    }
    const revealKey = `${dir}|${loc.start}|${w}x${h}|${themeRef.current}|${JSON.stringify(prefsRef.current)}`
    if (revealCacheRef.current?.key === revealKey) {
      if (revealLayerRef.current) {
        revealLayerRef.current.appendChild(revealCacheRef.current.node)
        await revealCacheRef.current.ready
        if (token === prepTokenRef.current) setSnap((s) => ({ ...s, reveal: true }))
      }
      return true
    }
    const shadow = shadowRef.current
    if (!shadow || !loc.start) return true
    try {
      const waitRelocated = () => new Promise<void>((resolve) => {
        const timer = window.setTimeout(resolve, 1500)
        shadow.waiters.push(() => { window.clearTimeout(timer); resolve() })
      })
      if (shadow.loc !== loc.start) {
        const pending = waitRelocated()
        await withTimeout(shadow.rendition.display(loc.start), 6000)
        await pending
      }
      const pending = waitRelocated()
      if (dir === 1) shadow.rendition.next(); else shadow.rendition.prev()
      await pending
      if (token !== prepTokenRef.current) return true
      if (!shadow.loc || shadow.loc === loc.start) return false
      // Give the shadow section a frame to lay out before cloning it.
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
      if (token !== prepTokenRef.current) return true
      const snapShot = cloneHostSnapshot(shadow.host, shadow.host.getBoundingClientRect(), w, h, pageBg(), themeRef.current === 'dark')
      revealCacheRef.current = { key: revealKey, ...snapShot }
      if (revealLayerRef.current) {
        revealLayerRef.current.appendChild(snapShot.node)
        await snapShot.ready
        if (token === prepTokenRef.current) setSnap((s) => ({ ...s, reveal: true }))
      }
      return true
    } catch {
      return true
    }
  }

  // Animate the fold. The reveal layer already shows the next spread
  // under the fold, so the rendition itself only turns as the sheet is
  // about to land; swapping earlier would change the page under the
  // still-visible flap.
  const animateCurlTo = (c: CurlState, toFx: number, turnPage: boolean, dur: number) => {
    const landing = (fx: number) => Math.abs(fx - toFx) <= c.w * 0.1
    let turned = false
    const doTurn = () => { if (turnPage && !turned) { turned = true; turn(c.dir) } }
    if (landing(c.fx)) doTurn()
    const fromFx = c.fx
    const fromFy = c.fy
    const t0 = performance.now()
    const step = (now: number) => {
      const k = Math.min(1, (now - t0) / dur)
      const e = k < 0.5 ? 2 * k * k : 1 - Math.pow(-2 * k + 2, 2) / 2
      const fx = fromFx + (toFx - fromFx) * e
      const fy = fromFy + (c.cy - fromFy) * e - Math.sin(k * Math.PI) * c.h * 0.03
      applyCurl({ ...c, fx, fy })
      if (landing(fx)) doTurn()
      if (k < 1) settleRef.current = requestAnimationFrame(step)
      else {
        doTurn()
        // The flap and reveal only come down once the destination
        // spread has actually relocated and painted. Removing them
        // on a fixed timer swapped in a half-laid-out page, which
        // read as old and new text overlapping for a few frames.
        const settled = turnPage
          ? Promise.race([
              new Promise<void>((resolve) => turnWaitersRef.current.push(resolve)),
              new Promise<void>((resolve) => window.setTimeout(resolve, 700)),
            ])
          : Promise.resolve()
        void settled.then(() => requestAnimationFrame(() => requestAnimationFrame(() => applyCurl(null))))
      }
    }
    settleRef.current = requestAnimationFrame(step)
  }

  const settleCurl = (turnPage: boolean) => {
    const c = curlRef.current
    if (!c) return
    if (c.reduced) {
      applyCurl(null)
      if (turnPage) turn(c.dir)
      return
    }
    animateCurlTo(c, turnPage ? (c.dir === 1 ? 0 : c.w) : c.cx, turnPage, 340)
  }

  const pageGeom = (dir: 1 | -1, w: number) => {
    if (!spreadRef.current) return { ox: 0, pw: w }
    return dir === 1 ? { ox: w / 2, pw: w / 2 } : { ox: 0, pw: w / 2 }
  }

  const animateTurn = (dir: 1 | -1) => {
    if (err || progress !== null || curlRef.current || prepBusyRef.current) return
    if (dir === -1 && locationRef.current.index === 0) return
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) { turn(dir); return }
    const { w, h } = sizeRef.current
    if (w < 50 || h < 50) { turn(dir); return }
    const cx = dir === 1 ? w : 0
    const cy = h * 0.85
    const c: CurlState = { dir, cx, cy, fx: cx, fy: cy, w, h, ...pageGeom(dir, w), reduced: false }
    // Snapshots first, animation second. Starting the curl before
    // the flap and reveal documents loaded showed blank and stale
    // frames over the page. If preparation is slow, turn plainly
    // instead of glitching.
    prepBusyRef.current = true
    void (async () => {
      const prep = prepareCurl(dir)
      const hasTarget = await Promise.race([
        prep,
        new Promise<boolean | null>((r) => window.setTimeout(() => r(null), 900)),
      ])
      prepBusyRef.current = false
      if (curlRef.current) return
      if (hasTarget === false) return
      if (hasTarget === null) { turn(dir); return }
      applyCurl(c)
      requestAnimationFrame(() => animateCurlTo(c, dir === 1 ? 0 : w, true, 640))
    })()
  }

  type PointerLike = { clientX: number; clientY: number; pointerId: number; pointerType: string; button: number }
  const hostPoint = (e: PointerLike, frame?: HTMLIFrameElement) => {
    const host = hostRef.current
    if (!host) return null
    const hr = host.getBoundingClientRect()
    let x = e.clientX - hr.left
    let y = e.clientY - hr.top
    if (frame) {
      const fr = frame.getBoundingClientRect()
      x = fr.left - hr.left + e.clientX
      y = fr.top - hr.top + e.clientY
    }
    return { x, y, w: hr.width, h: hr.height }
  }

  const pointerDown = (e: PointerLike, frame?: HTMLIFrameElement) => {
    if (err || progress !== null || curlRef.current) return
    if (e.pointerType === 'mouse' && e.button !== 0) return
    const pt = hostPoint(e, frame)
    if (!pt) return
    dragRef.current = { id: e.pointerId, startX: pt.x, startY: pt.y, dir: 0, active: false }
  }

  const pointerMove = (e: PointerLike, frame?: HTMLIFrameElement) => {
    const drag = dragRef.current
    if (!drag || drag.id !== e.pointerId) return
    const pt = hostPoint(e, frame)
    if (!pt) return
    const dx = pt.x - drag.startX
    const dy = pt.y - drag.startY
    if (!drag.active) {
      if (Math.abs(dx) < 14 || Math.abs(dx) < Math.abs(dy) * 1.15) return
      drag.active = true
      drag.dir = dx < 0 ? 1 : -1
      void prepareCurl(drag.dir).then((ok) => { drag.hasTarget = ok })
      window.getSelection()?.removeAllRanges()
      hostRef.current?.querySelectorAll('iframe').forEach((f) => {
        try { f.contentDocument?.getSelection()?.removeAllRanges(); if (f.contentDocument?.body) f.contentDocument.body.style.userSelect = 'none' } catch {  }
      })
    }
    const dir = drag.dir as 1 | -1
    const cx = dir === 1 ? pt.w : 0
    const cy = Math.max(0, Math.min(pt.h, drag.startY))
    applyCurl({
      dir, cx, cy, w: pt.w, h: pt.h, ...pageGeom(dir, pt.w),
      fx: cx + dx,
      fy: Math.max(-pt.h * 0.2, Math.min(pt.h * 1.2, cy + dy * 0.6)),
      reduced: window.matchMedia('(prefers-reduced-motion: reduce)').matches,
    })
  }

  const pointerUp = (e: PointerLike) => {
    const drag = dragRef.current
    dragRef.current = null
    if (!drag || drag.id !== e.pointerId || !drag.active) return
    hostRef.current?.querySelectorAll('iframe').forEach((f) => {
      try { if (f.contentDocument?.body) f.contentDocument.body.style.userSelect = '' } catch {  }
    })
    const c = curlRef.current
    if (!c) return
    const pastMiddle = c.dir === 1 ? c.fx < c.w / 2 : c.fx > c.w / 2
    settleCurl(pastMiddle && drag.hasTarget !== false)
  }

  const keyTurn = (e: { key: string; target: EventTarget | null; preventDefault: () => void }) => {
    const el = e.target as HTMLElement | null
    if (el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || el.isContentEditable)) return
    if (e.key === 'ArrowRight') { e.preventDefault(); animateTurn(1) }
    if (e.key === 'ArrowLeft') { e.preventDefault(); animateTurn(-1) }
  }

  const handlerRef = useRef({ pointerDown, pointerMove, pointerUp, keyTurn })
  handlerRef.current = { pointerDown, pointerMove, pointerUp, keyTurn }

  // Arrow keys must work wherever focus sits in the active reader window:
  // clicking the book focuses the epub iframe, clicking the titlebar or a
  // footer button leaves focus outside the stage, so a stage-only handler
  // silently never fired. Listen globally, gated to the focused window.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return
      if (e.metaKey || e.ctrlKey || e.altKey) return
      const el = document.activeElement as HTMLElement | null
      if (el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || el.isContentEditable)) return
      if (document.querySelector('.dialog-backdrop')) return
      const win = stageRef.current?.closest('.win')
      if (win?.classList.contains('unfocused')) return
      handlerRef.current.keyTurn(e)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  // Pointer and keyboard events inside the epub iframe never reach the
  // stage, so bind them on each section document as it appears.
  useEffect(() => {
    const host = hostRef.current
    if (!host) return
    const bind = () => {
      host.querySelectorAll('iframe').forEach((frame) => {
        const doc = frame.contentDocument
        if (!doc?.documentElement || doc.documentElement.dataset.curlBound) return
        doc.documentElement.dataset.curlBound = '1'
        doc.addEventListener('pointerdown', (e) => handlerRef.current.pointerDown(e, frame))
        doc.addEventListener('pointermove', (e) => { if (dragRef.current?.active) e.preventDefault(); handlerRef.current.pointerMove(e, frame) })
        doc.addEventListener('pointerup', (e) => handlerRef.current.pointerUp(e))
        doc.addEventListener('pointercancel', (e) => handlerRef.current.pointerUp(e))
        doc.addEventListener('keydown', (e) => handlerRef.current.keyTurn(e))
      })
    }
    bind()
    const mo = new MutationObserver(bind)
    mo.observe(host, { childList: true, subtree: true })
    const timer = window.setInterval(bind, 700)
    return () => { mo.disconnect(); window.clearInterval(timer); cancelAnimationFrame(settleRef.current) }
  }, [])


  const segBtn = (active: boolean): React.CSSProperties => ({
    flex: 1, height: 34, borderRadius: 9, cursor: 'pointer', fontSize: 13, fontWeight: 600,
    border: '1px solid var(--border)',
    background: active ? 'var(--accent)' : 'var(--surface)',
    color: active ? '#fff' : 'var(--text)',
    transition: 'background .16s ease, color .16s ease',
  })
  const panelLabel: React.CSSProperties = { display: 'block', fontSize: 12, fontWeight: 650, color: 'var(--muted)', margin: '12px 0 6px' }

  return (
    <div className="epub-reader" ref={rootRef}>
      <div ref={stageRef} className={`epub-stage${spread ? ' spread' : ''}`} tabIndex={0}
        style={{ background: theme === 'dark' ? '#211d17' : '#fffdf7' }}
        onPointerDown={(e) => { stageRef.current?.focus({ preventScroll: true }); if (!(e.target as HTMLElement).closest('button')) pointerDown(e) }}
        onPointerMove={(e) => { if (dragRef.current?.active) e.preventDefault(); pointerMove(e) }}
        onPointerUp={(e) => pointerUp(e)}
        onPointerCancel={(e) => pointerUp(e)}
        onKeyDown={(e) => keyTurn(e)}>
        <div ref={hostRef} className={`epub-host${spread && atCover ? ' cover-right' : ''}`}
          style={{ inset: prefs.margin }} />
        {progress !== null && !err && (
          <div className="epub-loading" role="status">
            <p>{t('reader.loadingBook')}{progress > 0 ? ` ${progress}%` : ''}</p>
            <div className="epub-loading-bar"><span style={{ width: `${progress}%` }} /></div>
          </div>
        )}
        {err && (
          <div className="epub-loading" role="alert">
            <p className="err">{err}</p>
            <button className="btn-primary small" onClick={() => setAttempt((a) => a + 1)}>{t('common.retry')}</button>
          </div>
        )}
        {(() => {
          const active = curl && !curl.reduced ? curl : null
          const geo = active ? curlPolygons(active) : null
          const p = active ? (active.dir === 1 ? (active.w - active.fx) / active.w : active.fx / active.w) : 0
          return (
            <>
              <div ref={revealLayerRef} className="epub-curl-layer" aria-hidden="true"
                style={{ display: active && snap.reveal ? 'block' : 'none', inset: prefs.margin, clipPath: geo ? clipPath(geo.corner) : undefined }} />
              <div className="epub-curl-layer epub-curl-flap" aria-hidden="true"
                style={{ display: active ? 'block' : 'none', inset: prefs.margin, clipPath: geo ? clipPath(geo.flap) : undefined }}>
                <div ref={flapInnerRef} className="epub-curl-flap-inner"
                  style={{ display: snap.flap ? 'block' : 'none', transform: active ? reflectionMatrix(active) : undefined }} />
                {active && !snap.flap && <div className="epub-curl-flap-fallback" />}
                {active && <div className="epub-curl-flap-shade" style={{ background: foldShade(active, theme === 'dark') }} />}
              </div>
              {active && geo && (
                <svg className="epub-curl" viewBox={`0 0 ${active.w} ${active.h}`} preserveAspectRatio="none" aria-hidden="true"
                  style={{ inset: prefs.margin, width: `calc(100% - ${prefs.margin * 2}px)`, height: `calc(100% - ${prefs.margin * 2}px)` }}>
                  <defs>
                    <linearGradient id="epub-curl-shade" gradientUnits="userSpaceOnUse" x1={active.fx} y1={active.fy} x2={active.cx} y2={active.cy}>
                      <stop offset="0%" stopColor="#000" stopOpacity="0" />
                      <stop offset="100%" stopColor="#000" stopOpacity={snap.reveal ? 0.02 + 0.06 * Math.max(0, Math.min(1, p)) : 0.14 + 0.22 * Math.max(0, Math.min(1, p))} />
                    </linearGradient>
                  </defs>
                  <polygon points={pts(geo.corner)} fill="url(#epub-curl-shade)" />
                  <polygon points={pts(geo.flap)} fill="rgba(0,0,0,.10)" transform={`translate(${active.dir === 1 ? -16 : 16} 8)`} />
                  {geo.fold && <line x1={geo.fold[0].x} y1={geo.fold[0].y} x2={geo.fold[1].x} y2={geo.fold[1].y} stroke="rgba(0,0,0,.30)" strokeWidth="2" />}
                  {geo.fold && <line x1={geo.fold[0].x} y1={geo.fold[0].y} x2={geo.fold[1].x} y2={geo.fold[1].y} stroke="rgba(255,255,255,.38)" strokeWidth="1" transform={`translate(${active.dir === 1 ? 2 : -2} 0)`} />}
                </svg>
              )}
            </>
          )
        })()}
      </div>
      {showTextPanel && (
        <div className="reader-text-panel" role="dialog" aria-label={t('reader.textSettings')}>
          <span style={{ ...panelLabel, marginTop: 0 }}>{t('reader.fontSize')}</span>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <button className="reader-nav-bottom" aria-label={t('reader.fontSmaller')}
              onClick={() => setPrefs((p) => ({ ...p, fontSize: Math.max(70, p.fontSize - 10) }))}>A−</button>
            <span style={{ flex: 1, textAlign: 'center', fontSize: 13 }}>{prefs.fontSize}%</span>
            <button className="reader-nav-bottom" aria-label={t('reader.fontLarger')}
              onClick={() => setPrefs((p) => ({ ...p, fontSize: Math.min(160, p.fontSize + 10) }))}>A+</button>
          </div>
          <span style={panelLabel}>{t('reader.fontFamily')}</span>
          <div style={{ display: 'flex', gap: 8 }}>
            <button style={{ ...segBtn(prefs.font === 'serif'), fontFamily: READER_FONTS.serif }}
              onClick={() => setPrefs((p) => ({ ...p, font: 'serif' }))}>{t('reader.fontSerif')}</button>
            <button style={{ ...segBtn(prefs.font === 'sans'), fontFamily: READER_FONTS.sans }}
              onClick={() => setPrefs((p) => ({ ...p, font: 'sans' }))}>{t('reader.fontSans')}</button>
          </div>
          <span style={panelLabel}>{t('reader.lineSpacing')}: {prefs.lineHeight.toFixed(1)}</span>
          <input type="range" min={1.3} max={2.1} step={0.1} value={prefs.lineHeight} style={{ width: '100%' }}
            aria-label={t('reader.lineSpacing')}
            onChange={(e) => setPrefs((p) => ({ ...p, lineHeight: Number(e.target.value) }))} />
          <span style={panelLabel}>{t('reader.pageMargin')}: {prefs.margin}px</span>
          <input type="range" min={0} max={72} step={4} value={prefs.margin} style={{ width: '100%' }}
            aria-label={t('reader.pageMargin')}
            onChange={(e) => setPrefs((p) => ({ ...p, margin: Number(e.target.value) }))} />
          <span style={panelLabel}>{t('reader.theme')}</span>
          <div style={{ display: 'flex', gap: 8 }}>
            <button style={segBtn(theme === 'light')} onClick={() => setTheme('light')}>{t('reader.themeLight')}</button>
            <button style={segBtn(theme === 'dark')} onClick={() => setTheme('dark')}>{t('reader.themeDark')}</button>
          </div>
        </div>
      )}
      <div className="epub-footer">
        <button className="reader-nav-bottom" aria-label={t('reader.textSettings')} title={t('reader.textSettings')}
          aria-expanded={showTextPanel} onClick={() => setShowTextPanel((v) => !v)}>
          <span style={{ fontWeight: 700, fontSize: 14 }}>Aa</span>
        </button>
        <button className="reader-nav-bottom" aria-label={t('reader.prev')} title={t('reader.prev')}
          onClick={() => animateTurn(-1)}>
          <Icon name="chevron-left" size={18} />
        </button>
        <span className="epub-footer-label">{err ? t('reader.epubFail') : label}</span>
        <button className="reader-nav-bottom" aria-label={t('reader.next')} title={t('reader.next')}
          onClick={() => animateTurn(1)}>
          <Icon name="chevron-right" size={18} />
        </button>
        <button className="reader-nav-bottom"
          aria-label={t(isFullscreen ? 'reader.exitFullscreen' : 'reader.fullscreen')}
          title={t(isFullscreen ? 'reader.exitFullscreen' : 'reader.fullscreen')}
          onClick={() => void toggleFullscreen()}>
          <Icon name="maximize" size={16} />
        </button>
      </div>
    </div>
  )
}
