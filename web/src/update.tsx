import { useCallback, useEffect, useState } from 'react'
import { applyUpdate, backupDataNow, checkUpdate, updateStatus, type UpdateInfo } from './api'
import { useT } from './i18n'
import { Dialog } from './ui'
import { APP_BUILD_HASH, APP_VERSION, APP_VERSION_LABEL } from './version'

export function UpdatePanel() {
  const { t } = useT()
  const [info, setInfo] = useState<UpdateInfo | null>(null)
  const [busy, setBusy] = useState<'check' | 'backup' | 'apply' | null>(null)
  const [err, setErr] = useState('')
  const [confirm, setConfirm] = useState(false)
  const [dockerCmds, setDockerCmds] = useState<string[]>([])
  const [restartLater, setRestartLater] = useState(false)
  const [now, setNow] = useState(Date.now())
  const check = useCallback(async () => {
    setBusy('check'); setErr('')
    try { setInfo(await checkUpdate(APP_VERSION, APP_BUILD_HASH)) }
    catch { setErr(t('update.checkFail')) }
    finally { setBusy(null) }
  }, [t])
  useEffect(() => { void check() }, [check])
  useEffect(() => {
    if (!info?.state.running) return
    const id = window.setInterval(async () => {
      try {
        const st = await updateStatus()
        setInfo((prev) => prev ? { ...prev, state: st.state, last_backup: st.last_backup } : prev)
        if (!st.state.running) void check()
      } catch {  }
    }, 700)
    return () => window.clearInterval(id)
  }, [info?.state.running, check])
  useEffect(() => {
    if (!info?.state.running) return
    const id = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(id)
  }, [info?.state.running])
  const restartApp = async () => {
    const tauri = (window as unknown as { __TAURI__?: { core?: { invoke?: (cmd: string) => Promise<unknown> } } }).__TAURI__
    try {
      if (tauri?.core?.invoke) { await tauri.core.invoke('restart_app'); return }
    } catch {  }
    window.location.reload()
  }
  const backup = async () => {
    setBusy('backup'); setErr('')
    try {
      const r = await backupDataNow()
      const a = document.createElement('a')
      a.href = r.download; a.download = r.backup.name; a.click()
      setInfo((prev) => prev ? { ...prev, last_backup: r.backup } : prev)
    } catch { setErr(t('update.backupFail')) }
    finally { setBusy(null) }
  }
  const apply = async () => {
    setConfirm(false); setBusy('apply'); setErr('')
    try {
      const r = await applyUpdate()
      if (r.manual && r.commands) setDockerCmds(r.commands)
      else setInfo((prev) => prev ? { ...prev, state: { running: true, step: 'check', progress: 2, error: '', error_code: '', done: false } } : prev)
    } catch { setErr(t('update.fail')) }
    finally { setBusy(null) }
  }
  const fmtBytes = (n: number) => n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : n >= 1024 ? `${(n / 1024).toFixed(0)} KB` : `${n} B`
  const fmtEta = (eta?: number | null) => eta == null ? '…' : eta >= 60 ? `${Math.floor(eta / 60)}m ${eta % 60}s` : `${eta}s`
  const stepLabel = (step: string) => {
    const known = ['check', 'prepare', 'backup', 'download', 'cached', 'verify', 'install', 'launch', 'extract', 'dependencies', 'restart', 'rollback'] as const
    const key = known.find((k) => k === step)
    return key ? t(`update.step.${key}` as const) : t('update.step.prepare')
  }
  const fmtDate = (iso: string) => new Intl.DateTimeFormat(undefined,
    { day: 'numeric', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit' }).format(new Date(iso))
  return (
    <>
      {info?.update_available && (
        <p className="ok-msg" role="status">
          {info.update_kind === 'version' ? t('update.availableVersion') : t('update.availableRebuild')}
          {': '}{info.latest.version}{info.latest.build ? ` (${info.latest.build})` : ''}
        </p>
      )}
      {info?.update_available && APP_BUILD_HASH && info.latest.build && APP_BUILD_HASH !== info.latest.build && (
        <p className="desc">{t('update.buildChange', { from: APP_BUILD_HASH, to: info.latest.build })}</p>
      )}
      {info && !info.update_available && <p className="desc">{t('update.upToDate')}</p>}
      <div className="kv-row"><span className="k">{t('update.current')}</span>
        <span className="v">{APP_VERSION}{APP_BUILD_HASH ? ` (${APP_BUILD_HASH})` : ''}</span></div>
      {info && (
        <div className="kv-row"><span className="k">{t('update.latest')}</span>
          <span className="v">{info.latest.version}{info.latest.build ? ` (${info.latest.build})` : ''}</span></div>
      )}
      {info?.latest.changelog_version && (
        <details className="update-log"><summary>{t('update.changelogVersion')} {info.latest.version}</summary>
          <pre>{info.latest.changelog_version}</pre></details>
      )}
      {info && info.latest.changelog_commits.length > 0 && (
        <details className="update-log" open={info.update_kind === 'rebuild'}>
          <summary>{info.update_available
            ? t('update.changelogRebuild') : t('update.installedBuildCommit')}</summary>
          <ul className="update-commits">
            {info.latest.changelog_commits.map((c) => (
              <li key={c.sha}>
                <code>{c.sha}</code>
                {c.url
                  ? <a href={c.url} target="_blank" rel="noreferrer">{c.title}</a>
                  : <span>{c.title}</span>}
              </li>
            ))}
          </ul>
        </details>
      )}
      <p className="desc">{info?.last_backup
        ? t('update.lastBackup', { when: fmtDate(info.last_backup.at) })
        : t('update.neverBackup')}</p>
      {info?.pending_not_installed && !info.state.running && (
        <p className="err" role="alert">{t('update.notInstalled')}</p>
      )}
      {info?.state.running && (
        <div className="update-progress" role="status" aria-live="polite">
          <div className="update-bar"><span style={{ width: `${info.state.progress}%` }} /></div>
          <p className="desc update-step-line">
            <span className="update-spinner" aria-hidden="true" />
            <span>{stepLabel(info.state.step)} ({info.state.progress}%)</span>
          </p>
          {!!info.state.total && (
            <p className="desc">{t('update.downloadedOf', { done: fmtBytes(info.state.downloaded || 0), total: fmtBytes(info.state.total) })}
              {!!info.state.speed && <> · {t('update.speedEta', { speed: fmtBytes(info.state.speed), eta: fmtEta(info.state.eta) })}</>}
            </p>
          )}
          {info.state.cached && <p className="desc">{t('update.cachedNote')}</p>}
          {info.state.started_at && (
            <p className="desc">{t('update.elapsed', { s: Math.max(0, Math.floor((now - new Date(info.state.started_at).getTime()) / 1000)) })}</p>
          )}
        </div>
      )}
      {info?.state.done && !info.state.error && info.state.installer_opened && (
        <p className="desc" role="status">{t('update.installerOpened')}</p>
      )}
      {info?.state.done && !info.state.error && !info.state.installer_opened && (
        <p className="ok-msg">{t('update.done')}</p>
      )}
      {info?.state.error && <p className="err">{t('update.fail')} {info.state.error_code === 'permission' ? t('update.err.permission') : info.state.error_code === 'network' ? t('update.err.network') : info.state.error_code === 'checksum' ? t('update.err.checksum') : info.state.error_code === 'missing' ? t('update.err.missing') : info.state.error_code === 'cancelled' ? t('update.err.cancelled') : info.state.error_code === 'install' ? t('update.err.install') : t('update.err.generic')}</p>}
      {dockerCmds.length > 0 && (
        <><p className="desc">{t('update.dockerNote')}</p>
        <pre className="update-cmds">{dockerCmds.join('\n')}</pre></>
      )}
      {err && <p className="err">{err}</p>}
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 10 }}>
        <button type="button" className="btn-ghost" disabled={busy !== null || !!info?.state.running}
          onClick={() => void check()}>
          {busy === 'check' ? t('update.checking') : t('update.check')}
        </button>
        <button type="button" className="btn-ghost" disabled={busy !== null || !!info?.state.running}
          onClick={() => void backup()}>
          {busy === 'backup' ? t('update.backupRunning') : t('update.backup')}
        </button>
        {info?.update_available && (
          <button type="button" className="btn-primary" style={{ width: 'auto', padding: '0 22px' }}
            disabled={busy !== null || info.state.running}
            onClick={() => setConfirm(true)}>
            {info.state.error ? t('update.retry') : info.pending_not_installed ? t('update.installFromCache') : t('update.apply')}
          </button>
        )}
      </div>
      {info?.state.done && info.state.restart_ready && !restartLater && (
        <Dialog title={t('update.restartTitle')}
          confirmLabel={info.mode === 'desktop' ? t('update.restartNow') : t('update.reloadNow')}
          cancelLabel={t('update.later')}
          onConfirm={() => void restartApp()} onCancel={() => setRestartLater(true)}>
          <p className="desc">{t('update.restartBody')}</p>
        </Dialog>
      )}
      {confirm && (
        <Dialog title={t('update.confirmTitle')} confirmLabel={t('update.apply')}
          onConfirm={() => void apply()} onCancel={() => setConfirm(false)}>
          <p className="desc">{t('update.confirmBody')}</p>
        </Dialog>
      )}
    </>
  )
}

export function UpdateDialog({ isAdmin, onClose }: { isAdmin: boolean; onClose: () => void }) {
  const { t } = useT()
  return (
    <Dialog title={t('update.title')} wide hideCancel confirmLabel={t('common.close')}
      onConfirm={onClose} onCancel={onClose}>
      {isAdmin ? <UpdatePanel /> : (
        <>
          <div className="kv-row"><span className="k">{t('update.current')}</span>
            <span className="v">{APP_VERSION_LABEL}</span></div>
          <p className="desc">{t('update.adminOnly')}</p>
        </>
      )}
    </Dialog>
  )
}
