import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

/**
 * Cross-task checks for V2-M5: every shared name in design.md "Shared data shapes" must agree across
 * the real files (Dockerfile, entrypoint, compose, systemd, PM2, workflows, build scripts, cms, Go, SDK).
 * Tests whose title starts with "MISMATCH:" guard a real disagreement found while writing this suite.
 */

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const read = (rel: string): string => readFileSync(join(repoRoot, rel), 'utf8')

const DOCKERFILE = read('deploy/Dockerfile.runtime')
const ENTRYPOINT = read('deploy/entrypoint.sh')
const BUILD_SH = read('deploy/build-standalone.sh')
const BUILD_PS1 = read('deploy/build-standalone.ps1')
const VPS = read('deploy/docker-compose.vps.yml')
const CLOUD = read('deploy/docker-compose.cloud.yml')
const SYSTEMD = read('deploy/systemd/cms.service')
const PM2 = read('deploy/ecosystem.config.cjs')
const LITESTREAM = read('deploy/litestream.yml')
const RELEASE_WF = read('deploy/github-workflows/build-release.yml')
const CI_WF = read('deploy/github-workflows/ci.yml')
const CMS_SH = read('cms')
const CMS_PS1 = read('cms.ps1')
const PACKAGER = read('scripts/package-standalone.ts')
const SDK_MANIFEST = read('packages/sdk/src/deploy/releaseManifest.ts')
const GO_MANIFEST = read('apps/gateway/internal/supervisor/manifest.go')
const GO_CONFIG = read('apps/gateway/internal/config/config.go')
const GO_DEPLOYER = read('apps/gateway/internal/supervisor/deployer.go')
const GO_POOL = read('apps/gateway/internal/supervisor/pool_manager.go')
const PATHS_TS = read('apps/cms/src/lib/paths.ts')

function have(tool: string, args: string[] = ['--version']): boolean {
  return spawnSync(tool, args, { encoding: 'utf8', timeout: 20_000 }).status === 0
}

const skipYq = have('yq') ? false : 'yq is not installed'

function yqJson(path: string, expr = '.'): any {
  const r = spawnSync('yq', ['-o=json', expr, join(repoRoot, path)], { encoding: 'utf8' })
  assert.equal(r.status, 0, `yq failed for ${path}: ${r.stderr}`)
  return JSON.parse(r.stdout)
}

function envOf(service: any): Record<string, string> {
  const e = service.environment ?? {}
  return Array.isArray(e)
    ? Object.fromEntries(e.map((s: string) => [s.slice(0, s.indexOf('=')), s.slice(s.indexOf('=') + 1)]))
    : Object.fromEntries(Object.entries(e).map(([k, v]) => [k, String(v)]))
}

/* ----------------------------------------------------------- image & build */

test('image name, tags and stage names agree across Dockerfile, scripts and compose', () => {
  assert.match(DOCKERFILE, /-t sartham\/cms-runtime:rev_N/)
  assert.match(BUILD_SH, /sartham\/cms-runtime:rev_\$\{revision\}/)
  assert.match(BUILD_PS1, /sartham\/cms-runtime:rev_\$Revision/)
  for (const compose of [VPS, CLOUD]) {
    assert.match(compose, /\$\{CMS_IMAGE:-sartham\/cms-runtime:local\}/)
  }
  const stages = [...DOCKERFILE.matchAll(/^FROM \S+ AS (\S+)/gm)].map((m) => m[1])
  assert.deepEqual(stages, [
    'gateway-build',
    'analytics-build',
    'litestream-fetch',
    'release-extract',
    'analytics-runtime',
    'runtime',
  ])
  // The default (last) target is the Alpine runtime; analytics is opt in through --target.
  assert.equal(stages.at(-1), 'runtime')
  assert.match(DOCKERFILE, /--target analytics-runtime/)
  assert.match(DOCKERFILE, /BUILD_ANALYTICS/)
  assert.match(BUILD_SH, /--build-image/)
})

test('RELEASE_TARBALL build arg and tarball path agree (Dockerfile, build-standalone.sh/.ps1, packager)', () => {
  assert.match(DOCKERFILE, /^ARG RELEASE_TARBALL$/m)
  assert.match(DOCKERFILE, /COPY \$\{RELEASE_TARBALL\} \/tmp\/release\.tar\.gz/)
  assert.match(BUILD_SH, /"RELEASE_TARBALL=\$tarball"/)
  assert.match(BUILD_PS1, /"RELEASE_TARBALL=\$tarball"/)
  // Both helpers hand docker the file the packager writes: <out-dir>/rev_<N>.tar.gz.
  assert.match(BUILD_SH, /tarball="\$\{out_rel%\/\}\/rev_\$\{revision\}\.tar\.gz"/)
  assert.match(BUILD_PS1, /\$tarball = .*"\/rev_\$Revision\.tar\.gz"/)
  assert.match(PACKAGER, /join\(outDir, `rev_\$\{options\.revision\}\.tar\.gz`\)/)
  // Default output dir is dist/release everywhere, and is git-ignored.
  assert.match(BUILD_SH, /out_dir="dist\/release"/)
  assert.match(BUILD_PS1, /\$OutDir = 'dist\/release'/)
  assert.match(PACKAGER, /join\(repoRoot, 'dist', 'release'\)/)
  assert.match(CMS_SH, /dist\/release\/release\.json/)
  assert.match(RELEASE_WF, /--out-dir dist\/release/)
  assert.match(read('.gitignore'), /^dist\/$/m)
  // The tarball must hold apps/cms/server.js, which the image build tests for.
  assert.match(DOCKERFILE, /test -f \/app\/apps\/cms\/server\.js/)
  assert.match(PACKAGER, /SERVER_JS_RELATIVE = 'apps\/cms\/server\.js'/)
})

test('packager CLI flags used by build-standalone.sh/.ps1 and build-release.yml exist in the packager', () => {
  const declared = new Set([...PACKAGER.matchAll(/'(--[a-z-]+)'/g)].map((m) => m[1]))
  const usage = PACKAGER.slice(PACKAGER.indexOf('const USAGE'))
  for (const flag of ['--revision', '--artifact-url', '--migration-mode', '--cms-root', '--out-dir', '--hmac-secret']) {
    assert.ok(declared.has(flag), `${flag} is not parsed by the packager`)
    assert.ok(usage.includes(flag), `${flag} is not documented in the packager usage`)
  }
  const packagerCall = (text: string): string => {
    const i = text.indexOf('scripts/package-standalone.ts')
    assert.ok(i >= 0)
    const lines = text.slice(i).split('\n')
    const call: string[] = []
    for (const line of lines) {
      call.push(line.replace(/\\$/, ''))
      if (!line.trimEnd().endsWith('\\')) break
    }
    return call.join(' ')
  }
  for (const [name, text] of [
    ['build-standalone.sh', BUILD_SH],
    ['build-standalone.ps1', BUILD_PS1],
    ['build-release.yml', RELEASE_WF],
  ] as const) {
    const flags = [...packagerCall(text).matchAll(/ (--[a-z-]+)/g)].map((m) => m[1]!)
    assert.ok(flags.length >= 3, `${name}: no packager flags found`)
    for (const f of flags) assert.ok(declared.has(f), `${name} passes ${f}, unknown to the packager`)
    for (const f of ['--revision', '--artifact-url', '--migration-mode', '--out-dir']) {
      assert.ok(flags.includes(f), `${name} does not pass ${f}`)
    }
  }
  // Migration modes agree across the SDK, Go, shell, PowerShell, workflow and cms.
  for (const [name, text] of [
    ['Go', GO_MANIFEST],
    ['SDK', SDK_MANIFEST],
    ['build-standalone.sh', BUILD_SH],
    ['build-standalone.ps1', BUILD_PS1],
    ['build-release.yml', RELEASE_WF],
    ['cms', CMS_SH],
  ] as const) {
    for (const mode of ['none', 'expand_safe', 'exclusive_lock']) assert.ok(text.includes(mode), `${name} misses ${mode}`)
  }
})

test('secret precedence is documented as designed (packager: flag, DEPLOY_HMAC_SECRET, GATEWAY_HMAC_SECRET; cms reversed)', () => {
  assert.match(PACKAGER, /--hmac-secret <secret>\s+sign release\.json \(else DEPLOY_HMAC_SECRET, else GATEWAY_HMAC_SECRET\)/)
  const order = PACKAGER.match(/\[parsed\.values\.get\('--hmac-secret'\), env\.DEPLOY_HMAC_SECRET, env\.GATEWAY_HMAC_SECRET\]/)
  assert.ok(order, 'packager resolution order changed')
  assert.match(CMS_SH, /read from GATEWAY_HMAC_SECRET, then DEPLOY_HMAC_SECRET/)
  assert.match(CMS_SH, /"\$\{GATEWAY_HMAC_SECRET:-\}" "\$\{DEPLOY_HMAC_SECRET:-\}"/)
  assert.match(CMS_PS1, /GATEWAY_HMAC_SECRET[\s\S]{0,400}DEPLOY_HMAC_SECRET/)
  // The gateway reads only GATEWAY_HMAC_SECRET for the deploy signature.
  assert.match(GO_CONFIG, /get\("GATEWAY_HMAC_SECRET"\)/)
  assert.doesNotMatch(GO_CONFIG, /DEPLOY_HMAC_SECRET/)
})

/* ------------------------------------------------------------ HMAC contract */

test('X-Gateway-HMAC header and exact-bytes signing agree (Go, SDK, workflow, cms, cms.ps1, docs)', () => {
  assert.match(GO_MANIFEST, /HeaderGatewayHMAC = "X-Gateway-HMAC"/)
  assert.match(SDK_MANIFEST, /DEPLOY_HMAC_HEADER = 'X-Gateway-HMAC'/)
  assert.match(RELEASE_WF, /X-Gateway-HMAC: %s/)
  assert.match(RELEASE_WF, /--data-binary @release\.json/)
  assert.match(RELEASE_WF, /createHmac\("sha256", process\.env\.GATEWAY_HMAC_SECRET\)\.update\(b\)\.digest\("hex"\)/)
  assert.match(RELEASE_WF, /readFileSync\("release\.json"\)/)
  assert.match(CMS_SH, /'X-Gateway-HMAC':sig/)
  assert.match(CMS_SH, /-H "X-Gateway-HMAC: \$sig"/)
  assert.match(CMS_SH, /--data-binary "@\$manifest"/)
  assert.match(CMS_SH, /createHmac\('sha256',s\)\.update\(fs\.readFileSync/)
  assert.match(CMS_PS1, /X-Gateway-HMAC/)
  assert.match(read('deploy/README.md'), /X-Gateway-HMAC/)
  assert.match(read('deploy/README.md'), /--data-binary/)
  // Deploy route and default internal address agree between Go, cms, cms.ps1, workflow and docs.
  assert.match(read('apps/gateway/internal/supervisor/supervisor.go'), /deployRoute\s+= "\/internal\/deploy"/)
  assert.match(GO_CONFIG, /DefaultInternalAddr\s+= "127\.0\.0\.1:8081"/)
  for (const text of [CMS_SH, CMS_PS1]) {
    assert.match(text, /http:\/\/127\.0\.0\.1:8081/)
    assert.match(text, /\/internal\/deploy/)
    assert.match(text, /\/internal\/metrics/)
    assert.match(text, /api\/health/)
  }
  assert.match(RELEASE_WF, /\/internal\/deploy/)
})

test('.github/workflows holds only manual-only workflows (CI, Build Release, Build Image, benchmarks)', () => {
  assert.ok(existsSync(join(repoRoot, '.github', 'workflows')))
  if (have('git')) {
    const r = spawnSync('git', ['ls-files', '--', '.github'], { cwd: repoRoot, encoding: 'utf8' })
    assert.equal(r.status, 0, r.stderr)
    const tracked = r.stdout.trim().split('\n').filter(Boolean).sort()
    // Before the files are committed the list is empty; after, it is exactly these four.
    if (tracked.length > 0) assert.deepEqual(tracked, ['.github/workflows/benchmarks.yml', '.github/workflows/build-image.yml', '.github/workflows/build-release.yml', '.github/workflows/ci.yml'])
  }
  for (const f of ['ci.yml', 'build-release.yml', 'build-image.yml', 'benchmarks.yml']) {
    const live = read(`.github/workflows/${f}`)
    assert.match(live, /^on:\n {2}workflow_dispatch:/m, `${f} must be manual-only`)
    assert.doesNotMatch(live, /^ {2}(push|pull_request|pull_request_target|schedule|workflow_run):/m, `${f} has an automatic trigger`)
  }
  assert.match(read('deploy/README.md'), /cp deploy\/github-workflows\/ci\.yml deploy\/github-workflows\/build-release\.yml \.github\/workflows\//)
  assert.match(CI_WF, /deploy\/tests\/\*\.test\.ts/)
})

/* ------------------------------------------------------- ports, env, paths */

test('ports agree: 80/443 public, 8081 internal, 3010/3020 pools, 3000 cloud worker', () => {
  assert.match(DOCKERFILE, /^EXPOSE 80 443$/gm)
  for (const compose of [VPS, CLOUD]) {
    assert.match(compose, /- "80:80"/)
    assert.match(compose, /- "443:443"/)
    assert.match(compose, /net\.ipv4\.ip_unprivileged_port_start: 0/)
  }
  assert.match(GO_DEPLOYER, /DefaultPoolABasePort\s+= 3010/)
  assert.match(GO_DEPLOYER, /DefaultPoolBBasePort\s+= 3020/)
  assert.match(GO_POOL, /DefaultBasePort\s+= 3010/)
  assert.match(PM2, /: 3010;/)
  // PM2 pool base port equals the Go pool A base port, and the rollout of pool B does not collide with it.
  assert.match(CLOUD, /CMS_UPSTREAM_URLS: http:\/\/cms-worker:3000/)
  assert.match(CLOUD, /PORT: "3000"/)
  assert.match(CLOUD, /http:\/\/127\.0\.0\.1:3000\/api\/health/)
  assert.match(CLOUD, /HOSTNAME: 0\.0\.0\.0/)
  assert.match(DOCKERFILE, /\$\{GATEWAY_HTTP_PORT:-80\}\/api\/health/)
  assert.match(VPS, /http:\/\/127\.0\.0\.1:80\/api\/health/)
  assert.match(CLOUD, /http:\/\/127\.0\.0\.1:80\/api\/health/)
})

test('env names agree between Go config, entrypoint, compose, systemd and PM2', () => {
  // Names the Go gateway really reads.
  for (const name of [
    'CMS_DATA_DIR',
    'CMS_WORKERS',
    'CMS_WORKER_CMD',
    'DB_DRIVER',
    'GATEWAY_HMAC_SECRET',
    'INTERNAL_HMAC_SECRET',
    'PAYLOAD_SECRET',
    'CMS_UPSTREAM_URLS',
    'TLS_DOMAIN',
  ]) {
    assert.ok(GO_CONFIG.includes(`"${name}"`), `Go config does not read ${name}`)
  }
  assert.match(read('apps/gateway/internal/gateway/app.go'), /GATEWAY_TLS_MODE/)
  assert.match(read('apps/gateway/internal/supervisor/supervisor.go'), /MODERNC_SQLITE_OFD_LOCK/)
  for (const name of ['CMS_DATA_DIR', 'CMS_WORKERS', 'CMS_WORKER_CMD', 'DB_DRIVER', 'MODERNC_SQLITE_OFD_LOCK']) {
    assert.ok(VPS.includes(`${name}:`), `vps compose misses ${name}`)
  }
  assert.ok(ENTRYPOINT.includes('CMS_WORKER_CMD') && ENTRYPOINT.includes('CMS_DATA_DIR') && ENTRYPOINT.includes('DB_DRIVER'))
  for (const name of ['CMS_DATA_DIR', 'CMS_WORKERS', 'CMS_WORKER_CMD']) assert.ok(SYSTEMD.includes(`${name}=`), `systemd misses ${name}`)
  for (const name of ['CMS_DATA_DIR', 'DB_DRIVER', 'MODERNC_SQLITE_OFD_LOCK', 'CMS_WORKERS']) {
    assert.ok(PM2.includes(name), `PM2 misses ${name}`)
  }
  // Secrets are required (fail-fast) in both compose files and never given a default value.
  for (const compose of [VPS, CLOUD]) {
    for (const s of ['PAYLOAD_SECRET', 'GATEWAY_HMAC_SECRET', 'INTERNAL_HMAC_SECRET']) {
      assert.ok(compose.includes(`\${${s}:?set ${s}}`), `${s} is not required in compose`)
    }
  }
  // NAME_FILE support in the entrypoint covers the secrets the compose files inject.
  for (const s of ['PAYLOAD_SECRET', 'GATEWAY_HMAC_SECRET', 'INTERNAL_HMAC_SECRET', 'LITESTREAM_ACCESS_KEY_ID', 'LITESTREAM_SECRET_ACCESS_KEY']) {
    assert.ok(ENTRYPOINT.includes(s), `entrypoint NAME_FILE misses ${s}`)
  }
  // All LITESTREAM_* names of litestream.yml are supplied by the Mode B compose file and checked by the entrypoint.
  const lsNames = [...new Set([...LITESTREAM.matchAll(/\$\{(LITESTREAM_[A-Z_]+)\}/g)].map((m) => m[1]!))].sort()
  assert.deepEqual(lsNames, [
    'LITESTREAM_ACCESS_KEY_ID',
    'LITESTREAM_BUCKET',
    'LITESTREAM_ENDPOINT',
    'LITESTREAM_SECRET_ACCESS_KEY',
  ])
  for (const n of lsNames) assert.ok(VPS.includes(`${n}:`), `vps compose does not pass ${n}`)
  for (const n of lsNames.filter((x) => x !== 'LITESTREAM_BUCKET')) assert.ok(ENTRYPOINT.includes(n))
  assert.match(ENTRYPOINT, /\[\[ "\$DB_DRIVER" == "sqlite" && -n "\$\{LITESTREAM_BUCKET:-\}" \]\]/)
})

test('/var/cms/shared and /var/cms/releases paths agree across image, entrypoint, compose, systemd, Go and PM2', () => {
  assert.match(DOCKERFILE, /mkdir -p \/var\/cms\/shared \/var\/cms\/releases/g)
  assert.match(ENTRYPOINT, /CMS_DATA_DIR="\$\{CMS_DATA_DIR:-\/var\/cms\/shared\}"/)
  assert.match(ENTRYPOINT, /CMS_BASE_DIR="\$\{CMS_BASE_DIR:-\/var\/cms\}"/)
  assert.match(ENTRYPOINT, /\$CMS_BASE_DIR\/releases/)
  assert.match(VPS, /CMS_DATA_DIR: \/var\/cms\/shared/)
  assert.match(VPS, /\/shared:\/var\/cms\/shared/)
  assert.match(VPS, /\/releases:\/var\/cms\/releases/)
  assert.match(CLOUD, /cms_shared:\/var\/cms\/shared/)
  assert.match(CLOUD, /CMS_DATA_DIR: \/var\/cms\/shared/)
  assert.match(SYSTEMD, /^Environment=CMS_DATA_DIR=\/var\/cms\/shared$/m)
  assert.match(SYSTEMD, /^WorkingDirectory=\/var\/cms\/current$/m)
  assert.match(SYSTEMD, /^ReadWritePaths=\/var\/cms$/m)
  assert.match(PM2, /'\/var\/cms\/shared'/)
  assert.match(PM2, /'\/var\/cms\/current'/)
  assert.match(GO_CONFIG, /DefaultProdDataDir\s+= "\/var\/cms\/shared"/)
  assert.match(GO_DEPLOYER, /DefaultDeployBaseDir\s+= "\/var\/cms"/)
  // cms/build helpers refuse to operate under /var/cms.
  assert.match(BUILD_SH, /\/var\/cms \| \/var\/cms\/\*/)
  assert.match(BUILD_PS1, /\/var\/cms/)
})

/* ---------------------------------------------------------------- compose */

test('compose files parse and carry the Mode A / Mode B contracts', { skip: skipYq }, () => {
  const vps = yqJson('deploy/docker-compose.vps.yml')
  const cloud = yqJson('deploy/docker-compose.cloud.yml')
  assert.equal(vps.name, 'sartham-vps')
  assert.equal(cloud.name, 'sartham-cloud')

  const b = envOf(vps.services.gateway)
  assert.equal(b.DB_DRIVER, 'sqlite')
  assert.equal(b.MODERNC_SQLITE_OFD_LOCK, '1')
  assert.ok(vps.services.gateway.volumes.includes('./litestream.yml:/etc/litestream.yml:ro'))
  assert.equal(existsSync(join(repoRoot, 'deploy', 'litestream.yml')), true)
  // The image copies the same file to the path the entrypoint and the compose mount use.
  assert.match(DOCKERFILE, /COPY --chown=10001:10001 deploy\/litestream\.yml \/etc\/litestream\.yml/)
  assert.match(ENTRYPOINT, /LITESTREAM_CONFIG="\$\{LITESTREAM_CONFIG:-\/etc\/litestream\.yml\}"/)

  for (const svc of ['gateway', 'cms-worker', 'postgres', 'pgbouncer', 'valkey', 'analytics']) {
    assert.ok(cloud.services[svc], `cloud compose misses ${svc}`)
  }
  assert.equal(envOf(cloud.services.gateway).DB_DRIVER, 'postgres')
  assert.equal(envOf(cloud.services['cms-worker']).STORAGE_DRIVER, 'r2')
  assert.match(cloud.services.valkey.image, /^valkey\/valkey:8\.0\./)
  assert.match(cloud.services.pgbouncer.image, /pgbouncer/)
  assert.match(cloud.services.postgres.image, /^postgres:17\./)
  for (const svc of ['postgres', 'pgbouncer', 'valkey']) {
    assert.equal(cloud.services[svc].ports, undefined, `${svc} must not publish host ports`)
  }
  // Mode B never starts a Postgres/Valkey service, Mode A never mounts the SQLite litestream config.
  assert.deepEqual(Object.keys(vps.services).sort(), ['analytics', 'gateway'])
  assert.ok(!JSON.stringify(cloud).includes('litestream'))
  // Analytics service exists in both, behind the same profile, running the V2-M6 `--serve` daemon.
  for (const c of [vps, cloud]) {
    assert.deepEqual(c.services.analytics.profiles, ['analytics'])
    assert.deepEqual(c.services.analytics.command, ['analytics', '--serve'])
  }
})

test('compose healthchecks use tools that exist in the image they run in', { skip: skipYq }, () => {
  // wget is part of busybox in the Alpine runtime image; the bookworm analytics target has none.
  assert.match(DOCKERFILE, /FROM \$\{NODE_IMAGE\} AS runtime/)
  assert.match(DOCKERFILE, /node:24\.22\.1-alpine/)
  assert.match(DOCKERFILE, /ARG ANALYTICS_NODE_IMAGE=node:24\.22\.1-bookworm-slim/)
  for (const [path, services] of [
    ['deploy/docker-compose.vps.yml', ['gateway']],
    ['deploy/docker-compose.cloud.yml', ['gateway', 'cms-worker']],
  ] as const) {
    const c = yqJson(path)
    for (const s of services) {
      assert.match(c.services[s].healthcheck.test.join(' '), /wget -q -O \/dev\/null/)
    }
  }
  // The bookworm analytics image has no wget (the Dockerfile sets HEALTHCHECK NONE there), so compose
  // checks the daemon with the analytics binary's own `--healthcheck` probe.
  for (const path of ['deploy/docker-compose.vps.yml', 'deploy/docker-compose.cloud.yml']) {
    const test = yqJson(path).services.analytics.healthcheck.test as string[]
    assert.deepEqual(test.slice(0, 3), ['CMD', '/usr/local/bin/analytics', '--healthcheck'])
    assert.ok(!test.join(' ').includes('wget'))
  }
  assert.match(DOCKERFILE, /HEALTHCHECK NONE/)
  // valkey and postgres checks use tools shipped in their own images.
  const cloud = yqJson('deploy/docker-compose.cloud.yml')
  assert.deepEqual(cloud.services.valkey.healthcheck.test, ['CMD', 'valkey-cli', 'ping'])
  assert.match(cloud.services.postgres.healthcheck.test.join(' '), /pg_isready/)
})

/* ---------------------------------------------------------- litestream path */

test('litestream db path equals the entrypoint restore target and the app getDbPath()', () => {
  const dbPath = LITESTREAM.match(/^\s*- path: (.+)$/m)?.[1]
  assert.equal(dbPath, '${CMS_DATA_DIR}/cms.db')
  assert.match(
    ENTRYPOINT,
    /litestream restore -if-replica-exists -if-db-not-exists -config "\$LITESTREAM_CONFIG" "\$CMS_DATA_DIR\/cms\.db"/,
  )
  assert.match(PATHS_TS, /export function getDbPath\(\): string \{\s*return path\.join\(getCmsDataDir\(\), 'cms\.db'\);/)
  assert.match(PATHS_TS, /CMS_DATA_DIR/)
  // Replicate uses the same config and runs only when sqlite + a bucket are configured.
  assert.match(ENTRYPOINT, /"\$LITESTREAM_BIN" replicate -config "\$LITESTREAM_CONFIG" &/)
  // The Dockerfile ships the same Litestream version the config header and tool runs target.
  assert.match(DOCKERFILE, /ARG LITESTREAM_VERSION=0\.5\.7/)
  assert.match(LITESTREAM, /Litestream v0\.5\.7/)
  // Zone 3 db wiring: the deployer links data/ and uploads/ out of the release into shared.
  assert.match(GO_DEPLOYER, /zone3Links = \[\]string\{"data", "uploads", "themes", "plugins", "telemetry", "\.installed", "\.env"\}/)
})

/* --------------------------------------------------------------- worker cmd */

test('worker command agrees in compose, systemd and entrypoint', { skip: skipYq }, () => {
  const composeCmd = envOf(yqJson('deploy/docker-compose.vps.yml').services.gateway).CMS_WORKER_CMD
  const systemdCmd = SYSTEMD.match(/^Environment="CMS_WORKER_CMD=(.+)"$/m)?.[1]
  const entrypointCmd = ENTRYPOINT.match(/CMS_WORKER_CMD="\$\{CMS_WORKER_CMD:-(.+)\}"/)?.[1]
  assert.equal(composeCmd, 'node apps/cms/server.js')
  assert.equal(systemdCmd, composeCmd)
  assert.equal(entrypointCmd, composeCmd)
  assert.match(PM2, /'apps\/cms\/server\.js'/)
})

test('every shipped worker launcher sets CMS_WORKER_CMD explicitly to `node apps/cms/server.js`', () => {
  const vpsCmd = VPS.match(/^\s*CMS_WORKER_CMD:\s*(.+?)\s*$/m)?.[1]
  const systemdCmd = SYSTEMD.match(/^Environment="CMS_WORKER_CMD=(.+)"$/m)?.[1]
  const entrypointCmd = ENTRYPOINT.match(/CMS_WORKER_CMD="\$\{CMS_WORKER_CMD:-(.+)\}"/)?.[1]
  assert.equal(vpsCmd, 'node apps/cms/server.js')
  assert.equal(systemdCmd, 'node apps/cms/server.js')
  assert.equal(entrypointCmd, 'node apps/cms/server.js')
  assert.match(ENTRYPOINT, /export [^\n]*\bCMS_WORKER_CMD\b/)
})

test('the PM2 config runs apps/cms/server.js', () => {
  assert.match(PM2, /apps\/cms\/server\.js/)
})

test('Go ExecRunner default worker command matches the launchers (node apps/cms/server.js)', () => {
  // apps/gateway/internal/supervisor/pool_manager.go falls back to this command when CMS_WORKER_CMD is empty.
  // Every launcher still sets CMS_WORKER_CMD explicitly.
  const goDefault = GO_POOL.match(/fields = \[\]string\{"node", "([^"]+)"\}/)?.[1]
  assert.equal(goDefault, 'apps/cms/server.js')
  assert.match(VPS, /^\s*CMS_WORKER_CMD:\s*\S+/m)
  assert.match(SYSTEMD, /^Environment="CMS_WORKER_CMD=\S+/m)
  assert.match(ENTRYPOINT, /CMS_WORKER_CMD="\$\{CMS_WORKER_CMD:-\S+/)
})

test('MISMATCH: cloud cms-worker can find the CMS entry point', { skip: skipYq }, () => {
  // entrypoint.sh `worker` runs `node $CMS_SERVER_JS`, default /var/cms/current/apps/cms/server.js, but the
  // worker branch never seeds /var/cms/current and the image only ships /app (deploy/Dockerfile.runtime).
  const worker = envOf(yqJson('deploy/docker-compose.cloud.yml').services['cms-worker'])
  const defaultPath = ENTRYPOINT.match(/CMS_SERVER_JS="\$\{CMS_SERVER_JS:-(.+)\}"/)?.[1]
  const effective = worker.CMS_SERVER_JS ?? defaultPath
  assert.ok(effective)
  const workerBranch = ENTRYPOINT.slice(ENTRYPOINT.indexOf('\n  worker)'), ENTRYPOINT.indexOf('\n  analytics)'))
  const seeded = workerBranch.includes('seed_and_link_releases')
  assert.ok(
    effective.startsWith('/app/') || seeded,
    `worker would run node ${effective}, which does not exist in the cloud worker container`,
  )
})

test('MISMATCH: bare-metal systemd unit provisions the /var/cms/apps link the gateway worker command needs', () => {
  // app.go starts the first pool with ExecRunner{Dir: filepath.Dir(DataDir)} = /var/cms and
  // CMS_WORKER_CMD "node apps/cms/server.js"; only entrypoint.sh creates /var/cms/apps -> current/apps.
  const readme = read('deploy/README.md')
  const provisioned = /ExecStartPre=.*(\/var\/cms\/apps|current\/apps)/.test(SYSTEMD) || /\/var\/cms\/apps/.test(readme)
  assert.ok(provisioned, 'neither cms.service nor deploy/README.md creates or documents /var/cms/apps')
})

/* ------------------------------------------------------- static tool checks */

test('bash -n and shellcheck pass on entrypoint.sh, build-standalone.sh and cms', () => {
  const hasShellcheck = have('shellcheck')
  for (const f of ['deploy/entrypoint.sh', 'deploy/build-standalone.sh', 'cms']) {
    const syntax = spawnSync('bash', ['-n', join(repoRoot, f)], { encoding: 'utf8' })
    assert.equal(syntax.status, 0, `${f}: ${syntax.stderr}`)
    if (hasShellcheck) {
      const sc = spawnSync('shellcheck', [join(repoRoot, f)], { encoding: 'utf8' })
      assert.equal(sc.status, 0, `${f}: ${sc.stdout}${sc.stderr}`)
    }
  }
  if (!hasShellcheck) console.log('# shellcheck not installed: only bash -n ran')
})

test('hadolint passes on deploy/Dockerfile.runtime', { skip: have('hadolint') ? false : 'hadolint is not installed' }, () => {
  const r = spawnSync('hadolint', [join(repoRoot, 'deploy', 'Dockerfile.runtime')], { encoding: 'utf8' })
  assert.equal(r.status, 0, r.stdout + r.stderr)
})

test(
  'systemd-analyze verify accepts cms.service (only the missing gateway binary is tolerated)',
  { skip: have('systemd-analyze', ['--version']) ? false : 'systemd-analyze is not installed' },
  () => {
    const unit = join(repoRoot, 'deploy', 'systemd', 'cms.service')
    const first = spawnSync('systemd-analyze', ['verify', unit], { encoding: 'utf8' })
    // systemd-analyze also lints the runner's own installed units; only findings about our unit count.
    const fromHost = (l: string) => /^\/(usr\/)?lib\/systemd\/|^\/etc\/systemd\//.test(l)
    const lines = `${first.stdout}${first.stderr}`.split('\n').filter((l) => l.trim() !== '' && !fromHost(l))
    const unexpected = lines.filter((l) => !/Command \/usr\/local\/bin\/gateway is not executable/.test(l))
    assert.deepEqual(unexpected, [], `unexpected systemd-analyze findings:\n${unexpected.join('\n')}`)
    assert.ok(lines.length <= 1)

    // A copy whose ExecStart points to an existing binary must verify without any output.
    const dir = mkdtempSync(join(tmpdir(), 'cms-unit-'))
    try {
      const copy = join(dir, 'cms.service')
      writeFileSync(copy, SYSTEMD.replace('ExecStart=/usr/local/bin/gateway', 'ExecStart=/bin/true'))
      chmodSync(copy, 0o644) // systemd warns on world-writable units; do not depend on the host umask
      const second = spawnSync('systemd-analyze', ['verify', copy], { encoding: 'utf8' })
      assert.equal(`${second.stdout}${second.stderr}`.split('\n').filter((l) => !fromHost(l)).join('\n').trim(), '')
      assert.equal(second.status, 0)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
    assert.match(SYSTEMD, /^ExecStart=\/usr\/local\/bin\/gateway$/m)
  },
)

test('ecosystem.config.cjs loads with require() in a child node and has no side effects', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pm2-require-'))
  try {
    const r = spawnSync(
      process.execPath,
      ['-e', `const c=require(${JSON.stringify(join(repoRoot, 'deploy', 'ecosystem.config.cjs'))});console.log(JSON.stringify(c))`],
      { encoding: 'utf8', cwd: dir, env: { ...process.env, CMS_WORKERS: '2' }, timeout: 20_000 },
    )
    assert.equal(r.status, 0, r.stderr)
    const cfg = JSON.parse(r.stdout) as { apps: Array<{ name: string; script: string; env: Record<string, string> }> }
    assert.equal(cfg.apps.length, 2)
    assert.equal(cfg.apps[0]!.script, 'apps/cms/server.js')
    assert.equal(cfg.apps[0]!.env.PORT, '3010')
    assert.equal(cfg.apps[1]!.env.PORT, '3011')
    assert.equal(cfg.apps[0]!.env.CMS_DATA_DIR, '/var/cms/shared')
    assert.equal(cfg.apps[0]!.env.MODERNC_SQLITE_OFD_LOCK, '1')
    assert.deepEqual(readdirSync(dir), [])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('pwsh parses build-standalone.ps1 and cms.ps1 without syntax errors', { skip: have('pwsh') ? false : 'pwsh is not installed' }, () => {
  const home = mkdtempSync(join(tmpdir(), 'pwsh-home-'))
  try {
    const env = {
      ...process.env,
      DOTNET_SYSTEM_GLOBALIZATION_INVARIANT: '1',
      DOTNET_CLI_HOME: home,
      XDG_DATA_HOME: join(home, 'data'),
      XDG_CONFIG_HOME: join(home, 'config'),
      XDG_CACHE_HOME: join(home, 'cache'),
      DOTNET_NOLOGO: '1',
      POWERSHELL_TELEMETRY_OPTOUT: '1',
    }
    for (const f of ['deploy/build-standalone.ps1', 'cms.ps1']) {
      const script =
        `$t=$null;$e=$null;[void][System.Management.Automation.Language.Parser]::ParseFile('${join(repoRoot, f)}',[ref]$t,[ref]$e);` +
        `if($e.Count -gt 0){$e|ForEach-Object{[Console]::Error.WriteLine($_.ToString())};exit 1};exit 0`
      const r = spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', env, timeout: 60_000 })
      assert.equal(r.status, 0, `${f}: ${r.stdout}${r.stderr}`)
    }
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

/* -------------------------------------------------------------- secret scan */

function walkFiles(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name)
    if (statSync(full).isDirectory()) {
      if (name === 'tests' || name === 'node_modules') continue
      walkFiles(full, out)
    } else out.push(full)
  }
  return out
}

function entropy(s: string): number {
  const counts = new Map<string, number>()
  for (const ch of s) counts.set(ch, (counts.get(ch) ?? 0) + 1)
  let h = 0
  for (const n of counts.values()) h -= (n / s.length) * Math.log2(n / s.length)
  return h
}

test('no real-looking secret in deploy/, cms, cms.ps1 or the packager', () => {
  const files = [...walkFiles(join(repoRoot, 'deploy')), join(repoRoot, 'cms'), join(repoRoot, 'cms.ps1'), join(repoRoot, 'scripts', 'package-standalone.ts')]
  const patterns: Array<[string, RegExp]> = [
    ['AWS access key id', /\bAKIA[0-9A-Z]{16}\b/],
    ['Stripe key', /\b[sr]k_(live|test)_[0-9A-Za-z]{10,}/],
    ['GitHub token', /\bgh[pousr]_[A-Za-z0-9]{30,}/],
    ['GitHub fine-grained token', /\bgithub_pat_[A-Za-z0-9_]{30,}/],
    ['private key block', /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
    ['Slack token', /\bxox[abprs]-[A-Za-z0-9-]{10,}/],
    ['literal password', /password\s*[=:]\s*(?!\$\{|["']?\$|["']?<|["']?\{)["']?[A-Za-z0-9!@#%^&*_+=-]{6,}/i],
    ['credentialed URL', /\b[a-z][a-z0-9+.-]*:\/\/[^\s/:@$]+:(?!\$\{)[^\s/@$]{3,}@/i],
  ]
  const findings: string[] = []
  for (const file of files) {
    const rel = relative(repoRoot, file)
    const text = readFileSync(file, 'utf8')
    text.split('\n').forEach((line, i) => {
      for (const [label, re] of patterns) if (re.test(line)) findings.push(`${rel}:${i + 1}: ${label}`)
      for (const token of line.match(/[A-Za-z0-9+/_-]{32,}/g) ?? []) {
        // The pinned Litestream release checksums are public SHA-256 values by design.
        if (/LITESTREAM_SHA256_/.test(line) && /^[a-f0-9]{64}$/.test(token)) continue
        if (token.includes('/') && !token.includes('+')) continue // paths and URLs
        if (/^(build-only|change-me)-/.test(token)) continue // documented fake placeholders
        if (/^[A-Za-z_-]+$/.test(token) || /^(.)\1+$/.test(token)) continue
        if (entropy(token) >= 3.8 && /\d/.test(token) && /[A-Za-z]/.test(token)) findings.push(`${rel}:${i + 1}: high-entropy token ${token.slice(0, 6)}...`)
      }
    })
  }
  assert.deepEqual(findings, [])
})
