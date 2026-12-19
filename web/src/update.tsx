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
    }, 2000)
    return () => window.clearInterval(id)
  }, [info?.state.running, check])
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
      {info?.state.running && (
        <div className="update-progress" role="status">
          <div className="update-bar"><span style={{ width: `${info.state.progress}%` }} /></div>
          <p className="desc">{t('update.step', { step: info.state.step, pct: info.state.progress })}</p>
        </div>
      )}
      {info?.state.done && !info.state.error && <p className="ok-msg">{t('update.done')}</p>}
      {info?.state.error && <p className="err">{t('update.fail')} {info.state.error_code === 'permission' ? t('update.err.permission') : info.state.error_code === 'network' ? t('update.err.network') : info.state.error_code === 'checksum' ? t('update.err.checksum') : info.state.error_code === 'missing' ? t('update.err.missing') : t('update.err.generic')}</p>}
      {dockerCmds.length > 0 && (
        <><p className="desc">{t('update.dockerNote')}</p>
        <pre className="update-cmds">{dockerCmds.join('\n')}</pre></>
      )}
      {err && <p className="err">{err}</p>}
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 10 }}>
        <button type="button" className="btn-ghost" disabled={busy !== null}
          onClick={() => void check()}>
          {busy === 'check' ? t('update.checking') : t('update.check')}
        </button>
        <button type="button" className="btn-ghost" disabled={busy !== null}
          onClick={() => void backup()}>
          {busy === 'backup' ? t('update.backupRunning') : t('update.backup')}
        </button>
        {info?.update_available && (
          <button type="button" className="btn-primary" style={{ width: 'auto', padding: '0 22px' }}
            disabled={busy !== null || info.state.running}
            onClick={() => setConfirm(true)}>
            {t('update.apply')}
          </button>
        )}
      </div>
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
