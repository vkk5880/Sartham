import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bootPayload, type PayloadHarness } from './helpers/payloadHarness';
import { GET, POST } from '@/app/api/live-slots/route';
import { actorFromUser, createEntry } from '@/lib/schemas/extQueryExecutor';
import {
  LIVE_SLOT_FIELD_REGEX,
  LIVE_SLOT_ID_REGEX,
  LIVE_SLOT_TABLE_REGEX,
  MAX_LIVE_SLOT_KEY_LENGTH,
  formatCustomLiveSlotToken,
  parseCustomEntryLiveSlotKey,
  resolveCustomEntryLiveSlots,
} from '@/lib/schemas/liveSlotResolver';
import { publishSchema } from '@/lib/schemas/schemaLifecycle';

const FIXTURE = path.resolve(__dirname, 'fixtures/liveslot_custom_keys.golden.json');
/** SHA-256 of the fixture text before V1-M4 appended its `customEntry` section (the V1-M2C sections). */
const M2C_PREFIX_SHA256 = '05a805fa64d649e25d827857adc7a558b89c248be4e460aeb8e68ce98facf18e';

const editor = actorFromUser({ id: 1, roles: ['editor'] });
const publicRead = { read: 'public', create: 'editor', update: 'editor', delete: 'editor' };
let h: PayloadHarness;

const get = async (keys: string) => GET(new Request(`http://cms.test/api/live-slots?keys=${encodeURIComponent(keys)}`));
const post = async (body: unknown) => POST(new Request('http://cms.test/api/live-slots', { method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body) }));

function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

beforeAll(async () => {
  h = await bootPayload('cms-m4-liveslot-');
  await publishSchema(h.payload, {
    definition: {
      slug: 'job-listings',
      label: 'Jobs',
      rbacRules: publicRead,
      fields: [
        { name: 'jobTitle', type: 'text', liveSlotPublic: true },
        { name: 'salary', type: 'number', liveSlotPublic: false },
        { name: 'notes', type: 'text' },
      ],
    },
  });
  await publishSchema(h.payload, {
    definition: { slug: 'events', label: 'Events', storageEngine: 'table', rbacRules: publicRead, fields: [{ name: 'ticket_price', type: 'number', liveSlotPublic: true }, { name: 'secret_code', type: 'text' }] },
  });
  await publishSchema(h.payload, {
    definition: { slug: 'private-things', label: 'Private', rbacRules: { ...publicRead, read: 'editor' }, fields: [{ name: 'title', type: 'text', liveSlotPublic: true }] },
  });
  await createEntry(h.payload, 'job-listings', { slug: 'senior-eng', status: 'published', jobTitle: 'Senior Engineer', salary: 100, notes: 'n' }, editor);
  await createEntry(h.payload, 'job-listings', { slug: 'draft-job', status: 'draft', jobTitle: 'Hidden' }, editor);
  await createEntry(h.payload, 'events', { slug: 'launch-conf', status: 'published', ticket_price: 99, secret_code: 'x' }, editor);
  await createEntry(h.payload, 'private-things', { slug: 'p1', status: 'published', title: 'Nope' }, editor);
  await h.payload.create({
    collection: '_custom_schemas',
    data: { slug: 'drafty-schema', label: 'Drafty', status: 'draft', rbacRules: publicRead, fields: [{ name: 'title', type: 'text', liveSlotPublic: true }] },
    overrideAccess: true,
    context: { viaSchemaLifecycle: true },
  });
}, 120_000);
afterAll(async () => h?.cleanup());

describe('/api/live-slots custom entries', () => {
  it('resolves jsonb and table keys with no-store and no Set-Cookie', async () => {
    const res = await get('job-listings:jobTitle:senior-eng,ext_events:ticket_price:launch-conf');
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('set-cookie')).toBeNull();
    expect((await res.json()).values).toEqual({ 'job-listings:jobTitle:senior-eng': 'Senior Engineer', 'ext_events:ticket_price:launch-conf': 99 });
    const byPost = await post({ slots: ['job-listings:jobTitle:senior-eng', { collection: 'ext_events', field: 'ticket_price', id: 'launch-conf' }] });
    expect(Object.keys((await byPost.json()).values)).toHaveLength(2);
  });

  it('returns nothing unless all four gates hold', async () => {
    const values = (await (await get('job-listings:salary:senior-eng,job-listings:notes:senior-eng,job-listings:jobTitle:draft-job,private-things:title:p1,drafty-schema:title:x,ext_events:secret_code:launch-conf,events:ticket_price:launch-conf')).json()).values;
    expect(values).toEqual({});
  });

  it('keeps integer id and slug predicates apart', async () => {
    const id = (await h.payload.find({ collection: 'custom_entries', where: { slug: { equals: 'senior-eng' } }, overrideAccess: true })).docs[0].id;
    const res = await resolveCustomEntryLiveSlots(h.payload, [`job-listings:jobTitle:${id}`, 'job-listings:jobTitle:not-a-number', `ext_events:ticket_price:1`]);
    expect(res[`job-listings:jobTitle:${id}`]).toBe('Senior Engineer');
    expect(res['job-listings:jobTitle:not-a-number']).toBeUndefined();
    expect(res['ext_events:ticket_price:1']).toBe(99);
  });

  it('rejects zero, 51 and oversized key sets', async () => {
    expect((await get('')).status).toBe(400);
    expect((await get(Array.from({ length: 51 }, (_, i) => `job-listings:jobTitle:k${i}`).join(','))).status).toBe(400);
    expect((await get(Array.from({ length: 40 }, () => `job-listings:jobTitle:${'x'.repeat(120)}`).join(','))).status).toBe(400);
    expect((await post('x'.repeat(65 * 1024))).status).toBe(413);
  });
});

describe('golden fixture', () => {
  const text = fs.readFileSync(FIXTURE, 'utf8');
  const golden = JSON.parse(text);

  it('keeps the V1-M2C sections byte-identical', () => {
    const prefix = text.slice(0, text.lastIndexOf(',\n  "customEntry"'));
    expect(createHash('sha256').update(prefix, 'utf8').digest('hex')).toBe(M2C_PREFIX_SHA256);
    expect(Object.keys(golden)).toEqual(['version', 'description', 'encode', 'build', 'wire', 'customEntry']);
  });

  it('accepts or rejects every custom-entry key exactly as recorded', () => {
    for (const v of golden.customEntry.parse) {
      const parsed = parseCustomEntryLiveSlotKey(v.key);
      if (v.valid) expect(parsed, v.key).toEqual({ key: v.key, table: v.table, schemaSlug: v.schemaSlug, storageEngine: v.storageEngine, field: v.field, id: v.id });
      else expect(parsed, v.key).toBeNull();
    }
    for (const v of golden.customEntry.format) expect(formatCustomLiveSlotToken(v.input)).toBe(v.expected);
  });

  it('exposes the grammar constants', () => {
    expect(LIVE_SLOT_TABLE_REGEX.source).toBe('^[a-z][a-z0-9_-]{0,62}$');
    expect(LIVE_SLOT_FIELD_REGEX.source).toBe('^[a-zA-Z][a-zA-Z0-9_]{0,62}$');
    expect(LIVE_SLOT_ID_REGEX.source).toBe('^[a-zA-Z0-9_-]{1,128}$');
    expect(MAX_LIVE_SLOT_KEY_LENGTH).toBe(256);
  });
});

describe('Feature: v1-m4, Property 10: token format and parse round trip', () => {
  it('recovers table, field and id and always rejects custom:* and *:auth', () => {
    const r = rng(10);
    const letters = 'abcdefghij';
    const w = (n: number) => Array.from({ length: n }, () => letters[Math.floor(r() * letters.length)]).join('');
    for (let i = 0; i < 200; i++) {
      const engine = r() > 0.5 ? 'table' : 'jsonb';
      const schemaSlug = engine === 'table' ? `${w(1)}${w(4)}_${w(3)}` : `${w(1)}${w(4)}-${w(3)}`;
      const fieldName = engine === 'table' ? `${w(3)}_${w(2)}` : `${w(3)}${w(1).toUpperCase()}${w(2)}`;
      const entryId = r() > 0.5 ? String(1 + Math.floor(r() * 1e6)) : `${w(3)}-${w(3)}`;
      const token = formatCustomLiveSlotToken({ schemaSlug, storageEngine: engine, fieldName, entryId });
      const key = token.slice('{{live:'.length, -2);
      const parsed = parseCustomEntryLiveSlotKey(key);
      expect(parsed).toMatchObject({ schemaSlug, storageEngine: engine, field: fieldName, id: entryId });
      expect(parseCustomEntryLiveSlotKey(`custom:${w(5)}`)).toBeNull();
      expect(parseCustomEntryLiveSlotKey(`custom:${w(5)}:${w(3)}`)).toBeNull();
      expect(parseCustomEntryLiveSlotKey(`${schemaSlug}:${fieldName}:auth`)).toBeNull();
    }
  });
});
