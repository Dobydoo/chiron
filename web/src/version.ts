// Single source of truth for the app name + version shown in the UI
// (Settings > About, the empty-workspace footer). Bump APP_VERSION
// here only; package.json's version field is not used for display.
// APP_BUILD_HASH is injected at build time by vite.config.ts from the
// commit being built, so re-releases of the same version stay
// distinguishable: Chiron 0.1.0 (a1b2c3d).
declare const __CHIRON_BUILD_HASH__: string

export const APP_NAME = 'Chiron'
export const APP_VERSION = '0.1.0'
export const APP_BUILD_HASH = __CHIRON_BUILD_HASH__
export const APP_VERSION_LABEL = APP_BUILD_HASH
  ? `${APP_NAME} ${APP_VERSION} (${APP_BUILD_HASH})`
  : `${APP_NAME} ${APP_VERSION}`
