import type {
  CollectionAfterChangeHook,
  CollectionAfterDeleteHook,
  CollectionAfterReadHook,
  CollectionConfig,
  FieldAccess,
  FieldHook,
} from 'payload';
import { ValidationError } from 'payload';
import { canReadPublished, canReadPublishedVersions } from '@/collections/Pages';
import { createLexicalEditor, findUnsafeLexicalContent } from '@/fields/lexicalEditor';
import { findUnsafeJsonLdUrl } from '@/lib/seo/jsonLd';
import { isAdmin, isEditorOrAdmin, sanitizePublicUserRelation } from '@/lib/auth/access';
import { schedulePostCommitPurge } from '@/lib/cache/purge';
import { applyOnSaveSeoPipeline } from '@/features/seo/pipeline';
import { canReadPaidPostContent, isMarkedEntitled, stripGatedPostAfterRead } from '@/features/paywalls/paywallGate';
import { resolveSiteVisibilitySettings } from '@/globals/SiteSettings';
import { ensureUniqueDuplicateSlug, forceDuplicateDraftBeforeOperation } from '@/hooks/duplicateSlug';
import { dispatchPluginsAfterChange, dispatchPluginsAfterDelete } from '@/hooks/pluginDispatch';

export { canReadPublished, canReadPublishedVersions };

// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

/** Returns a UTC ISO-8601 string, or `null` for empty or invalid input. */
export function normalizeUtcIsoDate(value: unknown): string | null {
  if (value === null || value === undefined || value === '') return null;
  const date = value instanceof Date ? value : new Date(value as string | number);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

/** A post slug is one safe URL segment. */
export function validatePostSlug(value: string | null | undefined): true | string {
  const slug = typeof value === 'string' ? value.trim() : '';
  if (!slug) return 'Slug is required.';
  if (CONTROL_CHARS.test(slug)) return 'Slug must not contain control characters.';
  if (/[\\/?#]/.test(slug)) return 'Slug must be a single segment without "/", "\\", "?" or "#".';
  if (slug === '.' || slug.includes('..')) return 'Slug must not contain traversal segments.';
  if (/%(2e|2f|5c|00)/i.test(slug)) return 'Slug must not contain encoded separators or traversal.';
  return true;
}

export function normalizePostPath(slug: string): string {
  return `/blog/${String(slug ?? '').trim().replace(/^\/+|\/+$/g, '')}`;
}

function rejectField(path: string, message: string): never {
  throw new ValidationError({ collection: 'posts', errors: [{ path, message }] });
}

/** Rejects unsafe URLs, raw script and unsafe HTML in Lexical content on save and publish. */
export const validatePostContentSafety: FieldHook = ({ value }) => {
  const problem = findUnsafeLexicalContent(value);
  if (problem) rejectField('content', problem);
  return value;
};

/** Rejects an unsafe featured image URL that feeds JSON-LD. A bare id or missing value passes. */
export const validatePostJsonLdUrls: FieldHook = ({ value }) => {
  const url = value && typeof value === 'object' ? (value as { url?: unknown }).url : undefined;
  const problem = findUnsafeJsonLdUrl({ 'Featured image URL': url });
  if (problem) rejectField('featuredImage', problem);
  return value;
};

/** Fail closed. Only editors and admins read paid content, or free content whose flag is verifiably `false`. */
export const canReadPostContent: FieldAccess = ({ req, doc, siblingData }) => {
  if (isEditorOrAdmin({ req })) return true;
  const source = (doc ?? siblingData) as { isPaid?: unknown } | undefined;
  return source?.isPaid === false;
};

function toStringId<T>(value: T): T | string {
  return typeof value === 'number' ? String(value) : value;
}

export const sanitizeAndGuardPostAfterRead: CollectionAfterReadHook = async ({ doc, req }) => {
  if (!doc || typeof doc !== 'object') return doc;
  const out: Record<string, unknown> = { ...doc };
  const editor = isEditorOrAdmin({ req });

  if (out.id !== undefined && out.id !== null) out.id = String(out.id);
  if ('publishedAt' in out) out.publishedAt = normalizeUtcIsoDate(out.publishedAt);

  const media = out.featuredImage;
  if (media && typeof media === 'object') {
    out.featuredImage = { ...(media as Record<string, unknown>), id: toStringId((media as { id?: unknown }).id) };
  } else {
    out.featuredImage = toStringId(media);
  }
  if (out.featuredImage === undefined) delete out.featuredImage;

  const author = out.author;
  if (author && typeof author === 'object') {
    out.author = { ...(author as Record<string, unknown>), id: toStringId((author as { id?: unknown }).id) };
  } else if (author !== undefined) {
    out.author = toStringId(author);
  }

  if (!editor) {
    const visibility = await resolveSiteVisibilitySettings(req);
    if (!visibility.showPublishDate) delete out.publishedAt;
    if (author && typeof author === 'object') out.author = sanitizePublicUserRelation(author, visibility);
  }

  if (!editor && out.isPaid !== false && !isMarkedEntitled(doc)) {
    delete out.content;
  } else if (editor && out.isPaid === true) {
    const ctx = ((req as { context?: Record<string, unknown> }).context ??= {});
    ctx.cacheControl = 'private, no-store';
    ctx.vary = 'Cookie, Authorization';
  }
  return out;
};

const actorOf = (req: { user?: unknown } | undefined): string | undefined => {
  const id = (req?.user as { id?: string | number } | null | undefined)?.id;
  return id === undefined || id === null ? undefined : String(id);
};

export const purgePostsAfterChange: CollectionAfterChangeHook = ({ doc, previousDoc, req }) => {
  const published = doc?._status === 'published';
  const wasPublished = previousDoc?._status === 'published';
  if (!published && !wasPublished) return doc;

  const paths = new Set<string>(['/blog', '/']);
  if (typeof doc?.slug === 'string' && published) paths.add(normalizePostPath(doc.slug));
  const slugChanged = typeof previousDoc?.slug === 'string' && previousDoc.slug !== doc?.slug;
  if (wasPublished && typeof previousDoc?.slug === 'string' && (slugChanged || !published)) {
    paths.add(normalizePostPath(previousDoc.slug));
  }
  const actorId = actorOf(req);
  const unpublished = wasPublished && !published;

  schedulePostCommitPurge({
    req,
    mode: 'url',
    paths: [...paths],
    reason: unpublished ? 'post unpublished' : slugChanged ? 'post slug changed' : 'post published',
    actorId,
  });
  if (unpublished || (wasPublished && slugChanged)) {
    schedulePostCommitPurge({ req, mode: 'version_bump', reason: 'post navigation may reference this post', actorId });
  }
  return doc;
};

export const purgePostsAfterDelete: CollectionAfterDeleteHook = ({ doc, req }) => {
  const actorId = actorOf(req);
  const paths = ['/blog', '/'];
  if (typeof doc?.slug === 'string') paths.push(normalizePostPath(doc.slug));
  schedulePostCommitPurge({ req, mode: 'url', paths, reason: 'post deleted', actorId });
  schedulePostCommitPurge({ req, mode: 'version_bump', reason: 'post deleted; menus may reference it', actorId });
  return doc;
};

export const Posts: CollectionConfig = {
  slug: 'posts',
  admin: {
    useAsTitle: 'title',
    defaultColumns: ['title', 'slug', '_status', 'isPaid', 'views', 'quickActions', 'publishedAt', 'updatedAt'],
  },
  defaultPopulate: {
    id: true,
    title: true,
    slug: true,
    excerpt: true,
    publishedAt: true,
    featuredImage: true,
    categories: true,
    isPaid: true,
  },
  versions: { drafts: true, maxPerDoc: 15 },
  access: {
    create: isEditorOrAdmin,
    update: isEditorOrAdmin,
    delete: isAdmin,
    read: canReadPublished,
    readVersions: canReadPublishedVersions,
  },
  hooks: {
    beforeOperation: [forceDuplicateDraftBeforeOperation],
    beforeChange: [applyOnSaveSeoPipeline('posts')],
    afterRead: [stripGatedPostAfterRead, sanitizeAndGuardPostAfterRead],
    afterChange: [purgePostsAfterChange, dispatchPluginsAfterChange('posts')],
    afterDelete: [purgePostsAfterDelete, dispatchPluginsAfterDelete('posts')],
  },
  fields: [
    { name: 'title', type: 'text', required: true },
    {
      name: 'slug',
      type: 'text',
      required: true,
      unique: true,
      index: true,
      validate: (value: unknown) => validatePostSlug(value as string | null | undefined),
      hooks: {
        beforeValidate: [({ value }) => (typeof value === 'string' ? value.trim() : value)],
        beforeDuplicate: [ensureUniqueDuplicateSlug],
      },
    },
    { name: 'excerpt', type: 'textarea' },
    {
      name: 'content',
      type: 'richText',
      editor: createLexicalEditor(),
      access: { read: canReadPaidPostContent },
      hooks: { beforeValidate: [validatePostContentSafety] },
    },
    {
      name: 'featuredImage',
      type: 'upload',
      relationTo: 'media',
      hooks: { beforeValidate: [validatePostJsonLdUrls] },
    },
    { name: 'publishedAt', type: 'date' },
    { name: 'tags', type: 'json' },
    { name: 'categories', type: 'json' },
    { name: 'author', type: 'relationship', relationTo: 'users' },
    { name: 'isPaid', type: 'checkbox', defaultValue: false },
    { name: 'views', type: 'number', defaultValue: 0, min: 0 },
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
