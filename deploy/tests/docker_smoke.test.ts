import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { spawn, spawnSync } from 'node:child_process'
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { createServer, type IncomingMessage, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join, resolve } from 'node:path'
import { after, describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(here, '..', '..')
const cmsPath = join(repoRoot, 'cms')
const cmsPs1 = join(repoRoot, 'cms.ps1')
const SECRET = 'change-me-smoke-secret-0123456789'
const created: string[] = []

function scratch(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  created.push(dir)
  return dir
}

after(() => {
  for (const dir of created) rmSync(dir, { recursive: true, force: true })
})

function which(name: string, searchPath = process.env.PATH ?? ''): string | null {
  for (const dir of searchPath.split(delimiter)) {
    if (!dir) continue
    const candidate = join(dir, name)
    if (existsSync(candidate)) return candidate
  }
  return null
}

const bashBin = which('bash') ?? '/bin/bash'
const curlBin = which('curl')
const nodeBin = process.execPath
const toolsBin = '/projects/sandbox/.tools/bin'
const shellcheckBin = which('shellcheck') ?? (existsSync(join(toolsBin, 'shellcheck')) ? join(toolsBin, 'shellcheck') : null)
const pwshBin = which('pwsh') ?? (existsSync(join(toolsBin, 'pwsh')) ? join(toolsBin, 'pwsh') : null)

interface RunResult {
  code: number | null
  stdout: string
  stderr: string
}

interface Stub {
  dir: string
  rec: string
  path: string
}

/** A mktemp dir holding a `docker` stub that records argv, env presence and stdin. */
function makeStub(): Stub {
  const dir = scratch('cms-stub-')
  const rec = join(dir, 'rec')
  const script = [
    '#!/usr/bin/env bash',
    'rec="${STUB_DOCKER_REC:?}"',
    '{ printf \'%s\\n\' "$@"; printf -- \'--END--\\n\'; } >> "$rec.args"',
    'if [ -n "${GATEWAY_HMAC_SECRET+x}" ]; then echo set >> "$rec.env"; else echo unset >> "$rec.env"; fi',
    'cat > "$rec.stdin"',
    'if [ -n "${STUB_DOCKER_OUT:-}" ]; then printf \'%s\' "$STUB_DOCKER_OUT"; fi',
    'exit "${STUB_DOCKER_EXIT:-0}"',
    '',
  ].join('\n')
  writeFileSync(join(dir, 'docker'), script)
  chmodSync(join(dir, 'docker'), 0o755)
  const dirs = [dir, dirname(nodeBin)]
  if (curlBin) dirs.push(dirname(curlBin))
  dirs.push('/usr/bin', '/bin')
  return { dir, rec, path: dirs.join(delimiter) }
}

function recordedCalls(stub: Stub): string[][] {
  const file = `${stub.rec}.args`
  if (!existsSync(file)) return []
  const calls: string[][] = []
  let current: string[] = []
  for (const line of readFileSync(file, 'utf8').split('\n').slice(0, -1)) {
    if (line === '--END--') {
      calls.push(current)
      current = []
    } else current.push(line)
  }
  return calls
}

function cleanEnv(extra: Record<string, string>, path: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { PATH: path, HOME: process.env.HOME ?? tmpdir(), LANG: 'C' }
  return { ...env, ...extra }
}

function runCms(args: string[], env: NodeJS.ProcessEnv, script = cmsPath): Promise<RunResult> {
  return new Promise((resolveRun, reject) => {
    const child = spawn(bashBin, [script, ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (d: Buffer) => (stdout += d.toString('utf8')))
    child.stderr.on('data', (d: Buffer) => (stderr += d.toString('utf8')))
    child.on('error', reject)
    child.on('close', (code) => resolveRun({ code, stdout, stderr }))
  })
}

const validManifest = {
  revision: 44,
  sha256: 'a'.repeat(64),
  migrationMode: 'none',
  artifactUrl: 'https://artifacts.example.com/rev_44.tar.gz',
  createdAt: '2026-12-03T10:00:00.000Z',
}

function writeManifest(over: Record<string, unknown> = {}, raw?: string): string {
  const dir = scratch('cms-manifest-')
  const file = join(dir, 'release.json')
  writeFileSync(file, raw ?? `${JSON.stringify({ ...validManifest, ...over }, null, 2)}\n`)
  return file
}

interface Seen {
  method?: string
  url?: string
  headers: IncomingMessage['headers']
  body: Buffer
}

async function withServer(
  reply: (seen: Seen) => { status: number; body: string },
  fn: (url: string, seen: Seen[]) => Promise<void>,
): Promise<void> {
  const seen: Seen[] = []
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      const entry: Seen = { method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks) }
      seen.push(entry)
      const out = reply(entry)
      res.writeHead(out.status, { 'Content-Type': 'application/json' })
      res.end(out.body)
    })
  })
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok))
  const port = (server.address() as AddressInfo).port
  try {
    await fn(`http://127.0.0.1:${port}`, seen)
  } finally {
    await new Promise<void>((ok) => server.close(() => ok()))
  }
}

function composePrefix(mode: string, analytics = false, root = repoRoot): string[] {
  const out = ['compose']
  if (existsSync(join(root, '.env'))) out.push('--env-file', join(root, '.env'))
  out.push('-p', `sartham-${mode}`, '-f', `deploy/docker-compose.${mode}.yml`)
  if (analytics) out.push('--profile', 'analytics')
  return out
}

describe('./cms CLI (always run)', () => {
  it('--help exits 0 and lists the six commands', async () => {
    const stub = makeStub()
    const res = await runCms(['--help'], cleanEnv({}, stub.path))
    assert.equal(res.code, 0)
    for (const word of ['start', 'stop', 'status', 'logs', 'update', 'verify']) {
      assert.match(res.stdout, new RegExp(`\\b${word}\\b`))
    }
  })

  it('rejects an unknown command, flag, mode and missing update argument with exit 2', async () => {
    const stub = makeStub()
    const env = cleanEnv({ STUB_DOCKER_REC: stub.rec }, stub.path)
    assert.equal((await runCms(['bogus'], env)).code, 2)
    assert.equal((await runCms([], env)).code, 2)
    assert.equal((await runCms(['start', '--nope'], env)).code, 2)
    assert.equal((await runCms(['start', '--mode', 'moon'], env)).code, 2)
    assert.equal((await runCms(['start', '--mode'], env)).code, 2)
    assert.equal((await runCms(['update'], env)).code, 2)
    assert.equal(recordedCalls(stub).length, 0)
  })

  it('update without a secret exits 3 and never calls docker', async () => {
    const stub = makeStub()
    const env = cleanEnv({ STUB_DOCKER_REC: stub.rec, GATEWAY_HMAC_SECRET: '  ', DEPLOY_HMAC_SECRET: '' }, stub.path)
    const res = await runCms(['update', writeManifest(), '--local'], env)
    assert.equal(res.code, 3)
    assert.equal(recordedCalls(stub).length, 0)
  })

  it('update --local signs the exact file bytes with node and posts them', { skip: !curlBin && 'curl not found' }, async () => {
    const stub = makeStub()
    // CRLF and a trailing newline prove the bytes are sent untouched.
    const file = writeManifest({}, `${JSON.stringify(validManifest, null, 2).replace(/\n/g, '\r\n')}\n\n`)
    const bytes = readFileSync(file)
    const env = cleanEnv({ STUB_DOCKER_REC: stub.rec, DEPLOY_HMAC_SECRET: SECRET }, stub.path)
    await withServer(
      () => ({ status: 200, body: JSON.stringify({ ok: true, revision: 44, activePool: 'pool_b', mode: 'dual_pool' }) }),
      async (url, seen) => {
        const res = await runCms(['update', file, '--local', '--deploy-url', url], env)
        assert.equal(res.code, 0, res.stderr)
        assert.equal(seen.length, 1)
        assert.equal(seen[0]?.method, 'POST')
        assert.equal(seen[0]?.url, '/internal/deploy')
        assert.equal(seen[0]?.headers['content-type'], 'application/json')
        const expected = createHmac('sha256', SECRET).update(bytes).digest('hex')
        assert.equal(seen[0]?.headers['x-gateway-hmac'], expected)
        assert.ok(seen[0]?.body.equals(bytes))
        assert.match(res.stdout, /200/)
        assert.match(res.stdout, /revision: 44/)
        assert.match(res.stdout, /mode: dual_pool/)
        assert.ok(!res.stdout.includes(SECRET) && !res.stderr.includes(SECRET))
        assert.equal(recordedCalls(stub).length, 0)
      },
    )
  })

  it('GATEWAY_HMAC_SECRET takes precedence over DEPLOY_HMAC_SECRET', { skip: !curlBin && 'curl not found' }, async () => {
    const stub = makeStub()
    const file = writeManifest()
    const env = cleanEnv({ GATEWAY_HMAC_SECRET: SECRET, DEPLOY_HMAC_SECRET: 'change-me-other-secret-000000' }, stub.path)
    await withServer(
      () => ({ status: 200, body: '{"ok":true,"revision":44,"mode":"write_hold"}' }),
      async (url, seen) => {
        const res = await runCms(['update', file, '--local', '--deploy-url', url], env)
        assert.equal(res.code, 0, res.stderr)
        assert.equal(seen[0]?.headers['x-gateway-hmac'], createHmac('sha256', SECRET).update(readFileSync(file)).digest('hex'))
      },
    )
  })

  it('a numeric update argument is checked against the manifest revision', { skip: !curlBin && 'curl not found' }, async () => {
    const stub = makeStub()
    const file = writeManifest()
    const env = cleanEnv({ GATEWAY_HMAC_SECRET: SECRET }, stub.path)
    await withServer(
      () => ({ status: 200, body: '{"ok":true,"revision":44,"mode":"dual_pool"}' }),
      async (url, seen) => {
        const ok = await runCms(['update', '44', '--manifest', file, '--local', '--deploy-url', url], env)
        assert.equal(ok.code, 0, ok.stderr)
        const bad = await runCms(['update', '45', '--manifest', file, '--local', '--deploy-url', url], env)
        assert.equal(bad.code, 4)
        assert.equal(seen.length, 1)
      },
    )
  })

  it('invalid or unreadable manifests exit 4 without any request', async () => {
    const stub = makeStub()
    const env = cleanEnv({ STUB_DOCKER_REC: stub.rec, GATEWAY_HMAC_SECRET: SECRET }, stub.path)
    const cases: Array<[string, string]> = [
      ['revision zero', writeManifest({ revision: 0 })],
      ['revision float', writeManifest({ revision: 1.5 })],
      ['bad sha', writeManifest({ sha256: 'A'.repeat(64) })],
      ['bad mode', writeManifest({ migrationMode: 'drop_all' })],
      ['http remote', writeManifest({ artifactUrl: 'http://example.com/rev_44.tar.gz' })],
      ['credentials', writeManifest({ artifactUrl: 'https://user:pw@example.com/rev_44.tar.gz' })],
      ['ftp scheme', writeManifest({ artifactUrl: 'ftp://example.com/rev_44.tar.gz' })],
      ['bad date', writeManifest({ createdAt: '2026-02-30T00:00:00.000Z' })],
      ['zero date', writeManifest({ createdAt: '0001-01-01T00:00:00Z' })],
      ['extra key', writeManifest({ extra: 1 })],
      ['not json', writeManifest({}, 'nope')],
      ['missing file', join(scratch('cms-missing-'), 'release.json')],
    ]
    for (const [label, file] of cases) {
      const res = await runCms(['update', file, '--local'], env)
      assert.equal(res.code, 4, `${label}: ${res.stderr}`)
      assert.ok(!res.stdout.includes(SECRET) && !res.stderr.includes(SECRET), label)
    }
    assert.equal(recordedCalls(stub).length, 0)
  })

  it('accepts a loopback http artifactUrl', { skip: !curlBin && 'curl not found' }, async () => {
    const stub = makeStub()
    const file = writeManifest({ artifactUrl: 'http://127.0.0.1:9000/rev_44.tar.gz' })
    await withServer(
      () => ({ status: 200, body: '{"ok":true,"revision":44,"mode":"dual_pool"}' }),
      async (url) => {
        const res = await runCms(['update', file, '--local', '--deploy-url', url], cleanEnv({ GATEWAY_HMAC_SECRET: SECRET }, stub.path))
        assert.equal(res.code, 0, res.stderr)
      },
    )
  })

  it('update in cloud mode exits 4 and explains why', async () => {
    const stub = makeStub()
    const env = cleanEnv({ STUB_DOCKER_REC: stub.rec, GATEWAY_HMAC_SECRET: SECRET }, stub.path)
    const res = await runCms(['update', writeManifest(), '--mode', 'cloud'], env)
    assert.equal(res.code, 4)
    assert.match(res.stderr, /cms-worker/)
    assert.equal(recordedCalls(stub).length, 0)
  })

  it('a non-2xx deploy reply exits 1', { skip: !curlBin && 'curl not found' }, async () => {
    const stub = makeStub()
    const file = writeManifest()
    const env = cleanEnv({ GATEWAY_HMAC_SECRET: SECRET }, stub.path)
    await withServer(
      () => ({ status: 401, body: '{"ok":false,"error":"bad_hmac"}' }),
      async (url) => {
        const res = await runCms(['update', file, '--local', '--deploy-url', url], env)
        assert.equal(res.code, 1)
        assert.match(res.stdout + res.stderr, /401/)
        assert.ok(!res.stdout.includes(SECRET) && !res.stderr.includes(SECRET))
      },
    )
  })

  it('update without --local runs inside the gateway container and keeps the secret off argv', async () => {
    const stub = makeStub()
    const file = writeManifest()
    const env = cleanEnv(
      {
        STUB_DOCKER_REC: stub.rec,
        DEPLOY_HMAC_SECRET: SECRET,
        STUB_DOCKER_OUT: '{"ok":true,"revision":44,"mode":"write_hold"}\n200',
      },
      stub.path,
    )
    const res = await runCms(['update', file], env)
    assert.equal(res.code, 0, res.stderr)
    assert.match(res.stdout, /mode: write_hold/)
    const calls = recordedCalls(stub)
    assert.equal(calls.length, 1)
    const args = calls[0] ?? []
    assert.deepEqual(args.slice(0, composePrefix('vps').length), composePrefix('vps'))
    const rest = args.slice(composePrefix('vps').length)
    assert.deepEqual(rest.slice(0, 5), ['exec', '-T', '-e', 'GATEWAY_HMAC_SECRET', 'gateway'])
    assert.equal(rest[5], 'node')
    assert.ok(!args.join('\n').includes(SECRET))
    assert.equal(readFileSync(`${stub.rec}.env`, 'utf8').trim(), 'set')
    assert.ok(readFileSync(`${stub.rec}.stdin`).equals(readFileSync(file)))
    assert.ok(!res.stdout.includes(SECRET) && !res.stderr.includes(SECRET))
  })

  it('start, stop and logs build the expected docker compose argument lists', async () => {
    const stub = makeStub()
    const env = cleanEnv({ STUB_DOCKER_REC: stub.rec }, stub.path)
    assert.equal((await runCms(['start'], env)).code, 0)
    assert.equal((await runCms(['stop'], env)).code, 0)
    assert.equal((await runCms(['logs'], env)).code, 0)
    assert.equal((await runCms(['start', '--mode', 'cloud'], env)).code, 0)
    assert.equal((await runCms(['start', '--analytics'], env)).code, 0)
    assert.equal((await runCms(['--mode', 'cloud', '--analytics', 'stop'], env)).code, 0)
    assert.deepEqual(recordedCalls(stub), [
      [...composePrefix('vps'), 'up', '-d'],
      [...composePrefix('vps'), 'down'],
      [...composePrefix('vps'), 'logs', '-f', '--tail=200'],
      [...composePrefix('cloud'), 'up', '-d'],
      [...composePrefix('vps', true), 'up', '-d'],
      [...composePrefix('cloud', true), 'down'],
    ])
  })

  it('passes --env-file when a .env exists next to the script', async () => {
    const stub = makeStub()
    const root = scratch('cms-root-')
    copyFileSync(cmsPath, join(root, 'cms'))
    chmodSync(join(root, 'cms'), 0o755)
    writeFileSync(join(root, '.env'), 'CMS_MODE=visual\n')
    const res = await runCms(['start'], cleanEnv({ STUB_DOCKER_REC: stub.rec }, stub.path), join(root, 'cms'))
    assert.equal(res.code, 0, res.stderr)
    assert.deepEqual(recordedCalls(stub), [[...composePrefix('vps', false, root), 'up', '-d']])
  })

  it('a failing compose command exits 1', async () => {
    const stub = makeStub()
    const res = await runCms(['start'], cleanEnv({ STUB_DOCKER_REC: stub.rec, STUB_DOCKER_EXIT: '17' }, stub.path))
    assert.equal(res.code, 1)
  })

  it('status --local exits 0 on a 200 health reply and 1 on 503', { skip: !curlBin && 'curl not found' }, async () => {
    const stub = makeStub()
    const env = cleanEnv({ STUB_DOCKER_REC: stub.rec }, stub.path)
    for (const [status, expected] of [
      [200, 0],
      [503, 1],
    ] as const) {
      await withServer(
        (seen) => ({ status: seen.url === '/api/health' ? status : 200, body: '{"ok":true}' }),
        async (url, seen) => {
          const res = await runCms(
            ['status', '--local', '--health-url', `${url}/api/health`, '--metrics-url', `${url}/internal/metrics`],
            env,
          )
          assert.equal(res.code, expected, res.stderr)
          assert.deepEqual(seen.map((s) => s.url).sort(), ['/api/health', '/internal/metrics'])
        },
      )
    }
    assert.equal(recordedCalls(stub).length, 0)
  })

  it('status without --local queries through docker compose exec on the gateway', async () => {
    const stub = makeStub()
    const env = cleanEnv({ STUB_DOCKER_REC: stub.rec, STUB_DOCKER_OUT: '{"ok":true}\n200' }, stub.path)
    const res = await runCms(['status'], env)
    assert.equal(res.code, 0, res.stderr)
    const calls = recordedCalls(stub)
    assert.equal(calls.length, 2)
    for (const call of calls) {
      assert.deepEqual(call.slice(0, composePrefix('vps').length), composePrefix('vps'))
      assert.deepEqual(call.slice(composePrefix('vps').length, composePrefix('vps').length + 3), ['exec', '-T', 'gateway'])
    }
    assert.equal(calls[0]?.at(-1), 'http://127.0.0.1:80/api/health')
    assert.equal(calls[1]?.at(-1), 'http://127.0.0.1:8081/internal/metrics')
  })

  it('exits 5 when docker is missing', async () => {
    const dir = scratch('cms-nodocker-')
    symlinkSync(nodeBin, join(dir, 'node'))
    if (curlBin) symlinkSync(curlBin, join(dir, 'curl'))
    const res = await runCms(['start'], cleanEnv({}, dir))
    assert.equal(res.code, 5)
    assert.match(res.stderr, /docker/)
  })

  it('exits 5 when node is missing for update', async () => {
    const dir = scratch('cms-nonode-')
    writeFileSync(join(dir, 'docker'), '#!/bin/sh\nexit 0\n')
    chmodSync(join(dir, 'docker'), 0o755)
    const res = await runCms(['update', writeManifest()], cleanEnv({ GATEWAY_HMAC_SECRET: SECRET }, dir))
    assert.equal(res.code, 5)
  })

  it('passes bash -n', () => {
    const res = spawnSync(bashBin, ['-n', cmsPath], { encoding: 'utf8' })
    assert.equal(res.status, 0, res.stderr)
  })

  it('passes shellcheck', { skip: !shellcheckBin && 'shellcheck not found' }, () => {
    const res = spawnSync(shellcheckBin as string, [cmsPath], { encoding: 'utf8' })
    assert.equal(res.status, 0, res.stdout + res.stderr)
  })

  it('has no secrets, eval, openssl or curl-pipe-sh in the scripts', () => {
    for (const file of [cmsPath, cmsPs1]) {
      const text = readFileSync(file, 'utf8')
      assert.ok(!/\beval\b/.test(text), `${file}: eval`)
      assert.ok(!/openssl/.test(text), `${file}: openssl`)
      assert.ok(!/curl[^\n]*\|\s*(ba)?sh\b/.test(text), `${file}: curl | sh`)
    }
    assert.match(readFileSync(cmsPath, 'utf8'), /^#!\/usr\/bin\/env bash\nset -euo pipefail\n/)
  })

  it('cms.ps1 parses with zero errors', { skip: !pwshBin && 'pwsh not found' }, () => {
    const home = scratch('cms-pwsh-')
    const res = spawnSync(
      pwshBin as string,
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        '$e=$null;$t=$null;[void][System.Management.Automation.Language.Parser]::ParseFile($env:CMS_PS1,[ref]$t,[ref]$e);Write-Output ("errors=" + @($e).Count);if(@($e).Count -gt 0){$e|ForEach-Object{$_.Message}}',
      ],
      {
        encoding: 'utf8',
        env: {
          PATH: process.env.PATH ?? '',
          HOME: home,
          CMS_PS1: cmsPs1,
          DOTNET_SYSTEM_GLOBALIZATION_INVARIANT: '1',
          DOTNET_CLI_HOME: home,
          XDG_DATA_HOME: join(home, 'data'),
          XDG_CONFIG_HOME: join(home, 'config'),
          XDG_CACHE_HOME: join(home, 'cache'),
        },
      },
    )
    assert.match(res.stdout, /errors=0/, res.stdout + res.stderr)
  })
})

const dockerSmoke = process.env.RUN_DOCKER_SMOKE === '1'
const dockerRun = process.env.RUN_DOCKER_RUN === '1'
const benchmarks = Boolean(process.env.RUN_BENCHMARKS)
const releaseTarball = process.env.RELEASE_TARBALL ?? ''

describe('runtime image hygiene (RUN_DOCKER_SMOKE=1, build and inspect only)', () => {
  const skipReason = !dockerSmoke
    ? 'set RUN_DOCKER_SMOKE=1 to build and inspect the runtime image'
    : !releaseTarball || !existsSync(releaseTarball)
      ? 'set RELEASE_TARBALL to an existing rev_N.tar.gz to build the runtime image'
      : !existsSync(join(repoRoot, 'deploy', 'Dockerfile.runtime'))
        ? 'deploy/Dockerfile.runtime not found'
        : false
  const tag = `sartham/cms-runtime:smoke-${process.pid}`
  let built = false

  it('builds from the tarball with the repo root as context', { skip: skipReason, timeout: 1_500_000 }, () => {
    const dir = mkdtempSync(join(repoRoot, '.smoke-'))
    created.push(dir)
    copyFileSync(releaseTarball, join(dir, 'rev_1.tar.gz'))
    const rel = `${dir.slice(repoRoot.length + 1)}/rev_1.tar.gz`
    const res = spawnSync('docker', ['build', '-f', 'deploy/Dockerfile.runtime', '--build-arg', `RELEASE_TARBALL=${rel}`, '-t', tag, '.'], {
      cwd: repoRoot,
      encoding: 'utf8',
    })
    assert.equal(res.status, 0, res.stderr.slice(-2000))
    built = true
  })

  it('runs as a non-root numeric user and defines a healthcheck', { skip: skipReason }, () => {
    assert.ok(built, 'image was not built')
    const res = spawnSync('docker', ['image', 'inspect', tag, '--format', '{{json .Config}}'], { encoding: 'utf8' })
    assert.equal(res.status, 0, res.stderr)
    const config = JSON.parse(res.stdout) as { User?: string; Healthcheck?: { Test?: string[] } }
    assert.match(config.User ?? '', /^[1-9][0-9]*(:[0-9]+)?$/)
    assert.ok((config.Healthcheck?.Test ?? []).length > 0)
  })

  it('has no pnpm, tsc, next or gcc in its history', { skip: skipReason }, () => {
    assert.ok(built, 'image was not built')
    const res = spawnSync('docker', ['history', '--no-trunc', '--format', '{{.CreatedBy}}', tag], { encoding: 'utf8' })
    assert.equal(res.status, 0, res.stderr)
    assert.ok(!/\b(pnpm|tsc|gcc|g\+\+|next build)\b|@tailwindcss\/cli/.test(res.stdout))
  })

  after(() => {
    if (built) spawnSync('docker', ['rmi', '-f', tag], { encoding: 'utf8' })
  })
})

describe('container runtime (RUN_DOCKER_RUN=1, needs a working docker run)', () => {
  const skip = !dockerRun && 'set RUN_DOCKER_RUN=1 on a host with a working docker run'
  it('cold boot reaches /api/health 200', { skip }, () => assert.fail('run the stack with ./cms start and poll /api/health'))
  it('Layer 3 spreads 1000 requests across workers without SQLITE_BUSY', { skip }, () => assert.fail('needs a running stack'))
  it('CMS_MODE=headless answers 404 on / and 200 on /admin and /api/*', { skip }, () => assert.fail('needs a running stack'))
  it('live cutover preserves Zone 3 and drops no request', { skip }, () => assert.fail('needs a running stack'))
})

describe('numeric claims (RUN_BENCHMARKS, deferred to the manual GitHub Actions run)', () => {
  const skip = !benchmarks && 'benchmark policy: numeric claims run only in the manual workflow'
  it('runtime image is under 180 MB', { skip }, () => assert.fail('deferred'))
  it('cold boot is healthy in under 30 s', { skip }, () => assert.fail('deferred'))
  it('live cutover takes under 20 ms', { skip }, () => assert.fail('deferred'))
  it('L1 cache hits stay under 1 ms p95', { skip }, () => assert.fail('deferred'))
})
