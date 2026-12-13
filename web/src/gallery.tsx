import { useEffect, useState } from 'react'
import { libraryDownloadUrl, listLibrary, type LibraryEntry } from './api'
import { useShell } from './wm'
import { useT } from './i18n'

export function GalleryApp() {
  const { t } = useT()
  const { openApp } = useShell()
  const [media, setMedia] = useState<LibraryEntry[]>([])
  const [err, setErr] = useState('')

  useEffect(() => {
    let alive = true
    const load = async () => {
      try {
        const list = await listLibrary(200, 'gallery')
        if (alive) {
          setMedia(list.filter((e) => !e.deleted_at && (e.mime_type.startsWith('image/') || e.mime_type.startsWith('video/'))))
        }
      } catch (ex) {
        if (alive) setErr(ex instanceof Error ? ex.message : t('gallery.loadFail'))
      }
    }
    void load()
    // Gallery is a view over Library files: a delete/restore/purge in
    // the Library or Trash windows changes what belongs here.
    const on = () => void load()
    window.addEventListener('chiron-library-changed', on)
    return () => {
      alive = false
      window.removeEventListener('chiron-library-changed', on)
    }
  }, [])

  if (err) return <div className="app-pad"><p className="err">{err}</p></div>
  return (
    <div style={{ padding: 14, overflowY: 'auto', height: '100%' }}>
      {media.length === 0 && (
        <p style={{ color: 'var(--muted)', fontSize: 14, lineHeight: 1.6 }}>
          {t('gallery.empty')}
        </p>
      )}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(130px, 1fr))', gap: 10 }}>
        {media.map((e) => (
          <button key={e.id} onClick={() => openApp('reader', e.id, e.filename)}
            style={{ border: '1px solid var(--border)', borderRadius: 12, overflow: 'hidden', padding: 0, background: 'var(--surface2)', cursor: 'pointer', aspectRatio: '1' }}>
            {e.mime_type.startsWith('image/') ? (
              <img src={libraryDownloadUrl(e.id)} alt={e.filename} style={{ width: '100%', height: '100%', objectFit: 'cover', display: 'block' }} loading="lazy" />
            ) : (
              <video src={libraryDownloadUrl(e.id)} style={{ width: '100%', height: '100%', objectFit: 'cover', display: 'block' }} preload="metadata" muted />
            )}
          </button>
        ))}
      </div>
    </div>
  )
}
