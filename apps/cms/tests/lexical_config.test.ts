import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  CALLOUT_TONE_OPTIONS,
  CODE_LANGUAGE_OPTIONS,
  DEFAULT_LEXICAL_BLOCKS,
  LexicalCalloutBlock,
  LexicalCodeBlock,
} from '@/fields/lexical/blocks';
import { buildLexicalEditorFeatures, createLexicalEditor } from '@/fields/lexicalEditor';
import { Posts } from '@/collections/Posts';

const root = path.resolve(__dirname, '..');

function selectValues(block: { fields: unknown[] }, name: string): string[] {
  const field = block.fields.find((f) => (f as { name?: string }).name === name) as {
    options: { value: string }[];
  };
  return field.options.map((o) => o.value);
}

describe('lexical blocks', () => {
  it('defines callout with four tones', () => {
    expect(LexicalCalloutBlock.slug).toBe('callout');
    expect(selectValues(LexicalCalloutBlock, 'tone')).toEqual(['info', 'warning', 'tip', 'quote']);
    expect([...CALLOUT_TONE_OPTIONS]).toEqual(['info', 'warning', 'tip', 'quote']);
  });
  it('defines code with eight languages', () => {
    expect(LexicalCodeBlock.slug).toBe('code');
    expect(selectValues(LexicalCodeBlock, 'language')).toEqual([...CODE_LANGUAGE_OPTIONS]);
    expect(CODE_LANGUAGE_OPTIONS).toHaveLength(8);
  });
  it('exports both blocks as defaults', () => {
    expect(DEFAULT_LEXICAL_BLOCKS.map((b) => b.slug)).toEqual(['callout', 'code']);
  });
});

describe('createLexicalEditor', () => {
  it('includes the required features', () => {
    const keys = buildLexicalEditorFeatures().map((f) => f.key);
    for (const k of ['blocks', 'upload', 'heading', 'link', 'experimental_table']) {
      expect(keys).toContain(k);
    }
    expect(keys.some((k) => /html/i.test(k))).toBe(true);
  });
  it('returns an editor adapter provider', () => {
    expect(typeof createLexicalEditor()).toBe('function');
  });
  it('is used by Posts.content', () => {
    const content = Posts.fields.find((f) => 'name' in f && f.name === 'content') as { editor?: unknown };
    expect(content.editor).toBeDefined();
  });
  it('is the default editor in payload.config.ts', () => {
    const src = readFileSync(path.join(root, 'src/payload.config.ts'), 'utf8');
    expect(src).toContain('editor: createLexicalEditor()');
  });
});

describe('plane isolation', () => {
  it('components/lexical never imports fields/lexical', () => {
    const dir = path.join(root, 'src/components/lexical');
    let files: string[] = [];
    try {
      files = readdirSync(dir).filter((f) => /\.tsx?$/.test(f));
    } catch {
      files = [];
    }
    for (const f of files) {
      expect(readFileSync(path.join(dir, f), 'utf8')).not.toMatch(/@\/fields\/lexical|fields\/lexicalEditor/);
    }
  });
});
