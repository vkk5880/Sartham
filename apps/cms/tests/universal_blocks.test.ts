// @vitest-environment node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sqliteAdapter } from '@payloadcms/db-sqlite';
import { buildConfig, getPayload, type Payload } from 'payload';
import { Pages } from '@/collections/Pages';
import {
  UNIVERSAL_BLOCKS,
  UNIVERSAL_BLOCK_SLUGS,
  getUniversalBlockBySlug,
  universalBlocks,
} from '@/blocks';

const SLUGS = [
  'hero',
  'feature-grid',
  'feature-split',
  'pricing-table',
  'stats-band',
  'logo-cloud',
  'faq-accordion',
  'contact-form',
  'collection-query',
];

const SAMPLES: Record<string, Record<string, unknown>> = {
  hero: { heading: 'Hello' },
  'feature-grid': { items: [{ title: 'One' }] },
  'feature-split': { heading: 'Split', bullets: [{ label: 'a' }] },
  'pricing-table': { plans: [{ name: 'Pro', price: '$9', features: [{ label: 'x' }] }] },
  'stats-band': { stats: [{ value: '1', label: 'one' }] },
  'logo-cloud': { logos: [{ name: 'Acme', imageUrl: 'https://example.com/a.png' }] },
  'faq-accordion': { items: [{ question: 'q', answer: 'a' }] },
  'contact-form': {},
  'collection-query': {},
};

const makeBlock = (slug: string) => ({ blockType: slug, ...SAMPLES[slug] });

describe('universal blocks registry', () => {
  it('registers nine blocks with matching slugs', () => {
    expect(universalBlocks).toHaveLength(9);
    expect(Object.keys(UNIVERSAL_BLOCKS)).toHaveLength(9);
    expect([...UNIVERSAL_BLOCK_SLUGS]).toEqual(SLUGS);
    expect(universalBlocks.map((b) => b.slug)).toEqual(SLUGS);
    expect(getUniversalBlockBySlug('hero')?.slug).toBe('hero');
    expect(getUniversalBlockBySlug('toString')).toBeUndefined();
  });

  it('wires Pages.blocks with blockReferences and blocksAsJSON', () => {
    const field = Pages.fields.find((f) => 'name' in f && f.name === 'blocks') as any;
    expect(field.type).toBe('blocks');
    expect(field.blockReferences).toBe(universalBlocks);
    expect(field.blocks).toEqual([]);
    expect(field.admin.initCollapsed).toBe(true);
    expect(field.custom.blocksAsJSON).toBe(true);
    expect(Pages.admin?.defaultColumns).toContain('quickActions');
  });
});

describe('Pages blocks on a temp SQLite database', () => {
  let dir: string;
  let payload: Payload;

  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'universal-blocks-'));
    const config = await buildConfig({
      secret: 'universal-blocks-test-secret',
      collections: [
        { slug: 'forms', fields: [{ name: 'title', type: 'text' }] },
        Pages,
      ],
      db: sqliteAdapter({
        client: { url: pathToFileURL(path.join(dir, 'test.db')).href },
        blocksAsJSON: true,
        push: true,
      }),
    });
    payload = await getPayload({ config });
  }, 60_000);

  afterAll(async () => {
    await (payload?.db as any)?.destroy?.();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('saves and reads back a page with all nine blocks', async () => {
    const blocks = SLUGS.map(makeBlock);
    const created = await payload.create({
      collection: 'pages',
      data: { title: 'All', slug: 'all-blocks', blocks, _status: 'draft' } as any,
      draft: true,
      overrideAccess: true,
    });
    const found = await payload.findByID({ collection: 'pages', id: created.id, draft: true, overrideAccess: true });
    const read = (found as any).blocks as Array<{ blockType: string }>;
    expect(read.map((b) => b.blockType)).toEqual(SLUGS);
  });

  it('saves and reads back a 50-block page', async () => {
    const blocks = Array.from({ length: 50 }, (_, i) => makeBlock(SLUGS[i % SLUGS.length]));
    const created = await payload.create({
      collection: 'pages',
      data: { title: 'Fifty', slug: 'fifty-blocks', blocks, _status: 'draft' } as any,
      draft: true,
      overrideAccess: true,
    });
    const found = await payload.findByID({ collection: 'pages', id: created.id, draft: true, overrideAccess: true });
    expect((found as any).blocks).toHaveLength(50);
  });

  it('creates zero pages_blocks_* tables', async () => {
    const res = await (payload.db as any).client.execute(
      "SELECT name FROM sqlite_master WHERE type='table' AND name LIKE '%pages_blocks_%'",
    );
    expect(res.rows).toHaveLength(0);
  });
});
