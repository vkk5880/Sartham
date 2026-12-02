import { describe, expect, it } from 'vitest';
import { ThemeTokensPayloadSchema } from '@sartham/sdk/themes';
import { isEditorOrAdmin } from '@/lib/auth/access';
import {
  DEFAULT_THEME_PRESET_ID,
  THEME_PRESETS,
  THEME_PRESET_IDS,
  THEME_PRESET_LIST,
  getThemePreset,
  isThemePresetId,
} from '@/lib/themes/presets';
import {
  ThemeTokens,
  purgeThemeTokensAfterChange,
  validateThemeTokensBeforeValidate,
} from '@/globals/ThemeTokens';

type HookArgs = Parameters<typeof validateThemeTokensBeforeValidate>[0];
const runBefore = (data: unknown, originalDoc?: unknown) =>
  validateThemeTokensBeforeValidate({ data, originalDoc, req: {} } as unknown as HookArgs) as Record<string, unknown>;

describe('theme presets', () => {
  it('ships the six named presets, each passing ThemeTokensPayloadSchema', () => {
    expect([...THEME_PRESET_IDS]).toEqual([
      'newsroom-classic',
      'midnight-ink',
      'editorial-serif',
      'minimal-saas',
      'warm-paper',
      'high-contrast',
    ]);
    expect(THEME_PRESET_LIST).toHaveLength(6);
    for (const id of THEME_PRESET_IDS) {
      const parsed = ThemeTokensPayloadSchema.parse(THEME_PRESETS[id]);
      expect(parsed.presetId).toBe(id);
      expect(Object.keys(parsed.lightTokens)).toHaveLength(19);
      expect(Object.keys(parsed.darkTokens)).toHaveLength(19);
      expect(parsed.customSettings).toEqual({});
    }
  });

  it('exposes helpers and returns copies', () => {
    expect(isThemePresetId('warm-paper')).toBe(true);
    expect(isThemePresetId('nope')).toBe(false);
    expect(DEFAULT_THEME_PRESET_ID).toBe('newsroom-classic');
    const copy = getThemePreset('midnight-ink');
    copy.radius = 1;
    expect(THEME_PRESETS['midnight-ink'].radius).toBe(0.5);
  });
});

describe('ThemeTokens global', () => {
  it('has the locked slug, access and fields', () => {
    expect(ThemeTokens.slug).toBe('theme-tokens');
    const access = ThemeTokens.access as { read: (a: unknown) => boolean; update: unknown };
    expect(access.read({ req: {} as never })).toBe(true);
    expect(access.update).toBe(isEditorOrAdmin);
    const names = ThemeTokens.fields.map((f) => ('name' in f ? f.name : ''));
    expect(names).toEqual(
      expect.arrayContaining(['activeThemeSlug', 'presetId', 'lightTokens', 'darkTokens', 'radius', 'typography', 'layoutSettings', 'customSettings']),
    );
    const custom = ThemeTokens.fields.find((f) => 'name' in f && f.name === 'customSettings');
    expect(custom).toMatchObject({ type: 'json', defaultValue: {} });
    expect(ThemeTokens.hooks?.beforeValidate).toHaveLength(1);
    expect(ThemeTokens.hooks?.afterChange).toHaveLength(1);
  });

  it('rejects style-breakout and prototype-pollution customSettings', () => {
    expect(() => runBefore({ customSettings: { bad: '</style><script>' } })).toThrow(/Invalid theme tokens/);
    const polluted = JSON.parse('{"__proto__":{"x":1}}');
    expect(() => runBefore({ customSettings: polluted })).toThrow(/forbidden key/);
    expect(() => runBefore({ customSettings: { nested: { a: 1 } } })).toThrow(/Invalid theme tokens/);
  });

  it('rejects malformed oklch and out-of-range radius', () => {
    expect(() => runBefore({ lightTokens: { primary: 'red' } })).toThrow(/Invalid theme tokens/);
    expect(() => runBefore({ radius: 5 })).toThrow(/Invalid theme tokens/);
  });

  it('fills defaults on partial updates', () => {
    const out = runBefore({ activeThemeSlug: 'shop' });
    expect(out.activeThemeSlug).toBe('shop');
    expect(out.presetId).toBe('newsroom-classic');
    expect(out.typography).toEqual(THEME_PRESETS['newsroom-classic'].typography);
    const single = runBefore({ customSettings: { accent: 'teal' } }, { presetId: 'warm-paper', typography: { headingFont: null } });
    expect(single.presetId).toBe('warm-paper');
    expect(single.customSettings).toEqual({ accent: 'teal' });
  });

  it('afterChange returns the document', async () => {
    const doc = { id: 1 };
    const result = await purgeThemeTokensAfterChange({ doc, req: {} } as never);
    expect(result).toBe(doc);
  });
});
