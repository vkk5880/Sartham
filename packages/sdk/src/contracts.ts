/** Core presentational and structural contracts shared by the CMS, themes and plugins. */

export interface MediaAsset {
  id: string
  url: string
  alt?: string
  width?: number
  height?: number
  mimeType?: string
  filesize?: number
}

/** Public author data only. Never carries `email` or `role`. */
export interface AuthorProfile {
  id: string
  name: string
  avatarUrl?: string
}

export interface ArticleData {
  id: string
  slug: string
  title: string
  excerpt?: string
  featuredImage?: MediaAsset
  author?: AuthorProfile
  /** UTC ISO-8601 string ending in `Z`. */
  publishedAt?: string
  isPaid?: boolean
}

export interface ThemeManifest {
  name: string
  version: string
  license: 'MIT' | 'Apache-2.0'
  zones: readonly string[]
  entry: string
}

export interface IslandProps {
  slotKey: string
  initialValue?: string
  className?: string
  style?: Readonly<Record<string, string | number>>
}
