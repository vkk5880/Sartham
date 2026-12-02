export interface PriceFieldProps {
  rowId?: string;
  mode?: 'edge' | 'client' | 'ssr';
  initialValue?: string | number;
  className?: string;
}

/**
 * Explicitly unavailable in M2: the `products` producer does not exist yet.
 * Accepts the forward-compatible props but mounts no `<LiveSlot>` and makes no request.
 */
export function PriceField({ className }: PriceFieldProps) {
  return (
    <span data-unavailable="true" aria-disabled="true" className={className}>
      Price unavailable
    </span>
  );
}
