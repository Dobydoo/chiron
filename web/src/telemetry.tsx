// Shared telemetry copy + switch, used verbatim by the setup wizard
// step and Settings > About so the explanation can never drift
// between the two places where the admin decides. The wizard
// checkbox starts checked and can be unchecked; existing installs
// stay off until an admin switches telemetry on in Settings.
import { Icon } from './icons'
import { useT } from './i18n'

export function TelemetryExplainer() {
  const { t } = useT()
  return (
    <div className="telemetry-explain">
      <p className="telemetry-intro">{t('telemetry.intro')}</p>
      <div className="telemetry-cols">
        <div className="telemetry-col">
          <h3>
            <Icon name="send" size={14} /> {t('telemetry.sentTitle')}
          </h3>
          <ul>
            <li>{t('telemetry.sent1')}</li>
            <li>{t('telemetry.sent2')}</li>
            <li>{t('telemetry.sent3')}</li>
            <li>{t('telemetry.sent4')}</li>
          </ul>
          <p className="telemetry-freq">{t('telemetry.frequency')}</p>
        </div>
        <div className="telemetry-col">
          <h3>
            <Icon name="shield-check" size={14} /> {t('telemetry.notSentTitle')}
          </h3>
          <p>{t('telemetry.notSent')}</p>
        </div>
      </div>
    </div>
  )
}

export function TelemetryToggle({
  enabled,
  busy,
  onChange,
}: {
  enabled: boolean
  busy?: boolean
  onChange: (next: boolean) => void
}) {
  const { t } = useT()
  return (
    <div className="telemetry-toggle-row">
      <span className="telemetry-toggle-label" id="telemetry-toggle-label">
        {t('telemetry.toggle')}
      </span>
      <button
        type="button"
        role="switch"
        aria-checked={enabled}
        aria-labelledby="telemetry-toggle-label"
        className="switch telemetry-switch"
        disabled={busy}
        onClick={() => onChange(!enabled)}
      />
    </div>
  )
}
