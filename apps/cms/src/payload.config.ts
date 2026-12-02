import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { lexicalEditor } from '@payloadcms/richtext-lexical';
import sharp from 'sharp';
import { buildConfig } from 'payload';
import type { Config } from 'payload';
import { AuditLogs } from '@/collections/AuditLogs';
import { Jobs } from '@/collections/Jobs';
import { Media } from '@/collections/Media';
import { PendingApprovals } from '@/collections/PendingApprovals';
import { Pages } from '@/collections/Pages';
import { Posts } from '@/collections/Posts';
import { Users } from '@/collections/Users';
import { getDatabaseAdapter, runDatabasePreflight } from '@/db';

const MIN_SECRET_LENGTH = 32;
// Deterministic bootstrap value for local development and tests only. Never used in production.
const NON_PRODUCTION_FALLBACK_SECRET = 'sartham-local-dev-payload-secret-not-for-production';

const dirname = path.dirname(fileURLToPath(import.meta.url));

export function resolvePayloadSecret(): string {
  const secret = process.env.PAYLOAD_SECRET?.trim() ?? '';
  const isProduction = process.env.NODE_ENV === 'production';

  if (!secret) {
    if (isProduction) {
      throw new Error('[PAYLOAD CONFIG ERROR] PAYLOAD_SECRET is required in production.');
    }
    return NON_PRODUCTION_FALLBACK_SECRET;
  }
  if (secret.length < MIN_SECRET_LENGTH) {
    throw new Error(
      `[PAYLOAD CONFIG ERROR] PAYLOAD_SECRET must be at least ${MIN_SECRET_LENGTH} characters.`,
    );
  }
  return secret;
}

/** Runtime-only storage preflight. Skipped while `next build` evaluates the config. */
export async function onInitDatabasePreflight(): Promise<void> {
  if (process.env.NEXT_PHASE === 'phase-production-build') return;
  runDatabasePreflight();
}

export function getBasePayloadConfig(): Pick<Config, 'db' | 'editor' | 'onInit' | 'secret' | 'sharp' | 'typescript'> {
  return {
    db: getDatabaseAdapter(),
    editor: lexicalEditor(),
    onInit: onInitDatabasePreflight,
    secret: resolvePayloadSecret(),
    sharp,
    typescript: { outputFile: path.resolve(dirname, 'payload-types.ts') },
  };
}

/** The seven V1-M1 core collections. Later milestones append their own. */
export const CORE_COLLECTIONS = [Users, Media, Pages, Posts, AuditLogs, PendingApprovals, Jobs];

export default buildConfig({
  ...getBasePayloadConfig(),
  admin: { user: Users.slug },
  collections: CORE_COLLECTIONS,
});
