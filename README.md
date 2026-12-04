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
No recordings yet. They appear here after the next `CI` run.
<!-- e2e-videos:end -->

## Deployment

See `/deploy/README.md` for the runtime image, the single-server stack (SQLite and Litestream), the cloud stack (PostgreSQL, PgBouncer and Valkey), the systemd unit and the `./cms` operator CLI.

## Security

Please report vulnerabilities privately through GitHub security advisories (Security tab, "Report a vulnerability"), not in a public issue.

## License

GNU Affero General Public License v3.0. See `/LICENSE`.
