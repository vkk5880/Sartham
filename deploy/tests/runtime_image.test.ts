// Run: node --import tsx --test deploy/tests/runtime_image.test.ts
// Static text checks always run. Behavioral runs use the real entrypoint.sh against
// stub binaries in a mktemp directory. Tool checks skip when the tool is absent.
// Numeric claims (image size, cold boot) are skipped cases, never asserted.
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { after, describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const deployDir = path.resolve(here, '..')
const dockerfilePath = path.join(deployDir, 'Dockerfile.runtime')
const entrypointPath = path.join(deployDir, 'entrypoint.sh')
const dockerfile = readFileSync(dockerfilePath, 'utf8')
const entrypoint = readFileSync(entrypointPath, 'utf8')

function hasTool(name: string): boolean {
  const r = spawnSync(name, ['--version'], { encoding: 'utf8' })
  return !r.error
}

/** Dockerfile text without comment lines, with line continuations joined. */
function instructions(text: string): string[] {
  const joined = text.replace(/\\\r?\n/g, ' ')
  return joined
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l !== '' && !l.startsWith('#'))
}

const lines = instructions(dockerfile)
const stageStarts = lines
  .map((l, i) => ({ l, i }))
  .filter(({ l }) => /^FROM\s/i.test(l))
const stages = stageStarts.map(({ l, i }, n) => {
  const m = /^FROM\s+(\S+)\s+AS\s+(\S+)/i.exec(l)
  const end = n + 1 < stageStarts.length ? stageStarts[n + 1].i : lines.length
  return { from: m?.[1] ?? '', name: m?.[2] ?? '', body: lines.slice(i + 1, end) }
})
const finalStage = stages[stages.length - 1]

describe('Dockerfile.runtime (static)', () => {
  it('declares the stages in the specified order, runtime last', () => {
    assert.deepEqual(
      stages.map((s) => s.name),
      ['gateway-build', 'analytics-build', 'litestream-fetch', 'release-extract', 'analytics-runtime', 'runtime'],
    )
  })

  it('pins the exact default image tags and Litestream values', () => {
    for (const arg of [
      'ARG GO_IMAGE=golang:1.27.4-alpine3.24',
      'ARG NODE_IMAGE=node:24.22.1-alpine3.24',
      'ARG ANALYTICS_GO_IMAGE=golang:1.27.4-bookworm',
      'ARG ANALYTICS_NODE_IMAGE=node:24.22.1-bookworm-slim',
      'ARG LITESTREAM_VERSION=0.5.7',
      'ARG LITESTREAM_SHA256_AMD64=e62260ec49343272bea635ea8462d36d00fff0bbef27835dcfabd667ddf184c5',
      'ARG LITESTREAM_SHA256_ARM64=fb53828660808a8a03dfd511b2c6bf498cfc73691ca888cf8beb7b4c435e150d',
      'ARG BUILD_ANALYTICS=false',
    ]) {
      assert.ok(lines.includes(arg), `missing ${arg}`)
    }
    assert.ok(lines.includes('ARG RELEASE_TARBALL'), 'RELEASE_TARBALL must have no default')
    for (const l of lines.filter((x) => /^FROM\s/i.test(x))) {
      assert.doesNotMatch(l, /:latest\b/, 'no latest tag')
      assert.match(l, /\$\{[A-Z_]+IMAGE\}/, 'base images come from the pinned ARGs')
    }
  })

  it('requires RELEASE_TARBALL with a clear message before the COPY', () => {
    const body = stages.find((s) => s.name === 'release-extract')!.body
    const checkIdx = body.findIndex((l) => /^RUN .*-z "\$\{RELEASE_TARBALL\}"/.test(l) && /RELEASE_TARBALL is required/.test(l) && /exit 1/.test(l))
    const copyIdx = body.findIndex((l) => /^COPY \$\{RELEASE_TARBALL\} /.test(l))
    assert.ok(checkIdx >= 0, 'missing required check')
    assert.ok(copyIdx > checkIdx, 'check must come before COPY')
    assert.ok(body.some((l) => /tar -xzf \/tmp\/release\.tar\.gz -C \/app/.test(l)))
    assert.ok(body.some((l) => /chown -R 10001:10001 \/app/.test(l)))
  })

  it('downloads Litestream and verifies it with sha256sum -c', () => {
    const body = stages.find((s) => s.name === 'litestream-fetch')!.body.join('\n')
    assert.match(body, /https:\/\/github\.com\/benbjohnson\/litestream\/releases\/download\/v\$\{LITESTREAM_VERSION\}\//)
    assert.match(body, /sha256sum -c/)
    assert.match(body, /linux-x86_64\.tar\.gz/)
    assert.match(body, /linux-arm64\.tar\.gz/)
    assert.match(body, /TARGETARCH/)
  })

  it('builds the gateway statically and the analytics binary with CGO', () => {
    const gw = stages.find((s) => s.name === 'gateway-build')!.body.join('\n')
    assert.match(gw, /CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o \/out\/gateway \.\/cmd\/gateway/)
    assert.match(gw, /COPY apps\/gateway\/go\.mod apps\/gateway\/go\.sum/)
    const an = stages.find((s) => s.name === 'analytics-build')!.body.join('\n')
    assert.match(an, /CGO_ENABLED=1 go build/)
    assert.match(an, /BUILD_ANALYTICS/)
    assert.match(an, /\.\/cmd\/analytics/)
  })

  it('uses explicit COPY paths only and never ships secrets or remote files', () => {
    for (const l of lines) {
      assert.doesNotMatch(l, /^COPY\s+(--\S+\s+)*\.\s/, `COPY of the whole context: ${l}`)
      assert.doesNotMatch(l, /^ADD\s/, `ADD is not allowed: ${l}`)
      assert.doesNotMatch(l, /^ADD\s+https?:/i)
      if (/^COPY\s/.test(l)) assert.doesNotMatch(l, /\.env/, `.env copy: ${l}`)
    }
    assert.doesNotMatch(dockerfile, /COPY \. /)
    assert.doesNotMatch(dockerfile, /ADD \./)
    assert.doesNotMatch(dockerfile, /curl[^\n]*\|\s*(ba)?sh/)
  })

  for (const name of ['runtime', 'analytics-runtime']) {
    it(`${name}: non-root numeric user, chown copies, signals and entrypoint`, () => {
      const body = stages.find((s) => s.name === name)!.body
      assert.ok(body.includes('USER 10001:10001'))
      assert.ok(body.includes('WORKDIR /app'))
      assert.ok(body.includes('STOPSIGNAL SIGTERM'))
      assert.ok(body.includes('EXPOSE 80 443'))
      assert.ok(body.includes('ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]'))
      assert.ok(body.includes('CMD ["gateway"]'))
      const copies = body.filter((l) => /^COPY\s/.test(l))
      assert.ok(copies.length >= 5)
      for (const c of copies) assert.match(c, /--chown=10001:10001/, c)
      const text = body.join('\n')
      for (const dest of ['/usr/local/bin/gateway', '/usr/local/bin/litestream', '/usr/local/bin/entrypoint.sh', '/etc/litestream.yml', ' /app']) {
        assert.ok(text.includes(dest), `missing ${dest}`)
      }
      assert.match(text, /groupadd --gid 10001 sartham|addgroup -g 10001 -S sartham/)
      assert.match(text, /\/var\/cms\/shared \/var\/cms\/releases/)
    })
  }

  it('runtime: healthcheck as specified, analytics binary only in the analytics target', () => {
    const body = finalStage.body
    assert.ok(
      body.includes(
        'HEALTHCHECK --interval=15s --timeout=3s --start-period=45s --retries=3 CMD wget -q -O /dev/null "http://127.0.0.1:${GATEWAY_HTTP_PORT:-80}/api/health" || exit 1',
      ),
    )
    assert.ok(!body.join('\n').includes('/usr/local/bin/analytics'))
    const an = stages.find((s) => s.name === 'analytics-runtime')!.body.join('\n')
    assert.match(an, /--from=analytics-build .* \/usr\/local\/bin\/analytics/)
  })

  it('runtime: installs no build tools and removes npm, corepack, yarn and caches', () => {
    const text = finalStage.body.join('\n')
    const apk = [...text.matchAll(/apk add[^&;]*/g)].map((m) => m[0]).join(' ')
    assert.match(apk, /ca-certificates/)
    assert.match(apk, /tzdata/)
    for (const banned of ['gcc', 'g++', 'musl-dev', 'make', 'go', 'golang', 'pnpm', 'npm', 'nodejs-npm', 'typescript', 'build-base']) {
      assert.ok(!new RegExp(`(^|\\s)${banned.replace('+', '\\+')}(\\s|$)`).test(apk), `apk add must not install ${banned}`)
    }
    assert.doesNotMatch(text, /(^|[\s;&])(npm (install|i|ci)|npx|pnpm|tsc|go build|next build) |corepack (enable|prepare)|yarn (add|install)|@tailwindcss\/cli/)
    assert.doesNotMatch(text, /COPY --from=gateway-build.*(go|\/usr\/local\/go)\b.*\/usr\/local/)
    for (const removed of ['/usr/local/lib/node_modules', '/usr/local/bin/npm', '/usr/local/bin/npx', '/usr/local/bin/corepack', '/usr/local/bin/yarn', '/usr/local/bin/yarnpkg', '/opt/yarn-', '/var/cache/apk']) {
      assert.ok(text.includes(removed), `final stage must remove ${removed}`)
    }
    assert.match(text, /apk add --no-cache/)
  })

  it('numeric claims are not asserted (benchmark policy)', { skip: 'image under 180 MB and cold boot are deferred benchmark claims' }, () => {})
})

describe('entrypoint.sh (static)', () => {
  it('has the shebang, strict mode, no eval and no secret echo', () => {
    assert.ok(entrypoint.startsWith('#!/usr/bin/env bash\n'))
    assert.match(entrypoint, /^set -euo pipefail$/m)
    assert.doesNotMatch(entrypoint, /\beval\b/)
    assert.doesNotMatch(entrypoint, /\becho\b[^\n]*(SECRET|PASSWORD|TOKEN|KEY|DATABASE_URL|PAYLOAD)/)
    assert.doesNotMatch(entrypoint, /\bprintf\b[^\n]*\$\{?(PAYLOAD_SECRET|GATEWAY_HMAC_SECRET|INTERNAL_HMAC_SECRET|DATABASE_URL|LITESTREAM_SECRET_ACCESS_KEY|LITESTREAM_ACCESS_KEY_ID|R2_SECRET_ACCESS_KEY)\b/)
    assert.doesNotMatch(entrypoint, /curl[^\n]*\|\s*(ba)?sh/)
  })

  it('contains the exact restore substring, the replicate command and the exit codes', () => {
    assert.ok(entrypoint.includes('litestream restore -if-replica-exists -if-db-not-exists -config "$LITESTREAM_CONFIG" "$CMS_DATA_DIR/cms.db"'))
    assert.ok(entrypoint.includes('"$LITESTREAM_BIN" replicate -config "$LITESTREAM_CONFIG" &'))
    for (const code of ['64', '65', '66', '70', '71']) {
      assert.match(entrypoint, new RegExp(`die ${code} |exit ${code}\\b`), `exit code ${code}`)
    }
  })

  it('supports _FILE secrets for every listed variable', () => {
    for (const name of ['PAYLOAD_SECRET', 'GATEWAY_HMAC_SECRET', 'INTERNAL_HMAC_SECRET', 'DATABASE_URL', 'LITESTREAM_ACCESS_KEY_ID', 'LITESTREAM_SECRET_ACCESS_KEY', 'R2_SECRET_ACCESS_KEY']) {
      assert.ok(entrypoint.includes(name), name)
    }
    assert.match(entrypoint, /\$\{name\}_FILE/)
  })

  it('stops the gateway before litestream on shutdown', () => {
    assert.match(entrypoint, /trap on_signal TERM INT/)
    const gw = entrypoint.indexOf('kill -TERM "$gw_pid"')
    const ls = entrypoint.indexOf('kill -TERM "$ls_pid"')
    assert.ok(gw > 0 && ls > gw, 'gateway TERM must precede litestream TERM')
    assert.match(entrypoint, /ENTRYPOINT_STOP_TIMEOUT:-20/)
  })

  it('defaults CMS_WORKER_CMD, links current and apps, and seeds rev_0', () => {
    assert.match(entrypoint, /CMS_WORKER_CMD="\$\{CMS_WORKER_CMD:-node apps\/cms\/server\.js\}"/)
    assert.match(entrypoint, /releases\/rev_0/)
    assert.match(entrypoint, /ln -sfn "releases\/rev_\$\{best\}"/)
    assert.match(entrypoint, /ln -sfn "current\/apps"/)
    assert.match(entrypoint, /cp -a/)
  })
})

describe('tool checks', () => {
  it('bash -n accepts entrypoint.sh', () => {
    const r = spawnSync('bash', ['-n', entrypointPath], { encoding: 'utf8' })
    assert.equal(r.status, 0, r.stderr)
  })

  it('shellcheck is clean', { skip: hasTool('shellcheck') ? false : 'shellcheck not installed' }, () => {
    const r = spawnSync('shellcheck', [entrypointPath], { encoding: 'utf8' })
    assert.equal(r.status, 0, r.stdout + r.stderr)
  })

  it('hadolint is clean', { skip: hasTool('hadolint') ? false : 'hadolint not installed' }, () => {
    const r = spawnSync('hadolint', [dockerfilePath], { encoding: 'utf8' })
    assert.equal(r.status, 0, r.stdout + r.stderr)
  })
})

// ---------------------------------------------------------------------------
// Behavioral runs with stub binaries
// ---------------------------------------------------------------------------

const sandboxes: string[] = []
after(() => {
  for (const d of sandboxes) rmSync(d, { recursive: true, force: true })
})

interface Sandbox {
  root: string
  log: string
  env: NodeJS.ProcessEnv
  logLines: () => string[]
}

function writeStub(file: string, body: string): void {
  writeFileSync(file, `#!/usr/bin/env bash\n${body}\n`)
  chmodSync(file, 0o755)
}

function makeSandbox(extra: Record<string, string> = {}): Sandbox {
  const root = mkdtempSync(path.join(tmpdir(), 'sartham-entrypoint-'))
  sandboxes.push(root)
  const bin = path.join(root, 'bin')
  mkdirSync(bin)
  const log = path.join(root, 'calls.log')
  writeFileSync(log, '')
  writeStub(
    path.join(bin, 'gateway'),
    `echo "gateway start current=$(readlink "$CMS_BASE_DIR/current" || true) worker_cmd=$CMS_WORKER_CMD" >> "$STUB_LOG"
if [ -n "\${GW_EXIT_NOW:-}" ]; then exit "$GW_EXIT_NOW"; fi
trap 'echo "gateway term" >> "$STUB_LOG"; exit "\${GW_TERM_EXIT:-0}"' TERM
while :; do sleep 0.1; done`,
  )
  writeStub(
    path.join(bin, 'litestream'),
    `echo "litestream $*" >> "$STUB_LOG"
if [ "$1" = restore ]; then exit "\${LS_RESTORE_RC:-0}"; fi
echo "litestream replicate-env key=$LITESTREAM_ACCESS_KEY_ID" >> "$STUB_LOG.env"
trap 'echo "litestream term" >> "$STUB_LOG"; exit 0' TERM
n=0
while :; do
  sleep 0.1
  n=$((n + 1))
  if [ -n "\${LS_DIE_AFTER:-}" ] && [ "$n" -ge "$LS_DIE_AFTER" ]; then exit 3; fi
done`,
  )
  writeStub(
    path.join(bin, 'node'),
    `echo "node $* server=$CMS_SERVER_JS payload=\${PAYLOAD_SECRET:-}" >> "$STUB_LOG"`,
  )
  writeStub(path.join(bin, 'analytics'), `echo "analytics $*" >> "$STUB_LOG"`)

  const app = path.join(root, 'app')
  mkdirSync(path.join(app, 'apps', 'cms'), { recursive: true })
  writeFileSync(path.join(app, 'apps', 'cms', 'server.js'), '// stub\n')

  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    HOME: root,
    STUB_LOG: log,
    GATEWAY_BIN: path.join(bin, 'gateway'),
    LITESTREAM_BIN: path.join(bin, 'litestream'),
    NODE_BIN: path.join(bin, 'node'),
    ANALYTICS_BIN: path.join(bin, 'analytics'),
    APP_DIR: app,
    CMS_DATA_DIR: path.join(root, 'var', 'shared'),
    CMS_BASE_DIR: path.join(root, 'var'),
    CMS_SERVER_JS: path.join(root, 'var', 'current', 'apps', 'cms', 'server.js'),
    LITESTREAM_CONFIG: path.join(root, 'litestream.yml'),
    ENTRYPOINT_STOP_TIMEOUT: '5',
    ...extra,
  }
  return { root, log, env, logLines: () => readFileSync(log, 'utf8').split('\n').filter(Boolean) }
}

const litestreamEnv = {
  LITESTREAM_BUCKET: 'bucket-name',
  LITESTREAM_ENDPOINT: 'https://objects.example.invalid',
  LITESTREAM_ACCESS_KEY_ID: 'access-id-placeholder',
  LITESTREAM_SECRET_ACCESS_KEY: 'secret-value-placeholder-0001',
}

function runEntrypoint(sb: Sandbox, args: string[]) {
  return spawnSync('bash', [entrypointPath, ...args], { env: sb.env, encoding: 'utf8', timeout: 15000 })
}

async function waitForLog(sb: Sandbox, needle: string, timeoutMs = 8000): Promise<void> {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    if (sb.logLines().some((l) => l.includes(needle))) return
    await new Promise((r) => setTimeout(r, 50))
  }
  throw new Error(`timed out waiting for "${needle}" in ${sb.logLines().join(' | ')}`)
}

function startEntrypoint(sb: Sandbox, args: string[] = []) {
  const child = spawn('bash', [entrypointPath, ...args], { env: sb.env, stdio: ['ignore', 'pipe', 'pipe'] })
  let out = ''
  child.stdout.on('data', (d) => (out += String(d)))
  child.stderr.on('data', (d) => (out += String(d)))
  const done = new Promise<{ code: number | null; signal: string | null; output: string }>((resolve) => {
    const timer = setTimeout(() => child.kill('SIGKILL'), 20000)
    child.on('close', (code, signal) => {
      clearTimeout(timer)
      resolve({ code, signal, output: out })
    })
  })
  return { child, done }
}

describe('entrypoint.sh (behavior with stubs)', () => {
  it('worker mode execs node with CMS_SERVER_JS', () => {
    const sb = makeSandbox()
    const r = runEntrypoint(sb, ['worker'])
    assert.equal(r.status, 0, r.stderr)
    assert.deepEqual(sb.logLines(), [`node ${sb.env.CMS_SERVER_JS} server=${sb.env.CMS_SERVER_JS} payload=`])
  })

  it('worker mode falls back to the baked APP_DIR bundle when there is no current release', () => {
    const sb = makeSandbox()
    delete sb.env.CMS_SERVER_JS
    const expected = path.join(sb.env.APP_DIR as string, 'apps', 'cms', 'server.js')
    const r = runEntrypoint(sb, ['worker'])
    assert.equal(r.status, 0, r.stderr)
    assert.deepEqual(sb.logLines(), [`node ${expected} server=${expected} payload=`])
    assert.ok(!existsSync(path.join(sb.root, 'var', 'releases')), 'worker must not seed releases')
    assert.ok(!existsSync(path.join(sb.root, 'var', 'current')), 'worker must not create links')
  })

  it('worker mode prefers the current release when present', () => {
    const sb = makeSandbox()
    delete sb.env.CMS_SERVER_JS
    const current = path.join(sb.root, 'var', 'current', 'apps', 'cms')
    mkdirSync(current, { recursive: true })
    writeFileSync(path.join(current, 'server.js'), '// current\n')
    const expected = path.join(current, 'server.js')
    const r = runEntrypoint(sb, ['worker'])
    assert.equal(r.status, 0, r.stderr)
    assert.deepEqual(sb.logLines(), [`node ${expected} server=${expected} payload=`])
  })

  it('worker mode keeps an explicit CMS_SERVER_JS unchanged, even if the file is absent', () => {
    const sb = makeSandbox({ CMS_SERVER_JS: '/custom/place/server.js' })
    const r = runEntrypoint(sb, ['worker'])
    assert.equal(r.status, 0, r.stderr)
    assert.deepEqual(sb.logLines(), ['node /custom/place/server.js server=/custom/place/server.js payload='])
  })

  it('worker mode exits 66 without leaking secrets when no entry point exists', () => {
    const sb = makeSandbox({ PAYLOAD_SECRET: 'payload-secret-never-printed' })
    delete sb.env.CMS_SERVER_JS
    rmSync(sb.env.APP_DIR as string, { recursive: true, force: true })
    const r = runEntrypoint(sb, ['worker'])
    assert.equal(r.status, 66)
    assert.match(r.stderr, /^entrypoint: /m)
    assert.ok(!r.stderr.includes('payload-secret-never-printed'))
    assert.deepEqual(sb.logLines(), [])
  })

  it('analytics mode runs the daemon by default and passes explicit arguments through', () => {
    const sb = makeSandbox()
    assert.equal(runEntrypoint(sb, ['analytics']).status, 0)
    assert.equal(runEntrypoint(sb, ['analytics', '--top-routes-limit', '5']).status, 0)
    assert.deepEqual(sb.logLines(), ['analytics --serve --telemetry-dir /data/telemetry', 'analytics --top-routes-limit 5'])
  })

  it('passes any other command through with exec', () => {
    const sb = makeSandbox()
    const r = runEntrypoint(sb, ['sh', '-c', 'exit 9'])
    assert.equal(r.status, 9)
  })

  it('exits 64 for an empty mode', () => {
    const sb = makeSandbox()
    assert.equal(runEntrypoint(sb, ['']).status, 64)
  })

  it('skips restore without a bucket, seeds rev_0 and creates the links', async () => {
    const sb = makeSandbox({ GW_EXIT_NOW: '0' })
    const r = runEntrypoint(sb, [])
    assert.equal(r.status, 0, r.stderr)
    assert.ok(!sb.logLines().some((l) => l.startsWith('litestream')), 'litestream must not run')
    assert.match(r.stderr, /litestream restore skipped/)
    const base = sb.env.CMS_BASE_DIR as string
    assert.ok(existsSync(path.join(base, 'releases', 'rev_0', 'apps', 'cms', 'server.js')))
    assert.equal(readlinkSync(path.join(base, 'current')), 'releases/rev_0')
    assert.equal(readlinkSync(path.join(base, 'apps')), 'current/apps')
    assert.ok(existsSync(path.join(base, 'apps', 'cms', 'server.js')))
    for (const d of ['data', 'uploads', 'themes', 'plugins', 'telemetry', 'backups']) {
      assert.ok(existsSync(path.join(sb.env.CMS_DATA_DIR as string, d)), d)
    }
    assert.ok(sb.logLines()[0].includes('worker_cmd=node apps/cms/server.js'))
  })

  it('keeps existing releases and points current at the highest numeric revision', () => {
    const sb = makeSandbox({ GW_EXIT_NOW: '0' })
    const base = sb.env.CMS_BASE_DIR as string
    for (const n of ['rev_2', 'rev_10', 'rev_9']) mkdirSync(path.join(base, 'releases', n), { recursive: true })
    const r = runEntrypoint(sb, [])
    assert.equal(r.status, 0, r.stderr)
    assert.equal(readlinkSync(path.join(base, 'current')), 'releases/rev_10')
    assert.ok(!existsSync(path.join(base, 'releases', 'rev_0')), 'no seeding when releases exist')
  })

  it('exits with the gateway status when it exits first', () => {
    const sb = makeSandbox({ GW_EXIT_NOW: '7' })
    assert.equal(runEntrypoint(sb, []).status, 7)
  })

  it('runs restore before the gateway with -if-replica-exists and -if-db-not-exists', async () => {
    const sb = makeSandbox({ ...litestreamEnv, GW_EXIT_NOW: '0' })
    const r = runEntrypoint(sb, ['gateway'])
    assert.equal(r.status, 0, r.stderr)
    const calls = sb.logLines()
    const restore = calls.findIndex((l) => l.startsWith('litestream restore'))
    const gateway = calls.findIndex((l) => l.startsWith('gateway start'))
    assert.ok(restore >= 0 && gateway > restore, calls.join(' | '))
    assert.equal(
      calls[restore],
      `litestream restore -if-replica-exists -if-db-not-exists -config ${sb.env.LITESTREAM_CONFIG} ${sb.env.CMS_DATA_DIR}/cms.db`,
    )
    assert.ok(calls.some((l) => l === `litestream replicate -config ${sb.env.LITESTREAM_CONFIG}`))
  })

  it('exits 70 when restore fails and never starts the gateway', () => {
    const sb = makeSandbox({ ...litestreamEnv, LS_RESTORE_RC: '1' })
    const r = runEntrypoint(sb, [])
    assert.equal(r.status, 70)
    assert.ok(!sb.logLines().some((l) => l.startsWith('gateway')))
  })

  it('skips Litestream when DB_DRIVER is not sqlite', () => {
    const sb = makeSandbox({ ...litestreamEnv, DB_DRIVER: 'postgres', GW_EXIT_NOW: '0' })
    assert.equal(runEntrypoint(sb, []).status, 0)
    assert.ok(!sb.logLines().some((l) => l.startsWith('litestream')))
  })

  for (const missing of ['LITESTREAM_ENDPOINT', 'LITESTREAM_ACCESS_KEY_ID', 'LITESTREAM_SECRET_ACCESS_KEY']) {
    it(`exits 65 when the bucket is set without ${missing}`, () => {
      const env: Record<string, string> = { ...litestreamEnv }
      delete env[missing]
      const sb = makeSandbox(env)
      const r = runEntrypoint(sb, [])
      assert.equal(r.status, 65)
      assert.deepEqual(sb.logLines(), [])
      assert.ok(!r.stderr.includes(litestreamEnv.LITESTREAM_SECRET_ACCESS_KEY))
    })
  }

  it('exits 65 for an unreadable _FILE secret', () => {
    const sb = makeSandbox({ PAYLOAD_SECRET_FILE: '/nonexistent/secret-file' })
    assert.equal(runEntrypoint(sb, ['worker']).status, 65)
  })

  it('exits 66 when CMS_DATA_DIR is not writable', () => {
    const sb = makeSandbox()
    const blocker = path.join(sb.root, 'blocker')
    writeFileSync(blocker, 'a regular file, so nothing can be created below it')
    sb.env.CMS_DATA_DIR = path.join(blocker, 'shared')
    const r = runEntrypoint(sb, [])
    assert.equal(r.status, 66)
    assert.ok(!sb.logLines().some((l) => l.startsWith('gateway')))
  })

  it('reads _FILE secrets without printing them', () => {
    const payload = 'payload-secret-value-from-file-0001'
    const sb = makeSandbox({ GW_EXIT_NOW: '0', ...litestreamEnv })
    const payloadFile = path.join(sb.root, 'payload_secret')
    const secretFile = path.join(sb.root, 'ls_secret')
    writeFileSync(payloadFile, `${payload}\n`)
    writeFileSync(secretFile, 'file-secret-key-value-0002\n')
    sb.env.PAYLOAD_SECRET_FILE = payloadFile
    delete sb.env.LITESTREAM_SECRET_ACCESS_KEY
    sb.env.LITESTREAM_SECRET_ACCESS_KEY_FILE = secretFile
    const worker = runEntrypoint(sb, ['worker'])
    assert.equal(worker.status, 0, worker.stderr)
    assert.ok(sb.logLines().some((l) => l.includes(`payload=${payload}`)), 'node must see the file value')
    const gw = runEntrypoint(sb, [])
    assert.equal(gw.status, 0, gw.stderr)
    assert.ok(sb.logLines().some((l) => l.startsWith('litestream restore')), 'file secret satisfies the credential check')
    for (const r of [worker, gw]) {
      for (const value of [payload, 'file-secret-key-value-0002', litestreamEnv.LITESTREAM_ACCESS_KEY_ID]) {
        assert.ok(!r.stdout.includes(value) && !r.stderr.includes(value), 'secret leaked to output')
      }
    }
  })

  it('an explicit variable wins over its _FILE', () => {
    const sb = makeSandbox({ PAYLOAD_SECRET: 'explicit-value', PAYLOAD_SECRET_FILE: '/nonexistent/ignored' })
    assert.equal(runEntrypoint(sb, ['worker']).status, 0)
    assert.ok(sb.logLines()[0].includes('payload=explicit-value'))
  })

  it('SIGTERM stops the gateway first, then litestream, and exits with the gateway status', async () => {
    const sb = makeSandbox({ ...litestreamEnv, GW_TERM_EXIT: '5' })
    const { child, done } = startEntrypoint(sb)
    await waitForLog(sb, 'gateway start')
    await waitForLog(sb, 'litestream replicate')
    child.kill('SIGTERM')
    const result = await done
    assert.equal(result.code, 5, result.output)
    const calls = sb.logLines()
    const gw = calls.indexOf('gateway term')
    const ls = calls.indexOf('litestream term')
    assert.ok(gw >= 0 && ls > gw, calls.join(' | '))
    assert.ok(!result.output.includes(litestreamEnv.LITESTREAM_SECRET_ACCESS_KEY))
  })

  it('SIGTERM without Litestream exits 0 after the gateway stops', async () => {
    const sb = makeSandbox()
    const { child, done } = startEntrypoint(sb)
    await waitForLog(sb, 'gateway start')
    child.kill('SIGTERM')
    const result = await done
    assert.equal(result.code, 0, result.output)
    assert.ok(sb.logLines().includes('gateway term'))
  })

  it('exits 71 and stops the gateway when litestream dies while the gateway runs', async () => {
    const sb = makeSandbox({ ...litestreamEnv, LS_DIE_AFTER: '3' })
    const { done } = startEntrypoint(sb)
    const result = await done
    assert.equal(result.code, 71, result.output)
    assert.ok(sb.logLines().includes('gateway term'), sb.logLines().join(' | '))
  })
})
