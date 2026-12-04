import { ValidationError } from 'payload';
import type {
  CollectionAfterChangeHook,
  CollectionAfterDeleteHook,
  CollectionAfterReadHook,
  CollectionBeforeValidateHook,
  CollectionConfig,
  Field,
  GlobalAfterChangeHook,
  GlobalBeforeValidateHook,
  GlobalConfig,
} from 'payload';
import { FooterGlobalSchema, HeaderGlobalSchema, NavigationMenuSchema } from '@sartham/sdk/features/menus';
import { isAdmin, isEditorOrAdmin, isPublic } from '@/lib/auth/access';
import { invalidateFrontendCacheForChange } from '@/lib/cache/frontendMemoryCache';
import { runAfterTransactionCommit, schedulePostCommitPurge } from '@/lib/cache/purge';

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec => typeof v === 'object' && v !== null && !Array.isArray(v);

const actorOf = (req: { user?: unknown } | undefined): string | undefined => {
  const id = (req?.user as { id?: string | number } | null | undefined)?.id;
  return id === undefined || id === null ? undefined : String(id);
};

const itemFields = (extra: Field[] = []): Field[] => [
  { name: 'label', type: 'text', required: true, maxLength: 120 },
  {
    name: 'type',
    type: 'select',
    required: true,
    defaultValue: 'internal',
    options: [
      { label: 'Internal page or post', value: 'internal' },
      { label: 'External URL', value: 'external' },
    ],
  },
  {
    name: 'doc',
    type: 'relationship',
    relationTo: ['pages', 'posts'],
    admin: { condition: (_, sibling) => sibling?.type === 'internal' },
  },
  {
    name: 'url',
    type: 'text',
    maxLength: 2048,
    admin: { condition: (_, sibling) => sibling?.type === 'external' },
  },
  { name: 'newTab', type: 'checkbox', defaultValue: false },
  ...extra,
];

/** Level 3 is `subItems` and level 2 is `children`, so Drizzle never sees a self-named nested relation. */
const menuItemFields: Field[] = itemFields([
  {
    name: 'children',
    type: 'array',
    maxRows: 100,
    fields: itemFields([{ name: 'subItems', type: 'array', maxRows: 100, fields: itemFields() }]),
  },
]);

/** Maps stored `subItems` to the public `children` key at every level. */
export function normalizeMenuItems(items: unknown): unknown {
  if (!Array.isArray(items)) return items;
  return items.map((item) => {
    if (!isRec(item)) return item;
    const { subItems, children, ...rest } = item;
    const kids = Array.isArray(children) ? children : subItems;
    return Array.isArray(kids) ? { ...rest, children: normalizeMenuItems(kids) } : rest;
  });
}

export const normalizeMenuAfterRead: CollectionAfterReadHook = ({ doc }) => {
  if (!isRec(doc)) return doc;
  return { ...doc, items: normalizeMenuItems(doc.items) ?? [] };
};

/** Converts the stored shape to the SDK shape (`children` at every level) for validation. */
function toSdkShape(data: Rec): Rec {
  return { ...data, items: normalizeMenuItems(data.items) ?? [] };
}

function issuesToErrors(issues: ReadonlyArray<{ path: PropertyKey[]; message: string }>, prefix = '') {
  return issues.map((i) => ({ path: `${prefix}${i.path.map(String).join('.')}`, message: i.message }));
}

type IdTypeSource = { payload?: { db?: { defaultIDType?: string } } } | undefined;

/** SQLite ids are numeric but M1 read hooks hand ids out as strings. Numeric-looking strings are mapped back on write. */
function coerceId(value: unknown, req: IdTypeSource): unknown {
  if (req?.payload?.db?.defaultIDType === 'number' && typeof value === 'string' && /^\d{1,15}$/.test(value)) {
    return Number(value);
  }
  return value;
}

function coerceRelationshipIds(items: unknown, req: IdTypeSource): unknown {
  if (!Array.isArray(items)) return items;
  return items.map((item) => {
    if (!isRec(item)) return item;
    const next: Rec = { ...item };
    if (isRec(item.doc)) next.doc = { ...item.doc, value: coerceId(item.doc.value, req) };
    for (const key of ['children', 'subItems'] as const) {
      if (Array.isArray(item[key])) next[key] = coerceRelationshipIds(item[key], req);
    }
    return next;
  });
}

/** Validates the whole menu against the SDK schema on save. Partial updates are merged with the stored doc first. */
export const validateNavigationMenuBeforeValidate: CollectionBeforeValidateHook = ({ data, originalDoc, req }) => {
  if (!isRec(data)) return data;
  if (Array.isArray(data.items)) data.items = coerceRelationshipIds(data.items, req);
  const merged: Rec = { ...(isRec(originalDoc) ? originalDoc : {}), ...data };
  if (merged.title === undefined || merged.slug === undefined) return data; // required-field validation reports these
  const parsed = NavigationMenuSchema.safeParse(toSdkShape({ title: merged.title, slug: merged.slug, items: merged.items ?? [] }));
  if (!parsed.success) {
    throw new ValidationError({ collection: 'navigation-menus', errors: issuesToErrors(parsed.error.issues) });
  }
  return data;
};

export const purgeMenusAfterChange: CollectionAfterChangeHook = ({ doc, req }) => {
  invalidateFrontendCacheForChange('collection:navigation-menus');
  runAfterTransactionCommit(req, () => invalidateFrontendCacheForChange('collection:navigation-menus'));
  schedulePostCommitPurge({ req, mode: 'version_bump', reason: 'navigation menu changed', actorId: actorOf(req) });
  return doc;
};

export const purgeMenusAfterDelete: CollectionAfterDeleteHook = ({ doc, req }) => {
  invalidateFrontendCacheForChange('collection:navigation-menus');
  runAfterTransactionCommit(req, () => invalidateFrontendCacheForChange('collection:navigation-menus'));
  schedulePostCommitPurge({ req, mode: 'version_bump', reason: 'navigation menu deleted', actorId: actorOf(req) });
  return doc;
};

export const NavigationMenus: CollectionConfig = {
  slug: 'navigation-menus',
  admin: { useAsTitle: 'title', group: 'Appearance', defaultColumns: ['title', 'slug', 'updatedAt'] },
  access: {
    read: isPublic,
    create: isEditorOrAdmin,
    update: isEditorOrAdmin,
    delete: isAdmin,
  },
  hooks: {
    beforeValidate: [validateNavigationMenuBeforeValidate],
    afterRead: [normalizeMenuAfterRead],
    afterChange: [purgeMenusAfterChange],
    afterDelete: [purgeMenusAfterDelete],
  },
  fields: [
    { name: 'title', type: 'text', required: true, maxLength: 120 },
    { name: 'slug', type: 'text', required: true, unique: true, index: true, maxLength: 120 },
    { name: 'items', type: 'array', maxRows: 100, fields: menuItemFields },
  ],
};

const purgeGlobalAfterChange =
  (reason: string): GlobalAfterChangeHook =>
  ({ doc, req }) => {
    const tag = reason.startsWith('footer') ? 'global:footer' : 'global:header';
    invalidateFrontendCacheForChange(tag);
    runAfterTransactionCommit(req, () => invalidateFrontendCacheForChange(tag));
    schedulePostCommitPurge({ req, mode: 'version_bump', reason, actorId: actorOf(req) });
    return doc;
  };

const MENU_REF_KEYS = ['menu', 'primaryMenu', 'secondaryMenu'] as const;

function schemaGuard(slug: string, schema: { safeParse: (v: unknown) => { success: boolean; error?: { issues: Array<{ path: PropertyKey[]; message: string }> } } }): GlobalBeforeValidateHook {
  return ({ data, originalDoc, req }) => {
    if (!isRec(data)) return data;
    for (const key of MENU_REF_KEYS) if (key in data) data[key] = coerceId(data[key], req);
    const merged = { ...(isRec(originalDoc) ? originalDoc : {}), ...data };
    const parsed = schema.safeParse(merged);
    if (!parsed.success) {
      throw new ValidationError({ global: slug, errors: issuesToErrors(parsed.error?.issues ?? []) } as never);
    }
    return data;
  };
}

export const Header: GlobalConfig = {
  slug: 'header',
  admin: { group: 'Appearance' },
  access: { read: isPublic, update: isEditorOrAdmin },
  hooks: {
    beforeValidate: [schemaGuard('header', HeaderGlobalSchema)],
    afterChange: [purgeGlobalAfterChange('header changed')],
  },
  fields: [
    { name: 'siteTitle', type: 'text', maxLength: 120 },
    { name: 'menu', type: 'relationship', relationTo: 'navigation-menus' },
    {
      name: 'cta',
      type: 'group',
      fields: [
        { name: 'label', type: 'text', maxLength: 120 },
        { name: 'href', type: 'text', maxLength: 2048 },
      ],
    },
  ],
};

export const Footer: GlobalConfig = {
  slug: 'footer',
  admin: { group: 'Appearance' },
  access: { read: isPublic, update: isEditorOrAdmin },
  hooks: {
    beforeValidate: [schemaGuard('footer', FooterGlobalSchema)],
    afterChange: [purgeGlobalAfterChange('footer changed')],
  },
  fields: [
    { name: 'primaryMenu', type: 'relationship', relationTo: 'navigation-menus' },
    { name: 'secondaryMenu', type: 'relationship', relationTo: 'navigation-menus' },
    { name: 'copyright', type: 'text', maxLength: 240 },
    {
      name: 'socialLinks',
      type: 'array',
      maxRows: 20,
      fields: [
        { name: 'label', type: 'text', required: true, maxLength: 120 },
        { name: 'url', type: 'text', required: true, maxLength: 2048 },
      ],
    },
  ],
};
