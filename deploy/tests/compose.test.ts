import { spawnSync } from 'node:child_process'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const deployDir = join(dirname(fileURLToPath(import.meta.url)), '..')
const vpsPath = join(deployDir, 'docker-compose.vps.yml')
const cloudPath = join(deployDir, 'docker-compose.cloud.yml')

type Json = any

const yqProbe = spawnSync('yq', ['--version'], { encoding: 'utf8' })
const skip = yqProbe.status === 0 ? false : 'yq is not installed; cannot parse Compose YAML'

function load(path: string): Json {
  const r = spawnSync('yq', ['-o=json', '.', path], { encoding: 'utf8' })
  assert.equal(r.status, 0, `yq failed for ${path}: ${r.stderr}`)
  return JSON.parse(r.stdout)
}

function env(service: Json): Record<string, string> {
  const e = service.environment
  if (Array.isArray(e)) {
    return Object.fromEntries(e.map((s: string) => [s.slice(0, s.indexOf('=')), s.slice(s.indexOf('=') + 1)]))
  }
  return Object.fromEntries(Object.entries(e ?? {}).map(([k, v]) => [k, String(v)]))
}

function strings(node: Json, out: string[] = []): string[] {
  if (typeof node === 'string') out.push(node)
  else if (Array.isArray(node)) node.forEach((n) => strings(n, out))
  else if (node && typeof node === 'object') Object.values(node).forEach((n) => strings(n, out))
  return out
}

function healthText(service: Json): string {
  const t = service.healthcheck?.test
  return Array.isArray(t) ? t.join(' ') : String(t ?? '')
}

const SECRETISH = /(SECRET|PASSWORD|TOKEN|ACCESS_KEY)/

test('both compose files parse', { skip }, () => {
  assert.equal(load(vpsPath).name, 'sartham-vps')
  assert.equal(load(cloudPath).name, 'sartham-cloud')
})

test('vps: gateway invariants', { skip }, () => {
  const c = load(vpsPath)
  const g = c.services.gateway
  const e = env(g)
  assert.deepEqual(g.command, ['gateway'])
  assert.equal(g.image, '${CMS_IMAGE:-sartham/cms-runtime:local}')
  assert.equal(e.DB_DRIVER, 'sqlite')
  assert.equal(e.MODERNC_SQLITE_OFD_LOCK, '1')
  assert.equal(e.CMS_WORKERS, '${CMS_WORKERS:-auto}')
  assert.equal(e.CMS_DATA_DIR, '/var/cms/shared')
  assert.equal(e.CMS_ENV, 'production')
  assert.equal(e.CMS_WORKER_CMD, 'node apps/cms/server.js')
  assert.equal(e.GATEWAY_TLS_MODE, '${GATEWAY_TLS_MODE:-direct}')
  for (const k of ['TLS_DOMAIN', 'ACME_EMAIL', 'PAYLOAD_SECRET', 'GATEWAY_HMAC_SECRET', 'INTERNAL_HMAC_SECRET']) {
    assert.match(e[k], /^\$\{[A-Z0-9_]+:\?.+\}$/, k)
  }
  for (const k of ['LITESTREAM_BUCKET', 'LITESTREAM_ENDPOINT', 'LITESTREAM_ACCESS_KEY_ID', 'LITESTREAM_SECRET_ACCESS_KEY']) {
    assert.ok(k in e, k)
  }
  assert.ok(g.volumes.includes('./litestream.yml:/etc/litestream.yml:ro'))
  assert.ok(g.volumes.includes('${CMS_HOST_DIR:-/var/cms}/shared:/var/cms/shared'))
  assert.ok(g.volumes.includes('${CMS_HOST_DIR:-/var/cms}/releases:/var/cms/releases'))
  assert.deepEqual([...g.ports].map(String).sort(), ['443:443', '80:80'])
  assert.equal(String(g.sysctls['net.ipv4.ip_unprivileged_port_start']), '0')
  assert.equal(g.user, '10001:10001')
  assert.equal(g.restart, 'unless-stopped')
  assert.equal(g.stop_grace_period, '30s')
  assert.match(healthText(g), /wget -q -O \/dev\/null http:\/\/127\.0\.0\.1:80\/api\/health/)
  assert.ok('cms_net' in c.networks)
})

test('vps: CMS_MODE comes from the environment', { skip }, () => {
  const e = env(load(vpsPath).services.gateway)
  assert.equal(e.CMS_MODE, '${CMS_MODE:-visual}')
  const text = readFileSync(vpsPath, 'utf8')
  assert.match(text, /headless/)
  assert.match(text, /studio/)
  assert.match(text, /visual/)
})

function assertAnalyticsDaemon(a: Json, network: string): void {
  assert.deepEqual(a.profiles, ['analytics'])
  assert.deepEqual(a.command, ['analytics', '--serve'])
  assert.deepEqual(a.networks, [network])
  assert.equal(a.ports, undefined, 'analytics must not publish ports')
  const e = env(a)
  assert.equal(e.ANALYTICS_BIND_ADDR, '0.0.0.0:4010')
  assert.ok(e.ANALYTICS_NODE_ID)
  assert.equal(e.GATEWAY_HMAC_SECRET, '${GATEWAY_HMAC_SECRET:?set GATEWAY_HMAC_SECRET}')
  assert.equal(e.INTERNAL_HMAC_SECRET, '${INTERNAL_HMAC_SECRET:?set INTERNAL_HMAC_SECRET}')
  assert.deepEqual(a.healthcheck.test, ['CMD', '/usr/local/bin/analytics', '--healthcheck', '--listen', '127.0.0.1:4010'])
  for (const k of ['interval', 'timeout', 'start_period', 'retries']) assert.ok(a.healthcheck[k] !== undefined, k)
  assert.ok(!strings(a).some((s) => s.includes('cms.db')))
}

function assertGatewayAnalyticsUrl(g: Json): void {
  assert.equal(env(g).ANALYTICS_INTERNAL_URL, '${ANALYTICS_INTERNAL_URL:-}')
}

test('vps: analytics runs the daemon with one read-write telemetry mount', { skip }, () => {
  const c = load(vpsPath)
  const a = c.services.analytics
  assertAnalyticsDaemon(a, 'cms_net')
  assert.deepEqual(a.volumes, ['${CMS_HOST_DIR:-/var/cms}/shared/telemetry:/data/telemetry'])
  assertGatewayAnalyticsUrl(c.services.gateway)
})

test('cloud: services, networks, volumes, images', { skip }, () => {
  const c = load(cloudPath)
  assert.deepEqual(
    Object.keys(c.services).sort(),
    ['analytics', 'cms-worker', 'gateway', 'pgbouncer', 'postgres', 'valkey'],
  )
  assert.deepEqual(Object.keys(c.networks).sort(), ['backend', 'edge'])
  assert.deepEqual(Object.keys(c.volumes).sort(), ['cms_shared', 'pg_data', 'valkey_data'])
  assert.equal(c.services.postgres.image, 'postgres:17.12-alpine3.24')
  assert.equal(c.services.pgbouncer.image, 'edoburu/pgbouncer:v1.24.1-p1')
  assert.equal(c.services.valkey.image, 'valkey/valkey:8.0.13-alpine3.24')
  assert.ok(!/redis/i.test(readFileSync(cloudPath, 'utf8').replace(/^\s*#.*$/gm, '')), 'no redis reference outside comments')
  for (const [name, s] of Object.entries<Json>(c.services)) {
    assert.equal(s.restart, 'unless-stopped', name)
    assert.equal(s.stop_grace_period, '30s', name)
    assert.ok(!s.ports || name === 'gateway', `${name} must not publish ports`)
  }
  assert.deepEqual(c.services.gateway.networks.sort(), ['backend', 'edge'])
  assert.deepEqual(c.services['cms-worker'].networks, ['backend'])
})

test('cloud: gateway and worker environment', { skip }, () => {
  const c = load(cloudPath)
  const g = env(c.services.gateway)
  assert.equal(g.CMS_UPSTREAM_URLS, 'http://cms-worker:3000')
  assert.equal(g.VALKEY_URL, 'valkey://valkey:6379')
  assert.equal(g.DB_DRIVER, 'postgres')
  assert.equal(g.GATEWAY_TLS_MODE, '${GATEWAY_TLS_MODE:-external}')
  assert.equal(g.CERTMAGIC_STORAGE, 'valkey')
  assert.ok('R2_PUBLIC_URL' in g && 'CMS_MODE' in g)
  const w = c.services['cms-worker']
  const we = env(w)
  assert.deepEqual(w.command, ['worker'])
  assert.equal(String(w.deploy.replicas), '${CMS_REPLICAS:-2}')
  assert.equal(we.DB_DRIVER, 'postgres')
  assert.equal(we.STORAGE_DRIVER, 'r2')
  assert.equal(we.PORT, '3000')
  assert.equal(we.HOSTNAME, '0.0.0.0')
  assert.equal(we.CMS_DATA_DIR, '/var/cms/shared')
  assert.equal(we.VALKEY_URL, 'valkey://valkey:6379')
  assert.equal(
    we.DATABASE_URL,
    'postgres://${POSTGRES_USER:?set POSTGRES_USER}:${POSTGRES_PASSWORD:?set POSTGRES_PASSWORD}@pgbouncer:6432/${POSTGRES_DB:-sartham}',
  )
  for (const k of ['R2_BUCKET', 'R2_ENDPOINT', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY', 'R2_PUBLIC_URL', 'CMS_MODE']) {
    assert.ok(k in we, k)
  }
  assert.match(healthText(w), /wget -q -O \/dev\/null http:\/\/127\.0\.0\.1:3000\/api\/health/)
  const pb = env(c.services.pgbouncer)
  assert.equal(pb.DB_HOST, 'postgres')
  assert.equal(pb.POOL_MODE, 'transaction')
  assert.deepEqual(c.services.valkey.command, [
    'valkey-server', '--save', '', '--appendonly', 'no', '--maxmemory', '256mb', '--maxmemory-policy', 'allkeys-lru',
  ])
  assert.deepEqual(c.services.valkey.healthcheck.test, ['CMD', 'valkey-cli', 'ping'])
  assert.match(healthText(c.services.postgres), /pg_isready -U \$\{POSTGRES_USER\} -d \$\{POSTGRES_DB:-sartham\}/)
})

test('cloud: healthchecks on every core service', { skip }, () => {
  const c = load(cloudPath)
  for (const name of ['gateway', 'cms-worker', 'postgres', 'pgbouncer', 'valkey']) {
    assert.ok(c.services[name].healthcheck?.test, `${name} healthcheck`)
  }
  assert.match(healthText(c.services.gateway), /127\.0\.0\.1:80\/api\/health/)
})

test('cloud: analytics runs the daemon with a read-write telemetry subpath', { skip }, () => {
  const c = load(cloudPath)
  const a = c.services.analytics
  assertAnalyticsDaemon(a, 'backend')
  assert.equal(a.volumes.length, 1)
  const v = a.volumes[0]
  assert.equal(v.type, 'volume')
  assert.equal(v.source, 'cms_shared')
  assert.equal(v.target, '/data/telemetry')
  assert.ok(!v.read_only)
  assert.equal(v.volume.subpath, 'telemetry')
  assertGatewayAnalyticsUrl(c.services.gateway)
})

test('secret scan: secret-ish variables are required interpolations', { skip }, () => {
  for (const path of [vpsPath, cloudPath]) {
    const c = load(path)
    for (const [sname, s] of Object.entries<Json>(c.services)) {
      for (const [k, v] of Object.entries(env(s))) {
        if (!SECRETISH.test(k)) continue
        const ok = /^\$\{[A-Z0-9_]+:\?.+\}$/.test(v) || /^\$\{[A-Z0-9_]+:-\}$/.test(v)
        assert.ok(ok, `${path} ${sname} ${k} must be \${VAR:?...} or empty default, got ${v}`)
      }
    }
    for (const s of strings(c)) {
      assert.ok(!/^[^$]*(password|secret|token)[A-Za-z_]*\s*[:=]\s*[^$\s]/i.test(s.replace(/\$\{[^}]*\}/g, '$')), `literal credential in ${s}`)
      assert.ok(!/AKIA[0-9A-Z]{12,}/.test(s), 'AWS key literal')
    }
  }
})

test('analytics wiring (text check, no yq needed)', () => {
  for (const path of [vpsPath, cloudPath]) {
    const text = readFileSync(path, 'utf8')
    assert.match(text, /command: \["analytics", "--serve"\]/)
    assert.match(text, /ANALYTICS_BIND_ADDR: 0\.0\.0\.0:4010/)
    assert.match(text, /test: \["CMD", "\/usr\/local\/bin\/analytics", "--healthcheck", "--listen", "127\.0\.0\.1:4010"\]/)
    assert.match(text, /ANALYTICS_INTERNAL_URL: \$\{ANALYTICS_INTERNAL_URL:-\}/)
    assert.doesNotMatch(text, /\/data\/telemetry:ro/)
    assert.doesNotMatch(text, /read_only: true/)
    assert.doesNotMatch(text, /"4010:4010"|"4010"/)
  }
})
