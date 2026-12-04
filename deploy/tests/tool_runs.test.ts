import assert from 'node:assert/strict'
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

/**
 * Real tool runs for V2-M5: valkey-server, litestream 0.5.7 and rsync 3.5.2 against the shipped
 * configuration. Every run happens in an fs.mkdtempSync directory on loopback, with timeouts and cleanup,
 * and never touches /var/cms, /etc or the repository data directory. A missing tool skips its tests.
 */

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const ENTRYPOINT = readFileSync(join(repoRoot, 'deploy', 'entrypoint.sh'), 'utf8')

function toolOk(tool: string, args: string[] = ['--version']): boolean {
  return spawnSync(tool, args, { encoding: 'utf8', timeout: 20_000 }).status === 0
}

function skipUnless(ok: boolean, message: string): string | false {
  return ok ? false : message
}

function tmp(prefix: string): string {
  return mkdtempSync(join(tmpdir(), `sartham-toolrun-${prefix}-`))
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.once('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address() as net.AddressInfo
      srv.close(() => resolve(port))
    })
  })
}

/** Sends one inline RESP command and resolves with the raw reply. */
function resp(port: number, args: string[], timeoutMs = 2000): Promise<string> {
  return new Promise((resolve, reject) => {
    const sock = net.connect({ host: '127.0.0.1', port })
    let data = ''
    const timer = setTimeout(() => {
      sock.destroy()
      reject(new Error(`RESP timeout for ${args[0]}`))
    }, timeoutMs)
    sock.setEncoding('utf8')
    sock.on('connect', () => sock.write(`*${args.length}\r\n${args.map((a) => `$${Buffer.byteLength(a)}\r\n${a}\r\n`).join('')}`))
    sock.on('data', (chunk: string) => {
      data += chunk
      if (/\r\n$/.test(data)) {
        clearTimeout(timer)
        sock.end()
        resolve(data)
      }
    })
    sock.on('error', (e) => {
      clearTimeout(timer)
      reject(e)
    })
  })
}

function exited(child: ChildProcess): Promise<void> {
  return new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) return resolve()
    child.once('exit', () => resolve())
  })
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/* ----------------------------------------------------------------- valkey */

test(
  'valkey-server starts with the compose command, answers PING and shuts down',
  { skip: skipUnless(toolOk('valkey-server') && toolOk('yq'), 'valkey-server or yq is not installed'), timeout: 40_000 },
  async () => {
    const y = spawnSync('yq', ['-o=json', '.services.valkey.command', join(repoRoot, 'deploy', 'docker-compose.cloud.yml')], {
      encoding: 'utf8',
    })
    assert.equal(y.status, 0, y.stderr)
    const command = JSON.parse(y.stdout) as string[]
    assert.equal(command[0], 'valkey-server')

    const dir = tmp('valkey')
    const port = await freePort()
    // --daemonize is never passed: the child stays attached so cleanup is certain.
    const child = spawn(command[0]!, [...command.slice(1), '--port', String(port), '--bind', '127.0.0.1', '--dir', dir], {
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let log = ''
    child.stdout.on('data', (b: Buffer) => (log += b.toString()))
    child.stderr.on('data', (b: Buffer) => (log += b.toString()))
    const pid = child.pid as number
    try {
      let pong = ''
      for (let i = 0; i < 50 && pong === ''; i += 1) {
        try {
          pong = await resp(port, ['PING'])
        } catch {
          await new Promise((r) => setTimeout(r, 100))
        }
      }
      assert.equal(pong, '+PONG\r\n', `valkey did not answer PING:\n${log}`)
      // The compose flags took effect: no snapshots, 256mb cap, allkeys-lru.
      assert.match(await resp(port, ['CONFIG', 'GET', 'maxmemory']), /268435456/)
      assert.match(await resp(port, ['CONFIG', 'GET', 'maxmemory-policy']), /allkeys-lru/)
      assert.match(await resp(port, ['CONFIG', 'GET', 'appendonly']), /\r\nno\r\n/)
      assert.match(await resp(port, ['SET', 'k', 'v']), /^\+OK/)
      await resp(port, ['SHUTDOWN', 'NOSAVE']).catch(() => '')
      await Promise.race([exited(child), new Promise((r) => setTimeout(r, 10_000))])
      assert.equal(child.exitCode !== null || child.signalCode !== null, true, 'valkey did not stop after SHUTDOWN NOSAVE')
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
      await exited(child)
      rmSync(dir, { recursive: true, force: true })
    }
    assert.equal(pidAlive(pid), false, 'valkey process is still running')
    await assert.rejects(resp(port, ['PING'], 500))
  },
)

/* -------------------------------------------------------------- litestream */

// Optional host tools dir (SARTHAM_TOOLS_DIR/bin), else PATH.
const TOOLS_DIR = process.env.SARTHAM_TOOLS_DIR?.trim()
const toolBin = (name: string): string => (TOOLS_DIR && existsSync(join(TOOLS_DIR, 'bin', name)) ? join(TOOLS_DIR, 'bin', name) : name)
const LS_BIN = toolBin('litestream')
const hasLitestream = toolOk(LS_BIN, ['version'])
let sqliteModule: typeof import('node:sqlite') | undefined
try {
  sqliteModule = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite')
} catch {
  sqliteModule = undefined
}

function ls(args: string[], env: Record<string, string> = {}, timeout = 40_000) {
  return spawnSync(LS_BIN, args, { encoding: 'utf8', timeout, env: { PATH: process.env.PATH ?? '', HOME: tmpdir(), ...env } })
}

function rows(path: string): Array<{ id: number; v: string }> {
  const db = new sqliteModule!.DatabaseSync(path, { readOnly: true })
  try {
    return db.prepare('SELECT id, v FROM t ORDER BY id').all() as Array<{ id: number; v: string }>
  } finally {
    db.close()
  }
}

test('litestream reports version 0.5.7', { skip: skipUnless(hasLitestream, 'litestream is not installed') }, () => {
  const r = ls(['version'])
  assert.equal(r.status, 0, r.stderr)
  assert.equal(r.stdout.trim().replace(/^v/, ''), '0.5.7')
  assert.match(readFileSync(join(repoRoot, 'deploy', 'Dockerfile.runtime'), 'utf8'), /ARG LITESTREAM_VERSION=0\.5\.7/)
})

test(
  'litestream accepts deploy/litestream.yml and lists <CMS_DATA_DIR>/cms.db',
  { skip: skipUnless(hasLitestream, 'litestream is not installed') },
  () => {
    const dir = tmp('ls-config')
    try {
      const env = {
        CMS_DATA_DIR: dir,
        LITESTREAM_BUCKET: 'change-me-bucket',
        LITESTREAM_ENDPOINT: 'http://127.0.0.1:9',
        LITESTREAM_ACCESS_KEY_ID: 'change-me-access-key-id',
        LITESTREAM_SECRET_ACCESS_KEY: 'change-me-secret-access-key',
      }
      const r = ls(['databases', '-config', join(repoRoot, 'deploy', 'litestream.yml')], env)
      assert.equal(r.status, 0, r.stdout + r.stderr)
      assert.ok(r.stdout.includes(join(dir, 'cms.db')), `database path missing from:\n${r.stdout}`)
      assert.match(r.stdout, /\bs3\b/)
      // sync-interval is a typed key: a bad value is rejected, so the shipped key is really parsed.
      const badInterval = join(dir, 'bad-interval.yml')
      writeFileSync(badInterval, readFileSync(join(repoRoot, 'deploy', 'litestream.yml'), 'utf8').replace('sync-interval: 1s', 'sync-interval: banana'))
      const rb = ls(['databases', '-config', badInterval], env)
      assert.notEqual(rb.status, 0, 'sync-interval is not parsed by the binary')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  },
)

test(
  'litestream replicate then restore round trip with the entrypoint flags, never overwriting an existing db',
  { skip: skipUnless(hasLitestream && sqliteModule !== undefined, 'litestream or node:sqlite is not available'), timeout: 120_000 },
  () => {
    // The flag order under test is the one entrypoint.sh really uses.
    const used = ENTRYPOINT.match(/litestream restore (-if-replica-exists -if-db-not-exists) -config "\$LITESTREAM_CONFIG" "\$CMS_DATA_DIR\/cms\.db"/)
    assert.ok(used, 'entrypoint restore line changed')
    const entrypointFlags = used[1]!.split(' ')

    const dir = tmp('ls-roundtrip')
    try {
      const dataDir = join(dir, 'shared')
      mkdirSync(dataDir)
      const dbPath = join(dataDir, 'cms.db')
      const replica = join(dir, 'replica')
      // sync-interval as in deploy/litestream.yml; retention in its effective 0.5.x form (top-level snapshot).
      const cfg = join(dir, 'litestream.yml')
      writeFileSync(
        cfg,
        [`snapshot:`, `  retention: 72h`, `dbs:`, `  - path: ${dbPath}`, `    replicas:`, `      - url: file://${replica}`, `        sync-interval: 1s`, ``].join('\n'),
      )

      // First boot: nothing to restore, and -if-replica-exists keeps that a success without creating a db.
      const first = ls(['restore', ...entrypointFlags, '-config', cfg, dbPath])
      assert.equal(first.status, 0, first.stdout + first.stderr)
      assert.equal(existsSync(dbPath), false)

      const db = new sqliteModule!.DatabaseSync(dbPath)
      db.exec('PRAGMA journal_mode=WAL; CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT);')
      db.exec("INSERT INTO t (v) VALUES ('alpha'), ('beta'), ('gamma');")
      db.close()
      const original = rows(dbPath)
      assert.equal(original.length, 3)

      const rep = ls(['replicate', '-once', '-config', cfg])
      assert.equal(rep.status, 0, rep.stdout + rep.stderr)
      assert.ok(existsSync(join(replica, 'ltx')), 'no LTX files were written to the replica')

      // Restore to a separate output path first (explicit -o).
      const restoredOut = join(dir, 'restored.db')
      const viaOutput = ls(['restore', '-if-replica-exists', '-if-db-not-exists', '-config', cfg, '-o', restoredOut, dbPath])
      assert.equal(viaOutput.status, 0, viaOutput.stdout + viaOutput.stderr)
      assert.deepEqual(rows(restoredOut), original)

      // Disaster: the db and its sidecar files are gone; the entrypoint's exact flags bring it back in place.
      for (const suffix of ['', '-wal', '-shm']) rmSync(`${dbPath}${suffix}`, { force: true })
      rmSync(join(dataDir, '.cms.db-litestream'), { recursive: true, force: true })
      const restore = ls(['restore', ...entrypointFlags, '-config', cfg, dbPath])
      assert.equal(restore.status, 0, restore.stdout + restore.stderr)
      assert.deepEqual(rows(dbPath), original)

      // A local write that the replica does not know about must survive another boot restore.
      const again = new sqliteModule!.DatabaseSync(dbPath)
      again.exec("INSERT INTO t (v) VALUES ('local-only')")
      again.close()
      const second = ls(['restore', ...entrypointFlags, '-config', cfg, dbPath])
      assert.equal(second.status, 0, second.stdout + second.stderr)
      const after = rows(dbPath)
      assert.equal(after.length, 4)
      assert.equal(after[3]!.v, 'local-only')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  },
)

test(
  'MISMATCH: litestream 0.5.7 honours the retention key of deploy/litestream.yml',
  { skip: skipUnless(hasLitestream, 'litestream is not installed') },
  () => {
    // 0.5.x reads retention from the top-level `snapshot:` / `l0-retention` keys. A replica-level
    // `retention:` is silently ignored, so an invalid value is accepted: the shipped 72h never applies.
    const shipped = readFileSync(join(repoRoot, 'deploy', 'litestream.yml'), 'utf8')
    assert.match(shipped, /^\s+retention: 72h$/m)
    const dir = tmp('ls-retention')
    try {
      const probe = join(dir, 'probe.yml')
      writeFileSync(probe, shipped.replace('retention: 72h', 'retention: banana'))
      const r = ls(['databases', '-config', probe], {
        CMS_DATA_DIR: dir,
        LITESTREAM_BUCKET: 'change-me-bucket',
        LITESTREAM_ENDPOINT: 'http://127.0.0.1:9',
        LITESTREAM_ACCESS_KEY_ID: 'change-me-access-key-id',
        LITESTREAM_SECRET_ACCESS_KEY: 'change-me-secret-access-key',
      })
      assert.notEqual(r.status, 0, 'replica-level retention is ignored by litestream 0.5.7 (use top-level snapshot.retention)')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  },
)

/* ------------------------------------------------------------------ rsync */

const RSYNC_BIN = toolBin('rsync')

function listFromText(source: string, name: string): string[] {
  const m = new RegExp(`${name}[^=]*=\\s*\\[([^\\]]*)\\]`).exec(source)
  assert.ok(m, `${name} not found in sshSync.ts`)
  return [...m[1]!.matchAll(/'([^']+)'/g)].map((x) => x[1]!)
}

test(
  'rsync two-pass dry run (sshSync.ts style) lists uploads and never cms.db* or .env*',
  { skip: skipUnless(toolOk(RSYNC_BIN), 'rsync is not installed'), timeout: 60_000 },
  () => {
    const source = readFileSync(join(repoRoot, 'packages', 'cli', 'src', 'lib', 'sshSync.ts'), 'utf8')
    const excluded = listFromText(source, 'ZONE3_EXCLUDED_PATTERNS')
    const syncDirs = listFromText(source, 'ZONE3_SYNC_DIRS')
    assert.deepEqual(excluded, ['data/cms.db*', 'cms.db*', '.env*'])
    assert.ok(syncDirs.includes('uploads'))
    assert.match(source, /\.\.\.\(deleteExtra \? \['--delete'\] : \[\]\)/)
    assert.match(source, /options\.deleteExtra \?\? options\.pass === 2/)

    const dir = tmp('rsync')
    try {
      const src = join(dir, 'src')
      const dest = join(dir, 'dest')
      for (const base of [src, dest]) mkdirSync(join(base, 'uploads'), { recursive: true })
      mkdirSync(join(src, 'data'))
      writeFileSync(join(src, 'cms.db'), 'db')
      writeFileSync(join(src, 'cms.db-wal'), 'wal')
      writeFileSync(join(src, 'cms.db-shm'), 'shm')
      writeFileSync(join(src, 'data', 'cms.db'), 'db')
      writeFileSync(join(src, '.env'), 'FAKE=1')
      writeFileSync(join(src, 'uploads', 'a.png'), 'png')
      writeFileSync(join(src, 'uploads', '.env.local'), 'FAKE=2')
      writeFileSync(join(src, 'uploads', 'cms.db-wal'), 'wal')
      writeFileSync(join(dest, 'uploads', 'stale.png'), 'stale')
      writeFileSync(join(dest, 'cms.db'), 'destination db must stay')

      const run = (pass: 1 | 2, from: string): string => {
        const args = [
          '-a',
          '--stats',
          '--dry-run',
          '-v',
          ...(pass === 2 ? ['--delete'] : []),
          ...excluded.map((p) => `--exclude=${p}`),
          '--',
          from,
          `${dest}/`,
        ]
        const r = spawnSync(RSYNC_BIN, args, { encoding: 'utf8', timeout: 30_000 })
        assert.equal(r.status, 0, r.stderr)
        return r.stdout
      }
      const lines = (out: string): string[] => out.split('\n').map((l) => l.trim())

      for (const from of [`${src}/uploads`, `${src}/`]) {
        const pass1 = lines(run(1, from))
        const pass2 = lines(run(2, from))
        for (const out of [pass1, pass2]) {
          assert.ok(out.some((l) => l.endsWith('uploads/a.png') || l.endsWith('a.png')), `a.png not listed:\n${out.join('\n')}`)
          assert.ok(!out.some((l) => /(^|\/)cms\.db/.test(l)), `cms.db* listed:\n${out.join('\n')}`)
          assert.ok(!out.some((l) => /(^|\/)\.env/.test(l)), `.env* listed:\n${out.join('\n')}`)
        }
        assert.ok(!pass1.some((l) => l.startsWith('deleting')), 'pass 1 must not delete')
        assert.ok(pass2.some((l) => l.startsWith('deleting') && l.endsWith('stale.png')), `pass 2 must delete stale.png:\n${pass2.join('\n')}`)
        assert.ok(!pass2.some((l) => l.startsWith('deleting') && /cms\.db/.test(l)), 'excluded destination files must survive --delete')
      }
      // Dry run: nothing was written or removed.
      assert.equal(existsSync(join(dest, 'uploads', 'a.png')), false)
      assert.equal(existsSync(join(dest, 'uploads', 'stale.png')), true)
      assert.equal(readFileSync(join(dest, 'cms.db'), 'utf8'), 'destination db must stay')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  },
)
