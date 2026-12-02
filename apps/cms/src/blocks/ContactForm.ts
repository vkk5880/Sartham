import type { Block } from 'payload';

export const DEFAULT_CONTACT_FORM_ENDPOINT = '/api/forms/submit';

// eslint-disable-next-line no-control-regex
const UNSAFE_ENDPOINT_CHARS = /[\u0000-\u0020\u007f\\]/;

/** Accepts only relative `/api/...` paths. Mirrors `isSafeSubmitEndpoint` in the presenter. */
function isRelativeApiPath(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  if (!value.startsWith('/api/') || value.length <= '/api/'.length) return false;
  if (UNSAFE_ENDPOINT_CHARS.test(value)) return false;
  if (value.startsWith('//')) return false;
  const path = value.split(/[?#]/, 1)[0] ?? '';
  return !path.split('/').some((segment) => segment === '.' || segment === '..');
}

/** Payload field validator for `submitEndpoint`: blank is allowed (default applies). */
export function validateSubmitEndpointField(value: unknown): true | string {
  if (value === undefined || value === null || value === '') return true;
  return isRelativeApiPath(value) ? true : 'Submit endpoint must be a relative /api/... path.';
}

/** Universal block: contact form that delegates to the M3 FormIsland when a form is attached. */
export const ContactFormBlock: Block = {
  slug: 'contact-form',
  interfaceName: 'ContactFormBlock',
  labels: { singular: 'Contact Form', plural: 'Contact Forms' },
  fields: [
    {
      name: 'variant',
      type: 'select',
      defaultValue: 'mist',
      options: [
        { label: 'Mist', value: 'mist' },
        { label: 'Dusk', value: 'dusk' },
        { label: 'Veil', value: 'veil' },
      ],
    },
    { name: 'form', type: 'relationship', relationTo: 'forms' },
    { name: 'heading', type: 'text' },
    { name: 'description', type: 'textarea' },
    { name: 'submitLabel', type: 'text', defaultValue: 'Send Message' },
    { name: 'successMessage', type: 'text' },
    {
      name: 'submitEndpoint',
      type: 'text',
      defaultValue: DEFAULT_CONTACT_FORM_ENDPOINT,
      validate: validateSubmitEndpointField,
    },
  ],
};
