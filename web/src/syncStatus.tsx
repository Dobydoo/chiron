import { useCallback, useEffect, useState } from 'react'
import { getSyncStatus, syncNow, type SyncStatus } from './api'
import { useT } from './i18n'

// Desktop connect-mode replica status: hidden entirely when this
// instance is not an offline replica (normal server / full local).
export function SyncStatusPill() {
  const { t } = useT()
  const [st, setSt] = useState<SyncStatus | null>(null)
  const [busy, setBusy] = useState(false)

  const refresh = useCallback(async () => {
    setSt(await getSyncStatus())
  }, [])

  useEffect(() => {
    void refresh()
    const id = window.setInterval(() => void refresh(), 15000)
    return () => window.clearInterval(id)
  }, [refresh])

  if (!st?.configured) return null
  const offline = st.state === 'offline'
  const conflicts = st.conflicts?.length ?? 0
  const label = offline
    ? t('sync.offline', { n: st.pending })
    : st.pending > 0
      ? t('sync.pending', { n: st.pending })
      : t('sync.synced')
  const title = [
    st.server ?? '',
    conflicts ? t('sync.conflicts', { n: conflicts }) : '',
    t('sync.now'),
  ].filter(Boolean).join(' · ')

  return (
    <button
      type="button"
      title={title}
      aria-label={`${label}. ${title}`}
      disabled={busy}
      onClick={() => {
        setBusy(true)
        void syncNow().then(setSt).catch(() => refresh()).finally(() => setBusy(false))
      }}
      style={{
        alignSelf: 'center', border: 'none', background: 'none', cursor: 'pointer',
        padding: '2px 8px', borderRadius: 999, font: 'inherit',
        fontSize: 'calc(var(--font-base) * 0.7931)', color: offline ? 'var(--danger, #c0392b)' : 'var(--muted)',
        display: 'inline-flex', alignItems: 'center', gap: 6,
        transition: 'color 0.15s ease, background-color 0.15s ease',
      }}
    >
      <span aria-hidden="true" style={{
        width: 7, height: 7, borderRadius: 999, flexShrink: 0,
        background: offline ? 'var(--danger, #c0392b)' : '#3d9970',
        transition: 'background-color 0.3s ease',
      }} />
      {busy ? t('sync.syncing') : label}
      {conflicts > 0 && <span aria-hidden="true">⚠ {conflicts}</span>}
    </button>
  )
}
