import { createHash } from 'node:crypto';
import { commitTransaction, createLocalReq, initTransaction, killTransaction } from 'payload';
import { z } from 'zod';
import {
  MAX_FORM_ARRAY_LENGTH,
  MAX_FORM_VALUE_LENGTH,
  normalizeFormDocument,
  type FormDefinition,
  type FormField,
} from '@sartham/sdk/features/forms';
import { dispatchFormNotifications } from './emailNotifier';
import { stripHoneypotFields } from './honeypot';

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec => typeof v === 'object' && v !== null && !Array.isArray(v);

// eslint-disable-next-line no-control-regex
const CONTROL_EXCEPT_NEWLINE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;
// eslint-disable-next-line no-control-regex
const CONTROL_ALL = /[\u0000-\u001f\u007f]/g;

const clean = (value: string, multiline: boolean): string =>
  value.replace(multiline ? CONTROL_EXCEPT_NEWLINE : CONTROL_ALL, '').trim();

/** Zod schema for a form definition. Required text fields must be non-empty. */
export function buildFormZodSchema(form: FormDefinition) {
  const shape: Record<string, z.ZodType> = {};
  for (const field of form.fields) {
    let schema: z.ZodType;
    switch (field.type) {
      case 'email':
        schema = z.string().email().max(320);
        break;
      case 'number':
        schema = z.number().finite();
        break;
      case 'checkbox':
        schema = z.boolean();
        break;
      case 'select': {
        const values = (field.options ?? []).map((o) => o.value);
        schema = values.length > 0 ? z.enum(values as [string, ...string[]]) : z.never();
        break;
      }
      case 'multiselect': {
        const values = (field.options ?? []).map((o) => o.value);
        schema = z.array(values.length > 0 ? z.enum(values as [string, ...string[]]) : z.never()).max(MAX_FORM_ARRAY_LENGTH);
        break;
      }
      default:
        schema = z.string().max(MAX_FORM_VALUE_LENGTH);
    }
    if (field.required) {
      if (field.type === 'text' || field.type === 'textarea') schema = (schema as z.ZodString).min(1);
      else if (field.type === 'checkbox') schema = (schema as z.ZodBoolean).refine((v) => v === true, 'Required');
      else if (field.type === 'multiselect') schema = (schema as z.ZodArray<z.ZodType>).min(1);
    } else {
      schema = schema.optional();
    }
    shape[field.name] = schema;
  }
  return z.object(shape);
}

export function formatFormZodErrors(error: z.ZodError): Record<string, string> {
  const out: Record<string, string> = {};
  for (const issue of error.issues) {
    const key = issue.path.length > 0 ? String(issue.path[0]) : '_form';
    if (!Object.hasOwn(out, key)) out[key] = issue.message;
  }
  return out;
}

function normalizeOne(field: FormField, raw: unknown): unknown {
  const multiline = field.type === 'textarea';
  switch (field.type) {
    case 'checkbox':
      if (raw === true || raw === 'true' || raw === 'on' || raw === 1) return true;
      if (raw === false || raw === 'false' || raw === 'off' || raw === 0 || raw === undefined || raw === null || raw === '') return false;
      return raw;
    case 'number':
      if (typeof raw === 'string' && raw.trim() !== '' && Number.isFinite(Number(raw))) return Number(raw);
      return raw;
    case 'multiselect':
      if (Array.isArray(raw)) return raw.map((v) => (typeof v === 'string' ? clean(v, false) : v));
      if (typeof raw === 'string' && raw !== '') return [clean(raw, false)];
      return raw === '' || raw === null ? undefined : raw;
    default:
      if (typeof raw === 'string') {
        const value = clean(raw, multiline);
        return value === '' && !field.required ? undefined : value;
      }
      return raw === null ? undefined : raw;
  }
}

/** Keeps only declared fields, strips control characters and coerces simple types. Nothing is HTML-escaped. */
export function normalizeSubmissionValues(form: FormDefinition, data: Rec): Rec {
  const out: Rec = {};
  for (const field of form.fields) {
    if (!Object.hasOwn(data, field.name)) continue;
    const value = normalizeOne(field, data[field.name]);
    if (value !== undefined) out[field.name] = value;
  }
  return out;
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (isRec(value)) {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((k) => [k, canonicalize(value[k])]),
    );
  }
  return value;
}

/** 64-character SHA-256 over the form id and the canonical normalized data. */
export function computeSubmissionDigest(formId: string | number, data: Rec): string {
  return createHash('sha256').update(JSON.stringify([String(formId), canonicalize(data)])).digest('hex');
}

/** Only relative paths and same-origin URLs survive. Everything else becomes `undefined`. */
export function sanitizeConfirmationRedirectUrl(value: unknown, siteUrl?: string): string | undefined {
  if (typeof value !== 'string') return undefined;
  const raw = value.trim();
  if (raw === '' || CONTROL_ALL.test(raw) || raw.includes('\\')) return undefined;
  CONTROL_ALL.lastIndex = 0;
  if (raw.startsWith('//')) return undefined;
  if (raw.startsWith('/')) return raw;
  try {
    const url = new URL(raw);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined;
    const origin = siteUrl ? new URL(siteUrl).origin : undefined;
    return origin && url.origin === origin ? url.href : undefined;
  } catch {
    return undefined;
  }
}

const storedValue = (value: unknown): string => (typeof value === 'string' ? value : JSON.stringify(value));

export interface ProcessFormSubmissionInput {
  payload: any;
  formId: string | number;
  requestId: string;
  data: Rec;
  req?: any;
  siteUrl?: string;
  siteName?: string;
}

export interface ProcessFormSubmissionResult {
  status: 200 | 400 | 404 | 409 | 503;
  body: {
    success: boolean;
    submissionId?: string;
    message?: string;
    redirectUrl?: string;
    errors?: Record<string, string>;
    retryable?: boolean;
    replay?: boolean;
  };
}

const isUniqueViolation = (error: unknown): boolean => {
  const text = `${isRec(error) ? String(error.message ?? '') : ''} ${isRec(error) && isRec(error.cause) ? String(error.cause.message ?? '') : ''}`;
  return /unique|duplicate key|constraint/i.test(text);
};

/**
 * Validates, stores and queues notifications in ONE transaction. Idempotency is database-backed on
 * `(form, requestId)` plus a payload digest. Without an incoming `req` this function owns the transaction.
 */
export async function processFormSubmission(input: ProcessFormSubmissionInput): Promise<ProcessFormSubmissionResult> {
  const { payload } = input;
  const owns = !input.req;
  const req = input.req ?? (await createLocalReq({}, payload));
  if (owns) await initTransaction(req);
  const common = { req, overrideAccess: true as const, depth: 0 };
  try {
    let formDoc: Rec | null = null;
    try {
      formDoc = (await payload.findByID({ collection: 'forms', id: input.formId, ...common })) as Rec;
    } catch {
      formDoc = null;
    }
    const definition = formDoc ? normalizeFormDocument(formDoc) : null;
    if (!formDoc || !definition) {
      if (owns) await killTransaction(req);
      return { status: 404, body: { success: false, message: 'Form not found.' } };
    }

    const values = normalizeSubmissionValues(definition, stripHoneypotFields(input.data));
    const parsed = buildFormZodSchema(definition).safeParse(values);
    if (!parsed.success) {
      if (owns) await killTransaction(req);
      return { status: 400, body: { success: false, errors: formatFormZodErrors(parsed.error) } };
    }
    const clean = parsed.data as Rec;
    const digest = computeSubmissionDigest(definition.id, clean);

    const confirmation =
      definition.confirmation.type === 'redirect'
        ? { redirectUrl: sanitizeConfirmationRedirectUrl(definition.confirmation.redirectUrl, input.siteUrl) }
        : { message: definition.confirmation.message };

    const existing = async (): Promise<Rec | undefined> => {
      const found = await payload.find({
        collection: 'form-submissions',
        where: { and: [{ form: { equals: input.formId } }, { requestId: { equals: input.requestId } }] },
        limit: 1,
        pagination: false,
        ...common,
      });
      return found.docs[0] as Rec | undefined;
    };

    const replayOf = async (row: Rec): Promise<ProcessFormSubmissionResult> => {
      if (owns) await killTransaction(req);
      if (row.payloadDigest === digest) {
        return { status: 200, body: { success: true, submissionId: String(row.id), replay: true, ...confirmation } };
      }
      return { status: 409, body: { success: false, message: 'This request id was already used with different data.' } };
    };

    const prior = await existing();
    if (prior) return replayOf(prior);

    let created: Rec;
    try {
      created = (await payload.create({
        collection: 'form-submissions',
        data: {
          form: definition.id,
          requestId: input.requestId,
          payloadDigest: digest,
          submissionData: definition.fields
            .filter((f) => Object.hasOwn(clean, f.name))
            .map((f) => ({ field: f.name, value: storedValue(clean[f.name]) })),
        },
        ...common,
      })) as Rec;
    } catch (error) {
      if (isUniqueViolation(error)) {
        // The failed statement aborted this transaction on PostgreSQL. Read the winner on a fresh one.
        if (owns) await killTransaction(req);
        const fresh = await createLocalReq({}, payload);
        const winner = (await payload.find({
          collection: 'form-submissions',
          where: { and: [{ form: { equals: input.formId } }, { requestId: { equals: input.requestId } }] },
          limit: 1,
          pagination: false,
          req: fresh,
          overrideAccess: true,
          depth: 0,
        })) as { docs: Rec[] };
        if (winner.docs[0]) {
          const row = winner.docs[0];
          return row.payloadDigest === digest
            ? { status: 200, body: { success: true, submissionId: String(row.id), replay: true, ...confirmation } }
            : { status: 409, body: { success: false, message: 'This request id was already used with different data.' } };
        }
      }
      throw error;
    }

    await dispatchFormNotifications({
      payload,
      req,
      form: formDoc,
      submissionId: String(created.id),
      siteName: input.siteName ?? 'Sartham',
      values: definition.fields
        .filter((f) => Object.hasOwn(clean, f.name))
        .map((f) => ({ name: f.name, label: f.label ?? f.name, value: storedValue(clean[f.name]) })),
    });
    if (owns) await commitTransaction(req);
    return { status: 200, body: { success: true, submissionId: String(created.id), ...confirmation } };
  } catch (error) {
    if (owns) await killTransaction(req).catch(() => undefined);
    throw error;
  }
}

// Bounded in-memory rate limiter. Abuse control only: correctness never depends on it.
const WINDOW_MS = 60_000;
const MAX_PER_WINDOW = 20;
const MAX_TRACKED = 10_000;
const hits = new Map<string, { count: number; resetAt: number }>();

export function checkFormRateLimit(key: string, now = Date.now()): { ok: boolean; retryAfter: number } {
  if (hits.size >= MAX_TRACKED) {
    for (const [k, v] of hits) if (v.resetAt <= now) hits.delete(k);
    if (hits.size >= MAX_TRACKED) hits.delete(hits.keys().next().value as string);
  }
  const entry = hits.get(key);
  if (!entry || entry.resetAt <= now) {
    hits.set(key, { count: 1, resetAt: now + WINDOW_MS });
    return { ok: true, retryAfter: 0 };
  }
  entry.count += 1;
  return entry.count > MAX_PER_WINDOW ? { ok: false, retryAfter: Math.max(1, Math.ceil((entry.resetAt - now) / 1000)) } : { ok: true, retryAfter: 0 };
}
export const resetFormRateLimit = (): void => hits.clear();

