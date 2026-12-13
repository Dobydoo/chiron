import { createElement, useEffect, useState, type ComponentType } from 'react'
import { importWithChunkRecovery } from './chunkRecovery'
import { ChatApp } from './chat'
import type { IconName } from './icons'
import { tr, type StringKey, type TFunc } from './i18n'
import { PinGate } from './pinpad'
import type { PrivacyScope } from './privacy'

// Chat stays eager: it is the default-open app. Everything else loads on
// first open so the initial bundle stays small (Reader alone pulls in
// pdfjs-dist + epubjs).
//
// Lazy apps use this loader instead of React.lazy: React.lazy caches a
// rejected import forever, so one failed chunk could only be cured by
// refreshing the whole shell. Here a failure stays inside the window
// (loading shimmer, then an in-place retry card), a success is cached
// module-wide so reopening an app renders instantly with no loading
// flash, and prefetchApps() can warm the cache while the shell idles
// so the first open is seamless too.
type AppProps = { arg?: string }
type Loader = () => Promise<{ default: ComponentType<AppProps> }>
const resolvedApps = new Map<string, ComponentType<AppProps>>()
const pendingApps = new Map<string, Promise<ComponentType<AppProps>>>()
const appLoaders = new Map<string, Loader>()

function loadApp(id: string): Promise<ComponentType<AppProps>> {
  const done = resolvedApps.get(id)
  if (done) return Promise.resolve(done)
  let pending = pendingApps.get(id)
  if (!pending) {
    pending = importWithChunkRecovery(appLoaders.get(id)!)
      .then((m) => { resolvedApps.set(id, m.default); return m.default })
      .catch((err) => { pendingApps.delete(id); throw err })
    pendingApps.set(id, pending)
  }
  return pending
}

function lazyApp(id: string, loader: Loader): ComponentType<AppProps> {
  appLoaders.set(id, loader)
  function LazyApp(props: AppProps) {
    const [comp, setComp] = useState<ComponentType<AppProps> | null>(() => resolvedApps.get(id) ?? null)
    const [failed, setFailed] = useState(false)
    const [attempt, setAttempt] = useState(0)
    useEffect(() => {
      if (comp) return
      let alive = true
      setFailed(false)
      loadApp(id)
        .then((c) => { if (alive) setComp(() => c) })
        .catch(() => { if (alive) setFailed(true) })
      return () => { alive = false }
    }, [comp, attempt])
    if (comp) return createElement(comp, props)
    if (failed) {
      return createElement('div', { className: 'app-error', role: 'alert' },
        createElement('div', { className: 'app-error-card' },
          createElement('h3', { className: 'app-error-title' }, tr('appError.title')),
          createElement('p', { className: 'app-error-body' }, tr('appError.body')),
          createElement('button', {
            type: 'button', className: 'btn primary',
            onClick: () => setAttempt((a) => a + 1),
          }, tr('common.retry')),
        ))
    }
    return createElement('div', { className: 'win-loading' },
      createElement('div', { className: 'shimmer-bar' }),
      createElement('div', { className: 'shimmer-bar short' }))
  }
  return LazyApp
}

/** Warm the lazy-app cache one app at a time while the shell idles,
 * so opening Library/Calendar/etc. is instant instead of a chunk
 * fetch on click. Reader (pdfjs, the big one) is left on demand.
 * Failures are silent here: the window itself retries on open. */
export function prefetchApps(): void {
  const ids = ['library', 'tasks', 'calendar', 'notes', 'gallery', 'email', 'settings', 'trash']
    .filter((id) => appLoaders.has(id) && !resolvedApps.has(id))
  let i = 0
  const step = () => {
    if (i >= ids.length) return
    const id = ids[i++]
    loadApp(id).catch(() => undefined).finally(() => {
      if ('requestIdleCallback' in window) requestIdleCallback(step, { timeout: 4000 })
      else setTimeout(step, 600)
    })
  }
  if ('requestIdleCallback' in window) requestIdleCallback(step, { timeout: 4000 })
  else setTimeout(step, 1500)
}

const LibraryApp = lazyApp('library', () => import('./library').then((m) => ({ default: m.LibraryApp })))
const GalleryApp = lazyApp('gallery', () => import('./gallery').then((m) => ({ default: m.GalleryApp })))
const ReaderApp = lazyApp('reader', () => import('./reader').then((m) => ({ default: m.ReaderApp })))
const EmailApp = lazyApp('email', () => import('./email').then((m) => ({ default: m.EmailApp })))
const CalendarApp = lazyApp('calendar', () => import('./calendar').then((m) => ({ default: m.CalendarApp })))
const SettingsApp = lazyApp('settings', () => import('./settings').then((m) => ({ default: m.SettingsApp })))
const NotesApp = lazyApp('notes', () => import('./notes').then((m) => ({ default: m.NotesApp })))
const TasksApp = lazyApp('tasks', () => import('./tasks').then((m) => ({ default: m.TasksApp })))
const TrashApp = lazyApp('trash', () => import('./trash').then((m) => ({ default: m.TrashApp })))

export type AppComponent = ComponentType<{ arg?: string }>

// Privacy PIN gate: while the app's scope is locked, its window shows
// the PIN pad instead of the content (and the server refuses its data).
function gated(scope: PrivacyScope, inner: AppComponent): AppComponent {
  const Gated = (props: { arg?: string }) =>
    createElement(PinGate, {
      scope,
      children: createElement(inner as ComponentType<{ arg?: string }>, props),
    })
  return Gated
}

export interface AppDef {
  id: string
  title: string // canonical English name; display goes through appTitle()
  titleKey?: StringKey // i18n key for the localized display name
  icon: IconName
  component: AppComponent
  phase: string
  group: 'Belajar' | 'Ruang Kerja' | 'Sistem'
  hidden?: boolean
}

// Display name of an app in the active UI language. Feature names are
// translated (Library -> Perpustakaan, Calendar -> Kalender, ...);
// proper names (Chat, Email) have no titleKey and stay as-is in every
// language.
export function appTitle(app: AppDef, t: TFunc): string {
  return app.titleKey ? t(app.titleKey) : app.title
}

export const APPS: AppDef[] = [
  { id: 'chat', title: 'Chat', icon: 'message-circle', component: ChatApp, phase: 'M0', group: 'Belajar' },
  { id: 'library', title: 'Library', titleKey: 'app.library', icon: 'books', component: gated('library', LibraryApp), phase: 'M1', group: 'Belajar' },
  { id: 'tasks', title: 'Tasks & Practice', titleKey: 'app.tasks', icon: 'list-checks', component: TasksApp, phase: 'M5', group: 'Belajar' },
  { id: 'gallery', title: 'Gallery', titleKey: 'app.gallery', icon: 'image', component: gated('gallery', GalleryApp), phase: 'M1', group: 'Ruang Kerja' },
  { id: 'email', title: 'Email', icon: 'mail', component: gated('email', EmailApp), phase: 'M3', group: 'Ruang Kerja' },
  { id: 'calendar', title: 'Calendar', titleKey: 'app.calendar', icon: 'calendar', component: CalendarApp, phase: 'M3', group: 'Ruang Kerja' },
  { id: 'notes', title: 'Notes', titleKey: 'app.notes', icon: 'notebook-pen', component: gated('notes', NotesApp), phase: 'M4', group: 'Ruang Kerja' },
  { id: 'settings', title: 'Settings', titleKey: 'app.settings', icon: 'settings', component: SettingsApp, phase: 'M0', group: 'Sistem' },
  // Trash is a real workspace window but has no sidebar entry; it is
  // opened from the user menu (and gets a page-bar chip like any app).
  { id: 'trash', title: 'Trash', titleKey: 'app.trash', icon: 'trash-2', component: TrashApp, phase: 'M4', group: 'Sistem', hidden: true },
  { id: 'reader', title: 'Reader', titleKey: 'app.reader', icon: 'book-open', component: ReaderApp, phase: 'M1', group: 'Sistem', hidden: true },
]

export const appById = (id: string): AppDef => APPS.find((a) => a.id === id) ?? APPS[0]
