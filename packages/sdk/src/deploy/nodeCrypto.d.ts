// Minimal ambient types for the parts of node:crypto used by releaseManifest.ts.
// packages/sdk has no @types/node. This file is not imported by anything, so
// consumers that do have @types/node (apps/cms) never load it.
declare module 'node:crypto' {
  interface Hmac {
    update(data: Uint8Array): Hmac
    digest(): Uint8Array
    digest(encoding: 'hex'): string
  }
  export function createHmac(algorithm: string, key: string | Uint8Array): Hmac
  export function timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean
}
