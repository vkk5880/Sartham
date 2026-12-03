import { randomBytes } from 'node:crypto';
import type { Payload, PayloadRequest } from 'payload';
import { trackActiveWriter } from '@/lib/lifecycle/quiesce';
import { qualifyTableName } from '@/lib/schemas/ddl';
import { executeRawSql, getActivePostgresSchema, getActiveSqlDialect } from '@/lib/schemas/migrationRunner';
import { consumeBootstrapToken, getOrCreateBootstrapToken, verifyBootstrapToken } from '@/lib/setup/bootstrapToken';
import {
  InstalledLockMetadataSchema,
  SetupExecutionResultSchema,
  SetupPayloadSchema,
  type InstalledLockMetadata,
  type SetupExecutionResult,
  type SetupStatusResponse,
} from '@/lib/setup/contracts';
import {
  SetupAlreadyInstalledError,
  SetupInProgressError,
  isSystemInstalled,
  readInstalledMetadata,
  repairInstalledLockfile,
  withSetupMutex,
  writeInstalledLockfileAtomic,
} from '@/lib/setup/lockfile';
import { dispatchSetupCompletedGatewayPurge, seedArchetypeData } from '@/lib/setup/seedData';

/**
 * First-boot orchestrator. Order: installed check, Zod parse, constant-time bootstrap token check, then
 * the local `.installed.lock` mutex and the DB singleton claim in `payload_kv`. The superadmin, the seed,
 * the completion audit record and the `installed` state commit in one transaction. `.installed`, token
 * consumption and the gateway purge happen strictly after commit.
 */

export const SETUP_STATE_KV_KEY = 'setup:singleton_state';
const STALE_CLAIM_MS = 5 * 60 * 1000;
const KV_TABLE = 'payload_kv';
const COMPLETION_ACTOR = 'system:first-boot-setup';
const LEGACY_ARCHETYPE = 'editorial-newsroom';

export type SetupSingletonState = 'fresh' | 'in_progress' | 'installed';

export interface SetupStateKvRecord {
  state: SetupSingletonState;
  claimToken?: string;
  claimedAt?: string;
  updatedAt: string;
  metadata?: InstalledLockMetadata;
}

export class SetupBootstrapTokenError extends Error {
  readonly status = 403;
  readonly code = 'INVALID_BOOTSTRAP_TOKEN';
  constructor(message = 'The bootstrap token is missing or invalid.') {
    super(message);
    this.name = 'SetupBootstrapTokenError';
  }
}

export interface GetSetupStatusInput {
  payload?: Payload;
}

export interface ExecuteFirstBootSetupInput {
  payload: Payload;
  /** Untrusted request body. Parsed with `SetupPayloadSchema`. */
  input: unknown;
  ipAddress?: string;
}

export type ExecuteFirstBootSetupResult = SetupExecutionResult;

export interface RecordSetupReplayBlockedInput {
  payload: Payload;
  ipAddress?: string;
}

type Rec = Record<string, unknown>;
type SqlOptions = { req?: PayloadRequest | null };

function kvTable(payload: Payload): string {
  return qualifyTableName(KV_TABLE, getActiveSqlDialect(payload), getActivePostgresSchema(payload));
}

/** `?` for SQLite text JSON, `?::jsonb` for PostgreSQL. */
function jsonParam(payload: Payload): string {
  return getActiveSqlDialect(payload) === 'postgres' ? '?::jsonb' : '?';
}

function parseRecord(raw: unknown): SetupStateKvRecord | null {
  let value: unknown = raw;
  if (typeof raw === 'string') {
    try {
      value = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (typeof value !== 'object' || value === null) return null;
  const rec = value as Rec;
  if (rec.state !== 'fresh' && rec.state !== 'in_progress' && rec.state !== 'installed') return null;
  const metadata = InstalledLockMetadataSchema.safeParse(rec.metadata);
  return {
    state: rec.state,
    ...(typeof rec.claimToken === 'string' ? { claimToken: rec.claimToken } : {}),
    ...(typeof rec.claimedAt === 'string' ? { claimedAt: rec.claimedAt } : {}),
    updatedAt: typeof rec.updatedAt === 'string' ? rec.updatedAt : new Date(0).toISOString(),
    ...(metadata.success ? { metadata: metadata.data } : {}),
  };
}

/** Returns the raw stored JSON (string on SQLite, object on PostgreSQL) for compare-and-set. */
async function readRawState(payload: Payload, options: SqlOptions = {}): Promise<{ raw: unknown; record: SetupStateKvRecord | null } | null> {
  const res = await executeRawSql(payload, `SELECT "data" FROM ${kvTable(payload)} WHERE "key" = ?`, [SETUP_STATE_KV_KEY], options);
  const row = res.rows[0];
  if (!row) return null;
  return { raw: row.data, record: parseRecord(row.data) };
}

const toParam = (raw: unknown): string => (typeof raw === 'string' ? raw : JSON.stringify(raw));

async function insertState(payload: Payload, record: SetupStateKvRecord, options: SqlOptions = {}): Promise<boolean> {
  try {
    await executeRawSql(
      payload,
      `INSERT INTO ${kvTable(payload)} ("key", "data") VALUES (?, ${jsonParam(payload)})`,
      [SETUP_STATE_KV_KEY, JSON.stringify(record)],
      options,
    );
    return true;
  } catch (error) {
    if (/unique|duplicate/i.test(String((error as Error)?.message ?? ''))) return false;
    throw error;
  }
}

/** Compare-and-set: writes `next` only if the stored value still equals `expectedRaw`. */
async function casState(payload: Payload, expectedRaw: unknown, next: SetupStateKvRecord, options: SqlOptions = {}): Promise<boolean> {
  const param = jsonParam(payload);
  const res = await executeRawSql(
    payload,
    `UPDATE ${kvTable(payload)} SET "data" = ${param} WHERE "key" = ? AND "data" = ${param}`,
    [JSON.stringify(next), SETUP_STATE_KV_KEY, toParam(expectedRaw)],
    options,
  );
  return res.rowsAffected > 0;
}

export async function readDbSetupState(payload: Payload, req?: PayloadRequest): Promise<SetupStateKvRecord | null> {
  return (await readRawState(payload, { req }))?.record ?? null;
}

async function readSiteName(payload: Payload): Promise<string> {
  try {
    const settings = (await payload.findGlobal({ slug: 'site-settings', depth: 0, overrideAccess: true })) as unknown as Rec;
    const name = typeof settings.siteName === 'string' ? settings.siteName.replace(/[<>]/g, '').trim().slice(0, 100) : '';
    return name.length > 0 ? name : 'Sartham';
  } catch {
    return 'Sartham';
  }
}

async function loadDefaultPayload(): Promise<Payload> {
  const [{ getPayload }, { default: config }] = await Promise.all([import('payload'), import('@/payload.config')]);
  return getPayload({ config });
}

/** Status for `GET /api/setup` and `/setup`. Lockfile and DB errors propagate (fail closed). */
export async function getSetupStatus(options: GetSetupStatusInput = {}): Promise<SetupStatusResponse> {
  const marker = await readInstalledMetadata();
  if (marker) return { installed: true, requiresBootstrapToken: false, metadata: marker };

  const payload = options.payload ?? (await loadDefaultPayload());
  const state = await readDbSetupState(payload);
  if (state?.state === 'installed' && state.metadata) {
    // Crash between commit and the marker write: rebuild the marker, never reseed.
    await repairInstalledLockfile(state.metadata);
    return { installed: true, requiresBootstrapToken: false, metadata: state.metadata };
  }

  const users = await payload.count({ collection: 'users', overrideAccess: true });
  if (users.totalDocs > 0) {
    // A site that has users but no setup record (installed before M6) is never reseeded.
    return {
      installed: true,
      requiresBootstrapToken: false,
      metadata: { version: 1, installedAt: state?.updatedAt ?? new Date(0).toISOString(), archetype: LEGACY_ARCHETYPE, siteName: await readSiteName(payload) },
    };
  }

  // Make sure a token exists. A newly created token is printed once to stdout for the operator.
  await getOrCreateBootstrapToken();
  return { installed: false, requiresBootstrapToken: true };
}

interface Claim {
  token: string;
  raw: string;
}

async function claimSingleton(payload: Payload): Promise<Claim> {
  const now = new Date();
  const token = randomBytes(16).toString('hex');
  const record: SetupStateKvRecord = { state: 'in_progress', claimToken: token, claimedAt: now.toISOString(), updatedAt: now.toISOString() };
  const raw = JSON.stringify(record);

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const current = await readRawState(payload);
    if (!current) {
      if (await insertState(payload, record)) return { token, raw };
      continue; // another host inserted first; re-read
    }
    const state = current.record;
    if (state?.state === 'installed') {
      if (state.metadata) await repairInstalledLockfile(state.metadata);
      throw new SetupAlreadyInstalledError();
    }
    if (state?.state === 'in_progress') {
      const claimedAt = Date.parse(state.claimedAt ?? '');
      if (Number.isFinite(claimedAt) && now.getTime() - claimedAt < STALE_CLAIM_MS) throw new SetupInProgressError();
    }
    if (await casState(payload, current.raw, record)) return { token, raw };
    throw new SetupInProgressError();
  }
  throw new SetupInProgressError();
}

async function releaseClaim(payload: Payload, claim: Claim): Promise<void> {
  const fresh: SetupStateKvRecord = { state: 'fresh', updatedAt: new Date().toISOString() };
  try {
    await casState(payload, claim.raw, fresh);
  } catch (error) {
    console.error(
      JSON.stringify({ level: 'error', event: 'setup_claim_release_failed', error: error instanceof Error ? error.name : 'Error' }),
    );
  }
}

function sessionHandle(payload: Payload, txId: unknown): unknown {
  const sessions = (payload.db as { sessions?: Record<string, { db?: unknown }> }).sessions;
  return txId === null || txId === undefined ? undefined : sessions?.[String(txId)]?.db;
}

/** Runs first-boot setup exactly once. Never returns or logs the password, the token or the admin id. */
export async function executeFirstBootSetup({ payload, input, ipAddress }: ExecuteFirstBootSetupInput): Promise<ExecuteFirstBootSetupResult> {
  const started = Date.now();
  // Cheap checks first (M6 Req 8.2): marker, input shape, token. Only then touch the database.
  if (await isSystemInstalled()) throw new SetupAlreadyInstalledError();
  const parsed = SetupPayloadSchema.parse(input);
  if (!(await verifyBootstrapToken(parsed.bootstrapToken))) throw new SetupBootstrapTokenError();

  const status = await getSetupStatus({ payload });
  if (status.installed) throw new SetupAlreadyInstalledError();

  return withSetupMutex(async () => {
    const claim = await claimSingleton(payload);
    const installedAt = new Date().toISOString();
    const metadata: InstalledLockMetadata = { version: 1, installedAt, archetype: parsed.archetype, siteName: parsed.siteName };

    let seed: Awaited<ReturnType<typeof seedArchetypeData>>;
    try {
      seed = await trackActiveWriter(async () => {
        const txId = await payload.db.beginTransaction();
        const req = { payload, transactionID: txId ?? undefined, context: {} } as unknown as PayloadRequest;
        try {
          const users = await payload.count({ collection: 'users', overrideAccess: true, req });
          if (users.totalDocs > 0) throw new SetupAlreadyInstalledError();

          const admin = (await payload.create({
            collection: 'users',
            data: { name: parsed.adminName, email: parsed.adminEmail, password: parsed.adminPassword, roles: ['superadmin'] } as never,
            overrideAccess: true,
            depth: 0,
            req,
          })) as unknown as Rec;

          const result = await seedArchetypeData({
            payload,
            archetype: parsed.archetype,
            siteName: parsed.siteName,
            tagline: parsed.tagline,
            siteUrl: parsed.siteUrl || undefined,
            presetId: parsed.presetId,
            adminUserId: admin.id as string | number,
            req,
            txClient: sessionHandle(payload, txId),
            reuseActiveWriterScope: true,
            skipPostCommitPurge: true,
          });

          await payload.create({
            collection: 'audit-logs',
            data: {
              action: 'create',
              entityCollection: 'setup',
              documentId: 'setup',
              diffJson: {
                event: 'first_boot_setup_completed',
                archetype: parsed.archetype,
                presetId: result.presetId,
                seededCounts: result.seededCounts,
              },
              ...(ipAddress ? { ipAddress } : {}),
            } as never,
            overrideAccess: true,
            req,
            context: { systemActorId: COMPLETION_ACTOR, auditAction: 'create' },
          });

          const installed: SetupStateKvRecord = { state: 'installed', updatedAt: installedAt, metadata };
          if (!(await casState(payload, claim.raw, installed, { req }))) throw new SetupInProgressError();

          if (txId !== null && txId !== undefined) await payload.db.commitTransaction(txId);
          return result;
        } catch (error) {
          if (txId !== null && txId !== undefined) await payload.db.rollbackTransaction(txId).catch(() => undefined);
          throw error;
        }
      });
    } catch (error) {
      await releaseClaim(payload, claim);
      throw error;
    }

    // Strictly after commit.
    await writeInstalledLockfileAtomic(metadata);
    await consumeBootstrapToken();
    const gatewaySync = await dispatchSetupCompletedGatewayPurge(payload);

    return SetupExecutionResultSchema.parse({
      ok: true,
      installed: true,
      version: 1,
      installedAt,
      archetype: parsed.archetype,
      presetId: parsed.presetId,
      siteName: parsed.siteName,
      redirectTo: '/',
      seededCounts: seed.seededCounts,
      durationMs: Date.now() - started,
      ...(seed.headlessSummary ? { headlessSummary: seed.headlessSummary } : {}),
      ...(gatewaySync.pending ? { gatewaySyncPending: true } : {}),
    });
  });
}

/** Appends an immutable `setup_replay_blocked` audit record. Callers ignore its errors. */
export async function recordSetupReplayBlocked({ payload, ipAddress }: RecordSetupReplayBlockedInput): Promise<void> {
  await payload.create({
    collection: 'audit-logs',
    data: {
      action: 'login',
      entityCollection: 'setup',
      documentId: 'setup',
      diffJson: { event: 'setup_replay_blocked', status: 403 },
      ...(ipAddress ? { ipAddress } : {}),
    } as never,
    overrideAccess: true,
    context: { systemActorId: 'anonymous', auditAction: 'login' },
  });
}
