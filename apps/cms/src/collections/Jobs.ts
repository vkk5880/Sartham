import { APIError } from 'payload';
import type { CollectionBeforeChangeHook, CollectionConfig } from 'payload';
import { isAdmin, isEditorOrAdmin, isInternalOrAdmin } from '@/lib/auth/access';
import { V1_JOB_TYPES } from '@/lib/jobs/runner';

const JOB_STATUSES = ['queued', 'processing', 'completed', 'failed', 'cancelled'] as const;
const TERMINAL = new Set(['completed', 'failed', 'cancelled']);
const ACTIVE = new Set(['queued', 'processing']);

/** Terminal jobs never slip back to `queued` or `processing` unless `context.allowRetryReset` is set. */
export const enforceJobsTerminalStateHook: CollectionBeforeChangeHook = ({ data, operation, originalDoc, req }) => {
  if (operation !== 'update') return data;
  const next: Record<string, unknown> = { ...data };
  const from = originalDoc?.status as string | undefined;
  const to = next.status as string | undefined;

  if (from && TERMINAL.has(from) && to && ACTIVE.has(to)) {
    if (req?.context?.allowRetryReset !== true) {
      throw new APIError(`A ${from} job cannot return to ${to}.`, 409, undefined, true);
    }
    next.leaseToken = null;
    next.workerId = null;
    next.leaseUntil = null;
  }

  if (to === 'cancelled' && from !== 'cancelled' && !next.cancelledAt && !originalDoc?.cancelledAt) {
    next.cancelledAt = new Date().toISOString();
  }
  return next;
};

export const Jobs: CollectionConfig = {
  slug: 'jobs',
  timestamps: true,
  admin: { useAsTitle: 'type', defaultColumns: ['type', 'status', 'attempts', 'updatedAt'] },
  access: {
    read: isEditorOrAdmin,
    create: isInternalOrAdmin,
    update: isInternalOrAdmin,
    delete: isAdmin,
  },
  hooks: { beforeChange: [enforceJobsTerminalStateHook] },
  indexes: [{ fields: ['status', 'leaseUntil', 'nextRunAt'] }],
  fields: [
    { name: 'type', type: 'select', required: true, index: true, options: [...V1_JOB_TYPES, 'email'] },
    { name: 'idempotencyKey', type: 'text', unique: true, index: true },
    { name: 'status', type: 'select', required: true, index: true, defaultValue: 'queued', options: [...JOB_STATUSES] },
    { name: 'attempts', type: 'number', defaultValue: 0, min: 0 },
    { name: 'maxAttempts', type: 'number', defaultValue: 3, min: 1 },
    { name: 'nextRunAt', type: 'date' },
    { name: 'leaseToken', type: 'text', unique: true },
    { name: 'heartbeatAt', type: 'date' },
    { name: 'cancelledAt', type: 'date' },
    { name: 'workerId', type: 'text', index: true },
    { name: 'leaseUntil', type: 'date', index: true },
    { name: 'checkpointJson', type: 'json' },
    { name: 'aiBatchId', type: 'text', index: true },
    { name: 'payload', type: 'json' },
    { name: 'error', type: 'textarea' },
  ],
};
