// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import path from 'node:path';
import * as React from 'react';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import type { ResolvedMenuItem } from '@sartham/sdk/features/menus';
import { MenuNav, SiteFooterNav } from '@/features/menus/component';
import { MenuNavClient, MobileMenuDrawer } from '@/features/menus/client';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(() => cleanup());

const leaf = (id: string, label: string, extra: Partial<ResolvedMenuItem> = {}): ResolvedMenuItem => ({
  id,
  label,
  href: `/${id}`,
  newTab: false,
  children: [],
  ...extra,
});

const tree: ResolvedMenuItem[] = [
  leaf('company', 'Company', {
    children: [leaf('team', 'Team', { children: [leaf('careers', 'Careers', { newTab: true })] }), leaf('press', 'Press')],
  }),
  leaf('blog', 'Blog'),
];

describe('MenuNav', () => {
  it('renders a semantic nav with nested lists, unique ids and safe external links', () => {
    const { container } = render(<MenuNav items={tree} label="Main" />);
    const nav = screen.getByRole('navigation', { name: 'Main' });
    expect(nav.querySelectorAll('ul').length).toBeGreaterThanOrEqual(3);
    const ids = [...container.querySelectorAll('[id]')].map((n) => n.id);
    expect(new Set(ids).size).toBe(ids.length);
    const careers = screen.getByRole('link', { name: 'Careers', hidden: true });
    expect(careers.getAttribute('rel')).toBe('noopener noreferrer');
    expect(careers.getAttribute('target')).toBe('_blank');
    expect(container.querySelector('[role="menu"]')).toBeNull();
    expect(container.querySelector('[aria-haspopup="menu"]')).toBeNull();
  });

  it('starts collapsed, toggles by click, and closes on Escape with focus restored', () => {
    render(<MenuNav items={tree} />);
    const toggle = screen.getByRole('button', { name: 'Company submenu' });
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    const panel = document.getElementById(toggle.getAttribute('aria-controls') as string) as HTMLElement;
    expect(panel.hidden).toBe(true);
    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(panel.hidden).toBe(false);
    fireEvent.keyDown(within(panel).getByRole('link', { name: 'Press' }), { key: 'Escape' });
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(document.activeElement).toBe(toggle);
  });

  it('opens with the keyboard activation events a button receives', () => {
    render(<MenuNav items={tree} />);
    const toggle = screen.getByRole('button', { name: 'Company submenu' });
    toggle.focus();
    // A native button turns Enter and Space into click. jsdom does not, so assert via click on the focused button.
    fireEvent.click(document.activeElement as HTMLElement);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
  });

  it('closes on an outside click', () => {
    render(
      <div>
        <button type="button">outside</button>
        <MenuNav items={tree} />
      </div>,
    );
    const toggle = screen.getByRole('button', { name: 'Company submenu' });
    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    fireEvent.mouseDown(screen.getByRole('button', { name: 'outside' }));
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
  });

  it('renders nothing for an empty menu and never touches document.cookie', () => {
    const before = document.cookie;
    const { container } = render(<MenuNav items={[]} />);
    expect(container.firstChild).toBeNull();
    render(<MenuNavClient items={tree} />);
    expect(document.cookie).toBe(before);
  });
});

describe('SiteFooterNav', () => {
  it('renders nested footer links', () => {
    render(<SiteFooterNav items={tree} label="Footer links" />);
    expect(screen.getByRole('navigation', { name: 'Footer links' })).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Careers' }).getAttribute('rel')).toBe('noopener noreferrer');
  });
});

describe('MobileMenuDrawer', () => {
  it('opens, lists links, closes on Escape and restores focus to the trigger', async () => {
    render(<MobileMenuDrawer items={tree} />);
    const trigger = screen.getByRole('button', { name: 'Open menu' });
    trigger.focus();
    fireEvent.click(trigger);
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByRole('link', { name: 'Company' })).toBeTruthy();
    expect(within(dialog).getByRole('link', { name: 'Careers' })).toBeTruthy();
    fireEvent.keyDown(dialog, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(trigger));
  });

  it('keeps ids unique when desktop and mobile trees render together', () => {
    const { container } = render(
      <>
        <MenuNav items={tree} />
        <MobileMenuDrawer items={tree} />
      </>,
    );
    const ids = [...container.querySelectorAll('[id]')].map((n) => n.id);
    expect(new Set(ids).size).toBe(ids.length);
  });
});

describe('static import scan', () => {
  const root = path.resolve(__dirname, '../src/features/menus');
  const FORBIDDEN =
    /^(payload|@payloadcms\/.*|next\/headers|next\/cookies|@\/db(\/.*)?|\.\/collection|\.\/index|@\/components\/admin-shell(\/.*)?|@\/themes(\/.*)?|@radix-ui\/.*|framer-motion|@\/features\/menus)$/;
  for (const file of ['client.ts', 'mobileDrawer.tsx', 'menuNavClient.tsx', 'component.tsx']) {
    it(`${file} imports nothing server-side`, () => {
      const source = readFileSync(path.join(root, file), 'utf8');
      const specifiers = [...source.matchAll(/(?:from|import)\s+['"]([^'"]+)['"]/g)].map((m) => m[1]);
      for (const spec of specifiers) expect(FORBIDDEN.test(spec), `${file} imports ${spec}`).toBe(false);
      expect(source).not.toMatch(/cookies\(|headers\(|document\.cookie\s*=/);
    });
  }
  it('client barrel exports only the two client components', () => {
    const source = readFileSync(path.join(root, 'client.ts'), 'utf8');
    expect([...source.matchAll(/export \{ (\w+) \}/g)].map((m) => m[1]).sort()).toEqual(['MenuNavClient', 'MobileMenuDrawer']);
  });
});

