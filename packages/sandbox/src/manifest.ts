import { z } from 'zod';
import {
  CustomSchemaDefinitionSchema,
  PluginCapabilityScopeSchema,
  PluginRuntimeSchema,
} from '@sartham/sdk/schemas/customEntryContracts';

export const ALLOWED_PLUGIN_LICENSES = ['MIT', 'Apache-2.0', 'BSD-3-Clause'] as const;

/** Slugs that collide with core routes, collections or system namespaces. */
export const RESERVED_PLUGIN_SLUGS: ReadonlySet<string> = new Set([
  'admin',
  'api',
  'audit-logs',
  'custom',
  'ext',
  'jobs',
  'media',
  'pages',
  'pending-approvals',
  'plugins',
  'posts',
  'runtime',
  'setup',
  'system',
  'themes',
  'users',
]);

export const SafePluginSlugSchema = z
  .string()
  .regex(/^[a-z][a-z0-9-]{1,62}$/, 'Plugin slug must be lowercase kebab-case, 2-63 characters')
  .refine((slug) => !RESERVED_PLUGIN_SLUGS.has(slug), 'Plugin slug is reserved');

export const SafePluginEntrypointSchema = z
  .string()
  .min(1)
  .max(200)
  .refine(
    (p) =>
      !p.startsWith('/') &&
      !p.includes('\\') &&
      !p.includes('%') &&
      !p.includes('\0') &&
      !p.split('/').some((segment) => segment === '..' || segment === '.' || segment === ''),
    'Entrypoint must be a safe relative path',
  );

export const PluginLicenseSchema = z.enum(ALLOWED_PLUGIN_LICENSES);

const DOMAIN = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

export const SafeNetworkDomainSchema = z
  .string()
  .min(1)
  .max(253)
  .transform((d) => d.toLowerCase())
  .refine((d) => !d.includes('*'), 'Wildcard domains are not allowed')
  .refine((d) => DOMAIN.test(d), 'Must be a public DNS host name');

const SLUG_PART = '[a-z][a-z0-9_-]{0,62}';
const EXPANDED_CAPABILITY = new RegExp(
  [
    `^collections:${SLUG_PART}:(?:read|write)$`,
    '^payments:driver$',
    '^email:driver$',
    '^paywalls:entitlement$',
    `^webhooks:${SLUG_PART}$`,
    '^jobs:schedule$',
    '^network:(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\\.)+[a-z]{2,63}$',
    '^entries:read$',
    '^notify$',
  ].join('|'),
);

/** Accepts the V1 base scopes from the SDK plus the V2 expanded scope grammar. */
export const PluginCapabilitySchema = z
  .string()
  .min(1)
  .max(300)
  .refine(
    (scope) => PluginCapabilityScopeSchema.safeParse(scope).success || EXPANDED_CAPABILITY.test(scope),
    'Unknown or malformed capability scope',
  );

export const PluginEntrypointsSchema = z
  .strictObject({
    server: SafePluginEntrypointSchema.optional(),
    ui: SafePluginEntrypointSchema.optional(),
    styles: SafePluginEntrypointSchema.optional(),
  })
  .refine((e) => Boolean(e.server || e.ui), 'At least one of server or ui is required');

const SemverSchema = z.string().regex(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/, 'Version must be semver');

export const PluginManifestSchema = z
  .strictObject({
    slug: SafePluginSlugSchema,
    name: z.string().min(1).max(200).optional(),
    version: SemverSchema,
    license: PluginLicenseSchema,
    runtime: PluginRuntimeSchema,
    capabilities: z.array(PluginCapabilitySchema).max(128).default([]),
    networkAllowlist: z.array(SafeNetworkDomainSchema).max(64).default([]),
    marketplaceSignature: z.string().min(1).max(4096).optional(),
    entrypoints: PluginEntrypointsSchema,
    schemas: z.array(CustomSchemaDefinitionSchema).max(32).optional(),
    checksums: z.record(SafePluginEntrypointSchema, z.string().regex(/^[a-f0-9]{64}$/)).optional(),
  })
  .superRefine((manifest, ctx) => {
    for (const [i, schema] of (manifest.schemas ?? []).entries()) {
      if (schema.ownerKind !== 'plugin') {
        ctx.addIssue({ code: 'custom', path: ['schemas', i, 'ownerKind'], message: "Plugin schemas must use ownerKind 'plugin'" });
      }
    }
    if (new Set(manifest.capabilities).size !== manifest.capabilities.length) {
      ctx.addIssue({ code: 'custom', path: ['capabilities'], message: 'Duplicate capability' });
    }
  });

export type PluginManifest = z.infer<typeof PluginManifestSchema>;

export function parsePluginManifest(raw: unknown): PluginManifest {
  return PluginManifestSchema.parse(raw);
}
