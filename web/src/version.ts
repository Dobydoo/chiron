

declare const __CHIRON_BUILD_HASH__: string

export const APP_NAME = 'Chiron'
export const APP_VERSION = '0.1.1'
export const APP_BUILD_HASH = __CHIRON_BUILD_HASH__
export const APP_VERSION_LABEL = APP_BUILD_HASH
  ? `${APP_NAME} ${APP_VERSION} (${APP_BUILD_HASH})`
  : `${APP_NAME} ${APP_VERSION}`
