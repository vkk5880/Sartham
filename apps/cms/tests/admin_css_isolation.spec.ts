/**
 * Admin CSS isolation and portal styling E2E (Task 2A.2.3, Requirement 11).
 *
 * Authored only. Do not execute until the user asks for browser tests (Decision D1).
 * Run later with: PLAYWRIGHT_SKIP_WEBSERVER=1 pnpm --filter cms exec playwright test tests/admin_css_isolation.spec.ts
 */
import { expect, test, type Page } from '@playwright/test';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { markInstalled } from './helpers/installed';
import {
  CMS_ROOT,
  PROBED_STYLE_PROPS,
  PROBE_IDS,
  THEME_ELEVATION_STEPS,
  TRANSPARENT,
  mountProbe,
  readProbedStyles,
  resolveColorVar,
  resolveLengthVar,
  setDarkMode,
  snapshotThemeVars,
} from './helpers/css-probe';

const REPO_ROOT = path.resolve(CMS_ROOT, '../..');
const STANDALONE_CMS_DIR = path.join(CMS_ROOT, '.next/standalone/apps/cms');
const PAYLOAD_SECRET = 'e2e-css-isolation-secret-0123456789abcdef';
const ADMIN_EMAIL = 'css-e2e-superadmin@example.test';
const ADMIN_PASSWORD = 'CssE2e-Passw0rd!';
const BUILD_TIMEOUT_MS = 20 * 60_000;
const SERVER_READY_TIMEOUT_MS = 120_000;

const CSS_ERROR_PATTERNS = [/lightning\s*css/i, /nested\s+@import/i, /@import rules must precede/i, /Parsing CSS source code failed/i];

interface RunningServer {
  mode: 'visual' | 'studio';
  port: number;
  baseURL: string;
  dataDir: string;
  child: ChildProcess;
  log: string[];
}

const servers: RunningServer[] = [];
const tempDirs: string[] = [];
let serversReady: Promise<{ visual: RunningServer; studio: RunningServer }> | null = null;

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const address = srv.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      srv.close(() => (port ? resolve(port) : reject(new Error('no ephemeral port'))));
    });
  });
}

function makeDataDir(label: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `cms-css-e2e-${label}-`)));
  tempDirs.push(dir);
  return dir;
}

/** Runs `runMigrations` for `dataDir`, and seeds a superadmin through the Payload Local API when asked. */
async function prepareDatabase(dataDir: string, seedSuperadmin: boolean): Promise<void> {
  const keys = ['CMS_DATA_DIR', 'DB_DRIVER', 'PAYLOAD_SECRET', 'NODE_ENV', 'CMS_MODE'] as const;
  const env = process.env as Record<string, string | undefined>;
  const saved = Object.fromEntries(keys.map((k) => [k, env[k]]));
  Object.assign(env, { CMS_DATA_DIR: dataDir, DB_DRIVER: 'sqlite', PAYLOAD_SECRET });
  try {
    const { runMigrations } = await import('../src/db/migrations');
    await runMigrations({ driver: 'sqlite' });
    await markInstalled();
    if (!seedSuperadmin) return;
    env.NODE_ENV = 'production'; // stops Payload from pushing a dev schema over the migrated database
    const { getPayload } = await import('payload');
    const { default: config } = await import('../src/payload.config');
    const payload = await getPayload({ config });
    try {
      await payload.create({
        collection: 'users',
        data: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD, roles: ['superadmin'] },
        overrideAccess: true,
      });
    } finally {
      await (payload.db as { destroy?: () => Promise<void> }).destroy?.();
    }
  } finally {
    for (const key of keys) {
      if (saved[key] === undefined) delete env[key];
      else env[key] = saved[key];
    }
  }
}

function copyIfPresent(from: string, to: string): void {
  if (fs.existsSync(from)) fs.cpSync(from, to, { recursive: true });
}

async function waitForReady(server: RunningServer): Promise<void> {
  const deadline = Date.now() + SERVER_READY_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (server.child.exitCode !== null) {
      throw new Error(`${server.mode} server exited early (${server.child.exitCode}):\n${server.log.join('').slice(-2000)}`);
    }
    try {
      const res = await fetch(`${server.baseURL}/admin/login`, { redirect: 'manual' });
      if (res.status < 500) return;
    } catch {
      // not listening yet
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`${server.mode} server not ready in ${SERVER_READY_TIMEOUT_MS} ms:\n${server.log.join('').slice(-2000)}`);
}

async function startServer(mode: 'visual' | 'studio', seedSuperadmin: boolean): Promise<RunningServer> {
  const dataDir = makeDataDir(mode);
  await prepareDatabase(dataDir, seedSuperadmin);
  const port = await freePort();
  const serverJs = path.join(STANDALONE_CMS_DIR, 'server.js');
  if (!fs.existsSync(serverJs)) throw new Error(`Missing ${serverJs}. Run the build assertion first.`);
  copyIfPresent(path.join(CMS_ROOT, '.next/static'), path.join(STANDALONE_CMS_DIR, '.next/static'));
  copyIfPresent(path.join(CMS_ROOT, 'public'), path.join(STANDALONE_CMS_DIR, 'public'));
  const log: string[] = [];
  const child = spawn(process.execPath, [serverJs], {
    cwd: STANDALONE_CMS_DIR,
    env: {
      ...process.env,
      NODE_ENV: 'production',
      PORT: String(port),
      NEXT_PUBLIC_SERVER_URL: `http://127.0.0.1:${port}`,
      HOSTNAME: 'localhost', // a loopback IP literal turns Next proxy rewrites into external proxies (NextURL normalizes it to localhost)
      CMS_MODE: mode,
      CMS_DATA_DIR: dataDir,
      DB_DRIVER: 'sqlite',
      PAYLOAD_SECRET,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout?.on('data', (d) => log.push(String(d)));
  child.stderr?.on('data', (d) => log.push(String(d)));
  const server: RunningServer = { mode, port, baseURL: `http://127.0.0.1:${port}`, dataDir, child, log };
  servers.push(server); // registered before readiness so afterAll stops it even if startup fails
  await waitForReady(server);
  return server;
}

function ensureServers(): Promise<{ visual: RunningServer; studio: RunningServer }> {
  serversReady ??= (async () => {
    const visual = await startServer('visual', true);
    const studio = await startServer('studio', false);
    return { visual, studio };
  })();
  return serversReady;
}

function stopServer(server: RunningServer): Promise<void> {
  const { child } = server;
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    const killTimer = setTimeout(() => child.kill('SIGKILL'), 5_000);
    child.once('exit', () => {
      clearTimeout(killTimer);
      resolve();
    });
    child.kill('SIGTERM');
  });
}

process.on('exit', () => {
  for (const s of servers) if (s.child.exitCode === null) s.child.kill('SIGKILL');
});

async function paddingOf(page: Page, selector: string, limit = 5): Promise<number[][]> {
  return page.locator(selector).evaluateAll(
    (els, max) =>
      els.slice(0, max).map((el) => {
        const cs = getComputedStyle(el);
        return [cs.paddingTop, cs.paddingRight, cs.paddingBottom, cs.paddingLeft].map(parseFloat);
      }),
    limit,
  );
}

function expectNonZeroPadding(rows: number[][]): void {
  expect(rows.length).toBeGreaterThan(0);
  for (const row of rows) expect(Math.max(...row)).toBeGreaterThan(0);
}

/**
 * Payload's own `.toolbar-popup__button` rule sets `padding: 0` on the fixed 30x30 icon buttons, so only
 * the dropdown triggers carry padding. Isolation is intact when the padded controls keep it.
 */
function expectSomeNonZeroPadding(rows: number[][]): void {
  expect(rows.length).toBeGreaterThan(0);
  expect(rows.some((row) => Math.max(...row) > 0)).toBe(true);
}

/** Counts rules in same-origin stylesheets that declare the frontend's unscoped design tokens. */
async function countFrontendRules(page: Page): Promise<number> {
  return page.evaluate(() => {
    const marker = /(^|[\s;{])--(background|foreground|card|popover|primary|secondary|muted|accent|destructive|border|input|ring)\s*:/;
    let count = 0;
    const visit = (rules: CSSRuleList) => {
      for (const rule of Array.from(rules)) {
        if (marker.test(rule.cssText)) count += 1;
        const nested = (rule as CSSGroupingRule).cssRules;
        if (nested) visit(nested);
      }
    };
    for (const sheet of Array.from(document.styleSheets)) {
      try {
        visit(sheet.cssRules);
      } catch {
        // cross-origin sheet, cannot be a frontend stylesheet served by this server
      }
    }
    return count;
  });
}

test.describe.configure({ mode: 'serial' });

test.afterAll(async () => {
  try {
    await Promise.all(servers.map(stopServer));
  } finally {
    for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
  }
});

test.describe('admin css isolation and portal styling', () => {
  test('1. pnpm --filter cms build succeeds with 0 Lightning CSS and nested @import errors', () => {
    test.setTimeout(BUILD_TIMEOUT_MS + 60_000);
    const result = spawnSync('pnpm', ['--filter', 'cms', 'build'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      timeout: BUILD_TIMEOUT_MS,
      maxBuffer: 64 * 1024 * 1024,
      env: { ...process.env, CMS_DATA_DIR: makeDataDir('build'), PAYLOAD_SECRET },
    });
    const output = `${result.stdout}\n${result.stderr}`;
    const cssErrors = CSS_ERROR_PATTERNS.flatMap((p) => output.split('\n').filter((line) => p.test(line)));
    expect(cssErrors, cssErrors.join('\n')).toHaveLength(0);
    expect(result.status, output.slice(-3000)).toBe(0);
    expect(fs.existsSync(path.join(STANDALONE_CMS_DIR, 'server.js'))).toBe(true);
  });

  test('2. /admin/login inputs keep padding, and the authenticated posts editor keeps toolbar and drawer geometry', async ({ page }) => {
    test.setTimeout(SERVER_READY_TIMEOUT_MS * 3);
    const { visual } = await ensureServers();

    await page.goto(`${visual.baseURL}/admin/login`);
    const emailInput = page.locator('input#field-email');
    await expect(emailInput).toBeVisible();
    expectNonZeroPadding(await paddingOf(page, 'input#field-email, input#field-password'));

    // Unauthenticated access to the editor must bounce to login.
    await page.goto(`${visual.baseURL}/admin/collections/posts/create`);
    await expect(page).toHaveURL(/\/admin\/login/);

    await page.locator('input#field-email').fill(ADMIN_EMAIL);
    await page.locator('input#field-password').fill(ADMIN_PASSWORD);
    await page.locator('form button[type="submit"]').click();
    await expect(page).not.toHaveURL(/\/admin\/login/, { timeout: 60_000 });

    await page.goto(`${visual.baseURL}/admin/collections/posts/create`);
    const toolbarButtons = page.locator('.rich-text-lexical .fixed-toolbar button, .rich-text-lexical .toolbar-popup__button');
    await expect(toolbarButtons.first()).toBeVisible({ timeout: 60_000 });
    expectSomeNonZeroPadding(await paddingOf(page, '.rich-text-lexical .fixed-toolbar button, .rich-text-lexical .toolbar-popup__button', 8));

    // Intact geometry: every button has a real box and the toolbar row does not collapse or overlap.
    const boxes = await toolbarButtons.evaluateAll((els) =>
      els.filter((el) => (el as HTMLElement).offsetParent !== null).map((el) => {
        const r = el.getBoundingClientRect();
        return { x: r.x, y: r.y, w: r.width, h: r.height };
      }),
    );
    expect(boxes.length).toBeGreaterThan(0);
    for (const b of boxes) {
      expect(b.w).toBeGreaterThan(8);
      expect(b.h).toBeGreaterThan(8);
    }
    const sameRow = boxes.filter((b) => Math.abs(b.y - boxes[0].y) < 4).sort((a, b) => a.x - b.x);
    for (let i = 1; i < sameRow.length; i += 1) {
      expect(sameRow[i].x).toBeGreaterThanOrEqual(sameRow[i - 1].x + sameRow[i - 1].w - 1);
    }

    // Modal drawer: the Lexical link button opens a Payload drawer.
    const linkButton = page.locator('.rich-text-lexical [data-button-key="link"], .rich-text-lexical .toolbar-popup__button-link').first();
    await expect(linkButton, 'Lexical link toolbar button').toBeVisible();
    // Lexical opens the link drawer only for a non-empty selection.
    const editable = page.locator('.rich-text-lexical [contenteditable="true"]').first();
    await editable.click();
    await page.keyboard.type('Isolation link text');
    await expect(editable).toContainText('Isolation link text');
    const drawer = page.locator('.drawer__content, .drawer');
    await expect(async () => {
      await editable.click();
      await page.keyboard.press('ControlOrMeta+a');
      await linkButton.click();
      await expect(drawer.first()).toBeVisible({ timeout: 3_000 });
    }).toPass({ timeout: 20_000 });
    // Payload 3.94 pads drawer content through its gutters; `.drawer__content` and `.drawer__header` carry none.
    expectNonZeroPadding(await paddingOf(page, '.drawer__content .gutter--left, .drawer__content .gutter--right', 4));
    const drawerBox = await drawer.first().boundingBox();
    expect(drawerBox?.width ?? 0).toBeGreaterThan(200);
    expect(drawerBox?.height ?? 0).toBeGreaterThan(200);
  });

  test('3. Button, Card, Badge, Dialog and Select resolve --admin-* computed styles, including body portals', async ({ page }) => {
    await mountProbe(page);

    const expectedBg = {
      button: await resolveColorVar(page, '--admin-primary'),
      card: await resolveColorVar(page, '--admin-card'),
      popover: await resolveColorVar(page, '--admin-popover'),
      background: await resolveColorVar(page, '--admin-background'),
    };
    const radiusSample = await resolveLengthVar(page, 'calc(var(--admin-radius) - 2px)');
    expect(radiusSample).not.toBe('0px');

    const assertResolved = (label: string, styles: Record<(typeof PROBED_STYLE_PROPS)[number], string>) => {
      for (const prop of PROBED_STYLE_PROPS) {
        expect(styles[prop], `${label}.${prop}`).toBeTruthy();
        if (prop === 'borderRadius') expect(styles[prop], `${label}.${prop}`).not.toBe('0px');
        else expect(styles[prop], `${label}.${prop}`).not.toBe(TRANSPARENT);
      }
    };

    // Inline elements. Button, Badge: fill from --admin-primary / --admin-secondary family, never transparent.
    const button = await readProbedStyles(page, `#${PROBE_IDS.button}`);
    expect(button.backgroundColor).toBe(expectedBg.button);
    expect(button.color).toBe(await resolveColorVar(page, '--admin-primary-foreground'));
    expect(button.borderRadius).not.toBe('0px');
    expect(button.color).not.toBe(TRANSPARENT);

    const card = await readProbedStyles(page, `#${PROBE_IDS.card}`);
    expect(card.backgroundColor).toBe(expectedBg.card);
    expect(card.color).toBe(await resolveColorVar(page, '--admin-card-foreground'));
    expect(card.borderColor).not.toBe(TRANSPARENT);
    expect(card.borderRadius).not.toBe('0px');

    const badge = await readProbedStyles(page, `#${PROBE_IDS.badge}`);
    expect(badge.backgroundColor).not.toBe(TRANSPARENT);
    expect(badge.color).not.toBe(TRANSPARENT);
    expect(badge.borderRadius).not.toBe('0px');

    const selectTrigger = await readProbedStyles(page, `#${PROBE_IDS.selectTrigger}`);
    assertResolved('select-trigger', selectTrigger);
    expect(selectTrigger.borderColor).toBe(await resolveColorVar(page, '--admin-border'));

    // Dialog portal on document.body.
    await page.locator(`#${PROBE_IDS.dialogTrigger}`).click();
    const dialogPopup = page.locator('body > .cms-admin-surface[role="dialog"], body [data-slot="dialog-content"]').first();
    await expect(dialogPopup).toBeVisible();
    expect(await dialogPopup.evaluate((el, rootId) => el.closest(`#${rootId}`) === null, PROBE_IDS.root)).toBe(true);
    const dialog = await readProbedStyles(page, '[role="dialog"]');
    assertResolved('dialog', dialog);
    expect(dialog.backgroundColor).toBe(expectedBg.background);
    expect(dialog.color).toBe(await resolveColorVar(page, '--admin-foreground'));
    expect(dialog.borderColor).toBe(await resolveColorVar(page, '--admin-border'));
    await page.keyboard.press('Escape');
    await expect(page.locator('[role="dialog"]')).toHaveCount(0);

    // Select portal on document.body.
    await page.locator(`#${PROBE_IDS.selectTrigger}`).click();
    const selectPopup = page.locator('[data-slot="select-content"]').first();
    await expect(selectPopup).toBeVisible();
    expect(await selectPopup.evaluate((el, rootId) => el.closest(`#${rootId}`) === null, PROBE_IDS.root)).toBe(true);
    const popup = await readProbedStyles(page, '[data-slot="select-content"]');
    assertResolved('select-popup', popup);
    expect(popup.backgroundColor).toBe(expectedBg.popover);
    expect(popup.color).toBe(await resolveColorVar(page, '--admin-popover-foreground'));
    expect(popup.borderColor).toBe(await resolveColorVar(page, '--admin-border'));
  });

  test('4. toggling data-theme="dark" on <html> updates --theme-*, --color-card and --color-popover together', async ({ page }) => {
    await mountProbe(page);
    await setDarkMode(page, false);
    const light = await snapshotThemeVars(page);
    await setDarkMode(page, true);
    const dark = await snapshotThemeVars(page);

    const names = ['--theme-bg', ...THEME_ELEVATION_STEPS.map((n) => `--theme-elevation-${n}`), '--color-card', '--color-popover'];
    const unchanged = names.filter((n) => light[n] === dark[n]);
    expect(unchanged, `unchanged under dark mode: ${unchanged.join(', ')}`).toEqual([]);

    // The bridge must stay in lockstep with the --admin-* tokens in the same mode.
    expect(dark['--theme-bg']).toBe(await resolveColorVar(page, '--admin-background'));
    expect(dark['--theme-elevation-0']).toBe(await resolveColorVar(page, '--admin-background'));
    expect(dark['--theme-elevation-1000']).toBe(await resolveColorVar(page, '--admin-foreground'));
    expect(dark['--color-card']).toBe(await resolveColorVar(page, '--admin-card'));
    expect(dark['--color-popover']).toBe(await resolveColorVar(page, '--admin-popover'));

    await setDarkMode(page, false);
    expect(await snapshotThemeVars(page)).toEqual(light);
  });

  test('5. built standalone servers: /admin under CMS_MODE=studio loads 0 frontend stylesheet rules', async ({ page }) => {
    test.setTimeout(SERVER_READY_TIMEOUT_MS * 3);
    const { visual, studio } = await ensureServers();
    expect(studio.port).not.toBe(visual.port);
    expect(studio.dataDir).not.toBe(visual.dataDir);

    await page.goto(`${studio.baseURL}/admin/login`);
    // The studio data dir has no users, and Payload renders two `#field-email` inputs on that login view.
    await expect(page.locator('input#field-email').first()).toBeVisible();
    expect(await countFrontendRules(page)).toBe(0);

    // Positive control so a broken scanner cannot make the zero above vacuous.
    const response = await page.goto(`${visual.baseURL}/`);
    if (response?.status() === 200) {
      expect(await countFrontendRules(page)).toBeGreaterThan(0);
    } else {
      test.info().annotations.push({ type: 'note', description: 'visual root is not a 200 page yet, scanner control skipped' });
    }
  });
});
