import { APIError } from 'payload';
import type { CollectionBeforeChangeHook, CollectionBeforeDeleteHook, CollectionConfig } from 'payload';
import { isAdmin, isInternalOrAdmin } from '@/lib/auth/access';

export const AUDIT_ACTIONS = ['create', 'update', 'delete', 'login', 'quiesce', 'rollback', 'backup.restore'] as const;
export type AuditAction = (typeof AUDIT_ACTIONS)[number];

export const AUDIT_DIFF_MAX_BYTES = 65_536;
const PREVIEW_CHARS = 2048;
const REDACTED = '[REDACTED]';

const SENSITIVE_KEY_PATTERN =
  /password|passphrase|token|secret|authorization|cookie|email|apikey|privatekey|salt|hash|credential|session|jwt|bearer/i;

/** Recursively redacts sensitive keys. Cyclic references become `[CIRCULAR]`. */
export function sanitizeAuditDiffJson(value: unknown): unknown {
  const ancestors = new WeakSet<object>();
  const walk = (node: unknown): unknown => {
    if (typeof node !== 'object' || node === null) return node;
    if (ancestors.has(node)) return '[CIRCULAR]';
    ancestors.add(node);
    try {
      if (Array.isArray(node)) return node.map(walk);
      const out: Record<string, unknown> = {};
      for (const [key, child] of Object.entries(node)) {
        out[key] = SENSITIVE_KEY_PATTERN.test(key) ? REDACTED : walk(child);
      }
      return out;
    } finally {
      ancestors.delete(node);
    }
  };
  return walk(value);
}

const byteLength = (s: string): number => Buffer.byteLength(s, 'utf8');

/** Replaces payloads whose serialized UTF-8 size exceeds the cap with a marker that also fits the cap. */
export function capAuditDiffJson(value: unknown): unknown {
  if (value === undefined || value === null) return value;
  let serialized: string;
  try {
    serialized = JSON.stringify(value) ?? 'null';
  } catch {
    serialized = '"[UNSERIALIZABLE]"';
  }
  const originalBytes = byteLength(serialized);
  if (originalBytes <= AUDIT_DIFF_MAX_BYTES) return value;

  let preview = serialized.slice(0, PREVIEW_CHARS);
  const last = preview.charCodeAt(preview.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) preview = preview.slice(0, -1);
  const build = () => ({ _truncated: true, originalBytes, maxBytes: AUDIT_DIFF_MAX_BYTES, preview });
  while (preview.length > 0 && byteLength(JSON.stringify(build())) > AUDIT_DIFF_MAX_BYTES) {
    preview = preview.slice(0, Math.floor(preview.length / 2));
  }
  return build();
}

const isAuditAction = (v: unknown): v is AuditAction => (AUDIT_ACTIONS as readonly unknown[]).includes(v);

export const auditLogsBeforeChangeHook: CollectionBeforeChangeHook = ({ data, operation, req }) => {
  if (operation !== 'create') {
    throw new APIError('Audit logs are immutable and cannot be updated.', 403, undefined, true);
  }
  const user = req?.user as { id?: string | number } | null | undefined;
  const ctx = (req?.context ?? {}) as { systemActorId?: unknown; auditAction?: unknown };
  const actorId =
    user?.id !== undefined && user?.id !== null
      ? String(user.id)
      : typeof ctx.systemActorId === 'string' && ctx.systemActorId.trim() !== ''
        ? ctx.systemActorId
        : 'system';
  const action = isAuditAction(ctx.auditAction) ? ctx.auditAction : data?.action;
  if (!isAuditAction(action)) {
    throw new APIError(`Audit action must be one of: ${AUDIT_ACTIONS.join(', ')}.`, 400, undefined, true);
  }
  const next: Record<string, unknown> = { ...data, actorId, action, timestamp: new Date().toISOString() };
  if (data?.diffJson !== undefined) next.diffJson = capAuditDiffJson(sanitizeAuditDiffJson(data.diffJson));
  return next;
};

export const auditLogsBeforeDeleteHook: CollectionBeforeDeleteHook = () => {
  throw new APIError('Audit logs are immutable and cannot be deleted.', 403, undefined, true);
};

export const AuditLogs: CollectionConfig = {
  slug: 'audit-logs',
  timestamps: true,
  admin: { useAsTitle: 'action', defaultColumns: ['action', 'entityCollection', 'documentId', 'actorId', 'timestamp'] },
  access: {
    read: isAdmin,
    create: isInternalOrAdmin,
    update: () => false,
    delete: () => false,
  },
  hooks: {
    beforeChange: [auditLogsBeforeChangeHook],
    beforeDelete: [auditLogsBeforeDeleteHook],
  },
  fields: [
    { name: 'action', type: 'select', required: true, options: [...AUDIT_ACTIONS] },
    { name: 'entityCollection', type: 'text', index: true },
    { name: 'documentId', type: 'text', index: true },
    { name: 'actorId', type: 'text', index: true },
    { name: 'timestamp', type: 'date', index: true },
    { name: 'diffJson', type: 'json' },
    { name: 'aiBatchId', type: 'text', index: true },
    { name: 'ipAddress', type: 'text' },
  ],
};
