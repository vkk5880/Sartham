// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';

afterEach(cleanup);

const uiDir = path.resolve(__dirname, '../src/components/ui');

describe('Select', () => {
  it('portals admin-surface popup into body and fires onValueChange', async () => {
    const spy = vi.fn();
    render(
      <Select onValueChange={spy}>
        <SelectTrigger>
          <SelectValue placeholder="Pick" />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="a">Alpha</SelectItem>
          <SelectItem value="b">Beta</SelectItem>
        </SelectContent>
      </Select>,
    );
    fireEvent.click(screen.getByRole('combobox'));
    const alpha = await screen.findByRole('option', { name: 'Alpha' });
    const popup = alpha.closest('[data-slot="select-content"]') as HTMLElement;
    expect(document.body.contains(popup)).toBe(true);
    expect(popup.classList.contains('cms-admin-surface')).toBe(true);
    const positioner = popup.parentElement as HTMLElement;
    expect(positioner.classList.contains('cms-admin-surface')).toBe(true);
    fireEvent.click(alpha);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0]![0]).toBe('a');
  });

  it('accepts size sm and default on the trigger', () => {
    render(
      <Select>
        <SelectTrigger size="sm" data-testid="t1">
          <SelectValue />
        </SelectTrigger>
      </Select>,
    );
    expect(screen.getByTestId('t1').getAttribute('data-size')).toBe('sm');
    cleanup();
    render(
      <Select>
        <SelectTrigger data-testid="t2">
          <SelectValue />
        </SelectTrigger>
      </Select>,
    );
    expect(screen.getByTestId('t2').getAttribute('data-size')).toBe('default');
  });

  it('has no hardcoded option list and no forbidden imports', () => {
    const src = readFileSync(path.join(uiDir, 'select.tsx'), 'utf8');
    expect(src).not.toMatch(/<SelectItem[^>]*value=/);
    expect(src).not.toMatch(/@radix-ui|@payloadcms/);
    expect(src).toContain('@base-ui/react/select');
  });
});

describe('Switch', () => {
  it('exposes role=switch/aria-checked and fires onCheckedChange', () => {
    const spy = vi.fn();
    render(<Switch checked={false} onCheckedChange={spy} />);
    const el = screen.getByRole('switch');
    expect(el.getAttribute('aria-checked')).toBe('false');
    fireEvent.click(el);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0]![0]).toBe(true);
  });

  it('source uses semantic tokens and Base UI only', () => {
    const src = readFileSync(path.join(uiDir, 'switch.tsx'), 'utf8');
    expect(src).toContain('@base-ui/react/switch');
    expect(src).toContain('data-[checked]:bg-primary');
    expect(src).toContain('bg-input');
    expect(src).toContain('bg-background');
    expect(src).not.toMatch(/@radix-ui|@payloadcms/);
  });
});
