import { cpSync, existsSync, mkdirSync, rmSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runCli } from '../src/index';
import { parseMigrateServerCliArgs, runMigrateServerCommand } from '../src/commands/migrate-server';
import {
  runServerMigration,
  signInternalHmacV1Headers,
  verifyMigrationParity,
  type MigrateServerOptions,
} from '../src/lib/migrationOrchestrator';
import { computeZone3AssetManifest, type CommandRunner } from '../src/lib/sshSync';

const SECRET = 's'.repeat(40);
const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

function unquote(s: string): string {
  return s.startsWith("'") && s.endsWith("'") ? s.slice(1, -1).replace(/'\\''/g, "'") : s;
}

interface World {
  dirA: string;
  dirB: string;
  commands: string[][];
  fetches: { url: string; method: string; headers: Record<string, string>; body: string }[];
  fail: { restore?: boolean; health?: boolean; barrier?: boolean };
  litestreamStopped: boolean;
  options: MigrateServerOptions;
}

async function makeWorld(rows = 1000): Promise<World> {
  const dirA = await mkdtemp(path.join(tmpdir(), 'migA-'));
  const dirB = await mkdtemp(path.join(tmpdir(), 'migB-'));
  dirs.push(dirA, dirB);
  mkdirSync(path.join(dirA, 'data'), { recursive: true });
  mkdirSync(path.join(dirB, 'data'), { recursive: true });
  for (const [d, f, c] of [
    ['uploads', 'a.png', 'png-bytes'],
    ['themes/default', 'theme.css', 'body{}'],
    ['plugins', 'p.js', 'export {}'],
    ['telemetry', 't.log', 'x'],
  ] as const) {
    mkdirSync(path.join(dirA, d), { recursive: true });
    await writeFile(path.join(dirA, d, f), c);
  }
  const db = new DatabaseSync(path.join(dirA, 'data', 'cms.db'));
  db.exec('PRAGMA journal_mode=WAL; CREATE TABLE users(id INTEGER PRIMARY KEY, name TEXT); CREATE TABLE posts(id INTEGER PRIMARY KEY, t TEXT)');
  db.exec('BEGIN');
  const ins = db.prepare('INSERT INTO users(name) VALUES (?)');
  for (let i = 0; i < rows; i++) ins.run(`u${i}`);
  db.exec("INSERT INTO posts(t) VALUES ('hello'); COMMIT");
  db.close();

  const world = { dirA, dirB, commands: [], fetches: [], fail: {}, litestreamStopped: false } as unknown as World;
  const hostDir = (dest: string): string => (dest.includes('a.example.com') ? dirA : dirB);

  const runner: CommandRunner = async (command, args) => {
    world.commands.push([command, ...args]);
    expect(command).toBe('ssh');
    const sep = args.indexOf('--');
    const dest = args[sep + 1];
    const remote = args.slice(sep + 2).map(unquote);
    const ok = (stdout = ''): { exitCode: number; stdout: string; stderr: string } => ({ exitCode: 0, stdout, stderr: '' });
    switch (remote[0]) {
      case 'rsync': {
        const rs = remote.indexOf('--');
        const src = remote[rs + 1];
        const dst = remote[rs + 2].split(':')[1];
        const target = path.join(dst, path.basename(src));
        if (remote.includes('--delete')) rmSync(target, { recursive: true, force: true });
        if (existsSync(src)) cpSync(src, target, { recursive: true });
        return ok('Number of regular files transferred: 1\n');
      }
      case 'sqlite3': {
        const sql = remote[3];
        if (!existsSync(remote[2])) return { exitCode: 1, stdout: '', stderr: 'unable to open database' };
        const d = new DatabaseSync(remote[2], { readOnly: true });
        try {
          if (sql === 'PRAGMA integrity_check') return ok('ok\n');
          if (sql.startsWith('SELECT name')) {
            return ok((d.prepare(sql).all() as { name: string }[]).map((r) => r.name).join('\n') + '\n');
          }
          const row = d.prepare(sql).get() as Record<string, number>;
          return ok(`${Object.values(row)[0]}\n`);
        } finally {
          d.close();
        }
      }
      case 'sh': {
        if (remote[2].includes('sha256sum')) {
          const m = await computeZone3AssetManifest(remote[4]);
          return ok(Object.entries(m).map(([f, h]) => `${h}  ${f}`).join('\n') + '\n');
        }
        return ok();
      }
      case 'pkill':
        world.litestreamStopped = true;
        return ok();
      case 'env': {
        if (world.fail.restore) return { exitCode: 1, stdout: '', stderr: 'restore failed' };
        const d = new DatabaseSync(path.join(dirA, 'data', 'cms.db'));
        d.exec('PRAGMA wal_checkpoint(TRUNCATE)');
        d.close();
        cpSync(path.join(dirA, 'data', 'cms.db'), path.join(hostDir(dest), 'data', 'cms.db'));
        return ok();
      }
      default:
        return { exitCode: 127, stdout: '', stderr: `unexpected ${remote[0]}` };
    }
  };

  const fetcher = (async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const body = String(init?.body ?? '');
    world.fetches.push({ url, method: init?.method ?? 'GET', headers, body });
    const json = (status: number, v: unknown): Response => new Response(JSON.stringify(v), { status });
    if (url === 'https://a.example.com/internal/barrier') return json(world.fail.barrier ? 503 : 200, { ok: true });
    if (url === 'https://a.example.com/internal/barrier/release') return json(200, { ok: true });
    if (url === 'https://w1.example.com/api/internal/quiesce') return json(200, { drained: true, activeWriters: 0 });
    if (url === 'https://b.example.com/api/health') return new Response('x', { status: world.fail.health ? 503 : 200 });
    if (url === 'https://b.example.com/_themes/default/theme.css') return new Response('body{}', { status: 200 });
    return new Response('nf', { status: 404 });
  }) as typeof fetch;

  world.options = {
    source: 'deploy@a.example.com',
    target: 'deploy@b.example.com',
    secret: SECRET,
    dataDir: dirA,
    targetDataDir: dirB,
    sourceWorkerUrls: ['https://w1.example.com'],
    commandRunner: runner,
    fetcher,
  };
  return world;
}

describe('verifyMigrationParity', () => {
  it('passes for identical snapshots', () => {
    const s = { tableCounts: { users: 3 }, assetManifest: { 'uploads/a': 'h' } };
    expect(verifyMigrationParity(s, structuredClone(s))).toMatchObject({ parityVerified: true, lostRows: 0, missingFiles: 0 });
  });
  it('counts lost rows, missing files and checksum mismatches', () => {
    const a = { tableCounts: { users: 5, posts: 2 }, assetManifest: { x: '1', y: '2', z: '3' } };
    const b = { tableCounts: { users: 3, posts: 2 }, assetManifest: { x: '1', y: 'bad' } };
    const r = verifyMigrationParity(a, b);
    expect(r).toMatchObject({ parityVerified: false, lostRows: 2, missingFiles: 1, mismatchedChecksums: ['y'], tableDeltas: { users: -2 } });
  });
  it('flags extra rows or files on the target', () => {
    const a = { tableCounts: { users: 1 }, assetManifest: {} };
    const b = { tableCounts: { users: 2 }, assetManifest: { n: '1' } };
    expect(verifyMigrationParity(a, b).parityVerified).toBe(false);
  });
});

describe('signInternalHmacV1Headers', () => {
  it('emits the v1 header set deterministically', () => {
    const h = signInternalHmacV1Headers({ purpose: 'barrier', method: 'POST', pathAndQuery: '/internal/barrier', rawBody: '{}', secret: SECRET, timestamp: 1700000000, nonce: 'n1' });
    expect(h['X-Internal-Version']).toBe('v1');
    expect(h['X-Internal-Purpose']).toBe('barrier');
    expect(h['X-Internal-Timestamp']).toBe('1700000000');
    expect(h['X-Internal-Nonce']).toBe('n1');
    expect(h['X-Internal-Hmac']).toMatch(/^[0-9a-f]{64}$/);
    expect(signInternalHmacV1Headers({ purpose: 'barrier', method: 'POST', pathAndQuery: '/internal/barrier', rawBody: '{}', secret: SECRET, timestamp: 1700000000, nonce: 'n1' })).toEqual(h);
  });
});

describe('runServerMigration', () => {
  it('completes a 1,000-row migration with zero loss', async () => {
    const w = await makeWorld(1000);
    const phases: string[] = [];
    const r = await runServerMigration({ ...w.options, onPhase: (p) => phases.push(p) });
    expect(r.status).toBe('completed');
    expect(r.parityVerified).toBe(true);
    expect(r.lostRows).toBe(0);
    expect(r.missingFiles).toBe(0);
    expect(r.rolledBackBarrier).toBe(false);
    expect(r.writePauseMs).toBeLessThan(5000);
    expect(phases).toEqual(['preflight', 'pass1', 'barrier', 'quiesce', 'litestream_flush', 'pass2', 'restore', 'health', 'parity', 'promote']);
    const b = new DatabaseSync(path.join(w.dirB, 'data', 'cms.db'), { readOnly: true });
    expect((b.prepare('SELECT count(*) AS c FROM users').get() as { c: number }).c).toBe(1000);
    b.close();
    expect(await computeZone3AssetManifest(w.dirB)).toEqual(await computeZone3AssetManifest(w.dirA));
    expect(w.litestreamStopped).toBe(true);
    // pass 2 uses --delete, pass 1 does not, and the db is never rsynced
    const rsyncs = w.commands.filter((c) => c.includes("'rsync'"));
    expect(rsyncs.length).toBe(10);
    expect(rsyncs.slice(0, 5).every((c) => !c.some((a) => a.includes('--delete')))).toBe(true);
    expect(rsyncs.slice(5).every((c) => c.some((a) => a.includes('--delete')))).toBe(true);
    expect(rsyncs.every((c) => c.some((a) => a.includes('--exclude=data/cms.db*')))).toBe(true);
    // never releases on success; barrier and quiesce are HMAC signed with the right purpose
    expect(w.fetches.some((f) => f.url.endsWith('/release'))).toBe(false);
    const barrier = w.fetches.find((f) => f.url.endsWith('/internal/barrier'))!;
    expect(barrier.headers['X-Internal-Purpose']).toBe('barrier');
    expect(JSON.parse(barrier.body)).toEqual({ workerUrls: ['https://w1.example.com'] });
    expect(barrier.headers['X-Internal-Hmac']).toBe(
      signInternalHmacV1Headers({ purpose: 'barrier', method: 'POST', pathAndQuery: '/internal/barrier', rawBody: barrier.body, secret: SECRET, timestamp: Number(barrier.headers['X-Internal-Timestamp']), nonce: barrier.headers['X-Internal-Nonce'] })['X-Internal-Hmac'],
    );
    const q = w.fetches.find((f) => f.url.endsWith('/api/internal/quiesce'))!;
    expect(q.headers['X-Internal-Purpose']).toBe('quiesce');
    expect(JSON.parse(q.body)).toEqual({ timeoutMs: 8000 });
  });

  it('rolls the barrier back when Host B litestream restore fails', async () => {
    const w = await makeWorld(10);
    w.fail.restore = true;
    const r = await runServerMigration(w.options);
    expect(r.status).toBe('aborted');
    expect(r.rolledBackBarrier).toBe(true);
    expect(r.phasesCompleted).not.toContain('promote');
    expect(w.fetches.filter((f) => f.url === 'https://a.example.com/internal/barrier/release')).toHaveLength(1);
    expect(r.error).toContain('litestream restore');
  });

  it('rolls the barrier back when Host B /api/health is not 200', async () => {
    const w = await makeWorld(10);
    w.fail.health = true;
    const r = await runServerMigration(w.options);
    expect(r.status).toBe('aborted');
    expect(r.rolledBackBarrier).toBe(true);
    expect(r.parityVerified).toBe(false);
  });

  it('releases the barrier when engage fails (barrier stays active on the gateway)', async () => {
    const w = await makeWorld(10);
    w.fail.barrier = true;
    const r = await runServerMigration(w.options);
    expect(r.status).toBe('aborted');
    expect(r.rolledBackBarrier).toBe(true);
    expect(w.litestreamStopped).toBe(false);
  });

  it('rolls back and reports lost rows when parity fails', async () => {
    const w = await makeWorld(10);
    const r = await runServerMigration({
      ...w.options,
      hooks: {
        after: {
          restore: () => {
            const d = new DatabaseSync(path.join(w.dirB, 'data', 'cms.db'));
            d.exec('DELETE FROM users WHERE id <= 3');
            d.close();
          },
        },
      },
    });
    expect(r.status).toBe('aborted');
    expect(r.lostRows).toBe(3);
    expect(r.rolledBackBarrier).toBe(true);
  });

  it('does not touch Host A or Host B with DB_DRIVER=postgres', async () => {
    const w = await makeWorld(1);
    const r = await runServerMigration({ ...w.options, dbDriver: 'postgres' });
    expect(r.status).toBe('aborted');
    expect(r.guidance).toMatch(/Mode A/);
    expect(w.commands).toHaveLength(0);
    expect(w.fetches).toHaveLength(0);
  });

  it('dry run passes preflight with no mutations', async () => {
    const w = await makeWorld(1);
    const r = await runServerMigration({ ...w.options, dryRun: true });
    expect(r.status).toBe('dry_run');
    expect(w.commands).toHaveLength(0);
    expect(w.fetches).toHaveLength(0);
  });

  it('rejects a short secret and bad hosts without side effects, never echoing the secret', async () => {
    const w = await makeWorld(1);
    const short = await runServerMigration({ ...w.options, secret: 'short' });
    expect(short.status).toBe('aborted');
    const bad = await runServerMigration({ ...w.options, target: 'b.example.com; rm -rf /' });
    expect(bad.status).toBe('aborted');
    expect(JSON.stringify(bad)).not.toContain(SECRET);
    expect(w.commands).toHaveLength(0);
    expect(w.fetches).toHaveLength(0);
  });
});

describe('migrate-server command', () => {
  it('parses flags', () => {
    const o = parseMigrateServerCliArgs(['--source', 'a.example.com', '--target', 'u@b.example.com', '--secret', SECRET, '--key', '/k/id', '--dry-run', '--source-workers', 'https://w1.example.com,https://w2.example.com', '--db-driver', 'sqlite']);
    expect(o).toMatchObject({ source: 'a.example.com', target: 'u@b.example.com', keyPath: '/k/id', dryRun: true, dbDriver: 'sqlite', sourceWorkerUrls: ['https://w1.example.com', 'https://w2.example.com'] });
  });
  it('falls back to INTERNAL_HMAC_SECRET and rejects unknown or missing flags', () => {
    const prev = process.env.INTERNAL_HMAC_SECRET;
    process.env.INTERNAL_HMAC_SECRET = SECRET;
    try {
      expect(parseMigrateServerCliArgs(['--source', 'a', '--target', 'b']).secret).toBe(SECRET);
    } finally {
      if (prev === undefined) delete process.env.INTERNAL_HMAC_SECRET;
      else process.env.INTERNAL_HMAC_SECRET = prev;
    }
    expect(() => parseMigrateServerCliArgs(['--bogus'])).toThrow(/Unknown option/);
    expect(() => parseMigrateServerCliArgs(['--source', 'a'])).toThrow(/--target/);
    expect(() => parseMigrateServerCliArgs(['--source'])).toThrow(/needs a value/);
  });
  it('accepts an options object and returns the result', async () => {
    const w = await makeWorld(1);
    const r = await runMigrateServerCommand({ ...w.options, dryRun: true });
    expect(typeof r === 'object' && r.status).toBe('dry_run');
  });
  it('router exits 0 for dry run and 1 for Mode A or bad flags', async () => {
    const prev = process.env.INTERNAL_HMAC_SECRET;
    process.env.INTERNAL_HMAC_SECRET = SECRET;
    try {
      expect(await runCli(['migrate-server', '--source', 'a.example.com', '--target', 'b.example.com', '--dry-run'])).toBe(0);
      expect(await runCli(['migrate-server', '--source', 'a.example.com', '--target', 'b.example.com', '--db-driver', 'postgres'])).toBe(1);
      expect(await runCli(['migrate-server', '--bogus'])).toBe(1);
    } finally {
      if (prev === undefined) delete process.env.INTERNAL_HMAC_SECRET;
      else process.env.INTERNAL_HMAC_SECRET = prev;
    }
  });
});

describe.skipIf(!process.env.RUN_BENCHMARKS)('benchmarks', () => {
  it('write pause stays under 5 s for 1,000 rows', async () => {
    const w = await makeWorld(1000);
    expect((await runServerMigration(w.options)).writePauseMs).toBeLessThan(5000);
  });
});
