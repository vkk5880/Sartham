import { describe, expect, it } from 'vitest';
import { THEME_COLOR_TOKEN_KEYS, type ThemeTokensPayload } from '@sartham/sdk/themes';
import { ALLOWED_THEME_FONTS, getGoogleFontsHref, resolveAllowedFontStack } from '@/lib/themes/fontLoader';
import { compileThemeTokensCss } from '@/lib/themes/tokenCompiler';

type Manifest = NonNullable<Parameters<typeof compileThemeTokensCss>[1]>;

function colors(l: number) {
  return Object.fromEntries(THEME_COLOR_TOKEN_KEYS.map((k) => [k, `oklch(${l} 0.1 250)`])) as ThemeTokensPayload['lightTokens'];
}

function makeTokens(overrides: Record<string, unknown> = {}): ThemeTokensPayload {
  return {
    activeThemeSlug: 'editorial-newsroom',
    presetId: 'default',
    lightTokens: { ...colors(0.98), primary: 'oklch(0.5 0.2 260)' },
    darkTokens: colors(0.2),
    radius: 0.625,
    typography: { headingFont: 'Newsreader', bodyFont: 'Inter', typesetSize: 'base', typesetLeading: 'normal' },
    layoutSettings: {
      colorScheme: 'auto',
      navigationLayout: 'inline',
      feedLayout: 'magazine',
      postLayout: 'post-classic',
      layoutWidth: 'boxed',
      showReadingProgress: false,
    },
    ...overrides,
  } as ThemeTokensPayload;
}

const meta = { label: 'Setting' };
const manifest: Manifest = {
  accent: { type: 'oklch', ...meta, default: 'oklch(0.6 0.2 30)', darkDefault: 'oklch(0.7 0.2 30)', cssVar: '--brand-accent' },
  gap: { type: 'range', ...meta, min: 0, max: 10, unit: 'px', default: 4, cssVar: '--brand-gap' },
  font: { type: 'font', ...meta, default: 'Lora', cssVar: '--brand-font' },
  tone: { type: 'select', ...meta, options: ['soft', 'loud'], default: 'soft', cssVar: '--brand-tone' },
  tagline: { type: 'text', ...meta, default: 'Hello world', cssVar: '--brand-tagline' },
  flag: { type: 'boolean', ...meta, default: true, cssVar: '--brand-flag' },
};

function withCustom(custom: Record<string, unknown>): ThemeTokensPayload {
  return makeTokens({ customSettings: custom });
}

describe('compileThemeTokensCss', () => {
  it('emits canonical :root and .dark blocks', () => {
    const css = compileThemeTokensCss(makeTokens());
    expect(css.startsWith(':root{')).toBe(true);
    expect(css).toContain('.dark{');
    expect(css).toContain('--primary:oklch(0.5 0.2 260);');
    expect(css).toContain('--radius:0.625rem;');
    expect(css).toContain('--layout-max-width:72rem;');
    expect(css).not.toContain('<');
    expect(compileThemeTokensCss(makeTokens())).toBe(css);
  });

  it.each([
    ['boxed', '72rem'],
    ['wide', '90rem'],
    ['full', '100%'],
  ])('maps %s layout width to %s', (width, value) => {
    const tokens = makeTokens({
      layoutSettings: { ...makeTokens().layoutSettings, layoutWidth: width },
    });
    expect(compileThemeTokensCss(tokens)).toContain(`--layout-max-width:${value};`);
  });

  it('emits manifest custom settings with dark default and defaults', () => {
    const css = compileThemeTokensCss(makeTokens(), manifest);
    const [rootPart, darkPart] = css.split('.dark{');
    expect(rootPart).toContain('--brand-accent:oklch(0.6 0.2 30);');
    expect(rootPart).toContain('--brand-gap:4px;');
    expect(rootPart).toContain('--brand-font:');
    expect(rootPart).toContain('--brand-tone:soft;');
    expect(rootPart).toContain('--brand-tagline:Hello world;');
    expect(rootPart).toContain('--brand-flag:1;');
    expect(darkPart).toContain('--brand-accent:oklch(0.7 0.2 30);');
    expect(css).not.toContain('<');
  });

  it('lets tokens.customSettings override defaults', () => {
    const css = compileThemeTokensCss(
      withCustom({ gap: 7, tone: 'loud', flag: false, accent: 'oklch(0.4 0.1 10)', font: 'Inter', tagline: 'Hi' }),
      manifest,
    );
    expect(css).toContain('--brand-gap:7px;');
    expect(css).toContain('--brand-tone:loud;');
    expect(css).toContain('--brand-flag:0;');
    expect(css).toContain('--brand-accent:oklch(0.4 0.1 10);');
    expect(css).toContain('--brand-tagline:Hi;');
  });

  it.each(['px', 'rem', 'em', '%', 'vw', 'vh'])('accepts range unit %s', (unit) => {
    const m: Manifest = { gap: { type: 'range', ...meta, min: 0, max: 10, unit, default: 2, cssVar: '--brand-gap' } };
    expect(compileThemeTokensCss(makeTokens(), m)).toContain(`--brand-gap:2${unit};`);
  });

  it('clamps range values to bounds', () => {
    expect(compileThemeTokensCss(withCustom({ gap: 99 }), manifest)).toContain('--brand-gap:10px;');
    expect(compileThemeTokensCss(withCustom({ gap: -5 }), manifest)).toContain('--brand-gap:0px;');
  });

  it('rejects non-finite range values, bad units and non-finite bounds', () => {
    expect(() => compileThemeTokensCss(withCustom({ gap: Number.NaN }), manifest)).toThrow();
    expect(() => compileThemeTokensCss(withCustom({ gap: Infinity }), manifest)).toThrow();
    for (const unit of ['pt', 'calc(10px)']) {
      const m = { gap: { type: 'range', ...meta, min: 0, max: 10, unit, default: 2, cssVar: '--brand-gap' } } as Manifest;
      expect(() => compileThemeTokensCss(makeTokens(), m)).toThrow();
    }
    const bad = { gap: { type: 'range', ...meta, min: 0, max: Infinity, default: 2, cssVar: '--brand-gap' } } as Manifest;
    expect(() => compileThemeTokensCss(makeTokens(), bad)).toThrow();
  });

  it('rejects fonts outside the allowlist and select values outside options', () => {
    expect(() => compileThemeTokensCss(withCustom({ font: 'Comic Sans MS' }), manifest)).toThrow();
    expect(() => compileThemeTokensCss(withCustom({ tone: 'quiet' }), manifest)).toThrow();
    expect(() =>
      compileThemeTokensCss(makeTokens({ typography: { ...makeTokens().typography, headingFont: 'Comic Sans MS' } })),
    ).toThrow();
  });

  it.each(['--background', '--foreground', '--card', '--primary', '--ring', '--radius', '--layout-max-width', '--font-heading', '--font-sans', '--admin-primary', '--theme-override'])(
    'rejects reserved CSS variable %s',
    (cssVar) => {
      const m = { tone: { type: 'boolean', ...meta, default: true, cssVar } } as Manifest;
      expect(() => compileThemeTokensCss(makeTokens(), m)).toThrow();
    },
  );

  it.each(['__proto__', 'constructor', 'prototype'])('rejects prototype key %s', (key) => {
    const m = JSON.parse(`{"${key}":{"type":"boolean","label":"x","default":true,"cssVar":"--brand-x"}}`) as Manifest;
    expect(() => compileThemeTokensCss(makeTokens(), m)).toThrow();
    const custom = JSON.parse(`{"${key}":1}`) as Record<string, unknown>;
    expect(() => compileThemeTokensCss(withCustom(custom), manifest)).toThrow();
  });

  it.each(['url(x)', 'expression(1)', '@import x', 'a{b', 'a}b', 'a;b', 'a<b', '</style><script>alert(1)</script>'])(
    'rejects unsafe string %s everywhere',
    (bad) => {
      expect(() => compileThemeTokensCss(withCustom({ tagline: bad }), manifest)).toThrow();
      expect(() => compileThemeTokensCss(withCustom({ font: bad }), manifest)).toThrow();
      expect(() => compileThemeTokensCss(withCustom({ accent: bad }), manifest)).toThrow();
      expect(() =>
        compileThemeTokensCss(makeTokens({ typography: { ...makeTokens().typography, headingFont: bad } })),
      ).toThrow();
      expect(() => compileThemeTokensCss(makeTokens({ lightTokens: { ...colors(0.9), primary: bad } }))).toThrow();
    },
  );
});

describe('fontLoader', () => {
  it('exposes the nine allowlisted fonts', () => {
    expect(ALLOWED_THEME_FONTS).toHaveLength(9);
    expect(resolveAllowedFontStack('Inter')).toContain('Inter');
    expect(() => resolveAllowedFontStack('Evil; Font')).toThrow();
  });

  it('deduplicates and drops unsafe names', () => {
    const href = getGoogleFontsHref(['Newsreader', 'Inter', 'Newsreader', 'Bad;Font', 'http://evil.test/x.css']);
    expect(href).not.toBeNull();
    expect(href!.startsWith('https://fonts.googleapis.com/css2?')).toBe(true);
    expect(href!.match(/family=Newsreader/g)).toHaveLength(1);
    expect(href).toContain('family=Inter');
    expect(href).toContain('display=swap');
    expect(href).not.toContain('evil');
    expect(href).not.toContain('Bad');
    expect(getGoogleFontsHref(['x;y', 'http://a'])).toBeNull();
  });
});
