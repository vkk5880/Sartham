import type { Metadata } from 'next';
import { ThemeTokensPayloadSchema, type ThemeTokensPayload } from '@sartham/sdk/themes';
import { CustomizerShell } from '@/components/theme-customizer/CustomizerShell';
import { renderAdminCustomView, type RawRouteParams } from '@/lib/admin/renderAdminCustomView';
import { THEME_PRESETS, DEFAULT_THEME_PRESET_ID } from '@/lib/themes/presets';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  title: 'Theme Customizer',
  robots: { index: false, follow: false },
};

export interface ThemeCustomizerPageProps {
  params?: Promise<RawRouteParams> | RawRouteParams;
  searchParams?: Promise<RawRouteParams> | RawRouteParams;
}

/**
 * Must equal the channel id of the ThemePreviewListener mounted by the preview layout
 * (`THEME_PREVIEW_CHANNEL_ID`). Kept as a literal so the admin plane does not import the layout.
 */
const PREVIEW_CHANNEL_ID = 'cms-theme-preview';

export default async function ThemeCustomizerAdminPage(props: ThemeCustomizerPageProps = {}) {
  return renderAdminCustomView({
    allowedRoles: ['superadmin', 'editor'],
    route: '/admin/custom/theme-customizer',
    segments: ['theme-customizer'],
    params: props.params,
    searchParams: props.searchParams,
    // Role check has already passed before render runs, so tokens are never read for other callers.
    render: async ({ payload, user }) => {
      let tokens: ThemeTokensPayload = THEME_PRESETS[DEFAULT_THEME_PRESET_ID];
      try {
        const doc = await payload.findGlobal({
          slug: 'theme-tokens' as never,
          draft: true,
          overrideAccess: false,
          user: user as never,
        });
        const parsed = ThemeTokensPayloadSchema.safeParse(doc);
        if (parsed.success) tokens = parsed.data;
      } catch {
        // fall back to the default preset
      }
      return (
        <>
          {user && (user as { roles?: unknown }).roles instanceof Array &&
          ((user as { roles: unknown[] }).roles).includes('superadmin') ? (
            <p>
              <a href="/admin/custom/themes">Browse and switch themes</a>
            </p>
          ) : null}
          <CustomizerShell initialTokens={tokens} channelId={PREVIEW_CHANNEL_ID} />
        </>
      );
    },
  });
}
