

import { applyTheme, applyUiPrefs, parseUiPrefs, storedTheme, storedUiPrefs } from './ui'
import { applyLang, storedLang } from './i18n'
import { getServerAppearance, putServerAppearance, type ServerAppearance } from './api'

let currentUser = ''
let applyingRemote = false
let listenersAttached = false
let pushTimer: ReturnType<typeof setTimeout> | undefined
let lastSentJson = ''

function snapshot(user: string): ServerAppearance {
  return { theme: storedTheme(), lang: storedLang(user), ui: storedUiPrefs(user) }
}

async function flushPush(): Promise<void> {
  const user = currentUser
  if (!user) return
  const snap = snapshot(user)
  const j = JSON.stringify(snap)
  if (j === lastSentJson) return
  try {
    await putServerAppearance(snap)
    if (currentUser === user) lastSentJson = j
  } catch {  }
}

function schedulePush(): void {
  if (!currentUser || applyingRemote) return
  if (pushTimer) clearTimeout(pushTimer)
  pushTimer = setTimeout(() => { void flushPush() }, 700)
}

function attachListeners(): void {
  if (listenersAttached) return
  listenersAttached = true
  window.addEventListener('chiron-ui', schedulePush)
  window.addEventListener('chiron-theme', schedulePush)
  window.addEventListener('chiron-lang', schedulePush)
}

export async function initAppearanceSync(username: string): Promise<void> {
  if (!username) return
  const switchingUser = currentUser !== username
  currentUser = username
  if (switchingUser) lastSentJson = ''
  attachListeners()
  const before = JSON.stringify(snapshot(username))
  let remote: ServerAppearance | null
  try {
    remote = await getServerAppearance()
  } catch {
    return
  }
  if (currentUser !== username) return

  if (JSON.stringify(snapshot(username)) !== before) {
    lastSentJson = ''
    void flushPush()
    return
  }
  if (remote && (remote.theme || remote.lang || remote.ui)) {

    const healedOpacity = remote.ui
      ? parseUiPrefs(JSON.stringify(remote.ui)).uiOpacity
      : null
    const opacityChanged = remote.ui !== undefined && healedOpacity !== null
      && healedOpacity !== remote.ui.uiOpacity
    applyingRemote = true
    try {
      if (remote.ui) {
        applyUiPrefs(
          { ...storedUiPrefs(username), ...remote.ui,
            ...(healedOpacity !== null ? { uiOpacity: healedOpacity, opacityV2: true } : {}) },
          username,
        )
      }
      if (remote.theme) applyTheme(remote.theme)
      if (remote.lang) applyLang(remote.lang, username)
    } finally {
      applyingRemote = false
    }
    if (opacityChanged) {

      lastSentJson = ''
      void flushPush()
    } else {
      lastSentJson = JSON.stringify(snapshot(username))
    }
  } else {

    lastSentJson = ''
    await flushPush()
  }
}
