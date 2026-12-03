/** Server-only barrel. Never import from a `'use client'` module. */
import { SeoSettings } from './plugin';

export * from './plugin';
export * from './pipeline';
export * from './onRequest';
export * from './jsonLd';
export * from './sitemap';

export const seoFeature = { slug: 'seo', collections: [], globals: [SeoSettings] } as const;
