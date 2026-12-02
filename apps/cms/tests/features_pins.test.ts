import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const read = (rel: string): Record<string, any> =>
  JSON.parse(fs.readFileSync(path.resolve(__dirname, rel), 'utf8'));

const cms = read('../package.json');
const sdk = read('../../../packages/sdk/package.json');

const MAPS = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'] as const;
const FLOATING = /(^|\s)(\^|~|\*|latest|next|canary)|^[\^~*]|^(latest|next|canary)$/;
const EXACT_SEMVER = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/;

describe('V1-M3 exact pins', () => {
  it.each([
    ['@payloadcms/plugin-seo', '3.94.2'],
    ['@payloadcms/plugin-form-builder', '3.94.2'],
    ['@getbrevo/brevo', '6.2.0'],
    ['resend', '6.41.0'],
  ])('pins %s to %s', (name, version) => {
    expect(cms.dependencies[name]).toBe(version);
  });

  it('pins nodemailer and @types/nodemailer to non-empty exact semver', () => {
    expect(cms.dependencies.nodemailer).toMatch(EXACT_SEMVER);
    expect(cms.devDependencies['@types/nodemailer']).toMatch(EXACT_SEMVER);
  });

  it('has no stripe dependency (Mandate 6)', () => {
    for (const manifest of [cms, sdk]) {
      for (const map of MAPS) expect(Object.keys(manifest[map] ?? {})).not.toContain('stripe');
    }
  });

  it('has no floating ranges in any dependency map', () => {
    for (const manifest of [cms, sdk]) {
      for (const map of MAPS) {
        for (const [name, range] of Object.entries<string>(manifest[map] ?? {})) {
          if (range === 'workspace:*' && name.startsWith('@')) continue;
          expect(range, `${manifest.name}:${map}:${name}`).not.toMatch(FLOATING);
        }
      }
    }
  });

  it('exports the SDK features subpath', () => {
    expect(sdk.exports['./features/*']).toBe('./src/features/*.ts');
  });
});
