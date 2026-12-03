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
  it('admin page exists and default-exports a component', () => {
    expect(existsSync(adminPage)).toBe(true);
    expect(readFileSync(adminPage, 'utf8')).toMatch(/export default/);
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

  it('keeps (frontend) free of @payloadcms imports and CSS', () => {
    for (const file of walk(frontendDir)) {
      const src = readFileSync(file, 'utf8');
      expect(src, file).not.toMatch(/@payloadcms\//);
      // Only the frontend-only sibling stylesheet is allowed (M2A req. 10).
      const withoutAllowed = src.replace(/^import '\.\/globals\.css';\s*$/m, '');
      expect(withoutAllowed, file).not.toMatch(/\.css['"]/);
      expect(src, file).not.toMatch(/custom\.css|\(payload\)\//);
    }
  });
});
