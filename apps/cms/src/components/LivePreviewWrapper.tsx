'use client'

import { useLivePreview } from '@payloadcms/live-preview-react'
import { Render } from '@puckeditor/core'
import type { ThemeArticleData } from '@sartham/sdk/themes'

import { BlockRenderer } from '@/components/blocks/BlockRenderer'
import { puckConfig } from '@/features/puck/puckConfig'

export interface LivePreviewPageData {
  id?: number | string
  title?: string
  slug?: string
  puckData?: unknown
  blocks?: unknown[] | null
  [field: string]: unknown
}

export interface LivePreviewWrapperProps {
  initialData: LivePreviewPageData
  /** Pre-resolved `CollectionQuery` articles keyed by block id. The client never queries the DB. */
  preloadedArticles?: Record<string, ThemeArticleData[]>
  /** Pre-resolved public form definitions keyed by form id, applied to `ContactForm` blocks. */
  preloadedForms?: Record<string, Record<string, unknown>>
  /** Optional override. Defaults to `resolveLivePreviewServerUrl()`. */
  serverURL?: string
}

type PuckBlockItem = { type?: unknown; props?: Record<string, unknown> }

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function toHttpOrigin(value: string | undefined | null): string | null {
  if (!value) return null
  try {
    const url = new URL(value)
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.origin : null
  } catch {
    return null
  }
}

/**
 * Same-origin first (`window.location.origin`), then `NEXT_PUBLIC_SERVER_URL`, then
 * `NEXT_PUBLIC_SITE_URL`. Only http(s) origins are returned, never a path, so live edits
 * cannot be posted to an arbitrary scheme. Returns `''` when nothing valid resolves.
 */
export function resolveLivePreviewServerUrl(): string {
  const fromWindow = typeof window !== 'undefined' ? toHttpOrigin(window.location?.origin) : null
  return (
    fromWindow ??
    toHttpOrigin(process.env.NEXT_PUBLIC_SERVER_URL) ??
    toHttpOrigin(process.env.NEXT_PUBLIC_SITE_URL) ??
    ''
  )
}

/**
 * Returns Puck data whose `CollectionQuery` blocks carry their preloaded `items` (matched by block id).
 * Pure: the input is never mutated. Non-Puck input yields `null`.
 */
export function hydrateClientPuckData(
  puckData: unknown,
  preloadedArticles: Record<string, ThemeArticleData[]> = {},
  preloadedForms: Record<string, Record<string, unknown>> = {},
): { content: PuckBlockItem[]; root: Record<string, unknown> } | null {
  if (!isRecord(puckData) || !Array.isArray(puckData.content)) return null
  const content = (puckData.content as PuckBlockItem[]).map((item) => {
    if (isRecord(item) && item.type === 'ContactForm' && isRecord(item.props)) {
      const form = item.props.form
      const formId = typeof form === 'string' || typeof form === 'number' ? String(form) : isRecord(form) && form.id != null ? String(form.id) : ''
      const def = formId ? preloadedForms[formId] : undefined
      return def ? { ...item, props: { ...item.props, formDefinition: def } } : item
    }
    if (!isRecord(item) || item.type !== 'CollectionQuery' || !isRecord(item.props)) return item
    const id = item.props.id
    const items = typeof id === 'string' ? preloadedArticles[id] : undefined
    return Array.isArray(items) ? { ...item, props: { ...item.props, items } } : item
  })
  return { ...puckData, content, root: isRecord(puckData.root) ? puckData.root : {} }
}

export function LivePreviewWrapper({ initialData, preloadedArticles, preloadedForms, serverURL }: LivePreviewWrapperProps) {
  const { data } = useLivePreview<LivePreviewPageData>({
    initialData,
    serverURL: serverURL ?? resolveLivePreviewServerUrl(),
    depth: 2,
  })
  const hydrated = hydrateClientPuckData(data?.puckData, preloadedArticles, preloadedForms)
  if (hydrated && hydrated.content.length > 0) {
    return (
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      <Render config={puckConfig as any} data={hydrated as any} metadata={{ preloadedArticles: preloadedArticles ?? {} }} />
    )
  }
  return <BlockRenderer blocks={data?.blocks} preloadedArticles={preloadedArticles} />
}

export default LivePreviewWrapper
