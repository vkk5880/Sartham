'use client';

import * as React from 'react';

import { LiveSlot, type LiveSlotProps } from '@/components/islands/LiveSlot';
import { Badge } from '@/components/ui/badge';

export interface StockBadgeProps {
  rowId?: string;
  /** Alias of `rowId`. */
  productId?: string;
  /** Selects `custom:commerce_stock:<sku>`. Takes precedence over `rowId`. */
  sku?: string;
  mode?: LiveSlotProps['mode'];
  valueUnit?: never;
  initialValue?: string | number;
  ssrValue?: string | number;
  fallbackLabel?: string;
  className?: string;
}

const ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;

function parseCount(text: string | null | undefined): number | null {
  const n = Number((text ?? '').replace(/,/g, ''));
  return text !== null && text !== undefined && text.trim() !== '' && Number.isFinite(n) ? n : null;
}

/**
 * Live stock badge. Key `inventory:stock:<id>` or `custom:commerce_stock:<sku>`.
 * Shows `In Stock (N)` or `Out of Stock`. Without a valid identifier it renders the
 * unavailable fallback and makes no request.
 */
export function StockBadge({
  rowId,
  productId,
  sku,
  mode = 'edge',
  initialValue,
  ssrValue,
  fallbackLabel = 'Stock unavailable',
  className,
}: StockBadgeProps) {
  const id = rowId ?? productId;
  const useSku = sku !== undefined;
  const ident = useSku ? sku : id;
  const valid = ident !== undefined && ID_RE.test(ident);
  const countRef = React.useRef<HTMLSpanElement>(null);
  const [count, setCount] = React.useState<number | null>(() =>
    parseCount(String((mode === 'ssr' ? (ssrValue ?? initialValue) : initialValue) ?? '')),
  );

  React.useEffect(() => {
    const el = countRef.current;
    if (!el) return undefined;
    const sync = () => setCount(parseCount(el.textContent));
    sync();
    const observer = new MutationObserver(sync);
    observer.observe(el, { childList: true, characterData: true, subtree: true });
    return () => observer.disconnect();
  }, [valid, mode]);

  if (!valid) {
    return (
      <Badge variant="outline" data-unavailable="true" aria-disabled="true" className={className}>
        {fallbackLabel}
      </Badge>
    );
  }

  const out = count === 0;
  const shared = { mode, initialValue, ssrValue, format: 'number' as const };
  return (
    <Badge variant={out ? 'destructive' : 'default'} className={className}>
      {out ? 'Out of Stock' : 'In Stock ('}
      <span ref={countRef} hidden={out}>
        {useSku ? (
          <LiveSlot collection="custom" field="commerce_stock" id={ident} customKey="commerce_stock" customArgs={ident} {...shared} />
        ) : (
          <LiveSlot collection="inventory" field="stock" id={ident} {...shared} />
        )}
      </span>
      {out ? null : ')'}
    </Badge>
  );
}
