import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const cmsRoot = path.resolve(__dirname, '..');
const sdkRoot = path.resolve(cmsRoot, '..', '..', 'packages', 'sdk');

type Manifest = {
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  exports?: Record<string, string>;
};

const readJson = (file: string): Manifest => JSON.parse(fs.readFileSync(file, 'utf8')) as Manifest;
const cms = readJson(path.join(cmsRoot, 'package.json'));
const sdk = readJson(path.join(sdkRoot, 'package.json'));
const allCms = { ...cms.dependencies, ...cms.devDependencies };
const EXACT = /^(?:npm:@?[^@]+@)?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

describe('V1-M4 dependency pins', () => {
  it.each([
    ['archiver', '8.0.0'],
    ['@aws-sdk/client-s3', '3.1183.0'],
    ['@aws-sdk/lib-storage', '3.1183.0'],
    ['@types/archiver', '8.0.0'],
  ])('%s is exactly pinned to %s', (name, version) => {
    expect(allCms[name]).toBe(version);
    expect(allCms[name]).toMatch(EXACT);
  });

  it.each([
    ['cms', allCms],
    ['sdk', { ...sdk.dependencies, ...sdk.devDependencies }],
  ])('no external package in %s uses a range prefix or tag', (_label, deps) => {
    for (const [name, spec] of Object.entries(deps)) {
      if (spec === 'workspace:*') continue;
      expect(spec, name).toMatch(EXACT);
      expect(spec, name).not.toMatch(/^[\^~*]|latest|next|canary/);
    }
  });

  it('keeps workspace deps for @sartham/sdk and @cms/sandbox', () => {
    expect(cms.dependencies?.['@sartham/sdk']).toBe('workspace:*');
    expect(cms.dependencies?.['@cms/sandbox']).toBe('workspace:*');
  });

  it('declares no banned animation or dnd dependency', () => {
    for (const banned of ['framer-motion', 'motion', 'dnd-kit', '@dnd-kit/core', 'react-beautiful-dnd', 'lottie-web']) {
      expect(allCms[banned], banned).toBeUndefined();
    }
  });

  it('exposes the SDK schemas and backups subpaths without dropping older exports', () => {
    expect(sdk.exports?.['./schemas/*']).toBe('./src/schemas/*.ts');
    expect(sdk.exports?.['./backups/*']).toBe('./src/backups/*.ts');
    expect(sdk.exports?.['.']).toBeDefined();
    expect(sdk.exports?.['./themes']).toBeDefined();
    expect(sdk.exports?.['./features/*']).toBeDefined();
  });
});
