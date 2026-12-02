import {
  OklchColorSchema,
  SafeCssVarNameSchema,
  THEME_COLOR_TOKEN_KEYS,
  ThemeCustomSettingFieldSchema,
  ThemeTokensPayloadSchema,
  assertNoPrototypeKeys,
  sanitizeCssValue,
  type ParsedThemeManifest,
  type ThemeTokensPayload,
} from '@sartham/sdk/themes';
import { resolveAllowedFontStack } from '@/lib/themes/fontLoader';

type ManifestCustomSettings = NonNullable<ParsedThemeManifest['customSettings']>;

const LAYOUT_WIDTHS = { boxed: '72rem', wide: '90rem', full: '100%' } as const;
const RANGE_UNITS: ReadonlySet<string> = new Set(['', 'px', 'rem', 'em', '%', 'vw', 'vh']);

function kebab(key: string): string {
  return key.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);
}

const BUILT_IN_VARS: ReadonlySet<string> = new Set([
  ...THEME_COLOR_TOKEN_KEYS.map((k) => `--${kebab(k)}`),
  '--radius',
  '--layout-max-width',
  '--font-heading',
  '--font-sans',
]);

/** Serializes a finite number without exponent notation, rounded to 6 decimals. */
function formatNumber(n: unknown): string {
  if (typeof n !== 'number' || !Number.isFinite(n)) throw new Error('Number must be finite');
  const text = String(Number(n.toFixed(6)));
  if (/e/i.test(text)) throw new Error('Number is out of range');
  return text;
}

/** Free-text values: shared sanitizer plus quote and parenthesis guards so declarations cannot be swallowed. */
function safeText(raw: unknown): string {
  if (typeof raw !== 'string') throw new Error('Value must be a string');
  const value = sanitizeCssValue(raw);
  if (/["']/.test(value)) throw new Error('Value must not contain quotes');
  let depth = 0;
  for (const ch of value) {
    if (ch === '(') depth += 1;
    else if (ch === ')') depth -= 1;
    if (depth < 0) break;
  }
  if (depth !== 0) throw new Error('Value has unbalanced parentheses');
  return value;
}

function assertSafeVarName(name: string): string {
  const parsed = SafeCssVarNameSchema.parse(name);
  if (BUILT_IN_VARS.has(parsed)) throw new Error(`CSS variable "${parsed}" collides with a built-in theme variable`);
  return parsed;
}

interface CustomOutput {
  root: string;
  dark?: string;
}

function compileCustomSetting(
  field: ManifestCustomSettings[string],
  override: unknown,
  hasOverride: boolean,
): CustomOutput {
  const raw = hasOverride ? override : field.default;
  switch (field.type) {
    case 'oklch': {
      const root = OklchColorSchema.parse(raw).trim();
      const dark = field.darkDefault === undefined ? undefined : OklchColorSchema.parse(field.darkDefault).trim();
      return dark === undefined ? { root } : { root, dark };
    }
    case 'range': {
      const unit = field.unit ?? '';
      if (!RANGE_UNITS.has(unit)) throw new Error(`Range unit "${unit}" is not allowed`);
      if (typeof raw !== 'number' || !Number.isFinite(raw)) throw new Error('Range value must be a finite number');
      if (!Number.isFinite(field.min) || !Number.isFinite(field.max)) throw new Error('Range bounds must be finite');
      const clamped = Math.min(field.max, Math.max(field.min, raw));
      return { root: `${formatNumber(clamped)}${unit}` };
    }
    case 'font':
      return { root: resolveAllowedFontStack(raw as string) };
    case 'select': {
      const value = safeText(raw);
      if (!field.options.includes(value)) throw new Error('Select value is not one of the declared options');
      return { root: value };
    }
    case 'text':
      return { root: safeText(raw) };
    case 'boolean':
      if (typeof raw !== 'boolean') throw new Error('Boolean setting must be a boolean');
      return { root: raw ? '1' : '0' };
  }
}

/**
 * Compiles validated theme tokens (plus manifest `customSettings`) into minified `:root` and `.dark` CSS.
 * Every value is validated before interpolation. Throws on anything unsafe and never emits `<`.
 */
export function compileThemeTokensCss(
  tokens: ThemeTokensPayload,
  manifestCustomSettings?: Readonly<Record<string, ManifestCustomSettings[string]>> | null,
): string {
  const parsed = ThemeTokensPayloadSchema.parse(tokens);

  const root: string[] = [];
  const dark: string[] = [];
  for (const key of THEME_COLOR_TOKEN_KEYS) {
    root.push(`--${kebab(key)}:${sanitizeCssValue(parsed.lightTokens[key])};`);
    dark.push(`--${kebab(key)}:${sanitizeCssValue(parsed.darkTokens[key])};`);
  }
  root.push(`--radius:${formatNumber(parsed.radius)}rem;`);
  root.push(`--layout-max-width:${LAYOUT_WIDTHS[parsed.layoutSettings.layoutWidth]};`);
  root.push(`--font-heading:${resolveAllowedFontStack(parsed.typography.headingFont)};`);
  root.push(`--font-sans:${resolveAllowedFontStack(parsed.typography.bodyFont)};`);

  if (manifestCustomSettings) {
    assertNoPrototypeKeys(manifestCustomSettings as Record<string, unknown>, 'manifest customSettings');
    const overrides = parsed.customSettings ?? {};
    const usedVars = new Set<string>();
    for (const key of Object.keys(manifestCustomSettings).sort()) {
      const field = ThemeCustomSettingFieldSchema.parse(manifestCustomSettings[key]);
      if (field.cssVar === undefined) continue;
      const cssVar = assertSafeVarName(field.cssVar);
      if (usedVars.has(cssVar)) throw new Error(`Duplicate custom CSS variable "${cssVar}"`);
      usedVars.add(cssVar);
      const out = compileCustomSetting(field, overrides[key], Object.hasOwn(overrides, key));
      root.push(`${cssVar}:${out.root};`);
      if (out.dark !== undefined) dark.push(`${cssVar}:${out.dark};`);
    }
  }

  const css = `:root{${root.join('')}}.dark{${dark.join('')}}`;
  if (css.includes('<')) throw new Error('Compiled theme CSS must not contain "<"');
  return css;
}
