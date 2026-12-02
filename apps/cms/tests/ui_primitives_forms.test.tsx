// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import * as React from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { Input, type InputProps } from '@/components/ui/input';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';

afterEach(cleanup);

describe('Input', () => {
  it('carries semantic token classes', () => {
    render(<Input placeholder="Email" defaultValue="a@b.com" />);
    const el = screen.getByPlaceholderText('Email');
    for (const c of [
      'border-input',
      'bg-background',
      'text-foreground',
      'placeholder:text-muted-foreground',
      'focus-visible:ring-2',
      'focus-visible:ring-ring',
    ]) {
      expect(el.className).toContain(c);
    }
  });

  it('updates value in uncontrolled mode', () => {
    render(<Input placeholder="Email" defaultValue="a@b.com" />);
    const el = screen.getByPlaceholderText('Email') as HTMLInputElement;
    expect(el.value).toBe('a@b.com');
    fireEvent.change(el, { target: { value: 'c@d.com' } });
    expect(el.value).toBe('c@d.com');
  });

  it('updates value in controlled mode', () => {
    function Controlled() {
      const [v, setV] = React.useState('x');
      const props: InputProps = { value: v, onChange: (e) => setV(e.target.value), placeholder: 'Ctl' };
      return <Input {...props} />;
    }
    render(<Controlled />);
    const el = screen.getByPlaceholderText('Ctl') as HTMLInputElement;
    fireEvent.change(el, { target: { value: 'y' } });
    expect(el.value).toBe('y');
  });

  it('merges className', () => {
    render(<Input placeholder="m" className="extra" />);
    expect(screen.getByPlaceholderText('m').className).toContain('extra');
  });
});

function Demo() {
  return (
    <Tabs defaultValue="colors">
      <TabsList>
        <TabsTrigger value="colors">Colors</TabsTrigger>
        <TabsTrigger value="type">Type</TabsTrigger>
      </TabsList>
      <TabsContent value="colors">Color Panel</TabsContent>
      <TabsContent value="type">Type Panel</TabsContent>
    </Tabs>
  );
}

describe('Tabs', () => {
  it('exposes tablist, tab and tabpanel roles', () => {
    render(<Demo />);
    expect(screen.getByRole('tablist')).toBeTruthy();
    expect(screen.getAllByRole('tab')).toHaveLength(2);
    expect(screen.getByRole('tabpanel').textContent).toBe('Color Panel');
    expect(screen.getByRole('tablist').className).toContain('bg-muted');
  });

  it('switches panels on click', () => {
    render(<Demo />);
    fireEvent.click(screen.getByRole('tab', { name: 'Type' }));
    expect(screen.getByText('Type Panel')).toBeTruthy();
    expect(screen.queryByText('Color Panel')).toBeNull();
    expect(screen.getByRole('tab', { name: 'Type' }).getAttribute('aria-selected')).toBe('true');
  });

  it('moves focus between triggers with arrow keys', async () => {
    render(<Demo />);
    const colors = screen.getByRole('tab', { name: 'Colors' });
    colors.focus();
    fireEvent.keyDown(colors, { key: 'ArrowRight' });
    const type = screen.getByRole('tab', { name: 'Type' });
    await waitFor(() => expect(document.activeElement).toBe(type));
    expect(type.getAttribute('tabindex')).toBe('0');
  });
});

describe('source scan', () => {
  for (const file of ['input.tsx', 'tabs.tsx']) {
    it(`${file} has no forbidden imports or palette classes`, () => {
      const src = readFileSync(path.resolve(__dirname, '../src/components/ui', file), 'utf8');
      for (const bad of ['@payloadcms/', 'payload', '@radix-ui/', 'react-hook-form', 'bg-blue-', 'text-slate-', 'asChild']) {
        expect(src).not.toContain(bad);
      }
      expect(src).toContain('@base-ui/react/');
    });
  }
});
