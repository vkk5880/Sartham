/**
 * Zero-dependency inline-editor attribute helper.
 *
 * Public theme components import this file, so it must never import
 * `next/headers`, `payload` or `@payload-inline-visual-editor/react`.
 * Attribute keys and the scope serialisation mirror
 * `@payload-inline-visual-editor/core@1.0.1` (`PVE_ATTR`, `serializeScope`).
 */

export type EditableFieldInput = {
  collection: string
  id: string
  field: string
  enabled?: boolean
}

const PVE_SCOPE_ATTR = 'data-pve-scope'
const PVE_FIELD_ATTR = 'data-pve-field'

export function getEditableFieldProps(input: EditableFieldInput): Record<string, string> {
  if (input.enabled !== true) return {}
  const scope =
    input.id !== ''
      ? `collection:${input.collection};id:${input.id}`
      : `collection:${input.collection}`
  return {
    [PVE_SCOPE_ATTR]: scope,
    [PVE_FIELD_ATTR]: input.field,
  }
}
