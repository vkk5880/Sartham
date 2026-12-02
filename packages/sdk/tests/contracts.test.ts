import { describe, expect, it } from 'vitest'
import type {
  ArticleData,
  AuthorProfile,
  IslandProps,
  MediaAsset,
  ThemeManifest,
} from '../src/index'

const media: MediaAsset = {
  id: 'm1',
  url: '/uploads/a.webp',
  alt: 'A',
  width: 800,
  height: 600,
  mimeType: 'image/webp',
  filesize: 1024,
}
const author: AuthorProfile = { id: 'a1', name: 'Ada', avatarUrl: '/uploads/ada.webp' }

describe('SDK core contracts', () => {
  it('accepts a valid ArticleData with nested MediaAsset and AuthorProfile', () => {
    const article: ArticleData = {
      id: 'p1',
      slug: 'hello',
      title: 'Hello',
      excerpt: 'x',
      featuredImage: media,
      author,
      publishedAt: '2026-01-01T00:00:00.000Z',
      isPaid: false,
    }
    expect(article.publishedAt?.endsWith('Z')).toBe(true)
    expect(typeof article.id).toBe('string')
  })

  it('accepts a valid ThemeManifest and IslandProps', () => {
    const mit: ThemeManifest = { name: 't', version: '1.0.0', license: 'MIT', zones: ['header'], entry: 'index.js' }
    const apache: ThemeManifest = { ...mit, license: 'Apache-2.0' }
    const island: IslandProps = { slotKey: 'price', initialValue: '10', className: 'c', style: { color: 'red' } }
    expect([mit.license, apache.license]).toEqual(['MIT', 'Apache-2.0'])
    expect(island.slotKey).toBe('price')
  })

  it('rejects invalid shapes at type level', () => {
    // @ts-expect-error AuthorProfile must not carry email
    const withEmail: AuthorProfile = { id: 'a', name: 'n', email: 'a@b.c' }
    // @ts-expect-error AuthorProfile must not carry role
    const withRole: AuthorProfile = { id: 'a', name: 'n', role: 'editor' }
    // @ts-expect-error numeric id is not allowed
    const numericId: ArticleData = { id: 1, slug: 's', title: 't' }
    // @ts-expect-error slug is required
    const noSlug: ArticleData = { id: '1', title: 't' }
    // @ts-expect-error title is required
    const noTitle: ArticleData = { id: '1', slug: 's' }
    // @ts-expect-error publishedAt must be a string, not a Date
    const dateValue: ArticleData = { id: '1', slug: 's', title: 't', publishedAt: new Date() }
    // @ts-expect-error license is limited to MIT or Apache-2.0
    const badLicense: ThemeManifest = { name: 't', version: '1', license: 'GPL-3.0', zones: [], entry: 'e' }
    expect([withEmail, withRole, numericId, noSlug, noTitle, dateValue, badLicense]).toHaveLength(7)
  })
})
