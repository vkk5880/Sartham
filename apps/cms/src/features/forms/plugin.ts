import { formBuilderPlugin } from '@payloadcms/plugin-form-builder';
import type { Block, CollectionAfterReadHook, CollectionBeforeValidateHook, Field, FieldAccess, Plugin } from 'payload';
import { ValidationError } from 'payload';
import {
  FORM_FIELD_NAME_REGEX,
  RESERVED_FORM_FIELD_NAMES,
  normalizeFormDocument,
  type FormDefinition,
} from '@sartham/sdk/features/forms';
import { isAdmin, isEditorOrAdmin } from '@/lib/auth/access';
import { schedulePostCommitPurge } from '@/lib/cache/purge';

const RESERVED = new Set<string>(RESERVED_FORM_FIELD_NAMES);

/** Extra `multiselect` block next to the plugin's own text, textarea, select, number, email and checkbox blocks. */
export const MultiselectFormFieldBlock: Block = {
  slug: 'multiselect',
  interfaceName: 'MultiSelectField',
  labels: { singular: 'Multi Select', plural: 'Multi Selects' },
  fields: [
    {
      type: 'row',
      fields: [
        { name: 'name', type: 'text', required: true, admin: { width: '50%' } },
        { name: 'label', type: 'text', admin: { width: '50%' } },
      ],
    },
    {
      type: 'row',
      fields: [
        { name: 'width', type: 'number', admin: { width: '50%' } },
        { name: 'required', type: 'checkbox', admin: { width: '50%' } },
      ],
    },
    {
      name: 'options',
      type: 'array',
      fields: [
        { name: 'label', type: 'text', required: true },
        { name: 'value', type: 'text', required: true },
      ],
    },
  ],
};

/** Rejects duplicate, malformed or reserved field names on save. Uses `Set` lookups, never `in`. */
export const validateFormFieldNamesBeforeValidate: CollectionBeforeValidateHook = ({ data }) => {
  const fields = (data as { fields?: unknown } | undefined)?.fields;
  if (!Array.isArray(fields)) return data;
  const seen = new Set<string>();
  const errors: Array<{ path: string; message: string }> = [];
  fields.forEach((field, index) => {
    const name = (field as { name?: unknown } | null)?.name;
    const path = `fields.${index}.name`;
    if (typeof name !== 'string' || !FORM_FIELD_NAME_REGEX.test(name)) {
      errors.push({ path, message: 'Field names must start with a letter and use letters, digits, "_" or "-".' });
    } else if (RESERVED.has(name)) {
      errors.push({ path, message: `"${name}" is a reserved field name.` });
    } else if (seen.has(name)) {
      errors.push({ path, message: `Duplicate field name "${name}".` });
    } else {
      seen.add(name);
    }
  });
  if (errors.length > 0) throw new ValidationError({ collection: 'forms', errors });
  return data;
};

const emailsFieldAccess: FieldAccess = ({ req }) => isEditorOrAdmin({ req });

/**
 * Removes notification `emails` from every REST or GraphQL read and from any authenticated non-editor read.
 * Trusted in-process reads (no HTTP API, no user) keep them so the submission pipeline can address mail.
 */
export const stripFormEmailsAfterRead: CollectionAfterReadHook = ({ doc, req }) => {
  if (!doc || typeof doc !== 'object') return doc;
  const api = (req as { payloadAPI?: string } | undefined)?.payloadAPI;
  const editor = isEditorOrAdmin({ req });
  if (editor) return doc;
  if (api === 'local' && !req?.user) return doc;
  const { emails: _emails, ...rest } = doc as Record<string, unknown>;
  void _emails;
  return rest as typeof doc;
};

const actorOf = (req: { user?: unknown } | undefined): string | undefined => {
  const id = (req?.user as { id?: string | number } | null | undefined)?.id;
  return id === undefined || id === null ? undefined : String(id);
};

/** Former names, kept for existing imports. */
export const MultiSelectFieldBlock = MultiselectFormFieldBlock;
export const validateFormFieldNamesHook = validateFormFieldNamesBeforeValidate;

/** Public form definition (no `emails`). */
export function mapPayloadFormToDefinition(doc: unknown): FormDefinition | null {
  return normalizeFormDocument(doc);
}

export function createCmsFormsPlugin(): Plugin {
  return formBuilderPlugin({
    fields: {
      text: true,
      textarea: true,
      select: true,
      number: true,
      email: true,
      checkbox: true,
      multiselect: MultiselectFormFieldBlock as never,
      country: false,
      state: false,
      message: false,
      payment: false,
      upload: false,
    },
    // The durable email outbox owns notifications. The plugin's own dispatch is switched off.
    beforeEmail: () => [],
    formOverrides: {
      access: {
        read: () => true,
        create: isEditorOrAdmin,
        update: isEditorOrAdmin,
        delete: isAdmin,
      },
      hooks: {
        beforeValidate: [validateFormFieldNamesBeforeValidate],
        afterRead: [stripFormEmailsAfterRead],
        afterChange: [
          ({ doc, req }) => {
            schedulePostCommitPurge({ req, mode: 'version_bump', reason: 'form changed', actorId: actorOf(req) });
            return doc;
          },
        ],
        afterDelete: [
          ({ doc, req }) => {
            schedulePostCommitPurge({ req, mode: 'version_bump', reason: 'form deleted', actorId: actorOf(req) });
            return doc;
          },
        ],
      },
      fields: ({ defaultFields }) =>
        defaultFields.map((field: Field) =>
          'name' in field && field.name === 'emails'
            ? ({ ...field, access: { read: emailsFieldAccess } } as Field)
            : field,
        ),
    },
    formSubmissionOverrides: {
      access: {
        read: isEditorOrAdmin,
        create: isEditorOrAdmin,
        update: isEditorOrAdmin,
        delete: isAdmin,
      },
      indexes: [{ fields: ['form', 'requestId'], unique: true }],
      fields: ({ defaultFields }) => [
        ...defaultFields,
        { name: 'requestId', type: 'text', index: true, maxLength: 128 },
        { name: 'payloadDigest', type: 'text', maxLength: 64 },
      ],
    },
  });
}
