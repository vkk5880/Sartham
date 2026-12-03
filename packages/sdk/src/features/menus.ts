import { z } from 'zod'

export const MAX_MENU_DEPTH = 3
export const MAX_MENU_NODES = 100
export const MAX_MENU_LABEL_LENGTH = 120
export const MAX_MENU_URL_LENGTH = 2048
export const MAX_MENU_TITLE_LENGTH = 120
export const MAX_MENU_SLUG_LENGTH = 120
export const MAX_SOCIAL_LINKS = 20

// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/
const ABSOLUTE_SCHEME = /^([a-z][a-z0-9+.-]*):/i
const SAFE_SCHEMES = new Set(['http', 'https', 'mailto', 'tel'])

/** Allows http(s), mailto, tel, single-slash relative paths and `#anchors`. Everything else is rejected. */
export function isSafeMenuUrl(value: unknown): value is string {
  if (typeof value !== 'string') return false
  if (value.length === 0 || value.length > MAX_MENU_URL_LENGTH) return false
  if (CONTROL_CHARS.test(value) || value.includes('\\')) return false
  if (value !== value.trim()) return false
  if (value.startsWith('#')) return true
  if (value.startsWith('//')) return false
  if (value.startsWith('/')) return true
  const scheme = ABSOLUTE_SCHEME.exec(value)
  return scheme !== null && SAFE_SCHEMES.has(scheme[1].toLowerCase())
}

export const SafeMenuUrlSchema = z.string().refine(isSafeMenuUrl, { message: 'Unsafe or malformed URL' })

/** Numbers become strings so SQLite (numeric) and PostgreSQL ids compare equal. */
const IdSchema = z.union([z.string().min(1), z.number().int()]).transform((v) => String(v))

const PopulatedDocSchema = z
  .object({ id: IdSchema, slug: z.string().optional(), _status: z.string().optional() })
  .passthrough()

const DocRelationSchema = z.object({
  relationTo: z.enum(['pages', 'posts']),
  value: z.union([IdSchema, PopulatedDocSchema]),
})

const nullToUndefined = <T extends z.ZodType>(schema: T) =>
  z.preprocess((v) => (v === null || v === '' ? undefined : v), schema.optional())

const LabelSchema = z.string().trim().min(1).max(MAX_MENU_LABEL_LENGTH)

export interface MenuItem {
  id?: string
  label: string
  type: 'internal' | 'external'
  doc?: { relationTo: 'pages' | 'posts'; value: string | ({ id: string; slug?: string; _status?: string } & Record<string, unknown>) }
  url?: string
  newTab?: boolean
  children?: MenuItem[]
}

const NodeShape = {
  id: nullToUndefined(IdSchema),
  label: LabelSchema,
  type: z.enum(['internal', 'external']),
  doc: nullToUndefined(DocRelationSchema),
  url: nullToUndefined(SafeMenuUrlSchema),
  newTab: z.preprocess((v) => (v === null ? undefined : v), z.boolean().optional()),
}

function checkConditional(
  item: { type: 'internal' | 'external'; doc?: unknown; url?: unknown },
  ctx: z.RefinementCtx,
): void {
  if (item.type === 'internal' && item.doc === undefined) {
    ctx.addIssue({ code: 'custom', path: ['doc'], message: 'Internal items require a linked document.' })
  }
  if (item.type === 'external' && item.url === undefined) {
    ctx.addIssue({ code: 'custom', path: ['url'], message: 'External items require a safe URL.' })
  }
}

/** Level 3 (leaf). `children` is not part of this shape, so deeper input is rejected by depth checks below. */
const LeafItemSchema = z.object(NodeShape).superRefine(checkConditional)
/** Level 2. */
const MidItemSchema = z
  .object({ ...NodeShape, children: nullToUndefined(z.array(LeafItemSchema)) })
  .superRefine(checkConditional)

/** Level 1. */
export const MenuItemSchema = z
  .object({ ...NodeShape, children: nullToUndefined(z.array(MidItemSchema)) })
  .superRefine(checkConditional) as unknown as z.ZodType<MenuItem, unknown>

type ChildrenHolder = { children?: readonly unknown[] | null }

export function getMenuItemDepth(items: readonly ChildrenHolder[] | undefined | null): number {
  if (!items || items.length === 0) return 0
  let max = 1
  for (const item of items) {
    const kids = item.children as readonly ChildrenHolder[] | undefined | null
    if (kids && kids.length > 0) max = Math.max(max, 1 + getMenuItemDepth(kids))
  }
  return max
}

export function countMenuNodes(items: readonly ChildrenHolder[] | undefined | null): number {
  if (!items) return 0
  let total = 0
  for (const item of items) {
    total += 1 + countMenuNodes(item.children as readonly ChildrenHolder[] | undefined | null)
  }
  return total
}

export type NavigationMenu = { id?: string; title: string; slug: string; items: MenuItem[] }

const NavigationMenuBase = z.object({
  id: nullToUndefined(IdSchema),
  title: z.string().trim().min(1).max(MAX_MENU_TITLE_LENGTH),
  slug: z.string().trim().min(1).max(MAX_MENU_SLUG_LENGTH),
  items: z.array(z.unknown()).default([]),
})

export const NavigationMenuSchema = NavigationMenuBase.transform((menu, ctx) => {
  const items = menu.items as ChildrenHolder[]
  if (getMenuItemDepth(items) > MAX_MENU_DEPTH) {
    ctx.addIssue({ code: 'custom', path: ['items'], message: `Menus allow at most ${MAX_MENU_DEPTH} levels.` })
    return z.NEVER
  }
  if (countMenuNodes(items) > MAX_MENU_NODES) {
    ctx.addIssue({ code: 'custom', path: ['items'], message: `Menus allow at most ${MAX_MENU_NODES} items.` })
    return z.NEVER
  }
  const parsed = z.array(MenuItemSchema).safeParse(menu.items)
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      ctx.addIssue({ code: 'custom', path: ['items', ...issue.path.map((p) => (typeof p === 'symbol' ? String(p) : p))], message: issue.message })
    }
    return z.NEVER
  }
  return { ...menu, id: menu.id, items: parsed.data } as NavigationMenu
})

const MenuRefSchema = z.union([IdSchema, z.object({ id: IdSchema }).passthrough()])

const optionalText = (max: number) => z.string().trim().max(max).nullish()

export const HeaderGlobalSchema = z.object({
  siteTitle: optionalText(MAX_MENU_LABEL_LENGTH),
  menu: MenuRefSchema.nullish(),
  cta: z
    .object({
      label: optionalText(MAX_MENU_LABEL_LENGTH),
      href: z.preprocess((v) => (v === '' ? null : v), SafeMenuUrlSchema.nullish()),
    })
    .nullish(),
})
export type HeaderGlobal = z.infer<typeof HeaderGlobalSchema>

export const FooterGlobalSchema = z.object({
  primaryMenu: MenuRefSchema.nullish(),
  secondaryMenu: MenuRefSchema.nullish(),
  copyright: optionalText(240),
  socialLinks: z
    .array(z.object({ label: LabelSchema, url: SafeMenuUrlSchema }))
    .max(MAX_SOCIAL_LINKS)
    .nullish(),
})
export type FooterGlobal = z.infer<typeof FooterGlobalSchema>

export interface ResolvedMenuItem {
  id: string
  label: string
  href: string
  newTab: boolean
  children: ResolvedMenuItem[]
}
