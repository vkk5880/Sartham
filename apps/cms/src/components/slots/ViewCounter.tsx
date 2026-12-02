import { LiveSlot, type LiveSlotProps } from '@/components/islands/LiveSlot';

export interface ViewCounterProps {
  rowId: string;
  mode?: LiveSlotProps['mode'];
  initialValue?: LiveSlotProps['initialValue'];
  className?: string;
}

/** Live `posts.views` counter. Delegates all batching and hydration to `<LiveSlot>`. */
export function ViewCounter({ rowId, mode, initialValue, className }: ViewCounterProps) {
  return (
    <LiveSlot
      collection="posts"
      field="views"
      id={rowId}
      format="number"
      mode={mode}
      initialValue={initialValue}
      className={className}
    />
  );
}
