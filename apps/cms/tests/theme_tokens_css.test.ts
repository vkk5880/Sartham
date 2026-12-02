// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { buildThemeModeInitScript } from '@/components/ThemeModeScript';

const root = resolve(__dirname, '..');
const layoutSrc = readFileSync(resolve(root, 'src/app/(frontend)/layout.tsx'), 'utf8');
const scriptSrc = readFileSync(resolve(root, 'src/components/ThemeModeScript.tsx'), 'utf8');

function run(scheme: Parameters<typeof buildThemeModeInitScript>[0]) {
  new Function(buildThemeModeInitScript(scheme))();
}

describe('cache purity (source scan)', () => {
  for (const [name, src] of [['layout', layoutSrc], ['ThemeModeScript', scriptSrc]] as const) {
    it(`${name} has no request-bound or admin references`, () => {
      for (const banned of ['cookies', 'headers', 'draftMode', 'document.cookie', 'AdminFrontendDock', 'ThemePreviewListener']) {
        expect(src, banned).not.toContain(banned);
      }
    });
  }

  // 2C.7.4 adds the import map; it must come only from the serializer, never as an inline literal.
  it('layout emits the token style tag and semantic body classes, with the import map from the serializer only', () => {
    expect(layoutSrc).toContain('id="cms-theme-tokens"');
    expect(layoutSrc).toContain('bg-background text-foreground');
    expect(layoutSrc).toContain("import './globals.css'");
    expect(layoutSrc).toContain('serializeThemeImportMap()');
    expect(layoutSrc.match(/type="importmap"/g)?.length ?? 0).toBe(1);
  });
});

describe('ThemeModeScript inline script', () => {
  beforeEach(() => {
    localStorage.clear();
    document.documentElement.classList.remove('dark');
    document.cookie.split(';').forEach((c) => {
      document.cookie = `${c.split('=')[0]}=; expires=Thu, 01 Jan 1970 00:00:00 GMT`;
    });
  });

  it('empty storage with defaultScheme dark adds .dark', () => {
    run('dark');
    expect(document.documentElement.classList.contains('dark')).toBe(true);
  });

  it('stored dark wins over defaultScheme light and writes no cookie', () => {
    localStorage.setItem('cms-theme-mode', 'dark');
    run('light');
    expect(document.documentElement.classList.contains('dark')).toBe(true);
    expect(document.cookie).toBe('');
  });

  it('stored light wins over defaultScheme dark', () => {
    localStorage.setItem('cms-theme-mode', 'light');
    document.documentElement.classList.add('dark');
    run('dark');
    expect(document.documentElement.classList.contains('dark')).toBe(false);
  });

  it('whitelists defaultScheme so untrusted strings never enter the script', () => {
    const script = buildThemeModeInitScript("x';alert(1);//" as never);
    expect(script).not.toContain('alert');
    expect(script).toContain("'auto'");
  });
});
