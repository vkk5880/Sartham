import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { resolveRuntimeDbModule } from '@/db/resolveRuntimeDbModule';
import {
  DEFAULT_POSTGRES_SCHEMA,
  MAX_SQL_IDENTIFIER_BYTES,
  RESERVED_SYSTEM_COLUMNS,
  assertSafeSqlIdentifier,
  boundSqlIdentifier,
  generateAlterAddColumnSQL,
  generateArchiveTableSQL,
  generateCreateIndexSQL,
  generateCreateTableSQL,
  getDynamicTableName,
  mapFieldToSqlType,
  qualifyTableName,
  quoteSqlIdentifier,
} from '@/lib/schemas/ddl';

const f = (name: string, type: string, extra: Record<string, unknown> = {}) => ({ name, type, liveSlotPublic: false, ...extra });
const events = {
  slug: 'events',
  fields: [f('title', 'text'), f('price', 'number'), f('is_featured', 'boolean'), f('metadata', 'json'), f('code', 'text', { validation: { unique: true } })],
};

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

describe('create table and indexes', () => {
  it('emits SQLite DDL with system columns and dialect types', () => {
    const sql = generateCreateTableSQL(events, 'sqlite');
    expect(sql).toMatch(/^CREATE TABLE IF NOT EXISTS "ext_events" \(/);
    expect(sql).toContain('"id" INTEGER PRIMARY KEY AUTOINCREMENT');
    expect(sql).toContain('"slug" TEXT NOT NULL UNIQUE');
    expect(sql).toContain(`"status" TEXT NOT NULL DEFAULT 'draft'`);
    expect(sql).toContain('"ai_batch_id" TEXT');
    expect(sql).toContain('"created_at"');
    expect(sql).toContain('"updated_at"');
    expect(sql).toContain('"price" REAL');
    expect(sql).toContain('"is_featured" INTEGER');
    expect(sql).toContain('"metadata" TEXT');
  });

  it('emits schema-qualified PostgreSQL DDL', () => {
    const sql = generateCreateTableSQL(events, 'postgres', { pgSchema: 'tenant_a' });
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS "tenant_a"."ext_events"');
    expect(sql).toContain('"price" DOUBLE PRECISION');
    expect(sql).toContain('"is_featured" BOOLEAN');
    expect(sql).toContain('"metadata" JSONB');
    expect(generateCreateTableSQL(events, 'postgres')).toContain(`"${DEFAULT_POSTGRES_SCHEMA}"."ext_events"`);
  });

  it('emits unique indexes for slug and unique fields', () => {
    const idx = generateCreateIndexSQL(events, 'postgres');
    expect(idx).toContain('CREATE UNIQUE INDEX IF NOT EXISTS "ext_events_code_uidx" ON "public"."ext_events" ("code");');
    expect(idx).toContain('CREATE UNIQUE INDEX IF NOT EXISTS "ext_events_slug_uidx" ON "public"."ext_events" ("slug");');
    expect(generateCreateIndexSQL(events, 'sqlite').every((s) => s.includes(' ON "ext_events" '))).toBe(true);
  });

  it('runs against a real SQLite database', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cms-ddl-'));
    const { createClient } = resolveRuntimeDbModule<{ createClient(c: { url: string }): any }>('@libsql/client', '@payloadcms/db-sqlite');
    const client = createClient({ url: pathToFileURL(path.join(dir, 't.db')).href });
    try {
      await client.execute(generateCreateTableSQL(events, 'sqlite'));
      for (const s of generateCreateIndexSQL(events, 'sqlite')) await client.execute(s);
      // idempotent
      await client.execute(generateCreateTableSQL(events, 'sqlite'));
      await client.execute("INSERT INTO ext_events (slug, title, price) VALUES ('a', 'A', 1.5)");
      await client.execute(generateAlterAddColumnSQL('events', f('capacity', 'number'), 'sqlite'));
      const cols = (await client.execute('PRAGMA table_info("ext_events")')).rows.map((r: any) => r.name);
      expect(cols).toEqual([...RESERVED_SYSTEM_COLUMNS, 'title', 'price', 'is_featured', 'metadata', 'code', 'capacity']);
      const indexes = (await client.execute('PRAGMA index_list("ext_events")')).rows.map((r: any) => r.name);
      expect(indexes).toEqual(expect.arrayContaining(['ext_events_code_uidx', 'ext_events_slug_uidx', 'ext_events_status_idx']));
      expect(Number((await client.execute('SELECT COUNT(*) AS n FROM ext_events')).rows[0].n)).toBe(1);
      await client.execute(generateArchiveTableSQL('events', 'sqlite', { timestamp: '2026-12-02T10:11:12Z' }));
      const tables = (await client.execute("SELECT name FROM sqlite_master WHERE type='table'")).rows.map((r: any) => r.name);
      expect(tables).toContain('ext_events_arch_20261202101112');
    } finally {
      client.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('identifier bounds', () => {
  it('keeps long table, index and archive names within 63 bytes without collisions', () => {
    for (const len of [58, 59, 60, 61, 62]) {
      const slug = 'a'.repeat(len - 1) + 'b';
      const table = getDynamicTableName(slug);
      expect(Buffer.byteLength(table)).toBeLessThanOrEqual(MAX_SQL_IDENTIFIER_BYTES);
      expect(assertSafeSqlIdentifier(table)).toBe(table);
      if (len + 4 > 63) expect(table).toMatch(/_[a-f0-9]{8}$/);
      const archive = generateArchiveTableSQL(slug, 'postgres');
      const target = /RENAME TO "([^"]+)"/.exec(archive)?.[1] ?? '';
      expect(Buffer.byteLength(target)).toBeLessThanOrEqual(63);
      for (const s of generateCreateIndexSQL({ slug, fields: [f('code', 'text', { validation: { unique: true } })] }, 'sqlite')) {
        const idx = /INDEX IF NOT EXISTS "([^"]+)"/.exec(s)?.[1] ?? '';
        expect(Buffer.byteLength(idx)).toBeLessThanOrEqual(63);
      }
    }
    const a = getDynamicTableName('x'.repeat(60) + 'aa');
    const b = getDynamicTableName('x'.repeat(60) + 'bb');
    expect(a).not.toBe(b);
  });

  it('rejects injection payloads', () => {
    for (const bad of ['events; DROP TABLE users--', 'price";--', 'bad-name', 'select', 'Upper']) {
      expect(() => quoteSqlIdentifier(bad), bad).toThrow();
      expect(() => generateCreateTableSQL({ slug: 'events', fields: [f(bad, 'text')] }, 'sqlite'), bad).toThrow();
    }
    expect(() => generateCreateTableSQL({ slug: 'events', fields: [f('slug', 'text')] }, 'sqlite')).toThrow(/reserved/);
    expect(() => getDynamicTableName('events; DROP TABLE users--')).toThrow();
    expect(() => qualifyTableName('ext_events', 'postgres', 'bad-schema')).toThrow();
  });
});

describe('alter and archive', () => {
  it('only adds columns and guards required fields and type changes', () => {
    expect(generateAlterAddColumnSQL('events', f('capacity', 'number'), 'postgres')).toBe(
      'ALTER TABLE "public"."ext_events" ADD COLUMN "capacity" DOUBLE PRECISION;',
    );
    expect(() => generateAlterAddColumnSQL('events', f('venue', 'text', { required: true }), 'sqlite')).toThrow(/default/);
    expect(generateAlterAddColumnSQL('events', f('venue', 'text', { required: true, defaultValue: "O'Brien" }), 'sqlite')).toContain(
      `NOT NULL DEFAULT 'O''Brien'`,
    );
    expect(() => generateAlterAddColumnSQL('events', f('price', 'text'), 'sqlite', { existingField: { type: 'number' } })).toThrow(/type/);
  });

  it('archives with RENAME TO and an unqualified target', () => {
    const sql = generateArchiveTableSQL('events', 'postgres', { timestamp: '2026-12-02T10:11:12Z' });
    expect(sql).toBe('ALTER TABLE "public"."ext_events" RENAME TO "ext_events_arch_20261202101112";');
    expect(sql).not.toMatch(/DROP/i);
  });

  it('maps every builtin type', () => {
    expect(mapFieldToSqlType({ type: 'tags' }, 'postgres')).toBe('JSONB');
    expect(mapFieldToSqlType({ type: 'relationship', hasMany: true }, 'sqlite')).toBe('TEXT');
    expect(mapFieldToSqlType({ type: 'date' }, 'postgres')).toBe('TIMESTAMPTZ');
  });
});

describe('properties', () => {
  it('Feature: v1-m4, Property 8: identifiers are always safe, at most 63 bytes, and idempotent', () => {
    const r = rng(8);
    const alphabet = 'abcXYZ019_-; "\'.$éß';
    for (let i = 0; i < 300; i++) {
      const len = 1 + Math.floor(r() * 120);
      const input = Array.from({ length: len }, () => alphabet[Math.floor(r() * alphabet.length)]).join('');
      const out = boundSqlIdentifier(input);
      expect(Buffer.byteLength(out)).toBeLessThanOrEqual(63);
      expect(out).toMatch(/^[a-z][a-z0-9_]{1,62}$/);
      expect(boundSqlIdentifier(input)).toBe(out);
      expect(boundSqlIdentifier(out)).toBe(out);
      expect(() => assertSafeSqlIdentifier(out)).not.toThrow();
    }
  });

  it('Feature: v1-m4, Property 9: emitted DDL never contains DROP TABLE or DROP COLUMN', () => {
    const r = rng(9);
    const types = ['text', 'number', 'boolean', 'date', 'json', 'tags', 'select', 'relationship'];
    for (let i = 0; i < 150; i++) {
      const fields = Array.from({ length: 1 + Math.floor(r() * 8) }, (_, j) =>
        f(`c${j}_${Math.floor(r() * 1000)}`, types[Math.floor(r() * types.length)] as string, r() > 0.7 ? { validation: { unique: true } } : {}),
      );
      const slug = `t${Math.floor(r() * 1e6)}`;
      const dialect = r() > 0.5 ? 'postgres' : 'sqlite';
      const all = [
        generateCreateTableSQL({ slug, fields }, dialect),
        ...generateCreateIndexSQL({ slug, fields }, dialect),
        generateAlterAddColumnSQL(slug, f(`added_${i}`, 'text'), dialect),
        generateArchiveTableSQL(slug, dialect),
      ];
      for (const s of all) expect(s).not.toMatch(/DROP\s+(TABLE|COLUMN)/i);
    }
  });
});
