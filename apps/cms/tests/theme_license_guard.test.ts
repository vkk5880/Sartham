import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, it } from 'vitest'

import { cn } from '@/lib/utils'

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(here, '../../..')
const script = join(repoRoot, 'scripts', 'check-theme-licenses.ts')
const created: string[] = []

function write(root: string, rel: string, body: string | object): void {
  const file = join(root, rel)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, typeof body === 'string' ? body : JSON.stringify(body, null, 2))
}

type Overrides = {
  root?: Record<string, unknown>
  cms?: Record<string, unknown>
  files?: Record<string, string>
}

function fixture(o: Overrides = {}): string {
  const root = mkdtempSync(join(tmpdir(), 'guard-'))
  created.push(root)
  write(root, 'package.json', {
    name: 'root',
    version: '1.0.0',
    license: 'MIT',
    devDependencies: { typescript: '5.7.2' },
    ...o.root,
  })
  write(root, 'apps/cms/package.json', {
    name: 'cms',
    version: '1.0.0',
    license: 'MIT',
    dependencies: { '@sartham/sdk': 'workspace:*', zod: '4.6.7' },
    ...o.cms,
  })
  write(root, 'packages/sdk/package.json', { name: '@sartham/sdk', version: '1.0.0', license: 'MIT' })
  for (const [rel, body] of Object.entries(o.files ?? {})) write(root, rel, body)
  return root
}

function run(root: string): number | null {
  return spawnSync(process.execPath, ['--import', 'tsx', script], {
    cwd: repoRoot,
    env: { ...process.env, TEST_SCAN_DIR: root },
    encoding: 'utf8',
  }).status
}

afterAll(() => {
  for (const dir of created) rmSync(dir, { recursive: true, force: true })
})

describe('cn()', () => {
  it('merges conflicting Tailwind utilities and drops falsy inputs', () => {
    expect(cn('px-2 py-1', 'px-4', false && 'hidden')).toBe('py-1 px-4')
  })
})

describe('check-theme-licenses guard (spawned with TEST_SCAN_DIR)', () => {
  it('exits 0 on a clean fixture with exact MIT pins', () => {
    expect(run(fixture())).toBe(0)
  })

  it('exits 0 when esbuild is only in devDependencies', () => {
    expect(run(fixture({ cms: { devDependencies: { esbuild: '0.28.2' } } }))).toBe(0)
  })

  const rejected: Array<[string, Overrides]> = [
    ['"foo": "latest"', { root: { dependencies: { foo: 'latest' } } }],
    ['"bar": "canary"', { root: { dependencies: { bar: 'canary' } } }],
    ['"baz": "next"', { root: { dependencies: { baz: 'next' } } }],
    ['shadcn@latest script', { root: { scripts: { init: 'pnpm dlx shadcn@latest init' } } }],
    ['@next script', { root: { scripts: { init: 'pnpm dlx thing@next run' } } }],
    ['@canary in source', { files: { 'apps/cms/src/run.ts': "const c = 'npx thing@canary init'\n" } }],
    ['motion 12.0.0', { root: { dependencies: { motion: '12.0.0' } } }],
    ['framer-motion 12.0.0', { root: { dependencies: { 'framer-motion': '12.0.0' } } }],
    ['GPL-3.0 license', { root: { license: 'GPL-3.0' } }],
    ['esbuild in apps/cms dependencies', { cms: { dependencies: { esbuild: '0.28.2' } } }],
    ['@tailark-oss/quartz import', { files: { 'apps/cms/src/example.ts': "import q from '@tailark-oss/quartz'\nexport default q\n" } }],
    ['coss-ui import', { files: { 'apps/cms/src/example.ts': "import q from 'coss-ui'\nexport default q\n" } }],
    ['@mastra/*/ee import', { files: { 'apps/cms/src/example.ts': "import q from '@mastra/core/ee'\nexport default q\n" } }],
    ['@payloadcms/*-enterprise import', { files: { 'apps/cms/src/example.ts': "import q from '@payloadcms/plugin-enterprise'\nexport default q\n" } }],
    ['motion in node_modules', { files: { 'node_modules/motion/package.json': JSON.stringify({ name: 'motion', version: '12.0.0', license: 'MIT' }) } }],
    ['motion in pnpm-lock.yaml', { files: { 'pnpm-lock.yaml': "packages:\n\n  motion@12.0.0:\n    resolution: {integrity: x}\n" } }],
  ]
  for (const [label, o] of rejected) {
    it(`exits 1 for ${label}`, () => {
      expect(run(fixture(o))).toBe(1)
    })
  }

  it('ignores @latest inside tests, test files and declaration files', () => {
    const files = {
      'apps/cms/tests/a.ts': "const s = 'shadcn@latest'\n",
      'apps/cms/src/a.test.ts': "const s = 'shadcn@latest'\n",
      'apps/cms/src/a.spec.ts': "const s = 'shadcn@latest'\n",
      'apps/cms/src/a.d.ts': "declare const s: 'shadcn@latest'\n",
    }
    expect(run(fixture({ files }))).toBe(0)
  })
})
