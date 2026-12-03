import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

const frontendDir = path.resolve(__dirname, '../src/app/(frontend)');
const files = ['layout.tsx', 'page.tsx'] as const;

function source(name: string): string {
  return readFileSync(path.join(frontendDir, name), 'utf8');
}

describe('(frontend) route group', () => {
  it.each(files)('%s exists', (name) => {
    expect(existsSync(path.join(frontendDir, name))).toBe(true);
  });

  it.each(files)('%s contains no request-scoped APIs', (name) => {
    const src = source(name);
    expect(src).not.toMatch(/\bcookies\s*\(/);
    expect(src).not.toMatch(/\bheaders\s*\(/);
    expect(src).not.toMatch(/\bdraftMode\s*\(/);
    expect(src).not.toMatch(/next\/headers/);
  });

  it.each(files)('%s has no @payloadcms import or CSS', (name) => {
    const src = source(name);
    expect(src).not.toMatch(/@payloadcms\//);
    // Only the frontend-only sibling stylesheet is allowed (M2A req. 10).
    const withoutAllowed = src.replace(/^import '\.\/globals\.css';\s*$/m, '');
    expect(withoutAllowed).not.toMatch(/\.css['"]/);
    expect(src).not.toMatch(/custom\.css|\(payload\)\//);
  });

  it.each(files)('%s has no mock or fixture data', (name) => {
    const src = source(name);
    expect(src).not.toMatch(/\b(mock|dummy|fixture|lorem)\b/i);
    expect(src).not.toMatch(/=\s*\[\s*\{/);
  });

  it('layout default-exports a component with static metadata and renders without request scope', async () => {
    const mod = await import('@/app/(frontend)/layout');
    expect(typeof mod.default).toBe('function');
    expect(mod.metadata).toBeTruthy();
    // The layout is an async server component: resolve it to an element, then render.
    const element = await (mod.default as unknown as (props: { children: unknown }) => Promise<React.ReactElement>)({
      children: createElement('main', null, 'child'),
    });
    const html = renderToStaticMarkup(element);
    expect(html).toContain('<html');
    expect(html).toContain('<body');
    expect(html).toContain('child');
  });

  it('page default-exports an async server component with generateMetadata (rendered in newsroom_home.test.tsx)', () => {
    const src = source('page.tsx');
    expect(src).toMatch(/export default async function HomePage/);
    expect(src).toMatch(/export async function generateMetadata/);
  });
});
