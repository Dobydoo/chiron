/// <reference types="vite/client" />

declare module '*?url' {
  const src: string
  export default src
}

declare module 'epubjs' {
  const ePub: (data: ArrayBuffer | string) => unknown
  export default ePub
}

declare module 'lottie-web' {
  export interface AnimationItem {
    destroy: () => void
    play: () => void
    pause: () => void
  }
  export interface AnimationConfig {
    container: Element
    renderer?: 'svg' | 'canvas' | 'html'
    loop?: boolean
    autoplay?: boolean
    animationData?: unknown
    path?: string
  }
  const lottie: {
    loadAnimation: (config: AnimationConfig) => AnimationItem
  }
  export default lottie
}

declare module 'pako' {
  export function ungzip(data: Uint8Array): Uint8Array
}
