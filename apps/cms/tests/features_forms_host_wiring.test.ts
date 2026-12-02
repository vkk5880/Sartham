// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createElement } from 'react';
import { cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

// Stand-in for the M3 client barrel (V1-M3 task 3.3.4). Test-only.
vi.mock('@/features/forms/client', () => ({
  FormIsland: () => createElement('div', { 'data-testid': 'form-island' }),
}));

import { ContactForm } from '@/components/blocks/ContactForm';

afterEach(cleanup);

const source = readFileSync(join(__dirname, '../src/components/blocks/ContactForm.tsx'), 'utf8');

describe('ContactForm host wiring (2C.3.8)', () => {
  it('imports the forms client barrel only, never the server barrel', () => {
    const specifiers = [...source.matchAll(/from\s+['"]([^'"]+)['"]/g)].map((m) => m[1]);
    expect(specifiers).toContain('@/features/forms/client');
    expect(specifiers).not.toContain('@/features/forms');
    expect(specifiers.some((s) => s === 'payload' || s.startsWith('@payloadcms/'))).toBe(false);
  });

  it('falls back to a standalone form when form is unset', () => {
    const { container } = render(createElement(ContactForm, {}));
    expect(container.querySelector('[data-testid="form-island"]')).toBeNull();
    expect(container.querySelector('form input[name="email"]')).not.toBeNull();
  });

  it('delegates to FormIsland when a form definition is attached', () => {
    const { container } = render(createElement(ContactForm, { formDefinition: { id: 'f1' } }));
    expect(container.querySelector('[data-testid="form-island"]')).not.toBeNull();
  });
});
