import { defineConfig, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { readdir, stat, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { execSync } from 'node:child_process'

// Retain recent hashed assets across builds. Vite's default
// emptyOutDir deletes the previous build's chunks the moment a build
// starts; any tab opened before the deploy still references those
// hashes, so opening a lazy app (Library, Settings, ...) 404'd with
// "failed to load" and the shell refreshed itself. Keeping the old
// hashed files (they are content-addressed, so they can never serve
// wrong code) lets open tabs keep working across deploys. Files not
// part of the current build are pruned once they are older than the
// retention window, so dist does not grow without bound.
const ASSET_RETENTION_MS = 14 * 24 * 60 * 60 * 1000

function retainPreviousAssets(): Plugin {
  let currentBuildFiles = new Set<string>()
  let assetsDir = ''
  return {
    name: 'chiron-retain-previous-assets',
    apply: 'build',
    configResolved(config) {
      assetsDir = join(config.root, config.build.outDir, config.build.assetsDir)
    },
    generateBundle(_options, bundle) {
      currentBuildFiles = new Set(Object.keys(bundle).map((f) => f.split('/').pop() ?? f))
    },
    async closeBundle() {
      try {
        const cutoff = Date.now() - ASSET_RETENTION_MS
        for (const name of await readdir(assetsDir)) {
          if (currentBuildFiles.has(name)) continue
          const path = join(assetsDir, name)
          const st = await stat(path).catch(() => null)
          if (st?.isFile() && st.mtimeMs < cutoff) await unlink(path).catch(() => undefined)
        }
      } catch {
        // Pruning is housekeeping only; never fail a build over it.
      }
    },
  }
}

// Chiron shell (dev): API calls go to the Chiron backend on :8001 so the
// cookie-based auth works same-origin. Production builds are served by
// FastAPI itself, so no proxy is needed there.
// Short commit hash of the build, shown next to the version in the UI
// (Chiron 0.1.0 (a1b2c3d)) so re-releases of one version can be told
// apart. CI passes GITHUB_SHA; Docker passes CHIRON_BUILD_HASH as a
// build arg; local builds read the checkout.
function buildHash(): string {
  const fromEnv = process.env.CHIRON_BUILD_HASH || process.env.GITHUB_SHA || ''
  if (fromEnv) return fromEnv.slice(0, 7)
  try {
    return execSync('git rev-parse --short=7 HEAD', { encoding: 'utf8' }).trim()
  } catch {
    return ''
  }
}

export default defineConfig({
  define: {
    __CHIRON_BUILD_HASH__: JSON.stringify(buildHash()),
  },
  plugins: [react(), tailwindcss(), retainPreviousAssets()],
  build: {
    // See retainPreviousAssets above: never delete the previous
    // build's hashed chunks out from under open tabs.
    emptyOutDir: false,
  },
  server: {
    host: '127.0.0.1',
    port: 5173,
    proxy: {
      '/api': 'http://127.0.0.1:8001',
      '/ws': { target: 'ws://127.0.0.1:8001', ws: true },
    },
  },
})
