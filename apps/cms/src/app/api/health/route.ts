import { NextResponse } from 'next/server';
import { getPayload } from 'payload';
import config from '@/payload.config';
import { checkDatabaseConnectivity, type DatabaseProbeTarget } from '@/db';
import { assertSchemaCurrent } from '@/db/migrations';
import { isQuiescing } from '@/lib/lifecycle/quiesce';
import { getWorkerInfo, type WorkerInfo } from '@/lib/worker';

export const dynamic = 'force-dynamic';

const DEFAULT_PROBE_TIMEOUT_MS = 2000;
const MAX_PROBE_TIMEOUT_MS = 30_000;
/** A passing schema check is reused for this long. A failure is never latched. */
const HEALTH_SCHEMA_LATCH_MS = 30_000;
/** Keyed by the live adapter object, so a new adapter (restart, restore, tests) starts unlatched. */
const schemaLatch = new WeakMap<object, number>();

type Reason =
  | 'ok'
  | 'draining'
  | 'db_disconnected'
  | 'db_timeout'
  | 'schema_outdated'
  | 'worker_misconfigured';

class ProbeTimeout extends Error {}

function resolveTimeoutMs(): number {
  const raw = process.env.HEALTH_PROBE_TIMEOUT_MS?.trim();
  if (!raw || !/^\d+$/.test(raw)) return DEFAULT_PROBE_TIMEOUT_MS;
  const value = Number(raw);
  if (value < 1) return DEFAULT_PROBE_TIMEOUT_MS;
  return Math.min(value, MAX_PROBE_TIMEOUT_MS);
}

function resolveDriver(): 'sqlite' | 'postgres' | 'unknown' {
  const raw = process.env.DB_DRIVER?.trim().toLowerCase();
  if (!raw || raw === 'sqlite') return 'sqlite';
  if (raw === 'postgres') return 'postgres';
  return 'unknown';
}

function readWorker(): WorkerInfo | null {
  try {
    return getWorkerInfo();
  } catch {
    return null;
  }
}

interface ProbeOutcome {
  db: 'connected' | 'disconnected';
  schema: 'current' | 'outdated';
  timedOut: boolean;
}

async function runProbe(): Promise<{ db: boolean; schema: boolean }> {
  const payload = await getPayload({ config });
  const result = await checkDatabaseConnectivity(payload.db as unknown as DatabaseProbeTarget);
  if (!result.connected) return { db: false, schema: false };
  try {
    const target = payload.db as unknown as object;
    const latchedUntil = schemaLatch.get(target);
    if (latchedUntil === undefined || Date.now() >= latchedUntil) {
      schemaLatch.delete(target);
      await assertSchemaCurrent();
      schemaLatch.set(target, Date.now() + HEALTH_SCHEMA_LATCH_MS);
    }
    return { db: true, schema: true };
  } catch {
    return { db: true, schema: false };
  }
}

async function probeBounded(): Promise<ProbeOutcome> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new ProbeTimeout()), resolveTimeoutMs());
    });
    const result = await Promise.race([runProbe(), timeout]);
    return {
      db: result.db ? 'connected' : 'disconnected',
      schema: result.schema ? 'current' : 'outdated',
      timedOut: false,
    };
  } catch (error) {
    return { db: 'disconnected', schema: 'outdated', timedOut: error instanceof ProbeTimeout };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export async function GET(): Promise<NextResponse> {
  const worker = readWorker();
  const probe = await probeBounded();
  const draining = isQuiescing();

  let reason: Reason = 'ok';
  if (!worker) reason = 'worker_misconfigured';
  else if (probe.timedOut) reason = 'db_timeout';
  else if (probe.db !== 'connected') reason = 'db_disconnected';
  else if (probe.schema !== 'current') reason = 'schema_outdated';
  else if (draining) reason = 'draining';

  const healthy = reason === 'ok';
  return NextResponse.json(
    {
      status: healthy ? 'healthy' : 'unhealthy',
      db: probe.db,
      schema: probe.schema,
      draining,
      reason,
      driver: resolveDriver(),
      ...(worker ?? {}),
      uptime: process.uptime(),
      timestamp: new Date().toISOString(),
    },
    { status: healthy ? 200 : 503, headers: { 'Cache-Control': 'no-store' } },
  );
}
