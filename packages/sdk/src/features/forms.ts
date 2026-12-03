import { z } from 'zod'

export const FORM_FIELD_TYPES = ['text', 'email', 'number', 'select', 'multiselect', 'checkbox', 'textarea'] as const
export type FormFieldType = (typeof FORM_FIELD_TYPES)[number]

export const FORM_FIELD_NAME_REGEX = /^[a-zA-Z][a-zA-Z0-9_-]*$/
export const MAX_FORM_FIELDS = 50
export const MAX_FORM_FIELD_NAME_LENGTH = 128
export const MAX_FORM_VALUE_LENGTH = 10_000
export const MAX_FORM_ARRAY_LENGTH = 50
export const MAX_FORM_OPTIONS = 100
export const MAX_FORM_BODY_BYTES = 65_536
export const HONEYPOT_FIELD_NAMES = ['_hp_website', '_hp_company'] as const

/** Names a form field may never use. Includes honeypot keys, envelope keys and prototype keys. */
export const RESERVED_FORM_FIELD_NAMES: readonly string[] = [
  ...HONEYPOT_FIELD_NAMES,
  'formId',
  'requestId',
  '__proto__',
  'constructor',
  'prototype',
]

const RESERVED = new Set(RESERVED_FORM_FIELD_NAMES)

/** True when `name` is a legal, non-reserved form field name. */
export function isValidFormFieldName(name: unknown): name is string {
  return (
    typeof name === 'string' &&
    name.length <= MAX_FORM_FIELD_NAME_LENGTH &&
    FORM_FIELD_NAME_REGEX.test(name) &&
    !RESERVED.has(name)
  )
}

const FieldNameSchema = z.string().refine(isValidFormFieldName, { message: 'Invalid or reserved field name' })

const OptionSchema = z.object({
  label: z.string().min(1).max(200),
  value: z.string().min(1).max(200),
})

export const FormFieldSchema = z.object({
  name: FieldNameSchema,
  label: z.string().max(200).optional(),
  type: z.enum(FORM_FIELD_TYPES),
  required: z.boolean().optional(),
  placeholder: z.string().max(200).optional(),
  defaultValue: z.union([z.string().max(MAX_FORM_VALUE_LENGTH), z.boolean(), z.number()]).optional(),
  options: z.array(OptionSchema).max(MAX_FORM_OPTIONS).optional(),
  width: z.number().min(0).max(100).optional(),
})
export type FormField = z.infer<typeof FormFieldSchema>

export const FormConfirmationSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('message'), message: z.string().max(2000).optional() }),
  z.object({ type: z.literal('redirect'), redirectUrl: z.string().min(1).max(2048) }),
])
export type FormConfirmation = z.infer<typeof FormConfirmationSchema>

export const FormDefinitionSchema = z
  .object({
    id: z.union([z.string().min(1), z.number().int()]).transform((v) => String(v)),
    title: z.string().min(1).max(200),
    fields: z.array(FormFieldSchema).max(MAX_FORM_FIELDS),
    submitButtonLabel: z.string().max(100).optional(),
    confirmation: FormConfirmationSchema,
  })
  .superRefine((form, ctx) => {
    const seen = new Set<string>()
    form.fields.forEach((field, index) => {
      if (seen.has(field.name)) {
        ctx.addIssue({ code: 'custom', path: ['fields', index, 'name'], message: 'Duplicate field name' })
      }
      seen.add(field.name)
    })
  })
export type FormDefinition = z.infer<typeof FormDefinitionSchema>

export const RequestIdSchema = z
  .string()
  .min(8)
  .max(128)
  .regex(/^[A-Za-z0-9_-]+$/, 'requestId must be URL-safe')

export const FormSubmissionPayloadSchema = z.object({
  formId: z.union([z.string().min(1).max(128), z.number().int()]).transform((v) => String(v)),
  requestId: RequestIdSchema,
  data: z.record(z.string(), z.unknown()),
})
export type FormSubmissionPayload = z.infer<typeof FormSubmissionPayloadSchema>

export const FormSubmissionResultSchema = z.object({
  success: z.boolean(),
  submissionId: z.string().optional(),
  message: z.string().optional(),
  redirectUrl: z.string().optional(),
  errors: z.record(z.string(), z.string()).optional(),
  retryable: z.boolean().optional(),
})
export type FormSubmissionResult = z.infer<typeof FormSubmissionResultSchema>

// ---------------------------------------------------------------------------
// Pure document normalization (shared by the server plugin and the client island)
// ---------------------------------------------------------------------------

type Rec = Record<string, unknown>
const isRec = (v: unknown): v is Rec => typeof v === 'object' && v !== null && !Array.isArray(v)
const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() !== '' ? v : undefined)

/** Flattens a Lexical or Slate tree to plain text. Bounded depth and length. */
export function richTextToPlainText(node: unknown, depth = 0, budget = { left: 2000 }): string {
  if (depth > 12 || budget.left <= 0 || node === null || node === undefined) return ''
  if (typeof node === 'string') return node
  if (Array.isArray(node)) {
    return node
      .map((n) => richTextToPlainText(n, depth + 1, budget))
      .filter(Boolean)
      .join('\n')
      .slice(0, 2000)
  }
  if (!isRec(node)) return ''
  if (typeof node.text === 'string') {
    budget.left -= node.text.length
    return node.text
  }
  if (isRec(node.root)) return richTextToPlainText(node.root.children, depth + 1, budget)
  if (Array.isArray(node.children)) {
    const parts = node.children.map((n) => richTextToPlainText(n, depth + 1, budget))
    return parts.join('')
  }
  return ''
}

function normalizeFieldType(raw: unknown): FormFieldType | null {
  return typeof raw === 'string' && (FORM_FIELD_TYPES as readonly string[]).includes(raw) ? (raw as FormFieldType) : null
}

function normalizeOptions(raw: unknown): Array<{ label: string; value: string }> | undefined {
  if (!Array.isArray(raw)) return undefined
  const out: Array<{ label: string; value: string }> = []
  for (const entry of raw.slice(0, MAX_FORM_OPTIONS)) {
    if (!isRec(entry)) continue
    const value = str(entry.value)
    if (!value) continue
    out.push({ label: str(entry.label) ?? value, value })
  }
  return out
}

/**
 * Maps either a `FormDefinition` or a raw `@payloadcms/plugin-form-builder` document to a clean
 * `FormDefinition`. Notification `emails` are never copied. Returns `null` when the input is unusable.
 */
export function normalizeFormDocument(doc: unknown): FormDefinition | null {
  if (!isRec(doc)) return null
  const id = doc.id
  if ((typeof id !== 'string' && typeof id !== 'number') || String(id) === '') return null

  const fields: FormField[] = []
  if (Array.isArray(doc.fields)) {
    for (const raw of doc.fields.slice(0, MAX_FORM_FIELDS)) {
      if (!isRec(raw)) continue
      const type = normalizeFieldType(raw.type ?? raw.blockType)
      if (!type || !isValidFormFieldName(raw.name)) continue
      const field: FormField = { name: raw.name, type }
      const label = str(raw.label)
      if (label) field.label = label
      if (raw.required === true) field.required = true
      const placeholder = str(raw.placeholder)
      if (placeholder) field.placeholder = placeholder
      if (typeof raw.defaultValue === 'string' || typeof raw.defaultValue === 'boolean' || typeof raw.defaultValue === 'number') {
        field.defaultValue = raw.defaultValue
      }
      if (type === 'select' || type === 'multiselect') field.options = normalizeOptions(raw.options) ?? []
      if (typeof raw.width === 'number' && raw.width >= 0 && raw.width <= 100) field.width = raw.width
      fields.push(field)
    }
  }

  let confirmation: FormConfirmation
  const rawConfirmation = doc.confirmation
  const type = isRec(rawConfirmation) ? rawConfirmation.type : doc.confirmationType
  if (type === 'redirect') {
    const redirect = isRec(doc.redirect) ? doc.redirect : isRec(rawConfirmation) ? rawConfirmation : {}
    const url = str(redirect.url) ?? str((redirect as Rec).redirectUrl)
    confirmation = url ? { type: 'redirect', redirectUrl: url } : { type: 'message' }
  } else {
    const message = isRec(rawConfirmation) ? rawConfirmation.message : doc.confirmationMessage
    const text = typeof message === 'string' ? message : richTextToPlainText(message)
    confirmation = text.trim() ? { type: 'message', message: text.trim().slice(0, 2000) } : { type: 'message' }
  }

  const title = str(doc.title) ?? 'Form'
  const result: FormDefinition = { id: String(id), title: title.slice(0, 200), fields, confirmation }
  const submit = str(doc.submitButtonLabel)
  if (submit) result.submitButtonLabel = submit.slice(0, 100)
  return result
}
