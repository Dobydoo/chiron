// Privacy & PIN client: status cache shared by the Settings panel,
// the per-window gates, and the whole-app gate. The server is the
// source of truth; this module only mirrors its status response and
// broadcasts changes via a window event.
import { useEffect, useState } from 'react'

export type PrivacyScope = 'email' | 'notes' | 'library' | 'gallery' | 'app'

// Auto-lock preference: 'session' (grants live until logout / manual
// lock / the 12h cap), 'immediate' (grants are revoked when an app
// window closes or the tab hides), or an idle timeout in seconds
// (stored as a string, mirroring the server value).
export type AutoLock = 'immediate' | 'session' | '60' | '300' | '900' | '1800' | '3600'

export interface PrivacyStatus {
  pin_set: boolean
  locks: Record<PrivacyScope, boolean>
  unlocked: PrivacyScope[]
  auto_lock: AutoLock
}

const EVENT = 'chiron-privacy-changed'
let cache: PrivacyStatus | null = null
let inflight: Promise<PrivacyStatus | null> | null = null

async function req(path: string, init?: RequestInit): Promise<Response> {
  return fetch(path, { credentials: 'include', ...init })
}

export async function fetchPrivacyStatus(force = false): Promise<PrivacyStatus | null> {
  if (cache && !force) return cache
  if (inflight) return inflight
  inflight = (async () => {
    try {
      const r = await req('/api/chiron/privacy/status')
      if (!r.ok) return null
      cache = (await r.json()) as PrivacyStatus
      return cache
    } catch {
      return null
    } finally {
      inflight = null
    }
  })()
  return inflight
}

export function privacyChanged(): void {
  cache = null
  window.dispatchEvent(new Event(EVENT))
}

// A gated endpoint answers 403 {detail:{code:'locked'}} when the
// server-side grant has lapsed (idle or 12h expiry) while this
// client's cached status still shows the scope as unlocked. Feed a
// failed response through here: on a lock response it drops the
// cached status, so the window gates swap back to the PIN pad
// instead of the app surfacing a bare "Request failed".
export function noteLockedResponse(status: number, body: unknown): boolean {
  if (status !== 403) return false
  const detail = (body as { detail?: { code?: unknown } } | null)?.detail
  if (!detail || detail.code !== 'locked') return false
  privacyChanged()
  return true
}

export function usePrivacyStatus(): PrivacyStatus | null {
  const [status, setStatus] = useState<PrivacyStatus | null>(cache)
  useEffect(() => {
    let alive = true
    const load = () => { void fetchPrivacyStatus().then((s) => { if (alive) setStatus(s) }) }
    load()
    const on = () => { void fetchPrivacyStatus(true).then((s) => { if (alive) setStatus(s) }) }
    window.addEventListener(EVENT, on)
    return () => { alive = false; window.removeEventListener(EVENT, on) }
  }, [])
  return status
}

export function isLocked(status: PrivacyStatus | null, scope: PrivacyScope): boolean {
  if (!status || !status.pin_set) return false
  return Boolean(status.locks[scope]) && !status.unlocked.includes(scope)
}

export async function verifyPin(scope: PrivacyScope, pin: string): Promise<{ ok: boolean; throttled: boolean }> {
  const r = await req('/api/chiron/privacy/verify', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pin, scope }),
  })
  if (r.ok) {
    privacyChanged()
    return { ok: true, throttled: false }
  }
  return { ok: false, throttled: r.status === 429 }
}

export async function lockNow(scope?: PrivacyScope): Promise<void> {
  await req('/api/chiron/privacy/lock', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(scope ? { scope } : {}),
  }).catch(() => undefined)
  privacyChanged()
}

export async function setAutoLock(value: AutoLock): Promise<boolean> {
  try {
    const r = await req('/api/chiron/privacy/auto-lock', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ value }),
    })
    if (!r.ok) return false
    privacyChanged()
    return true
  } catch {
    return false
  }
}

// ---------------------------------------------------------------------------
// Auto-lock engine (started once by the Shell).
//
// - Timed choices: pointer / keyboard activity resets the idle clock.
//   While any scope is unlocked, a throttled heartbeat (POST /activity)
//   keeps the server-side grant stamp fresh; once the user has been
//   idle for the configured span, all grants are revoked (the server
//   independently expires idle grants on its next guard check too).
// - 'immediate': per-app grants are revoked by the window manager when
//   the app window closes; the whole-app grant is revoked here as soon
//   as the tab loses visibility.
// ---------------------------------------------------------------------------

let autoLockStarted = false

export function startPrivacyAutoLock(): void {
  if (autoLockStarted) return
  autoLockStarted = true
  let lastActivity = Date.now()
  let activityDirty = false
  let lastHeartbeat = 0
  const onActivity = () => { lastActivity = Date.now(); activityDirty = true }
  window.addEventListener('pointerdown', onActivity, { capture: true, passive: true })
  window.addEventListener('keydown', onActivity, { capture: true })
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      void (async () => {
        const st = await fetchPrivacyStatus()
        if (st?.auto_lock === 'immediate' && st.unlocked.includes('app')) {
          await lockNow('app')
        }
      })()
    } else {
      onActivity()
    }
  })
  window.setInterval(() => {
    void (async () => {
      const st = await fetchPrivacyStatus()
      if (!st || st.unlocked.length === 0) return
      const choice = st.auto_lock
      if (!choice || choice === 'session' || choice === 'immediate') return
      const idleMs = Number(choice) * 1000
      if (Number.isNaN(idleMs)) return
      const now = Date.now()
      if (now - lastActivity >= idleMs) {
        await lockNow()
        return
      }
      if (activityDirty && now - lastHeartbeat >= 30_000) {
        lastHeartbeat = now
        activityDirty = false
        await req('/api/chiron/privacy/activity', { method: 'POST' }).catch(() => undefined)
      }
    })()
  }, 5000)
}
