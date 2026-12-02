/** Pure URL builders for admin routes and components. No framework, DB or CSS imports. */

/** Splits on `/` and `\`, then drops empty, `.` and `..` segments and encodes each one. */
function safeSegments(value: string): string[] {
  return String(value ?? '')
    .split(/[\\/]+/)
    .map((s) => s.trim())
    .filter((s) => s !== '' && s !== '.' && s !== '..')
    .map((s) => encodeURIComponent(s));
}

/** `/admin/puck-editor/<collection>/<id>` as served by `@delmaredigital/payload-puck`. */
export function getPuckEditorHref(collection: string, id: string | number): string {
  return `/admin/puck-editor/${encodeURIComponent(String(collection))}/${encodeURIComponent(String(id))}`;
}

/** `/api/draft?collection=<c>&slug=<s>`; leading and trailing slashes of `slug` are trimmed. */
export function getInlineEditHref(collection: string, slug: string): string {
  const trimmed = String(slug ?? '').replace(/^\/+|\/+$/g, '');
  return `/api/draft?collection=${encodeURIComponent(String(collection))}&slug=${encodeURIComponent(trimmed)}`;
}

/** Public URL of a document. Traversal (`.`, `..`) and backslash separators are stripped. */
export function getPublicDocHref(collection: string, slug: string): string {
  const path = safeSegments(slug).join('/');
  if (collection === 'pages') return path === '' || path === 'home' ? '/' : `/${path}`;
  if (collection === 'posts') return path === '' ? '/blog' : `/blog/${path}`;
  const col = safeSegments(collection).join('/');
  return path === '' ? `/${col}` : `/${col}/${path}`;
}
