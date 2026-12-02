import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { getBasePayloadConfig, resolvePayloadSecret } from '@/payload.config';

const pkg = JSON.parse(
  fs.readFileSync(path.resolve(__dirname, '../package.json'), 'utf8'),
) as { dependencies: Record<string, string>; devDependencies: Record<string, string> };

const saved = { secret: process.env.PAYLOAD_SECRET, nodeEnv: process.env.NODE_ENV };

function setNodeEnv(value: string): void {
  (process.env as Record<string, string>).NODE_ENV = value;
}

beforeEach(() => {
  delete process.env.PAYLOAD_SECRET;
  setNodeEnv('test');
});

afterEach(() => {
  if (saved.secret === undefined) delete process.env.PAYLOAD_SECRET;
  else process.env.PAYLOAD_SECRET = saved.secret;
  setNodeEnv(saved.nodeEnv ?? 'test');
});

describe('apps/cms/package.json pins', () => {
  it('pins the core stack exactly', () => {
    expect(pkg.dependencies).toMatchObject({
      payload: '3.94.2',
      '@payloadcms/next': '3.94.2',
      '@payloadcms/ui': '3.94.2',
      '@payloadcms/richtext-lexical': '3.94.2',
      next: '16.4.6',
      react: '19.3.1',
      'react-dom': '19.3.1',
      tailwindcss: '4.3.5',
      zod: '4.6.7',
      '@sartham/sdk': 'workspace:*',
    });
    expect(pkg.devDependencies).toMatchObject({
      typescript: 'npm:@typescript/typescript6@6.0.2',
      '@typescript/native': 'npm:typescript@7.0.2',
      vitest: '5.1.2',
      '@types/react': '19.3.3',
      '@types/react-dom': '19.3.0',
      '@types/node': '26.6.11',
    });
  });

  it('has no ^, ~ or latest ranges', () => {
    for (const section of [pkg.dependencies, pkg.devDependencies]) {
      for (const [name, range] of Object.entries(section)) {
        expect(range, name).not.toMatch(/^[\^~]|latest/);
      }
    }
  });
});

describe('resolvePayloadSecret', () => {
  it.each([undefined, '', '   ', 'x'.repeat(31)])('throws in production for %j', (value) => {
    setNodeEnv('production');
    if (value === undefined) delete process.env.PAYLOAD_SECRET;
    else process.env.PAYLOAD_SECRET = value;
    expect(() => resolvePayloadSecret()).toThrow(/PAYLOAD_SECRET/);
  });

  it('returns the trimmed secret in production at 32+ characters', () => {
    setNodeEnv('production');
    process.env.PAYLOAD_SECRET = `  ${'s'.repeat(32)}  `;
    expect(resolvePayloadSecret()).toBe('s'.repeat(32));
  });

  it.each(['test', 'development'])('returns a deterministic fallback in %s when unset', (env) => {
    setNodeEnv(env);
    const first = resolvePayloadSecret();
    expect(first.length).toBeGreaterThanOrEqual(32);
    expect(resolvePayloadSecret()).toBe(first);
  });

  it.each(['test', 'development'])('rejects a short non-empty secret in %s', (env) => {
    setNodeEnv(env);
    process.env.PAYLOAD_SECRET = 'short-secret';
    expect(() => resolvePayloadSecret()).toThrow(/PAYLOAD_SECRET/);
  });
});

describe('getBasePayloadConfig', () => {
  it('returns editor, secret and typescript.outputFile without building', () => {
    process.env.PAYLOAD_SECRET = 'k'.repeat(40);
    const config = getBasePayloadConfig();
    expect(config.editor).toBeDefined();
    expect(config.secret).toBe('k'.repeat(40));
    expect(path.basename(config.typescript?.outputFile ?? '')).toBe('payload-types.ts');
  });

  it('resolves the secret lazily, not on import', () => {
    setNodeEnv('production');
    expect(() => getBasePayloadConfig()).toThrow(/PAYLOAD_SECRET/);
  });
});
