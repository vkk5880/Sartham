'use client';

import * as React from 'react';
import type { ResolvedMenuItem } from '@sartham/sdk/features/menus';
import { Button } from '@/components/ui/button';
import { Sheet, SheetContent, SheetHeader, SheetTitle, SheetTrigger } from '@/components/ui/sheet';

export interface MobileMenuDrawerProps {
  items: readonly ResolvedMenuItem[];
  label?: string;
  triggerLabel?: string;
  idPrefix?: string;
}

const linkRel = (newTab: boolean) => (newTab ? 'noopener noreferrer' : undefined);

function DrawerList({ items, prefix, depth }: { items: readonly ResolvedMenuItem[]; prefix: string; depth: number }) {
  return (
    <ul className={depth === 1 ? 'flex flex-col gap-2' : 'mt-1 flex flex-col gap-1 pl-4'}>
      {items.map((item) => (
        <li key={`${prefix}-${item.id}`}>
          <a
            href={item.href}
            target={item.newTab ? '_blank' : undefined}
            rel={linkRel(item.newTab)}
            className="text-base font-medium hover:underline"
          >
            {item.label}
          </a>
          {item.children.length > 0 && depth < 3 ? (
            <DrawerList items={item.children} prefix={`${prefix}-${item.id}`} depth={depth + 1} />
          ) : null}
        </li>
      ))}
    </ul>
  );
}

/** Mobile navigation in a Base UI sheet: focus is contained while open, `Escape` closes, focus returns to the trigger. */
export function MobileMenuDrawer({
  items,
  label = 'Mobile navigation',
  triggerLabel = 'Open menu',
  idPrefix,
}: MobileMenuDrawerProps): React.ReactElement {
  const generated = React.useId();
  const prefix = idPrefix ?? `drawer-${generated.replace(/:/g, '')}`;
  return (
    <Sheet>
      <SheetTrigger render={<Button variant="ghost" size="icon" aria-label={triggerLabel} />}>
        <span aria-hidden="true">{'\u2630'}</span>
      </SheetTrigger>
      <SheetContent side="left">
        <SheetHeader>
          <SheetTitle>Menu</SheetTitle>
        </SheetHeader>
        <nav aria-label={label}>
          <DrawerList items={items} prefix={prefix} depth={1} />
        </nav>
      </SheetContent>
    </Sheet>
  );
}
