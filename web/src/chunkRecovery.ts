

const RETRY_DELAYS_MS = [400, 1200]

export function isChunkLoadError(err: unknown): boolean {
  const msg = err instanceof Error ? `${err.name} ${err.message}` : String(err ?? '')
  return /dynamically imported module|module script|ChunkLoadError|preload|Failed to fetch/i.test(msg)
}

function chunkUrlFromError(err: unknown): string | null {
  const msg = err instanceof Error ? err.message : String(err ?? '')
  const m = msg.match(/https?:\/\/[^\s'")]+\.js(?:\?[^\s'")]*)?/)
  return m ? m[0] : null
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

export function installChunkRecovery(): void {
  window.addEventListener('vite:preloadError', (ev) => {
    console.warn('[chiron] chunk preload failed; retrying in place', (ev as Event & { payload?: unknown }).payload ?? '')
  })
}

export async function importWithChunkRecovery<T>(loader: () => Promise<T>): Promise<T> {
  let lastErr: unknown
  for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt++) {
    try {
      if (attempt === 0) return await loader()
      await sleep(RETRY_DELAYS_MS[attempt - 1])

      const url = chunkUrlFromError(lastErr)
      if (url) {
        const bust = `${url}${url.includes('?') ? '&' : '?'}chiron-retry=${attempt}`
        return (await import(/* @vite-ignore */ bust)) as T
      }
      return await loader()
    } catch (err) {
      lastErr = err
      if (!isChunkLoadError(err)) throw err
    }
  }
  throw lastErr
}
