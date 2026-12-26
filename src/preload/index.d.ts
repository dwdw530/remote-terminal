import type { RemoteApi } from './index'

declare global {
  interface Window {
    remoteApi: RemoteApi
  }
}

export {}
