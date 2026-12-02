import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { lexicalEditor } from '@payloadcms/richtext-lexical';
import sharp from 'sharp';
import type { Config } from 'payload';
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
