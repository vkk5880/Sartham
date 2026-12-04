// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { Badge, badgeVariants } from '@/components/ui/badge';
import { Button, buttonVariants } from '@/components/ui/button';

afterEach(cleanup);

describe('Button', () => {
  it('renders a button with inline-flex and data-slot', () => {
    render(<Button>Click Me</Button>);
    const el = screen.getByRole('button', { name: 'Click Me' });
    expect(el.tagName).toBe('BUTTON');
    expect(el.className).toContain('inline-flex');
    expect(el.getAttribute('data-slot')).toBe('button');
    expect(el.className).toContain('bg-primary');
  });

  it('applies destructive variant, size and merged className', () => {
    render(
      <Button variant="destructive" size="sm" className="custom-btn">
        Delete
      </Button>,
    );
    const el = screen.getByRole('button', { name: 'Delete' });
    expect(el.className).toContain('bg-destructive');
    expect(el.className).toContain('custom-btn');
    expect(el.className).toContain('h-8');
  });

  it('supports render prop composition', () => {
    render(
      <Button render={<a href="/x" />} nativeButton={false}>
        Go
      </Button>,
    );
    const el = screen.getByText('Go');
    expect(el.tagName).toBe('A');
    expect(el.getAttribute('data-slot')).toBe('button');
  });

  it('is a shared module so server components can call buttonVariants()', () => {
    const source = readFileSync(path.resolve(__dirname, '../src/components/ui/button.tsx'), 'utf8');
    expect(source).not.toMatch(/^\s*['"]use client['"]/m);
  });

  it('exposes all variants and sizes', () => {
    for (const v of ['default', 'destructive', 'outline', 'secondary', 'ghost', 'link'] as const) {
      expect(buttonVariants({ variant: v })).toContain('inline-flex');
    }
    for (const s of ['default', 'sm', 'lg', 'icon'] as const) {
      expect(buttonVariants({ size: s })).toContain('inline-flex');
    }
  });
});

describe('Badge', () => {
  it('renders secondary and outline badges with token classes', () => {
    render(
      <>
        <Badge variant="secondary">Active</Badge>
        <Badge variant="outline">Draft</Badge>
      </>,
    );
    const a = screen.getByText('Active');
    const d = screen.getByText('Draft');
    expect(a.tagName).toBe('SPAN');
    expect(a.getAttribute('data-slot')).toBe('badge');
    expect(a.className).toContain('bg-secondary');
    expect(d.className).toContain('text-foreground');
    expect(d.className).toContain('border-border');
  });

  it('merges className, supports render, and exposes all variants', () => {
    render(
      <Badge variant="destructive" className="extra" render={<a href="/y" />}>
        Bad
      </Badge>,
    );
    const el = screen.getByText('Bad');
    expect(el.tagName).toBe('A');
    expect(el.className).toContain('extra');
    expect(el.className).toContain('bg-destructive');
    for (const v of ['default', 'secondary', 'destructive', 'outline'] as const) {
      expect(badgeVariants({ variant: v })).toContain('rounded');
    }
  });
});

describe('source scan', () => {
  for (const file of ['button.tsx', 'badge.tsx']) {
    it(`${file} has no forbidden imports or palette classes`, () => {
      const src = readFileSync(path.resolve(__dirname, '../src/components/ui', file), 'utf8');
      for (const bad of ['@payloadcms/', 'payload', '@radix-ui/', 'vaul', 'framer-motion', 'bg-blue-', 'text-slate-', 'asChild']) {
        expect(src).not.toContain(bad);
      }
    });
  }
});
