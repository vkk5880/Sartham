import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  FormDefinitionSchema,
  FormSubmissionPayloadSchema,
  RESERVED_FORM_FIELD_NAMES,
  normalizeFormDocument,
} from '@sartham/sdk/features/forms';
import { createCmsFormsPlugin, mapPayloadFormToDefinition, validateFormFieldNamesHook } from '@/features/forms/plugin';
import { bootPayload, createUser, type PayloadHarness } from './helpers/payloadHarness';

const schedule = vi.hoisted(() => vi.fn());
vi.mock('@/lib/cache/purge', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/cache/purge')>();
  return {
    ...actual,
    schedulePostCommitPurge: (options: unknown) => {
      schedule(options);
      return (actual.schedulePostCommitPurge as (o: unknown) => unknown)(options);
    },
  };
});

const text = (name: string, extra: Record<string, unknown> = {}) => ({ blockType: 'text', name, label: name, ...extra });

describe('SDK forms contracts', () => {
  it('parses definitions with all 7 field types', () => {
    const types = ['text', 'email', 'number', 'select', 'multiselect', 'checkbox', 'textarea'] as const;
    const def = FormDefinitionSchema.parse({
      id: 5,
      title: 'Contact',
      fields: types.map((type) => ({
        name: `f_${type}`,
        type,
        ...(type === 'select' || type === 'multiselect' ? { options: [{ label: 'A', value: 'a' }] } : {}),
      })),
      confirmation: { type: 'message', message: 'Thanks' },
    });
    expect(def.id).toBe('5');
    expect(def.fields).toHaveLength(7);
  });

  it('rejects reserved and duplicate names', () => {
    for (const name of RESERVED_FORM_FIELD_NAMES) {
      expect(
        FormDefinitionSchema.safeParse({ id: '1', title: 't', fields: [{ name, type: 'text' }], confirmation: { type: 'message' } }).success,
      ).toBe(false);
    }
    expect(
      FormDefinitionSchema.safeParse({
        id: '1',
        title: 't',
        fields: [{ name: 'a', type: 'text' }, { name: 'a', type: 'email' }],
        confirmation: { type: 'message' },
      }).success,
    ).toBe(false);
  });

  it('validates the submission envelope', () => {
    expect(FormSubmissionPayloadSchema.safeParse({ formId: 1, requestId: 'abcdefgh-1234', data: { a: 'b' } }).success).toBe(true);
    expect(FormSubmissionPayloadSchema.safeParse({ formId: 1, requestId: 'x', data: {} }).success).toBe(false);
  });
});

describe('mapPayloadFormToDefinition', () => {
  it('maps multiselect and both confirmation types without emails', () => {
    const message = mapPayloadFormToDefinition({
      id: 1,
      title: 'T',
      emails: [{ emailTo: 'secret@example.com', subject: 's' }],
      fields: [
        text('name', { required: true }),
        { blockType: 'multiselect', name: 'topics', options: [{ label: 'A', value: 'a' }] },
      ],
      confirmationType: 'message',
      confirmationMessage: { root: { children: [{ type: 'paragraph', children: [{ text: 'Thank you' }] }] } },
    });
    expect(message).toMatchObject({ id: '1', confirmation: { type: 'message', message: 'Thank you' } });
    expect(message?.fields[1]).toMatchObject({ type: 'multiselect', options: [{ label: 'A', value: 'a' }] });
    expect(JSON.stringify(message)).not.toContain('secret@example.com');

    const redirect = normalizeFormDocument({
      id: 2,
      title: 'R',
      fields: [],
      confirmationType: 'redirect',
      redirect: { url: '/thank-you' },
    });
    expect(redirect?.confirmation).toEqual({ type: 'redirect', redirectUrl: '/thank-you' });
  });
});

describe('field name validation hook', () => {
  const run = (fields: unknown) => () => validateFormFieldNamesHook({ data: { fields } } as never);
  it('rejects duplicate, malformed and reserved names', () => {
    expect(run([text('a'), text('a')])).toThrow();
    expect(run([text('1bad')])).toThrow();
    for (const name of ['_hp_website', '_hp_company', 'formId', 'requestId', '__proto__', 'constructor', 'prototype']) {
      expect(run([text(name)])).toThrow();
    }
    expect(run([text('good_name'), text('other-name')])).not.toThrow();
  });
});

describe('forms plugin on a real database', () => {
  let h: PayloadHarness;
  let editor: any;
  let member: any;
  beforeAll(async () => {
    h = await bootPayload('cms-forms-');
    editor = await createUser(h.payload, ['editor']);
    member = await createUser(h.payload, ['member']);
  }, 120_000);
  afterAll(async () => h?.cleanup());

  const formData = (title: string, fields: unknown[] = [text('email')]) => ({
    title,
    fields,
    confirmationType: 'message',
    confirmationMessage: { root: { type: 'root', version: 1, children: [{ type: 'paragraph', version: 1, children: [{ type: 'text', version: 1, text: 'ok' }] }] } },
    emails: [{ emailTo: 'owner@example.com', emailFrom: 'site@example.com', subject: 'New message' }],
  });

  it('registers forms and form-submissions with requestId, payloadDigest and a unique (form, requestId) index', async () => {
    const slugs = h.payload.config.collections.map((c: any) => c.slug);
    expect(slugs).toEqual(expect.arrayContaining(['forms', 'form-submissions']));
    const submissions = h.payload.config.collections.find((c: any) => c.slug === 'form-submissions');
    const names = submissions.fields.map((f: any) => f.name);
    expect(names).toEqual(expect.arrayContaining(['requestId', 'payloadDigest']));
    expect(submissions.indexes).toContainEqual({ fields: ['form', 'requestId'], unique: true });

    const form = await h.payload.create({ collection: 'forms', data: formData('Unique'), user: editor, overrideAccess: false });
    const base = { form: form.id, submissionData: [{ field: 'email', value: 'a@b.co' }], requestId: 'req-00000001', payloadDigest: 'd'.repeat(64) };
    await h.payload.create({ collection: 'form-submissions', data: base, overrideAccess: true });
    await expect(h.payload.create({ collection: 'form-submissions', data: base, overrideAccess: true })).rejects.toThrow();
  });

  it('rejects duplicate, invalid and reserved field names on save', async () => {
    for (const fields of [[text('a'), text('a')], [text('_hp_website')], [text('formId')], [text('__proto__')], [text('9x')]]) {
      await expect(
        h.payload.create({ collection: 'forms', data: formData('Bad', fields), user: editor, overrideAccess: false }),
      ).rejects.toThrow();
    }
  });

  it('hides emails from anonymous and member reads but not from editors', async () => {
    const form = await h.payload.create({ collection: 'forms', data: formData('Mail'), user: editor, overrideAccess: false });
    const anon = await h.payload.findByID({ collection: 'forms', id: form.id, overrideAccess: false });
    expect(anon.emails ?? []).toEqual([]);
    expect(JSON.stringify(anon)).not.toContain('owner@example.com');
    expect(anon.title).toBe('Mail');
    const asMember = await h.payload.findByID({ collection: 'forms', id: form.id, user: member, overrideAccess: false });
    expect(asMember.emails ?? []).toEqual([]);
    expect(JSON.stringify(asMember)).not.toContain('owner@example.com');
    const asEditor = await h.payload.findByID({ collection: 'forms', id: form.id, user: editor, overrideAccess: false });
    expect(asEditor.emails?.[0]?.emailTo).toBe('owner@example.com');
  });

  it('denies anonymous and member access to form-submissions and sends no built-in email', async () => {
    const form = await h.payload.create({ collection: 'forms', data: formData('Sub'), user: editor, overrideAccess: false });
    const data = { form: form.id, submissionData: [{ field: 'email', value: 'x@y.co' }] };
    await expect(h.payload.create({ collection: 'form-submissions', data, overrideAccess: false })).rejects.toThrow();
    await expect(h.payload.create({ collection: 'form-submissions', data, user: member, overrideAccess: false })).rejects.toThrow();
    await expect(h.payload.find({ collection: 'form-submissions', user: member, overrideAccess: false })).rejects.toThrow();
    const sendEmail = vi.spyOn(h.payload, 'sendEmail');
    await h.payload.create({ collection: 'form-submissions', data, user: editor, overrideAccess: false });
    expect(sendEmail).not.toHaveBeenCalled();
    sendEmail.mockRestore();
  });

  it('schedules a version_bump purge on form change and delete', async () => {
    schedule.mockClear();
    const form = await h.payload.create({ collection: 'forms', data: formData('Purge'), user: editor, overrideAccess: false });
    await h.payload.delete({ collection: 'forms', id: form.id, overrideAccess: true });
    const modes = schedule.mock.calls.map((c) => (c[0] as { mode: string; reason: string }).mode);
    expect(modes.filter((m) => m === 'version_bump').length).toBeGreaterThanOrEqual(2);
  });

  it('plugin factory returns a plugin function', () => {
    expect(typeof createCmsFormsPlugin()).toBe('function');
  });
});
