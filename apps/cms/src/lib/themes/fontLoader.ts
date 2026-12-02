import { sanitizeFontFamily } from '@sartham/sdk/themes';

/** The only fonts a theme may select. Anything else fails closed. */
export const ALLOWED_THEME_FONTS = [
  'Newsreader',
  'Inter',
  'Playfair Display',
  'Lora',
  'Source Sans 3',
  'JetBrains Mono',
  'Plus Jakarta Sans',
  'IBM Plex Serif',
  'System UI',
] as const;

export type AllowedThemeFont = (typeof ALLOWED_THEME_FONTS)[number];

const FONT_STACKS: Readonly<Record<AllowedThemeFont, string>> = {
  Newsreader: "'Newsreader', ui-serif, Georgia, serif",
  Inter: "'Inter', ui-sans-serif, system-ui, sans-serif",
  'Playfair Display': "'Playfair Display', ui-serif, Georgia, serif",
  Lora: "'Lora', ui-serif, Georgia, serif",
  'Source Sans 3': "'Source Sans 3', ui-sans-serif, system-ui, sans-serif",
  'JetBrains Mono': "'JetBrains Mono', ui-monospace, monospace",
  'Plus Jakarta Sans': "'Plus Jakarta Sans', ui-sans-serif, system-ui, sans-serif",
  'IBM Plex Serif': "'IBM Plex Serif', ui-serif, Georgia, serif",
  'System UI': "system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif",
};

/** Google Fonts axis per font. `null` means the font is not served by Google Fonts. */
const GOOGLE_AXES: Readonly<Record<AllowedThemeFont, string | null>> = {
  Newsreader: 'wght@400..700',
  Inter: 'wght@400..700',
  'Playfair Display': 'wght@400..700',
  Lora: 'wght@400..700',
  'Source Sans 3': 'wght@400..700',
  'JetBrains Mono': 'wght@400..700',
  'Plus Jakarta Sans': 'wght@400..700',
  'IBM Plex Serif': 'wght@400;700',
  'System UI': null,
};

function findAllowedFont(input: unknown): AllowedThemeFont | undefined {
  if (typeof input !== 'string') return undefined;
  const value = input.trim();
  for (const font of ALLOWED_THEME_FONTS) {
    if (value === font || value === FONT_STACKS[font]) return font;
  }
  return undefined;
}

/**
 * Resolves an allowlisted font name (or its exact canonical stack) to a safe CSS font stack.
 * Throws for anything outside the allowlist.
 */
export function resolveAllowedFontStack(font: string): string {
  if (typeof font === 'string') sanitizeFontFamily(font);
  const allowed = findAllowedFont(font);
  if (!allowed) throw new Error('Font is not in the theme font allowlist');
  return FONT_STACKS[allowed];
}

/**
 * Builds one deduplicated Google Fonts CSS URL from allowlisted names only.
 * Unknown, malformed or non-Google names are dropped. Returns null when nothing remains.
 */
export function getGoogleFontsHref(fonts: string[]): string | null {
  const seen = new Set<AllowedThemeFont>();
  for (const raw of fonts) {
    const font = findAllowedFont(raw);
    if (font && GOOGLE_AXES[font] !== null) seen.add(font);
  }
  if (seen.size === 0) return null;
  const families = [...seen].map((font) => `family=${font.replace(/ /g, '+')}:${GOOGLE_AXES[font]}`);
  return `https://fonts.googleapis.com/css2?${families.join('&')}&display=swap`;
}
