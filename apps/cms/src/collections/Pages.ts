import type { Access, CollectionAfterChangeHook, CollectionAfterDeleteHook, CollectionConfig } from 'payload';
import { isAdmin, isEditorOrAdmin } from '@/lib/auth/access';
import { schedulePostCommitPurge } from '@/lib/cache/purge';
import { universalBlocks } from '@/blocks';
import { applyOnSaveSeoPipeline } from '@/features/seo/pipeline';
import { resolveSiteVisibilitySettings } from '@/globals/SiteSettings';
import { ensureUniqueDuplicateSlug, forceDuplicateDraftBeforeOperation } from '@/hooks/duplicateSlug';
import { dispatchPluginsAfterChange, dispatchPluginsAfterDelete } from '@/hooks/pluginDispatch';

const RESERVED_FIRST_SEGMENTS = new Set([
  'admin',
  'api',
  '__preview',
  '%5f_preview',
  'setup',
  '_next',
  '_themes',
  '_plugins',
  'internal',
]);

// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const ENCODED_UNSAFE = /%(2e|2f|5c|00)/i;

/** Rejects traversal, encoded separators, query/fragment characters and reserved system prefixes. */
export function validatePageSlug(value: string | null | undefined): true | string {
  const slug = typeof value === 'string' ? value.trim() : '';
  if (!slug) return 'Slug is required.';
  if (CONTROL_CHARS.test(slug)) return 'Slug must not contain control characters.';
  if (/[\\?#]/.test(slug)) return 'Slug must not contain backslashes, "?" or "#".';
  if (slug.includes('//')) return 'Slug must not contain "//".';
  if (slug.includes('..')) return 'Slug must not contain "..".';
  if (ENCODED_UNSAFE.test(slug)) return 'Slug must not contain encoded separators or traversal.';
  const segments = slug.replace(/^\/+/, '').split('/').filter((s) => s !== '');
  if (segments.length === 0) return 'Slug is required.';
  if (segments.some((s) => s === '.')) return 'Slug must not contain "." segments.';
  if (RESERVED_FIRST_SEGMENTS.has(segments[0].toLowerCase())) return `"${segments[0]}" is a reserved path.`;
  return true;
}

/** `home` becomes `/`, `about/` becomes `/about`. */
export function normalizePagePath(slug: string): string {
  const cleaned = String(slug ?? '').trim().replace(/^\/+|\/+$/g, '');
  if (cleaned === '' || cleaned === 'home') return '/';
  return `/${cleaned}`;
}

/** Editors and admins read everything. Everyone else reads published documents only. */
export const canReadPublished: Access = ({ req }) =>
  isEditorOrAdmin({ req }) ? true : { _status: { equals: 'published' } };

/**
 * Version history access. Editors and admins read everything. Everyone else reads published versions
 * only when `site-settings.visibility.allowPublicPublishedVersions` is `true`.
 */
export const canReadPublishedVersions: Access = async ({ req }) => {
  if (isEditorOrAdmin({ req })) return true;
  const settings = await resolveSiteVisibilitySettings(req);
  return settings.allowPublicPublishedVersions === true ? { 'version._status': { equals: 'published' } } : false;
};

const actorOf = (req: { user?: unknown } | undefined): string | undefined => {
  const id = (req?.user as { id?: string | number } | null | undefined)?.id;
  return id === undefined || id === null ? undefined : String(id);
};

export const purgePagesAfterChange: CollectionAfterChangeHook = ({ doc, previousDoc, req }) => {
  const published = doc?._status === 'published';
  const wasPublished = previousDoc?._status === 'published';
  if (!published && !wasPublished) return doc;

  const paths = new Set<string>();
  if (typeof doc?.slug === 'string' && published) paths.add(normalizePagePath(doc.slug));
  const slugChanged = typeof previousDoc?.slug === 'string' && previousDoc.slug !== doc?.slug;
  if (wasPublished && typeof previousDoc?.slug === 'string' && (slugChanged || !published)) {
    paths.add(normalizePagePath(previousDoc.slug));
  }
  const actorId = actorOf(req);
  const unpublished = wasPublished && !published;
  const bumpNeeded = unpublished || (wasPublished && published && slugChanged);

  if (paths.size > 0) {
    schedulePostCommitPurge({
      req,
      mode: 'url',
      paths: [...paths],
      reason: unpublished ? 'page unpublished' : slugChanged ? 'page slug changed' : 'page published',
      actorId,
    });
  }
  if (bumpNeeded) {
    schedulePostCommitPurge({ req, mode: 'version_bump', reason: 'page navigation may reference this page', actorId });
  }
  return doc;
};

export const purgePagesAfterDelete: CollectionAfterDeleteHook = ({ doc, req }) => {
  const actorId = actorOf(req);
  if (typeof doc?.slug === 'string') {
    schedulePostCommitPurge({ req, mode: 'url', paths: [normalizePagePath(doc.slug)], reason: 'page deleted', actorId });
  }
  schedulePostCommitPurge({ req, mode: 'version_bump', reason: 'page deleted; menus may reference it', actorId });
  return doc;
};

export const Pages: CollectionConfig = {
  slug: 'pages',
  admin: { useAsTitle: 'title', defaultColumns: ['title', 'slug', '_status', 'quickActions', 'updatedAt'] },
  versions: { drafts: true },
  access: {
    create: isEditorOrAdmin,
    update: isEditorOrAdmin,
    delete: isAdmin,
    read: canReadPublished,
    readVersions: canReadPublishedVersions,
  },
  hooks: {
    beforeOperation: [forceDuplicateDraftBeforeOperation],
    beforeChange: [applyOnSaveSeoPipeline('pages')],
    afterChange: [purgePagesAfterChange, dispatchPluginsAfterChange('pages')],
    afterDelete: [purgePagesAfterDelete, dispatchPluginsAfterDelete('pages')],
  },
  fields: [
    { name: 'title', type: 'text', required: true },
    {
      name: 'slug',
      type: 'text',
      required: true,
      unique: true,
      index: true,
      validate: (value: unknown) => validatePageSlug(value as string | null | undefined),
      hooks: {
        beforeValidate: [({ value }) => (typeof value === 'string' ? value.trim() : value)],
        beforeDuplicate: [ensureUniqueDuplicateSlug],
      },
    },
    {
      name: 'blocks',
      type: 'blocks',
      // Never fill both `blocks` and `blockReferences`: Payload throws.
      blocks: [],
      blockReferences: universalBlocks,
      admin: { initCollapsed: true },
      custom: { blocksAsJSON: true },
    },
    { name: 'puckData', type: 'json' },
    { name: 'aiBatchId', type: 'text', index: true, admin: { readOnly: true, position: 'sidebar' } },
    {
      name: 'quickActions',
      type: 'ui',
      admin: {
        disableListColumn: false,
        components: { Cell: '@/components/admin-shell/RowQuickActions#RowQuickActions' },
      },
    },
  ],
};
