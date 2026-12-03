/** Shared by the server guard and `FormIsland`. No Node-only imports. */
import { HONEYPOT_FIELD_NAMES } from '@sartham/sdk/features/forms';

export { HONEYPOT_FIELD_NAMES };

export type HoneypotFieldName = (typeof HONEYPOT_FIELD_NAMES)[number];

/** Off-screen, not `display:none`, so simple bots still fill it. The input is also `aria-hidden` and `tabIndex={-1}`. */
export const HONEYPOT_VISUALLY_HIDDEN_STYLE = {
  position: 'absolute',
  left: '-10000px',
  top: 'auto',
  width: '1px',
  height: '1px',
  overflow: 'hidden',
} as const;

function hasTrap(source: unknown): boolean {
  if (typeof source !== 'object' || source === null) return false;
  for (const name of HONEYPOT_FIELD_NAMES) {
    if (!Object.hasOwn(source, name)) continue;
    const value = (source as Record<string, unknown>)[name];
    if (value === undefined || value === null) continue;
    if (typeof value === 'string') {
      if (value.trim() !== '') return true;
      continue;
    }
    return true; // any non-string value is a bot
  }
  return false;
}

/** Checks own keys at the root and inside `data`, on the raw payload before schema validation. */
export function isHoneypotTriggered(rawPayload: unknown): boolean {
  if (hasTrap(rawPayload)) return true;
  if (typeof rawPayload === 'object' && rawPayload !== null && Object.hasOwn(rawPayload, 'data')) {
    return hasTrap((rawPayload as { data?: unknown }).data);
  }
  return false;
}

/** Returns a shallow copy without honeypot keys. Real fields are kept. */
export function stripHoneypotFields<T extends Record<string, unknown>>(data: T): Omit<T, (typeof HONEYPOT_FIELD_NAMES)[number]> {
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(data)) {
    if ((HONEYPOT_FIELD_NAMES as readonly string[]).includes(key)) continue;
    out[key] = data[key];
  }
  if (Object.hasOwn(out, 'data') && typeof out.data === 'object' && out.data !== null && !Array.isArray(out.data)) {
    out.data = stripHoneypotFields(out.data as Record<string, unknown>);
  }
  return out as Omit<T, (typeof HONEYPOT_FIELD_NAMES)[number]>;
}
