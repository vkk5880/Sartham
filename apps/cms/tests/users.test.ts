import { describe, expect, it } from 'vitest';
import type { CollectionConfig, Field } from 'payload';
import { Users, preventRoleEscalationHook, validateAvatarUrl } from '@/collections/Users';

type Roles = string[];
const reqFor = (roles?: Roles, id: string | number = 'u1') =>
  ({ req: { user: roles ? { id, roles } : undefined } }) as never;

const field = (name: string): Record<string, any> =>
  (Users.fields as Field[]).find((f) => 'name' in f && f.name === name) as Record<string, any>;

const access = Users.access as Record<string, (a: any) => any>;

describe('Users collection config', () => {
  it('has auth hardening', () => {
    expect(Users.slug).toBe('users');
    const auth = Users.auth as Exclude<CollectionConfig['auth'], boolean | undefined>;
    expect(auth.tokenExpiration).toBe(7200);
    expect(auth.verify).toBe(false);
    expect(auth.maxLoginAttempts).toBe(5);
    expect(auth.lockTime).toBe(600000);
    expect(auth.useAPIKey).toBe(false);
    expect(auth.cookies).toMatchObject({ sameSite: 'Lax', secure: false });
  });

  it('defines roles as required hasMany select saved to JWT', () => {
    const roles = field('roles');
    expect(roles.type).toBe('select');
    expect(roles.hasMany).toBe(true);
    expect(roles.required).toBe(true);
    expect(roles.saveToJWT).toBe(true);
    expect(roles.defaultValue).toEqual(['member']);
    expect(roles.options.map((o: any) => o.value ?? o)).toEqual(['superadmin', 'editor', 'member']);
  });

  it('defaultPopulate projects only id, name, avatarUrl', () => {
    expect(Users.defaultPopulate).toEqual({ id: true, name: true, avatarUrl: true });
  });
});

describe('Users collection access', () => {
  it('admin rejects member and anonymous', () => {
    expect(access.admin(reqFor(['member']))).toBe(false);
    expect(access.admin(reqFor())).toBe(false);
    expect(access.admin(reqFor(['editor']))).toBe(true);
    expect(access.admin(reqFor(['superadmin']))).toBe(true);
  });

  it('read is self-scoped', () => {
    expect(access.read(reqFor())).toBe(false);
    expect(access.read(reqFor(['superadmin']))).toBe(true);
    expect(access.read(reqFor(['member'], 'm1'))).toEqual({ id: { equals: 'm1' } });
    expect(access.read(reqFor(['editor'], 'e1'))).toEqual({ id: { equals: 'e1' } });
  });

  it('create and delete are superadmin only', () => {
    for (const op of ['create', 'delete']) {
      expect(access[op](reqFor())).toBe(false);
      expect(access[op](reqFor(['member']))).toBe(false);
      expect(access[op](reqFor(['editor']))).toBe(false);
      expect(access[op](reqFor(['superadmin']))).toBe(true);
    }
  });

  it('update is admin, self filter, or false', () => {
    expect(access.update(reqFor(['superadmin']))).toBe(true);
    expect(access.update(reqFor(['member'], 'm1'))).toEqual({ id: { equals: 'm1' } });
    expect(access.update(reqFor())).toBe(false);
  });
});

describe('Users field access', () => {
  it('roles access: read admin-or-self, writes admin only', () => {
    const roles = field('roles');
    expect(roles.access.create(reqFor(['superadmin']))).toBe(true);
    expect(roles.access.create(reqFor(['editor']))).toBe(false);
    expect(roles.access.update(reqFor(['member']))).toBe(false);
    expect(roles.access.read({ ...reqFor(['member'], 'a'), id: 'b' })).toBe(false);
    expect(roles.access.read({ ...reqFor(['member'], 'a'), id: 'a' })).toBe(true);
    expect(roles.access.read({ ...reqFor(['superadmin'], 'x'), id: 'b' })).toBe(true);
  });

  it.each(['email', 'loginAttempts', 'lockUntil', 'resetPasswordToken', 'resetPasswordExpiration'])(
    '%s is self or admin read',
    (name) => {
      const f = field(name);
      expect(f.access.read({ ...reqFor(['editor'], 'a'), id: 'b' })).toBe(false);
      expect(f.access.read({ ...reqFor(['editor'], 'a'), id: 'a' })).toBe(true);
      expect(f.access.read({ ...reqFor(['superadmin'], 'z'), id: 'b' })).toBe(true);
    },
  );

  it.each(['loginAttempts', 'lockUntil', 'resetPasswordToken', 'resetPasswordExpiration'])(
    '%s is locked on create and update',
    (name) => {
      const f = field(name);
      expect(f.access.create(reqFor(['superadmin']))).toBe(false);
      expect(f.access.update(reqFor(['superadmin']))).toBe(false);
    },
  );
});

describe('preventRoleEscalationHook', () => {
  const run = (user: any, data: any, operation: 'create' | 'update', originalDoc?: any) =>
    (preventRoleEscalationHook as any)({ req: { user }, data, operation, originalDoc });

  it.each(['create', 'update'] as const)('rejects non-admin setting roles on %s with 403', (op) => {
    for (const role of ['member', 'editor']) {
      try {
        run({ id: '1', roles: [role] }, { roles: ['superadmin'] }, op, { roles: [role] });
        throw new Error('should not reach');
      } catch (e: any) {
        expect(e.status).toBe(403);
      }
    }
  });

  it('allows name/avatarUrl-only partial updates', () => {
    const data = { name: 'A', avatarUrl: '/a.png' };
    expect(run({ id: '1', roles: ['member'] }, data, 'update', { roles: ['member'] })).toBe(data);
  });

  it('allows superadmin and trusted writes', () => {
    expect(() => run({ id: '1', roles: ['superadmin'] }, { roles: ['editor'] }, 'update')).not.toThrow();
    expect(() => run(undefined, { roles: ['superadmin'] }, 'create')).not.toThrow();
  });
});

describe('validateAvatarUrl', () => {
  it.each([undefined, '', 'https://x.test/a.png', 'http://x.test/a.png', '/img/a.png'])('accepts %s', (v) => {
    expect(validateAvatarUrl(v as any)).toBe(true);
  });
  it.each(['javascript:alert(1)', 'data:image/png;base64,AA', 'vbscript:x', 'https://x.test/\u0000a', '//evil.test/a', 'a\nb', ' JavaScript:alert(1)'])(
    'rejects %j',
    (v) => {
      expect(validateAvatarUrl(v)).not.toBe(true);
    },
  );
});
