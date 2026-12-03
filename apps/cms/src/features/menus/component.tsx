import * as React from 'react';
import type { ResolvedMenuItem } from '@sartham/sdk/features/menus';
import { MenuNavClient } from './menuNavClient';

export interface MenuNavProps {
  items: readonly ResolvedMenuItem[];
  label?: string;
  idPrefix?: string;
  className?: string;
}

/** Cache-pure server component. No cookies, headers or draft mode. */
export function MenuNav({ items, label = 'Primary', idPrefix, className }: MenuNavProps): React.ReactElement | null {
  if (items.length === 0) return null;
  return (
    <nav aria-label={label} className={className}>
      <MenuNavClient items={items} idPrefix={idPrefix} />
    </nav>
  );
}

export interface SiteFooterNavProps {
  items: readonly ResolvedMenuItem[];
  label?: string;
  className?: string;
}

function FooterList({ items, depth }: { items: readonly ResolvedMenuItem[]; depth: number }) {
  return (
    <ul className={depth === 1 ? 'flex flex-wrap gap-x-6 gap-y-2' : 'mt-1 flex flex-col gap-1'}>
      {items.map((item) => (
        <li key={item.id}>
          <a
            href={item.href}
            target={item.newTab ? '_blank' : undefined}
            rel={item.newTab ? 'noopener noreferrer' : undefined}
            className="text-sm hover:underline"
          >
            {item.label}
          </a>
          {item.children.length > 0 && depth < 3 ? <FooterList items={item.children} depth={depth + 1} /> : null}
        </li>
      ))}
    </ul>
  );
}

/** Footer links are always visible, so no disclosure island is needed. */
export function SiteFooterNav({ items, label = 'Footer', className }: SiteFooterNavProps): React.ReactElement | null {
  if (items.length === 0) return null;
  return (
    <nav aria-label={label} className={className}>
      <FooterList items={items} depth={1} />
    </nav>
  );
}
