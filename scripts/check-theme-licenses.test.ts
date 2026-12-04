import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { after, describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

import { evaluateSpdx } from './check-theme-licenses'

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(here, '..')
const script = join(here, 'check-theme-licenses.ts')
const created: string[] = []

function write(root: string, rel: string, body: string | object): void {
  const file = join(root, rel)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, typeof body === 'string' ? body : JSON.stringify(body, null, 2))
}

/** A clean fixture: root, one app, one package, all MIT with exact pins. */
function fixture(): string {
  const root = mkdtempSync(join(tmpdir(), 'licenses-'))
  created.push(root)
  write(root, 'package.json', { name: 'root', version: '1.0.0', license: 'MIT', devDependencies: { typescript: '5.7.2' } })
  write(root, 'apps/cms/package.json', {
    name: 'cms',
    version: '1.0.0',
    license: 'MIT',
    dependencies: { '@sartham/sdk': 'workspace:*', zod: '4.6.7' },
  })
  write(root, 'packages/sdk/package.json', { name: '@sartham/sdk', version: '1.0.0', license: 'MIT' })
  return root
}

function run(root: string): { code: number | null; out: string } {
  const r = spawnSync(process.execPath, ['--import', 'tsx', script], {
    cwd: repoRoot,
    env: { ...process.env, TEST_SCAN_DIR: root },
    encoding: 'utf8',
  })
  return { code: r.status, out: `${r.stdout}${r.stderr}` }
}

after(() => {
  for (const dir of created) rmSync(dir, { recursive: true, force: true })
})

describe('check-theme-licenses', () => {
  it('exits 0 on a clean tree', () => {
    const r = run(fixture())
    assert.equal(r.code, 0, r.out)
  })

  describe('dependency specifiers', () => {
    const bad = ['^1.0.0', '~1.0.0', 'workspace:^', 'workspace:~', '>=1.0.0', '1.x', '*', 'latest', 'http://example.com/a.tgz', 'git+https://example.com/a.git', 'file:../a']
    for (const spec of bad) {
      it(`fails on ${spec}`, () => {
        const root = fixture()
        write(root, 'packages/sdk/package.json', { name: '@sartham/sdk', version: '1.0.0', license: 'MIT', dependencies: { left: spec } })
        const r = run(root)
        assert.equal(r.code, 1, r.out)
        assert.match(r.out, /\[(CARET_RANGE|INVALID_WORKSPACE_DEP)\]/)
      })
    }

    it('accepts workspace:* on a discovered workspace package', () => {
      assert.equal(run(fixture()).code, 0)
    })

    it('fails workspace:* on an unknown package', () => {
      const root = fixture()
      write(root, 'apps/cms/package.json', { name: 'cms', version: '1.0.0', license: 'MIT', dependencies: { ghost: 'workspace:*' } })
      const r = run(root)
      assert.equal(r.code, 1, r.out)
      assert.match(r.out, /\[INVALID_WORKSPACE_DEP\]/)
    })
  })

  describe('licenses', () => {
    it('passes MIT OR Apache-2.0 and MIT AND ISC', () => {
      const root = fixture()
      write(root, 'node_modules/a/package.json', { name: 'a', version: '1.0.0', license: 'MIT OR Apache-2.0' })
      write(root, 'node_modules/b/package.json', { name: 'b', version: '1.0.0', license: '(MIT AND ISC)' })
      assert.equal(run(root).code, 0)
    })

    const badLicenses: Array<[string, string | undefined]> = [
      ['missing', undefined],
      ['empty', ''],
      ['UNLICENSED', 'UNLICENSED'],
      ['unknown', 'Made-Up-1.0'],
      ['GPL-3.0', 'GPL-3.0'],
      ['AGPL-3.0', 'AGPL-3.0'],
      ['LGPL-3.0', 'LGPL-3.0'],
      ['SSPL-1.0', 'SSPL-1.0'],
    ]
    for (const [label, license] of badLicenses) {
      const manifest = (name: string): object => ({ name, version: '1.0.0', ...(license === undefined ? {} : { license }) })

      it(`fails ${label} in a direct manifest`, () => {
        const root = fixture()
        // First-party manifests may be AGPL-3.0 (see 'first-party AGPL-3.0'); a starter may not.
        if (license === 'AGPL-3.0') write(root, 'starters/theme-x/package.json', manifest('theme-x'))
        else write(root, 'packages/sdk/package.json', manifest('@sartham/sdk'))
        const r = run(root)
        assert.equal(r.code, 1, r.out)
        assert.match(r.out, /\[FORBIDDEN_LICENSE\]/)
      })

      it(`fails ${label} in a simulated node_modules package`, () => {
        const root = fixture()
        write(root, 'node_modules/dep/package.json', manifest('dep'))
        const r = run(root)
        assert.equal(r.code, 1, r.out)
        assert.match(r.out, /\[FORBIDDEN_LICENSE\]/)
      })

      if (license !== undefined) {
        it(`fails ${label} in a simulated pnpm-lock.yaml entry`, () => {
          const root = fixture()
          write(
            root,
            'pnpm-lock.yaml',
            `lockfileVersion: '9.0'\n\npackages:\n\n  dep@1.0.0:\n    resolution: {integrity: sha512-x}\n    license: '${license}'\n`,
          )
          const r = run(root)
          assert.equal(r.code, 1, r.out)
          assert.match(r.out, /\[FORBIDDEN_LICENSE\]/)
        })
      }
    }
  })

  describe('reviewed license exceptions', () => {
    it('allows a listed package only with its recorded license', () => {
      const root = fixture()
      write(root, 'node_modules/lightningcss/package.json', { name: 'lightningcss', version: '1.0.0', license: 'MPL-2.0' })
      write(root, 'node_modules/@getbrevo/brevo/package.json', { name: '@getbrevo/brevo', version: '1.0.0' })
      assert.equal(run(root).code, 0)
    })

    it('fails a listed package when its license changes', () => {
      const root = fixture()
      write(root, 'node_modules/lightningcss/package.json', { name: 'lightningcss', version: '1.0.0', license: 'GPL-3.0' })
      assert.equal(run(root).code, 1)
    })

    it('fails an unlisted package with the same license', () => {
      const root = fixture()
      write(root, 'node_modules/other/package.json', { name: 'other', version: '1.0.0', license: 'MPL-2.0' })
      assert.equal(run(root).code, 1)
    })
  })

  describe('first-party AGPL-3.0', () => {
    it('allows AGPL-3.0 on the root, apps and packages manifests', () => {
      const root = fixture()
      write(root, 'package.json', { name: 'root', version: '1.0.0', license: 'AGPL-3.0', devDependencies: { typescript: '5.7.2' } })
      write(root, 'apps/cms/package.json', { name: 'cms', version: '1.0.0', license: 'AGPL-3.0', dependencies: { '@sartham/sdk': 'workspace:*' } })
      assert.equal(run(root).code, 0)
    })

    it('rejects AGPL-3.0 on a starter manifest', () => {
      const root = fixture()
      write(root, 'starters/theme-x/package.json', { name: 'theme-x', version: '1.0.0', license: 'AGPL-3.0' })
      assert.equal(run(root).code, 1)
    })

    it('rejects AGPL-3.0 and GPL-3.0 on an installed third-party package', () => {
      for (const license of ['AGPL-3.0', 'GPL-3.0']) {
        const root = fixture()
        write(root, 'node_modules/dep/package.json', { name: 'dep', version: '1.0.0', license })
        assert.equal(run(root).code, 1)
      }
    })
  })

  describe('forbidden imports', () => {
    const forbidden: Array<[string, string]> = [
      ['@mastra/core/workflows/ee', 'FORBIDDEN_IMPORT'],
      ['@mastra/rag/ee', 'FORBIDDEN_IMPORT'],
      ['@payloadcms/plugin-enterprise', 'FORBIDDEN_IMPORT'],
      ['framer-motion', 'HEAVY_ANIMATION'],
      ['lottie-web', 'HEAVY_ANIMATION'],
      ['three', 'HEAVY_ANIMATION'],
    ]
    for (const [pkg, code] of forbidden) {
      it(`fails an import of ${pkg}`, () => {
        const root = fixture()
        write(root, 'apps/cms/src/a.ts', `import x from '${pkg}'\nexport default x\n`)
        const r = run(root)
        assert.equal(r.code, 1, r.out)
        assert.ok(r.out.includes(`[${code}]`), r.out)
      })
    }

    it('ignores imports inside tests, node_modules and test files', () => {
      const root = fixture()
      write(root, 'apps/cms/tests/a.ts', `import x from 'three'\n`)
      write(root, 'apps/cms/src/a.test.ts', `import x from 'three'\n`)
      write(root, 'apps/cms/src/a.spec.ts', `import x from 'three'\n`)
      assert.equal(run(root).code, 0)
    })
  })

  describe('build tools in apps/cms dependencies', () => {
    for (const tool of ['esbuild', 'tsx', 'tailwindcss-cli', '@tailwindcss/cli', 'webpack', 'vite', 'rollup']) {
      it(`fails ${tool}`, () => {
        const root = fixture()
        write(root, 'apps/cms/package.json', { name: 'cms', version: '1.0.0', license: 'MIT', dependencies: { [tool]: '1.0.0' } })
        const r = run(root)
        assert.equal(r.code, 1, r.out)
        assert.match(r.out, /\[BUILD_TOOL_IN_RUNTIME\]/)
      })
    }

    it('allows the same tools in devDependencies', () => {
      const root = fixture()
      write(root, 'apps/cms/package.json', { name: 'cms', version: '1.0.0', license: 'MIT', devDependencies: { esbuild: '0.25.12' } })
      assert.equal(run(root).code, 0)
    })
  })

  describe('SPDX evaluation (property style)', () => {
    type Node = { kind: 'id'; id: string; ok: boolean } | { kind: 'op'; op: 'AND' | 'OR'; l: Node; r: Node }
    const allowed = ['MIT', 'Apache-2.0', 'ISC', 'BSD-3-Clause']
    const denied = ['GPL-3.0', 'AGPL-3.0', 'SSPL-1.0', 'UNLICENSED']

    let seed = 42
    const rand = (): number => {
      seed = (seed * 1664525 + 1013904223) % 4294967296
      return seed / 4294967296
    }
    const gen = (depth: number): Node => {
      if (depth === 0 || rand() < 0.3) {
        const ok = rand() < 0.5
        const pool = ok ? allowed : denied
        return { kind: 'id', id: pool[Math.floor(rand() * pool.length)]!, ok }
      }
      return { kind: 'op', op: rand() < 0.5 ? 'AND' : 'OR', l: gen(depth - 1), r: gen(depth - 1) }
    }
    const str = (n: Node): string => (n.kind === 'id' ? n.id : `(${str(n.l)} ${n.op} ${str(n.r)})`)
    const truth = (n: Node): boolean => (n.kind === 'id' ? n.ok : n.op === 'AND' ? truth(n.l) && truth(n.r) : truth(n.l) || truth(n.r))

    it('matches boolean semantics for 300 generated expressions', () => {
      for (let i = 0; i < 300; i++) {
        const tree = gen(4)
        const expr = str(tree)
        assert.equal(evaluateSpdx(expr), truth(tree), expr)
      }
    })

    it('gives AND higher precedence than OR without parentheses', () => {
      assert.equal(evaluateSpdx('MIT OR GPL-3.0 AND GPL-3.0'), true)
      assert.equal(evaluateSpdx('GPL-3.0 AND MIT OR GPL-3.0'), false)
    })

    it('fails closed on malformed expressions', () => {
      for (const expr of ['', 'MIT AND', '(MIT', 'MIT OR OR ISC', 'MIT ISC']) assert.equal(evaluateSpdx(expr), false, expr)
    })
  })
})
