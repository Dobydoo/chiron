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
  const sheetRef = useRef<HTMLDivElement>(null)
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
        if (saved && saved >= 1 && saved <= pdf.numPages) setPage(saved % 2 === 0 ? saved - 1 : saved)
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
      setSpread(el.clientWidth >= 660)
      setStage({ w: el.clientWidth, h: el.clientHeight })
    }
    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    return () => ro.disconnect()
  }, [doc])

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
      if (spread) await renderPage(page + 1)
      await renderPage(page + 2)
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

  const flip = useCallback(async (dir: 1 | -1) => {
    if (!doc || flipping) return
    const step = spread ? 2 : 1
    const target = page + dir * step
    if (target < 1 || target > numPages) return
    const sheet = sheetRef.current
    if (!sheet) { setPage(target); return }

    const front = dir === 1 ? await renderPage(spread ? page + 1 : page) : await renderPage(page)
    const back = dir === 1 ? await renderPage(target) : await renderPage(spread ? target + 1 : target)
    if (spread && dir === 1) await renderPage(target + 1)
    if (spread && dir === -1) await renderPage(target)
    const frontEl = sheet.children[0] as HTMLElement
    const backEl = sheet.children[1] as HTMLElement
    frontEl.style.backgroundImage = `url(${front})`
    backEl.style.backgroundImage = `url(${back})`
    sheet.style.display = 'block'

    const g = geometryRef.current
    if (spread) {
      sheet.style.left = `${dir === 1 ? g.leftW : 0}px`
      sheet.style.width = `${dir === 1 ? g.rightW : g.leftW}px`
    } else {
      sheet.style.left = '0px'; sheet.style.width = `${g.leftW}px`
    }
    sheet.style.transformOrigin = dir === 1 ? 'left center' : 'right center'
    setFlipping(true)

    setPage(target)
    const anim = sheet.animate(
      [{ transform: 'rotateY(0deg)' }, { transform: `rotateY(${dir === 1 ? -180 : 180}deg)` }],
      { duration: 560, easing: 'cubic-bezier(.3,.65,.3,1)', fill: 'forwards' },
    )
    await anim.finished.catch(() => undefined)
    sheet.style.display = 'none'
    sheet.style.transform = ''
    setFlipping(false)
  }, [doc, flipping, page, spread, numPages, renderPage])

  if (err) return <div className="app-pad"><p className="err">{err}</p></div>
  if (!doc) return <div className="app-pad"><p>{t('reader.loadingBook')}</p></div>

  const left = img(page)
  const right = spread ? img(page + 1) : ''

  const PAD_X = 10, PAD_Y = 14
  const availW = Math.max(0, stage.w - PAD_X * 2)
  const availH = Math.max(0, stage.h - PAD_Y * 2)
  const aL = aspectsRef.current.get(page) ?? pageAspect
  const aR = spread ? (aspectsRef.current.get(page + 1) ?? pageAspect) : 0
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
      <div ref={wrapRef} style={{ flex: 1, position: 'relative', overflow: 'hidden' }}
        tabIndex={0}
        onKeyDown={(e) => { if (e.key === 'ArrowRight') void flip(1); if (e.key === 'ArrowLeft') void flip(-1) }}>
        <div style={{ position: 'absolute', inset: 0, display: 'flex', justifyContent: 'center', alignItems: 'center', padding: `${PAD_Y}px ${PAD_X}px` }}>
          {measured && (
            <div style={{ display: 'flex', position: 'relative', perspective: 2000, width: leftW + rightW, height: pageH, flex: 'none', boxShadow: '0 10px 34px rgba(28,25,16,0.28)', background: '#fff' }}>
              <div style={{ width: leftW, height: pageH, flex: 'none', background: '#fff' }}>
                {left && <img src={left} alt={t('reader.pageAlt', { n: page })} style={{ width: '100%', height: '100%', objectFit: 'contain', display: 'block', background: '#fff' }} draggable={false} />}
              </div>
              {spread && (
                <div style={{ width: rightW, height: pageH, flex: 'none', background: '#fff', borderLeft: '1px solid rgba(0,0,0,0.07)' }}>
                  {right && <img src={right} alt={t('reader.pageAlt', { n: page + 1 })} style={{ width: '100%', height: '100%', objectFit: 'contain', display: 'block', background: '#fff' }} draggable={false} />}
                </div>
              )}
              {

}
              <div ref={sheetRef} style={{ display: 'none', position: 'absolute', top: 0, bottom: 0, transformStyle: 'preserve-3d', zIndex: 5, pointerEvents: 'none' }}>
                <div style={{ position: 'absolute', inset: 0, backgroundSize: 'contain', backgroundRepeat: 'no-repeat', backgroundPosition: 'center', backgroundColor: '#fff', backfaceVisibility: 'hidden' }} />
                <div style={{ position: 'absolute', inset: 0, backgroundSize: 'contain', backgroundRepeat: 'no-repeat', backgroundPosition: 'center', backgroundColor: '#fff', backfaceVisibility: 'hidden', transform: 'rotateY(180deg)' }} />
              </div>
            </div>
          )}
        </div>
        {}
        <button className="reader-nav reader-nav-prev" aria-label={t('reader.prev')} title={t('reader.prev')}
          onClick={() => void flip(-1)} disabled={page <= 1 || flipping}>
          <Icon name="chevron-left" size={22} />
        </button>
        <button className="reader-nav reader-nav-next" aria-label={t('reader.next')} title={t('reader.next')}
          onClick={() => void flip(1)} disabled={page + (spread ? 2 : 1) > numPages || flipping}>
          <Icon name="chevron-right" size={22} />
        </button>
      </div>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '8px 14px', borderTop: '1px solid var(--border)', background: 'var(--titlebar)' }}>
        <button className="btn-ghost" style={{ height: 32 }} onClick={() => setSigning(true)}>
          <Icon name="square-pen" size={15} />{t('sign.open')}
        </button>
        <span style={{ flex: 1, textAlign: 'center', fontSize: 13, color: 'var(--muted)' }}>
          {t('reader.pageOf', { label: spread && page + 1 <= numPages ? `${page}–${page + 1}` : String(page), total: numPages })}
        </span>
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
  on: (event: string, cb: (loc: { start: { cfi: string; percentage: number } }) => void) => void
  themes: {
    register: (name: string, rules: Record<string, Record<string, string>>) => void
    select: (name: string) => void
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

function EpubBook({ fileId }: { fileId: string }) {
  const { t } = useT()
  const [theme] = useTheme()
  const tRef = useRef(t)
  tRef.current = t
  const themeRef = useRef(theme)
  themeRef.current = theme
  const hostRef = useRef<HTMLDivElement>(null)
  const rendRef = useRef<EpubRendition | null>(null)
  const [err, setErr] = useState('')
  const [attempt, setAttempt] = useState(0)
  const [progress, setProgress] = useState<number | null>(0)
  const [label, setLabel] = useState(() => translate(activeLang(), 'reader.loadingBook'))
  const touchX = useRef<number | null>(null)

  useEffect(() => {
    rendRef.current?.themes.select(theme)
  }, [theme])

  useEffect(() => {
    let book: EpubBookHandle | null = null
    let cancelled = false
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
        if (!cancelled) setProgress(null)
        book = (ePub as (d: ArrayBuffer) => unknown)(buf) as EpubBookHandle
        const rendition = book.renderTo(hostRef.current, { width: '100%', height: '100%', flow: 'paginated' })
        rendRef.current = rendition
        rendition.themes.register('dark', {
          body: { background: '#211d17 !important', color: '#ece5d8 !important' },
          a: { color: '#e0a458 !important' },
        })
        rendition.themes.register('light', {
          body: { background: '#fffdf7 !important', color: '#26221c !important' },
        })
        rendition.themes.select(themeRef.current)
        rendition.on('relocated', (loc) => {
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
        if (!cancelled) setLabel((cur) => (cur === tRef.current('reader.loadingBook') ? tRef.current('reader.epubHint') : cur))
      } catch {
        if (!cancelled) { setProgress(null); setErr(tRef.current('reader.epubFail')) }
      }
    })()
    return () => { cancelled = true; rendRef.current = null; book?.destroy() }
  }, [fileId, attempt])

  const turn = (dir: 1 | -1) => { if (dir === 1) rendRef.current?.next(); else rendRef.current?.prev() }

  return (
    <div className="epub-reader">
      <div className="epub-stage"
        onTouchStart={(e) => { touchX.current = e.touches[0].clientX }}
        onTouchEnd={(e) => {
          if (touchX.current === null) return
          const dx = e.changedTouches[0].clientX - touchX.current
          if (Math.abs(dx) > 48) turn(dx < 0 ? 1 : -1)
          touchX.current = null
        }}>
        <div ref={hostRef} className="epub-host" />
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
        <button className="reader-nav reader-nav-prev" aria-label={t('reader.prev')} title={t('reader.prev')}
          onClick={() => turn(-1)}>
          <Icon name="chevron-left" size={22} />
        </button>
        <button className="reader-nav reader-nav-next" aria-label={t('reader.next')} title={t('reader.next')}
          onClick={() => turn(1)}>
          <Icon name="chevron-right" size={22} />
        </button>
      </div>
      <div className="epub-footer">{err ? t('reader.epubFail') : label}</div>
    </div>
  )
}
