import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const ciPath = path.join(repoRoot, 'deploy', 'github-workflows', 'ci.yml');
const releasePath = path.join(repoRoot, 'deploy', 'github-workflows', 'build-release.yml');

const yqProbe = spawnSync('yq', ['--version'], { encoding: 'utf8' });
const yqSkip = yqProbe.status === 0 ? false : 'yq is not on PATH; YAML parse checks skipped';

const PINNED = new Set([
  'actions/checkout@v7.0.1',
  'actions/setup-node@v7.2.0',
  'pnpm/action-setup@v6.1.1',
  'actions/setup-go@v7.1.0',
  'actions/upload-artifact@v7.0.2',
  'actions/download-artifact@v8.0.2',
]);

type Step = { uses?: string; run?: string; env?: Record<string, string>; with?: Record<string, unknown> };
type Job = { 'runs-on'?: string; needs?: string | string[]; steps?: Step[] };
type Workflow = { name: string; permissions?: Record<string, string>; concurrency?: Record<string, unknown>; jobs: Record<string, Job>; on: Record<string, any> };

function parse(file: string): Workflow {
  const r = spawnSync('yq', ['-o=json', '.', file], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout) as Workflow;
}
const text = (f: string) => readFileSync(f, 'utf8');

test('both workflow files parse and jobs have runs-on and steps', { skip: yqSkip }, () => {
  for (const f of [ciPath, releasePath]) {
    const wf = parse(f);
    assert.ok(wf.name);
    for (const [id, job] of Object.entries(wf.jobs)) {
      assert.ok(job['runs-on'], `${id} runs-on`);
      assert.ok(Array.isArray(job.steps) && job.steps.length > 0, `${id} steps`);
    }
  }
});

test('ci.yml content', () => {
  const t = text(ciPath);
  for (const s of ['check-theme-licenses.ts', 'pnpm typecheck', 'pnpm lint', 'go test -race', '--frozen-lockfile', 'verify:', 'go-tests:', 'integration:', 'postgres:17', 'valkey/valkey', 'TEST_POSTGRES_URI', 'TEST_DATABASE_URL', 'VALKEY_TEST_URL', 'check:workspace', 'check:licenses']) {
    assert.ok(t.includes(s), `ci.yml missing ${s}`);
  }
  assert.match(t, /^name: CI$/m);
});

test('ci.yml structure', { skip: yqSkip }, () => {
  const wf = parse(ciPath);
  assert.deepEqual(Object.keys(wf.jobs).sort(), ['e2e', 'go-tests', 'integration', 'publish-videos', 'verify']);
  assert.ok('push' in wf.on && 'pull_request' in wf.on);
  assert.equal(wf.permissions?.contents, 'read');
});

test('build-release.yml content', () => {
  const t = text(releasePath);
  for (const s of [
    'package-standalone.ts', 'none', 'expand_safe', 'exclusive_lock', 'paths-ignore',
    'cancel-in-progress: false', 'X-Gateway-HMAC', '/internal/deploy', '--data-binary',
    'verify:', 'build-package:', 'deploy:',
  ]) {
    assert.ok(t.includes(s), `build-release.yml missing ${s}`);
  }
  assert.match(t, /^name: Build Release$/m);
  assert.ok(!/curl[^\n]*\s-d\s/.test(t), 'curl must not use -d');
});

test('build-release.yml structure', { skip: yqSkip }, () => {
  const wf = parse(releasePath);
  assert.deepEqual(Object.keys(wf.jobs).sort(), ['build-package', 'deploy', 'verify']);
  assert.deepEqual(wf.jobs['build-package'].needs, 'verify');
  assert.deepEqual(wf.jobs.deploy.needs, 'build-package');
  assert.equal(wf.concurrency?.group, 'build-release');
  assert.equal(wf.concurrency?.['cancel-in-progress'], false);
  assert.deepEqual(wf.on.push['paths-ignore'], ['**/*.md', 'docs/**']);
  const input = wf.on.workflow_dispatch.inputs.migrationMode;
  assert.equal(input.type, 'choice');
  assert.deepEqual(input.options, ['none', 'expand_safe', 'exclusive_lock']);
  assert.equal(input.default, 'none');
  assert.equal(wf.permissions?.contents, 'read');
});

test('every uses: is pinned to an exact allowed tag', () => {
  for (const f of [ciPath, releasePath]) {
    const uses = [...text(f).matchAll(/^\s*-?\s*uses:\s*(\S+)/gm)].map((m) => m[1]);
    assert.ok(uses.length > 0);
    for (const u of uses) assert.ok(PINNED.has(u), `${path.basename(f)}: ${u} not pinned to an allowed tag`);
  }
});

test('.github/workflows holds manual-only copies of the staged templates', () => {
  const liveDir = path.join(repoRoot, '.github', 'workflows');
  assert.ok(existsSync(liveDir));
  for (const [file, removed] of [
    ['ci.yml', '  push:\n  pull_request:\n'],
    ['build-release.yml', "  push:\n    branches: [main]\n    paths-ignore:\n      - '**/*.md'\n      - 'docs/**'\n"],
  ] as const) {
    const live = text(path.join(liveDir, file));
    const staged = text(path.join(repoRoot, 'deploy', 'github-workflows', file));
    const onBlock = /^on:\n((?:[ \t]+.*\n|\n)*?)(?=^\S)/m.exec(live)?.[1] ?? '';
    // Only workflow_dispatch (with optional inputs) may trigger the live copy.
    assert.match(onBlock, /^  workflow_dispatch:/m, `${file}: workflow_dispatch`);
    assert.doesNotMatch(onBlock, /^  (push|pull_request|pull_request_target|schedule|workflow_run|release):/m, `${file}: automatic trigger`);
    // Apart from the header comment and the removed automatic triggers, the copy equals the template.
    const body = live.replace(/^# .*\n/, '');
    const expected = file === 'ci.yml' ? staged.replace(`on:\n${removed}`, 'on:\n  workflow_dispatch:\n') : staged.replace(removed, '');
    assert.equal(body, expected, `${file}: drifted from /deploy/github-workflows/${file}`);
  }
});

test('no secret in run blocks and no literal credentials', { skip: yqSkip }, () => {
  for (const f of [ciPath, releasePath]) {
    const wf = parse(f);
    for (const [id, job] of Object.entries(wf.jobs)) {
      for (const step of job.steps ?? []) {
        if (step.run) assert.ok(!/\$\{\{\s*secrets\./.test(step.run), `${id}: secret in run block`);
      }
    }
    const t = text(f);
    assert.ok(!/(token|password|secret)[ \t]*[:=][ \t]*['"]?[A-Za-z0-9_\-]{16,}/i.test(t.replace(/\$\{\{[^}]*\}\}/g, '').replace(/PAYLOAD_SECRET: build-only-secret-0123456789abcdef/, '')), `${path.basename(f)}: literal credential`);
  }
});
