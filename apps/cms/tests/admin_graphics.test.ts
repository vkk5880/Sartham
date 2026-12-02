import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import { AdminIcon, AdminLogo, type AdminGraphicsProps } from '@/components/admin-shell/AdminGraphics';

const serverProps = { payload: { secret: 'x' }, i18n: {}, user: { id: 1 }, permissions: {} };
const SOURCE = readFileSync(resolve(__dirname, '../src/components/admin-shell/AdminGraphics.tsx'), 'utf8');

describe('AdminLogo', () => {
  const html = renderToStaticMarkup(createElement<AdminGraphicsProps>(AdminLogo, { ...serverProps, className: 'extra' }));

  it('renders the wordmark and a 28px decorative svg inside .cms-admin-surface', () => {
    expect(html).toContain('cms-admin-surface');
    expect(html).toContain('extra');
    expect(html).toContain('Sartham');
    expect(html).toMatch(/<svg[^>]*aria-hidden="true"[^>]*focusable="false"/);
    expect(html).toContain('width="28"');
    expect(html).toContain('height="28"');
  });

  it('does not leak ServerProps onto DOM nodes', () => {
    for (const name of ['payload', 'i18n', 'user', 'permissions', 'secret']) {
      expect(html).not.toContain(name);
    }
  });

  it('renders with no props', () => {
    expect(renderToStaticMarkup(createElement(AdminLogo))).toContain('Sartham');
  });
});

describe('AdminIcon', () => {
  const html = renderToStaticMarkup(createElement<AdminGraphicsProps>(AdminIcon, serverProps));

  it('has role=img, aria-label, title and an sr-only label on the wrapper', () => {
    expect(html).toMatch(/^<span[^>]*role="img"/);
    expect(html).toContain('aria-label="Sartham Admin"');
    expect(html).toContain('title="Sartham Admin"');
    expect(html).toContain('cms-admin-surface');
    expect(html).toContain('<span class="sr-only">Sartham Admin</span>');
  });

  it('renders a 24px aria-hidden svg and leaks no ServerProps', () => {
    expect(html).toMatch(/<svg[^>]*aria-hidden="true"[^>]*focusable="false"/);
    expect(html).toContain('width="24"');
    for (const name of ['payload', 'i18n', 'user', 'permissions']) {
      expect(html).not.toContain(name);
    }
  });
});

describe('token-only styling', () => {
  const markup = [AdminLogo, AdminIcon].map((c) => renderToStaticMarkup(createElement(c))).join('');

  it('uses only currentColor or var(--admin-*) for fill and stroke', () => {
    const paints = [...markup.matchAll(/\b(?:fill|stroke)="([^"]*)"/g)].map((m) => m[1]);
    expect(paints.length).toBeGreaterThan(0);
    for (const value of paints) {
      expect(value === 'none' || value === 'currentColor' || /^var\(--admin-[a-z-]+(, ?currentColor)?\)$/.test(value)).toBe(true);
    }
  });

  it('has no hex, rgb or hsl literals in markup or source', () => {
    for (const text of [markup, SOURCE]) {
      expect(text).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
      expect(text).not.toMatch(/\b(?:rgba?|hsla?)\(/);
    }
  });

  it('uses no img, external URL or animation library', () => {
    expect(markup).not.toMatch(/<img|https?:\/\/(?!www\.w3\.org)/);
    expect(SOURCE).not.toMatch(/framer-motion|from 'motion|lottie-web|<img/);
  });
});
