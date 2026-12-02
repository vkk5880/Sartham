'use server'

import { revalidatePath } from 'next/cache'
import type { ActivateThemeActionResult } from '@/components/theme-customizer/ThemeGallery'
import { AdminAuthError, requireAdminRole } from '@/lib/admin/requireAdminRole'
import { activateTheme, type ThemeRegistryPayloadLike } from '@/lib/themes/registry'

const SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/

/** Server actions are directly callable, so the superadmin check is repeated here. */
export async function activateThemeAction(slug: string): Promise<ActivateThemeActionResult> {
  let payload: Awaited<ReturnType<typeof requireAdminRole>>['payload']
  try {
    ;({ payload } = await requireAdminRole(['superadmin'], { json: true }))
  } catch (error) {
    if (error instanceof AdminAuthError) {
      return { ok: false, status: error.status === 401 ? 401 : 403, error: error.message }
    }
    return { ok: false, status: 500, error: 'Internal server error.' }
  }

  if (typeof slug !== 'string' || slug.length > 64 || !SLUG_PATTERN.test(slug)) {
    return { ok: false, status: 400, error: 'Invalid theme slug.' }
  }

  try {
    const result = await activateTheme(payload as unknown as ThemeRegistryPayloadLike, slug)
    revalidatePath('/admin/custom/themes')
    revalidatePath('/admin/custom/theme-customizer')
    return { ok: true, ...result }
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Theme activation failed.'
    return { ok: false, status: /not installed/.test(message) ? 400 : 500, error: message }
  }
}
