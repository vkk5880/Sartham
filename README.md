# Sartham

Sartham is a self-hosted CMS and commerce engine. A Go edge gateway serves cached pages from memory and fills in live values (prices, stock, cart counts) as the page streams. Behind it, a Next.js and Payload control plane runs the admin, the themes and the public site.

## Components

| Path | What it is |
| :-- | :-- |
| `/apps/gateway` | Go edge reverse proxy: RAM and disk cache, LiveSlot hydration, cache purge, CMS worker supervisor. |
| `/apps/cms` | Next.js 16 and Payload 3: admin, public renderer, themes, plugins, setup wizard, backups. |
| `/apps/analytics` | Go and DuckDB telemetry reader and writer (Parquet shards). |
| `/packages/sdk` | `@sartham/sdk`: shared TypeScript contracts and Zod schemas. |
| `/packages/sandbox` | `@cms/sandbox`: QuickJS-Wasm plugin sandbox and capability checks. |
| `/packages/cli` | `@sartham/cli`: the `mycms` developer and migration CLI. |
| `/deploy` | Runtime image, Compose stacks, systemd unit, Litestream config, workflow templates. |
| `/starters` | Standalone theme and plugin starter kits. |

Storage runs on SQLite in WAL mode (one server) or PostgreSQL 17 (scaled).

## Requirements

- Node.js 24 or newer
- pnpm 12.25.1
- Go 1.27.4 (gateway and analytics)
- PostgreSQL 17 (optional; SQLite is the default)

## Quickstart (development)

```bash
pnpm install --frozen-lockfile
pnpm dev                                 # Next.js + Payload on http://localhost:3000
```

Minimum environment for local development:

- `PAYLOAD_SECRET`: a random string of 32 or more characters
- `DB_DRIVER`: `sqlite` (default) or `postgres`
- `CMS_DATA_DIR`: absolute path for the database, uploads, themes and plugins (defaults to `data/` at the repo root)
- `DATABASE_URL`: only for `postgres`

On first start, open `/setup` to run the setup wizard.

Gateway:

```bash
cd apps/gateway && go run ./cmd/gateway
```

## Checks

```bash
pnpm typecheck
pnpm lint
pnpm --filter cms test -- tests/<file>.test.ts   # one test file
cd apps/gateway && go test -race ./...
```

The full test suites, `next build` and the release build run on GitHub Actions. Both workflows (`CI` and `Build Release`) are manual only: start them from the Actions tab.

## End-to-end recordings

Every `CI` run records the Playwright end-to-end specs on video. Each run's videos are kept in their own `e2e-videos-run-<N>` release until you delete them, and the latest ones play below.

<!-- e2e-videos:start -->
Latest recordings: commit `aabf8ff`, release [`e2e-videos-run-9`](https://github.com/vkk5880/Sartham/releases/tag/e2e-videos-run-9). Click a recording for the full video.

**[Watch all recordings in one video](https://github.com/vkk5880/Sartham/releases/download/e2e-videos-run-9/all-recordings.webm)**

**inline_visual_editor-anony-6b49e-ookies-and-private-no-store-chromium**

[![inline_visual_editor-anony-6b49e-ookies-and-private-no-store-chromium](https://github.com/vkk5880/Sartham/releases/download/e2e-videos-run-9/inline_visual_editor-anony-6b49e-ookies-and-private-no-store-chromium.gif)](https://github.com/vkk5880/Sartham/releases/download/e2e-videos-run-9/inline_visual_editor-anony-6b49e-ookies-and-private-no-store-chromium.webm)

**inline_visual_editor-anony-84040-ookies-and-private-no-store-chromium**

[![inline_visual_editor-anony-84040-ookies-and-private-no-store-chromium](https://github.com/vkk5880/Sartham/releases/download/e2e-videos-run-9/inline_visual_editor-anony-84040-ookies-and-private-no-store-chromium.gif)](https://github.com/vkk5880/Sartham/releases/download/e2e-videos-run-9/inline_visual_editor-anony-84040-ookies-and-private-no-store-chromium.webm)

**inline_visual_editor-edito-e6096-ine-and-the-change-persists-chromium**

[![inline_visual_editor-edito-e6096-ine-and-the-change-persists-chromium](https://github.com/vkk5880/Sartham/releases/download/e2e-videos-run-9/inline_visual_editor-edito-e6096-ine-and-the-change-persists-chromium.gif)](https://github.com/vkk5880/Sartham/releases/download/e2e-videos-run-9/inline_visual_editor-edito-e6096-ine-and-the-change-persists-chromium.webm)

**inline_visual_editor-edito-f178f--PostHero-Header-and-Footer-chromium**

[![inline_visual_editor-edito-f178f--PostHero-Header-and-Footer-chromium](https://github.com/vkk5880/Sartham/releases/download/e2e-videos-run-9/inline_visual_editor-edito-f178f--PostHero-Header-and-Footer-chromium.gif)](https://github.com/vkk5880/Sartham/releases/download/e2e-videos-run-9/inline_visual_editor-edito-f178f--PostHero-Header-and-Footer-chromium.webm)

**theme_chrome-3-level-keybo-f2ef2-loses-with-Escape-at-1280px-chromium-retry1**

[![theme_chrome-3-level-keybo-f2ef2-loses-with-Escape-at-1280px-chromium-retry1](https://github.com/vkk5880/Sartham/releases/download/e2e-videos-run-9/theme_chrome-3-level-keybo-f2ef2-loses-with-Escape-at-1280px-chromium-retry1.gif)](https://github.com/vkk5880/Sartham/releases/download/e2e-videos-run-9/theme_chrome-3-level-keybo-f2ef2-loses-with-Escape-at-1280px-chromium-retry1.webm)

**theme_chrome-header-layout-07241-zero-WCAG-2-2-AA-violations-chromium-retry1**

[![theme_chrome-header-layout-07241-zero-WCAG-2-2-AA-violations-chromium-retry1](https://github.com/vkk5880/Sartham/releases/download/e2e-videos-run-9/theme_chrome-header-layout-07241-zero-WCAG-2-2-AA-violations-chromium-retry1.gif)](https://github.com/vkk5880/Sartham/releases/download/e2e-videos-run-9/theme_chrome-header-layout-07241-zero-WCAG-2-2-AA-violations-chromium-retry1.webm)

**theme_chrome-header-layout-090e1-zero-WCAG-2-2-AA-violations-chromium-retry1**

[![theme_chrome-header-layout-090e1-zero-WCAG-2-2-AA-violations-chromium-retry1](https://github.com/vkk5880/Sartham/releases/download/e2e-videos-run-9/theme_chrome-header-layout-090e1-zero-WCAG-2-2-AA-violations-chromium-retry1.gif)](https://github.com/vkk5880/Sartham/releases/download/e2e-videos-run-9/theme_chrome-header-layout-090e1-zero-WCAG-2-2-AA-violations-chromium-retry1.webm)

**theme_chrome-header-layout-315eb-zero-WCAG-2-2-AA-violations-chromium-retry1**

[![theme_chrome-header-layout-315eb-zero-WCAG-2-2-AA-violations-chromium-retry1](https://github.com/vkk5880/Sartham/releases/download/e2e-videos-run-9/theme_chrome-header-layout-315eb-zero-WCAG-2-2-AA-violations-chromium-retry1.gif)](https://github.com/vkk5880/Sartham/releases/download/e2e-videos-run-9/theme_chrome-header-layout-315eb-zero-WCAG-2-2-AA-violations-chromium-retry1.webm)

**theme_chrome-header-layout-337b5-zero-WCAG-2-2-AA-violations-chromium-retry1**

[![theme_chrome-header-layout-337b5-zero-WCAG-2-2-AA-violations-chromium-retry1](https://github.com/vkk5880/Sartham/releases/download/e2e-videos-run-9/theme_chrome-header-layout-337b5-zero-WCAG-2-2-AA-violations-chromium-retry1.gif)](https://github.com/vkk5880/Sartham/releases/download/e2e-videos-run-9/theme_chrome-header-layout-337b5-zero-WCAG-2-2-AA-violations-chromium-retry1.webm)

**theme_chrome-header-layout-45d79-zero-WCAG-2-2-AA-violations-chromium-retry1**

[![theme_chrome-header-layout-45d79-zero-WCAG-2-2-AA-violations-chromium-retry1](https://github.com/vkk5880/Sartham/releases/download/e2e-videos-run-9/theme_chrome-header-layout-45d79-zero-WCAG-2-2-AA-violations-chromium-retry1.gif)](https://github.com/vkk5880/Sartham/releases/download/e2e-videos-run-9/theme_chrome-header-layout-45d79-zero-WCAG-2-2-AA-violations-chromium-retry1.webm)

**theme_chrome-header-layout-8eaa5-zero-WCAG-2-2-AA-violations-chromium-retry1**

[![theme_chrome-header-layout-8eaa5-zero-WCAG-2-2-AA-violations-chromium-retry1](https://github.com/vkk5880/Sartham/releases/download/e2e-videos-run-9/theme_chrome-header-layout-8eaa5-zero-WCAG-2-2-AA-violations-chromium-retry1.gif)](https://github.com/vkk5880/Sartham/releases/download/e2e-videos-run-9/theme_chrome-header-layout-8eaa5-zero-WCAG-2-2-AA-violations-chromium-retry1.webm)

**theme_chrome-header-layout-8eb57-zero-WCAG-2-2-AA-violations-chromium-retry1**

[![theme_chrome-header-layout-8eb57-zero-WCAG-2-2-AA-violations-chromium-retry1](https://github.com/vkk5880/Sartham/releases/download/e2e-videos-run-9/theme_chrome-header-layout-8eb57-zero-WCAG-2-2-AA-violations-chromium-retry1.gif)](https://github.com/vkk5880/Sartham/releases/download/e2e-videos-run-9/theme_chrome-header-layout-8eb57-zero-WCAG-2-2-AA-violations-chromium-retry1.webm)

**theme_chrome-header-layout-baea1-zero-WCAG-2-2-AA-violations-chromium-retry1**

[![theme_chrome-header-layout-baea1-zero-WCAG-2-2-AA-violations-chromium-retry1](https://github.com/vkk5880/Sartham/releases/download/e2e-videos-run-9/theme_chrome-header-layout-baea1-zero-WCAG-2-2-AA-violations-chromium-retry1.gif)](https://github.com/vkk5880/Sartham/releases/download/e2e-videos-run-9/theme_chrome-header-layout-baea1-zero-WCAG-2-2-AA-violations-chromium-retry1.webm)

**theme_chrome-header-layout-db730-zero-WCAG-2-2-AA-violations-chromium-retry1**

[![theme_chrome-header-layout-db730-zero-WCAG-2-2-AA-violations-chromium-retry1](https://github.com/vkk5880/Sartham/releases/download/e2e-videos-run-9/theme_chrome-header-layout-db730-zero-WCAG-2-2-AA-violations-chromium-retry1.gif)](https://github.com/vkk5880/Sartham/releases/download/e2e-videos-run-9/theme_chrome-header-layout-db730-zero-WCAG-2-2-AA-violations-chromium-retry1.webm)

**theme_chrome-mobile-drawer-4f2f2-scape-dismisses-it-at-375px-chromium-retry1**

[![theme_chrome-mobile-drawer-4f2f2-scape-dismisses-it-at-375px-chromium-retry1](https://github.com/vkk5880/Sartham/releases/download/e2e-videos-run-9/theme_chrome-mobile-drawer-4f2f2-scape-dismisses-it-at-375px-chromium-retry1.gif)](https://github.com/vkk5880/Sartham/releases/download/e2e-videos-run-9/theme_chrome-mobile-drawer-4f2f2-scape-dismisses-it-at-375px-chromium-retry1.webm)

**theme_chrome-search-trigge-69086--modal-and-Escape-closes-it-chromium-retry1**

[![theme_chrome-search-trigge-69086--modal-and-Escape-closes-it-chromium-retry1](https://github.com/vkk5880/Sartham/releases/download/e2e-videos-run-9/theme_chrome-search-trigge-69086--modal-and-Escape-closes-it-chromium-retry1.gif)](https://github.com/vkk5880/Sartham/releases/download/e2e-videos-run-9/theme_chrome-search-trigge-69086--modal-and-Escape-closes-it-chromium-retry1.webm)

**theme_chrome-theme-toggle-writes-zero-cookies-chromium-retry1**

[![theme_chrome-theme-toggle-writes-zero-cookies-chromium-retry1](https://github.com/vkk5880/Sartham/releases/download/e2e-videos-run-9/theme_chrome-theme-toggle-writes-zero-cookies-chromium-retry1.gif)](https://github.com/vkk5880/Sartham/releases/download/e2e-videos-run-9/theme_chrome-theme-toggle-writes-zero-cookies-chromium-retry1.webm)

**theme_editorial_templates--065ad-ier-hides-the-body-sentinel-chromium-retry1**

[![theme_editorial_templates--065ad-ier-hides-the-body-sentinel-chromium-retry1](https://github.com/vkk5880/Sartham/releases/download/e2e-videos-run-9/theme_editorial_templates--065ad-ier-hides-the-body-sentinel-chromium-retry1.gif)](https://github.com/vkk5880/Sartham/releases/download/e2e-videos-run-9/theme_editorial_templates--065ad-ier-hides-the-body-sentinel-chromium-retry1.webm)

**theme_editorial_templates--35b99-itorial-free-story-at-768px-chromium-retry1**

[![theme_editorial_templates--35b99-itorial-free-story-at-768px-chromium-retry1](https://github.com/vkk5880/Sartham/releases/download/e2e-videos-run-9/theme_editorial_templates--35b99-itorial-free-story-at-768px-chromium-retry1.gif)](https://github.com/vkk5880/Sartham/releases/download/e2e-videos-run-9/theme_editorial_templates--35b99-itorial-free-story-at-768px-chromium-retry1.webm)

**theme_editorial_templates--37408-critical-issues-on-at-375px-chromium-retry1**

[![theme_editorial_templates--37408-critical-issues-on-at-375px-chromium-retry1](https://github.com/vkk5880/Sartham/releases/download/e2e-videos-run-9/theme_editorial_templates--37408-critical-issues-on-at-375px-chromium-retry1.gif)](https://github.com/vkk5880/Sartham/releases/download/e2e-videos-run-9/theme_editorial_templates--37408-critical-issues-on-at-375px-chromium-retry1.webm)

**theme_editorial_templates--4027a-ier-hides-the-body-sentinel-chromium-retry1**

[![theme_editorial_templates--4027a-ier-hides-the-body-sentinel-chromium-retry1](https://github.com/vkk5880/Sartham/releases/download/e2e-videos-run-9/theme_editorial_templates--4027a-ier-hides-the-body-sentinel-chromium-retry1.gif)](https://github.com/vkk5880/Sartham/releases/download/e2e-videos-run-9/theme_editorial_templates--4027a-ier-hides-the-body-sentinel-chromium-retry1.webm)

**theme_editorial_templates--59fe4-critical-issues-on-at-768px-chromium-retry1**

[![theme_editorial_templates--59fe4-critical-issues-on-at-768px-chromium-retry1](https://github.com/vkk5880/Sartham/releases/download/e2e-videos-run-9/theme_editorial_templates--59fe4-critical-issues-on-at-768px-chromium-retry1.gif)](https://github.com/vkk5880/Sartham/releases/download/e2e-videos-run-9/theme_editorial_templates--59fe4-critical-issues-on-at-768px-chromium-retry1.webm)

**theme_editorial_templates--5d1e1-ier-hides-the-body-sentinel-chromium-retry1**

[![theme_editorial_templates--5d1e1-ier-hides-the-body-sentinel-chromium-retry1](https://github.com/vkk5880/Sartham/releases/download/e2e-videos-run-9/theme_editorial_templates--5d1e1-ier-hides-the-body-sentinel-chromium-retry1.gif)](https://github.com/vkk5880/Sartham/releases/download/e2e-videos-run-9/theme_editorial_templates--5d1e1-ier-hides-the-body-sentinel-chromium-retry1.webm)

**theme_editorial_templates--7200b-itorial-free-story-at-375px-chromium-retry1**

[![theme_editorial_templates--7200b-itorial-free-story-at-375px-chromium-retry1](https://github.com/vkk5880/Sartham/releases/download/e2e-videos-run-9/theme_editorial_templates--7200b-itorial-free-story-at-375px-chromium-retry1.gif)](https://github.com/vkk5880/Sartham/releases/download/e2e-videos-run-9/theme_editorial_templates--7200b-itorial-free-story-at-375px-chromium-retry1.webm)

**theme_editorial_templates--b5d7d-torial-free-story-at-1280px-chromium-retry1**

[![theme_editorial_templates--b5d7d-torial-free-story-at-1280px-chromium-retry1](https://github.com/vkk5880/Sartham/releases/download/e2e-videos-run-9/theme_editorial_templates--b5d7d-torial-free-story-at-1280px-chromium-retry1.gif)](https://github.com/vkk5880/Sartham/releases/download/e2e-videos-run-9/theme_editorial_templates--b5d7d-torial-free-story-at-1280px-chromium-retry1.webm)

**theme_editorial_templates--bf870--grid-and-list-feed-layouts-chromium-retry1**

[![theme_editorial_templates--bf870--grid-and-list-feed-layouts-chromium-retry1](https://github.com/vkk5880/Sartham/releases/download/e2e-videos-run-9/theme_editorial_templates--bf870--grid-and-list-feed-layouts-chromium-retry1.gif)](https://github.com/vkk5880/Sartham/releases/download/e2e-videos-run-9/theme_editorial_templates--bf870--grid-and-list-feed-layouts-chromium-retry1.webm)

**theme_editorial_templates--e8ed8-and-warm-SSR-is-under-30-ms-chromium-retry1**

[![theme_editorial_templates--e8ed8-and-warm-SSR-is-under-30-ms-chromium-retry1](https://github.com/vkk5880/Sartham/releases/download/e2e-videos-run-9/theme_editorial_templates--e8ed8-and-warm-SSR-is-under-30-ms-chromium-retry1.gif)](https://github.com/vkk5880/Sartham/releases/download/e2e-videos-run-9/theme_editorial_templates--e8ed8-and-warm-SSR-is-under-30-ms-chromium-retry1.webm)

**theme_editorial_templates--fdb76-ritical-issues-on-at-1280px-chromium-retry1**

[![theme_editorial_templates--fdb76-ritical-issues-on-at-1280px-chromium-retry1](https://github.com/vkk5880/Sartham/releases/download/e2e-videos-run-9/theme_editorial_templates--fdb76-ritical-issues-on-at-1280px-chromium-retry1.gif)](https://github.com/vkk5880/Sartham/releases/download/e2e-videos-run-9/theme_editorial_templates--fdb76-ritical-issues-on-at-1280px-chromium-retry1.webm)

<!-- e2e-videos:end -->

## Deployment

See `/deploy/README.md` for the runtime image, the single-server stack (SQLite and Litestream), the cloud stack (PostgreSQL, PgBouncer and Valkey), the systemd unit and the `./cms` operator CLI.

## Security

Please report vulnerabilities privately through GitHub security advisories (Security tab, "Report a vulnerability"), not in a public issue.

## License

GNU Affero General Public License v3.0. See `/LICENSE`.
