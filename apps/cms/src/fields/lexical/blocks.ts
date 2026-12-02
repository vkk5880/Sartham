import type { Block } from 'payload';

/** Server/schema-only. `components/lexical/*` must never import this module. */
export const CALLOUT_TONE_OPTIONS = ['info', 'warning', 'tip', 'quote'] as const;
export const CODE_LANGUAGE_OPTIONS = ['ts', 'tsx', 'js', 'go', 'css', 'bash', 'json', 'sql'] as const;

export type LexicalCalloutTone = (typeof CALLOUT_TONE_OPTIONS)[number];
export type LexicalCodeLanguage = (typeof CODE_LANGUAGE_OPTIONS)[number];

export const LexicalCalloutBlock: Block = {
  slug: 'callout',
  interfaceName: 'LexicalCalloutBlock',
  labels: { singular: 'Callout', plural: 'Callouts' },
  fields: [
    {
      name: 'tone',
      type: 'select',
      defaultValue: 'info',
      options: CALLOUT_TONE_OPTIONS.map((value) => ({ label: value, value })),
    },
    { name: 'title', type: 'text' },
    { name: 'body', type: 'textarea', required: true },
  ],
};

export const LexicalCodeBlock: Block = {
  slug: 'code',
  interfaceName: 'LexicalCodeBlock',
  labels: { singular: 'Code', plural: 'Code blocks' },
  fields: [
    {
      name: 'language',
      type: 'select',
      defaultValue: 'ts',
      options: CODE_LANGUAGE_OPTIONS.map((value) => ({ label: value, value })),
    },
    { name: 'filename', type: 'text' },
    { name: 'code', type: 'textarea', required: true },
  ],
};

export const DEFAULT_LEXICAL_BLOCKS: Block[] = [LexicalCalloutBlock, LexicalCodeBlock];
