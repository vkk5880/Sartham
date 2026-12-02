import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import nextConfig from '../next.config';

const WORKSPACE_ROOT = path.resolve(__dirname, '../../..');

describe('next.config', () => {
  it('uses standalone output', () => {
    expect(nextConfig.output).toBe('standalone');
  });

  it('roots file tracing at the workspace root', () => {
    expect(path.resolve(nextConfig.outputFileTracingRoot as string)).toBe(WORKSPACE_ROOT);
  });

  it('excludes Zone 3 data, starters and spikes from tracing', () => {
    const excludes = nextConfig.outputFileTracingExcludes?.['*'] ?? [];
    expect(excludes).toEqual(
      expect.arrayContaining(['../../data/**/*', '../../starters/**/*', '../../spikes/**/*']),
    );
  });

  it('limits Server Action bodies to 2mb', () => {
    const serverActions = nextConfig.experimental?.serverActions;
    expect(serverActions && typeof serverActions === 'object' && serverActions.bodySizeLimit).toBe('2mb');
  });

  it('keeps apps/cms/package.json free of ^, ~ and @latest', () => {
    const pkg = JSON.parse(
      fs.readFileSync(path.join(WORKSPACE_ROOT, 'apps/cms/package.json'), 'utf8'),
    ) as Record<string, Record<string, string>>;
    for (const section of ['dependencies', 'devDependencies']) {
      for (const [name, range] of Object.entries(pkg[section] ?? {})) {
        expect(range, `${section}.${name}`).not.toMatch(/^[\^~]|latest/);
      }
    }
  });
});
