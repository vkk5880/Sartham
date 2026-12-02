import type { ReactNode } from 'react'
import { RichText, type JSXConvertersFunction } from '@payloadcms/richtext-lexical/react'

import { cn } from '@/lib/utils'
import { CalloutBlock, type CalloutTone } from './CalloutBlock'
import { CodeBlock } from './CodeBlock'
import { MediaBlock } from './MediaBlock'

export type LexicalRendererProps = {
  data: unknown
  typesetSize?: 'sm' | 'base' | 'lg'
  typesetLeading?: 'snug' | 'normal' | 'relaxed'
  className?: string
}

// eslint-disable-next-line no-control-regex
const STRIP_CHARS = /[\u0000-\u0020\u007f-\u009f\u00ad\u200b-\u200f\u2028\u2029\u2060\ufeff]/g

/**
 * Returns a safe href or '#'. Whitespace and control characters are removed
 * first, so obfuscated probes such as " \tjava\nscript:" are rejected.
 */
export function sanitizeHref(url: unknown): string {
  if (typeof url !== 'string') return '#'
  const cleaned = url.replace(STRIP_CHARS, '')
  if (cleaned === '') return '#'
  if (cleaned.startsWith('#')) return cleaned
  if (cleaned.startsWith('//')) return '#'
  if (cleaned.startsWith('/')) return cleaned
  const lower = cleaned.toLowerCase()
  if (lower.startsWith('https://') || lower.startsWith('http://') || lower.startsWith('mailto:')) {
    return cleaned
  }
  return '#'
}

type AnyNode = Record<string, any>

function plainText(nodes: unknown): string {
  if (!Array.isArray(nodes)) return ''
  return nodes
    .map((n: AnyNode) => {
      if (n?.type === 'linebreak') return '\n'
      if (n?.type === 'tab') return '\t'
      if (typeof n?.text === 'string') return n.text
      return plainText(n?.children)
    })
    .join('')
}

const TONES = ['info', 'warning', 'tip', 'quote']

function linkConverter({ node, nodesToJSX }: { node: AnyNode; nodesToJSX: (a: { nodes: any[] }) => ReactNode[] }) {
  const fields = node.fields ?? {}
  const href = sanitizeHref(fields.linkType === 'internal' ? undefined : fields.url)
  const newTab = Boolean(fields.newTab)
  return (
    <a href={href} rel={newTab ? 'noopener noreferrer' : undefined} target={newTab ? '_blank' : undefined}>
      {nodesToJSX({ nodes: node.children ?? [] })}
    </a>
  )
}

const converters: JSXConvertersFunction = ({ defaultConverters }) =>
  ({
    ...defaultConverters,
    link: linkConverter,
    autolink: linkConverter,
    upload: ({ node }: { node: AnyNode }) => {
      const doc = node.value
      if (!doc || typeof doc !== 'object' || typeof doc.url !== 'string') return null
      if (sanitizeHref(doc.url) === '#') return null
      const alt = String(node.fields?.alt ?? doc.alt ?? '')
      return (
        <MediaBlock
          media={{
            id: String(doc.id ?? ''),
            url: doc.url,
            alt,
            width: typeof doc.width === 'number' ? doc.width : undefined,
            height: typeof doc.height === 'number' ? doc.height : undefined,
          }}
          caption={typeof node.fields?.caption === 'string' ? node.fields.caption : undefined}
        />
      )
    },
    code: ({ node }: { node: AnyNode }) => (
      <CodeBlock
        code={plainText(node.children)}
        language={typeof node.language === 'string' ? node.language : undefined}
      />
    ),
    blocks: {
      code: ({ node }: { node: AnyNode }) => (
        <CodeBlock
          code={String(node.fields?.code ?? '')}
          language={typeof node.fields?.language === 'string' ? node.fields.language : undefined}
          filename={typeof node.fields?.filename === 'string' ? node.fields.filename : undefined}
        />
      ),
      callout: ({ node }: { node: AnyNode }) => {
        const tone = TONES.includes(node.fields?.tone) ? (node.fields.tone as CalloutTone) : 'info'
        return (
          <CalloutBlock
            tone={tone}
            title={typeof node.fields?.title === 'string' ? node.fields.title : undefined}
            body={String(node.fields?.body ?? '')}
          />
        )
      },
    },
    // Unknown nodes (raw html, unregistered blocks) render nothing.
    unknown: () => null,
  }) as any

/** XSS-safe `.typeset` renderer for Lexical documents. Never uses dangerouslySetInnerHTML. */
export function LexicalRenderer({
  data,
  typesetSize = 'base',
  typesetLeading = 'normal',
  className,
}: LexicalRendererProps) {
  const root = (data as AnyNode | null | undefined)?.root
  if (!root || typeof root !== 'object' || !Array.isArray(root.children)) return null

  return (
    <div
      className={cn('typeset', className)}
      data-typeset-size={typesetSize}
      data-typeset-leading={typesetLeading}
    >
      <RichText data={data as any} converters={converters} disableContainer />
    </div>
  )
}
