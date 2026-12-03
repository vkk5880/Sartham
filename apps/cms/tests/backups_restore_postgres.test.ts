import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { clearActiveDiskReservations } from '@/lib/backups/diskPreflight';
import type { BackupProvider } from '@/lib/backups/provider';
import { resetBackupDrivers } from '@/lib/backups/provider';
import {
  PG_RESTORE_STDERR_CAP,
  RestoreVerificationError,
  assertSafeTestPostgresUri,
  verifyBackupArchive,
  verifyPostgresBackupArchive,
} from '@/lib/backups/restoreVerifier';
import { computeFileSha256 } from '@/lib/backups/diskPreflight';
import { createFullBackupArchive } from '@/lib/backups/zipExporter';
import { createPostgresBackupProvider } from '@/lib/backups/postgresSnapshot';
import { resolveRuntimeDbModule } from '@/db/resolveRuntimeDbModule';

type PgClient = {
  connect(): Promise<unknown>;
  query(text: string, values?: unknown[]): Promise<{ rows: Array<Record<string, unknown>> }>;
  end(): Promise<void>;
};

/** Test-only fake child process for pg_restore. */
class FakeChild extends EventEmitter {
  stdout = new PassThrough();
  stderr = new PassThrough();
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  kills: string[] = [];
  ignoreTerm = false;
  kill(signal: NodeJS.Signals) {
    this.kills.push(signal);
    if (signal === 'SIGTERM' && this.ignoreTerm) return true;
    this.signalCode = signal;
    setImmediate(() => this.emit('close', null, signal));
    return true;
  }
  done(code = 0) {
    this.exitCode = code;
    this.stdout.end();
    setImmediate(() => this.emit('close', code, null));
  }
}

const savedEnv = { ...process.env };
let dir: string;
let archivePath: string;
const children: Array<{ args: readonly string[]; options: any; child: FakeChild }> = [];

function spawnWith(script: (c: FakeChild) => void) {
  return ((command: string, args: readonly string[], options: any) => {
    const child = new FakeChild();
    children.push({ args, options, child });
    setImmediate(() => script(child));
    return child as any;
  }) as any;
}
const okToc = spawnWith((c) => {
  c.stdout.write(';\n; Archive created\n;\n215; 1259 16386 TABLE public posts cms\n216; 1259 16390 TABLE public ext_events cms\n');
  c.done(0);
});

/** Test-only provider that writes a custom-format dump stand-in. */
function dumpProvider(): BackupProvider {
  return {
    driver: 'postgres',
    async takeSnapshot() {
      const file = path.join(dir, 'backups', 'snapshots', 'cms_snapshot_test.dump');
      fs.writeFileSync(file, Buffer.concat([Buffer.from('PGDMP'), Buffer.alloc(2048, 1)]), { mode: 0o600 });
      return { driver: 'postgres', snapshotPath: file, sizeBytes: fs.statSync(file).size, sha256: await computeFileSha256(file), createdAt: new Date().toISOString(), durationMs: 1 };
    },
  };
}

beforeEach(async () => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cms-pgrestore-')));
  process.env.CMS_DATA_DIR = dir;
  delete process.env.TEST_POSTGRES_URI;
  children.length = 0;
  fs.mkdirSync(path.join(dir, 'uploads'));
  fs.writeFileSync(path.join(dir, 'uploads', 'a.txt'), 'asset');
  archivePath = (await createFullBackupArchive({ provider: dumpProvider() })).record.archivePath;
});
afterEach(() => {
  process.env = { ...savedEnv };
  clearActiveDiskReservations();
  resetBackupDrivers();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('verifyPostgresBackupArchive', () => {
  it('lists the dump with shell:false and checks the TOC and asset hashes', async () => {
    const res = await verifyPostgresBackupArchive({ archivePath, spawnFn: okToc });
    expect(res).toMatchObject({ verified: true, driver: 'postgres', tocEntries: 2, verifiedAssetsCount: 1, isolatedRestore: 'skipped' });
    expect(children[0]!.options.shell).toBe(false);
    expect(children[0]!.args[0]).toBe('--list');
    expect(children[0]!.args[1]).toMatch(/database\.dump$/);
  });

  it('fails on an empty TOC, a non-zero exit with capped stderr, and a timeout with SIGTERM then SIGKILL', async () => {
    const empty = spawnWith((c) => {
      c.stdout.write(';\n; nothing\n');
      c.done(0);
    });
    await expect(verifyPostgresBackupArchive({ archivePath, spawnFn: empty })).rejects.toThrow(/empty table of contents/);
    const failing = spawnWith((c) => {
      c.stderr.write(`could not connect postgres://u:hunter2@db/x ${'e'.repeat(PG_RESTORE_STDERR_CAP * 2)}`);
      setImmediate(() => c.done(1));
    });
    const err = await verifyPostgresBackupArchive({ archivePath, spawnFn: failing }).catch((e) => e);
    expect(err).toBeInstanceOf(RestoreVerificationError);
    expect(err.message).not.toContain('hunter2');
    expect(err.message.length).toBeLessThan(PG_RESTORE_STDERR_CAP + 200);
    const hanging = spawnWith((c) => {
      c.ignoreTerm = true;
    });
    const stagingParent = fs.mkdtempSync(path.join(os.tmpdir(), 'cms-pgverify-stage-'));
    await expect(verifyPostgresBackupArchive({ archivePath, spawnFn: hanging, timeoutMs: 30, stagingParent })).rejects.toThrow(/timed out/);
    expect(fs.readdirSync(stagingParent)).toEqual([]);
    fs.rmSync(stagingParent, { recursive: true, force: true });
    await new Promise((r) => setTimeout(r, 2100));
    expect(children.at(-1)!.child.kills).toEqual(['SIGTERM', 'SIGKILL']);
  }, 30_000);

  it('rejects a tampered dump on SHA-256 before pg_restore runs', async () => {
    const zip = fs.readFileSync(archivePath);
    const at = zip.indexOf(Buffer.from('database.dump'));
    // Flip a byte inside the stored data region after the local header of database.dump.
    const tampered = Buffer.from(zip);
    tampered[at + 'database.dump'.length + 40] ^= 0xff;
    const file = path.join(dir, 'tampered.zip');
    fs.writeFileSync(file, tampered);
    const before = children.length;
    await expect(verifyPostgresBackupArchive({ archivePath: file, spawnFn: okToc })).rejects.toBeInstanceOf(Error);
    expect(children.length).toBe(before);
  });

  it('refuses a TEST_POSTGRES_URI that normalizes to the live database before any spawn', async () => {
    process.env.DATABASE_URI = 'postgres://app:secret@localhost:5432/sartham';
    for (const uri of ['postgresql://other:pw@127.0.0.1/sartham', 'postgres://x@[::1]:5432/sartham', 'postgres://x@LOCALHOST:5432/sartham']) {
      expect(() => assertSafeTestPostgresUri(uri), uri).toThrow(/live database/);
    }
    expect(() => assertSafeTestPostgresUri('postgres://x@localhost:5432/sartham_test')).not.toThrow();
    expect(() => assertSafeTestPostgresUri('postgres://x@db:5432/live', { liveUri: 'postgresql://y@db/live' })).toThrow(/live database/);
    const before = children.length;
    await expect(verifyPostgresBackupArchive({ archivePath, spawnFn: okToc, testPostgresUri: 'postgres://x@127.0.0.1:5432/sartham' })).rejects.toThrow(/live database/);
    expect(children.length).toBe(before);
  });

  it('routes verifyBackupArchive by manifest.driver', async () => {
    const res = await verifyBackupArchive({ archivePath, spawnFn: okToc });
    expect(res.driver).toBe('postgres');
  });

  it('restores into an isolated database, reports CREATEDB issues and always drops it', async () => {
    const queries: string[] = [];
    const factory = (code?: string) => () => ({
      connect: async () => undefined,
      end: async () => undefined,
      query: async (text: string) => {
        queries.push(text);
        if (code && text.startsWith('CREATE DATABASE')) throw Object.assign(new Error('permission denied to create database'), { code });
        if (text.includes('information_schema.tables')) return { rows: [{ table_name: 'posts' }] };
        if (text.startsWith('SELECT COUNT')) return { rows: [{ n: 12 }] };
        return { rows: [] };
      },
    });
    const uri = 'postgres://tester:pw@pg.test:5432/verify_admin';
    const res = await verifyPostgresBackupArchive({ archivePath, spawnFn: okToc, testPostgresUri: uri, pgClientFactory: factory(), expectedRowCounts: { posts: 12 } });
    expect(res.isolatedRestore).toBe('passed');
    const created = queries.find((q) => q.startsWith('CREATE DATABASE'))!;
    expect(created).toMatch(/"cms_restore_verify_[a-f0-9]{16}"/);
    expect(queries.some((q) => /^DROP DATABASE IF EXISTS "cms_restore_verify_[a-f0-9]{16}" WITH \(FORCE\)$/.test(q))).toBe(true);
    const restore = children.find((c) => c.args.includes('--no-owner'))!;
    expect(restore.args).toEqual(expect.arrayContaining(['--no-owner', '--no-privileges']));
    expect(JSON.stringify(restore.args)).not.toContain('pw');
    expect(restore.options.env.PGPASSWORD).toBe('pw');

    queries.length = 0;
    await expect(verifyPostgresBackupArchive({ archivePath, spawnFn: okToc, testPostgresUri: uri, pgClientFactory: factory(), expectedRowCounts: { posts: 99 } })).rejects.toThrow(/Row count/);
    expect(queries.some((q) => q.startsWith('DROP DATABASE IF EXISTS'))).toBe(true);
    await expect(verifyPostgresBackupArchive({ archivePath, spawnFn: okToc, testPostgresUri: uri, pgClientFactory: factory('42501') })).rejects.toThrow(/CREATEDB/);
  });

  // Needs pg_dump/pg_restore 17+ on PATH and a TEST_POSTGRES_URI role with CREATEDB. The source data
  // lives in its own throwaway database because pg_restore verification restores a whole database.
  it.skipIf(!savedEnv.TEST_POSTGRES_URI)(
    'dumps a seeded throwaway database with pg_dump and restores it with pg_restore into an isolated database (TEST_POSTGRES_URI)',
    async () => {
      const testUri = assertSafeTestPostgresUri(savedEnv.TEST_POSTGRES_URI!.trim(), { env: savedEnv });
      const { Client } = resolveRuntimeDbModule<{ Client: new (c: { connectionString: string }) => PgClient }>('pg', '@payloadcms/db-postgres');
      const admin = new Client({ connectionString: testUri });
      await admin.connect();
      const sourceDb = `cms_restore_src_${randomBytes(6).toString('hex')}`;
      const verifyDbs = async () =>
        (await admin.query("SELECT datname FROM pg_database WHERE datname LIKE 'cms_restore_verify_%'")).rows.map((r) => String(r.datname));
      try {
        await admin.query(`CREATE DATABASE "${sourceDb}"`);
        const sourceUrl = new URL(testUri);
        sourceUrl.pathname = `/${sourceDb}`;
        const source = new Client({ connectionString: sourceUrl.toString() });
        await source.connect();
        try {
          await source.query('CREATE TABLE posts (id serial PRIMARY KEY, title text NOT NULL)');
          await source.query(`INSERT INTO posts (title) VALUES ('a'), ('b'), ('c')`);
          await source.query('CREATE TABLE ext_events (id serial PRIMARY KEY, slug text NOT NULL UNIQUE)');
          await source.query(`INSERT INTO ext_events (slug) VALUES ('e1'), ('e2')`);
        } finally {
          await source.end();
        }

        const before = await verifyDbs();
        const { record, manifest } = await createFullBackupArchive({ provider: createPostgresBackupProvider({ databaseUri: sourceUrl.toString() }) });
        expect(manifest.driver).toBe('postgres');
        const res = await verifyPostgresBackupArchive({
          archivePath: record.archivePath,
          testPostgresUri: testUri,
          expectedRowCounts: { posts: 3, ext_events: 2 },
        });
        expect(res).toMatchObject({ verified: true, driver: 'postgres', isolatedRestore: 'passed', verifiedAssetsCount: 1 });
        expect(res.tocEntries).toBeGreaterThan(0);
        expect(res.tableRowCounts).toMatchObject({ posts: 3, ext_events: 2 });
        // The verification database is always dropped.
        expect(await verifyDbs()).toEqual(before);

        await expect(
          verifyPostgresBackupArchive({ archivePath: record.archivePath, testPostgresUri: testUri, expectedRowCounts: { posts: 4 } }),
        ).rejects.toThrow(/Row count for posts is 3, expected 4/);
        expect(await verifyDbs()).toEqual(before);
      } finally {
        await admin.query(`DROP DATABASE IF EXISTS "${sourceDb}" WITH (FORCE)`).catch(() => undefined);
        await admin.end();
      }
    },
    180_000,
  );
});
