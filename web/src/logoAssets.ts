

import { useEffect, useState } from 'react'
import { storedUiPrefs, type UiAccentTheme } from './ui'

export type LogoKind = 'icon' | 'logo' | 'run200' | 'run64' | 'still' | 'favicon'

const FILES: Record<LogoKind, string> = {
  icon: 'chiron-icon.png',
  logo: 'chiron-logo.png',
  run200: 'centaur-run-200.webp',
  run64: 'centaur-run-64.webp',
  still: 'centaur-still.png',
  favicon: 'favicon.png',
}

const loaders = import.meta.glob('./assets/centaur/*/*', {
  query: '?url',
  import: 'default',
}) as Record<string, () => Promise<string>>

const cache = new Map<string, Promise<string>>()

export function logoVariantUrl(theme: UiAccentTheme, kind: LogoKind): Promise<string> {
  const key = `./assets/centaur/${theme}/${FILES[kind]}`
  let p = cache.get(key)
  if (!p) {
    const load = loaders[key]
    if (!load) return Promise.reject(new Error(`no logo variant ${key}`))
    p = load()
    cache.set(key, p)
  }
  return p
}

export function useDeviceAccentTheme(): UiAccentTheme {
  const [theme, setTheme] = useState<UiAccentTheme>(() => storedUiPrefs().accentTheme)
  useEffect(() => {
    const h = (e: Event) => setTheme((e as CustomEvent<{ accentTheme?: UiAccentTheme }>).detail?.accentTheme ?? storedUiPrefs().accentTheme)
    window.addEventListener('chiron-ui', h)
    return () => window.removeEventListener('chiron-ui', h)
  }, [])
  return theme
}

export function useLogoVariant(theme: UiAccentTheme, kind: LogoKind, fallback: string): string {
  const [url, setUrl] = useState(fallback)
  useEffect(() => {
    setUrl(fallback)
    let live = true
    logoVariantUrl(theme, kind).then((u) => { if (live) setUrl(u) }).catch(() => {  })
    return () => { live = false }
  }, [theme, kind, fallback])
  return url
}

export function applyFavicon(theme: UiAccentTheme): void {
  logoVariantUrl(theme, 'favicon').then((u) => {
    const link = document.querySelector<HTMLLinkElement>('link[rel="icon"]')
    if (link) link.href = u
  }).catch(() => {  })
}
