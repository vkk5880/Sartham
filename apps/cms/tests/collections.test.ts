import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import payloadConfig, { getBasePayloadConfig } from '@/payload.config';
import { AuditLogs, auditLogsBeforeChangeHook, auditLogsBeforeDeleteHook } from '@/collections/AuditLogs';
import { Jobs, enforceJobsTerminalStateHook } from '@/collections/Jobs';
import { Media } from '@/collections/Media';
import { PendingApprovals, pendingApprovalsBeforeChangeHook } from '@/collections/PendingApprovals';
import { Pages } from '@/collections/Pages';
import { Posts } from '@/collections/Posts';
import { Users } from '@/collections/Users';

const CORE_SLUGS = ['users', 'media', 'pages', 'posts', 'audit-logs', 'pending-approvals', 'jobs'];
const reqFor = (roles?: string[]) => ({ req: { user: roles ? { id: 1, roles } : undefined } }) as any;
const field = (c: any, name: string): any => c.fields.find((f: any) => f.name === name);

describe('resolved Payload config', () => {
  it('contains the seven core collections, tolerating internal ones', async () => {
    const config = await payloadConfig;
    const slugs = config.collections.map((c) => c.slug);
    for (const slug of CORE_SLUGS) expect(slugs).toContain(slug);
  });

  it('keeps adapter, sharp, secret and onInit wiring', async () => {
    const config = await payloadConfig;
    const base = getBasePayloadConfig();
    expect(config.db).toBeDefined();
    expect(config.sharp).toBe(base.sharp);
    expect(typeof config.secret).toBe('string');
    expect(config.secret.length).toBeGreaterThanOrEqual(32);
    expect(typeof config.onInit).toBe('function');
  });

  it('exposes default export as a promise of the sanitized config used by the REST route', async () => {
    const route = fs.readFileSync(
      path.resolve(__dirname, '../src/app/(payload)/api/[...slug]/route.ts'),
      'utf8',
    );
    expect(route).toContain("from '@/payload.config'");
    expect(route).not.toMatch(/buildConfig/);
  });
});

describe('core collection invariants', () => {
  it('Users.roles is hasMany and members cannot reach admin or edit content', () => {
    expect(field(Users, 'roles')).toMatchObject({ type: 'select', hasMany: true });
    expect(field(Users, 'roles').options.map((o: any) => o.value ?? o)).toEqual(['superadmin', 'editor', 'member']);
    expect((Users.access as any).admin(reqFor(['member']))).toBe(false);
    for (const c of [Pages, Posts]) {
      expect((c.access as any).update(reqFor(['member']))).toBe(false);
      expect((c.access as any).create(reqFor(['member']))).toBe(false);
    }
  });

  it('AuditLogs is immutable and PendingApprovals has its state machine', () => {
    expect((AuditLogs.access as any).update(reqFor(['superadmin']))).toBe(false);
    expect((AuditLogs.access as any).delete(reqFor(['superadmin']))).toBe(false);
    expect(AuditLogs.hooks?.beforeChange).toContain(auditLogsBeforeChangeHook);
    expect(AuditLogs.hooks?.beforeDelete).toContain(auditLogsBeforeDeleteHook);
    const status = field(PendingApprovals, 'status');
    expect(status.options).toEqual(['pending_review', 'approved', 'rejected']);
    expect(status.defaultValue).toBe('pending_review');
    expect(PendingApprovals.hooks?.beforeChange).toContain(pendingApprovalsBeforeChangeHook);
  });

  it('Media derives WebP and AVIF images', () => {
    const upload = Media.upload as any;
    expect(upload.formatOptions).toMatchObject({ format: 'webp' });
    const formats = upload.imageSizes.map((s: any) => s.formatOptions?.format);
    expect(formats).toContain('avif');
    expect(formats).toContain('webp');
  });

  it('Pages and Posts keep drafts and JSON blocks', () => {
    for (const c of [Pages, Posts]) expect((c.versions as any)?.drafts).toBeTruthy();
    // 2C.3.10: `blocks` uses `blockReferences` but is stored as one JSON column (blocksAsJSON, no pages_blocks_* tables).
    const blocks = field(Pages, 'blocks');
    expect(blocks.type).toBe('blocks');
    expect(blocks.custom?.blocksAsJSON).toBe(true);
    expect(blocks.blocks).toEqual([]);
  });

  it('Jobs has the lease fields, claim index and terminal hook', () => {
    for (const n of ['attempts', 'maxAttempts', 'nextRunAt', 'leaseToken', 'heartbeatAt', 'cancelledAt', 'leaseUntil', 'checkpointJson']) {
      expect(field(Jobs, n)).toBeDefined();
    }
    expect(Jobs.indexes).toContainEqual({ fields: ['status', 'leaseUntil', 'nextRunAt'] });
    expect(Jobs.hooks?.beforeChange).toContain(enforceJobsTerminalStateHook);
  });
});

describe('generated types', () => {
  it('payload-types.ts exists and declares the core collections', () => {
    const file = path.resolve(__dirname, '../src/payload-types.ts');
    expect(fs.existsSync(file)).toBe(true);
    const text = fs.readFileSync(file, 'utf8');
    for (const name of ['User', 'Media', 'Page', 'Post', 'AuditLog', 'PendingApproval', 'Job']) {
      expect(text).toMatch(new RegExp(`export interface ${name} \\{`));
    }
  });
});
