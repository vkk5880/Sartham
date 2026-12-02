'use client';

import * as React from 'react';

export interface AppIslandShellProps {
  islandId?: string;
  label?: string;
  isEditorPreview?: boolean;
  previewPlaceholder?: React.ReactNode;
  fallback?: React.ReactNode;
  children: React.ReactNode;
}

const subscribe = (): (() => void) => () => {};
const getClientSnapshot = (): boolean => true;
const getServerSnapshot = (): boolean => false;

interface BoundaryProps {
  islandId?: string;
  children: React.ReactNode;
}

interface BoundaryState {
  failed: boolean;
}

/** Catches island render errors and shows an opaque fallback with no error detail. */
class IslandErrorBoundary extends React.Component<BoundaryProps, BoundaryState> {
  state: BoundaryState = { failed: false };

  static getDerivedStateFromError(): BoundaryState {
    return { failed: true };
  }

  render(): React.ReactNode {
    if (this.state.failed) {
      return (
        <div
          role="status"
          data-island-error="true"
          data-island-id={this.props.islandId}
          className="bg-muted border-border text-muted-foreground rounded-md border p-3 text-sm"
        >
          This section is temporarily unavailable.
        </div>
      );
    }
    return this.props.children;
  }
}

export function AppIslandShell(props: AppIslandShellProps): React.ReactElement {
  const { islandId, label, isEditorPreview, previewPlaceholder, fallback, children } = props;
  const hydrated = React.useSyncExternalStore(subscribe, getClientSnapshot, getServerSnapshot);

  if (isEditorPreview) {
    if (previewPlaceholder !== undefined && previewPlaceholder !== null) {
      return <>{previewPlaceholder}</>;
    }
    return (
      <div
        data-island-preview="true"
        data-island-id={islandId}
        className="bg-muted border-border text-muted-foreground rounded-md border p-3 text-sm"
      >
        {label ?? islandId ?? 'Interactive island'}
      </div>
    );
  }

  if (fallback !== undefined && fallback !== null && !hydrated) {
    return <>{fallback}</>;
  }

  return (
    <div data-island-id={islandId}>
      <IslandErrorBoundary islandId={islandId}>{children}</IslandErrorBoundary>
    </div>
  );
}
