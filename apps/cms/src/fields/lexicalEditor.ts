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
    LinkFeature({ enabledCollections: linkCollections }),
    UploadFeature({ collections: { [uploadCollection]: { fields: [] } } }),
    EXPERIMENTAL_TableFeature(),
    BlocksFeature({ blocks }),
    HTMLConverterFeature({}),
  ];
}

export function createLexicalEditor(options: CreateLexicalEditorOptions = {}) {
  return lexicalEditor({ features: () => buildLexicalEditorFeatures(options) });
}
