import type * as React from 'react'
import type { NavigationData, ThemeArticleData, ThemeRuntimeSettings } from '@sartham/sdk/themes'

import { cn } from '@/lib/utils'

import { AuthorCard } from '../partials/AuthorCard'
import { Footer } from '../partials/Footer'
import { Header } from '../partials/Header'
import { PaywallCTA } from '../partials/PaywallCTA'
import { PostHero } from '../partials/PostHero'
import { ReadingProgress } from '../partials/ReadingProgress'
import { RelatedPosts } from '../partials/RelatedPosts'

/**
 * Shape per OUTPUTS.md Task 2D.3.1. Defined locally (structurally identical) so this
 * slice has no module dependency on `./PostLayout`; it is re-exported for consumers.
 */
export interface PostTemplateProps {
  article: ThemeArticleData
  navigation: NavigationData
  settings: ThemeRuntimeSettings
  relatedPosts?: ThemeArticleData[]
  inlineEdit?: boolean
  paywallSlot?: React.ReactNode
  children?: React.ReactNode
  className?: string
}

export function PostSimple({
  article,
  navigation,
  settings,
  relatedPosts = [],
  inlineEdit = false,
  paywallSlot,
  children,
  className,
}: PostTemplateProps) {
  const gated = article.isPaid === true

  return (
    <div
      data-slot="newsroom-post-simple-template"
      className={cn('flex min-h-screen flex-col bg-background text-foreground', className)}
    >
      <ReadingProgress enabled={settings.showReadingProgress} />
      <Header navigation={navigation} layout={settings.navigationLayout} inlineEdit={inlineEdit} />
      <main id="main-content" className="mx-auto flex w-full max-w-3xl flex-1 flex-col gap-10 px-4 py-10">
        <PostHero article={article} variant="simple" inlineEdit={inlineEdit} />
        <div
          className="typeset mx-auto w-full max-w-3xl"
          data-typeset-size={settings.typesetSize}
          data-typeset-leading={settings.typesetLeading}
        >
          {gated ? (
            <div data-slot="paywall-barrier">{paywallSlot ?? <PaywallCTA articleTitle={article.title} />}</div>
          ) : (
            children
          )}
        </div>
        {article.author ? <AuthorCard author={article.author} /> : null}
        <RelatedPosts posts={relatedPosts} inlineEdit={inlineEdit} />
      </main>
      <Footer
        siteTitle={navigation.siteTitle}
        columns={navigation.footerColumns}
        cta={navigation.cta}
        inlineEdit={inlineEdit}
      />
    </div>
  )
}
