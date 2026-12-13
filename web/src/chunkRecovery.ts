// Chunk-load failure recovery, without refreshing the whole shell.
//
// Apps are code-split, so every app is a separate hashed Vite chunk.
// Two things used to make opening an app fail with "failed to load"
// and then refresh all of Chiron:
//   1. `vite build` emptied web/dist, deleting the PREVIOUS build's
//      hashed chunks. A tab opened before a deploy still references
//      those hashes, so its first dynamic import of e.g. Library
//      404'd (seen in the backend log: GET /assets/library-<old>.js
//      404 right after a rebuild). Fixed at the source in
//      vite.config.ts: builds now retain recent hashed assets, so an
//      open tab keeps working across deploys.
//   2. The recovery for that 404 was an automatic location.reload(),
//      which remounted the entire shell (every window refetched) the
//      moment the user opened an app. That is the non-seamless part.
//
// Recovery now stays inside the window that failed: retry the import
// a few times (a tunnel/network blip also surfaces as a failed
// dynamic import), including a cache-busted re-import of the exact
// chunk URL parsed from the error, because browsers may cache a
// rejected module fetch and replay it for the same URL. Only if every
// retry fails does the error reach the per-window AppErrorBoundary,
// which offers an in-place retry first and a full reload only as an
// explicit last resort. Nothing here reloads the page on its own.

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

/** Vite fires vite:preloadError when a preloaded chunk/CSS fails.
 * Deliberately NOT preventDefault()-ed and NOT turned into a page
 * reload: letting it throw routes the failure into
 * importWithChunkRecovery's retries, scoped to the one app window. */
export function installChunkRecovery(): void {
  window.addEventListener('vite:preloadError', (ev) => {
    console.warn('[chiron] chunk preload failed; retrying in place', (ev as Event & { payload?: unknown }).payload ?? '')
  })
}

/** Wrap a dynamic import with in-place retries. Resolves with the
 * module, or rethrows after the last attempt so the window's error
 * boundary can show its retry card. Never reloads the page. */
export async function importWithChunkRecovery<T>(loader: () => Promise<T>): Promise<T> {
  let lastErr: unknown
  for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt++) {
    try {
      if (attempt === 0) return await loader()
      await sleep(RETRY_DELAYS_MS[attempt - 1])
      // Prefer a cache-busted re-import of the exact chunk URL: the
      // browser module map can cache the original rejection, while a
      // fresh query string forces a real refetch (the static server
      // ignores the query; the chunk's own relative imports still
      // resolve to their canonical URLs).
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
