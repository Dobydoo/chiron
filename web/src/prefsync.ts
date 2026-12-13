// Server sync for the display (appearance) preferences.
//
// Storage model: localStorage stays the fast cache — main.tsx applies
// it before first paint so there is no theme flash — and the server
// copy (per-user preferences.json, see api.ts getServerAppearance) is
// the durable home that follows the account across devices. This
// module is the bridge between the two:
//
// - Once the shell knows the username, initAppearanceSync() fetches
//   the server copy and reconciles: server values win and are applied
//   through the normal apply* helpers (which refresh the local cache
//   and notify every hook). An account with no server copy yet adopts
//   this device's current settings (one migration push), so the first
//   device a user sets up becomes their account default.
// - Every later change is pushed back, debounced. All write paths
//   already funnel through applyTheme / applyUiPrefs / applyLang,
//   which dispatch 'chiron-theme' / 'chiron-ui' / 'chiron-lang' window
//   events after updating the cache — listening to those events means
//   no call site had to change, and slider drags collapse into one
//   PUT via the debounce + an identical-payload check.
//
// Failures are silent on purpose: with the backend unreachable the
// local cache keeps the app fully usable, exactly like before.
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
  } catch { /* backend unreachable: the next change retries */ }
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

/** Reconcile the local cache with the server copy for `username`. */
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
    return // offline / backend restarting: local cache rules for now
  }
  if (currentUser !== username) return // a newer init superseded this one
  // The user managed to change something while the fetch was in
  // flight: their fresh local change wins and is pushed instead of
  // being overwritten by the (older) server copy.
  if (JSON.stringify(snapshot(username)) !== before) {
    lastSentJson = ''
    void flushPush()
    return
  }
  if (remote && (remote.theme || remote.lang || remote.ui)) {
    // The server copy may predate the 100%-cap opacity scale: run it
    // through the same migration as the local cache, so a stored 1.0
    // keeps looking 85% opaque instead of turning solid on every load.
    // Only the opacity is healed — the rest of the server copy is
    // applied verbatim.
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
      // Push the healed value back so the next load reads the new
      // scale directly instead of migrating again.
      lastSentJson = ''
      void flushPush()
    } else {
      lastSentJson = JSON.stringify(snapshot(username))
    }
  } else {
    // No server copy yet: adopt this device's current settings as
    // the account's, so other devices pick them up from here.
    lastSentJson = ''
    await flushPush()
  }
}
