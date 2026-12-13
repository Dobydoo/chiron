import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import App from './App.tsx'
import { AppErrorBoundary } from './boundary'
import { installChunkRecovery } from './chunkRecovery'
import { applyUiPrefs, storedTheme, storedUiPrefs } from './ui'
import chironIconUrl from './assets/chiron-icon.png'

// The backend only serves "/" and "/assets/*", so a favicon file in the
// dist root would 404; point the icon link at the bundled asset instead.
const favicon = document.querySelector<HTMLLinkElement>('link[rel="icon"]')
  ?? document.createElement('link')
favicon.rel = 'icon'
favicon.type = 'image/png'
favicon.href = chironIconUrl
if (!favicon.isConnected) document.head.appendChild(favicon)

// Apply the stored theme before first paint so there is no light flash
// for dark-mode users.
document.documentElement.dataset.theme = storedTheme()
// Same for the UI size / font variables (device-level mirror; the
// per-user value re-applies once the shell knows the username).
applyUiPrefs(storedUiPrefs())

installChunkRecovery()

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <AppErrorBoundary variant="screen">
      <App />
    </AppErrorBoundary>
  </StrictMode>,
)
