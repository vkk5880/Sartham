import { z } from 'zod';

/**
 * Browser-safe setup contracts. No Node, Payload or Next imports: client
 * components import this module directly. Error messages are static strings and
 * never contain the password or bootstrap token.
 */

export const SETUP_ARCHETYPE_IDS = [
  'editorial-newsroom',
  'business-agency',
  'directory-listings',
  'storefront-shop',
  'headless-api',
] as const;

export const SetupArchetypeIdSchema = z.enum(SETUP_ARCHETYPE_IDS);
export type SetupArchetypeId = z.infer<typeof SetupArchetypeIdSchema>;

export const SETUP_PRESET_IDS = [
  'newsroom-classic',
  'midnight-ink',
  'editorial-serif',
  'minimal-saas',
  'warm-paper',
  'high-contrast',
] as const;

export const SetupPresetIdSchema = z.enum(SETUP_PRESET_IDS);
export type SetupPresetId = z.infer<typeof SetupPresetIdSchema>;

export const SETUP_ARCHITECTURAL_LAYERS = [
  'Layer 1: Universal Blocks',
  'Layer 2: Dynamic Schemas',
  'Layer 1+2: Hybrid',
  'Layer 3: Headless API',
] as const;

export type SetupArchitecturalLayer = (typeof SETUP_ARCHITECTURAL_LAYERS)[number];

export interface ArchetypeMetadata {
  id: SetupArchetypeId;
  title: string;
  tagline: string;
  architecturalLayer: SetupArchitecturalLayer;
  defaultPresetId: SetupPresetId;
  highlights: readonly string[];
  previewSummary: string;
}

export const ARCHETYPE_METADATA: Readonly<Record<SetupArchetypeId, ArchetypeMetadata>> = Object.freeze({
  'editorial-newsroom': {
    id: 'editorial-newsroom',
    title: 'Editorial Newsroom',
    tagline: 'Publish articles, categories and a clean reading experience.',
    architecturalLayer: 'Layer 1: Universal Blocks',
    defaultPresetId: 'newsroom-classic',
    highlights: ['Five sample articles', 'About page', 'Header and footer menus'],
    previewSummary: 'A news and magazine site with five published articles and an about page.',
  },
  'business-agency': {
    id: 'business-agency',
    title: 'Business and Agency',
    tagline: 'Present services and collect enquiries.',
    architecturalLayer: 'Layer 1: Universal Blocks',
    defaultPresetId: 'minimal-saas',
    highlights: ['Welcome, Services and Contact pages', 'Contact form', 'Call to action header'],
    previewSummary: 'A marketing site with three pages and a working contact form.',
  },
  'directory-listings': {
    id: 'directory-listings',
    title: 'Directory and Listings',
    tagline: 'Structured listings with live price and availability.',
    architecturalLayer: 'Layer 2: Dynamic Schemas',
    defaultPresetId: 'warm-paper',
    highlights: ['Listings schema', 'Three sample listings', 'Live price and availability'],
    previewSummary: 'A listings directory backed by a custom schema with three sample entries.',
  },
  'storefront-shop': {
    id: 'storefront-shop',
    title: 'Storefront Catalog',
    tagline: 'A catalog and demo starter with a cart drawer.',
    architecturalLayer: 'Layer 1+2: Hybrid',
    defaultPresetId: 'editorial-serif',
    highlights: ['Products table', 'Three sample products', 'Cart drawer, no payment provider'],
    previewSummary: 'A product catalog with live price and stock. Payments are added by plugin.',
  },
  'headless-api': {
    id: 'headless-api',
    title: 'Headless API',
    tagline: 'Content as an API for your own front end.',
    architecturalLayer: 'Layer 3: Headless API',
    defaultPresetId: 'midnight-ink',
    highlights: ['API items schema', 'One sample entry', 'No public pages'],
    previewSummary: 'An API-only project with a single typed schema and no public pages.',
  },
});

export const STRONG_PASSWORD_RULES = [
  { id: 'length', label: 'Between 12 and 128 characters' },
  { id: 'uppercase', label: 'An uppercase letter' },
  { id: 'lowercase', label: 'A lowercase letter' },
  { id: 'digit', label: 'A digit' },
  { id: 'symbol', label: 'A symbol (not a space)' },
  { id: 'common', label: 'Not a common password' },
] as const;

export type StrongPasswordRuleId = (typeof STRONG_PASSWORD_RULES)[number]['id'];

export interface StrongPasswordValidationResult {
  valid: boolean;
  /** Per-rule pass state, keyed by rule id. Never contains the password. */
  rules: Record<StrongPasswordRuleId, boolean>;
  failures: StrongPasswordRuleId[];
}

const COMMON_PASSWORD_STEMS = [
  'password123',
  'admin123456',
  'qwerty123456',
  '123456789012',
  'sartham12345',
] as const;

const MAX_PASSWORD_CHARS = 128;
const MAX_PASSWORD_BYTES = 128;

/** Validates without trimming or echoing the password. */
export function validateStrongPassword(password: string): StrongPasswordValidationResult {
  const value = typeof password === 'string' ? password : '';
  const chars = Array.from(value).length;
  const bytes = new TextEncoder().encode(value).length;
  const lower = value.toLowerCase();
  const rules: Record<StrongPasswordRuleId, boolean> = {
    length:
      chars >= 12 &&
      chars <= MAX_PASSWORD_CHARS &&
      bytes <= MAX_PASSWORD_BYTES &&
      !value.includes('\u0000'),
    uppercase: /\p{Lu}/u.test(value),
    lowercase: /\p{Ll}/u.test(value),
    digit: /\d/.test(value),
    symbol: /[^\p{L}\p{N}\s]/u.test(value),
    common: !COMMON_PASSWORD_STEMS.some((stem) => lower.includes(stem)),
  };
  const failures = STRONG_PASSWORD_RULES.map((rule) => rule.id).filter((id) => !rules[id]);
  return { valid: failures.length === 0, rules, failures };
}

const CONTROL_CHARS = /[\u0000-\u001F\u007F]/;
const NO_CONTROL_MESSAGE = 'Must not contain control characters';

function plainText(min: number, max: number, options: { stripAngle?: boolean } = {}) {
  // Control characters are rejected before trimming so leading or trailing \t and \n are never silently dropped.
  return z
    .string()
    .refine((v) => !CONTROL_CHARS.test(v), NO_CONTROL_MESSAGE)
    .transform((v) => (options.stripAngle ? v.replace(/[<>]/g, '') : v).trim())
    .pipe(z.string().min(min, `Must be at least ${min} characters`).max(max));
}

function isSafeSiteUrl(value: string): boolean {
  if (value === '') return true;
  if (/\s/.test(value) || value.includes('\\') || value.includes('?') || value.includes('#')) return false;
  if (CONTROL_CHARS.test(value)) return false;
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  if (parsed.username || parsed.password) return false;
  return parsed.hostname.length > 0;
}

const EMAIL_PATTERN = /^[^\s@<>()[\]\\,;:"]+@[^\s@<>()[\]\\,;:"]+\.[^\s@<>()[\]\\,;:"]+$/;

const AdminPasswordSchema = z.string().superRefine((value, ctx) => {
  const result = validateStrongPassword(value);
  if (!result.valid) {
    ctx.addIssue({ code: 'custom', message: 'Password does not meet the strength requirements' });
  }
});

const BootstrapTokenSchema = z
  .string()
  .trim()
  .min(1, 'Bootstrap token is required')
  .max(256, 'Bootstrap token is too long')
  .refine((v) => !CONTROL_CHARS.test(v), NO_CONTROL_MESSAGE);

export const SetupPayloadSchema = z
  .object({
    adminName: plainText(2, 80),
    adminEmail: z
      .string()
      .trim()
      .toLowerCase()
      .min(3)
      .max(254)
      .refine((v) => !CONTROL_CHARS.test(v), NO_CONTROL_MESSAGE)
      .refine((v) => EMAIL_PATTERN.test(v), 'Enter a valid email address'),
    adminPassword: AdminPasswordSchema,
    bootstrapToken: BootstrapTokenSchema,
    siteName: plainText(2, 100, { stripAngle: true }),
    tagline: plainText(0, 180, { stripAngle: true }).optional(),
    siteUrl: z
      .string()
      .max(2048)
      .trim()
      .refine(isSafeSiteUrl, 'Enter an http or https URL without credentials, query or fragment')
      .optional(),
    archetype: SetupArchetypeIdSchema,
    presetId: SetupPresetIdSchema.optional(),
  })
  .strict()
  .transform((value) => ({
    ...value,
    presetId: value.presetId ?? ARCHETYPE_METADATA[value.archetype].defaultPresetId,
  }));

export type SetupPayloadInput = z.input<typeof SetupPayloadSchema>;
export type SetupPayload = z.output<typeof SetupPayloadSchema>;

export const InstalledLockMetadataSchema = z
  .object({
    version: z.literal(1),
    installedAt: z.iso.datetime(),
    archetype: SetupArchetypeIdSchema,
    siteName: z.string().min(1).max(100),
  })
  .strict();

export type InstalledLockMetadata = z.infer<typeof InstalledLockMetadataSchema>;

export const UninstalledSetupStatusResponseSchema = z
  .object({
    installed: z.literal(false),
    requiresBootstrapToken: z.literal(true),
  })
  .strict();

export const InstalledSetupStatusResponseSchema = z
  .object({
    installed: z.literal(true),
    requiresBootstrapToken: z.literal(false),
    metadata: InstalledLockMetadataSchema,
  })
  .strict();

export const SetupStatusResponseSchema = z.union([
  UninstalledSetupStatusResponseSchema,
  InstalledSetupStatusResponseSchema,
]);

export type SetupStatusResponse = z.infer<typeof SetupStatusResponseSchema>;

export const HeadlessSetupSummarySchema = z
  .object({
    schemaSlug: z.string().min(1).max(100),
    extEndpoint: z.string().min(1).max(200),
    adminExtPath: z.string().min(1).max(200),
    schemaBuilderPath: z.string().min(1).max(200),
    authLoginEndpoint: z.string().min(1).max(200),
    authHeader: z.string().min(1).max(200),
    recommendedCmsMode: z.literal('headless'),
  })
  .strict();

export type HeadlessSetupSummary = z.infer<typeof HeadlessSetupSummarySchema>;

export const SetupExecutionResultSchema = z
  .object({
    ok: z.literal(true),
    installed: z.literal(true),
    version: z.literal(1),
    installedAt: z.iso.datetime(),
    archetype: SetupArchetypeIdSchema,
    presetId: SetupPresetIdSchema,
    siteName: z.string().min(1).max(100),
    redirectTo: z.literal('/'),
    seededCounts: z.record(z.string(), z.number().int().min(0)),
    durationMs: z.number().min(0),
    headlessSummary: HeadlessSetupSummarySchema.optional(),
    gatewaySyncPending: z.boolean().optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.headlessSummary !== undefined && value.archetype !== 'headless-api') {
      ctx.addIssue({
        code: 'custom',
        path: ['headlessSummary'],
        message: 'headlessSummary is only allowed for the headless-api archetype',
      });
    }
  });

export type SetupExecutionResult = z.infer<typeof SetupExecutionResultSchema>;
