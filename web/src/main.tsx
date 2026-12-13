import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import App from './App.tsx'
import { AppErrorBoundary } from './boundary'
import { installChunkRecovery } from './chunkRecovery'
import { applyUiPrefs, storedTheme, storedUiPrefs } from './ui'
import chironIconUrl from './assets/chiron-icon.png'

const favicon = document.querySelector<HTMLLinkElement>('link[rel="icon"]')
  ?? document.createElement('link')
favicon.rel = 'icon'
favicon.type = 'image/png'
favicon.href = chironIconUrl
if (!favicon.isConnected) document.head.appendChild(favicon)

document.documentElement.dataset.theme = storedTheme()

applyUiPrefs(storedUiPrefs())

installChunkRecovery()

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <AppErrorBoundary variant="screen">
      <App />
    </AppErrorBoundary>
  </StrictMode>,
)
