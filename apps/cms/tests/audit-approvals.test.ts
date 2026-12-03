import { describe, expect, it } from 'vitest';
import {
  AUDIT_ACTIONS,
  AUDIT_DIFF_MAX_BYTES,
  AuditLogs,
  auditLogsBeforeChangeHook,
  auditLogsBeforeDeleteHook,
  capAuditDiffJson,
  sanitizeAuditDiffJson,
} from '@/collections/AuditLogs';
import {
  APPROVAL_STATUSES,
  PendingApprovals,
  pendingApprovalsBeforeChangeHook,
} from '@/collections/PendingApprovals';

const reqFor = (roles?: string[], extra: Record<string, unknown> = {}) =>
  ({ user: roles ? { id: 7, roles } : undefined, context: {}, ...extra }) as any;
const field = (c: any, name: string): Record<string, any> => c.fields.find((f: any) => f.name === name);
const aAccess = AuditLogs.access as Record<string, (a: any) => any>;
const pAccess = PendingApprovals.access as Record<string, (a: any) => any>;

describe('AuditLogs config', () => {
  it('has slug, timestamps and fields', () => {
    expect(AuditLogs.slug).toBe('audit-logs');
    expect(AuditLogs.timestamps).not.toBe(false);
    expect(AUDIT_ACTIONS).toEqual(['create', 'update', 'delete', 'login', 'quiesce', 'rollback', 'backup.restore']);
    for (const n of ['action', 'entityCollection', 'documentId', 'actorId', 'timestamp', 'diffJson', 'ipAddress']) {
      expect(field(AuditLogs, n)).toBeDefined();
    }
    expect(field(AuditLogs, 'diffJson').type).toBe('json');
    expect(field(AuditLogs, 'aiBatchId')).toMatchObject({ index: true });
  });
  it('update and delete access are false even for superadmin', () => {
    const req = reqFor(['superadmin']);
    expect(aAccess.update({ req })).toBe(false);
    expect(aAccess.delete({ req })).toBe(false);
  });
  it('read needs admin; create rejects anonymous', async () => {
    expect(aAccess.read({ req: reqFor(['editor']) })).toBe(false);
    expect(aAccess.read({ req: reqFor(['superadmin']) })).toBe(true);
    const anon = { ...reqFor(), headers: new Headers() };
    expect(await aAccess.create({ req: anon })).toBe(false);
    expect(await aAccess.create({ req: { ...reqFor(['superadmin']), headers: new Headers() } })).toBe(true);
  });
});

describe('AuditLogs hooks', () => {
  const beforeChange = auditLogsBeforeChangeHook as any;
  it('is wired into the collection', () => {
    expect(AuditLogs.hooks?.beforeChange).toContain(auditLogsBeforeChangeHook);
    expect(AuditLogs.hooks?.beforeDelete).toContain(auditLogsBeforeDeleteHook);
  });
  it('throws on update and on delete', () => {
    expect(() => beforeChange({ operation: 'update', data: {}, req: reqFor(['superadmin']) })).toThrow(/immutable/i);
    expect(() => (auditLogsBeforeDeleteHook as any)({ req: reqFor(['superadmin']), id: 1 })).toThrow(/immutable/i);
  });
  it('derives actor, action and timestamp server-side', () => {
    const before = Date.now();
    const out = beforeChange({
      operation: 'create',
      req: reqFor(['editor'], { context: { auditAction: 'rollback' } }),
      data: { actorId: 'spoof', action: 'login', timestamp: '1999-01-01T00:00:00.000Z', entityCollection: 'pages' },
    });
    expect(out.actorId).toBe('7');
    expect(out.action).toBe('rollback');
    expect(Date.parse(out.timestamp)).toBeGreaterThanOrEqual(before);
  });
  it('falls back to systemActorId, then "system", and validates client action', () => {
    const sys = beforeChange({ operation: 'create', req: reqFor(undefined, { context: { systemActorId: 'cron' } }), data: { action: 'create' } });
    expect(sys.actorId).toBe('cron');
    const none = beforeChange({ operation: 'create', req: reqFor(), data: { action: 'update' } });
    expect(none.actorId).toBe('system');
    expect(none.action).toBe('update');
    expect(() => beforeChange({ operation: 'create', req: reqFor(), data: { action: 'bogus' } })).toThrow();
  });
  it('redacts sensitive keys and caps size in create', () => {
    const out = beforeChange({
      operation: 'create',
      req: reqFor(['superadmin']),
      data: { action: 'create', diffJson: { Password: 'x', nested: [{ apiKey: 'k', ok: 1 }] } },
    });
    expect(out.diffJson).toEqual({ Password: '[REDACTED]', nested: [{ apiKey: '[REDACTED]', ok: 1 }] });
  });
});

describe('sanitizeAuditDiffJson / capAuditDiffJson', () => {
  it('redacts every listed key case-insensitively', () => {
    const keys = ['password', 'passphrase', 'token', 'secret', 'authorization', 'cookie', 'email', 'apiKey', 'privateKey', 'salt', 'hash', 'credential', 'session', 'jwt', 'bearer'];
    const input = Object.fromEntries(keys.map((k) => [k.toUpperCase(), 'v']));
    const out = sanitizeAuditDiffJson(input) as Record<string, unknown>;
    for (const k of keys) expect(out[k.toUpperCase()]).toBe('[REDACTED]');
  });
  it('tolerates cycles', () => {
    const a: any = { name: 'a' };
    a.self = a;
    expect(() => sanitizeAuditDiffJson(a)).not.toThrow();
  });
  it('leaves small payloads and replaces oversized ones with a bounded marker', () => {
    expect(capAuditDiffJson({ a: 1 })).toEqual({ a: 1 });
    const big = { blob: 'x'.repeat(AUDIT_DIFF_MAX_BYTES * 2) };
    const out = capAuditDiffJson(big) as any;
    expect(out._truncated).toBe(true);
    expect(out.maxBytes).toBe(AUDIT_DIFF_MAX_BYTES);
    expect(out.originalBytes).toBeGreaterThan(AUDIT_DIFF_MAX_BYTES);
    expect(Buffer.byteLength(JSON.stringify(out))).toBeLessThanOrEqual(AUDIT_DIFF_MAX_BYTES);
  });
  it('Property 10: capped output always fits, including multibyte input', () => {
    for (const n of [1, 100, 65_535, 65_536, 65_537, 300_000]) {
      for (const ch of ['a', 'é', '漢', '😀']) {
        const out = capAuditDiffJson({ s: ch.repeat(n) });
        expect(Buffer.byteLength(JSON.stringify(out))).toBeLessThanOrEqual(AUDIT_DIFF_MAX_BYTES);
      }
    }
  });
});

describe('PendingApprovals config', () => {
  it('has slug and fields', () => {
    expect(PendingApprovals.slug).toBe('pending-approvals');
    expect(APPROVAL_STATUSES).toEqual(['pending_review', 'approved', 'rejected']);
    const status = field(PendingApprovals, 'status');
    expect(status.defaultValue).toBe('pending_review');
    expect(status.options.map((o: any) => (typeof o === 'string' ? o : o.value))).toEqual(APPROVAL_STATUSES);
    expect(field(PendingApprovals, 'proposedChanges')).toMatchObject({ type: 'json', required: true });
    expect(field(PendingApprovals, 'targetCollection')).toMatchObject({ required: true });
    expect(field(PendingApprovals, 'aiBatchId')).toMatchObject({ index: true });
    expect(field(PendingApprovals, 'reviewedBy').relationTo).toBe('users');
    for (const n of ['title', 'targetDocId', 'reviewedAt', 'reviewNotes']) expect(field(PendingApprovals, n)).toBeDefined();
    expect(PendingApprovals.hooks?.beforeChange).toContain(pendingApprovalsBeforeChangeHook);
  });
  it('access matrix', async () => {
    expect(pAccess.read({ req: reqFor(['member']) })).toBe(false);
    expect(pAccess.read({ req: reqFor(['editor']) })).toBe(true);
    expect(pAccess.update({ req: reqFor(['editor']) })).toBe(true);
    expect(pAccess.update({ req: reqFor(['member']) })).toBe(false);
    expect(pAccess.delete({ req: reqFor(['editor']) })).toBe(false);
    expect(pAccess.delete({ req: reqFor(['superadmin']) })).toBe(true);
    expect(await pAccess.create({ req: { ...reqFor(), headers: new Headers() } })).toBe(false);
    expect(await pAccess.create({ req: { ...reqFor(['superadmin']), headers: new Headers() } })).toBe(true);
  });
});

describe('pendingApprovalsBeforeChangeHook', () => {
  const hook = pendingApprovalsBeforeChangeHook as any;
  const base = { proposedChanges: { a: 1 }, targetCollection: 'pages', targetDocId: '1', aiBatchId: 'b1' };
  const statusOf = (fn: () => unknown) => {
    try { fn(); } catch (e: any) { return e.status; }
    return undefined;
  };

  it('create defaults to pending_review and strips reviewer fields', () => {
    const out = hook({ operation: 'create', req: reqFor(['superadmin']), data: { ...base, reviewedBy: 1, reviewedAt: 'x' } });
    expect(out.status).toBe('pending_review');
    expect(out.reviewedBy).toBeUndefined();
    expect(out.reviewedAt).toBeUndefined();
  });
  it('create as approved or rejected is rejected', () => {
    for (const status of ['approved', 'rejected']) {
      expect(() => hook({ operation: 'create', req: reqFor(['superadmin']), data: { ...base, status } })).toThrow();
    }
  });
  it('terminal records return 409', () => {
    for (const status of ['approved', 'rejected']) {
      expect(statusOf(() => hook({ operation: 'update', req: reqFor(['superadmin']), originalDoc: { ...base, status }, data: { reviewNotes: 'n' } }))).toBe(409);
    }
  });
  it('editor moves pending_review to approved/rejected with server-derived reviewer', () => {
    const before = Date.now();
    const out = hook({
      operation: 'update',
      req: reqFor(['editor']),
      originalDoc: { ...base, status: 'pending_review' },
      data: { status: 'approved', reviewedBy: 999, reviewedAt: '1999-01-01' },
    });
    expect(out.status).toBe('approved');
    expect(out.reviewedBy).toBe(7);
    expect(Date.parse(out.reviewedAt)).toBeGreaterThanOrEqual(before);
  });
  it('member / anonymous cannot review', () => {
    for (const req of [reqFor(['member']), reqFor()]) {
      expect(() => hook({ operation: 'update', req, originalDoc: { ...base, status: 'pending_review' }, data: { status: 'approved' } })).toThrow();
    }
  });
  it('rejects mutating protected fields during review', () => {
    for (const patch of [{ proposedChanges: { b: 2 } }, { targetCollection: 'posts' }, { targetDocId: '2' }, { aiBatchId: 'b2' }]) {
      expect(() => hook({ operation: 'update', req: reqFor(['editor']), originalDoc: { ...base, status: 'pending_review' }, data: { status: 'approved', ...patch } })).toThrow();
    }
  });
  it('allows resending identical protected values and notes while pending', () => {
    const out = hook({ operation: 'update', req: reqFor(['editor']), originalDoc: { ...base, status: 'pending_review' }, data: { ...base, reviewNotes: 'looks ok' } });
    expect(out.reviewNotes).toBe('looks ok');
    expect(out.reviewedBy).toBeUndefined();
  });
});
