import { describe, expect, it } from 'vitest';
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
  it('publishSchema and evolveSchema accept a single object input', async () => {
    await expect(publishSchema({ payload: {} as any, schema: { nope: true } })).rejects.toBeTruthy();
    await expect(evolveSchema({ payload: {} as any, schema: { nope: true } })).rejects.toBeTruthy();
  });
});
