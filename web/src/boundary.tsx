import { Component, type ReactNode } from 'react'
import { Icon } from './icons'
import { tr } from './i18n'

type Props = { children: ReactNode; variant?: 'window' | 'screen' }
type State = { error: Error | null }

export class AppErrorBoundary extends Component<Props, State> {
  state: State = { error: null }

  static getDerivedStateFromError(error: Error): State {
    return { error }
  }

  componentDidCatch(error: Error): void {
    console.error('[chiron] error boundary caught', error)
  }

  render(): ReactNode {
    if (!this.state.error) return this.props.children
    return (
      <div className={`app-error${this.props.variant === 'screen' ? ' screen' : ''}`} role="alert">
        <div className="app-error-card">
          <span className="app-error-icon"><Icon name="refresh-cw" size={22} /></span>
          <h3 className="app-error-title">{tr('appError.title')}</h3>
          <p className="app-error-body">{tr('appError.body')}</p>
          <button type="button" className="btn primary" onClick={() => this.setState({ error: null })}>
            {tr('common.retry')}
          </button>
          <button type="button" className="btn-ghost small" onClick={() => window.location.reload()}>
            {tr('appError.reload')}
          </button>
        </div>
      </div>
    )
  }
}
