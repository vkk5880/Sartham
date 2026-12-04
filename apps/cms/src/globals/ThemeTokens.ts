import { APIError } from 'payload';
import type { GlobalAfterChangeHook, GlobalBeforeValidateHook, GlobalConfig } from 'payload';
import {
  ColorSchemeSchema,
  FeedLayoutSchema,
  LayoutWidthSchema,
  NavigationLayoutSchema,
  PostLayoutSchema,
  ThemeTokensPayloadSchema,
  TypesetLeadingSchema,
  TypesetSizeSchema,
  assertNoPrototypeKeys,
} from '@sartham/sdk/themes';
import { invalidateFrontendCacheForChange } from '@/lib/cache/frontendMemoryCache';
import { purgeGateway } from '@/hooks/purgeGateway';
import { runAfterTransactionCommit } from '@/lib/cache/purge';
import { hasRole, isAdmin, isEditorOrAdmin } from '@/lib/auth/access';
import { THEME_PRESETS, DEFAULT_THEME_PRESET_ID } from '@/lib/themes/presets';

const DEFAULTS = THEME_PRESETS[DEFAULT_THEME_PRESET_ID];

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Copies only defined, non-null own entries so database `null`s never mask defaults. */
function definedEntries(value: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!isPlainRecord(value)) return out;
  for (const [key, entry] of Object.entries(value)) {
    if (entry !== undefined && entry !== null) out[key] = entry;
  }
  return out;
}

function mergeGroup(
  defaults: Record<string, unknown>,
  stored: unknown,
  incoming: unknown,
): Record<string, unknown> {
  return { ...defaults, ...definedEntries(stored), ...definedEntries(incoming) };
}

function pick(key: string, incoming: Record<string, unknown>, stored: Record<string, unknown>, fallback: unknown) {
  if (incoming[key] !== undefined && incoming[key] !== null) return incoming[key];
  if (stored[key] !== undefined && stored[key] !== null) return stored[key];
  return fallback;
}

/**
 * Fills omitted fields from the stored document and then the default preset, validates the
 * complete result against `ThemeTokensPayloadSchema`, and rejects bad input with a 400.
 */
export const validateThemeTokensBeforeValidate: GlobalBeforeValidateHook = ({ data, originalDoc, req }) => {
  const incoming = isPlainRecord(data) ? data : {};
  const stored = isPlainRecord(originalDoc) ? originalDoc : {};

  // Operator approval ledger: only a superadmin may change it (R027). Internal calls without a user are not exempt from the field access check.
  if (
    incoming.approvedThemeBundles !== undefined &&
    JSON.stringify(incoming.approvedThemeBundles) !== JSON.stringify(stored.approvedThemeBundles ?? null) &&
    req?.user &&
    !hasRole(req.user, 'superadmin')
  ) {
    throw new APIError('Only a superadmin can change approved theme bundles.', 403, undefined, true);
  }

  const rawCustom = incoming.customSettings ?? stored.customSettings ?? {};
  if (!isPlainRecord(rawCustom)) {
    throw new APIError('Invalid theme tokens: customSettings must be an object.', 400, undefined, true);
  }
  try {
    assertNoPrototypeKeys(rawCustom, 'customSettings');
  } catch (error) {
    throw new APIError(`Invalid theme tokens: ${(error as Error).message}`, 400, undefined, true);
  }

  const candidate = {
    activeThemeSlug: pick('activeThemeSlug', incoming, stored, DEFAULTS.activeThemeSlug),
    presetId: pick('presetId', incoming, stored, DEFAULTS.presetId),
    lightTokens: mergeGroup(DEFAULTS.lightTokens, stored.lightTokens, incoming.lightTokens),
    darkTokens: mergeGroup(DEFAULTS.darkTokens, stored.darkTokens, incoming.darkTokens),
    radius: pick('radius', incoming, stored, DEFAULTS.radius),
    typography: mergeGroup(DEFAULTS.typography, stored.typography, incoming.typography),
    layoutSettings: mergeGroup(DEFAULTS.layoutSettings, stored.layoutSettings, incoming.layoutSettings),
    customSettings: rawCustom,
  };

  const parsed = ThemeTokensPayloadSchema.safeParse(candidate);
  if (!parsed.success) {
    const detail = parsed.error.issues
      .slice(0, 5)
      .map((issue) => `${issue.path.join('.') || 'tokens'}: ${issue.message}`)
      .join('; ');
    throw new APIError(`Invalid theme tokens: ${detail}`, 400, undefined, true);
  }

  return { ...incoming, ...candidate };
};

/** One signed `version_bump` purge so the gateway cache invalidates in O(1). */
export const purgeThemeTokensAfterChange: GlobalAfterChangeHook = async ({ doc, req }) => {
  invalidateFrontendCacheForChange('global:theme-tokens');
  runAfterTransactionCommit(req, () => invalidateFrontendCacheForChange('global:theme-tokens'));
  // `activateTheme` sets this flag so it can dispatch the purge itself with bounded retries after commit.
  if ((req as { context?: Record<string, unknown> } | undefined)?.context?.skipThemeTokensPurge === true) return doc;
  await purgeGateway({ mode: 'version_bump', reason: 'theme_tokens_updated' });
  return doc;
};

const options = (schema: { options: readonly string[] }) =>
  schema.options.map((value) => ({ label: value, value }));

export const ThemeTokens: GlobalConfig = {
  slug: 'theme-tokens',
  access: {
    read: () => true,
    update: isEditorOrAdmin,
  },
  admin: { group: 'Appearance' },
  hooks: {
    beforeValidate: [validateThemeTokensBeforeValidate],
    afterChange: [purgeThemeTokensAfterChange],
  },
  fields: [
    { name: 'activeThemeSlug', type: 'text', defaultValue: DEFAULTS.activeThemeSlug, required: true },
    { name: 'activeThemeVersion', type: 'text', defaultValue: '1.0.0' },
    { name: 'activeThemeRevision', type: 'text', defaultValue: '' },
    { name: 'presetId', type: 'text', defaultValue: DEFAULTS.presetId, required: true },
    { name: 'lightTokens', type: 'json', defaultValue: DEFAULTS.lightTokens },
    { name: 'darkTokens', type: 'json', defaultValue: DEFAULTS.darkTokens },
    { name: 'radius', type: 'number', min: 0, max: 1.25, defaultValue: DEFAULTS.radius },
    {
      name: 'typography',
      type: 'group',
      fields: [
        { name: 'headingFont', type: 'text', defaultValue: DEFAULTS.typography.headingFont },
        { name: 'bodyFont', type: 'text', defaultValue: DEFAULTS.typography.bodyFont },
        {
          name: 'typesetSize',
          type: 'select',
          options: options(TypesetSizeSchema),
          defaultValue: DEFAULTS.typography.typesetSize,
        },
        {
          name: 'typesetLeading',
          type: 'select',
          options: options(TypesetLeadingSchema),
          defaultValue: DEFAULTS.typography.typesetLeading,
        },
      ],
    },
    {
      name: 'layoutSettings',
      type: 'group',
      fields: [
        {
          name: 'colorScheme',
          type: 'select',
          options: options(ColorSchemeSchema),
          defaultValue: DEFAULTS.layoutSettings.colorScheme,
        },
        {
          name: 'navigationLayout',
          type: 'select',
          options: options(NavigationLayoutSchema),
          defaultValue: DEFAULTS.layoutSettings.navigationLayout,
        },
        {
          name: 'feedLayout',
          type: 'select',
          options: options(FeedLayoutSchema),
          defaultValue: DEFAULTS.layoutSettings.feedLayout,
        },
        {
          name: 'postLayout',
          type: 'select',
          options: options(PostLayoutSchema),
          defaultValue: DEFAULTS.layoutSettings.postLayout,
        },
        {
          name: 'layoutWidth',
          type: 'select',
          options: options(LayoutWidthSchema),
          defaultValue: DEFAULTS.layoutSettings.layoutWidth,
        },
        { name: 'showReadingProgress', type: 'checkbox', defaultValue: DEFAULTS.layoutSettings.showReadingProgress },
      ],
    },
    { name: 'customSettings', type: 'json', defaultValue: {} },
    {
      // Operator approval ledger: [{ slug, version, sha256, approved, allowedCapabilities?, allowedPuckBlocks? }].
      name: 'approvedThemeBundles',
      type: 'json',
      defaultValue: [],
      access: { read: () => true, update: ({ req }) => isAdmin({ req }) },
    },
  ],
};
