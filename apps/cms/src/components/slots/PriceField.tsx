import { LiveSlot, type LiveSlotProps } from '@/components/islands/LiveSlot';

export interface PriceFieldProps {
  rowId?: string;
  /** Alias of `rowId`. */
  productId?: string;
  /** Selects `custom:commerce_price:<sku>`. Takes precedence over `rowId`. */
  sku?: string;
  mode?: LiveSlotProps['mode'];
  /** Accepted for forward compatibility. `LiveSlot` formats currency as USD. */
  currency?: string;
  /** `major` (default) is used as stored; `minor` divides initial and ssr values by 100. */
  valueUnit?: 'major' | 'minor';
  initialValue?: string | number;
  ssrValue?: string | number;
  fallbackLabel?: string;
  className?: string;
}

const ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;

function scale(value: string | number | undefined, unit: 'major' | 'minor') {
  if (unit !== 'minor' || value === undefined) return value;
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) ? n / 100 : undefined;
}

/**
 * Live product price. Key `products:price:<id>` or `custom:commerce_price:<sku>`.
 * Without a valid identifier it renders the unavailable fallback and makes no request.
 */
export function PriceField({
  rowId,
  productId,
  sku,
  mode = 'edge',
  valueUnit = 'major',
  initialValue,
  ssrValue,
  fallbackLabel = 'Price unavailable',
  className,
}: PriceFieldProps) {
  const id = rowId ?? productId;
  const useSku = sku !== undefined;
  const ident = useSku ? sku : id;
  if (ident === undefined || !ID_RE.test(ident)) {
    return (
      <span data-unavailable="true" aria-disabled="true" className={className}>
        {fallbackLabel}
      </span>
    );
  }
  const shared = {
    mode,
    format: 'currency' as const,
    initialValue: scale(initialValue, valueUnit),
    ssrValue: scale(ssrValue, valueUnit),
    className,
  };
  return useSku ? (
    <LiveSlot collection="custom" field="commerce_price" id={ident} customKey="commerce_price" customArgs={ident} {...shared} />
  ) : (
    <LiveSlot collection="products" field="price" id={ident} {...shared} />
  );
}
