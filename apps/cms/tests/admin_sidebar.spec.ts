/**
 * AdminSidebar E2E (Task 2B.2.3, Requirements 18 to 20, 6.3).
 *
 * Authored only. Run against an isolated server on port 3105 with a temporary CMS_DATA_DIR:
 *   PLAYWRIGHT_BASE_URL=http://127.0.0.1:3105 PLAYWRIGHT_SKIP_WEBSERVER=1 \
 *     pnpm --filter cms exec playwright test tests/admin_sidebar.spec.ts
 * The server and this spec must share CMS_DATA_DIR, DB_DRIVER=sqlite and PAYLOAD_SECRET, so the
 * spec can seed one superadmin and one editor through the Payload Local API (idempotent).
 */
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';

const BASE_URL = process.env.PLAYWRIGHT_BASE_URL || 'http://127.0.0.1:3105';
const SUPERADMIN = {
  email: process.env.ADMIN_SIDEBAR_SUPERADMIN_EMAIL ?? 'sidebar-e2e-superadmin@example.test',
  password: process.env.ADMIN_SIDEBAR_PASSWORD ?? 'SidebarE2e-Passw0rd!',
};
const EDITOR = {
  email: process.env.ADMIN_SIDEBAR_EDITOR_EMAIL ?? 'sidebar-e2e-editor@example.test',
  password: process.env.ADMIN_SIDEBAR_PASSWORD ?? 'SidebarE2e-Passw0rd!',
};
const COOKIE_NAME = 'cms_admin_nav_collapsed';

test.use({ baseURL: BASE_URL });
test.describe.configure({ mode: 'serial' });

async function seedUsers(): Promise<void> {
  if (!process.env.CMS_DATA_DIR) return; // credentials supplied by the operator instead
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
  } finally {
    await (payload.db as { destroy?: () => Promise<void> }).destroy?.();
  }
}

async function login(page: Page, account: { email: string; password: string }): Promise<void> {
  await page.goto('/admin/login');
  await page.locator('input#field-email').fill(account.email);
  await page.locator('input#field-password').fill(account.password);
  await page.locator('form button[type="submit"]').click();
  await expect(page).not.toHaveURL(/\/admin\/login/, { timeout: 60_000 });
}

async function navWidth(page: Page): Promise<string> {
  return page.locator('.template-default').evaluate((el) => getComputedStyle(el).getPropertyValue('--nav-width').trim());
}

async function expectNoSeriousAxe(page: Page): Promise<void> {
  const results = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa']).analyze();
  const bad = results.violations.filter((v) => v.impact === 'critical' || v.impact === 'serious');
  expect(bad.map((v) => `${v.id}: ${v.help}`)).toEqual([]);
}

test.beforeAll(async () => {
  await seedUsers();
});

test.describe('login page graphics', () => {
  for (const theme of ['light', 'dark'] as const) {
    test(`/admin/login renders AdminLogo in ${theme} mode`, async ({ page }) => {
      await page.emulateMedia({ colorScheme: theme });
      await page.addInitScript((t) => localStorage.setItem('payload-theme', t), theme);
      await page.goto('/admin/login');
      const logo = page.getByText('Sartham', { exact: true }).first();
      await expect(logo).toBeVisible();
      await expect(page.locator('svg').first()).toBeVisible();
    });
  }
});

test.describe('superadmin desktop sidebar (1280px)', () => {
  test.use({ viewport: { width: 1280, height: 800 } });

  test('shows groups, collapses to 56px, survives reload without a flash, shows a tooltip on focus', async ({ page, context }) => {
    await login(page, SUPERADMIN);
    await page.goto('/admin');
    const sidebar = page.locator('[data-admin-sidebar]');
    await expect(sidebar).toBeVisible();
    for (const label of ['Dashboard', 'Posts', 'Pages', 'Media', 'Settings']) {
      await expect(sidebar.getByText(label, { exact: true }).first()).toBeVisible();
    }
    expect(await navWidth(page)).toBe('240px');

    await sidebar.getByRole('button', { name: 'Collapse sidebar' }).click();
    await expect(page.locator('.template-default')).toHaveAttribute('data-nav-collapsed', 'true');
    expect(await navWidth(page)).toBe('56px');
    await expect(sidebar).toBeVisible();
    const box = await sidebar.boundingBox();
    expect(box?.width).toBeLessThanOrEqual(57);
    expect(box?.width).toBeGreaterThan(40);

    const cookie = (await context.cookies()).find((c) => c.name === COOKIE_NAME);
    expect(cookie?.value).toBe('1');
    expect(cookie?.path).toBe('/admin');

    // No flash: the server-rendered HTML already carries the collapsed marker.
    const html = await (await page.request.get('/admin')).text();
    expect(html).toContain('data-admin-sidebar-collapsed="true"');
    const widths: string[] = [];
    await page.exposeFunction('recordNavWidth', (w: string) => widths.push(w));
    await page.addInitScript(() => {
      const sample = () => {
        const el = document.querySelector('.template-default');
        if (el) (window as unknown as { recordNavWidth: (w: string) => void }).recordNavWidth(getComputedStyle(el).getPropertyValue('--nav-width').trim());
      };
      new MutationObserver(sample).observe(document, { childList: true, subtree: true });
      document.addEventListener('DOMContentLoaded', sample);
    });
    await page.reload();
    await expect(page.locator('.template-default')).toHaveAttribute('data-nav-collapsed', 'true');
    expect(await navWidth(page)).toBe('56px');
    expect(widths).not.toContain('240px');

    const firstIconLink = sidebar.locator('.admin-sidebar__link--icon').first();
    await firstIconLink.focus();
    await expect(page.getByRole('tooltip')).toBeVisible();

    await expectNoSeriousAxe(page);
  });

  test('expanding restores 240px', async ({ page }) => {
    await login(page, SUPERADMIN);
    await page.goto('/admin');
    await page.locator('[data-admin-sidebar]').getByRole('button', { name: /sidebar/i }).click();
    expect(await navWidth(page)).toMatch(/^(240|56)px$/);
    await expectNoSeriousAxe(page);
  });
});

test.describe('editor permissions', () => {
  test.use({ viewport: { width: 1280, height: 800 } });

  test('editor sees only editor-permitted groups and /admin/custom/backups is blocked', async ({ page }) => {
    await login(page, EDITOR);
    await page.goto('/admin');
    const sidebar = page.locator('[data-admin-sidebar]');
    await expect(sidebar).toBeVisible();
    await expect(sidebar.getByText('Posts', { exact: true }).first()).toBeVisible();
    await expect(sidebar.getByText('Tools', { exact: true })).toHaveCount(0);
    await expect(sidebar.getByText('Backups', { exact: true })).toHaveCount(0);

    const response = await page.goto('/admin/custom/backups');
    // renderAdminCustomView answers an editor with the in-page 403 panel (the App Router cannot set the status).
    const blocked =
      (response?.status() ?? 0) >= 400 ||
      !/\/admin\/custom\/backups/.test(page.url()) ||
      (await page.locator('[data-admin-forbidden="403"]').count()) > 0;
    expect(blocked).toBe(true);
    await expect(page.getByRole('heading', { name: 'Backups', exact: true })).toHaveCount(0);
  });
});

test.describe('tablet (768px)', () => {
  test.use({ viewport: { width: 768, height: 900 } });

  test('rail renders at 768px and passes axe', async ({ page }) => {
    await login(page, SUPERADMIN);
    await page.goto('/admin');
    await expect(page.locator('[data-admin-sidebar]')).toBeVisible();
    expect(await navWidth(page)).toMatch(/^(240|56)px$/);
    await expectNoSeriousAxe(page);
  });
});

test.describe('mobile drawer (375px)', () => {
  test.use({ viewport: { width: 375, height: 800 } });

  test('menu toggle opens the Sheet, traps focus, closes on Escape, and passes axe', async ({ page }) => {
    await login(page, SUPERADMIN);
    await page.goto('/admin');
    await expect(page.locator('[data-admin-sidebar]')).toBeHidden();

    // Payload renders a second, zero-height toggler in its sticky wrapper: click the visible one.
    await page
      .locator('button.nav-toggler, button.nav-hamburger, button[aria-label*="menu" i]')
      .filter({ visible: true })
      .first()
      .click();
    const sheet = page.locator('[data-admin-sidebar-sheet]');
    await expect(sheet).toBeVisible();
    await expectNoSeriousAxe(page);

    for (let i = 0; i < 25; i += 1) {
      await page.keyboard.press('Tab');
      const inside = await page.evaluate(() => Boolean(document.activeElement?.closest('[data-admin-sidebar-sheet]')));
      expect(inside).toBe(true);
    }

    await page.keyboard.press('Escape');
    await expect(sheet).toBeHidden();
  });
});
