import type React from 'react';
import { headers as getHeaders } from 'next/headers.js';
import { getNextRequestI18n } from '@payloadcms/next/utilities';
import { DefaultTemplate } from '@payloadcms/next/templates';
import { findLocaleFromCode, getVisibleEntities } from '@payloadcms/ui/shared';
import {
  createLocalReq,
  getAccessResults,
  parseCookies,
  type ImportMap,
  type InitPageResult,
  type Payload,
  type SanitizedConfig,
  type TypedUser,
  type ViewTypes,
} from 'payload';
import config from '@/payload.config';
import { importMap as generatedImportMap } from '@/app/(payload)/admin/importMap.js';
import {
  AdminAuthError,
  requireAdminRole,
  type AllowedAdminRole,
} from '@/lib/admin/requireAdminRole';

export type RawRouteParams = Record<string, string | string[] | undefined>;

export type AdminI18nClient = InitPageResult['req']['i18n'];

export interface InitAdminPageArgs {
  config: SanitizedConfig;
  importMap: ImportMap;
  params: RawRouteParams;
  payload: Payload;
  route: string;
  searchParams: RawRouteParams;
  user: TypedUser;
}

export interface CustomViewContext<TParams extends RawRouteParams = RawRouteParams> {
  params: TParams;
  searchParams: RawRouteParams;
  route: string;
  segments: string[];
  user: TypedUser;
  roles: string[];
  payload: Payload;
  initPageResult: InitPageResult;
}

export interface RenderAdminCustomViewOptions<TParams extends RawRouteParams = RawRouteParams> {
  allowedRoles: readonly AllowedAdminRole[];
  render: (ctx: CustomViewContext<TParams>) => Promise<React.ReactNode> | React.ReactNode;
  route?: string;
  segments?: string[];
  params?: Promise<TParams> | TParams;
  searchParams?: Promise<RawRouteParams> | RawRouteParams;
  importMap?: ImportMap;
  initPage?: (args: InitAdminPageArgs) => Promise<InitPageResult>;
  loginPath?: string;
  className?: string;
  viewType?: ViewTypes;
}

const DEFAULT_ROUTE = '/admin/custom';

/** Server-side I18n shape that `createLocalReq` expects (not exported by name from `payload`). */
type ServerI18n = NonNullable<
  NonNullable<Parameters<typeof createLocalReq>[0]['req']>['i18n']
>;

function firstString(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

function toQueryString(searchParams: RawRouteParams): string {
  const qs = new URLSearchParams();
  for (const [key, value] of Object.entries(searchParams)) {
    if (Array.isArray(value)) value.forEach((v) => qs.append(key, v));
    else if (value !== undefined) qs.append(key, value);
  }
  const text = qs.toString();
  return text ? `?${text}` : '';
}

/** Payload admin page initializer for custom `/admin/custom/*` views. */
export async function initAdminPage(args: InitAdminPageArgs): Promise<InitPageResult> {
  const { config: sanitizedConfig, payload, route, searchParams, user } = args;
  const headers = await getHeaders();
  const cookies = parseCookies(headers);
  const i18n = await getNextRequestI18n({ config: sanitizedConfig });

  const req = await createLocalReq(
    {
      fallbackLocale: false,
      req: {
        headers,
        host: headers.get('host') ?? undefined,
        // getNextRequestI18n returns the client-facing I18n; createLocalReq expects the server I18n shape.
        i18n: i18n as unknown as ServerI18n,
        query: Object.fromEntries(
          Object.entries(searchParams).filter(([, v]) => v !== undefined),
        ) as Record<string, unknown>,
        user,
      },
      urlSuffix: `${route}${toQueryString(searchParams)}`,
      user,
    },
    payload,
  );

  const localization = sanitizedConfig.localization;
  const locale = localization
    ? (findLocaleFromCode(
        localization,
        firstString(searchParams.locale) ?? localization.defaultLocale,
      ) ?? findLocaleFromCode(localization, localization.defaultLocale))
    : undefined;
  if (locale) req.locale = locale.code as typeof req.locale;

  const permissions = await getAccessResults({ req });
  const visibleEntities = getVisibleEntities({ req });

  const supported = sanitizedConfig.i18n?.supportedLanguages ?? {};
  const languageOptions = Object.entries(supported).map(([value, languageConfig]) => ({
    label: languageConfig.translations.general.thisLanguage,
    value,
  }));

  return {
    cookies,
    languageOptions,
    locale: locale ?? undefined,
    permissions,
    req,
    translations: req.i18n.translations,
    visibleEntities,
  } as InitPageResult;
}

function ForbiddenPanel({ className }: { className?: string }): React.ReactElement {
  return (
    <div className={['cms-admin-surface', className].filter(Boolean).join(' ')}>
      <section
        role="alert"
        data-admin-forbidden="403"
        style={{
          margin: 'calc(var(--base, 1rem) * 2)',
          padding: '1.5rem',
          border: '1px solid var(--admin-border, currentColor)',
          borderRadius: 'var(--admin-radius, 0.5rem)',
          background: 'var(--admin-surface, transparent)',
          color: 'var(--admin-fg, inherit)',
        }}
      >
        <h1>403 Forbidden</h1>
        <p>You do not have permission to view this page.</p>
        <a href="/admin" style={{ color: 'var(--admin-accent, inherit)' }}>
          Return to dashboard
        </a>
      </section>
    </div>
  );
}

/**
 * Server RBAC boundary + `DefaultTemplate` shell for custom admin views.
 * `requireAdminRole` always runs before `initPage` and `render`.
 */
export async function renderAdminCustomView<TParams extends RawRouteParams = RawRouteParams>(
  options: RenderAdminCustomViewOptions<TParams>,
): Promise<React.ReactElement> {
  let auth: Awaited<ReturnType<typeof requireAdminRole>>;
  try {
    auth = await requireAdminRole(options.allowedRoles, { loginPath: options.loginPath });
  } catch (err) {
    if (err instanceof AdminAuthError && err.status === 403) {
      return <ForbiddenPanel className={options.className} />;
    }
    throw err; // includes redirect() control-flow errors
  }

  const segments = options.segments ?? [];
  const route = options.route ?? [DEFAULT_ROUTE, ...segments].join('/');
  const params = ((await options.params) ?? {}) as TParams;
  const searchParams = (await options.searchParams) ?? {};
  const importMap = options.importMap ?? (generatedImportMap as ImportMap);
  const initPage = options.initPage ?? initAdminPage;

  const initPageResult = await initPage({
    config: await config,
    importMap,
    params,
    payload: auth.payload,
    route,
    searchParams,
    user: auth.user as TypedUser,
  });

  const children = await options.render({
    params,
    searchParams,
    route,
    segments,
    user: auth.user as TypedUser,
    roles: auth.roles,
    payload: auth.payload,
    initPageResult,
  });

  const { req, locale, permissions, visibleEntities } = initPageResult;

  return (
    <DefaultTemplate
      i18n={req.i18n}
      locale={locale}
      params={params}
      payload={auth.payload}
      permissions={permissions}
      req={req}
      searchParams={searchParams}
      user={auth.user as TypedUser}
      viewType={options.viewType}
      visibleEntities={{
        // Cloned: React 19 rejects frozen/readonly arrays from the init result.
        collections: [...(visibleEntities?.collections ?? [])],
        globals: [...(visibleEntities?.globals ?? [])],
      }}
    >
      <div className={['cms-admin-surface', options.className].filter(Boolean).join(' ')}>
        {children}
      </div>
    </DefaultTemplate>
  );
}
