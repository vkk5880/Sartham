import type { ThemeColorTokens, ThemeTokensPayload } from '@sartham/sdk/themes';

export const THEME_PRESET_IDS = [
  'newsroom-classic',
  'midnight-ink',
  'editorial-serif',
  'minimal-saas',
  'warm-paper',
  'high-contrast',
] as const;

export type ThemePresetId = (typeof THEME_PRESET_IDS)[number];

export const DEFAULT_THEME_PRESET_ID: ThemePresetId = 'newsroom-classic';

interface PaletteSeed {
  bg: string;
  fg: string;
  surface: string;
  surfaceFg: string;
  primary: string;
  primaryFg: string;
  secondary: string;
  secondaryFg: string;
  muted: string;
  mutedFg: string;
  accent: string;
  accentFg: string;
  destructive: string;
  line: string;
  ring: string;
}

/** Expands a 15-colour seed into the full 19-token palette (popover mirrors card, input mirrors border). */
function palette(s: PaletteSeed): ThemeColorTokens {
  return {
    background: s.bg,
    foreground: s.fg,
    card: s.surface,
    cardForeground: s.surfaceFg,
    popover: s.surface,
    popoverForeground: s.surfaceFg,
    primary: s.primary,
    primaryForeground: s.primaryFg,
    secondary: s.secondary,
    secondaryForeground: s.secondaryFg,
    muted: s.muted,
    mutedForeground: s.mutedFg,
    accent: s.accent,
    accentForeground: s.accentFg,
    destructive: s.destructive,
    destructiveForeground: 'oklch(0.985 0 0)',
    border: s.line,
    input: s.line,
    ring: s.ring,
  };
}

const WHITE = 'oklch(0.985 0 0)';

function preset(
  id: ThemePresetId,
  radius: number,
  typography: ThemeTokensPayload['typography'],
  layoutSettings: ThemeTokensPayload['layoutSettings'],
  lightTokens: ThemeColorTokens,
  darkTokens: ThemeColorTokens,
): ThemeTokensPayload {
  return {
    activeThemeSlug: 'default',
    presetId: id,
    lightTokens,
    darkTokens,
    radius,
    typography,
    layoutSettings,
    customSettings: {},
  };
}

const newsroomClassic = preset(
  'newsroom-classic',
  0.625,
  { headingFont: 'Newsreader', bodyFont: 'Inter', typesetSize: 'base', typesetLeading: 'normal' },
  {
    colorScheme: 'auto',
    navigationLayout: 'inline',
    feedLayout: 'magazine',
    postLayout: 'post-classic',
    layoutWidth: 'boxed',
    showReadingProgress: false,
  },
  palette({
    bg: 'oklch(0.995 0 0)', fg: 'oklch(0.2 0.01 260)', surface: 'oklch(1 0 0)', surfaceFg: 'oklch(0.2 0.01 260)',
    primary: 'oklch(0.45 0.15 255)', primaryFg: WHITE, secondary: 'oklch(0.96 0.005 260)', secondaryFg: 'oklch(0.25 0.01 260)',
    muted: 'oklch(0.96 0.005 260)', mutedFg: 'oklch(0.5 0.01 260)', accent: 'oklch(0.94 0.02 255)', accentFg: 'oklch(0.3 0.08 255)',
    destructive: 'oklch(0.577 0.245 27.325)', line: 'oklch(0.9 0.005 260)', ring: 'oklch(0.55 0.15 255)',
  }),
  palette({
    bg: 'oklch(0.17 0.01 260)', fg: 'oklch(0.96 0.005 260)', surface: 'oklch(0.21 0.01 260)', surfaceFg: 'oklch(0.96 0.005 260)',
    primary: 'oklch(0.7 0.13 255)', primaryFg: 'oklch(0.17 0.01 260)', secondary: 'oklch(0.27 0.01 260)', secondaryFg: 'oklch(0.96 0.005 260)',
    muted: 'oklch(0.27 0.01 260)', mutedFg: 'oklch(0.7 0.01 260)', accent: 'oklch(0.3 0.04 255)', accentFg: 'oklch(0.95 0.01 255)',
    destructive: 'oklch(0.704 0.191 22.216)', line: 'oklch(0.3 0.01 260)', ring: 'oklch(0.6 0.12 255)',
  }),
);

const midnightInk = preset(
  'midnight-ink',
  0.5,
  { headingFont: 'Plus Jakarta Sans', bodyFont: 'Inter', typesetSize: 'base', typesetLeading: 'normal' },
  {
    colorScheme: 'dark',
    navigationLayout: 'inline',
    feedLayout: 'grid',
    postLayout: 'post-banner',
    layoutWidth: 'wide',
    showReadingProgress: true,
  },
  palette({
    bg: 'oklch(0.98 0.005 285)', fg: 'oklch(0.2 0.03 285)', surface: 'oklch(1 0 0)', surfaceFg: 'oklch(0.2 0.03 285)',
    primary: 'oklch(0.4 0.17 285)', primaryFg: WHITE, secondary: 'oklch(0.95 0.01 285)', secondaryFg: 'oklch(0.25 0.03 285)',
    muted: 'oklch(0.95 0.01 285)', mutedFg: 'oklch(0.5 0.02 285)', accent: 'oklch(0.93 0.03 285)', accentFg: 'oklch(0.3 0.1 285)',
    destructive: 'oklch(0.577 0.245 27.325)', line: 'oklch(0.89 0.01 285)', ring: 'oklch(0.5 0.17 285)',
  }),
  palette({
    bg: 'oklch(0.14 0.03 285)', fg: 'oklch(0.95 0.01 285)', surface: 'oklch(0.18 0.03 285)', surfaceFg: 'oklch(0.95 0.01 285)',
    primary: 'oklch(0.72 0.15 285)', primaryFg: 'oklch(0.14 0.03 285)', secondary: 'oklch(0.24 0.03 285)', secondaryFg: 'oklch(0.95 0.01 285)',
    muted: 'oklch(0.24 0.03 285)', mutedFg: 'oklch(0.7 0.02 285)', accent: 'oklch(0.3 0.06 285)', accentFg: 'oklch(0.95 0.01 285)',
    destructive: 'oklch(0.704 0.191 22.216)', line: 'oklch(0.28 0.03 285)', ring: 'oklch(0.62 0.15 285)',
  }),
);

const editorialSerif = preset(
  'editorial-serif',
  0.25,
  { headingFont: 'Playfair Display', bodyFont: 'Lora', typesetSize: 'lg', typesetLeading: 'relaxed' },
  {
    colorScheme: 'light',
    navigationLayout: 'centered',
    feedLayout: 'list',
    postLayout: 'post-simple',
    layoutWidth: 'boxed',
    showReadingProgress: true,
  },
  palette({
    bg: 'oklch(0.99 0.005 90)', fg: 'oklch(0.22 0.02 50)', surface: 'oklch(0.995 0.003 90)', surfaceFg: 'oklch(0.22 0.02 50)',
    primary: 'oklch(0.38 0.1 25)', primaryFg: WHITE, secondary: 'oklch(0.95 0.01 85)', secondaryFg: 'oklch(0.28 0.02 50)',
    muted: 'oklch(0.95 0.01 85)', mutedFg: 'oklch(0.5 0.02 60)', accent: 'oklch(0.93 0.03 80)', accentFg: 'oklch(0.3 0.06 40)',
    destructive: 'oklch(0.577 0.245 27.325)', line: 'oklch(0.88 0.01 85)', ring: 'oklch(0.5 0.1 25)',
  }),
  palette({
    bg: 'oklch(0.18 0.01 50)', fg: 'oklch(0.94 0.01 85)', surface: 'oklch(0.22 0.01 50)', surfaceFg: 'oklch(0.94 0.01 85)',
    primary: 'oklch(0.72 0.1 30)', primaryFg: 'oklch(0.18 0.01 50)', secondary: 'oklch(0.28 0.01 50)', secondaryFg: 'oklch(0.94 0.01 85)',
    muted: 'oklch(0.28 0.01 50)', mutedFg: 'oklch(0.7 0.02 70)', accent: 'oklch(0.32 0.03 60)', accentFg: 'oklch(0.94 0.01 85)',
    destructive: 'oklch(0.704 0.191 22.216)', line: 'oklch(0.32 0.01 50)', ring: 'oklch(0.62 0.1 30)',
  }),
);

const minimalSaas = preset(
  'minimal-saas',
  0.75,
  { headingFont: 'Inter', bodyFont: 'Inter', typesetSize: 'base', typesetLeading: 'snug' },
  {
    colorScheme: 'auto',
    navigationLayout: 'inline',
    feedLayout: 'grid',
    postLayout: 'post-classic',
    layoutWidth: 'wide',
    showReadingProgress: false,
  },
  palette({
    bg: 'oklch(1 0 0)', fg: 'oklch(0.145 0 0)', surface: 'oklch(1 0 0)', surfaceFg: 'oklch(0.145 0 0)',
    primary: 'oklch(0.55 0.22 275)', primaryFg: WHITE, secondary: 'oklch(0.97 0 0)', secondaryFg: 'oklch(0.205 0 0)',
    muted: 'oklch(0.97 0 0)', mutedFg: 'oklch(0.556 0 0)', accent: 'oklch(0.96 0.02 275)', accentFg: 'oklch(0.3 0.1 275)',
    destructive: 'oklch(0.577 0.245 27.325)', line: 'oklch(0.922 0 0)', ring: 'oklch(0.6 0.2 275)',
  }),
  palette({
    bg: 'oklch(0.145 0 0)', fg: 'oklch(0.985 0 0)', surface: 'oklch(0.205 0 0)', surfaceFg: 'oklch(0.985 0 0)',
    primary: 'oklch(0.7 0.17 275)', primaryFg: 'oklch(0.145 0 0)', secondary: 'oklch(0.269 0 0)', secondaryFg: 'oklch(0.985 0 0)',
    muted: 'oklch(0.269 0 0)', mutedFg: 'oklch(0.708 0 0)', accent: 'oklch(0.3 0.05 275)', accentFg: 'oklch(0.985 0 0)',
    destructive: 'oklch(0.704 0.191 22.216)', line: 'oklch(0.3 0 0)', ring: 'oklch(0.6 0.17 275)',
  }),
);

const warmPaper = preset(
  'warm-paper',
  0.5,
  { headingFont: 'IBM Plex Serif', bodyFont: 'Source Sans 3', typesetSize: 'base', typesetLeading: 'relaxed' },
  {
    colorScheme: 'light',
    navigationLayout: 'stacked',
    feedLayout: 'magazine',
    postLayout: 'post-classic',
    layoutWidth: 'boxed',
    showReadingProgress: false,
  },
  palette({
    bg: 'oklch(0.97 0.02 85)', fg: 'oklch(0.25 0.03 60)', surface: 'oklch(0.985 0.015 85)', surfaceFg: 'oklch(0.25 0.03 60)',
    primary: 'oklch(0.5 0.12 50)', primaryFg: WHITE, secondary: 'oklch(0.93 0.025 80)', secondaryFg: 'oklch(0.3 0.03 60)',
    muted: 'oklch(0.93 0.025 80)', mutedFg: 'oklch(0.5 0.03 65)', accent: 'oklch(0.9 0.05 75)', accentFg: 'oklch(0.3 0.06 55)',
    destructive: 'oklch(0.577 0.245 27.325)', line: 'oklch(0.87 0.025 80)', ring: 'oklch(0.58 0.12 50)',
  }),
  palette({
    bg: 'oklch(0.2 0.015 60)', fg: 'oklch(0.93 0.02 85)', surface: 'oklch(0.24 0.015 60)', surfaceFg: 'oklch(0.93 0.02 85)',
    primary: 'oklch(0.75 0.12 60)', primaryFg: 'oklch(0.2 0.015 60)', secondary: 'oklch(0.3 0.015 60)', secondaryFg: 'oklch(0.93 0.02 85)',
    muted: 'oklch(0.3 0.015 60)', mutedFg: 'oklch(0.72 0.03 75)', accent: 'oklch(0.34 0.04 65)', accentFg: 'oklch(0.93 0.02 85)',
    destructive: 'oklch(0.704 0.191 22.216)', line: 'oklch(0.34 0.015 60)', ring: 'oklch(0.65 0.12 60)',
  }),
);

const highContrast = preset(
  'high-contrast',
  0.25,
  { headingFont: 'System UI', bodyFont: 'System UI', typesetSize: 'lg', typesetLeading: 'relaxed' },
  {
    colorScheme: 'auto',
    navigationLayout: 'stacked',
    feedLayout: 'list',
    postLayout: 'post-simple',
    layoutWidth: 'boxed',
    showReadingProgress: true,
  },
  palette({
    bg: 'oklch(1 0 0)', fg: 'oklch(0 0 0)', surface: 'oklch(1 0 0)', surfaceFg: 'oklch(0 0 0)',
    primary: 'oklch(0.3 0.15 260)', primaryFg: 'oklch(1 0 0)', secondary: 'oklch(0.92 0 0)', secondaryFg: 'oklch(0 0 0)',
    muted: 'oklch(0.94 0 0)', mutedFg: 'oklch(0.3 0 0)', accent: 'oklch(0.9 0.05 260)', accentFg: 'oklch(0 0 0)',
    destructive: 'oklch(0.45 0.22 27)', line: 'oklch(0.2 0 0)', ring: 'oklch(0.3 0.15 260)',
  }),
  palette({
    bg: 'oklch(0 0 0)', fg: 'oklch(1 0 0)', surface: 'oklch(0.1 0 0)', surfaceFg: 'oklch(1 0 0)',
    primary: 'oklch(0.85 0.15 90)', primaryFg: 'oklch(0 0 0)', secondary: 'oklch(0.2 0 0)', secondaryFg: 'oklch(1 0 0)',
    muted: 'oklch(0.18 0 0)', mutedFg: 'oklch(0.85 0 0)', accent: 'oklch(0.3 0.08 90)', accentFg: 'oklch(1 0 0)',
    destructive: 'oklch(0.75 0.2 25)', line: 'oklch(0.8 0 0)', ring: 'oklch(0.85 0.15 90)',
  }),
);

export const THEME_PRESETS: Readonly<Record<ThemePresetId, ThemeTokensPayload>> = Object.freeze({
  'newsroom-classic': newsroomClassic,
  'midnight-ink': midnightInk,
  'editorial-serif': editorialSerif,
  'minimal-saas': minimalSaas,
  'warm-paper': warmPaper,
  'high-contrast': highContrast,
});

export const THEME_PRESET_LIST: readonly ThemeTokensPayload[] = THEME_PRESET_IDS.map((id) => THEME_PRESETS[id]);

export function isThemePresetId(value: unknown): value is ThemePresetId {
  return typeof value === 'string' && (THEME_PRESET_IDS as readonly string[]).includes(value);
}

/** Returns a deep copy so callers can never mutate the shared preset. */
export function getThemePreset(id: ThemePresetId): ThemeTokensPayload {
  if (!isThemePresetId(id)) throw new Error(`Unknown theme preset "${String(id)}"`);
  return structuredClone(THEME_PRESETS[id]);
}
