import type { FooterColumn } from '@sartham/sdk/themes'

import { sanitizeBlockHref } from '@/components/blocks/blockShared'
import { buttonVariants } from '@/components/ui/button'
import { Separator } from '@/components/ui/separator'
import { getEditableFieldProps } from '@/features/inline-editor/editableField'
import { cn } from '@/lib/utils'

export interface FooterProps {
  siteTitle?: string
  columns: FooterColumn[]
  cta?: { label: string; href: string }
  /** Custom copyright. Omitted: default text. Empty string: hidden unless inlineEdit. */
  copyright?: string
  /** When true, attaches inline-editor attributes. Defaults to false (public routes). */
  inlineEdit?: boolean
  className?: string
}

function safeHref(raw: unknown): string | null {
  const href = sanitizeBlockHref(raw)
  if (href === null) return null
  if (href === '#' && !(typeof raw === 'string' && raw.trim().startsWith('#'))) return null
  return href
}

export function Footer({ siteTitle, columns, cta, copyright, inlineEdit = false, className }: FooterProps) {
  const title = siteTitle && siteTitle !== '' ? siteTitle : 'Site'
  const ctaHref = cta ? safeHref(cta.href) : null
  const resolvedCopyright = copyright === undefined ? `© ${title}. All rights reserved.` : copyright
  const showCopyright = resolvedCopyright !== '' || inlineEdit

  return (
    <footer
      data-slot="newsroom-footer"
      data-inline-edit={inlineEdit ? 'true' : undefined}
      className={cn('border-t border-border bg-background text-foreground', className)}
    >
      <div className="mx-auto w-full max-w-[var(--layout-max-width)] px-4 py-10">
        <div className="flex flex-col gap-8 md:flex-row md:justify-between">
          <div className="flex flex-col items-start gap-4">
            <p className="text-lg font-semibold">{title}</p>
            {cta && ctaHref ? (
              <a href={ctaHref} className={buttonVariants({ variant: 'default' })}>
                {cta.label}
              </a>
            ) : null}
          </div>
          <div className="grid grid-cols-2 gap-8 md:grid-cols-3">
            {(Array.isArray(columns) ? columns : []).map((column, index) => (
              <div key={`${index}-${column.title}`} className="flex flex-col gap-2">
                <h2 className="text-sm font-semibold text-foreground">{column.title}</h2>
                <ul className="flex flex-col gap-1">
                  {(Array.isArray(column.links) ? column.links : []).map((link, linkIndex) => {
                    const href = safeHref(link?.href)
                    if (href === null) return null
                    return (
                      <li key={`${linkIndex}-${link.label}`}>
                        <a
                          href={href}
                          className="text-sm text-muted-foreground hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                        >
                          {link.label}
                        </a>
                      </li>
                    )
                  })}
                </ul>
              </div>
            ))}
          </div>
        </div>
        {showCopyright ? (
          <>
            <Separator className="my-8" />
            <p
              {...getEditableFieldProps({ collection: 'footer', id: 'footer', field: 'copyright', enabled: Boolean(inlineEdit) })}
              className="text-sm text-muted-foreground"
            >
              {resolvedCopyright}
            </p>
          </>
        ) : null}
      </div>
    </footer>
  )
}
