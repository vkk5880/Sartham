/**
 * TopUtilityBar E2E (Task 2B.3.2, Requirements 23, 24, 6.2, 6.3, 6.12).
 *
 * Authored only. Each port is an isolated server that shares CMS_DATA_DIR, DB_DRIVER=sqlite and
 * PAYLOAD_SECRET with this spec (CMS_MODE differs per server):
 *   3110 CMS_MODE=visual (default)   3111 CMS_MODE=studio   3112 CMS_MODE=headless
 *   3113 CMS_MODE=visual, mobile/overflow checks
 *   PLAYWRIGHT_SKIP_WEBSERVER=1 pnpm --filter cms exec playwright test tests/admin_utility_bar.spec.ts
 */
import { expect, test, type Page } from '@playwright/test';

const VISUAL_URL = process.env.UTILITY_BAR_VISUAL_URL || 'http://127.0.0.1:3110';
const STUDIO_URL = process.env.UTILITY_BAR_STUDIO_URL || 'http://127.0.0.1:3111';
const HEADLESS_URL = process.env.UTILITY_BAR_HEADLESS_URL || 'http://127.0.0.1:3112';
const MOBILE_URL = process.env.UTILITY_BAR_MOBILE_URL || 'http://127.0.0.1:3113';
const PASSWORD = process.env.UTILITY_BAR_PASSWORD ?? 'UtilityBarE2e-Passw0rd!';
const SUPERADMIN = { email: process.env.UTILITY_BAR_SUPERADMIN_EMAIL ?? 'utility-e2e-superadmin@example.test', password: PASSWORD };
const EDITOR = { email: process.env.UTILITY_BAR_EDITOR_EMAIL ?? 'utility-e2e-editor@example.test', password: PASSWORD };

test.describe.configure({ mode: 'serial' });

async function seed(): Promise<void> {
  if (!process.env.CMS_DATA_DIR) return; // operator supplies accounts and approvals
  const { getPayload } = await import('payload');
  const { default: config } = await import('../src/payload.config');
  const payload = await getPayload({ config });
  try {
    for (const [account, roles] of [
      [SUPERADMIN, ['superadmin']],
      [EDITOR, ['editor']],
    ] as const) {
      const existing = await payload.find({
        collection: 'users',
        where: { email: { equals: account.email } },
        limit: 1,
        overrideAccess: true,
      });
      if (existing.docs.length > 0) continue;
      await payload.create({
        collection: 'users',
        data: { email: account.email, password: account.password, roles: [...roles] },
        overrideAccess: true,
      });
    }
    const pending = await payload.count({
      collection: 'pending-approvals',
      where: { status: { equals: 'pending_review' } },
      overrideAccess: true,
    });
    for (let i = pending.totalDocs; i < 2; i += 1) {
      await payload.create({
        collection: 'pending-approvals',
        data: {
          title: `Utility bar approval ${i + 1}`,
          status: 'pending_review',
          proposedChanges: { title: 'x' },
          targetCollection: 'posts',
        },
        overrideAccess: true,
      });
    }
  } finally {
    await (payload.db as { destroy?: () => Promise<void> }).destroy?.();
  }
}

async function login(page: Page, baseURL: string, account: { email: string; password: string }): Promise<void> {
  await page.goto(`${baseURL}/admin/login`);
  await page.locator('input#field-email').fill(account.email);
  await page.locator('input#field-password').fill(account.password);
  await page.locator('form button[type="submit"]').click();
  await expect(page).not.toHaveURL(/\/admin\/login/, { timeout: 60_000 });
}

async function noHorizontalOverflow(page: Page): Promise<boolean> {
  return page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
}

test.beforeAll(async () => {
  await seed();
});

for (const [label, size] of [
  ['desktop 1280px', { width: 1280, height: 800 }],
  ['mobile 375px', { width: 375, height: 800 }],
] as const) {
  test.describe(`single header (${label})`, () => {
    test.use({ viewport: size });

    test('renders one .app-header and one Account link with no horizontal overflow', async ({ page }) => {
      await login(page, MOBILE_URL, SUPERADMIN);
      await page.goto(`${MOBILE_URL}/admin`);
      await expect(page.locator('.app-header')).toHaveCount(1);
      await expect(page.locator('.app-header a[href$="/admin/account"]')).toHaveCount(1);
      await expect(page.locator('[data-slot="top-utility-bar"]')).toBeVisible();
      expect(await noHorizontalOverflow(page)).toBe(true);
    });
  });
}

test.describe('mobile collapse (375px)', () => {
  test.use({ viewport: { width: 375, height: 800 } });

  test('keeps + New visible and moves secondary controls into More utilities', async ({ page }) => {
    await login(page, MOBILE_URL, SUPERADMIN);
    await page.goto(`${MOBILE_URL}/admin`);
    await expect(page.getByRole('button', { name: 'New', exact: true })).toBeVisible();
    await expect(page.getByRole('link', { name: 'Visit Site' })).toHaveCount(0);
    await page.getByRole('button', { name: 'More utilities' }).click();
    await expect(page.getByRole('menuitem', { name: 'Visit Site' })).toBeVisible();
    await expect(page.getByRole('menuitem', { name: /Approvals/ })).toBeVisible();
  });
});

test.describe('desktop bar (1280px)', () => {
  test.use({ viewport: { width: 1280, height: 800 } });

  test('keeps native StepNav breadcrumbs intact', async ({ page }) => {
    await login(page, VISUAL_URL, SUPERADMIN);
    await page.goto(`${VISUAL_URL}/admin/collections/posts/create`);
    await expect(page.locator('.app-header nav.step-nav, .app-header .step-nav').first()).toBeVisible();
    await expect(page.locator('.app-header')).toHaveCount(1);
  });

  test('+ New then New Page in Puck posts and redirects to the Puck editor', async ({ page }) => {
    await login(page, VISUAL_URL, EDITOR);
    await page.goto(`${VISUAL_URL}/admin`);
    await page.getByRole('button', { name: 'New', exact: true }).click();
    const [response] = await Promise.all([
      page.waitForResponse((r) => r.url().endsWith('/api/admin/create-puck-page') && r.request().method() === 'POST'),
      page.getByRole('menuitem', { name: 'New Page in Puck' }).click(),
    ]);
    expect(response.status()).toBe(201);
    await expect(page).toHaveURL(/\/admin\/puck-editor\/pages\/[^/]+$/, { timeout: 30_000 });
  });

  test('+ New offers Post and Media items, and Custom Schema only to a superadmin', async ({ page }) => {
    await login(page, VISUAL_URL, EDITOR);
    await page.goto(`${VISUAL_URL}/admin`);
    await page.getByRole('button', { name: 'New', exact: true }).click();
    await expect(page.getByRole('menuitem', { name: 'New Post' })).toBeVisible();
    await expect(page.getByRole('menuitem', { name: 'Upload Media' })).toBeVisible();
    await expect(page.getByRole('menuitem', { name: 'New Custom Schema' })).toHaveCount(0);
  });

  test('Visit Site renders only in visual mode', async ({ page }) => {
    await login(page, VISUAL_URL, SUPERADMIN);
    await page.goto(`${VISUAL_URL}/admin`);
    const link = page.getByRole('link', { name: 'Visit Site' });
    await expect(link).toBeVisible();
    await expect(link).toHaveAttribute('target', '_blank');
    await expect(link).toHaveAttribute('rel', /noopener/);
    await expect(link).toHaveAttribute('rel', /noreferrer/);

    for (const url of [STUDIO_URL, HEADLESS_URL]) {
      // Cookies are scoped by host, not port: drop the visual-mode session so /admin/login renders the form.
      await page.context().clearCookies();
      await login(page, url, SUPERADMIN);
      await page.goto(`${url}/admin`);
      await expect(page.locator('[data-slot="top-utility-bar"]')).toBeVisible();
      await expect(page.getByRole('link', { name: 'Visit Site' })).toHaveCount(0);
    }
  });

  test('Approvals badge shows 2 for superadmin and is hidden for editor', async ({ page }) => {
    await login(page, VISUAL_URL, SUPERADMIN);
    await page.goto(`${VISUAL_URL}/admin`);
    await expect(page.locator('[data-slot="approvals-count"]')).toHaveText('2');
    await expect(page.locator('[data-slot="approvals-badge"]')).toHaveAttribute(
      'href',
      '/admin/collections/pending-approvals',
    );

    await page.context().clearCookies();
    await login(page, VISUAL_URL, EDITOR);
    await page.goto(`${VISUAL_URL}/admin`);
    await expect(page.locator('[data-slot="top-utility-bar"]')).toBeVisible();
    await expect(page.locator('[data-slot="approvals-badge"]')).toHaveCount(0);
  });
});
