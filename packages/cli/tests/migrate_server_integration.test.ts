/**
 * V2-M4 cross-task integration for `migrate-server`: real sshSync (rsync/ssh command building, quoting, excludes) driven by
 * the real migrationOrchestrator, with an injected command runner that simulates two hosts on temp dirs and an injected
 * fetcher that simulates the gateway barrier, worker quiesce and Host B health. No real ssh, rsync, litestream or network.
 * Timing claims run only with RUN_BENCHMARKS.
 */
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  MODE_A_GUIDANCE,
  runServerMigration,
  signInternalHmacV1Headers,
  type MigrateServerOptions,
  type MigrationPhase,
} from '../src/lib/migrationOrchestrator';
import { computeZone3AssetManifest, type CommandRunner } from '../src/lib/sshSync';

const SECRET = 'k'.repeat(48);
const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

const unquote = (s: string): string => (s.startsWith("'") && s.endsWith("'") ? s.slice(1, -1).replace(/'\\''/g, "'") : s);

interface Fetch {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string;
}
interface World {
  dirA: string;
  dirB: string;
  /** Interleaved log of runner commands and fetches, in call order. */
  events: string[];
  commands: string[][];
  fetches: Fetch[];
  fail: { restore?: boolean; health?: boolean; barrier?: boolean; release?: boolean };
  /** activeWriters answers for successive quiesce calls (last one repeats). */
  quiesceAnswers: number[];
  options: MigrateServerOptions;
}

const dbOf = (dir: string): string => path.join(dir, 'data', 'cms.db');

async function makeWorld(rows = 25): Promise<World> {
  const dirA = await mkdtemp(path.join(tmpdir(), 'mig-ix-a-'));
  const dirB = await mkdtemp(path.join(tmpdir(), 'mig-ix-b-'));
  dirs.push(dirA, dirB);
  mkdirSync(path.join(dirA, 'data'), { recursive: true });
  mkdirSync(path.join(dirB, 'data'), { recursive: true });
  for (const [d, f, c] of [
    ['uploads', 'a.png', 'png-bytes'],
    ['uploads/nested', 'b.txt', 'bee'],
    ['themes/default', 'theme.css', 'body{}'],
    ['plugins', 'p.js', 'export {}'],
    ['telemetry', 't.log', 'x'],
  ] as const) {
    mkdirSync(path.join(dirA, d), { recursive: true });
    await writeFile(path.join(dirA, d, f), c);
  }
  // Secrets and the database must never travel over rsync.
  await writeFile(path.join(dirA, '.env'), `INTERNAL_HMAC_SECRET=${SECRET}\n`);
  const db = new DatabaseSync(dbOf(dirA));
  db.exec('PRAGMA journal_mode=WAL; CREATE TABLE users(id INTEGER PRIMARY KEY, name TEXT); CREATE TABLE posts(id INTEGER PRIMARY KEY, t TEXT)');
  db.exec('BEGIN');
  const ins = db.prepare('INSERT INTO users(name) VALUES (?)');
  for (let i = 0; i < rows; i++) ins.run(`u${i}`);
  db.exec("INSERT INTO posts(t) VALUES ('hello'); COMMIT");
  db.close();

  const world = { dirA, dirB, events: [], commands: [], fetches: [], fail: {}, quiesceAnswers: [0] } as unknown as World;
  const hostDir = (dest: string): string => (dest.includes('a.example.com') ? dirA : dirB);

  const runner: CommandRunner = async (command, args) => {
    // Nothing but ssh is ever spawned: rsync runs on Host A through ssh.
    expect(command).toBe('ssh');
    world.commands.push([command, ...args]);
    const sep = args.indexOf('--');
    const dest = args[sep + 1]!;
    const remote = args.slice(sep + 2).map(unquote);
    world.events.push(`ssh:${dest.split('@').pop()}:${remote[0]}`);
    const ok = (stdout = '') => ({ exitCode: 0, stdout, stderr: '' });
    switch (remote[0]) {
      case 'rsync': {
        const rs = remote.indexOf('--');
        const src = remote[rs + 1]!;
        const dst = remote[rs + 2]!.split(':')[1]!;
        const target = path.join(dst, path.basename(src));
        const excludesEnv = remote.includes('--exclude=.env*');
        if (remote.includes('--delete')) rmSync(target, { recursive: true, force: true });
        if (existsSync(src)) cpSync(src, target, { recursive: true });
        // The real rsync never copies excluded patterns; the dirs synced here hold none, assert the flags instead.
        expect(excludesEnv).toBe(true);
        return ok('Number of regular files transferred: 1\n');
      }
      case 'sqlite3': {
        const sql = remote[3]!;
        if (!existsSync(remote[2]!)) return { exitCode: 1, stdout: '', stderr: 'unable to open database' };
        const d = new DatabaseSync(remote[2]!, { readOnly: true });
        try {
          if (sql === 'PRAGMA integrity_check') return ok('ok\n');
          if (sql.startsWith('SELECT name')) return ok((d.prepare(sql).all() as { name: string }[]).map((r) => r.name).join('\n') + '\n');
          return ok(`${Object.values(d.prepare(sql).get() as Record<string, number>)[0]}\n`);
        } finally {
          d.close();
        }
      }
      case 'sh': {
        if (remote[2]!.includes('sha256sum')) {
          const m = await computeZone3AssetManifest(remote[4]!);
          return ok(Object.entries(m).map(([f, h]) => `${h}  ${f}`).join('\n') + '\n');
        }
        return ok(); // litestream wait loop
      }
      case 'pkill':
        return ok();
      case 'env': {
        // `litestream restore`: the replica holds everything A flushed, so Host B receives A's checkpointed database.
        if (world.fail.restore) return { exitCode: 1, stdout: '', stderr: `restore failed with ${SECRET}` };
        const d = new DatabaseSync(dbOf(dirA));
        d.exec('PRAGMA wal_checkpoint(TRUNCATE)');
        d.close();
        cpSync(dbOf(dirA), dbOf(hostDir(dest)));
        return ok();
      }
      default:
        return { exitCode: 127, stdout: '', stderr: `unexpected ${remote[0]}` };
    }
  };

  let quiesceCalls = 0;
  const fetcher = (async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    const f: Fetch = { url, method: init?.method ?? 'GET', headers: (init?.headers ?? {}) as Record<string, string>, body: String(init?.body ?? '') };
    world.fetches.push(f);
    world.events.push(`fetch:${new URL(url).host}${new URL(url).pathname}`);
    const json = (status: number, v: unknown) => new Response(JSON.stringify(v), { status });
    if (url === 'https://a.example.com/internal/barrier') return json(world.fail.barrier ? 503 : 200, { ok: true });
    if (url === 'https://a.example.com/internal/barrier/release') return json(world.fail.release ? 500 : 200, { ok: true });
    if (url === 'https://w1.example.com/api/internal/quiesce') {
      const writers = world.quiesceAnswers[Math.min(quiesceCalls++, world.quiesceAnswers.length - 1)]!;
      return json(200, { drained: writers === 0, activeWriters: writers });
    }
    if (url === 'https://b.example.com/api/health') return new Response('ok', { status: world.fail.health ? 503 : 200 });
    if (url === 'https://b.example.com/_themes/default/theme.css') return new Response('body{}', { status: 200 });
    return new Response('nf', { status: 404 });
  }) as typeof fetch;

  world.options = {
    source: 'deploy@a.example.com',
    target: 'deploy@b.example.com',
    secret: SECRET,
    keyPath: '/keys/id_ed25519',
    dataDir: dirA,
    targetDataDir: dirB,
    sourceWorkerUrls: ['https://w1.example.com'],
    commandRunner: runner,
    fetcher,
  };
  return world;
}

const count = (file: string, table: string): number => {
  const d = new DatabaseSync(file, { readOnly: true });
  try {
    return (d.prepare(`SELECT count(*) AS c FROM ${table}`).get() as { c: number }).c;
  } finally {
    d.close();
  }
};

const EXPECTED_PHASES: MigrationPhase[] = ['preflight', 'pass1', 'barrier', 'quiesce', 'litestream_flush', 'pass2', 'restore', 'health', 'parity', 'promote'];

describe('migrate-server integration (sshSync + orchestrator, injected runners)', () => {
  it('runs the phases in order, moves rows and Zone 3 files with parity, and never syncs the db or .env', async () => {
    const w = await makeWorld(25);
    const phases: string[] = [];
    const r = await runServerMigration({ ...w.options, onPhase: (p) => phases.push(p) });
    expect(r).toMatchObject({ status: 'completed', parityVerified: true, lostRows: 0, missingFiles: 0, rolledBackBarrier: false });
    expect(phases).toEqual(EXPECTED_PHASES);
    expect(r.phasesCompleted).toEqual(EXPECTED_PHASES);

    expect(count(dbOf(w.dirB), 'users')).toBe(25);
    expect(count(dbOf(w.dirB), 'posts')).toBe(1);
    expect(await computeZone3AssetManifest(w.dirB)).toEqual(await computeZone3AssetManifest(w.dirA));
    expect(existsSync(path.join(w.dirB, '.env'))).toBe(false);

    // 5 Zone 3 dirs x 2 passes, pass 1 without --delete, pass 2 with it. Excludes and the SSH key are on every rsync.
    const rsyncs = w.commands.filter((c) => c.includes("'rsync'"));
    expect(rsyncs).toHaveLength(10);
    expect(rsyncs.slice(0, 5).some((c) => c.some((a) => a.includes('--delete')))).toBe(false);
    expect(rsyncs.slice(5).every((c) => c.some((a) => a.includes('--delete')))).toBe(true);
    for (const c of rsyncs) {
      for (const pattern of ['--exclude=data/cms.db*', '--exclude=cms.db*', '--exclude=.env*']) expect(c.some((a) => a.includes(pattern))).toBe(true);
      expect(c.some((a) => a.includes('/keys/id_ed25519'))).toBe(true);
      expect(c.join(' ')).not.toContain('StrictHostKeyChecking=no');
    }
    // No data file is ever an rsync source.
    expect(rsyncs.some((c) => c.some((a) => /\/data\/cms\.db|\/data(['/]|$)/.test(a) && a.includes(w.dirA)))).toBe(false);
  });

  it('orders the barrier before litestream stop and pass 2, and releases nothing on success', async () => {
    const w = await makeWorld(5);
    await runServerMigration(w.options);
    const idx = (needle: string, from = 0): number => w.events.findIndex((e, i) => i >= from && e === needle);
    const barrier = idx('fetch:a.example.com/internal/barrier');
    const quiesce = idx('fetch:w1.example.com/api/internal/quiesce');
    const pkill = idx('ssh:a.example.com:pkill');
    const restore = idx('ssh:b.example.com:env');
    const health = idx('fetch:b.example.com/api/health');
    const firstRsyncA = idx('ssh:a.example.com:rsync');
    // pass 1 (rsync) runs before the barrier, pass 2 (more rsync) after the litestream stop.
    const lastRsyncA = w.events.map((e, i) => (e === 'ssh:a.example.com:rsync' ? i : -1)).filter((i) => i >= 0).pop()!;
    expect(firstRsyncA).toBeGreaterThanOrEqual(0);
    expect(firstRsyncA).toBeLessThan(barrier);
    expect(barrier).toBeLessThan(quiesce);
    expect(quiesce).toBeLessThan(pkill);
    expect(pkill).toBeLessThan(lastRsyncA);
    expect(lastRsyncA).toBeLessThan(restore);
    expect(restore).toBeLessThan(health);
    expect(w.fetches.some((f) => f.url.endsWith('/release'))).toBe(false);
  });

  it('signs the barrier and quiesce calls with the internal HMAC v1 envelope and the right purpose', async () => {
    const w = await makeWorld(3);
    await runServerMigration(w.options);
    for (const [url, purpose, pathAndQuery] of [
      ['https://a.example.com/internal/barrier', 'barrier', '/internal/barrier'],
      ['https://w1.example.com/api/internal/quiesce', 'quiesce', '/api/internal/quiesce'],
    ] as const) {
      const f = w.fetches.find((x) => x.url === url)!;
      expect(f.method).toBe('POST');
      expect(f.headers['X-Internal-Purpose']).toBe(purpose);
      const expected = signInternalHmacV1Headers({
        purpose,
        method: 'POST',
        pathAndQuery,
        rawBody: f.body,
        secret: SECRET,
        timestamp: Number(f.headers['X-Internal-Timestamp']),
        nonce: f.headers['X-Internal-Nonce'],
      });
      expect(f.headers['X-Internal-Hmac']).toBe(expected['X-Internal-Hmac']);
      expect(JSON.stringify(f.headers)).not.toContain(SECRET);
    }
  });

  it('retries the quiesce call until activeWriters is 0', async () => {
    const w = await makeWorld(3);
    w.quiesceAnswers = [2, 1, 0];
    const r = await runServerMigration(w.options);
    expect(r.status).toBe('completed');
    expect(w.fetches.filter((f) => f.url === 'https://w1.example.com/api/internal/quiesce')).toHaveLength(3);
    // Each attempt carries a fresh nonce.
    const nonces = w.fetches.filter((f) => f.url.endsWith('/quiesce')).map((f) => f.headers['X-Internal-Nonce']);
    expect(new Set(nonces).size).toBe(3);
  });

  it('keeps rows that Host A wrote during pass 1 (zero loss), because the database moves only after the flush', async () => {
    const w = await makeWorld(10);
    const r = await runServerMigration({
      ...w.options,
      hooks: {
        after: {
          pass1: () => {
            const d = new DatabaseSync(dbOf(w.dirA));
            d.exec("INSERT INTO users(name) VALUES ('late-1'), ('late-2')");
            d.close();
          },
        },
      },
    });
    expect(r).toMatchObject({ status: 'completed', parityVerified: true, lostRows: 0 });
    expect(count(dbOf(w.dirB), 'users')).toBe(12);
  });

  it.each([
    ['restore', { restore: true }, /litestream restore/],
    ['health', { health: true }, /health/],
  ] as const)('aborts and releases the barrier once when %s fails on Host B, and never promotes', async (_name, fail, message) => {
    const w = await makeWorld(5);
    Object.assign(w.fail, fail);
    const phases: string[] = [];
    const r = await runServerMigration({ ...w.options, onPhase: (p) => phases.push(p) });
    expect(r.status).toBe('aborted');
    expect(r.error).toMatch(message);
    expect(r.rolledBackBarrier).toBe(true);
    expect(phases).not.toContain('promote');
    expect(phases.at(-1)).toBe('rollback');
    const releases = w.fetches.filter((f) => f.url === 'https://a.example.com/internal/barrier/release');
    expect(releases).toHaveLength(1);
    expect(releases[0]!.headers['X-Internal-Purpose']).toBe('barrier');
    // Host A data is untouched by the failed move.
    expect(count(dbOf(w.dirA), 'users')).toBe(5);
  });

  it('never leaks the secret in the result even when a remote command echoes it', async () => {
    const w = await makeWorld(2);
    w.fail.restore = true;
    const r = await runServerMigration(w.options);
    expect(r.status).toBe('aborted');
    expect(JSON.stringify(r)).not.toContain(SECRET);
    expect(JSON.stringify(r.error)).toContain('[redacted]');
  });

  it('reports a failed barrier release instead of claiming a rollback', async () => {
    const w = await makeWorld(2);
    w.fail.health = true;
    w.fail.release = true;
    const r = await runServerMigration(w.options);
    expect(r.status).toBe('aborted');
    expect(r.rolledBackBarrier).toBe(false);
    expect(r.error).toMatch(/barrier release failed: HTTP 500/);
  });

  it('does not engage the barrier when it cannot be engaged, but still tries to release it', async () => {
    const w = await makeWorld(2);
    w.fail.barrier = true;
    const r = await runServerMigration(w.options);
    expect(r.status).toBe('aborted');
    expect(w.events).not.toContain('ssh:a.example.com:pkill');
    expect(r.rolledBackBarrier).toBe(true);
  });

  it('Mode A and dry runs cause no ssh and no HTTP side effects', async () => {
    const w = await makeWorld(2);
    const modeA = await runServerMigration({ ...w.options, dbDriver: 'postgres' });
    expect(modeA).toMatchObject({ status: 'aborted', guidance: MODE_A_GUIDANCE });
    const dry = await runServerMigration({ ...w.options, dryRun: true });
    expect(dry.status).toBe('dry_run');
    expect(w.commands).toHaveLength(0);
    expect(w.fetches).toHaveLength(0);
    expect(existsSync(dbOf(w.dirB))).toBe(false);
  });

  it('rejects shell metacharacters in hosts, data dirs and URLs before any command runs', async () => {
    const w = await makeWorld(1);
    for (const patch of [
      { target: 'b.example.com; rm -rf /' },
      { source: 'a.example.com`id`' },
      { dataDir: '/var/cms; rm -rf /' },
      { targetDataDir: '/tmp/../etc' },
      { sourceInternalUrl: 'file:///etc/passwd' },
      { sourceWorkerUrls: ['ftp://w1.example.com'] },
      { keyPath: '/k/$(id)' },
      { secret: 'short' },
    ] as Array<Partial<MigrateServerOptions>>) {
      const r = await runServerMigration({ ...w.options, ...patch });
      expect(r.status, JSON.stringify(patch)).toBe('aborted');
      expect(JSON.stringify(r)).not.toContain(SECRET);
    }
    expect(w.commands).toHaveLength(0);
    expect(w.fetches).toHaveLength(0);
    expect(readFileSync(path.join(w.dirA, '.env'), 'utf8')).toContain('INTERNAL_HMAC_SECRET');
  });
});

describe.skipIf(!process.env.RUN_BENCHMARKS)('migrate-server timing', () => {
  it('keeps the write pause under 5 s for 1,000 rows', async () => {
    const w = await makeWorld(1000);
    expect((await runServerMigration(w.options)).writePauseMs).toBeLessThan(5000);
  });
});
