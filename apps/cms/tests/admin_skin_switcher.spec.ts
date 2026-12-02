/**
 * AdminSkinSwitcher inside TopUtilityBar E2E (Task 2B.3.2, Requirements 24, 6.2, 6.3).
 *
 * Authored only. Ports: 3114 (skin change and reload), 3115 (dark toggle), 3116 (keyboard and aborted
 * PATCH). Each is an isolated server sharing CMS_DATA_DIR, DB_DRIVER=sqlite and PAYLOAD_SECRET:
 *   PLAYWRIGHT_SKIP_WEBSERVER=1 pnpm --filter cms exec playwright test tests/admin_skin_switcher.spec.ts
 */
import { expect, test, type Page } from '@playwright/test';

const URL_CHANGE = process.env.SKIN_E2E_CHANGE_URL || 'http://127.0.0.1:3114';
const URL_DARK = process.env.SKIN_E2E_DARK_URL || 'http://127.0.0.1:3115';
const URL_KEYBOARD = process.env.SKIN_E2E_KEYBOARD_URL || 'http://127.0.0.1:3116';
const PASSWORD = process.env.SKIN_E2E_PASSWORD ?? 'SkinE2e-Passw0rd!';
const EDITOR = { email: process.env.SKIN_E2E_EDITOR_EMAIL ?? 'skin-e2e-editor@example.test', password: PASSWORD };

test.use({ viewport: { width: 1280, height: 800 } });
test.describe.configure({ mode: 'serial' });

async function seedEditor(): Promise<void> {
  if (!process.env.CMS_DATA_DIR) return;
  const { getPayload } = await import('payload');
  const { default: config } = await import('../src/payload.config');
  const payload = await getPayload({ config });
  try {
    const existing = await payload.find({
      collection: 'users',
      where: { email: { equals: EDITOR.email } },
      limit: 1,
      overrideAccess: true,
    });
    if (existing.docs.length === 0) {
      await payload.create({
        collection: 'users',
        data: { email: EDITOR.email, password: EDITOR.password, roles: ['editor'] },
        overrideAccess: true,
      });
    }
  } finally {
    await (payload.db as { destroy?: () => Promise<void> }).destroy?.();
  }
}

async function login(page: Page, baseURL: string): Promise<void> {
  await page.goto(`${baseURL}/admin/login`);
  await page.locator('input#field-email').fill(EDITOR.email);
  await page.locator('input#field-password').fill(EDITOR.password);
  await page.locator('form button[type="submit"]').click();
  await expect(page).not.toHaveURL(/\/admin\/login/, { timeout: 60_000 });
}

const skinAttr = (page: Page) => page.locator('html').getAttribute('data-admin-skin');

test.beforeAll(async () => {
  await seedEditor();
});

test('editor changes skin to paper, PATCH returns 200, and it survives reload', async ({ page }) => {
  await login(page, URL_CHANGE);
  await page.goto(`${URL_CHANGE}/admin`);
  await page.getByRole('combobox', { name: 'Admin skin' }).click();
  const [response] = await Promise.all([
    page.waitForResponse((r) => /\/api\/users\/[^/]+$/.test(r.url()) && r.request().method() === 'PATCH'),
    page.getByRole('option', { name: 'Paper' }).click(),
  ]);
  expect(response.status()).toBe(200);
  await expect(page.locator('html')).toHaveAttribute('data-admin-skin', 'paper');
  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('data-admin-skin', 'paper');
});

test('light/dark toggle updates data-theme with the paper skin applied', async ({ page }) => {
  await login(page, URL_DARK);
  await page.goto(`${URL_DARK}/admin`);
  await page.addInitScript(() => localStorage.setItem('payload-theme', 'light'));
  await page.reload();
  const before = await page.locator('html').getAttribute('data-theme');
  await page.getByRole('button', { name: /dark|light/i }).first().click();
  await expect.poll(() => page.locator('html').getAttribute('data-theme')).not.toBe(before);
  await expect(page.locator('html')).toHaveAttribute('data-admin-skin', /.+/);
});

test('is operable by keyboard only', async ({ page }) => {
  await login(page, URL_KEYBOARD);
  await page.goto(`${URL_KEYBOARD}/admin`);
  const select = page.getByRole('combobox', { name: 'Admin skin' });
  await select.focus();
  await expect(select).toBeFocused();
  await page.keyboard.press('Enter');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  await expect.poll(() => skinAttr(page)).not.toBeNull();
  const toggle = page.getByRole('button', { name: /dark|light/i }).first();
  await toggle.focus();
  const before = await page.locator('html').getAttribute('data-theme');
  await page.keyboard.press('Enter');
  await expect.poll(() => page.locator('html').getAttribute('data-theme')).not.toBe(before);
});

test('an aborted PATCH reverts data-admin-skin', async ({ page }) => {
  await login(page, URL_KEYBOARD);
  await page.goto(`${URL_KEYBOARD}/admin`);
  const original = await skinAttr(page);
  await page.route(/\/api\/users\/[^/]+$/, (route) => (route.request().method() === 'PATCH' ? route.abort() : route.continue()));
  await page.getByRole('combobox', { name: 'Admin skin' }).click();
  const target = original === 'contrast' ? 'Midnight' : 'High contrast';
  await page.getByRole('option', { name: target }).click();
  await expect.poll(() => skinAttr(page)).toBe(original);
  await expect(page.getByRole('status').filter({ hasText: 'Could not save' })).toBeVisible();
});
