'use client';

import * as React from 'react';

import { AppIslandShell } from '@/components/islands/AppIslandShell';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
  SheetTrigger,
} from '@/components/ui/sheet';

export interface CartLineItem {
  id: string;
  name: string;
  /** Unit price in major currency units. */
  price: number;
  quantity: number;
}

export interface CartDrawerIslandProps {
  initialItems?: CartLineItem[];
  checkoutHref?: string;
  currency?: string;
  isEditorPreview?: boolean;
}

export const CART_ADD_EVENT = 'sartham:cart:add';

export type CartAddDetail = Omit<CartLineItem, 'quantity'> & { quantity?: number };

/** Announces an item to every mounted cart drawer. No-op outside the browser. */
export function dispatchCartAddItem(item: CartAddDetail): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new CustomEvent<CartAddDetail>(CART_ADD_EVENT, { detail: item }));
}

function isValidDetail(value: unknown): value is CartAddDetail {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.id === 'string' &&
    typeof v.name === 'string' &&
    typeof v.price === 'number' &&
    Number.isFinite(v.price) &&
    (v.quantity === undefined ||
      (typeof v.quantity === 'number' && Number.isInteger(v.quantity) && v.quantity > 0))
  );
}

function addItem(items: CartLineItem[], detail: CartAddDetail): CartLineItem[] {
  const quantity = detail.quantity ?? 1;
  const existing = items.find((i) => i.id === detail.id);
  if (existing) {
    return items.map((i) => (i.id === detail.id ? { ...i, quantity: i.quantity + quantity } : i));
  }
  return [...items, { id: detail.id, name: detail.name, price: detail.price, quantity }];
}

function CartDrawerInner({
  initialItems,
  checkoutHref = '/checkout',
  currency,
}: CartDrawerIslandProps): React.ReactElement {
  const [items, setItems] = React.useState<CartLineItem[]>(() => initialItems ?? []);

  React.useEffect(() => {
    const onAdd = (event: Event) => {
      const detail = (event as CustomEvent<unknown>).detail;
      if (isValidDetail(detail)) setItems((prev) => addItem(prev, detail));
    };
    window.addEventListener(CART_ADD_EVENT, onAdd);
    return () => window.removeEventListener(CART_ADD_EVENT, onAdd);
  }, []);

  const count = items.reduce((sum, i) => sum + i.quantity, 0);
  const subtotal = items.reduce((sum, i) => sum + i.price * i.quantity, 0);
  const money = (n: number) => (currency ? `${currency} ${n.toFixed(2)}` : n.toFixed(2));

  return (
    <Sheet>
      <SheetTrigger
        render={<Button variant="outline" aria-label={`Open cart, ${count} items`} />}
      >
        Cart
        <Badge data-testid="cart-count" variant={count > 0 ? 'default' : 'outline'}>
          {count}
        </Badge>
      </SheetTrigger>
      <SheetContent side="right">
        <SheetHeader>
          <SheetTitle>Your cart</SheetTitle>
          <SheetDescription>{count === 0 ? 'Your cart is empty.' : `${count} item(s)`}</SheetDescription>
        </SheetHeader>
        <ul className="flex flex-col gap-2">
          {items.map((item) => (
            <li key={item.id} className="flex justify-between text-sm">
              <span>
                {item.name} × {item.quantity}
              </span>
              <span>{money(item.price * item.quantity)}</span>
            </li>
          ))}
        </ul>
        <SheetFooter>
          <p className="flex justify-between text-sm font-medium">
            <span>Subtotal</span>
            <span data-testid="cart-subtotal">{money(subtotal)}</span>
          </p>
          <a
            href={checkoutHref}
            className="bg-primary text-primary-foreground inline-flex h-9 items-center justify-center rounded-md px-4 text-sm font-medium"
          >
            Checkout
          </a>
        </SheetFooter>
      </SheetContent>
    </Sheet>
  );
}

export function CartDrawerIsland(props: CartDrawerIslandProps): React.ReactElement {
  return (
    <AppIslandShell islandId="cart-drawer" label="Cart" isEditorPreview={props.isEditorPreview}>
      <CartDrawerInner {...props} />
    </AppIslandShell>
  );
}
