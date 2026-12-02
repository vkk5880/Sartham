import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const appDir = path.resolve(__dirname, '../src/app');
const adminPage = path.join(appDir, '(payload)/admin/[[...segments]]/page.tsx');
const apiRoute = path.join(appDir, '(payload)/api/[...slug]/route.ts');
const payloadLayout = path.join(appDir, '(payload)/layout.tsx');
const frontendDir = path.join(appDir, '(frontend)');

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const full = path.join(dir, entry);
    return statSync(full).isDirectory() ? walk(full) : [full];
  });
}

describe('(payload) route group scaffold', () => {
  it('admin page exists, default-exports a component and does not import importMap.js', async () => {
    expect(existsSync(adminPage)).toBe(true);
    const src = readFileSync(adminPage, 'utf8');
    expect(src).toMatch(/export default/);
    expect(src).not.toMatch(/importMap/);
    const mod = await import('@/app/(payload)/admin/[[...segments]]/page');
    expect(typeof mod.default).toBe('function');
  });

  it('API route exports all six verbs delegated through @payloadcms/next/routes', async () => {
    expect(existsSync(apiRoute)).toBe(true);
    const src = readFileSync(apiRoute, 'utf8');
    expect(src).toMatch(/from '@payloadcms\/next\/routes'/);
    for (const verb of ['GET', 'POST', 'PATCH', 'PUT', 'DELETE', 'OPTIONS']) {
      expect(src).toMatch(new RegExp(`export const ${verb}\\s*=\\s*REST_${verb}\\(`));
    }
    const mod = await import('@/app/(payload)/api/[...slug]/route');
    for (const verb of ['GET', 'POST', 'PATCH', 'PUT', 'DELETE', 'OPTIONS'] as const) {
      expect(typeof mod[verb]).toBe('function');
    }
  });

  it('does not wire (payload)/layout.tsx to a missing import map', () => {
    if (existsSync(payloadLayout)) {
      expect(readFileSync(payloadLayout, 'utf8')).not.toMatch(/importMap/);
    }
    expect(existsSync(path.join(appDir, '(payload)/admin/importMap.js'))).toBe(false);
  });

  it('keeps (frontend) free of @payloadcms imports and CSS', () => {
    for (const file of walk(frontendDir)) {
      const src = readFileSync(file, 'utf8');
      expect(src, file).not.toMatch(/@payloadcms\//);
      expect(src, file).not.toMatch(/\.css['"]/);
    }
  });
});
