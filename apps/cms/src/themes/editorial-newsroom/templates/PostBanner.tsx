import { cn } from '@/lib/utils'

import { AuthorCard } from '../partials/AuthorCard'
import { Footer } from '../partials/Footer'
import { Header } from '../partials/Header'
import { NewsletterCallout } from '../partials/NewsletterCallout'
import { PaywallCTA } from '../partials/PaywallCTA'
import { PostHero } from '../partials/PostHero'
import { ReadingProgress } from '../partials/ReadingProgress'
import { RelatedPosts } from '../partials/RelatedPosts'
import type { PostTemplateProps } from './PostLayout'

export type { PostTemplateProps } from './PostLayout'

export function PostBanner({
  article,
  navigation,
  settings,
  relatedPosts = [],
  inlineEdit = false,
  paywallSlot,
  children,
  className,
}: PostTemplateProps) {
  const isPaid = article.isPaid === true

  return (
    <div data-slot="post-banner" className={cn('flex min-h-screen flex-col bg-background text-foreground', className)}>
      <ReadingProgress enabled={settings.showReadingProgress} />
      <Header navigation={navigation} layout={settings.navigationLayout} inlineEdit={inlineEdit} />
      <main id="main-content" className="w-full flex-1 pb-12">
        <PostHero article={article} variant="banner" inlineEdit={inlineEdit} className="w-full px-4 py-8" />
        <article
          data-slot="article-typeset"
          data-typeset-size={settings.typesetSize}
          data-typeset-leading={settings.typesetLeading}
          className="typeset mx-auto mt-8 w-full max-w-3xl px-4"
        >
          {isPaid ? (
            <>
              {article.excerpt ? <p>{article.excerpt}</p> : null}
              <div data-slot="paywall-barrier" className="not-prose mt-6">
                {paywallSlot ?? <PaywallCTA articleTitle={article.title} />}
              </div>
            </>
          ) : (
            children
          )}
        </article>
        {article.author ? (
          <div className="mx-auto mt-8 w-full max-w-3xl px-4">
            <AuthorCard author={article.author} />
          </div>
        ) : null}
        <div className="mx-auto mt-12 flex w-full max-w-[var(--layout-max-width)] flex-col gap-12 px-4">
          <NewsletterCallout />
          <RelatedPosts posts={relatedPosts} inlineEdit={inlineEdit} />
        </div>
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
