import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { THEME_PRESETS } from '@/lib/themes/presets';
import {
  ARCHETYPE_METADATA,
  HeadlessSetupSummarySchema,
  InstalledLockMetadataSchema,
  SETUP_ARCHETYPE_IDS,
  SETUP_ARCHITECTURAL_LAYERS,
  SETUP_PRESET_IDS,
  SetupExecutionResultSchema,
  SetupPayloadSchema,
  SetupStatusResponseSchema,
  UninstalledSetupStatusResponseSchema,
  validateStrongPassword,
} from '@/lib/setup/contracts';

const PASSWORD = 'Str0ng!Passphrase';
const TOKEN = 'a'.repeat(64);

function payload(overrides: Record<string, unknown> = {}) {
  return {
    adminName: 'Root Admin',
    adminEmail: '  Admin@Example.COM ',
    adminPassword: PASSWORD,
    bootstrapToken: TOKEN,
    siteName: 'Acme Press',
    archetype: 'editorial-newsroom',
    ...overrides,
  };
}

describe('setup contracts: archetype metadata', () => {
  it('lists the five archetype ids with valid metadata', () => {
    expect([...SETUP_ARCHETYPE_IDS]).toEqual([
      'editorial-newsroom',
      'business-agency',
      'directory-listings',
      'storefront-shop',
      'headless-api',
    ]);
    for (const id of SETUP_ARCHETYPE_IDS) {
      const meta = ARCHETYPE_METADATA[id];
      expect(meta.id).toBe(id);
      expect(SETUP_ARCHITECTURAL_LAYERS).toContain(meta.architecturalLayer);
      expect(meta.highlights.length).toBeGreaterThan(0);
      expect(SETUP_PRESET_IDS).toContain(meta.defaultPresetId);
    }
    expect(SETUP_ARCHETYPE_IDS.map((id) => ARCHETYPE_METADATA[id].defaultPresetId)).toEqual([
      'newsroom-classic',
      'minimal-saas',
      'warm-paper',
      'editorial-serif',
      'midnight-ink',
    ]);
  });

  it('matches the M2C theme preset keys exactly', () => {
    expect([...SETUP_PRESET_IDS].sort()).toEqual(Object.keys(THEME_PRESETS).sort());
  });
});

describe('setup contracts: payload parsing', () => {
  it('resolves an omitted preset from the archetype default and lowercases the email', () => {
    for (const archetype of SETUP_ARCHETYPE_IDS) {
      const parsed = SetupPayloadSchema.parse(payload({ archetype }));
      expect(parsed.presetId).toBe(ARCHETYPE_METADATA[archetype].defaultPresetId);
      expect(parsed.adminEmail).toBe('admin@example.com');
    }
  });

  it('rejects unknown presets and unknown keys', () => {
    expect(SetupPayloadSchema.safeParse(payload({ presetId: 'nope' })).success).toBe(false);
    expect(SetupPayloadSchema.safeParse(payload({ presetId: 'warm-paper' })).success).toBe(true);
    expect(SetupPayloadSchema.safeParse(payload({ extra: 1 })).success).toBe(false);
  });

  it('enforces bounds, control characters and URL rules', () => {
    const bad: Record<string, unknown>[] = [
      { adminEmail: `${'a'.repeat(250)}@example.com` },
      { siteUrl: `https://example.com/${'a'.repeat(2048)}` },
      { adminName: 'Ro\u0000ot' },
      { siteName: 'Ac\nme' },
      { siteName: '\tAcme' },
      { adminName: 'Root\n' },
      { tagline: 'Tag\u007Fline' },
      { bootstrapToken: `${TOKEN}\u0001` },
      { siteUrl: 'javascript:alert(1)' },
      { siteUrl: 'ftp://example.com' },
      { siteUrl: 'https://user:pass@example.com' },
      { siteUrl: 'https://example.com/?a=1' },
      { siteUrl: 'https://example.com/#frag' },
      { siteUrl: 'https://exa mple.com' },
      { siteUrl: 'https://example.com\\evil' },
    ];
    for (const override of bad) {
      expect(SetupPayloadSchema.safeParse(payload(override)).success, JSON.stringify(override)).toBe(false);
    }
    expect(SetupPayloadSchema.safeParse(payload({ siteUrl: '' })).success).toBe(true);
    expect(SetupPayloadSchema.safeParse(payload({ siteUrl: 'https://acme.test' })).success).toBe(true);
  });

  it('keeps angle brackets in the admin name and trims siteUrl', () => {
    expect(SetupPayloadSchema.parse(payload({ adminName: 'Ro<ot>' })).adminName).toBe('Ro<ot>');
    expect(SetupPayloadSchema.parse(payload({ siteUrl: '  https://acme.test  ' })).siteUrl).toBe('https://acme.test');
  });

  it('strips angle brackets from site name and tagline', () => {
    const parsed = SetupPayloadSchema.parse(payload({ siteName: 'Acme <b>Press</b>', tagline: '<i>Tech</i>' }));
    expect(parsed.siteName).toBe('Acme bPress/b');
    expect(parsed.tagline).toBe('iTech/i');
  });

  it('requires, trims and bounds the bootstrap token', () => {
    expect(SetupPayloadSchema.parse(payload({ bootstrapToken: `  ${TOKEN}  ` })).bootstrapToken).toBe(TOKEN);
    expect(SetupPayloadSchema.safeParse(payload({ bootstrapToken: '   ' })).success).toBe(false);
    expect(SetupPayloadSchema.safeParse(payload({ bootstrapToken: 'x'.repeat(257) })).success).toBe(false);
    const { bootstrapToken: _omit, ...withoutToken } = payload();
    expect(SetupPayloadSchema.safeParse(withoutToken).success).toBe(false);
  });
});

describe('setup contracts: password validation', () => {
  it('never trims the password', () => {
    const parsed = SetupPayloadSchema.parse(payload({ adminPassword: `  ${PASSWORD}  ` }));
    expect(parsed.adminPassword).toBe(`  ${PASSWORD}  `);
  });

  it('rejects weak passwords', () => {
    const weak = [
      'short',
      'alllowercase1!',
      'NO_SYMBOLS_1234',
      'password1234!',
      'admin1234567!',
      `Aa1!${'x'.repeat(125)}`,
      `Aa1!${'é'.repeat(70)}`,
    ];
    for (const adminPassword of weak) {
      expect(validateStrongPassword(adminPassword).valid, adminPassword).toBe(false);
      expect(SetupPayloadSchema.safeParse(payload({ adminPassword })).success, adminPassword).toBe(false);
    }
    expect(validateStrongPassword(PASSWORD).valid).toBe(true);
  });

  it('never puts the password or token into an error message', () => {
    const secretPassword = 'weakpassword';
    const secretToken = `tok-${'z'.repeat(300)}`;
    const result = SetupPayloadSchema.safeParse(payload({ adminPassword: secretPassword, bootstrapToken: secretToken }));
    expect(result.success).toBe(false);
    const serialized = JSON.stringify(result.error?.issues ?? []);
    expect(serialized).not.toContain(secretPassword);
    expect(serialized).not.toContain(secretToken);
  });
});

describe('setup contracts: response schemas', () => {
  const metadata = {
    version: 1,
    installedAt: '2026-01-01T00:00:00.000Z',
    archetype: 'business-agency',
    siteName: 'Acme',
  };

  it('validates installed metadata and status responses', () => {
    expect(InstalledLockMetadataSchema.safeParse(metadata).success).toBe(true);
    expect(InstalledLockMetadataSchema.safeParse({ ...metadata, extra: 1 }).success).toBe(false);
    expect(
      UninstalledSetupStatusResponseSchema.safeParse({ installed: false, requiresBootstrapToken: true }).success,
    ).toBe(true);
    expect(
      UninstalledSetupStatusResponseSchema.safeParse({
        installed: false,
        requiresBootstrapToken: true,
        bootstrapToken: TOKEN,
      }).success,
    ).toBe(false);
    expect(
      SetupStatusResponseSchema.safeParse({ installed: true, requiresBootstrapToken: false, metadata }).success,
    ).toBe(true);
  });

  const result = {
    ok: true,
    installed: true,
    version: 1,
    installedAt: '2026-01-01T00:00:00.000Z',
    archetype: 'headless-api',
    presetId: 'midnight-ink',
    siteName: 'Acme',
    redirectTo: '/',
    seededCounts: { pages: 0 },
    durationMs: 120,
  };

  it('validates execution results and rejects leaked identifiers', () => {
    expect(SetupExecutionResultSchema.safeParse(result).success).toBe(true);
    for (const key of ['adminPassword', 'bootstrapToken', 'adminId', 'adminUserId']) {
      expect(SetupExecutionResultSchema.safeParse({ ...result, [key]: 'x' }).success, key).toBe(false);
    }
  });

  it('allows headlessSummary only for headless-api', () => {
    const summary = {
      schemaSlug: 'api_items',
      extEndpoint: '/api/ext/api_items',
      adminExtPath: '/admin/custom/ext/api_items',
      schemaBuilderPath: '/admin/custom/schema-builder',
      authLoginEndpoint: '/api/users/login',
      authHeader: 'Authorization: JWT <token>',
      recommendedCmsMode: 'headless',
    };
    expect(HeadlessSetupSummarySchema.safeParse(summary).success).toBe(true);
    expect(SetupExecutionResultSchema.safeParse({ ...result, headlessSummary: summary }).success).toBe(true);
    expect(
      SetupExecutionResultSchema.safeParse({ ...result, archetype: 'business-agency', headlessSummary: summary })
        .success,
    ).toBe(false);
  });
});

describe('setup contracts: browser safety', () => {
  it('has zero Node, Payload or Next imports', () => {
    const source = fs.readFileSync(path.resolve(__dirname, '../src/lib/setup/contracts.ts'), 'utf8');
    const imports = [...source.matchAll(/^\s*import[^;]*from\s+['"]([^'"]+)['"]/gm)].map((m) => m[1]);
    expect(imports).toEqual(['zod']);
    expect(source).not.toMatch(/node:|payload|next\//);
  });
});
