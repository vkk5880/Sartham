import { LiveSlot, type LiveSlotProps } from '@/components/islands/LiveSlot';
import { Badge, type BadgeProps } from '@/components/ui/badge';

export interface CartCountBadgeProps {
  /** Client-supplied count (e.g. from CartDrawerIsland). A number is static and makes no request. */
  count?: number;
  /** `true` mounts `cart:badge:auth`; `false` forces the unavailable fallback. */
  live?: boolean;
  mode?: LiveSlotProps['mode'];
  initialValue?: string | number;
  ssrValue?: string | number;
  variant?: BadgeProps['variant'];
  fallbackLabel?: string;
  className?: string;
}

/**
 * Cart badge. A numeric `count` is static. `live` or an explicit `mode` mounts the
 * `cart:badge:auth` slot (default mode `client`). Anything else is the unavailable fallback.
 */
export function CartCountBadge({
  count,
  live,
  mode,
  initialValue,
  ssrValue,
  variant = 'default',
  fallbackLabel = 'Cart unavailable',
  className,
}: CartCountBadgeProps) {
  if (typeof count === 'number' && Number.isFinite(count)) {
    return (
      <Badge variant={variant} className={className}>
        {count}
      </Badge>
    );
  }
  if (live === true || (live !== false && mode !== undefined)) {
    return (
      <Badge variant={variant} className={className}>
        <LiveSlot
          collection="cart"
          field="badge"
          id="auth"
          mode={mode ?? 'client'}
          format="number"
          initialValue={initialValue}
          ssrValue={ssrValue}
        />
      </Badge>
    );
  }
  return (
    <Badge
      variant="outline"
      data-unavailable="true"
      aria-disabled="true"
      aria-label="Cart count unavailable"
      className={className}
    >
      {fallbackLabel}
    </Badge>
  );
}
