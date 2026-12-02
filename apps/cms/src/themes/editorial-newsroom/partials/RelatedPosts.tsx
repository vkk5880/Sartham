import type { ThemeArticleData } from '@sartham/sdk/themes'

import { cn } from '@/lib/utils'

import { ArticleCard } from './ArticleCard'

export interface RelatedPostsProps {
  posts: ThemeArticleData[]
  heading?: string
  inlineEdit?: boolean
  className?: string
}

export function RelatedPosts({ posts, heading = 'Related Stories', inlineEdit = false, className }: RelatedPostsProps) {
  if (!Array.isArray(posts) || posts.length === 0) return null

  return (
    <section data-slot="related-posts" className={cn('flex flex-col gap-6', className)}>
      <h2 className="text-2xl font-semibold text-foreground">{heading}</h2>
      <div className="grid grid-cols-1 gap-6 md:grid-cols-3">
        {posts.map((post, index) => (
          <ArticleCard key={`${post.id}-${index}`} article={post} variant="grid" inlineEdit={inlineEdit} />
        ))}
      </div>
    </section>
  )
}
