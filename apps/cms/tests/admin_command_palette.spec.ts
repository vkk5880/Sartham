/**
 * CommandPalette E2E (Task 2B.3.4, Requirements 27, 6.3).
 *
 * Authored only. Isolated servers share CMS_DATA_DIR, DB_DRIVER=sqlite and PAYLOAD_SECRET:
 *   3117 desktop open/search/navigate, 3118 Escape focus return, 3119 mobile trigger visibility.
 *   PLAYWRIGHT_SKIP_WEBSERVER=1 pnpm --filter cms exec playwright test tests/admin_command_palette.spec.ts
 */
import { expect, test, type Page } from '@playwright/test';

const DESKTOP_URL = process.env.COMMAND_PALETTE_DESKTOP_URL || 'http://127.0.0.1:3117';
const ESCAPE_URL = process.env.COMMAND_PALETTE_ESCAPE_URL || 'http://127.0.0.1:3118';
const MOBILE_URL = process.env.COMMAND_PALETTE_MOBILE_URL || 'http://127.0.0.1:3119';
const PASSWORD = process.env.COMMAND_PALETTE_PASSWORD ?? 'CommandPaletteE2e-Passw0rd!';
const EDITOR = {
  email: process.env.COMMAND_PALETTE_EDITOR_EMAIL ?? 'palette-e2e-editor@example.test',
  password: PASSWORD,
};

test.describe.configure({ mode: 'serial' });

async function seed(): Promise<void> {
  if (!process.env.CMS_DATA_DIR) return; // operator supplies the editor account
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
    // The nav has a single "media" route for editors, so seed one matching document to get 2+ options.
    const post = await payload.find({
      collection: 'posts',
      where: { slug: { equals: 'palette-media-kit' } },
      limit: 1,
      overrideAccess: true,
    });
    if (post.docs.length === 0) {
      await payload.create({
        collection: 'posts',
        data: { title: 'Palette Media Kit', slug: 'palette-media-kit', _status: 'published' },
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

// The TopUtilityBar's skin Select is also a combobox, so target the palette input by name.
const paletteInput = (page: Page) => page.getByRole('combobox', { name: 'Search documents and admin pages' });

function trackConsoleErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text());
  });
  page.on('pageerror', (error) => errors.push(error.message));
  return errors;
}

test.beforeAll(async () => {
  await seed();
});

test.describe('desktop (1280px)', () => {
  test.use({ viewport: { width: 1280, height: 800 } });

  test('opens on Control+k with a focused combobox input', async ({ page }) => {
    const errors = trackConsoleErrors(page);
    await login(page, DESKTOP_URL);
    await page.goto(`${DESKTOP_URL}/admin`);
    await expect(page.locator('[data-slot="command-palette-trigger"]')).toBeVisible();
    await page.keyboard.press('Control+k');
    const input = paletteInput(page);
    await expect(input).toBeVisible();
    await expect(input).toBeFocused();
    expect(errors).toEqual([]);
  });

  test('also opens on Meta+k', async ({ page }) => {
    await login(page, DESKTOP_URL);
    await page.goto(`${DESKTOP_URL}/admin`);
    await page.keyboard.press('Meta+k');
    await expect(paletteInput(page)).toBeFocused();
  });

  test('returns grouped results from the search API in under 50 ms', async ({ page }) => {
    const errors = trackConsoleErrors(page);
    await login(page, DESKTOP_URL);
    await page.goto(`${DESKTOP_URL}/admin`);
    await page.keyboard.press('Control+k');
    const responsePromise = page.waitForResponse(
      (response) => response.url().includes('/api/admin/command-search?q='),
    );
    await paletteInput(page).fill('media');
    const response = await responsePromise;
    expect(response.status()).toBe(200);
    const timing = response.request().timing();
    expect(timing.responseEnd - timing.requestStart).toBeLessThan(50);
    await expect(page.getByRole('listbox')).toBeVisible();
    await expect(page.getByRole('option').first()).toBeVisible();
    await expect(page.getByRole('group', { name: 'Admin Routes' })).toBeVisible();
    expect(errors).toEqual([]);
  });

  test('ArrowDown then Enter navigates and closes the dialog', async ({ page }) => {
    const errors = trackConsoleErrors(page);
    await login(page, DESKTOP_URL);
    await page.goto(`${DESKTOP_URL}/admin`);
    await page.keyboard.press('Control+k');
    const input = paletteInput(page);
    await input.fill('media');
    const options = page.getByRole('option');
    await expect(options.first()).toBeVisible();
    expect(await options.count()).toBeGreaterThan(1);
    await page.keyboard.press('ArrowDown');
    const activeId = await input.getAttribute('aria-activedescendant');
    expect(activeId).toBeTruthy();
    const target = page.locator(`[id="${activeId}"]`);
    await expect(target).toHaveAttribute('aria-selected', 'true');
    await page.keyboard.press('Enter');
    await expect(paletteInput(page)).toHaveCount(0);
    await expect(page).toHaveURL(/\/admin\//, { timeout: 30_000 });
    await expect(page).not.toHaveURL(/\/admin$/);
    expect(errors).toEqual([]);
  });
});

test.describe('Escape focus return', () => {
  test.use({ viewport: { width: 1280, height: 800 } });

  test('closes on Escape and refocuses the trigger with zero console errors', async ({ page }) => {
    const errors = trackConsoleErrors(page);
    await login(page, ESCAPE_URL);
    await page.goto(`${ESCAPE_URL}/admin`);
    const trigger = page.locator('[data-slot="command-palette-trigger"]');
    await page.keyboard.press('Control+k');
    await expect(paletteInput(page)).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(paletteInput(page)).toHaveCount(0);
    await expect(trigger).toBeFocused();
    await trigger.click();
    await expect(paletteInput(page)).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(trigger).toBeFocused();
    expect(errors).toEqual([]);
  });
});

test.describe('mobile (375px)', () => {
  test.use({ viewport: { width: 375, height: 800 } });

  test('keeps the Search trigger visible and usable below 768px', async ({ page }) => {
    await login(page, MOBILE_URL);
    await page.goto(`${MOBILE_URL}/admin`);
    const trigger = page.locator('[data-slot="command-palette-trigger"]');
    await expect(trigger).toBeVisible();
    await trigger.click();
    await expect(paletteInput(page)).toBeFocused();
  });
});
