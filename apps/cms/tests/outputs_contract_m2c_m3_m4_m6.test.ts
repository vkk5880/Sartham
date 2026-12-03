import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bootPayload, type PayloadHarness } from './helpers/payloadHarness';
import * as client from '@/features/forms/client';
import * as formsPlugin from '@/features/forms/plugin';
import * as formsIndex from '@/features/forms';
import { canAccessPuckEditor } from '@/features/puck/plugin';
import { canAccessInlineEditor } from '@/features/inline-editor/plugin';
import { seoFeature } from '@/features/seo';
import { publishSchema, evolveSchema } from '@/lib/schemas/schemaLifecycle';

describe('OUTPUTS.md export contracts', () => {
  it('forms client barrel re-exports the island helpers', () => {
    expect(client.DEFAULT_FORM_SUBMIT_TIMEOUT_MS).toBe(15_000);
    expect(typeof client.isSafeFormSubmitEndpoint).toBe('function');
    expect(typeof client.resolveSafeClientRedirectUrl).toBe('function');
  });
  it('forms plugin exposes documented names and keeps the old aliases', () => {
    expect(formsPlugin.MultiselectFormFieldBlock).toBe(formsPlugin.MultiSelectFieldBlock);
    expect(formsPlugin.validateFormFieldNamesBeforeValidate).toBe(formsPlugin.validateFormFieldNamesHook);
    expect(formsIndex.stripFormEmailsAfterRead).toBe(formsPlugin.stripFormEmailsAfterRead);
    expect(formsIndex.MultiselectFormFieldBlock).toBe(formsPlugin.MultiselectFormFieldBlock);
  });
  it('canAccessPuckEditor and canAccessInlineEditor take { req }', () => {
    const req = (roles?: string[]) => ({ req: { user: roles ? { id: 1, roles } : undefined } }) as any;
    for (const fn of [canAccessPuckEditor, canAccessInlineEditor]) {
      expect(fn(req(['editor']))).toBe(true);
      expect(fn(req(['superadmin']))).toBe(true);
      expect(fn(req(['member']))).toBe(false);
      expect(fn(req())).toBe(false);
    }
  });
  it('seoFeature lists empty collections', () => {
    expect(seoFeature.collections).toEqual([]);
    expect(seoFeature.slug).toBe('seo');
  });
});

describe('publishSchema / evolveSchema single-object overload (OUTPUTS.md Task 4.1.6)', () => {
  const rbac = { read: 'editor', create: 'editor', update: 'editor', delete: 'superadmin' };
  const def = (slug: string, extra: Record<string, unknown> = {}) => ({
    slug,
    label: slug,
    rbacRules: rbac,
    fields: [{ name: 'title', type: 'text' }],
    ...extra,
  });
  let h: PayloadHarness;

  beforeAll(async () => {
    h = await bootPayload('cms-outputs-contract-');
  }, 120_000);
  afterAll(async () => {
    await h?.cleanup();
  });

  it('rejects an invalid schema', async () => {
    await expect(publishSchema({ payload: h.payload, schema: { nope: true } })).rejects.toBeTruthy();
    await expect(evolveSchema({ payload: h.payload, schema: { nope: true } })).rejects.toBeTruthy();
  });

  it('returns { operation, schema, storage, purged } for a table-engine publish', async () => {
    const out = await publishSchema({ payload: h.payload, schema: def('contract_table', { storageEngine: 'table' }), disableRevalidate: true });
    expect(Object.keys(out).sort()).toEqual(['operation', 'purged', 'schema', 'storage']);
    expect(out.operation).toBe('created');
    expect(out.schema).toMatchObject({ slug: 'contract_table', storageEngine: 'table', status: 'published' });
    expect(out.storage.storageEngine).toBe('table');
    expect(out.storage.tableName).toBe('ext_contract_table');
    expect(out.storage.statements.length).toBeGreaterThan(0);
    expect(out.storage.executedStatements).toBe(out.storage.statements.length);
    expect(out.purged).toBeNull();
  });

  it('reports "updated" and zero statements for a jsonb schema and a repeat publish', async () => {
    const first = await publishSchema({ payload: h.payload, schema: def('contract_json'), disableRevalidate: true });
    expect(first.operation).toBe('created');
    expect(first.storage).toEqual({ executedStatements: 0, storageEngine: 'jsonb', tableName: null, statements: [] });
    const again = await publishSchema({ payload: h.payload, schema: def('contract_json'), disableRevalidate: true });
    expect(again.operation).toBe('updated');
    expect(again.schema.id).toBe(first.schema.id);
  });

  it('evolveSchema returns the same shape and requires an existing schema', async () => {
    await expect(evolveSchema({ payload: h.payload, schema: def('contract_missing') })).rejects.toMatchObject({ status: 404 });
    const out = await evolveSchema({
      payload: h.payload,
      schema: def('contract_json', { fields: [{ name: 'title', type: 'text' }, { name: 'body', type: 'text' }] }),
      disableRevalidate: true,
    });
    expect(out.operation).toBe('updated');
    expect(out.schema.slug).toBe('contract_json');
    expect(out.schema.schemaVersion).toBeGreaterThan(1);
    expect(out.storage.storageEngine).toBe('jsonb');
  });

  it('keeps the two-argument form and its result shape', async () => {
    const legacy = await publishSchema(h.payload, { definition: def('contract_legacy'), disableRevalidate: true });
    expect(legacy).toMatchObject({ created: true, unchanged: false, storage: { engine: 'jsonb', statements: [] } });
  });
});
