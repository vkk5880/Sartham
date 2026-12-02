/** Presentational theme contracts. Extends the V1-M1 base types without re-exporting them. */
import type { ArticleData, AuthorProfile, MediaAsset } from '../contracts'

export interface ThemeMediaAsset extends MediaAsset {
  alt: string
  blurDataURL?: string
  caption?: string
}

export interface ThemeAuthorProfile extends AuthorProfile {
  slug: string
  email?: string
  role?: string
  bio?: string
  avatar?: ThemeMediaAsset
  socials?: Array<{ label: string; url: string }>
}

export interface ThemeArticleData extends Omit<ArticleData, 'excerpt' | 'publishedAt' | 'featuredImage' | 'author'> {
  excerpt: string
  /** UTC ISO-8601 string ending in `Z`. */
  publishedAt: string
  featuredImage?: ThemeMediaAsset
  author?: ThemeAuthorProfile
  content?: unknown
  updatedAt?: string
  readingTimeMinutes?: number
  category?: { name: string; slug: string }
  categories?: Array<{ id?: string; name?: string; title?: string; slug: string }>
  tags?: Array<{ name: string; slug: string }>
}

export interface ThemePageData {
  id: string
  title: string
  slug: string
  puckData?: unknown
  blocks?: unknown[]
  updatedAt?: string
}

export interface NavItem {
  label: string
  href: string
  children?: NavItem[]
}

export interface FooterColumn {
  title: string
  links: Array<{ label: string; href: string }>
}

export interface NavigationData {
  siteTitle?: string
  headerLinks: NavItem[]
  footerColumns: FooterColumn[]
  cta?: { label: string; href: string }
}

export interface ThemeRuntimeSettings {
  colorScheme: 'auto' | 'light' | 'dark'
  navigationLayout: 'inline' | 'stacked' | 'centered'
  feedLayout: 'magazine' | 'grid' | 'list'
  postLayout: 'post-banner' | 'post-classic' | 'post-simple'
  layoutWidth: 'boxed' | 'wide' | 'full'
  typesetSize: 'sm' | 'base' | 'lg'
  typesetLeading: 'snug' | 'normal' | 'relaxed'
  showReadingProgress: boolean
  customSettings?: Record<string, string | number | boolean>
}
