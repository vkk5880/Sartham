import fs from 'node:fs';
import path from 'node:path';
import type { Payload, PayloadRequest } from 'payload';
import {
  CustomSchemaSlugSchema,
  PluginSchemaDeclarationSchema,
  RESERVED_COLLECTION_SLUGS,
} from '@sartham/sdk/schemas/customEntryContracts';
import { getCmsDataDir } from '@/lib/paths';
import { SchemaLifecycleError, evolveSchema, findSchemaBySlug, publishSchema } from '@/lib/schemas/schemaLifecycle';

/**
 * Provisions the schemas a plugin declares in `$CMS_DATA_DIR/plugins/<pluginId>/manifest.json`.
 * A plugin only touches schemas it owns, and every write goes through the schema lifecycle.
 */

export const PLUGIN_ID_REGEX = /^[a-z][a-z0-9-]{1,62}$/;
export const MAX_PLUGIN_MANIFEST_BYTES = 2 * 1024 * 1024;

export class PluginProvisionError extends Error {
  readonly status: 400 | 403 | 409;
  constructor(status: 400 | 403 | 409, message: string) {
    super(message);
    this.name = 'PluginProvisionError';
    this.status = status;
  }
}

export function assertValidPluginId(pluginId: unknown): string {
  if (typeof pluginId !== 'string' || /[./\\\0]/.test(pluginId) || !PLUGIN_ID_REGEX.test(pluginId)) {
    throw new PluginProvisionError(400, 'Invalid plugin id.');
  }
  return pluginId;
}

function lstatOrNull(p: string): fs.Stats | null {
  try {
    return fs.lstatSync(p);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

export interface LoadPluginManifestOptions {
  pluginsRoot?: string;
}

/** `lstat` on the root, the plugin directory and the manifest before any byte is read. */
export function loadPluginManifestSafe(pluginId: string, options: LoadPluginManifestOptions = {}) {
  const id = assertValidPluginId(pluginId);
  const root = options.pluginsRoot ?? path.join(getCmsDataDir(), 'plugins');
  const rootStat = lstatOrNull(root);
  if (!rootStat) throw new PluginProvisionError(400, 'The plugins directory does not exist.');
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) throw new PluginProvisionError(403, 'The plugins root must be a real directory.');
  const dir = path.join(root, id);
  const dirStat = lstatOrNull(dir);
  if (!dirStat) throw new PluginProvisionError(400, `Plugin "${id}" is not installed.`);
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) throw new PluginProvisionError(403, `Plugin "${id}" must not be a symlink.`);
  const manifestPath = path.join(dir, 'manifest.json');
  const manifestStat = lstatOrNull(manifestPath);
  if (!manifestStat) throw new PluginProvisionError(400, `Plugin "${id}" has no manifest.json.`);
  if (manifestStat.isSymbolicLink() || !manifestStat.isFile()) throw new PluginProvisionError(403, `The manifest of "${id}" must not be a symlink.`);
  const realRoot = fs.realpathSync(root);
  const realManifest = fs.realpathSync(manifestPath);
  if (!realManifest.startsWith(realRoot + path.sep)) throw new PluginProvisionError(403, 'The manifest escapes the plugins root.');
  if (manifestStat.size > MAX_PLUGIN_MANIFEST_BYTES) throw new PluginProvisionError(400, 'The manifest is larger than 2 MB.');

  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(realManifest, 'utf8'));
  } catch {
    throw new PluginProvisionError(400, 'The manifest is not valid JSON.');
  }
  const manifest = raw as { id?: unknown; schemas?: unknown };
  if (manifest?.id !== id) throw new PluginProvisionError(403, 'The manifest id does not match the plugin directory.');
  // Owners are forced, so a spoofed owner is refused before schema parsing applies defaults.
  for (const schema of Array.isArray(manifest.schemas) ? manifest.schemas : []) {
    const s = schema as { ownerKind?: unknown; ownerId?: unknown; slug?: unknown };
    if (typeof s.slug === 'string' && (RESERVED_COLLECTION_SLUGS.includes(s.slug) || s.slug === 'custom' || s.slug.startsWith('ext_'))) {
      throw new PluginProvisionError(409, `Slug "${s.slug}" is reserved.`);
    }
    if ((s.ownerKind !== undefined && s.ownerKind !== 'plugin') || (s.ownerId !== undefined && s.ownerId !== id)) {
      throw new PluginProvisionError(403, `Plugin "${id}" may only declare schemas it owns.`);
    }
  }
  const forced = {
    ...(manifest as Record<string, unknown>),
    schemas: (Array.isArray(manifest.schemas) ? manifest.schemas : []).map((s) => ({ ...(s as Record<string, unknown>), ownerKind: 'plugin', ownerId: id })),
  };
  const parsed = PluginSchemaDeclarationSchema.safeParse(forced);
  if (!parsed.success) {
    throw new PluginProvisionError(400, `Invalid manifest: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`);
  }
  return parsed.data;
}

export interface PluginSchemaProvisionOutcome {
  slug: string;
  action: 'created' | 'updated' | 'unchanged';
  schemaVersion: number;
}

export interface ProvisionPluginSchemasOptions extends LoadPluginManifestOptions {
  req?: PayloadRequest;
}

/** Idempotent: an identical manifest returns `unchanged` with no version bump and no DDL. */
export async function provisionPluginSchemas(
  payload: Payload,
  pluginId: string,
  options: ProvisionPluginSchemasOptions = {},
): Promise<PluginSchemaProvisionOutcome[]> {
  const manifest = loadPluginManifestSafe(pluginId, options);
  const core = new Set(Object.keys(payload.collections ?? {}));
  const out: PluginSchemaProvisionOutcome[] = [];

  for (const declared of manifest.schemas) {
    if (!CustomSchemaSlugSchema.safeParse(declared.slug).success || RESERVED_COLLECTION_SLUGS.includes(declared.slug) || core.has(declared.slug)) {
      throw new PluginProvisionError(409, `Slug "${declared.slug}" is reserved.`);
    }
    const existing = await findSchemaBySlug(payload, declared.slug, options.req);
    if (existing && (existing.ownerKind !== 'plugin' || existing.ownerId !== manifest.id)) {
      throw new PluginProvisionError(409, `Slug "${declared.slug}" is owned by someone else.`);
    }
    if (existing && existing.storageEngine !== declared.storageEngine) {
      throw new PluginProvisionError(409, `The storage engine of "${declared.slug}" cannot change.`);
    }
    try {
      const result = existing
        ? await evolveSchema(payload, { definition: declared, expectedSchemaVersion: existing.schemaVersion, req: options.req })
        : await publishSchema(payload, { definition: declared, req: options.req });
      out.push({
        slug: declared.slug,
        action: result.unchanged ? 'unchanged' : result.created ? 'created' : 'updated',
        schemaVersion: result.schema.schemaVersion,
      });
    } catch (error) {
      if (error instanceof SchemaLifecycleError && (error.status === 400 || error.status === 403 || error.status === 409)) {
        throw new PluginProvisionError(error.status, error.message);
      }
      throw error;
    }
  }
  return out;
}
