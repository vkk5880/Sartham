import { Badge } from '@/components/ui/badge';

export interface CartCountBadgeProps {
  /** Client-supplied count (e.g. from CartDrawerIsland). Omitted means unavailable. */
  count?: number;
  mode?: 'edge' | 'client' | 'ssr';
  initialValue?: string | number;
  className?: string;
}

/**
 * Explicitly unavailable in M2 unless a client `count` is supplied: the `cart:badge:auth`
 * producer does not exist yet. Mounts no `<LiveSlot>` and makes no request.
 */
export function CartCountBadge({ count, className }: CartCountBadgeProps) {
  if (typeof count === 'number' && Number.isFinite(count)) {
    return (
      <Badge variant="default" className={className}>
        {count}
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
      Cart unavailable
    </Badge>
  );
}
