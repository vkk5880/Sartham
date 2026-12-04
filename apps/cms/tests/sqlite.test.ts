import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Payload } from 'payload';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { resolveRuntimeDbModule } from '@/db/resolveRuntimeDbModule';
import {
  SQLITE_WAL_PRAGMAS,
  applySqlitePragmas,
  createSqliteAdapter,
  getSqliteAdapterConfig,
  type SqliteClient,
} from '@/db/sqlite';

interface LibsqlModule {
  createClient(config: { url: string }): SqliteClient;
}

const ENV_KEYS = [
  'CMS_DATA_DIR',
  'NODE_ENV',
  'PAYLOAD_MIGRATING',
  'PAYLOAD_DROP_DATABASE',
  'DB_DRIVER',
] as const;
const savedEnv: Record<string, string | undefined> = {};
const savedCwd = process.cwd();
const tempDirs: string[] = [];
const closers: Array<() => void> = [];

const plenty = () => ({ bavail: 10_000_000, bsize: 4096 });
const fakePayload = {
  logger: { info: () => {}, warn: () => {}, error: () => {} },
} as unknown as Payload;

function setNodeEnv(value: string): void {
  (process.env as Record<string, string | undefined>).NODE_ENV = value;
}

function makeTemp(): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sqlite-')));
  tempDirs.push(dir);
  return dir;
}

function libsql(): LibsqlModule {
  return resolveRuntimeDbModule<LibsqlModule>('@libsql/client', '@payloadcms/db-sqlite');
}

function pragmaValue(rows: ReadonlyArray<ArrayLike<unknown>>): unknown {
  return rows[0]?.[0];
}

type ConnectedAdapter = {
  client: SqliteClient;
  push: boolean;
  connect: () => Promise<void>;
  beginTransaction: () => Promise<string>;
  commitTransaction: (id: string) => Promise<void>;
  rollbackTransaction: (id: string) => Promise<void>;
};

function initAdapter(options?: Parameters<typeof createSqliteAdapter>[0]): ConnectedAdapter {
  const adapter = createSqliteAdapter(options).init({ payload: fakePayload });
  const typed = adapter as unknown as ConnectedAdapter;
  typed.push = false;
  return typed;
}

beforeEach(() => {
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
});

afterEach(() => {
  process.chdir(savedCwd);
  for (const close of closers.splice(0)) {
    try {
      close();
    } catch {
      /* already closed */
    }
  }
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else (process.env as Record<string, string | undefined>)[key] = savedEnv[key];
  }
  for (const dir of tempDirs.splice(0)) {
    fs.chmodSync(dir, 0o700);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('getSqliteAdapterConfig', () => {
  it('builds a clean file: URL for cms.db with no Go-only parameters and writes nothing', () => {
    const dir = path.join(makeTemp(), 'not-created');
    process.env.CMS_DATA_DIR = dir;
    const config = getSqliteAdapterConfig();
    const url = config.client.url;
    expect(url.startsWith('file:')).toBe(true);
    expect(url).not.toMatch(/[?&]/);
    for (const param of ['_journal_mode', '_busy_timeout', '_synchronous', '_journal_size_limit', '_pragma']) {
      expect(url).not.toContain(param);
    }
    expect(fileURLToPath(url)).toBe(path.join(dir, 'cms.db'));
    expect(fs.existsSync(dir)).toBe(false);
  });

  it('enables blocksAsJSON and immediate transactions', () => {
    process.env.CMS_DATA_DIR = makeTemp();
    const config = getSqliteAdapterConfig();
    expect(config.blocksAsJSON).toBe(true);
    expect(config.transactionOptions).toEqual({ behavior: 'immediate' });
  });

  it('sets push false in production and true otherwise', () => {
    process.env.CMS_DATA_DIR = makeTemp();
    setNodeEnv('production');
    expect(getSqliteAdapterConfig().push).toBe(false);
    setNodeEnv('development');
    expect(getSqliteAdapterConfig().push).toBe(true);
  });

  it('resolves migrationDir to /apps/cms/migrations/sqlite whatever the cwd is', () => {
    process.env.CMS_DATA_DIR = makeTemp();
    const expected = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../migrations/sqlite');
    process.chdir(os.tmpdir());
    expect(getSqliteAdapterConfig().migrationDir).toBe(expected);
    process.chdir(savedCwd);
    expect(getSqliteAdapterConfig().migrationDir).toBe(expected);
  });
});

describe('SQLITE_WAL_PRAGMAS', () => {
  it('lists the PRAGMAs in the required order', () => {
    expect([...SQLITE_WAL_PRAGMAS]).toEqual([
      'PRAGMA busy_timeout = 5000;',
      'PRAGMA journal_mode = WAL;',
      'PRAGMA synchronous = NORMAL;',
      'PRAGMA journal_size_limit = 67108864;',
      'PRAGMA cache_size = -65536;',
      'PRAGMA mmap_size = 268435456;',
      'PRAGMA temp_store = MEMORY;',
    ]);
  });
});

describe('resolveRuntimeDbModule', () => {
  function fakePackage(root: string, name: string, version: string, marker: string): void {
    const dir = path.join(root, 'node_modules', '.pnpm', `${name}@${version}`, 'node_modules', name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name, version, main: 'index.js' }));
    fs.writeFileSync(path.join(dir, 'index.js'), `module.exports = { marker: ${JSON.stringify(marker)} };`);
  }

  it('prefers the versioned .pnpm package inside .next/standalone over ancestor copies', () => {
    const root = makeTemp();
    const standalone = path.join(root, 'app', '.next', 'standalone');
    fakePackage(standalone, 'fake-db-driver', '1.2.3', 'standalone');
    fakePackage(root, 'fake-db-driver', '9.9.9', 'ancestor');
    const cwd = path.join(standalone, 'apps', 'cms');
    fs.mkdirSync(cwd, { recursive: true });
    const mod = resolveRuntimeDbModule<{ marker: string }>('fake-db-driver', undefined, { startDirs: [cwd] });
    expect(mod.marker).toBe('standalone');
  });

  it('falls back to ancestor workspace directories outside a standalone bundle', () => {
    const root = makeTemp();
    fakePackage(root, 'fake-db-driver', '2.0.0', 'ancestor');
    const cwd = path.join(root, 'apps', 'cms');
    fs.mkdirSync(cwd, { recursive: true });
    const mod = resolveRuntimeDbModule<{ marker: string }>('fake-db-driver', undefined, { startDirs: [cwd] });
    expect(mod.marker).toBe('ancestor');
  });

  it('resolves @libsql/client through the Payload SQLite adapter', () => {
    expect(typeof libsql().createClient).toBe('function');
  });

  it('throws a descriptive error when nothing resolves', () => {
    expect(() =>
      resolveRuntimeDbModule('definitely-not-installed-pkg', undefined, { startDirs: [makeTemp()] }),
    ).toThrow(/definitely-not-installed-pkg/);
  });
});

describe('createSqliteAdapter runtime preflight', () => {
  it('does nothing on disk until connect()', () => {
    const dir = path.join(makeTemp(), 'data');
    process.env.CMS_DATA_DIR = dir;
    initAdapter({ preflight: { statfs: plenty } });
    expect(fs.existsSync(dir)).toBe(false);
  });

  it('runs preflight before directory creation and rejects a simulated NFS directory', async () => {
    const base = makeTemp();
    const dir = path.join(base, 'data');
    process.env.CMS_DATA_DIR = dir;
    const adapter = initAdapter({
      preflight: { statfs: plenty, customMounts: `srv ${base} nfs4 rw,relatime 0 0` },
    });
    await expect(adapter.connect()).rejects.toThrow(/Network filesystem \(NFS\/CIFS\) detected/);
    expect(fs.existsSync(dir)).toBe(false);
  });

  it('rejects an unwritable data directory before creating subdirectories', async () => {
    if (typeof process.getuid === 'function' && process.getuid() === 0) return; // root bypasses W_OK
    const dir = makeTemp();
    fs.chmodSync(dir, 0o500);
    process.env.CMS_DATA_DIR = dir;
    const adapter = initAdapter({ preflight: { statfs: plenty } });
    await expect(adapter.connect()).rejects.toThrow(/not writable/);
    expect(fs.existsSync(path.join(dir, 'uploads'))).toBe(false);
  });
});

describe('createSqliteAdapter on a real SQLite file', () => {
  async function connected(): Promise<{ adapter: ConnectedAdapter; dir: string }> {
    const dir = makeTemp();
    process.env.CMS_DATA_DIR = dir;
    const adapter = initAdapter({ preflight: { statfs: plenty } });
    await adapter.connect();
    closers.push(() => adapter.client.close());
    return { adapter, dir };
  }

  it('creates data directories and applies the WAL PRAGMAs on connect()', async () => {
    const { adapter, dir } = await connected();
    expect(fs.existsSync(path.join(dir, 'uploads'))).toBe(true);
    expect(fs.existsSync(path.join(dir, 'telemetry'))).toBe(true);
    const c = adapter.client;
    expect(String(pragmaValue((await c.execute('PRAGMA journal_mode;')).rows)).toLowerCase()).toBe('wal');
    expect(Number(pragmaValue((await c.execute('PRAGMA busy_timeout;')).rows))).toBe(5000);
    expect(Number(pragmaValue((await c.execute('PRAGMA synchronous;')).rows))).toBe(1); // NORMAL (V2-M8)
    expect(Number(pragmaValue((await c.execute('PRAGMA journal_size_limit;')).rows))).toBe(67108864);
  });

  it('applySqlitePragmas configures a plain connection', async () => {
    const dir = makeTemp();
    const client = libsql().createClient({ url: `file:${path.join(dir, 'plain.db')}` });
    closers.push(() => client.close());
    await applySqlitePragmas(client);
    expect(Number(pragmaValue((await client.execute('PRAGMA busy_timeout;')).rows))).toBe(5000);
    expect(String(pragmaValue((await client.execute('PRAGMA journal_mode;')).rows)).toLowerCase()).toBe('wal');
    expect(Number(pragmaValue((await client.execute('PRAGMA synchronous;')).rows))).toBe(1); // NORMAL (V2-M8)
  });

  it('re-applies the PRAGMAs on the fresh connection created after a transaction opens', async () => {
    const { adapter } = await connected();
    const tx = await adapter.client.transaction('write');
    try {
      expect(Number(pragmaValue((await adapter.client.execute('PRAGMA busy_timeout;')).rows))).toBe(5000);
      expect(Number(pragmaValue((await adapter.client.execute('PRAGMA synchronous;')).rows))).toBe(1); // NORMAL (V2-M8)
    } finally {
      await tx.rollback();
    }
  });

  it('rolls back every earlier write when an error is injected before commit', async () => {
    const { adapter } = await connected();
    await adapter.client.execute('CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT NOT NULL);');
    const tx = await adapter.client.transaction('write');
    try {
      await tx.execute("INSERT INTO t (v) VALUES ('a');");
      await tx.execute("INSERT INTO t (v) VALUES ('b');");
      await tx.execute('INSERT INTO t (v) VALUES (NULL);');
      throw new Error('unreachable');
    } catch {
      await tx.rollback();
    }
    const count = await adapter.client.execute('SELECT COUNT(*) FROM t;');
    expect(Number(pragmaValue(count.rows))).toBe(0);
  });

  it('serializes in-process transactions until the first one ends', async () => {
    const { adapter } = await connected();
    const first = await adapter.beginTransaction();
    let secondId: string | undefined;
    const second = adapter.beginTransaction().then((id) => {
      secondId = id;
      return id;
    });
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(secondId).toBeUndefined();
    await adapter.commitTransaction(first);
    const id = await second;
    expect(id).not.toBe(first);
    await adapter.rollbackTransaction(id);
  });

  it('recovers WAL growth after a long reader closes without SQLITE_BUSY', async () => {
    const { adapter, dir } = await connected();
    const writer = adapter.client;
    await writer.execute('CREATE TABLE w (id INTEGER PRIMARY KEY, blob TEXT);');
    await writer.execute("INSERT INTO w (blob) VALUES ('seed');");

    const reader = libsql().createClient({ url: `file:${path.join(dir, 'cms.db')}` });
    closers.push(() => reader.close());
    await applySqlitePragmas(reader);
    const readTx = await reader.transaction('read');
    await readTx.execute('SELECT COUNT(*) FROM w;');

    for (let batch = 0; batch < 5; batch += 1) {
      const tx = await writer.transaction('write');
      for (let i = 0; i < 20; i += 1) {
        await tx.execute({ sql: 'INSERT INTO w (blob) VALUES (?);', args: ['x'.repeat(2000)] });
      }
      await tx.commit();
    }
    const walPath = path.join(dir, 'cms.db-wal');
    expect(fs.statSync(walPath).size).toBeGreaterThan(0);

    readTx.close();
    const checkpoint = await writer.execute('PRAGMA wal_checkpoint(TRUNCATE);');
    expect(Number(checkpoint.rows[0]?.[0])).toBe(0); // busy flag
    expect(fs.statSync(walPath).size).toBe(0);
  });

  it('sets push false at connect() when a committed migration batch exists', async () => {
    const dir = makeTemp();
    process.env.CMS_DATA_DIR = dir;
    setNodeEnv('development');
    fs.mkdirSync(dir, { recursive: true });
    const seed = libsql().createClient({ url: `file:${path.join(dir, 'cms.db')}` });
    await seed.execute('CREATE TABLE payload_migrations (id INTEGER PRIMARY KEY, name TEXT, batch INTEGER);');
    await seed.execute("INSERT INTO payload_migrations (name, batch) VALUES ('m1', 1);");
    seed.close();

    const adapter = createSqliteAdapter({ preflight: { statfs: plenty } }).init({ payload: fakePayload });
    const typed = adapter as unknown as ConnectedAdapter;
    typed.push = true;
    // The guard runs before Payload's own push, so connect() must flip it off first.
    await typed.connect();
    closers.push(() => typed.client.close());
    expect(typed.push).toBe(false);
  });

  it('keeps push untouched while PAYLOAD_MIGRATING is true', async () => {
    const dir = makeTemp();
    process.env.CMS_DATA_DIR = dir;
    setNodeEnv('development');
    process.env.PAYLOAD_MIGRATING = 'true';
    fs.mkdirSync(dir, { recursive: true });
    const seed = libsql().createClient({ url: `file:${path.join(dir, 'cms.db')}` });
    await seed.execute('CREATE TABLE payload_migrations (id INTEGER PRIMARY KEY, name TEXT, batch INTEGER);');
    await seed.execute("INSERT INTO payload_migrations (name, batch) VALUES ('m1', 1);");
    seed.close();

    const adapter = createSqliteAdapter({ preflight: { statfs: plenty } }).init({ payload: fakePayload });
    const typed = adapter as unknown as ConnectedAdapter;
    typed.push = true;
    await typed.connect();
    closers.push(() => typed.client.close());
    expect(typed.push).toBe(true);
  });
});
