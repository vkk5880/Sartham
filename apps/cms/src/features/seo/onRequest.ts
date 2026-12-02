/**
 * Request-time metadata for `generateMetadata`. Pure of request APIs: callers pass `searchParams` in.
 * Only `?page=` is indexable. Every other query parameter is dropped from canonicals.
 */
import type { Metadata } from 'next';
import { resolveThreeTierSeoMeta } from '@/features/seo/pipeline';

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec => typeof v === 'object' && v !== null && !Array.isArray(v);

export const SEO_METADATA_ON_REQUEST_HOOK = 'seo:metadata:on-request';

export type SearchParamsInput = Record<string, string | string[] | undefined>;

export interface PriceData {
  price: number | string;
  currency: string;
}

export type DynamicSeoHook = (metadata: Metadata, input: DynamicMetadataInput) => Metadata | Promise<Metadata>;

export interface DynamicMetadataInput {
  pathname: string;
  searchParams?: SearchParamsInput;
  siteUrl: string;
  siteName: string;
  doc?: Rec | null;
  seoDefaults?: Rec | null;
  siteDefaults?: Rec | null;
  totalPages?: number;
  isPreview?: boolean;
  isPrivate?: boolean;
  priceData?: PriceData;
  onRequestHook?: DynamicSeoHook;
  openGraphType?: 'website' | 'article';
}

const hooks: DynamicSeoHook[] = [];

/** Registers a plugin hook that may adjust metadata after the defaults are built. */
export function registerDynamicSeoHook(hook: DynamicSeoHook): () => void {
  hooks.push(hook);
  return () => {
    const index = hooks.indexOf(hook);
    if (index >= 0) hooks.splice(index, 1);
  };
}

export function clearDynamicSeoHooks(): void {
  hooks.length = 0;
}

type PageState = { kind: 'none' } | { kind: 'first' } | { kind: 'page'; page: number } | { kind: 'invalid' };

/** Parses `?page=`. Duplicate keys must agree. Only canonical positive integers are valid. */
function readPage(searchParams: SearchParamsInput | undefined, totalPages: number | undefined): PageState {
  if (!searchParams || !Object.hasOwn(searchParams, 'page')) return { kind: 'none' };
  const raw = searchParams.page;
  if (raw === undefined) return { kind: 'none' };
  const values = Array.isArray(raw) ? raw : [raw];
  if (values.length === 0) return { kind: 'invalid' };
  if (new Set(values).size !== 1) return { kind: 'invalid' };
  const value = values[0];
  if (typeof value !== 'string' || !/^[1-9]\d{0,8}$/.test(value)) return { kind: 'invalid' };
  const page = Number(value);
  if (page === 1) return { kind: 'first' };
  if (totalPages !== undefined && page > totalPages) return { kind: 'invalid' };
  return { kind: 'page', page };
}

function joinOrigin(siteUrl: string, pathname: string): string {
  const base = siteUrl.replace(/\/+$/, '');
  return pathname === '/' ? `${base}/` : `${base}${pathname}`;
}

export async function resolveDynamicMetadata(input: DynamicMetadataInput): Promise<Metadata> {
  const doc = isRec(input.doc) ? input.doc : {};
  const collectionSlug = input.pathname.startsWith('/blog/') ? 'posts' : 'pages';
  const resolved = resolveThreeTierSeoMeta({
    doc,
    collectionSlug,
    siteDefaults: input.siteDefaults,
    seoDefaults: input.seoDefaults,
    baseUrl: input.siteUrl,
  });

  const meta = isRec(doc.meta) ? doc.meta : {};
  const manualCanonical = typeof meta.canonicalUrl === 'string' && meta.canonicalUrl.trim() !== '' ? meta.canonicalUrl.trim() : undefined;
  const baseCanonical = manualCanonical ?? joinOrigin(input.siteUrl, input.pathname);

  const page = readPage(input.searchParams, input.totalPages);
  let canonical = baseCanonical;
  let title = resolved.title;
  let robots: { index: boolean; follow: boolean } = { index: true, follow: true };

  if (page.kind === 'page') {
    canonical = `${baseCanonical}?page=${page.page}`;
    title = `Page ${page.page} | ${input.siteName}`;
  } else if (page.kind === 'invalid') {
    robots = { index: false, follow: true };
  }
  if (resolved.noIndex) robots = { index: false, follow: false };
  if (input.isPreview === true || input.isPrivate === true) robots = { index: false, follow: false };

  const description = resolved.description;
  const image = resolved.image?.url;
  const images = image ? [{ url: image, ...(resolved.image?.alt ? { alt: resolved.image.alt } : {}) }] : undefined;

  const metadata: Metadata = {
    title,
    ...(description ? { description } : {}),
    alternates: { canonical },
    robots,
    openGraph: {
      type: input.openGraphType ?? 'website',
      title,
      ...(description ? { description } : {}),
      url: canonical,
      siteName: input.siteName,
      ...(images ? { images } : {}),
    },
    twitter: {
      card: image ? 'summary_large_image' : 'summary',
      title,
      ...(description ? { description } : {}),
      ...(image ? { images: [image] } : {}),
    },
    ...(input.priceData
      ? {
          other: {
            'product:price:amount': String(input.priceData.price),
            'product:price:currency': input.priceData.currency,
          },
        }
      : {}),
  };

  let out = metadata;
  for (const hook of [...hooks, ...(input.onRequestHook ? [input.onRequestHook] : [])]) {
    out = { ...out, ...(await hook(out, input)) };
  }
  return out;
}
