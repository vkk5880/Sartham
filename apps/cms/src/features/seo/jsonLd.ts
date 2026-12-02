/**
 * News-oriented JSON-LD. The M2C builders are re-exported, not copied. Pure: no request APIs.
 * A paid article never contributes `content` text; only title, excerpt and image feed the graph.
 */
import {
  buildArticleJsonLd,
  buildBreadcrumbJsonLd,
  buildProductJsonLd,
  buildWebPageJsonLd,
  findUnsafeJsonLdUrl,
  isSafeJsonLdUrl,
  serializeJsonLd,
  type ArticleJsonLdInput,
  type ProductJsonLdInput,
} from '@/lib/seo/jsonLd';

export {
  buildArticleJsonLd,
  buildBreadcrumbJsonLd,
  buildProductJsonLd,
  buildWebPageJsonLd,
  findUnsafeJsonLdUrl,
  isSafeJsonLdUrl,
  serializeJsonLd,
};
export type { ArticleJsonLdInput, ProductJsonLdInput };

export type NewsArticleJsonLdInput = ArticleJsonLdInput;

/** `NewsArticle` graph. Paid articles carry `isAccessibleForFree: false` and a paywalled section marker. */
export function buildNewsArticleJsonLd(input: NewsArticleJsonLdInput): Record<string, unknown> {
  const { content: _content, ...article } = input.article as typeof input.article & { content?: unknown };
  void _content;
  const base = buildArticleJsonLd({ ...input, article });
  const graph: Record<string, unknown> = { ...base, '@type': ['NewsArticle', 'Article'], url: input.canonicalUrl };
  if ((input.article as { isPaid?: boolean }).isPaid !== false) {
    graph.isAccessibleForFree = false;
    graph.hasPart = { '@type': 'WebPageElement', isAccessibleForFree: false, cssSelector: '[data-paywall-content]' };
  }
  return graph;
}

export interface OfferProductJsonLdInput extends ProductJsonLdInput {
  price: number | string;
  currency: string;
}

/** Product graph with a mandatory offer. */
export function buildOfferProductJsonLd(input: OfferProductJsonLdInput): Record<string, unknown> {
  return buildProductJsonLd({ availability: 'InStock', ...input });
}
