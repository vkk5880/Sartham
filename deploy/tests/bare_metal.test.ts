import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const pm2Config = path.join(repoRoot, 'deploy', 'ecosystem.config.cjs');
const unitPath = path.join(repoRoot, 'deploy', 'systemd', 'cms.service');
const shPath = path.join(repoRoot, 'deploy', 'build-standalone.sh');
const ps1Path = path.join(repoRoot, 'deploy', 'build-standalone.ps1');

const tmpDirs: string[] = [];
function makeTmp(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}
after(() => {
  for (const dir of tmpDirs) rmSync(dir, { recursive: true, force: true });
});

function findTool(name: string): string | undefined {
  const r = spawnSync('bash', ['-c', `command -v "$1"`, 'bash', name], { encoding: 'utf8' });
  const out = r.stdout.trim();
  return r.status === 0 && out ? out : undefined;
}

const baseEnv = (): NodeJS.ProcessEnv => {
  const env = { ...process.env };
  for (const key of [
    'CMS_WORKERS',
    'WEB_CONCURRENCY',
    'CMS_POOL_BASE_PORT',
    'CMS_SERVER_JS',
    'CMS_CURRENT_DIR',
    'CMS_WORKER_MEMORY_LIMIT_MB',
    'CMS_DATA_DIR',
    'DB_DRIVER',
    'CMS_MODE',
  ]) {
    delete env[key];
  }
  return env;
};

interface PmApp {
  name: string;
  script: string;
  cwd: string;
  exec_mode: string;
  instances: number;
  kill_timeout: number;
  autorestart: boolean;
  node_args: string[];
  env: Record<string, string>;
}

function loadPm2(overrides: Record<string, string>): { apps?: PmApp[]; error?: string } {
  const r = spawnSync(
    process.execPath,
    ['-e', `process.stdout.write(JSON.stringify(require(${JSON.stringify(pm2Config)})))`],
    { env: { ...baseEnv(), ...overrides }, encoding: 'utf8', timeout: 10_000 },
  );
  if (r.status !== 0) return { error: r.stderr };
  return JSON.parse(r.stdout) as { apps: PmApp[] };
}

describe('PM2 ecosystem config', () => {
  it('builds 3 workers for CMS_WORKERS=3', () => {
    const { apps } = loadPm2({ CMS_WORKERS: '3' });
    assert.ok(apps);
    assert.equal(apps.length, 3);
    apps.forEach((app, i) => {
      assert.equal(app.name, `sartham-cms-${i}`);
      assert.equal(app.env.PORT, String(3010 + i));
      assert.equal(app.env.WORKER_INDEX, String(i));
      assert.equal(app.env.WORKER_TOTAL, '3');
      assert.equal(app.env.HOSTNAME, '127.0.0.1');
      assert.equal(app.env.CMS_DATA_DIR, '/var/cms/shared');
      assert.equal(app.env.DB_DRIVER, 'sqlite');
      assert.equal(app.env.CMS_MODE, 'visual');
      assert.equal(app.env.MODERNC_SQLITE_OFD_LOCK, '1');
      assert.ok(app.script.endsWith('apps/cms/server.js'));
      assert.equal(app.cwd, '/var/cms/current');
      assert.equal(app.exec_mode, 'fork');
      assert.equal(app.instances, 1);
      assert.equal(app.kill_timeout, 8000);
      assert.equal(app.autorestart, true);
      assert.deepEqual(app.node_args, ['--max-old-space-size=512']);
    });
  });

  it('never uses next start or pnpm', () => {
    const text = readFileSync(pm2Config, 'utf8');
    assert.ok(!/next start/.test(text));
    assert.ok(!/pnpm/.test(text));
    const { apps } = loadPm2({ CMS_WORKERS: '2' });
    assert.ok(!/next start|pnpm/.test(JSON.stringify(apps)));
  });

  it('honors base port, memory, server path, current dir, data dir, mode', () => {
    const { apps } = loadPm2({
      CMS_WORKERS: '2',
      CMS_POOL_BASE_PORT: '4100',
      CMS_WORKER_MEMORY_LIMIT_MB: '768',
      CMS_SERVER_JS: 'custom/server.js',
      CMS_CURRENT_DIR: '/opt/cms/current',
      CMS_DATA_DIR: '/opt/cms/shared',
      CMS_MODE: 'headless',
      DB_DRIVER: 'postgres',
    });
    assert.ok(apps);
    assert.equal(apps[1].env.PORT, '4101');
    assert.deepEqual(apps[0].node_args, ['--max-old-space-size=768']);
    assert.equal(apps[0].script, 'custom/server.js');
    assert.equal(apps[0].cwd, '/opt/cms/current');
    assert.equal(apps[0].env.CMS_DATA_DIR, '/opt/cms/shared');
    assert.equal(apps[0].env.CMS_MODE, 'headless');
    assert.equal(apps[0].env.DB_DRIVER, 'postgres');
  });

  it('auto is clamped to 1..10', () => {
    const { apps } = loadPm2({ CMS_WORKERS: 'auto' });
    assert.ok(apps);
    assert.ok(apps.length >= 1 && apps.length <= 10);
    assert.equal(apps[0].env.WORKER_TOTAL, String(apps.length));
  });

  it('clamps large integers to 10', () => {
    const { apps } = loadPm2({ CMS_WORKERS: '64' });
    assert.ok(apps);
    assert.equal(apps.length, 10);
    assert.equal(apps[9].env.PORT, '3019');
  });

  it('falls back to WEB_CONCURRENCY, and CMS_WORKERS wins', () => {
    assert.equal(loadPm2({ WEB_CONCURRENCY: '2' }).apps?.length, 2);
    assert.equal(loadPm2({ CMS_WORKERS: '4', WEB_CONCURRENCY: '2' }).apps?.length, 4);
    assert.equal(loadPm2({ CMS_WORKERS: 'auto', WEB_CONCURRENCY: '2' }).apps?.length !== undefined, true);
  });

  for (const bad of ['0', '-1', 'abc', '1.5', '2x']) {
    it(`throws a clear error for CMS_WORKERS=${bad}`, () => {
      const result = loadPm2({ CMS_WORKERS: bad });
      assert.ok(result.error, 'expected a load failure');
      assert.match(result.error, /\[PM2 CONFIG ERROR\].*CMS_WORKERS/);
    });
  }

  it('throws for an invalid WEB_CONCURRENCY', () => {
    const result = loadPm2({ WEB_CONCURRENCY: 'many' });
    assert.match(result.error ?? '', /\[PM2 CONFIG ERROR\].*WEB_CONCURRENCY/);
  });
});

describe('systemd unit', () => {
  const text = readFileSync(unitPath, 'utf8');
  const lines = text.split('\n').map((l) => l.trim());

  it('has the S8 keys', () => {
    const required = [
      'Description=Sartham CMS gateway',
      'After=network-online.target',
      'Wants=network-online.target',
      '[Service]',
      'Type=simple',
      'User=sartham',
      'Group=sartham',
      'WorkingDirectory=/var/cms/current',
      'Environment=CMS_DATA_DIR=/var/cms/shared',
      'Environment=CMS_WORKERS=auto',
      'Environment=CMS_ENV=production',
      'Environment="CMS_WORKER_CMD=node apps/cms/server.js"',
      'EnvironmentFile=-/etc/sartham/cms.env',
      'ExecStart=/usr/local/bin/gateway',
      'Restart=always',
      'RestartSec=2',
      'TimeoutStopSec=15',
      'KillSignal=SIGTERM',
      'NoNewPrivileges=true',
      'ProtectSystem=strict',
      'ProtectHome=true',
      'PrivateTmp=true',
      'ReadWritePaths=/var/cms',
      'AmbientCapabilities=CAP_NET_BIND_SERVICE',
      '[Install]',
      'WantedBy=multi-user.target',
    ];
    for (const line of required) assert.ok(lines.includes(line), `missing: ${line}`);
  });

  it('creates the /var/cms/apps link before the gateway starts', () => {
    const pre = lines.indexOf('ExecStartPre=/bin/ln -sfn current/apps /var/cms/apps');
    assert.ok(pre >= 0, 'missing ExecStartPre link');
    assert.ok(pre < lines.indexOf('ExecStart=/usr/local/bin/gateway'), 'ExecStartPre must precede ExecStart');
    const pres = lines.filter((l) => l.startsWith('ExecStartPre='));
    assert.equal(pres.length, 1);
    const target = pres[0].split(/\s+/)[2];
    assert.ok(!path.isAbsolute(target), 'link target must be relative');
    assert.ok(!/SECRET|TOKEN|PASSWORD|KEY|next build|pnpm/i.test(pres[0]));
  });

  it('has no build step, pnpm or secret values', () => {
    assert.ok(!/next build/.test(text));
    assert.ok(!/pnpm/.test(text));
    assert.ok(!/User=root/.test(text));
    const assignments = lines.filter((l) => /^Environment=/.test(l));
    for (const line of assignments) {
      assert.ok(!/SECRET|TOKEN|PASSWORD|KEY/i.test(line), `secret-like variable: ${line}`);
    }
  });

  const analyze = findTool('systemd-analyze');
  it('passes systemd-analyze verify (ExecStart pointed at an existing executable)', { skip: analyze ? false : 'systemd-analyze not found on PATH' }, () => {
    // The real unit names /usr/local/bin/gateway, which does not exist on a build host and
    // makes verify report only that missing binary. To get a clean verify, a temp copy has
    // ExecStart pointed at an existing executable. All other lines are untouched.
    const dir = makeTmp('cms-unit-');
    const exe = path.join(dir, 'gateway');
    writeFileSync(exe, '#!/bin/sh\nexit 0\n');
    chmodSync(exe, 0o755);
    const copy = path.join(dir, 'cms.service');
    const patched = text.replace('ExecStart=/usr/local/bin/gateway', `ExecStart=${exe}`);
    assert.notEqual(patched, text);
    writeFileSync(copy, patched);
    chmodSync(copy, 0o644); // systemd warns on world-writable units; do not depend on the host umask
    const r = spawnSync(analyze as string, ['verify', copy], { encoding: 'utf8', timeout: 20_000 });
    // systemd-analyze also lints the runner's own installed units; only findings about our unit count.
    const out = `${r.stdout}${r.stderr}`.split('\n').filter((l) => !/^\/(usr\/)?lib\/systemd\/|^\/etc\/systemd\//.test(l)).join('\n');
    assert.equal(r.status, 0, out);
    assert.equal(out.trim(), '', `unexpected systemd-analyze output:\n${out}`);
  });

  it('the unmodified unit only reports the missing /usr/local/bin/gateway binary', { skip: analyze ? false : 'systemd-analyze not found on PATH' }, () => {
    // Documented acceptable note: the gateway binary is installed on the target host, not here.
    if (existsSync('/usr/local/bin/gateway')) return;
    const r = spawnSync(analyze as string, ['verify', unitPath], { encoding: 'utf8', timeout: 20_000 });
    const lines = `${r.stdout}${r.stderr}`.split('\n').filter((l) => l.trim() && !/^\/(usr\/)?lib\/systemd\/|^\/etc\/systemd\//.test(l));
    assert.deepEqual(
      lines.filter((l) => !/\/usr\/local\/bin\/gateway is not executable/.test(l)),
      [],
    );
  });
});

function runSh(args: string[], opts: { env?: NodeJS.ProcessEnv; cwd?: string } = {}) {
  return spawnSync('bash', [shPath, ...args], {
    env: opts.env ?? baseEnv(),
    cwd: opts.cwd ?? repoRoot,
    encoding: 'utf8',
    timeout: 20_000,
  });
}

function makeStubs(): { dir: string; log: string; env: NodeJS.ProcessEnv } {
  const dir = makeTmp('cms-stubs-');
  const log = path.join(dir, 'calls.log');
  writeFileSync(log, '');
  for (const name of ['pnpm', 'docker']) {
    const file = path.join(dir, name);
    writeFileSync(
      file,
      `#!/bin/sh\nprintf '%s' "${name}" >> "${log}"\nfor a in "$@"; do printf ' [%s]' "$a" >> "${log}"; done\nprintf '\\n' >> "${log}"\nif [ -n "\${STUB_FAIL_ON:-}" ] && printf '%s' "$*" | grep -q -- "$STUB_FAIL_ON"; then exit "\${STUB_FAIL_CODE:-7}"; fi\nexit 0\n`,
    );
    chmodSync(file, 0o755);
  }
  return { dir, log, env: { ...baseEnv(), PATH: `${dir}:${process.env.PATH ?? ''}` } };
}

const calls = (log: string): string[] =>
  readFileSync(log, 'utf8')
    .split('\n')
    .filter(Boolean);

describe('build-standalone.sh', () => {
  it('is executable with the expected header', () => {
    const text = readFileSync(shPath, 'utf8');
    assert.ok(text.startsWith('#!/usr/bin/env bash\n'));
    assert.match(text, /^set -euo pipefail$/m);
    assert.ok(!/\beval\b/.test(text.replace(/#.*$/gm, '')));
    assert.ok(!/curl[^\n]*\|\s*(ba)?sh/.test(text));
    const mode = spawnSync('stat', ['-c', '%a', shPath], { encoding: 'utf8' }).stdout.trim();
    assert.equal(mode, '755');
  });

  it('passes bash -n', () => {
    const r = spawnSync('bash', ['-n', shPath], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
  });

  const shellcheck = findTool('shellcheck');
  it('passes shellcheck', { skip: shellcheck ? false : 'shellcheck not found on PATH' }, () => {
    const r = spawnSync(shellcheck as string, [shPath], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stdout + r.stderr);
  });

  it('--help exits 0 and lists every flag', () => {
    const r = runSh(['--help']);
    assert.equal(r.status, 0);
    for (const flag of [
      '--revision',
      '--migration-mode',
      '--artifact-url',
      '--out-dir',
      '--image',
      '--skip-build',
      '--skip-license-check',
      '--build-image',
    ]) {
      assert.ok(r.stdout.includes(flag), `help misses ${flag}`);
    }
  });

  it('exits 2 on usage errors without running any step', () => {
    const { log, env } = makeStubs();
    const cases: string[][] = [
      [],
      ['--artifact-url', 'https://a.example/rev_1.tar.gz'],
      ['--revision', 'abc', '--artifact-url', 'https://a.example/x'],
      ['--revision', '0', '--artifact-url', 'https://a.example/x'],
      ['--revision', '5', '--migration-mode', 'bogus', '--artifact-url', 'https://a.example/x'],
      ['--revision', '5'],
      ['--revision', '5', '--bogus'],
      ['--revision'],
      ['--revision', '5', '--build-image', '--out-dir', '/tmp/outside-repo'],
    ];
    for (const args of cases) {
      const r = runSh(args, { env });
      assert.equal(r.status, 2, `args ${JSON.stringify(args)} -> ${r.status}\n${r.stderr}`);
    }
    assert.deepEqual(calls(log), []);
  });

  it('runs license check, build, package in order with the right flags', () => {
    const { log, env } = makeStubs();
    const r = runSh(
      ['--revision', '43', '--migration-mode', 'expand_safe', '--artifact-url', 'https://a.example/rev_43.tar.gz'],
      { env },
    );
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(calls(log), [
      'pnpm [tsx] [scripts/check-theme-licenses.ts]',
      'pnpm [--filter] [cms] [build]',
      'pnpm [tsx] [scripts/package-standalone.ts] [--revision] [43] [--artifact-url] [https://a.example/rev_43.tar.gz] [--migration-mode] [expand_safe] [--out-dir] [dist/release]',
    ]);
  });

  it('--skip-build and --skip-license-check are honored', () => {
    const { log, env } = makeStubs();
    const r = runSh(
      ['--revision', '7', '--artifact-url', 'https://a.example/r', '--skip-build', '--skip-license-check', '--out-dir', 'dist/x'],
      { env },
    );
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(calls(log), [
      'pnpm [tsx] [scripts/package-standalone.ts] [--revision] [7] [--artifact-url] [https://a.example/r] [--migration-mode] [none] [--out-dir] [dist/x]',
    ]);
  });

  it('--build-image uses the placeholder URL and runs docker build last', () => {
    const { log, env } = makeStubs();
    const r = runSh(['--revision', '9', '--build-image', '--skip-build', '--skip-license-check'], { env });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stderr, /not deployable/);
    assert.deepEqual(calls(log), [
      'pnpm [tsx] [scripts/package-standalone.ts] [--revision] [9] [--artifact-url] [https://artifacts.example.com/rev_9.tar.gz] [--migration-mode] [none] [--out-dir] [dist/release]',
      'docker [build] [-f] [deploy/Dockerfile.runtime] [--build-arg] [RELEASE_TARBALL=dist/release/rev_9.tar.gz] [-t] [sartham/cms-runtime:rev_9] [.]',
    ]);
  });

  it('--build-image honors --image, an explicit URL, and an absolute --out-dir inside the repo', () => {
    const { log, env } = makeStubs();
    const out = path.join(repoRoot, 'dist', 'custom');
    const r = runSh(
      ['--revision', '12', '--build-image', '--skip-build', '--skip-license-check', '--image', 'example/x:1', '--artifact-url', 'https://a.example/z', '--out-dir', out],
      { env },
    );
    assert.equal(r.status, 0, r.stderr);
    const lines = calls(log);
    assert.equal(lines.length, 2);
    assert.ok(lines[0].includes('[--out-dir] [dist/custom]'));
    assert.ok(lines[0].includes('[https://a.example/z]'));
    assert.equal(
      lines[1],
      'docker [build] [-f] [deploy/Dockerfile.runtime] [--build-arg] [RELEASE_TARBALL=dist/custom/rev_12.tar.gz] [-t] [example/x:1] [.]',
    );
  });

  it('returns the failing step exit code and stops', () => {
    const { log, env } = makeStubs();
    const r = runSh(['--revision', '3', '--artifact-url', 'https://a.example/r'], {
      env: { ...env, STUB_FAIL_ON: '--filter', STUB_FAIL_CODE: '9' },
    });
    assert.equal(r.status, 9);
    assert.equal(calls(log).length, 2);
  });

  it('runs from the repo root regardless of the caller directory', () => {
    const { log, env } = makeStubs();
    const cwd = makeTmp('cms-cwd-');
    const r = runSh(['--revision', '1', '--artifact-url', 'https://a.example/r', '--skip-build', '--skip-license-check'], { env, cwd });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(calls(log).length, 1);
  });

  it('refuses when CMS_DATA_DIR is under /var/cms', () => {
    const { log, env } = makeStubs();
    for (const dir of ['/var/cms', '/var/cms/shared']) {
      const r = runSh(['--revision', '1', '--artifact-url', 'https://a.example/r'], { env: { ...env, CMS_DATA_DIR: dir } });
      assert.equal(r.status, 2);
      assert.match(r.stderr, /refusing to run under \/var\/cms/);
    }
    assert.deepEqual(calls(log), []);
  });

  it('refuses when the current directory is under /var/cms', { skip: existsSync('/var/cms') ? false : '/var/cms does not exist on this host' }, () => {
    const { log, env } = makeStubs();
    const r = runSh(['--revision', '1', '--artifact-url', 'https://a.example/r'], { env, cwd: '/var/cms' });
    assert.equal(r.status, 2);
    assert.deepEqual(calls(log), []);
  });
});

describe('build-standalone.ps1', () => {
  const text = readFileSync(ps1Path, 'utf8');

  it('declares the parameters and strict error handling', () => {
    for (const p of ['Revision', 'MigrationMode', 'ArtifactUrl', 'OutDir', 'ImageTag', 'SkipBuild', 'SkipLicenseCheck', 'BuildImage', 'Help']) {
      assert.match(text, new RegExp(`\\$${p}\\b`), `missing parameter ${p}`);
    }
    assert.match(text, /\$ErrorActionPreference = 'Stop'/);
    assert.match(text, /\$LASTEXITCODE/);
    assert.match(text, /\$OutDir = 'dist\/release'/);
    assert.match(text, /\$MigrationMode = 'none'/);
    assert.ok(!/Invoke-Expression|\biex\b/.test(text));
  });

  it('runs the same steps in the same order as the shell script', () => {
    const order = [
      'Invoke-Step \'license check\' { pnpm tsx scripts/check-theme-licenses.ts }',
      'Invoke-Step \'cms build\' { pnpm --filter cms build }',
      'Invoke-Step \'package standalone\'',
      'Invoke-Step \'docker build\'',
    ];
    const positions = order.map((s) => text.indexOf(s));
    positions.forEach((p, i) => assert.ok(p >= 0, `missing step: ${order[i]}`));
    assert.deepEqual([...positions].sort((a, b) => a - b), positions);
    assert.ok(text.includes('RELEASE_TARBALL='));
    assert.ok(text.includes('scripts/package-standalone.ts'));
    assert.ok(text.includes('docker build -f deploy/Dockerfile.runtime --build-arg'));
    assert.ok(text.includes('https://artifacts.example.com/rev_'));
    assert.ok(text.includes('sartham/cms-runtime:rev_'));
    assert.ok(text.includes('/var/cms'));
    assert.match(text, /exit 2/);
  });

  // Optional host tools dir (SARTHAM_TOOLS_DIR/bin), else PATH.
  const toolsDir = process.env.SARTHAM_TOOLS_DIR?.trim();
  const pwsh = toolsDir && existsSync(path.join(toolsDir, 'bin', 'pwsh')) ? path.join(toolsDir, 'bin', 'pwsh') : findTool('pwsh');
  const home = path.join(toolsDir || tmpdir(), 'pwshhome');
  const pwshEnv = (): NodeJS.ProcessEnv => {
    for (const d of [home, `${home}/data`, `${home}/config`, `${home}/cache`]) mkdirSync(d, { recursive: true });
    return {
      ...process.env,
      DOTNET_SYSTEM_GLOBALIZATION_INVARIANT: '1',
      DOTNET_CLI_HOME: home,
      XDG_DATA_HOME: `${home}/data`,
      XDG_CONFIG_HOME: `${home}/config`,
      XDG_CACHE_HOME: `${home}/cache`,
    };
  };

  it('parses without errors in pwsh', { skip: pwsh ? false : 'pwsh not found' }, () => {
    const script = `$errs = $null; [void][System.Management.Automation.Language.Parser]::ParseFile('${ps1Path}', [ref]$null, [ref]$errs); if ($errs.Count -gt 0) { $errs | ForEach-Object { $_.ToString() }; exit 1 }; Write-Output 'PARSE_OK'`;
    const r = spawnSync(pwsh as string, ['-NoProfile', '-NonInteractive', '-Command', script], {
      env: pwshEnv(),
      encoding: 'utf8',
      timeout: 25_000,
    });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /PARSE_OK/);
  });
});
