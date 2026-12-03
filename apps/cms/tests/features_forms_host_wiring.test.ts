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

describe('ContactForm hydration wiring (2C.5.4)', () => {
  const helper = readFileSync(join(__dirname, '../src/features/puck/hydratePageData.ts'), 'utf8');
  const page = readFileSync(join(__dirname, '../src/app/(frontend)/[...slug]/page.tsx'), 'utf8');

  it('hydratePageData reads forms in one batched query and never imports the forms server barrel', () => {
    expect(helper).toMatch(/collection:\s*'forms'/);
    expect(helper).toMatch(/id:\s*\{\s*in:\s*uniqueFormIds\s*\}/);
    const specifiers = [...helper.matchAll(/from\s+['"]([^'"]+)['"]/g)].map((m) => m[1]);
    expect(specifiers).not.toContain('@/features/forms');
  });

  it('the public page hydrates through hydratePageBlocks with draft: false', () => {
    expect(page).toMatch(/hydratePageBlocks\(\{[\s\S]*?draft:\s*false/);
  });
});

describe('ContactForm block and endpoint wiring (3.3.4a)', () => {
  it('the block links an optional forms relationship and defaults to /api/forms/submit', async () => {
    const { ContactFormBlock } = await import('@/blocks/ContactForm');
    const form = (ContactFormBlock.fields as any[]).find((f) => f.name === 'form');
    expect(form).toMatchObject({ type: 'relationship', relationTo: 'forms' });
    expect(form.required).toBeFalsy();
    expect((ContactFormBlock.fields as any[]).find((f) => f.name === 'submitEndpoint').defaultValue).toBe('/api/forms/submit');
  });

  it('hydration attaches a clean FormDefinition without emails', async () => {
    const { mapPayloadFormToPublicDefinition } = await import('@/features/puck/hydratePageData');
    const def = mapPayloadFormToPublicDefinition({
      id: 7,
      title: 'T',
      emails: [{ emailTo: 'secret@example.com' }],
      fields: [{ blockType: 'email', name: 'email', label: 'Email', required: true }],
      confirmationType: 'message',
    });
    expect(def).toMatchObject({ id: '7', fields: [{ name: 'email', type: 'email', required: true }] });
    expect(JSON.stringify(def)).not.toContain('secret@example.com');
  });

  it('normalizes legacy and unsafe endpoints', async () => {
    const { normalizeContactFormEndpoint } = await import('@/components/blocks/ContactForm');
    expect(normalizeContactFormEndpoint('/api/form-submissions')).toBe('/api/forms/submit');
    expect(normalizeContactFormEndpoint('')).toBe('/api/forms/submit');
    expect(normalizeContactFormEndpoint('https://evil.test/x')).toBe('/api/forms/submit');
  });
});
