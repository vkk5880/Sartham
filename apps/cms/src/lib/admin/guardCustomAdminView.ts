import { notFound } from 'next/navigation';
import { createElement, type ComponentType, type ReactElement } from 'react';
import type { ImportMap } from 'payload';
import { AdminAuthError, requireAdminRole } from '@/lib/admin/requireAdminRole';

/** Props Payload passes to a custom admin view component. Forwarded untouched. */
export type CustomAdminViewProps = Record<string, unknown>;

/** Import map keys for plugin-registered admin views that only superadmin and editor may open. */
export const GUARDED_IMPORT_MAP_VIEW_KEYS: readonly string[] = [
  '@delmaredigital/payload-puck/rsc#PuckEditorView',
  'payload-inline-visual-editor/rsc#VisualEditorView',
];

/**
 * Wraps a custom admin view so `requireAdminRole(['superadmin', 'editor'])` runs before it renders.
 * Anonymous callers are redirected to login by `requireAdminRole`. `member` callers get `notFound()`.
 */
export function createGuardedCustomViewComponent<P extends CustomAdminViewProps = CustomAdminViewProps>(
  View: ComponentType<P>,
): (props: P) => Promise<ReactElement> {
  const Guarded = async (props: P): Promise<ReactElement> => {
    try {
      await requireAdminRole(['superadmin', 'editor']);
    } catch (err) {
      if (err instanceof AdminAuthError) notFound();
      throw err; // includes redirect() control-flow errors
    }
    return createElement(View as ComponentType<CustomAdminViewProps>, props);
  };
  return Guarded;
}

/** Returns a copy of the import map with every guarded view key wrapped. Other entries are untouched. */
export function createGuardedAdminImportMap(importMap: ImportMap): ImportMap {
  const guarded: Record<string, unknown> = { ...(importMap as Record<string, unknown>) };
  for (const key of GUARDED_IMPORT_MAP_VIEW_KEYS) {
    const View = guarded[key];
    if (typeof View === 'function') {
      guarded[key] = createGuardedCustomViewComponent(View as ComponentType<CustomAdminViewProps>);
    }
  }
  return guarded as ImportMap;
}
