import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { after, describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

import {
  ACTIVE_M1_TASK_IDS,
  EXPLICIT_CMS_TEST_SUITES,
  findMissingSuites,
  runGateSequence,
  runOutputsCompletenessAudit,
  scanStandaloneForLeaks,
} from './verify-milestone-v1'

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(here, '..')
const created: string[] = []

function tmp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'verify-m1-'))
  created.push(dir)
  return dir
}
function put(root: string, rel: string, body = 'x'): void {
  const file = join(root, rel)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, body)
}
after(() => {
  for (const dir of created) rmSync(dir, { recursive: true, force: true })
})

const GOOD_BODY = '- **Exports:** a sufficiently long verified entry body'
function outputsDoc(ids: readonly string[], body = (_id: string) => GOOD_BODY): string {
  return ['# Outputs', '', ...ids.flatMap((id) => [`### Task ${id} — Title`, body(id), ''])].join('\n')
}
function auditOf(text: string): { ok: boolean; problems: string[] } {
  const dir = tmp()
  put(dir, 'OUTPUTS.md', text)
  return audit(join(dir, 'OUTPUTS.md'))
}
function audit(path: string): { ok: boolean; problems: string[] } {
  try {
    runOutputsCompletenessAudit(path)
    return { ok: true, problems: [] }
  } catch (error) {
    return { ok: false, problems: String((error as Error).message).split('\n') }
  }
}

describe('constants', () => {
  it('lists 33 explicit suites and 41 task IDs', () => {
    assert.equal(EXPLICIT_CMS_TEST_SUITES.length, 33)
    assert.equal(new Set(EXPLICIT_CMS_TEST_SUITES).size, 33)
    assert.equal(ACTIVE_M1_TASK_IDS.length, 41)
    for (const dropped of ['1.2.3', '1.5.1', '1.5.2']) assert.ok(!ACTIVE_M1_TASK_IDS.includes(dropped))
    assert.equal(ACTIVE_M1_TASK_IDS[0], '1.1.1')
    assert.equal(ACTIVE_M1_TASK_IDS.at(-1), '1.8.1')
  })
})

describe('scanStandaloneForLeaks', () => {
  it('reports forbidden directories and files outside node_modules', () => {
    const root = tmp()
    for (const rel of ['data/a.txt', 'starters/s/x.js', 'spikes/y.js', '.env', '.env.local', 'app/cms.db', 'app/a.sqlite', 'app/k.pem', 'app/k.key']) {
      put(root, rel)
    }
    const leaks = scanStandaloneForLeaks(root)
    for (const needle of ['data', 'starters', 'spikes', '.env', '.env.local', 'cms.db', 'a.sqlite', 'k.pem', 'k.key']) {
      assert.ok(leaks.some((l) => l.endsWith(needle) || l.includes(needle)), `missing leak ${needle}: ${leaks.join(',')}`)
    }
  })

  it('ignores matches inside node_modules and clean trees', () => {
    const root = tmp()
    put(root, 'server.js')
    put(root, 'node_modules/pkg/data/x.js')
    put(root, 'node_modules/pkg/cert.pem')
    put(root, 'apps/cms/.env.example.txt'.replace('.env.example.txt', 'server.js'))
    assert.deepEqual(scanStandaloneForLeaks(root), [])
  })
})

describe('runOutputsCompletenessAudit', () => {
  it('passes a complete ordered document', () => {
    assert.deepEqual(auditOf(outputsDoc(ACTIVE_M1_TASK_IDS)), { ok: true, problems: [] })
  })
  it('fails for a missing task ID', () => {
    const r = auditOf(outputsDoc(ACTIVE_M1_TASK_IDS.filter((id) => id !== '1.3.2')))
    assert.equal(r.ok, false)
    assert.ok(r.problems.some((p) => p.includes('1.3.2')))
  })
  it('fails for out-of-order headings', () => {
    const ids = [...ACTIVE_M1_TASK_IDS]
    ;[ids[3], ids[4]] = [ids[4]!, ids[3]!]
    assert.equal(auditOf(outputsDoc(ids)).ok, false)
  })
  it('fails for content under 20 characters', () => {
    const r = auditOf(outputsDoc(ACTIVE_M1_TASK_IDS, (id) => (id === '1.2.1' ? 'short' : GOOD_BODY)))
    assert.equal(r.ok, false)
    assert.ok(r.problems.some((p) => p.includes('1.2.1')))
  })
  const bad: Array<[string, string]> = [
    ['a fenced code block', '- **Exports:** long enough\n```ts\nconst a = 1\n```'],
    ['a file URI', '- **Exports:** see file:///etc/passwd for details'],
    ['a vscode URI', '- **Exports:** see vscode://file/x for details'],
    ['a Linux host path', '- **Exports:** lives in /home/someone/Sartham/x'],
    ['a Windows host path', '- **Exports:** lives in C:\\Users\\someone\\x'],
    ['_No tasks verified yet', '- **Exports:** _No tasks verified yet_ placeholder'],
    ['TBD', '- **Exports:** the value is TBD later on'],
    ['TODO', '- **Exports:** TODO fill in the value later'],
    ['[exact...]', '- **Exports:** [exact signature goes here]'],
  ]
  for (const [label, body] of bad) {
    it(`fails for ${label}`, () => {
      const r = auditOf(outputsDoc(ACTIVE_M1_TASK_IDS, (id) => (id === '1.4.3' ? body : GOOD_BODY)))
      assert.equal(r.ok, false)
    })
  }
  it('fails when the target file is missing', () => {
    assert.equal(audit(join(tmp(), 'nope.md')).ok, false)
  })
})

describe('findMissingSuites', () => {
  it('reports suite files absent from the tests dir', () => {
    const dir = tmp()
    for (const name of EXPLICIT_CMS_TEST_SUITES) put(dir, `${name}.test.ts`)
    assert.deepEqual(findMissingSuites(dir), [])
    rmSync(join(dir, 'hmac.test.ts'))
    assert.deepEqual(findMissingSuites(dir), ['hmac'])
  })
})

describe('runGateSequence', () => {
  it('stops at the first failing gate and names it', async () => {
    const calls: string[] = []
    const r = await runGateSequence([
      { name: 'Gate 1', run: () => (calls.push('1'), true) },
      { name: 'Gate 2', run: () => (calls.push('2'), false) },
      { name: 'Gate 3', run: () => (calls.push('3'), true) },
    ])
    assert.deepEqual(r, { ok: false, failedGate: 'Gate 2' })
    assert.deepEqual(calls, ['1', '2'])
  })
  it('treats a throwing gate as failed', async () => {
    const r = await runGateSequence([{ name: 'Gate X', run: () => { throw new Error('boom') } }])
    assert.deepEqual(r, { ok: false, failedGate: 'Gate X' })
  })
  it('succeeds when every gate passes', async () => {
    assert.deepEqual(await runGateSequence([{ name: 'G', run: () => true }]), { ok: true })
  })
})

describe('cli', () => {
  it('importing the module does not start the gates', () => {
    const r = spawnSync(process.execPath, ['--import', 'tsx', '-e', `import('${join(here, 'verify-milestone-v1.ts').replace(/\\/g, '/')}').then(()=>console.log('imported'))`], {
      cwd: repoRoot,
      encoding: 'utf8',
      timeout: 20000,
    })
    assert.equal(r.status, 0, r.stderr)
    assert.match(r.stdout, /imported/)
    assert.doesNotMatch(r.stdout, /GATE 1/)
  })
})
