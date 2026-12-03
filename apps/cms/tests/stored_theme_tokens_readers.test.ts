import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseStoredThemeTokens, ThemeTokensPayloadSchema } from '@sartham/sdk/themes';
import { THEME_PRESETS, DEFAULT_THEME_PRESET_ID } from '@/lib/themes/presets';

const src = (rel: string) => readFileSync(path.resolve(__dirname, '../src', rel), 'utf8');

/** Every server path that reads the `theme-tokens` global and renders its tokens. */
const READERS = [
  'app/(frontend)/layout.tsx',
  'app/(frontend-preview)/__preview/layout.tsx',
  'app/(payload)/admin/custom/theme-customizer/page.tsx',
  'features/puck/plugin.ts',
];

describe('stored theme-tokens readers', () => {
  it('a stored global document fails the strict schema but parses with parseStoredThemeTokens', () => {
    const stored = {
      ...THEME_PRESETS[DEFAULT_THEME_PRESET_ID],
      activeThemeVersion: '1.0.0',
      activeThemeRevision: '',
      approvedThemeBundles: [],
    };
    expect(ThemeTokensPayloadSchema.safeParse(stored).success).toBe(false);
    expect(parseStoredThemeTokens(stored)?.presetId).toBe(THEME_PRESETS[DEFAULT_THEME_PRESET_ID].presetId);
  });

  it.each(READERS)('%s parses the stored document with parseStoredThemeTokens, not the strict schema', (file) => {
    const code = src(file);
    expect(code).toMatch(/parseStoredThemeTokens\(/);
    expect(code).not.toMatch(/ThemeTokensPayloadSchema\.safeParse\(/);
  });
});
