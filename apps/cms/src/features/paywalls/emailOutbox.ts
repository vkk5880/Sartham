/**
 * Durable email outbox on the M1 `jobs` collection. A job is created inside the caller's transaction, so a
 * rollback leaves no job. Delivery happens later, under the M1 fenced lease, never inside the transaction.
 */
import { randomUUID } from 'node:crypto';
import {
  EmailDeliveryError,
  EmailMessageSchema,
  type EmailDriver,
  type EmailMessage,
} from '@sartham/sdk/features/paywalls';
import { claimNextJob, completeJob, failJob, type JobLeaseDb, type LeaseDriver } from '@/lib/jobs/lease';
import { registerJobHandler } from '@/lib/jobs/runner';
import { classifyEmailError, createEmailDriver } from './emailAdapter';

export const EMAIL_JOB_TYPE = 'email' as const;
const DEFAULT_MAX_ATTEMPTS = 5;
const MAX_KEY_LENGTH = 200;
const DEFAULT_LEASE_MS = 60_000;

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec => typeof v === 'object' && v !== null;

export interface OutboxPayload {
  find(args: Rec): Promise<{ docs: unknown[] }>;
  create(args: Rec): Promise<unknown>;
  findGlobal?(args: Rec): Promise<unknown>;
  db?: unknown;
}

export interface EnqueueEmailJobInput {
  payload: OutboxPayload;
  req?: unknown;
  idempotencyKey: string;
  message: EmailMessage;
  maxAttempts?: number;
}

async function findByKey(input: EnqueueEmailJobInput): Promise<Rec | undefined> {
  const found = await input.payload.find({
    collection: 'jobs',
    where: { idempotencyKey: { equals: input.idempotencyKey } },
    limit: 1,
    depth: 0,
    pagination: false,
    overrideAccess: true,
    ...(input.req ? { req: input.req } : {}),
  });
  const doc = found.docs[0];
  return isRec(doc) ? doc : undefined;
}

const isUniqueViolation = (error: unknown): boolean => {
  const text = `${isRec(error) ? String(error.message ?? '') : ''} ${isRec(error) && isRec(error.cause) ? String(error.cause.message ?? '') : ''}`;
  return /unique|duplicate key|constraint/i.test(text);
};

/** Creates the job in the caller's transaction. The same key twice returns the first job. */
export async function enqueueEmailJob(input: EnqueueEmailJobInput): Promise<Rec> {
  const key = input.idempotencyKey?.trim();
  if (!key || key.length > MAX_KEY_LENGTH) throw new Error('[EMAIL OUTBOX ERROR] idempotencyKey must be 1 to 200 characters.');
  const message = EmailMessageSchema.parse(input.message);
  const existing = await findByKey({ ...input, idempotencyKey: key });
  if (existing) return existing;
  try {
    const created = await input.payload.create({
      collection: 'jobs',
      data: {
        type: EMAIL_JOB_TYPE,
        status: 'queued',
        idempotencyKey: key,
        maxAttempts: input.maxAttempts ?? DEFAULT_MAX_ATTEMPTS,
        payload: { message },
      },
      overrideAccess: true,
      ...(input.req ? { req: input.req } : {}),
    });
    return created as Rec;
  } catch (error) {
    if (isUniqueViolation(error)) {
      const raced = await findByKey({ ...input, idempotencyKey: key });
      if (raced) return raced;
    }
    throw error;
  }
}

function messageOf(job: { payload?: unknown }): EmailMessage {
  const raw = isRec(job.payload) ? job.payload.message : undefined;
  const parsed = EmailMessageSchema.safeParse(raw);
  if (!parsed.success) throw new EmailDeliveryError('Email job payload is invalid', 'permanent');
  return parsed.data;
}

export interface EmailJobHandlerOptions {
  payload?: OutboxPayload;
  driver?: EmailDriver;
}

async function sendJobMessage(message: EmailMessage, options: EmailJobHandlerOptions): Promise<void> {
  const driver = options.driver ?? (await createEmailDriver({ payload: options.payload as never }));
  try {
    await driver.send(message);
  } catch (error) {
    throw classifyEmailError(error, driver.id);
  }
}

/** Registers the `'email'` handler with the M1 job runner. Overwrites a previous registration. */
export function registerEmailJobHandler(options: EmailJobHandlerOptions = {}): void {
  registerJobHandler(
    EMAIL_JOB_TYPE,
    async ({ job }) => {
      await sendJobMessage(messageOf(job), options);
      return { delivered: true };
    },
    { overwrite: true },
  );
}

export interface ProcessEmailJobBatchInput extends EmailJobHandlerOptions {
  payload: OutboxPayload & { db: JobLeaseDb };
  workerId?: string;
  limit?: number;
  leaseDurationMs?: number;
  dbDriver?: LeaseDriver;
  now?: Date | number;
}

export interface ProcessEmailJobBatchResult {
  claimed: number;
  delivered: number;
  requeued: number;
  failed: number;
}

/** Claims and delivers up to `limit` email jobs. Other job types are never claimed. */
export async function processEmailJobBatch(input: ProcessEmailJobBatchInput): Promise<ProcessEmailJobBatchResult> {
  const workerId = input.workerId ?? `email-${randomUUID()}`;
  const dbDriver: LeaseDriver = input.dbDriver ?? (process.env.DB_DRIVER?.trim().toLowerCase() === 'postgres' ? 'postgres' : 'sqlite');
  const result: ProcessEmailJobBatchResult = { claimed: 0, delivered: 0, requeued: 0, failed: 0 };
  const limit = Math.max(1, Math.min(input.limit ?? 10, 100));

  for (let i = 0; i < limit; i += 1) {
    const job = await claimNextJob({
      db: input.payload.db,
      driver: dbDriver,
      workerId,
      leaseDurationMs: input.leaseDurationMs ?? DEFAULT_LEASE_MS,
      types: [EMAIL_JOB_TYPE],
      ...(input.now !== undefined ? { now: input.now } : {}),
    });
    if (!job) break;
    result.claimed += 1;
    const fence = { db: input.payload.db, driver: dbDriver, jobId: job.id, workerId, leaseToken: job.leaseToken };
    try {
      await sendJobMessage(messageOf(job), { payload: input.payload, driver: input.driver });
      await completeJob(fence);
      result.delivered += 1;
    } catch (error) {
      const classified = classifyEmailError(error, 'email');
      const permanent = classified.kind !== 'transient';
      const after = await failJob({ ...fence, error: classified.message, permanent });
      if (after.status === 'queued') result.requeued += 1;
      else result.failed += 1;
    }
  }
  return result;
}
