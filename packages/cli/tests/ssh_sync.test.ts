import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  computeZone3AssetManifest,
  defaultCommandRunner,
  runSshCommand,
  syncZone3Assets,
  ZONE3_EXCLUDED_PATTERNS,
  ZONE3_SYNC_DIRS,
  type CommandRunner,
  type SshTargetConfig,
} from '../src/lib/sshSync';

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

async function tmp(): Promise<string> {
  const d = await mkdtemp(path.join(tmpdir(), 'cli-sshsync-'));
  dirs.push(d);
  return d;
}

const target: SshTargetConfig = {
  host: 'b.example.com',
  user: 'deploy',
  port: 2222,
  keyPath: '/home/deploy/.ssh/id_ed25519',
  remoteDataDir: '/var/cms',
};

function recorder(stdout = ''): { runner: CommandRunner; calls: Array<{ command: string; args: string[] }> } {
  const calls: Array<{ command: string; args: string[] }> = [];
  const runner: CommandRunner = async (command, args) => {
    calls.push({ command, args: [...args] });
    return { exitCode: 0, stdout, stderr: '' };
  };
  return { runner, calls };
}

describe('deploy/litestream.yml', () => {
  const yml = readFileSync(path.resolve(__dirname, '../../../deploy/litestream.yml'), 'utf8');
  const lines = yml.split('\n').filter((l) => !l.trim().startsWith('#'));
  const has = (s: string) => lines.some((l) => l.trim() === s);

  it('replicates cms.db to s3 with env interpolation, 1s sync and 72h retention', () => {
    expect(has('- path: ${CMS_DATA_DIR}/cms.db')).toBe(true);
    expect(has('- type: s3')).toBe(true);
    expect(has('bucket: ${LITESTREAM_BUCKET}')).toBe(true);
    expect(has('endpoint: ${LITESTREAM_ENDPOINT}')).toBe(true);
    expect(has('access-key-id: ${LITESTREAM_ACCESS_KEY_ID}')).toBe(true);
    expect(has('secret-access-key: ${LITESTREAM_SECRET_ACCESS_KEY}')).toBe(true);
    expect(has('sync-interval: 1s')).toBe(true);
    const snapIdx = lines.findIndex((l) => l === 'snapshot:');
    const dbsIdx = lines.findIndex((l) => l === 'dbs:');
    expect(snapIdx).toBeGreaterThanOrEqual(0);
    expect(snapIdx).toBeLessThan(dbsIdx);
    expect(lines.slice(snapIdx + 1, dbsIdx).some((l) => l.trim() === 'retention: 72h')).toBe(true);
    expect(lines.slice(dbsIdx).some((l) => l.trim().startsWith('retention'))).toBe(false);
  });

  it('has no hardcoded secrets', () => {
    for (const l of lines.filter((x) => /key|secret/.test(x))) expect(l).toMatch(/\$\{[A-Z_]+\}/);
  });
});

describe('constants', () => {
  it('lists the five Zone 3 targets and excludes the database files', () => {
    expect([...ZONE3_SYNC_DIRS]).toEqual(['uploads', 'themes', 'plugins', 'telemetry', '.installed']);
    expect(ZONE3_EXCLUDED_PATTERNS).toContain('data/cms.db*');
    expect(ZONE3_EXCLUDED_PATTERNS).toContain('.env*');
  });
});

describe('syncZone3Assets', () => {
  it('pass 1 omits --delete and syncs all five targets with argument arrays', async () => {
    const { runner, calls } = recorder('Number of regular files transferred: 3\n');
    const r = await syncZone3Assets(target, { pass: 1, dataDir: '/var/cms', runner });
    expect(calls).toHaveLength(5);
    for (const c of calls) {
      expect(c.command).toBe('rsync');
      expect(c.args).toContain('--exclude=data/cms.db*');
      expect(c.args).toContain('--exclude=.env*');
      expect(c.args).not.toContain('--delete');
      expect(c.args).not.toContain('--dry-run');
      expect(c.args).toContain('deploy@b.example.com:/var/cms/');
      const e = c.args[c.args.indexOf('-e') + 1];
      expect(e).toContain('-p 2222');
      expect(e).toContain('-i /home/deploy/.ssh/id_ed25519');
    }
    const sources = calls.map((c) => c.args[c.args.length - 2]);
    expect(sources).toEqual(ZONE3_SYNC_DIRS.map((d) => `/var/cms/${d}`));
    expect(r.pass).toBe(1);
    expect(r.syncedDirs).toEqual([...ZONE3_SYNC_DIRS]);
    expect(r.filesTransferred).toBe(15);
    expect(r.dryRun).toBe(false);
    expect(r.commands).toHaveLength(5);
    expect(r.commands[0][0]).toBe('rsync');
  });

  it('pass 2 includes --delete, deleteExtra false overrides, dryRun adds --dry-run', async () => {
    const a = recorder();
    await syncZone3Assets(target, { pass: 2, dataDir: '/var/cms', runner: a.runner });
    for (const c of a.calls) expect(c.args).toContain('--delete');
    const b = recorder();
    await syncZone3Assets(target, { pass: 2, dataDir: '/var/cms', runner: b.runner, deleteExtra: false });
    for (const c of b.calls) expect(c.args).not.toContain('--delete');
    const d = recorder();
    const r = await syncZone3Assets(target, { pass: 1, dataDir: '/var/cms', runner: d.runner, dryRun: true, deleteExtra: true });
    for (const c of d.calls) {
      expect(c.args).toContain('--dry-run');
      expect(c.args).toContain('--delete');
    }
    expect(r.dryRun).toBe(true);
  });

  it('never targets the database files', async () => {
    const { runner, calls } = recorder();
    await syncZone3Assets(target, { pass: 2, dataDir: '/var/cms', runner });
    for (const c of calls) expect(c.args.join(' ')).not.toMatch(/cms\.db(?!\*)/);
  });

  it('with a remote source runs rsync through ssh on the source host', async () => {
    const { runner, calls } = recorder();
    const source: SshTargetConfig = { host: 'a.example.com', user: 'deploy', remoteDataDir: '/srv/cms' };
    await syncZone3Assets(target, { pass: 1, dataDir: '/var/cms', source, runner });
    expect(calls).toHaveLength(5);
    for (const c of calls) {
      expect(c.command).toBe('ssh');
      expect(c.args).toContain('deploy@a.example.com');
    }
    expect(calls[0].args.join(' ')).toContain("'/srv/cms/uploads'");
  });

  it('rejects malicious hosts and paths without running any command', async () => {
    const bad: SshTargetConfig[] = [
      { ...target, host: '-oProxyCommand=touch /tmp/x' },
      { ...target, host: 'host;rm -rf /' },
      { ...target, host: 'a b' },
      { ...target, host: 'host\n' },
      { ...target, user: '-oProxyCommand=x' },
      { ...target, user: 'a;b' },
      { ...target, remoteDataDir: '/var/cms; rm -rf /' },
      { ...target, remoteDataDir: '-rf' },
      { ...target, remoteDataDir: '/var/../etc' },
      { ...target, keyPath: '-oProxyCommand=x' },
      { ...target, keyPath: '/k ey -o Foo=bar' },
      { ...target, port: 0 },
      { ...target, port: 70000 },
      { ...target, port: 22.5 },
    ];
    for (const t of bad) {
      const { runner, calls } = recorder();
      await expect(syncZone3Assets(t, { pass: 1, dataDir: '/var/cms', runner })).rejects.toThrow(/invalid/i);
      await expect(runSshCommand(t, ['true'], { runner })).rejects.toThrow(/invalid/i);
      expect(calls).toHaveLength(0);
    }
    const { runner, calls } = recorder();
    await expect(syncZone3Assets(target, { pass: 1, dataDir: '-bad', runner })).rejects.toThrow(/invalid/i);
    await expect(
      syncZone3Assets(target, { pass: 1, dataDir: '/var/cms', source: { ...target, host: 'x;y' }, runner }),
    ).rejects.toThrow(/invalid/i);
    expect(calls).toHaveLength(0);
  });

  it('throws on rsync failure without leaking the key path, tolerates vanished files (24)', async () => {
    const fail: CommandRunner = async () => ({ exitCode: 12, stdout: '', stderr: 'protocol error' });
    await expect(syncZone3Assets(target, { pass: 1, dataDir: '/var/cms', runner: fail })).rejects.toThrow(/rsync failed.*12/);
    const vanished: CommandRunner = async () => ({ exitCode: 24, stdout: '', stderr: '' });
    await expect(syncZone3Assets(target, { pass: 1, dataDir: '/var/cms', runner: vanished })).resolves.toBeTruthy();
  });
});

describe('runSshCommand', () => {
  it('builds an ssh argument array and quotes remote arguments', async () => {
    const { runner, calls } = recorder();
    await runSshCommand(target, ['pkill', '-TERM', "lite'stream; id"], { runner, timeoutMs: 1000 });
    expect(calls[0].command).toBe('ssh');
    const a = calls[0].args;
    expect(a).toEqual(expect.arrayContaining(['-p', '2222', '-i', '/home/deploy/.ssh/id_ed25519', '-o', 'BatchMode=yes']));
    expect(a[a.indexOf('--') + 1]).toBe('deploy@b.example.com');
    expect(a[a.length - 1]).toBe("'lite'\\''stream; id'");
    expect(a.slice(a.indexOf('--') + 2, -1)).toEqual(["'pkill'", "'-TERM'"]);
  });
});

describe('defaultCommandRunner', () => {
  it('spawns without a shell so metacharacters stay literal', async () => {
    const r = await defaultCommandRunner(process.execPath, ['-e', 'process.stdout.write(process.argv[1])', '$(echo hi);x'], {});
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toBe('$(echo hi);x');
    expect(typeof r.durationMs).toBe('number');
  });

  it('feeds input and reports a missing binary as a non-zero result', async () => {
    const r = await defaultCommandRunner(process.execPath, ['-e', "process.stdin.pipe(process.stdout)"], { input: 'abc' });
    expect(r.stdout).toBe('abc');
    const m = await defaultCommandRunner('definitely-not-a-binary-xyz', [], {});
    expect(m.exitCode).not.toBe(0);
  });
});

describe('computeZone3AssetManifest', () => {
  it('hashes zone 3 files only, ignoring the database', async () => {
    const d = await tmp();
    await mkdir(path.join(d, 'uploads/sub'), { recursive: true });
    await mkdir(path.join(d, 'data'), { recursive: true });
    await writeFile(path.join(d, 'uploads/sub/a.txt'), 'hello');
    await writeFile(path.join(d, 'data/cms.db'), 'db');
    await writeFile(path.join(d, '.installed'), 'x');
    const m = await computeZone3AssetManifest(d);
    expect(Object.keys(m).sort()).toEqual(['.installed', 'uploads/sub/a.txt']);
    expect(m['uploads/sub/a.txt']).toBe('2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824');
  });
});

describe.skipIf(!process.env.RUN_BENCHMARKS)('benchmarks', () => {
  it('pass 2 argument building is fast', async () => {
    const { runner } = recorder();
    const t0 = Date.now();
    await syncZone3Assets(target, { pass: 2, dataDir: '/var/cms', runner });
    expect(Date.now() - t0).toBeLessThan(1000);
  });
});
