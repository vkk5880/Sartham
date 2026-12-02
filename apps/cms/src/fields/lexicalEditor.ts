import type { CollectionSlug } from 'payload';
import {
  BlockquoteFeature,
  BlocksFeature,
  BoldFeature,
  EXPERIMENTAL_TableFeature,
  FixedToolbarFeature,
  HTMLConverterFeature,
  HeadingFeature,
  HorizontalRuleFeature,
  ItalicFeature,
  LinkFeature,
  OrderedListFeature,
  StrikethroughFeature,
  UnderlineFeature,
  UnorderedListFeature,
  UploadFeature,
  lexicalEditor,
} from '@payloadcms/richtext-lexical';
import type { FeatureProviderServer } from '@payloadcms/richtext-lexical';
import type { Block } from 'payload';
import { DEFAULT_LEXICAL_BLOCKS } from '@/fields/lexical/blocks';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type LexicalFeatureList = FeatureProviderServer<any, any, any>[];

export interface CreateLexicalEditorOptions {
  /** Block schemas for `BlocksFeature`. Defaults to callout and code. */
  blocks?: Block[];
  /** Collections whose documents link internally. Defaults to pages and posts. */
  internalLinkCollections?: string[];
  /** Upload collection slug. Defaults to media. */
  uploadCollection?: string;
}

export function buildLexicalEditorFeatures(options: CreateLexicalEditorOptions = {}): LexicalFeatureList {
  const blocks = options.blocks ?? DEFAULT_LEXICAL_BLOCKS;
  const linkCollections = options.internalLinkCollections ?? ['pages', 'posts'];
  const uploadCollection = options.uploadCollection ?? 'media';
  return [
    FixedToolbarFeature(),
    HeadingFeature({ enabledHeadingSizes: ['h1', 'h2', 'h3', 'h4'] }),
    BoldFeature(),
    ItalicFeature(),
    UnderlineFeature(),
    StrikethroughFeature(),
    UnorderedListFeature(),
    OrderedListFeature(),
    BlockquoteFeature(),
    HorizontalRuleFeature(),
    LinkFeature({ enabledCollections: linkCollections as CollectionSlug[] }),
    UploadFeature({ collections: { [uploadCollection]: { fields: [] } } }),
    EXPERIMENTAL_TableFeature(),
    BlocksFeature({ blocks }),
    HTMLConverterFeature({}),
  ];
}

export function createLexicalEditor(options: CreateLexicalEditorOptions = {}) {
  return lexicalEditor({ features: () => buildLexicalEditorFeatures(options) });
}

// eslint-disable-next-line no-control-regex
const URL_CONTROL_OR_SPACE = /[\u0000-\u0020\u007f-\u009f\u00ad\u200b-\u200f\u2028\u2029\u2060\ufeff]/;
const UNSAFE_HTML_TAG = /<\s*\/?\s*(script|iframe|object|embed|style|link|meta|base|form|svg|math)\b/i;
const INLINE_HANDLER = /<[^>]*\son[a-z]+\s*=/i;
const URL_KEYS = new Set(['url', 'href', 'src']);

/**
 * Pure URL-safety check shared by save validation. Same allowlist as `sanitizeHref`
 * (`#anchor`, `/path`, `http(s)://`, `mailto:`), but it rejects instead of rewriting.
 * Control characters, whitespace, `//` and `/\` prefixes, and every other scheme fail.
 */
export function isSafeContentUrl(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  if (value === '') return true;
  if (URL_CONTROL_OR_SPACE.test(value)) return false;
  if (value.startsWith('#')) return true;
  if (value.startsWith('//') || value.startsWith('/\\')) return false;
  if (value.startsWith('/')) return true;
  const lower = value.toLowerCase();
  return lower.startsWith('https://') || lower.startsWith('http://') || lower.startsWith('mailto:');
}

/** Raw script or unsafe HTML markup inside plain text. */
export function hasUnsafeHtmlText(value: string): boolean {
  return UNSAFE_HTML_TAG.test(value) || INLINE_HANDLER.test(value);
}

type AnyRecord = Record<string, unknown>;

/**
 * Walks a Lexical document and returns the first problem found, or `null` when safe.
 * Code nodes and code blocks hold literal source and are skipped for the HTML check only.
 */
export function findUnsafeLexicalContent(value: unknown, path = 'content'): string | null {
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      const found = findUnsafeLexicalContent(value[i], `${path}[${i}]`);
      if (found) return found;
    }
    return null;
  }
  if (!value || typeof value !== 'object') return null;
  const node = value as AnyRecord;
  const isCode = node.type === 'code' || node.blockType === 'code';
  for (const [key, child] of Object.entries(node)) {
    if (typeof child === 'string') {
      if (URL_KEYS.has(key)) {
        if (!isSafeContentUrl(child)) return `Unsafe URL at ${path}.${key}.`;
      } else if (!isCode && hasUnsafeHtmlText(child)) {
        return `Unsafe HTML or script text at ${path}.${key}.`;
      }
    } else if (child && typeof child === 'object') {
      const found = findUnsafeLexicalContent(child, `${path}.${key}`);
      if (found) return found;
    }
  }
  return null;
}
