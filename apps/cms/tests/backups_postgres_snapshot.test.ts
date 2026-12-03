import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { clearActiveDiskReservations, getActiveReservedBytes, getBackupSnapshotsDir } from '@/lib/backups/diskPreflight';
import {
  MAX_STDERR_BYTES,
  PostgresBackupProvider,
  buildPgDumpCommand,
  checkPostgresBackupTools,
  takePostgresSnapshot,
} from '@/lib/backups/postgresSnapshot';
import { getBackupProvider, resetBackupDrivers } from '@/lib/backups/provider';
import { setQuiescing } from '@/lib/lifecycle/quiesce';

const URI =
  'postgres://cms_user:super_secret_pw@db.internal:5432/sartham?sslmode=verify-full&sslrootcert=/certs/ca.pem&sslcert=/certs/client.crt&sslkey=/certs/client.key&channel_binding=require';
const statfsFn = () => ({ bavail: 1e9, bsize: 4096 });

/** Test-only fake child process. */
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
  finish(code = 0) {
    this.stdout.end();
    this.exitCode = code;
    setImmediate(() => this.emit('close', code, null));
  }
}

interface SpawnCall {
  command: string;
  args: readonly string[];
  options: any;
  child: FakeChild;
}

function makeSpawn(script: (child: FakeChild, call: SpawnCall) => void | Promise<void>, versions = { pg_dump: '17.2', pg_restore: '17.2' }) {
  const calls: SpawnCall[] = [];
  const spawnFn = (command: string, args: readonly string[], options: any) => {
    const child = new FakeChild();
    const call = { command, args, options, child };
    calls.push(call);
    if (args[0] === '--version') {
      setImmediate(() => {
        child.stdout.write(`${command} (PostgreSQL) ${(versions as any)[command]}\n`);
        child.finish(0);
      });
    } else {
      setImmediate(() => void script(child, call));
    }
    return child as any;
  };
  return { spawnFn, calls };
}

let dir: string;
beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cms-pgsnap-')));
  process.env.CMS_DATA_DIR = dir;
});
afterEach(() => {
  setQuiescing(false);
  clearActiveDiskReservations();
  resetBackupDrivers();
  fs.rmSync(dir, { recursive: true, force: true });
});

const partials = () => (fs.existsSync(getBackupSnapshotsDir()) ? fs.readdirSync(getBackupSnapshotsDir()).filter((f) => f.endsWith('.partial')) : []);

describe('tool checks', () => {
  it('accepts 17+ and rejects ENOENT and older majors', async () => {
    expect(await checkPostgresBackupTools({ spawnFn: makeSpawn(() => {}).spawnFn })).toEqual({ pgDump: 17, pgRestore: 17 });
    await expect(checkPostgresBackupTools({ spawnFn: makeSpawn(() => {}, { pg_dump: '16.4', pg_restore: '17.0' }).spawnFn })).rejects.toThrow(/too old/);
    const enoent = () => {
      throw Object.assign(new Error('spawn pg_dump ENOENT'), { code: 'ENOENT' });
    };
    await expect(checkPostgresBackupTools({ spawnFn: enoent as any })).rejects.toThrow(/not found on PATH/);
  });
});

describe('buildPgDumpCommand', () => {
  it('keeps the password and TLS settings out of args', () => {
    const cmd = buildPgDumpCommand(URI);
    expect(cmd.args).toEqual(expect.arrayContaining(['--format=custom', '--compress=6', '--no-owner', '--no-privileges', '--host=db.internal', '--port=5432', '--username=cms_user', '--dbname=sartham']));
    expect(cmd.args.join(' ')).not.toContain('super_secret_pw');
    expect(cmd.env).toEqual({
      PGPASSWORD: 'super_secret_pw',
      PGSSLMODE: 'verify-full',
      PGSSLROOTCERT: '/certs/ca.pem',
      PGSSLCERT: '/certs/client.crt',
      PGSSLKEY: '/certs/client.key',
      PGCHANNELBINDING: 'require',
    });
    expect(() => buildPgDumpCommand('mysql://x@h/db')).toThrow();
  });
});

describe('takePostgresSnapshot', () => {
  it('streams to .dump.partial and promotes only after close and finish', async () => {
    const chunks = [Buffer.from('PGDMP'), Buffer.alloc(100_000, 7), Buffer.from('tail')];
    let sawPartial = false;
    const { spawnFn, calls } = makeSpawn(async (child) => {
      for (const c of chunks) child.stdout.write(c);
      // The write stream opens asynchronously; wait for the partial file under load.
      for (let i = 0; i < 100 && partials().length === 0; i++) await new Promise((r) => setTimeout(r, 10));
      sawPartial = partials().length === 1 && !fs.readdirSync(getBackupSnapshotsDir()).some((f) => f.endsWith('.dump'));
      child.finish(0);
    });
    const res = await takePostgresSnapshot({ databaseUri: URI, spawnFn, statfsFn, now: new Date('2026-12-02T10:11:12Z') });
    expect(sawPartial).toBe(true);
    expect(path.basename(res.snapshotPath)).toBe('cms_snapshot_20261202_101112.dump');
    expect(fs.statSync(res.snapshotPath).mode & 0o777).toBe(0o600);
    expect(res.sha256).toBe(createHash('sha256').update(Buffer.concat(chunks)).digest('hex'));
    expect(res.driver).toBe('postgres');
    const dump = calls.find((c) => c.command === 'pg_dump' && c.args[0] !== '--version')!;
    expect(dump.options.shell).toBe(false);
    expect(dump.options.env.PGPASSWORD).toBe('super_secret_pw');
    expect(JSON.stringify(dump.args)).not.toContain('super_secret_pw');
    expect(partials()).toEqual([]);
    expect(getActiveReservedBytes()).toBe(0);
  });

  it('caps stderr and never leaks the password on a non-zero exit', async () => {
    const { spawnFn } = makeSpawn((child) => {
      child.stderr.write(`FATAL password authentication failed for super_secret_pw ${URI} `);
      child.stderr.write('x'.repeat(MAX_STDERR_BYTES * 2));
      setImmediate(() => child.finish(1));
    });
    const err = await takePostgresSnapshot({ databaseUri: URI, spawnFn, statfsFn }).catch((e) => e);
    expect(err.message).toMatch(/exited with 1/);
    expect(err.message).not.toContain('super_secret_pw');
    expect(err.message.length).toBeLessThan(MAX_STDERR_BYTES + 500);
    expect(partials()).toEqual([]);
    expect(getActiveReservedBytes()).toBe(0);
  });

  it('kills with SIGTERM then SIGKILL on timeout and cleans up', async () => {
    let child!: FakeChild;
    const { spawnFn } = makeSpawn((c) => {
      child = c;
      c.ignoreTerm = true;
      c.stdout.write('partial data');
    });
    const err = await takePostgresSnapshot({ databaseUri: URI, spawnFn, statfsFn, timeoutMs: 30, killGraceMs: 10 }).catch((e) => e);
    expect(err.message).toMatch(/timed out/);
    await new Promise((r) => setTimeout(r, 30));
    expect(child.kills).toEqual(['SIGTERM', 'SIGKILL']);
    expect(partials()).toEqual([]);
  });

  it('kills on abort and on a write-stream error', async () => {
    const ac = new AbortController();
    let child!: FakeChild;
    const { spawnFn } = makeSpawn((c) => {
      child = c;
      c.stdout.write('data');
      setTimeout(() => ac.abort(), 5);
    });
    const err = await takePostgresSnapshot({ databaseUri: URI, spawnFn, statfsFn, signal: ac.signal }).catch((e) => e);
    expect(err.message).toMatch(/aborted/);
    expect(child.kills[0]).toBe('SIGTERM');
    expect(partials()).toEqual([]);

    const { spawnFn: spawn2 } = makeSpawn((c) => {
      child = c;
      for (const f of fs.readdirSync(getBackupSnapshotsDir())) fs.rmSync(path.join(getBackupSnapshotsDir(), f));
      fs.rmSync(getBackupSnapshotsDir(), { recursive: true });
      c.stdout.write(Buffer.alloc(200_000));
    });
    const err2 = await takePostgresSnapshot({ databaseUri: URI, spawnFn: spawn2, statfsFn, timeoutMs: 2000 }).catch((e) => e);
    expect(err2).toBeInstanceOf(Error);
    expect(getActiveReservedBytes()).toBe(0);
  });

  it('resolves on cold start and rejects with 503 while quiescing', async () => {
    expect(getBackupProvider('postgres')).toBeInstanceOf(PostgresBackupProvider);
    setQuiescing(true);
    const err = await takePostgresSnapshot({ databaseUri: URI, spawnFn: makeSpawn(() => {}).spawnFn, statfsFn }).catch((e) => e);
    expect(err.status).toBe(503);
  });
});
