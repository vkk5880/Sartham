import nextConfig from 'eslint-config-next';

/**
 * Bidirectional plane-isolation rules (V1-M2A task 2A.1.4).
 *
 * Only the built-in `no-restricted-imports` and `no-restricted-syntax` rules are used.
 * Every plane is declared once as a list of forbidden targets. The static import patterns and
 * the `import()` / `require()` selectors are both derived from that same list, so they cannot drift.
 *
 * Notes on pattern semantics (gitignore style, via ESLint's `ignore` matcher):
 *  - `dir/**` matches the contents of `dir` but not `dir` itself, so negations such as the
 *    `AdminFrontendDock` exception still work. The bare directory (index) import is covered by `paths`.
 *  - Relative imports are matched by `**` globs and, for folder names that are ambiguous on their own
 *    (`blocks`, `runtime`, `db`, ...), by `../name` forms. Deeper escapes are caught by the
 *    transitive module-graph check in the boundary test suite.
 */

const SLASH = String.raw`\x2f`;
const DOT_SLASH_UP = String.raw`\.\.\x2f`;
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replaceAll('/', SLASH);

/** An npm package or `next/*` module, anchored at the start of the specifier. */
const pkg = (name, { subpaths = true } = {}) => ({
  groups: [[`/${name}`]],
  paths: subpaths ? [] : [name],
  regex: `^${esc(name)}(${SLASH}|$)`,
});

/** All subpaths of an npm scope, e.g. `@payloadcms/*`. */
const scope = (name) => ({
  groups: [[`/${name}/*`]],
  paths: [],
  regex: `^${esc(name)}${SLASH}`,
});

/**
 * A source folder. `alias` is the path below `src/` (`components/blocks`).
 * When `bare` is true the last segment is unique enough to match as a relative glob on its own.
 */
const dir = (alias, { bare = false } = {}) => {
  const last = alias.split('/').pop();
  const rels = bare ? [] : ['../', '../../', '../../../'].map((p) => `${p}${last}`);
  return {
    groups: [
      [
        `@/${alias}/**`,
        bare ? `**/${last}/**` : `**/${alias}/**`,
        ...rels.map((r) => `${r}/**`),
      ],
    ],
    paths: [`@/${alias}`, ...(bare ? [] : rels)],
    regex: bare
      ? `(^|${SLASH})${esc(last)}(${SLASH}|$)`
      : `((^|${SLASH})${esc(alias)}|^(${DOT_SLASH_UP})+${esc(last)})(${SLASH}|$)`,
  };
};

const file = (name) => ({
  groups: [[`**/${name}`, `@/**/${name}`]],
  paths: [],
  regex: `(^|${SLASH})${esc(name)}$`,
});

const adminShell = dir('components/admin-shell', { bare: true });
const aiElements = dir('components/ai-elements', { bare: true });
const kibo = dir('components/kibo', { bare: true });
const themeCustomizer = dir('components/theme-customizer', { bare: true });
const blocks = dir('components/blocks');
const lexical = dir('components/lexical');
const islands = dir('components/islands');
const slots = dir('components/slots');
const runtimeComponents = dir('components/runtime');
const libAdmin = dir('lib/admin');
const libThemes = dir('lib/themes');
const db = dir('db', { bare: true });
const routePayload = dir('app/(payload)', { bare: true });
const routeFrontend = dir('app/(frontend)', { bare: true });
const routePreview = dir('app/(frontend-preview)', { bare: true });
const customCss = file('custom.css');
const globalsCss = file('globals.css');

/** `@/themes` (the Zone 1 theme folder). `lib/themes` and `@sartham/sdk/themes` stay allowed. */
const SDK_THEMES = ['!@sartham/sdk/themes', '!@sartham/sdk/themes/**'];
const themes = {
  groups: [
    [
      '@/themes/**',
      '**/themes/**',
      '!@/lib/themes/**',
      '!**/lib/themes/**',
      ...SDK_THEMES,
    ],
  ],
  paths: ['@/themes', '../themes', '../../themes', '../../../themes'],
  regex: `^(?!@sartham${SLASH}sdk)(?!.*lib${SLASH}themes).*(^|${SLASH})themes(${SLASH}|$)`,
};

/** Every `themes` folder, including `lib/themes` (used where both are forbidden). */
const themesAny = {
  groups: [['@/themes/**', '**/themes/**', ...SDK_THEMES]],
  paths: ['@/themes', '@/lib/themes', '../themes', '../../themes', '../../../themes'],
  regex: `^(?!@sartham${SLASH}sdk).*(^|${SLASH})themes(${SLASH}|$)`,
};

/** `lib/themes` where only the named modules may be imported (scoped exceptions). */
const libThemesExcept = (names) => {
  const base = libThemes;
  return {
    groups: [
      [
        '@/lib/themes/**',
        '**/lib/themes/**',
        ...names.flatMap((n) => [`!@/lib/themes/${n}`, `!**/lib/themes/${n}`, `!**/lib/themes/${n}.*`]),
      ],
    ],
    paths: base.paths,
    regex: `(^|${SLASH})lib${SLASH}themes(${SLASH}|$)(?!${names.map((n) => esc(n)).join('|')}(\\.tsx?)?$)`,
  };
};

const inlineVisual = {
  groups: [
    [
      '/payload-inline-visual-editor',
      '/@payload-inline-visual-editor/*',
      '**/inline-editor/InlineVisualProvider*',
      '**/inline-editor/plugin',
      '**/inline-editor/plugin/**',
    ],
  ],
  paths: [],
  regex: `^(payload-inline-visual-editor|@payload-inline-visual-editor${SLASH})|(^|${SLASH})inline-editor${SLASH}(InlineVisualProvider|plugin)`,
};

const headers = pkg('next/headers');
const cookies = pkg('next/cookies');
const payload = pkg('payload');
const payloadcms = scope('@payloadcms');
const payloadcmsUi = pkg('@payloadcms/ui');
const payloadcmsNext = pkg('@payloadcms/next');
const serverOnly = pkg('server-only');

/** Admin shell, except the single `AdminFrontendDock` bridge component. One `group` with a negated entry. */
const adminShellExceptDock = {
  groups: [
    [
      '@/components/admin-shell/**',
      '**/admin-shell/**',
      '!@/components/admin-shell/AdminFrontendDock',
      '!**/admin-shell/AdminFrontendDock',
      '!**/admin-shell/AdminFrontendDock.*',
    ],
  ],
  paths: ['@/components/admin-shell'],
  regex: `^(?!.*admin-shell${SLASH}AdminFrontendDock(\\.tsx?)?$).*(^|${SLASH})admin-shell(${SLASH}|$)`,
};

/** Catch-all barrel seams that could launder cross-plane imports. */
const BARREL_NAMES = [
  '@/lib',
  '@/lib/index',
  '@/lib/themes',
  '@/lib/themes/index',
  '@/components',
  '@/components/index',
  '@/themes',
  '@/themes/index',
  '@/features',
  '@/features/index',
];
const barrels = {
  groups: [
    [
      '**/lib/index',
      '**/lib/themes/index',
      '**/components/index',
      '**/themes/index',
      '**/features/index',
    ],
  ],
  paths: BARREL_NAMES,
  regex: `^@${SLASH}(lib|lib${SLASH}themes|components|themes|features)(${SLASH}index)?$|${SLASH}(lib|lib${SLASH}themes|components|themes|features)${SLASH}index$`,
};

const MESSAGE = 'Import crosses a plane boundary. See the plane isolation rules in eslint.config.mjs.';
const DYNAMIC_MESSAGE =
  'Dynamic import() or require() crosses a plane boundary or uses a non-literal specifier.';

const unionRegex = (targets) => targets.map((t) => `(?:${t.regex})`).join('|');

/** Build one flat-config object for a plane from its forbidden target list. */
const plane = ({
  name,
  files,
  ignores,
  forbid,
  barrel = true,
  exportAll = false,
  computed = true,
  reexport = [],
}) => {
  const all = barrel ? [...forbid, barrels] : forbid;
  const selectors = [];
  if (all.length > 0) {
    const re = unionRegex(all);
    selectors.push(
      {
        selector: `ImportExpression[source.type='Literal'][source.value=/${re}/]`,
        message: DYNAMIC_MESSAGE,
      },
      {
        selector: `CallExpression[callee.name='require'][arguments.0.type='Literal'][arguments.0.value=/${re}/]`,
        message: DYNAMIC_MESSAGE,
      },
    );
  }
  if (computed) {
    selectors.push(
      { selector: `ImportExpression[source.type!='Literal']`, message: DYNAMIC_MESSAGE },
      {
        selector: `CallExpression[callee.name='require']:not([arguments.0.type='Literal'])`,
        message: DYNAMIC_MESSAGE,
      },
    );
  }
  if (reexport.length > 0) {
    selectors.push({
      selector: `ExportNamedDeclaration[source.value=/${unionRegex(reexport)}/]`,
      message: 'Re-exporting theme modules turns this folder into a transitive barrel.',
    });
  }
  if (exportAll) {
    selectors.push({
      selector: 'ExportAllDeclaration',
      message: '`export * from` is forbidden in this plane because it can launder cross-plane imports.',
    });
  }
  return {
    name: `sartham/boundary/${name}`,
    files,
    ...(ignores ? { ignores } : {}),
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: [...new Set(all.flatMap((t) => t.paths))].map((n) => ({ name: n, message: MESSAGE })),
          patterns: [...new Set(all.flatMap((t) => t.groups).map((gr) => JSON.stringify(gr)))].map((gr) => ({
            group: JSON.parse(gr),
            message: MESSAGE,
          })),
        },
      ],
      'no-restricted-syntax': ['error', ...selectors],
    },
  };
};

const TS = '*.{ts,tsx}';
const g = (p) => `${p}/**/${TS}`;

// Rule 2A forbidden set, reused by 2B and 2C.
const publicSet = [
  headers,
  cookies,
  payloadcmsUi,
  inlineVisual,
  routePayload,
  routePreview,
  customCss,
  adminShell,
  aiElements,
  kibo,
  themeCustomizer,
  libAdmin,
];
const themeSet = [...publicSet, payload, payloadcms, db, routeFrontend, libThemes];
const hostSet = [...themeSet, themes];

const SLUG = 'src/app/(frontend)/\\[...slug\\]';
const BASE_ADMIN_PLANE_BAN = [routeFrontend, globalsCss, themes];

export const adminBoundaryRules = [
  // Rule 1: shared UI primitives.
  plane({
    name: 'rule-1-shared-ui',
    files: [g('src/components/ui')],
    exportAll: true,
    forbid: [
      payloadcms,
      payload,
      headers,
      cookies,
      routePayload,
      routeFrontend,
      routePreview,
      adminShell,
      aiElements,
      kibo,
      themeCustomizer,
      blocks,
      lexical,
      islands,
      slots,
      runtimeComponents,
      themesAny,
      libAdmin,
      libThemes,
      db,
      customCss,
      globalsCss,
    ],
  }),
  // Rule 2A: cache-pure public frontend routes (the universal slug route is Rule 2E).
  plane({
    name: 'rule-2a-public-frontend',
    files: [g('src/app/(frontend)')],
    ignores: [g(SLUG)],
    forbid: publicSet,
  }),
  // Rule 2B: presentational frontend themes.
  plane({
    name: 'rule-2b-themes',
    files: [g('src/themes')],
    exportAll: true,
    forbid: themeSet,
  }),
  // Rule 2C: theme host presentational and client planes.
  plane({
    name: 'rule-2c-host-presentational',
    files: [
      g('src/components/blocks'),
      g('src/components/islands'),
      g('src/components/slots'),
      g('src/components/runtime'),
    ],
    exportAll: true,
    forbid: hostSet,
  }),
  plane({
    name: 'rule-2c-theme-preview-listener',
    files: ['src/components/runtime/ThemePreviewListener.tsx'],
    exportAll: true,
    forbid: [...themeSet.filter((t) => t !== libThemes), libThemesExcept(['tokenCompiler', 'fontLoader']), themes],
  }),
  // Rule 2D: lexical presenters.
  plane({
    name: 'rule-2d-lexical',
    files: [g('src/components/lexical')],
    exportAll: true,
    forbid: [
      payloadcmsUi,
      payloadcmsNext,
      payload,
      headers,
      cookies,
      db,
      routePayload,
      routeFrontend,
      routePreview,
      customCss,
      adminShell,
      aiElements,
      kibo,
      themeCustomizer,
      libAdmin,
      libThemes,
      themes,
    ],
  }),
  // Rule 2E: theme host features and the universal slug route.
  plane({
    name: 'rule-2e-host-features',
    files: [
      g('src/features/puck'),
      g('src/features/inline-editor'),
      g('src/lib/seo'),
      g('src/lib/runtime'),
      g(SLUG),
    ],
    exportAll: false,
    computed: false,
    forbid: [themesAny, libThemes, adminShell, aiElements, kibo, themeCustomizer, libAdmin, customCss],
  }),
  plane({
    name: 'rule-2e-lib-export-all',
    files: [g('src/lib/seo'), g('src/lib/runtime')],
    exportAll: true,
    computed: false,
    forbid: [themesAny, libThemes, adminShell, aiElements, kibo, themeCustomizer, libAdmin, customCss],
  }),
  plane({
    name: 'rule-2e-slug-route',
    files: [g(SLUG)],
    computed: true,
    forbid: [themesAny, libThemes, adminShell, aiElements, kibo, themeCustomizer, libAdmin, customCss],
  }),
  plane({
    name: 'rule-2e-puck-theme-styles',
    files: ['src/features/puck/puckThemeStyles.ts'],
    computed: false,
    forbid: [
      themes,
      libThemesExcept(['tokenCompiler']),
      adminShell,
      aiElements,
      kibo,
      themeCustomizer,
      libAdmin,
      customCss,
    ],
  }),
  // Scoped exceptions: the server-side Zone 3 trust gate and its resolver need the theme registry.
  plane({
    name: 'rule-2e-theme-bundle-trust',
    files: ['src/lib/runtime/themeBundleTrust.ts'],
    exportAll: true,
    computed: false,
    forbid: [themes, libThemesExcept(['paths', 'registry']), adminShell, aiElements, kibo, themeCustomizer, libAdmin, customCss],
  }),
  plane({
    name: 'rule-2e-puck-plugin-theme-bundle',
    files: ['src/features/puck/plugin.ts'],
    computed: false,
    forbid: [themes, libThemesExcept(['registry']), adminShell, aiElements, kibo, themeCustomizer, libAdmin, customCss],
  }),
  plane({
    name: 'rule-2e-editable-field',
    files: ['src/features/inline-editor/editableField.ts'],
    exportAll: true,
    computed: true,
    forbid: [
      headers,
      cookies,
      serverOnly,
      payload,
      payloadcms,
      db,
      inlineVisual,
      themesAny,
      libThemes,
      adminShell,
      aiElements,
      kibo,
      themeCustomizer,
      libAdmin,
      customCss,
    ],
  }),
  // Rule 2F: shared lib and the theme-mapper seam.
  plane({
    name: 'rule-2f-lib',
    files: [g('src/lib')],
    ignores: [g('src/lib/admin'), g('src/lib/themes'), g('src/lib/seo'), g('src/lib/runtime')],
    exportAll: true,
    forbid: [
      routePayload,
      routePreview,
      adminShell,
      aiElements,
      kibo,
      themeCustomizer,
      libAdmin,
      themes,
      customCss,
      globalsCss,
    ],
  }),
  plane({
    name: 'rule-2f-lib-themes',
    files: [g('src/lib/themes')],
    exportAll: true,
    reexport: [themes],
    forbid: [
      payload,
      payloadcms,
      headers,
      cookies,
      db,
      routePayload,
      routeFrontend,
      routePreview,
      adminShell,
      aiElements,
      kibo,
      themeCustomizer,
      libAdmin,
      customCss,
      globalsCss,
    ],
  }),
  // Rule 3: preview route plane. AdminFrontendDock is the only permitted admin-shell import.
  plane({
    name: 'rule-3-preview',
    files: [g('src/app/(frontend-preview)')],
    forbid: [
      payloadcmsUi,
      routePayload,
      customCss,
      adminShellExceptDock,
      aiElements,
      kibo,
      themeCustomizer,
      libAdmin,
    ],
  }),
  // Rule 4: the preview dock bridge component.
  plane({
    name: 'rule-4-admin-frontend-dock',
    files: ['src/components/admin-shell/AdminFrontendDock.tsx'],
    forbid: [
      payloadcms,
      payload,
      headers,
      cookies,
      routePayload,
      customCss,
      aiElements,
      kibo,
      themeCustomizer,
      libAdmin,
      libThemes,
      themes,
      db,
    ],
  }),
  // Rule 5: admin plane (may use lib/themes and @sartham/sdk/themes).
  plane({
    name: 'rule-5-admin',
    files: [
      g('src/app/(payload)'),
      g('src/components/admin-shell'),
      g('src/components/ai-elements'),
      g('src/components/kibo'),
      g('src/components/theme-customizer'),
    ],
    ignores: ['src/components/admin-shell/AdminFrontendDock.tsx'],
    barrel: false,
    computed: false,
    forbid: BASE_ADMIN_PLANE_BAN,
  }),
  plane({
    name: 'rule-5-lib-admin',
    files: [g('src/lib/admin')],
    exportAll: true,
    computed: false,
    forbid: BASE_ADMIN_PLANE_BAN,
  }),
];

const eslintConfig = [
  ...nextConfig,
  ...adminBoundaryRules,
  {
    name: 'sartham/tests-override',
    files: ['tests/**/*.{ts,tsx}'],
    rules: { 'react/no-children-prop': 'off' },
  },
  {
    name: 'sartham/ignores',
    ignores: ['playwright-report/**', 'test-results/**', '.next/**', 'node_modules/**'],
  },
];

export default eslintConfig;
