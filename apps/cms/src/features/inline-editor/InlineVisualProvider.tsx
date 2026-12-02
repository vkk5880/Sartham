'use client'

import { configurePayloadEditable, VisualEditing } from '@payload-inline-visual-editor/react'
import { useSyncExternalStore, type ReactNode } from 'react'

export type InlineVisualProviderProps = {
  enabled: boolean
  docId?: string
  collection?: string
  children?: ReactNode
}

/**
 * Preview-only wrapper. When disabled it renders children untouched and
 * activates no editor listeners. When enabled it opens the attribute gate and
 * mounts the same-origin site SDK (inert outside the admin iframe handshake).
 */
const subscribeNever = () => () => {}
const getOrigin = (): string => window.location.origin
const getServerOrigin = (): null => null

export function InlineVisualProvider({
  enabled,
  docId,
  collection,
  children,
}: InlineVisualProviderProps) {
  // null on the server and during hydration, the page origin afterwards.
  const origin = useSyncExternalStore(subscribeNever, getOrigin, getServerOrigin)
  const serverURL = enabled ? origin : null

  if (!enabled) return <>{children}</>

  configurePayloadEditable({ enabled: true })

  const scoped = collection !== undefined && docId !== undefined
  return (
    <>
      {serverURL ? <VisualEditing serverURL={serverURL} draft /> : null}
      {scoped ? (
        <div
          style={{ display: 'contents' }}
          data-pve-scope={`collection:${collection};id:${docId}`}
        >
          {children}
        </div>
      ) : (
        children
      )}
    </>
  )
}
