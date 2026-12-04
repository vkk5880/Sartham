# Design Document

## Overview

V2-M5 has two halves.

**Off-box factory (6.10).** CI builds the CMS, `scripts/package-standalone.ts` turns `apps/cms/.next/standalone` into `rev_{N}.tar.gz` plus `release.json`, and the workflow posts the unchanged `release.json` bytes to the V2-M4 gateway with `X-Gateway-HMAC`. The manifest schema and HMAC helpers live in `@sartham/sdk` and mirror `apps/gateway/internal/supervisor/manifest.go`. A coalescing queue in the CMS turns `rev_43` + `rev_44` into one build of `rev_44`.

**Zero-build appliance (6.11).** One runtime image (`sartham/cms-runtime`) holds the Go gateway, Node, the seed bundle and Litestream. Two Compose stacks run it (Mode B VPS, Mode A cloud). PM2, systemd and build scripts serve bare-metal hosts. `./cms` operates the appliance.

Source plan: `/docs/plans/milestone-v2-m5/`. Where the plan and the code disagree, the code wins (see "Contract differences").

## Architecture and data flow

```text
developer push / workflow_dispatch(migrationMode, revision?)
  -> CI job `verify`           pnpm install --frozen-lockfile, check-theme-licenses, lint, typecheck, vitest, go test -race
  -> CI job `build-package`    pnpm --filter cms build  ->  apps/cms/.next/standalone
                               tsx scripts/package-standalone.ts --revision N --artifact-url URL --migration-mode M --out-dir dist/release
                                 stage copy -> add public/ + .next/static -> strip .env* -> scanBundlePurity (fail closed)
                                 -> rev_N.tar.gz (own ustar/PAX writer + gzip) -> sha256 -> release.json (+ release.hmac)
                               PUT rev_N.tar.gz to ARTIFACT_UPLOAD_URL
  -> CI job `deploy`           curl --data-binary @release.json -H "X-Gateway-HMAC: <hex>" POST $GATEWAY_DEPLOY_URL/internal/deploy
                               (V2-M4 gateway: verify HMAC -> manifest -> download -> sha256 -> safe untar -> warm pool B -> swap)
```

Runtime image layout (Mode B boot):

```text
entrypoint.sh gateway
  1. read *_FILE secrets, validate Litestream env, mkdir Zone 3 under $CMS_DATA_DIR
  2. no /var/cms/releases/rev_* ?  seed rev_0 = copy of /app (the baked release)
  3. /var/cms/current -> releases/rev_<highest N>  (symlink, recreated every boot)
     /var/cms/apps    -> current/apps            (so initial workers, started with cwd /var/cms, find apps/cms/server.js)
  4. DB_DRIVER=sqlite and LITESTREAM_BUCKET set:
        litestream restore -if-replica-exists -if-db-not-exists -config /etc/litestream.yml $CMS_DATA_DIR/cms.db
        litestream replicate -config /etc/litestream.yml &        (child 1)
  5. /usr/local/bin/gateway &                                   (child 2; supervises workers 3010.. and /internal/deploy)
  6. trap SIGTERM/SIGINT: TERM gateway, wait <= ENTRYPOINT_STOP_TIMEOUT, TERM litestream, wait; exit gateway status
```

Mode A differs: the `gateway` container runs `entrypoint.sh gateway` with `CMS_UPSTREAM_URLS=http://cms-worker:3000` (no local pool, no Litestream, no `/internal/deploy`) and `cms-worker` replicas run `entrypoint.sh worker` (`node ${CMS_SERVER_JS}`, `PORT=3000`, `HOSTNAME=0.0.0.0`).

Operator flow: `./cms update <rev|manifest>` signs `release.json` with `node` (secret from env), POSTs to the loopback `/internal/deploy` (host loopback with `--local`, otherwise through `docker compose exec -T gateway node ...` because the internal listener is bound to `127.0.0.1` inside the container).

### Waves

Wave A: 6.10.1 (SDK contract) plus `fix-litestream-db-path` (disjoint files). Wave B (one response): 6.10.2, 6.10.3, 6.10.4, 6.11.1, 6.11.2, 6.11.3, 6.11.4. All Wave B agents code against this document, never against sibling code. Then the integration agent, then the gate.

## Files

| Path | Task |
| :--- | :--- |
| `packages/sdk/src/deploy/releaseManifest.ts`, `releaseManifest.test.ts`, `packages/sdk/src/index.ts` (one export line) | 6.10.1 |
| `scripts/package-standalone.ts`, `apps/cms/src/lib/deploy/packageStandalone.test.ts` | 6.10.2 |
| `apps/cms/src/lib/deploy/coalescingQueue.ts`, `apps/cms/src/lib/deploy/deploy.test.ts` | 6.10.3 |
| `deploy/github-workflows/ci.yml`, `deploy/github-workflows/build-release.yml`, `deploy/README.md`, `deploy/tests/workflows.test.ts` | 6.10.4 |
| `deploy/Dockerfile.runtime`, `deploy/entrypoint.sh`, `deploy/tests/runtime_image.test.ts` | 6.11.1 |
| `deploy/docker-compose.vps.yml`, `deploy/docker-compose.cloud.yml`, `deploy/tests/compose.test.ts` | 6.11.2 |
| `deploy/ecosystem.config.cjs`, `deploy/systemd/cms.service`, `deploy/build-standalone.sh`, `deploy/build-standalone.ps1`, `deploy/tests/bare_metal.test.ts` | 6.11.3 |
| `cms`, `cms.ps1`, `deploy/tests/docker_smoke.test.ts` | 6.11.4 |
| `deploy/litestream.yml` (one path line) | `fix-litestream-db-path` |
| `apps/cms/tests/deploy_integration.test.ts`, `packages/sdk/tests/deploy_hmac_vectors.json`, `apps/gateway/internal/supervisor/manifest_parity_test.go`, `deploy/tests/cross_checks.test.ts`, `deploy/tests/tool_runs.test.ts` | integration |

### Test placement and runners (vitest configs are locked)

- `apps/cms` Vitest root is `apps/cms` and collects `**/*.test.ts` except `*.spec.ts`. It collects `src/lib/deploy/*.test.ts` and `tests/*.test.ts`.
- `packages/sdk` has no vitest config. Default Vitest at `packages/sdk` collects `src/**` and `tests/**`.
- `/scripts` and `/deploy/tests` are collected by no Vitest config, and `vitest` is not resolvable from them (root `node_modules` holds only `glob`, `tsx`, `typescript`). Tests there use `node:test` and run with `node --import tsx --test <file>` from the repo root, as the existing `scripts/*.test.ts` do. Skips use `{ skip: <reason or false> }`.
- `scripts/` has no tsconfig. `scripts/package-standalone.ts` is typechecked transitively because `apps/cms/src/lib/deploy/packageStandalone.test.ts` imports it.
- Root `node_modules` cannot resolve `zod`, `tar` or `@sartham/sdk` from `/scripts` or `/deploy/tests`. The packager therefore imports the SDK file by relative path (its own `zod` import resolves from `packages/sdk/node_modules`) and writes tarballs itself. `deploy/tests/*` use only `node:*` built-ins and external binaries (`yq`, `shellcheck`, ...).

## Contracts

The registry is `/docs/plans/milestone-v2-m5/OUTPUTS.md`. Restated, with the differences in "Contract differences".

### 6.10.1 `@sartham/sdk/deploy/releaseManifest` (also `@sartham/sdk`)

- **Import / Route / Slug:** `import { DEPLOY_HMAC_HEADER, MIGRATION_MODES, MigrationModeSchema, ReleaseManifestSchema, signDeployPayload, verifyDeploySignature, signDeployPayloadWebCrypto, verifyDeploySignatureWebCrypto, type MigrationMode, type ReleaseManifest } from '@sartham/sdk/deploy/releaseManifest'`.
- **In:** unknown JSON object `{ revision, sha256, migrationMode, artifactUrl, createdAt }`; `(rawBody: string | Uint8Array, secret: string)`; `(rawBody, signatureHex, secret)`.
- **Out:** parsed `ReleaseManifest`; `string` (64 lowercase hex); `boolean`; `Promise<string>`; `Promise<boolean>`. `DEPLOY_HMAC_HEADER = 'X-Gateway-HMAC'`, `MIGRATION_MODES = ['none','expand_safe','exclusive_lock'] as const`.
- **Constraint:** zero dependency beyond `zod` 4.6.7 and built-ins. Constant-time compare. Fails closed on blank secret. Matches Go `SignDeployHMAC` and `VerifyDeployHMAC`. The package `exports` map already covers `./deploy/*`, so no manifest change.

### 6.10.2 `scripts/package-standalone.ts`

- **Import / Route / Slug:** CLI `tsx scripts/package-standalone.ts --revision <N> --artifact-url <uri> [--migration-mode <none|expand_safe|exclusive_lock>] [--cms-root <path>] [--out-dir <path>] [--hmac-secret <secret>] [--no-require-wasm] [--require-wasm]`; `import { packageStandaloneRelease, scanBundlePurity, normalizeTarEntryPath, runCli, type PackageStandaloneOptions, type PackageStandaloneResult } from '../scripts/package-standalone'`.
- **In:** `PackageStandaloneOptions = { cmsRoot: string; outDir: string; revision: number; migrationMode: MigrationMode; artifactUrl: string; requireWasm?: boolean (default true); failOnZoneLeak?: boolean (default true); hmacSecret?: string; now?: Date }`. CLI defaults: `--cms-root <repo>/apps/cms`, `--out-dir <repo>/dist/release`, `--migration-mode none`.
- **Out:** `PackageStandaloneResult = { tarballPath, manifestPath, manifest, sizeBytes, entryCount, wasmFiles: string[], strippedPaths: string[], hmacSignature?: string }`. `scanBundlePurity(stagingRoot): Promise<string[]>` violations. `normalizeTarEntryPath(raw): string` (converts `\` to `/`, strips a leading `./`, throws on `..`, absolute, `C:` drive, NUL, empty). `runCli(argv, env): Promise<number>` returns the exit code (0 ok, 2 usage, 1 failure).
- **Constraint:** see requirement 2 and S3.

### 6.10.3 `@/lib/deploy/coalescingQueue`

- **Import / Route / Slug:** `import { CoalescingRevisionQueue, type BuildWorkerKind, type BuildJobRequest, type BuildWorkerOutput, type BuildWorkerAdapter, type BuildJobResult, type CoalescingQueueSnapshot } from '@/lib/deploy/coalescingQueue'`.
- **In:** `new CoalescingRevisionQueue(adapter)`; `BuildWorkerAdapter = { readonly name: string; readonly kind?: 'webhook' | 'ephemeral_container'; runBuild(job: BuildJobRequest): Promise<BuildWorkerOutput> }`; `enqueue(revision: number, metadata?: Record<string, unknown>): Promise<BuildJobResult>`.
- **Out:** `BuildJobResult = { status: 'completed' | 'failed' | 'coalesced' | 'stale'; revision: number; supersededBy?: number; output?: BuildWorkerOutput; error?: string }`; `getSnapshot(): CoalescingQueueSnapshot = { status: 'idle' | 'building'; activeRevision: number | null; pendingRevision: number | null; latestRevision: number | null; completedCount: number; coalescedCount: number }`; `waitForIdle(): Promise<void>`.
- **Constraint:** one active build; coalesce to the newest revision; failed active build still runs the pending revision; no persistence.

### 6.10.4 `deploy/github-workflows/*`

- **Exports:** none (YAML templates + `deploy/README.md`). Names in S10.

### 6.11.1 `deploy/Dockerfile.runtime`, `deploy/entrypoint.sh`

- **Import / Route / Slug:** container entrypoint `entrypoint.sh [gateway|worker|analytics|<cmd...>]`.
- **In / Out / Constraint:** S4 and S5.

### 6.11.2 Compose stacks

- **Exports:** none. Names in S7.

### 6.11.3 PM2, systemd, build scripts

- **Import / Route / Slug:** `const { apps } = require('./deploy/ecosystem.config.cjs')`; `./deploy/build-standalone.sh`; `deploy/build-standalone.ps1`. Names in S8 and S11.

### 6.11.4 `./cms`, `cms.ps1`

- **Import / Route / Slug:** `./cms <start|stop|status|logs|update|verify>`; `powershell -File cms.ps1 <...>`. S9.

## Shared data shapes

Every file below uses these exact names. A name that is not listed here is the task owner's choice and must not be referenced by another task.

### S1 ReleaseManifest JSON (body of `POST /internal/deploy`; file `release.json`)

```json
{
  "revision": 43,
  "sha256": "<64 lowercase hex of the .tar.gz bytes>",
  "migrationMode": "none | expand_safe | exclusive_lock",
  "artifactUrl": "https://artifacts.example.com/rev_43.tar.gz",
  "createdAt": "2026-12-03T10:00:00.000Z"
}
```

- Key order as shown, two-space indent, one trailing newline. Max 64 KB (Go `DefaultDeployMaxBodyBytes`). No extra keys (Go rejects unknown fields and trailing data).
- `artifactUrl`: `https:` any host, or `http:` only for `localhost`, `127.0.0.0/8`, `::1`. No `user:pass@`. No other scheme.
- `createdAt`: `YYYY-MM-DDTHH:mm:ss(.fff)Z`, calendar-valid, not `0001-01-01T00:00:00Z`.

### S2 Deploy HMAC

- Header `X-Gateway-HMAC: <hex>`, `hex = lowercase hex(HMAC-SHA256(key = utf8(GATEWAY_HMAC_SECRET), message = raw request body bytes))`, 64 characters. The body is the exact bytes of `release.json` (send with `curl --data-binary @release.json`, never `-d`, which would strip newlines). `Content-Type: application/json`.
- Secret length 16 or more in production (Go `MinGatewayHMACLen`). A blank or whitespace secret fails closed on both sides. Verification trims the header and accepts upper or lower case hex.
- Secret resolution for TypeScript tools and `cms`: `--hmac-secret` (packager only) then `DEPLOY_HMAC_SECRET` then `GATEWAY_HMAC_SECRET`. The gateway reads only `GATEWAY_HMAC_SECRET`. Secrets are never written to argv, logs or files, except `release.hmac` which holds the digest, not the key.
- `release.hmac`: `<64 hex>\n`. Next to `release.json`. Optional.
- Responses (V2-M4): `200 {"ok":true,"revision":N,"activePool":"pool_a|pool_b","mode":"dual_pool|write_hold","swapLatencyNs":..,"cacheVersion":..}`; errors `{"ok":false,"error":"<code>"}` with 400 (invalid manifest, sha mismatch, tar-slip), 401 (bad HMAC), 405, 409 (deploy in progress or `rev_N` exists), 413, 502 (download or health), 503.
- The deploy route exists only on the gateway internal listener (`GATEWAY_INTERNAL_ADDR`, default `127.0.0.1:8081`, loopback only) and only when the gateway supervises its own workers (no `CMS_UPSTREAM_URLS`).

### S3 Tarball and output layout

- Output directory (default `dist/release`, git-ignored): `rev_{N}.tar.gz`, `release.json`, optional `release.hmac`. `N` is decimal, no leading zeros. `release.json` is not inside the tarball.
- Tarball root = the Next.js standalone root (monorepo trace root): `apps/cms/server.js`, `apps/cms/.next/**`, `apps/cms/public/**` (added), `apps/cms/.next/static/**` (added), `node_modules/**`, `packages/**`. Constant `SERVER_JS_RELATIVE = 'apps/cms/server.js'` must exist or packaging fails.
- Entries: sorted bytewise; names POSIX relative, no leading `/` or `./`; directories end with `/`; types regular, directory and relative contained symlink only; no hard links, devices or FIFOs; uid/gid 0, empty names; modes `0644`, `0755` when any execute bit is set, directories `0755`; mtime = `now` seconds; names over 100 bytes use PAX `path`/`linkpath` records; gzip default level, no embedded file name or time.
- Limits (Go `deployer.go`): at most 200000 entries, 512 MiB archive, 128 MiB per file.
- `.wasm` files are kept (QuickJS `quickjs-emscripten` and `@jitl/quickjs-wasmfile-release-sync`, from `outputFileTracingIncludes`).
- The deployer links Zone 3 names at the release root (`data`, `uploads`, `themes`, `plugins`, `telemetry`, `.installed`, `.env`) into `/var/cms/shared`, deletes archive-provided ones and skips every `.env*` entry.

Exclusion table (scanner):

| Rule | Pattern | Where | Action |
| :--- | :--- | :--- | :--- |
| Secrets | any name starting with `.env` | every depth, `node_modules` included | strip, record in `strippedPaths` |
| Zone 2 / spikes | directories `starters`, `spikes`, `scratch`, `data` | every depth outside `node_modules` | violation |
| Zone 3 databases | `cms.db*`, `*.sqlite`, `*.sqlite-wal`, `*.sqlite-shm`, `.installed`, `.installed.lock`, `.setup-token` | every depth outside `node_modules` | violation |
| Zone 3 dirs | directories `uploads`, `themes`, `plugins`, `telemetry` | only at the staging root and at `apps/cms/` | violation |
| Unsafe | symlink leaving the staging root, hard link, device, FIFO, name with `\` or NUL | everywhere | violation |

(`themes`, `plugins` also appear as legitimate route directories under `.next/server`, so they are checked only at the two roots.)

### S4 Runtime image

- Image name `sartham/cms-runtime`. Tags: `rev_<N>` (build scripts), `local` (Compose default `${CMS_IMAGE:-sartham/cms-runtime:local}`). No `latest`.
- Build command: `docker build -f deploy/Dockerfile.runtime --build-arg RELEASE_TARBALL=<repo-relative path to rev_N.tar.gz> [--build-arg BUILD_ANALYTICS=true] [--target analytics-runtime] -t <tag> .` (repo root context, explicit `COPY` paths only).
- Stage names in file order: `gateway-build`, `analytics-build`, `litestream-fetch`, `release-extract`, `analytics-runtime`, `runtime` (last, default target).
- Build args and defaults: `GO_IMAGE=golang:1.27.4-alpine3.24`, `NODE_IMAGE=node:24.22.1-alpine3.24`, `ANALYTICS_GO_IMAGE=golang:1.27.4-bookworm`, `ANALYTICS_NODE_IMAGE=node:24.22.1-bookworm-slim`, `LITESTREAM_VERSION=0.5.7`, `LITESTREAM_SHA256_AMD64=e62260ec49343272bea635ea8462d36d00fff0bbef27835dcfabd667ddf184c5` (`litestream-0.5.7-linux-x86_64.tar.gz`), `LITESTREAM_SHA256_ARM64=fb53828660808a8a03dfd511b2c6bf498cfc73691ca888cf8beb7b4c435e150d` (`litestream-0.5.7-linux-arm64.tar.gz`), `BUILD_ANALYTICS=false`, `RELEASE_TARBALL` (required, no default).
- Gateway build: `CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /out/gateway ./cmd/gateway` in `apps/gateway` (module `github.com/sartham/gateway`). Analytics build (`CGO_ENABLED=1`, glibc, `apps/analytics/cmd/analytics`) only when `BUILD_ANALYTICS=true` and only for the `analytics-runtime` target.
- In-image paths: `/usr/local/bin/gateway`, `/usr/local/bin/litestream`, `/usr/local/bin/analytics` (analytics target only), `/usr/local/bin/entrypoint.sh`, `/etc/litestream.yml` (copy of `deploy/litestream.yml`, overridable by a mount), `/app` (extracted release, owned `10001:10001`, the seed bundle, `WORKDIR /app`), `/var/cms/shared`, `/var/cms/releases` (directories owned `10001:10001`).
- User: `sartham` uid `10001` gid `10001`, `USER 10001:10001`. `ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]`, `CMD ["gateway"]`, `STOPSIGNAL SIGTERM`, `EXPOSE 80 443`.
- `HEALTHCHECK --interval=15s --timeout=3s --start-period=45s --retries=3 CMD wget -q -O /dev/null "http://127.0.0.1:${GATEWAY_HTTP_PORT:-80}/api/health" || exit 1` for `gateway`; Compose overrides it for `cms-worker` (port 3000) and `analytics`.
- Final stage removes `/usr/local/lib/node_modules`, `/usr/local/bin/npm`, `npx`, `corepack`, `yarn`, `yarnpkg`, `/opt/yarn-*` and apk caches. It installs only `ca-certificates`, `tzdata` (and `libstdc++` where Node needs it). No compiler, no `pnpm`, no `tsc`, no `@tailwindcss/cli`, no `next` CLI.

### S5 Entrypoint

- Modes: `gateway` (default), `worker`, `analytics`, anything else is passed through with `exec "$@"`.
- Env variables read:

| Variable | Default | Use |
| :--- | :--- | :--- |
| `CMS_DATA_DIR` | `/var/cms/shared` | Zone 3 root, database at `$CMS_DATA_DIR/cms.db` |
| `CMS_BASE_DIR` | `/var/cms` | holds `releases/`, `current`, `apps` |
| `CMS_SERVER_JS` | `/var/cms/current/apps/cms/server.js` | `worker` mode script |
| `CMS_WORKER_CMD` | `node apps/cms/server.js` | exported for the gateway (initial workers run with cwd `/var/cms`; deploy workers run in `releases/rev_N`) |
| `DB_DRIVER` | `sqlite` | selects Litestream |
| `LITESTREAM_BUCKET`, `LITESTREAM_ENDPOINT`, `LITESTREAM_ACCESS_KEY_ID`, `LITESTREAM_SECRET_ACCESS_KEY` | none | replica (see `deploy/litestream.yml`) |
| `LITESTREAM_CONFIG` | `/etc/litestream.yml` | config path |
| `ENTRYPOINT_STOP_TIMEOUT` | `20` | seconds to wait for each child on shutdown |
| `<NAME>_FILE` | none | for `PAYLOAD_SECRET`, `GATEWAY_HMAC_SECRET`, `INTERNAL_HMAC_SECRET`, `DATABASE_URL`, `LITESTREAM_ACCESS_KEY_ID`, `LITESTREAM_SECRET_ACCESS_KEY`, `R2_SECRET_ACCESS_KEY`: if `NAME` is unset and the file is readable, `NAME` is read from it |

- Exit codes: `0` clean stop; the gateway's own status when it exits first; `64` unknown mode with no command; `65` configuration error (Litestream bucket set without the other three Litestream values, or an unreadable `_FILE`); `66` `CMS_DATA_DIR` not writable; `70` `litestream restore` failed while a replica exists; `71` Litestream exited unexpectedly while the gateway ran (gateway is stopped first).
- Zone 3 directories created under `$CMS_DATA_DIR`: `data`, `uploads`, `themes`, `plugins`, `telemetry`, `backups`. `$CMS_BASE_DIR/releases` is created too.
- Restore command (exact order of flags, tests grep this substring): `litestream restore -if-replica-exists -if-db-not-exists -config "$LITESTREAM_CONFIG" "$CMS_DATA_DIR/cms.db"`. It is skipped, with one log line, when the driver is not `sqlite` or `LITESTREAM_BUCKET` is empty.
- Seeding: if `$CMS_BASE_DIR/releases/rev_*` does not exist, copy `/app` to `$CMS_BASE_DIR/releases/rev_0` (`cp -a`). `current` = relative symlink `releases/rev_<highest numeric N>`. `apps` = relative symlink `current/apps`. `worker` mode uses `node "$CMS_SERVER_JS"` with `exec`.
- Logs: one line per step on stderr with the prefix `entrypoint:`; never a secret value.

### S6 Ports and URLs

| Item | Value |
| :--- | :--- |
| Gateway HTTP / HTTPS | `80` / `443` (`GATEWAY_HTTP_PORT`, `GATEWAY_HTTPS_PORT`; non-root bind through sysctl `net.ipv4.ip_unprivileged_port_start=0`) |
| Gateway internal listener | `127.0.0.1:8081` (`GATEWAY_INTERNAL_ADDR`): `/internal/deploy`, `/internal/metrics`, `/internal/barrier*` |
| Worker pool A / B (Mode B, gateway supervised) | `3010 .. 3010+N-1` / `3020 .. 3020+N-1`, at most 10 workers per pool, `HOSTNAME=127.0.0.1` |
| Mode A worker | `3000`, `HOSTNAME=0.0.0.0` |
| Health URL | `http://127.0.0.1:80/api/health` (worker: `http://127.0.0.1:<PORT>/api/health`) |
| Metrics URL | `http://127.0.0.1:8081/internal/metrics` |
| Analytics | no listener until V2-M6; the service only mounts telemetry read-only |
| Postgres / PgBouncer / Valkey | `5432` / `6432` / `6379` (internal network only, never published) |

### S7 Compose names

Common: images `${CMS_IMAGE:-sartham/cms-runtime:local}`; required secrets use `${VAR:?...}`; `CMS_ENV=production`; `restart: unless-stopped`; `stop_grace_period: 30s`.

**`deploy/docker-compose.vps.yml`** (Mode B, `name: sartham-vps`)

- Services: `gateway` (command `["gateway"]`), `analytics` (profile `analytics`, command `["analytics"]`).
- Networks: `cms_net`. Volumes (bind mounts): `${CMS_HOST_DIR:-/var/cms}/shared:/var/cms/shared`, `${CMS_HOST_DIR:-/var/cms}/releases:/var/cms/releases`, `./litestream.yml:/etc/litestream.yml:ro`. Analytics: `${CMS_HOST_DIR:-/var/cms}/shared/telemetry:/data/telemetry:ro` only.
- `gateway` env: `CMS_MODE=${CMS_MODE:-visual}`, `CMS_WORKERS=${CMS_WORKERS:-auto}`, `DB_DRIVER=sqlite`, `MODERNC_SQLITE_OFD_LOCK=1`, `CMS_DATA_DIR=/var/cms/shared`, `CMS_WORKER_CMD=node apps/cms/server.js`, `GATEWAY_TLS_MODE=${GATEWAY_TLS_MODE:-direct}`, `TLS_DOMAIN`, `ACME_EMAIL`, `PAYLOAD_SECRET`, `GATEWAY_HMAC_SECRET`, `INTERNAL_HMAC_SECRET` (all `:?`), `LITESTREAM_BUCKET`, `LITESTREAM_ENDPOINT`, `LITESTREAM_ACCESS_KEY_ID`, `LITESTREAM_SECRET_ACCESS_KEY`. `ports: 80:80, 443:443`. `sysctls: net.ipv4.ip_unprivileged_port_start: 0`. `user: "10001:10001"`.

**`deploy/docker-compose.cloud.yml`** (Mode A, `name: sartham-cloud`)

- Services: `gateway`, `cms-worker`, `postgres`, `pgbouncer`, `valkey`, `analytics` (profile `analytics`).
- Networks: `edge` (gateway) and `backend` (all). Volumes (named): `pg_data`, `valkey_data`, `cms_shared`.
- Images: `postgres:17.12-alpine3.24`, `edoburu/pgbouncer:v1.24.1-p1`, `valkey/valkey:8.0.13-alpine3.24`.
- `gateway` env: `CMS_UPSTREAM_URLS=http://cms-worker:3000`, `VALKEY_URL=valkey://valkey:6379`, `R2_PUBLIC_URL`, `DB_DRIVER=postgres`, `DATABASE_URL`, `CMS_MODE`, `GATEWAY_TLS_MODE=${GATEWAY_TLS_MODE:-external}`, `CERTMAGIC_STORAGE=valkey`, the three HMAC/payload secrets.
- `cms-worker`: command `["worker"]`, `deploy.replicas: ${CMS_REPLICAS:-2}`, env `DB_DRIVER=postgres`, `DATABASE_URL=postgres://${POSTGRES_USER:?}:${POSTGRES_PASSWORD:?}@pgbouncer:6432/${POSTGRES_DB:-sartham}`, `STORAGE_DRIVER=r2`, `R2_BUCKET`, `R2_ENDPOINT`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_PUBLIC_URL`, `VALKEY_URL`, `PORT=3000`, `HOSTNAME=0.0.0.0`, `CMS_MODE`, `CMS_DATA_DIR=/var/cms/shared`, secrets. Healthcheck `wget -q -O /dev/null http://127.0.0.1:3000/api/health`.
- `postgres` healthcheck `pg_isready -U ${POSTGRES_USER} -d ${POSTGRES_DB:-sartham}`; `pgbouncer` env `DB_HOST=postgres`, `POOL_MODE=transaction`; `valkey` command `["valkey-server","--save","","--appendonly","no","--maxmemory","256mb","--maxmemory-policy","allkeys-lru"]`, healthcheck `["CMD","valkey-cli","ping"]`.
- `analytics`: same read-only telemetry-only rule (`cms_shared` mounted with `volume.subpath: telemetry`, `read_only: true`, target `/data/telemetry`).

### S8 PM2 and systemd

- PM2 app names `sartham-cms-<i>` (i from 0). Per app: `script: 'apps/cms/server.js'`, `cwd: process.env.CMS_CURRENT_DIR || '/var/cms/current'`, `exec_mode: 'fork'`, `instances: 1`, `kill_timeout: 8000`, `node_args: ['--max-old-space-size=<CMS_WORKER_MEMORY_LIMIT_MB or 512>']`, `autorestart: true`, env `HOSTNAME=127.0.0.1`, `PORT`, `WORKER_INDEX`, `WORKER_TOTAL`, `CMS_DATA_DIR` (default `/var/cms/shared`), `DB_DRIVER` (default `sqlite`), `MODERNC_SQLITE_OFD_LOCK='1'`, `CMS_MODE` (default `visual`). Inputs `CMS_WORKERS`, `WEB_CONCURRENCY`, `CMS_POOL_BASE_PORT` (3010), `CMS_SERVER_JS` (overrides `script`), `CMS_CURRENT_DIR`. PM2 is a bare-metal profile for workers behind a gateway started with `CMS_UPSTREAM_URLS`.
- systemd unit `deploy/systemd/cms.service`: `Description=Sartham CMS gateway`, `After=network-online.target`, `Wants=network-online.target`; `[Service]` `Type=simple`, `User=sartham`, `Group=sartham`, `WorkingDirectory=/var/cms/current`, `Environment=CMS_DATA_DIR=/var/cms/shared`, `Environment=CMS_WORKERS=auto`, `Environment=CMS_ENV=production`, `Environment="CMS_WORKER_CMD=node apps/cms/server.js"`, `EnvironmentFile=-/etc/sartham/cms.env` (secrets live there, never in the unit), `ExecStart=/usr/local/bin/gateway`, `Restart=always`, `RestartSec=2`, `TimeoutStopSec=15`, `KillSignal=SIGTERM`, `NoNewPrivileges=true`, `ProtectSystem=strict`, `ProtectHome=true`, `PrivateTmp=true`, `ReadWritePaths=/var/cms`, `AmbientCapabilities=CAP_NET_BIND_SERVICE`; `[Install]` `WantedBy=multi-user.target`.

### S9 `./cms` and `cms.ps1`

- Commands: `start | stop | status | logs | update | verify`. Global flags: `--mode <vps|cloud>` (default `vps`), `--analytics` (adds `--profile analytics`), `--local`, `--live`, `--help`.
- `--manifest <path>` (default `dist/release/release.json`), `--deploy-url <url>` (default `http://127.0.0.1:8081`), `--health-url <url>` (default `http://127.0.0.1:80/api/health`), `--metrics-url <url>` (default `http://127.0.0.1:8081/internal/metrics`).
- PowerShell mapping: `-Command`, `-Target` (the rev or manifest argument of `update`), `-Mode`, `-Manifest`, `-DeployUrl`, `-HealthUrl`, `-MetricsUrl`, `-Analytics`, `-Local`, `-Live`, `-Help`.
- Compose invocation: `docker compose [--env-file <repo>/.env if present] -p sartham-<mode> -f deploy/docker-compose.<mode>.yml [--profile analytics] <up -d | down | logs -f --tail=200>`. `--local` means "talk to the URLs from the host" (status and update call the URLs directly with `curl` and `node`). Without `--local`, `status` and `update` run inside the running `gateway` container through `docker compose exec -T gateway`, because the internal listener is loopback only. `--live` makes `verify` run the Docker cases of the smoke suite (`RUN_DOCKER_SMOKE=1`).
- `update <rev|manifest.json>`: a path argument is the manifest. A numeric argument is the expected revision and is checked against `.revision` of `--manifest`. Signing uses `node` and the secret from `GATEWAY_HMAC_SECRET` then `DEPLOY_HMAC_SECRET` read from the environment. The request is `POST <deploy-url>/internal/deploy`, header `X-Gateway-HMAC`, `Content-Type: application/json`, body = manifest bytes. Prints the HTTP status and the response `revision` and `mode`, never the secret.
- `verify`: `bash -n` of `cms`, `pnpm tsx scripts/check-theme-licenses.ts` (or `tsx` from `node_modules/.bin` when `pnpm` is absent), then `node --import tsx --test deploy/tests/docker_smoke.test.ts`.
- Exit codes: `0` success or healthy; `1` operation failed (unhealthy, deploy rejected, compose failed); `2` usage error (unknown command or flag, missing argument); `3` HMAC secret missing or blank; `4` manifest unreadable or invalid, revision mismatch, or `update` in cloud mode; `5` prerequisite missing (`docker`, `curl` or `node`).
- Never prints a secret. Distinct from `mycms`.

### S10 CI names

- `deploy/github-workflows/ci.yml`: workflow `CI`; triggers `push`, `pull_request`; jobs `verify` (Node 24.22.1, pnpm 12.25.1: frozen install, `pnpm tsx scripts/check-theme-licenses.ts`, `pnpm lint`, `pnpm typecheck`, `pnpm test`, `node --import tsx --test deploy/tests/*.test.ts`) and `go-tests` (`go-version-file: apps/gateway/go.mod`, `go test -race -count=1 ./...` in `apps/gateway` and `apps/analytics`).
- `deploy/github-workflows/build-release.yml`: workflow `Build Release`; triggers `push` on `main` with `paths-ignore: ['**/*.md', 'docs/**']` and `workflow_dispatch` inputs `migrationMode` (choice, default `none`) and `revision` (optional string); jobs `verify`, `build-package` (needs `verify`), `deploy` (needs `build-package`). `concurrency: { group: build-release, cancel-in-progress: false }`. Revision is `inputs.revision` or `github.run_number`. Outputs of `build-package`: `revision`, `sha256`.
- Secrets: `ARTIFACT_UPLOAD_TOKEN`, `GATEWAY_HMAC_SECRET`, `GATEWAY_DEPLOY_URL`. Variables: `ARTIFACT_UPLOAD_URL` (PUT target prefix), `ARTIFACT_BASE_URL` (public https prefix used for `artifactUrl`).
- Action pins (exact tags checked on 2026-12-03): `actions/checkout@v7.0.1`, `actions/setup-node@v7.2.0`, `pnpm/action-setup@v6.1.1`, `actions/setup-go@v7.1.0`, `actions/upload-artifact@v7.0.2`, `actions/download-artifact@v8.0.2`. `permissions: contents: read`.

### S11 Build script flags

- `deploy/build-standalone.sh`: `--revision <N>` (required), `--migration-mode <none|expand_safe|exclusive_lock>` (default `none`), `--artifact-url <url>` (required unless `--build-image`; with `--build-image` and no URL the placeholder `https://artifacts.example.com/rev_<N>.tar.gz` is used and the output is not deployable), `--out-dir <path>` (default `dist/release`), `--image <tag>` (default `sartham/cms-runtime:rev_<N>`), `--skip-build`, `--skip-license-check`, `--build-image`, `--help`. Steps: license check, `pnpm --filter cms build` (`--experimental-next-config-strip-types` comes from the package script), `pnpm tsx scripts/package-standalone.ts ...`, optional `docker build` (S4 command). Exit `0`, `2` usage, otherwise the failing step's code. Refuses to run when `CMS_DATA_DIR` or the current directory is under `/var/cms`.
- `deploy/build-standalone.ps1`: `-Revision`, `-MigrationMode`, `-ArtifactUrl`, `-OutDir`, `-ImageTag`, `-SkipBuild`, `-SkipLicenseCheck`, `-BuildImage`, same defaults and exit codes.

## Invariants and security

- Fail closed: a leak, an unsafe path, a bad manifest or a blank secret stops packaging or signing, and no partial output remains (temp files are removed in `finally`).
- Constant-time HMAC compare everywhere. Secrets only from env or `_FILE`. No secret in argv, logs, files, Compose files or workflows. Examples use obvious placeholders (`change-me-...`).
- Tar-Slip: entry names are normalized by one function; symlinks and entries are checked before writing; system `tar` extraction in tests proves containment.
- The runtime image runs as UID 10001 with no build tools. `.env*` can only reach the image through the tarball, which the packager strips.
- Shell scripts: `#!/usr/bin/env bash`, `set -euo pipefail`, quoted expansions, no `eval`, no `curl | sh`. Dockerfile: exact tags, `COPY --chown`, no remote `ADD`, `HEALTHCHECK`, non-root numeric `USER`.
- This spec creates nothing under `.github/workflows/`; templates are authored in `/deploy/github-workflows/`. Superseded later: `/.github/workflows/` now holds manual-only (`workflow_dispatch`) copies of `ci.yml` and `build-release.yml` plus `benchmarks.yml`.
- `apps/cms` rules: no `export *` in admin code, no non-literal dynamic `import()`, no variable named `module`, no local `require` helper, `/* turbopackIgnore: true */` on runtime-data path joins. No mocks or fixtures in production code.

## Error handling

- Packager: throws `Error` with a list of violations (no stack of file contents); the CLI maps usage errors to exit 2 and all other failures to 1 and prints only relative paths.
- Queue: `enqueue` never rejects for adapter failures (`failed` result); it rejects only for an invalid revision (non-positive or non-integer).
- Entrypoint: exit codes in S5. Gateway status is propagated.
- `./cms`: exit codes in S9. HTTP status of the deploy call is printed; non-2xx exits 1.

## Test strategy

- Vitest (cms, sdk) for TypeScript library code. `node:test` for `/scripts` and `/deploy/tests`. Static text checks always run. Tool-based checks (`shellcheck`, `hadolint`, `yq`, `systemd-analyze`, `pwsh`, `valkey-server`, `litestream`, `rsync`) run when the binary is found on `PATH` and skip with a clear message otherwise. Tool installs are in "Step 0 tool inventory".
- Real runs (integration agent and gate) use `mktemp -d`, ephemeral loopback ports, a timeout and cleanup, and never touch `/var/cms`, `/etc` or the repo data directory.
- Numeric claims (image under 180 MB, cold boot under 30 s, cutover under 20 ms, L1 under 1 ms p95, worker balance over 1,000 requests) are skipped cases and go to "Deferred". Functional checks (0 `.env`, Zone 2/3 leaks, POSIX paths, Tar-Slip rejection, coalescing `rev_43 + rev_44 -> rev_44`, HMAC parity, non-root `USER`, no build tools in the runtime stage) are normal tests.
- Smoke-suite gates: `RUN_DOCKER_SMOKE=1` (build and inspect), `RUN_DOCKER_RUN=1` (needs a working `docker run`; unavailable in this sandbox), `RUN_BENCHMARKS` (never set here).
- Gate on `main`: requirement 9 and tasks.md "Checkpoint".

## Version overrides

| Item | Plan text | Used | Source |
| :--- | :--- | :--- | :--- |
| Node (CI, runtime image, build machines) | `22+` / `node:22-alpine` | `>=24`, image `node:24.22.1-alpine3.24` (`26.13.0` is also published, but Node 24 is what the gate validates) | `version-overrides.md`, `package.json` engines |
| pnpm | `9.15.x` / `9.15.4` | `12.25.1` | `version-overrides.md` |
| Go (CI, builder) | `1.24+` / `golang:1.24-alpine` | `1.27.4`, image `golang:1.27.4-alpine3.24` | `apps/gateway/go.mod`, `version-overrides.md` |
| Litestream | `v0.5.7` | `v0.5.7` (unchanged, checksums pinned in S4) | plan and steering agree |
| Next.js | `16.4.6` | `16.4.6` | `version-overrides.md` |
| zod | `4.6.7` | `4.6.7` | `version-overrides.md` |
| `tar` devDependency for the packager | add exact-pinned `tar` | none added; `tar` `8.0.2` already belongs to `apps/cms`, but is not resolvable from `/scripts`, so the packager writes tar itself | `locked-files.md` |
| `packages/sdk/package.json` `./deploy/*` export | add it | already present in `exports` | locked file, check only |
| Valkey | `8.0.2-alpine` | `valkey/valkey:8.0.13-alpine3.24` (8.0 line, latest patch) | Docker Hub tag check |
| PostgreSQL | `16.8-alpine` | `postgres:17.12-alpine3.24` | `tech.md` (PostgreSQL 17) |
| PgBouncer | `v1.24.1-p0` | `edoburu/pgbouncer:v1.24.1-p1` | Docker Hub tag check |
| GitHub Actions | unpinned | exact tags in S10 | steering pin rule |

No `package.json`, lockfile, `tsconfig*`, vitest config, `go.mod` or `go.sum` change.

## File ownership

Every file has one owner. A non-owner never edits it. It reports the exact change and the main session dispatches `wt/fix-<task-id>`. The main session never hand-edits task code.

| File | Owner | Rule |
| :--- | :--- | :--- |
| All `package.json`, `pnpm-lock.yaml`, `pnpm-workspace.yaml`, `tsconfig*`, vitest configs, `go.mod`, `go.sum` | nobody | Locked. Plan steps that add a dependency become checks. |
| `packages/sdk/src/deploy/releaseManifest.ts`, `releaseManifest.test.ts`, `packages/sdk/src/index.ts` (one export line) | 6.10.1 | `index.ts`: add one `export * from './deploy/releaseManifest'` line in the existing style, nothing else. |
| `scripts/package-standalone.ts`, `apps/cms/src/lib/deploy/packageStandalone.test.ts` | 6.10.2 | |
| `apps/cms/src/lib/deploy/coalescingQueue.ts`, `deploy.test.ts` | 6.10.3 | |
| `deploy/github-workflows/ci.yml`, `build-release.yml`, `deploy/README.md`, `deploy/tests/workflows.test.ts` | 6.10.4 | `deploy/README.md` is in the blueprint and in OUTPUTS for 6.10.4. |
| `deploy/Dockerfile.runtime`, `deploy/entrypoint.sh`, `deploy/tests/runtime_image.test.ts` | 6.11.1 | |
| `deploy/docker-compose.vps.yml`, `deploy/docker-compose.cloud.yml`, `deploy/tests/compose.test.ts` | 6.11.2 | |
| `deploy/ecosystem.config.cjs`, `deploy/systemd/cms.service`, `deploy/build-standalone.sh`, `deploy/build-standalone.ps1`, `deploy/tests/bare_metal.test.ts` | 6.11.3 | |
| `cms`, `cms.ps1`, `deploy/tests/docker_smoke.test.ts` | 6.11.4 | `cms` is mode `100755`. |
| `deploy/litestream.yml` | `fix-litestream-db-path` | V2-M4 file. Only the `path:` value changes. |
| `apps/cms/tests/deploy_integration.test.ts`, `packages/sdk/tests/deploy_hmac_vectors.json`, `apps/gateway/internal/supervisor/manifest_parity_test.go`, `deploy/tests/cross_checks.test.ts`, `deploy/tests/tool_runs.test.ts` | integration agent | Test files and one golden-vector JSON only. |
| `apps/cms/src/payload-types.ts` | main session | Regenerated by `next build` on `main`, committed unedited if it changes. |
| `apps/gateway/**` (except the parity test above), `packages/cli/**` | nobody | V2-M4 and V2-M1. |
| `docs/**`, root `OUTPUTS.md`, `.github/**`, `.kiro/specs/**` (agents) | nobody / main session | |

Overlap check (done before dispatch, 2026-12-03): the lists above share no path between two owners. `deploy/tests/` has five test files plus two integration files, each owned once. `deploy/` root files each appear once.

## Contract differences

Known before implementation:

- **Packager stages a copy.** The plan copies `public/` and `.next/static/` into `.next/standalone/apps/cms/` in place. The packager copies the standalone tree to a temp staging directory first, so the build output is not mutated.
- **No `tar` dependency.** Plan step "add `tar` devDependency" becomes a hand-written ustar/PAX writer (`node:zlib`). `tar` 8.0.2 is a dependency of `apps/cms` only.
- **`artifactUrl` rule.** OUTPUTS says http or https. `manifest.go` requires https, or http for loopback only. The SDK follows Go. The SDK schema is also strict (unknown keys rejected).
- **Litestream database path.** `deploy/litestream.yml` (V2-M4) says `${CMS_DATA_DIR}/data/cms.db`. `getDbPath()` and the gateway use `${CMS_DATA_DIR}/cms.db`. The plan entrypoint text also says `.../data/cms.db`. This spec uses `cms.db` directly under `CMS_DATA_DIR` and corrects the YAML (task `fix-litestream-db-path`).
- **Restore flags.** `litestream restore -if-replica-exists` alone would overwrite an existing database. The entrypoint adds `-if-db-not-exists`.
- **systemd user.** Task file says `User=sartham`. OUTPUTS and the blueprint say `User=cms`. This spec uses `sartham`, matching the container user.
- **`CERTMAGIC_STORAGE`.** The gateway uses certmagic `FileStorage` under `$CMS_DATA_DIR/certs` and reads no `CERTMAGIC_STORAGE`. The cloud stack passes `GATEWAY_TLS_MODE=external` by default and sets `CERTMAGIC_STORAGE=valkey` as a documented, currently unused setting.
- **Mode A and `/internal/deploy`.** The route is registered only when the gateway supervises workers (no `CMS_UPSTREAM_URLS`). Cloud mode rolls out by replacing the `cms-worker` image, so `./cms update` exits 4 there.
- **Analytics.** `apps/analytics` is a one-shot report CLI today (flags `--telemetry-dir`, `--pattern`, `--top-routes-limit`) with no `--serve`. The `analytics` entrypoint mode runs `/usr/local/bin/analytics "$@"` (default argument `--telemetry-dir /data/telemetry`), and the V2-M6 server will replace it.
- **`/var/cms/current` is not a mount.** The plan lists it as a mount. A symlink cannot be a volume, so the entrypoint recreates it at every boot from `releases/`.
- **Initial worker directory.** The gateway starts its first workers with cwd `/var/cms` (`filepath.Dir(CMS_DATA_DIR)`) and deploy-spawned workers with cwd `releases/rev_N`. One `CMS_WORKER_CMD=node apps/cms/server.js` plus the `/var/cms/apps -> current/apps` link serves both.
- **Test runners.** Plan says Vitest for `deploy/tests`. `/deploy/tests` and `/scripts` are not collected by any Vitest config and cannot resolve `vitest`, so they use `node:test`. `it.skipIf` becomes `{ skip }`.
- **Smoke gating.** Plan has one `RUN_DOCKER_SMOKE` switch. Here `docker build` works but `docker run` does not, so the switch is split into `RUN_DOCKER_SMOKE` and `RUN_DOCKER_RUN`.
- **Signing in `./cms`.** The secret is passed to `node` through the environment, because `openssl dgst -hmac` would put it on argv.

Discovered during implementation:

6.10.1 (merged `8db64e6`):
- `packages/sdk` has no `@types/node`, so `tsc --noEmit` failed on `node:crypto`. Added `packages/sdk/src/deploy/nodeCrypto.d.ts`, a minimal ambient `declare module 'node:crypto'` that nothing imports, so `apps/cms` (which has the real types) never loads it. Both `tsc` runs exit 0.
- `artifactUrl` rejects empty userinfo (`https://@host`) and an empty host (`https:///a`). `createdAt` also accepts fractional seconds and rejects `0001-01-01T00:00:00(.0+)?Z`. `signDeployPayloadWebCrypto` rejects on a blank secret, `verifyDeploySignatureWebCrypto` returns `false`.
- The index re-export puts `node:crypto` on the `@sartham/sdk` index. If `next build` fails on a client import of the index at the gate, move the Node helpers to the subpath only (see tasks.md 1.1 owner notes).
- Golden vector for the integration task: secret `change-me-deploy-secret-0001`, body `{"revision":43}\n`, digest `1df6e6d3b327a6740ecb38ef01a5b29f0f1541cc54d57ec5e78d92bc9661b319`.

Wave B (merged on `main`, 7 branches, self-tests: 6.10.2 35 passed, 6.10.3 16 passed, 6.10.4 8 passed, 6.11.1 38 passed + 1 skipped, 6.11.2 9 passed, 6.11.3 31 passed + 1 skipped, 6.11.4 22 passed + 11 skipped):
- 6.10.2: `--help` prints usage and exits 0 (2 is for usage errors). `public/` is optional, `.next/static` and `apps/cms/server.js` are required. With `failOnZoneLeak: false` Zone leaks are left out of the archive but unsafe entries (escaping or absolute symlinks, hard links, FIFOs, backslash names) still fail. Hard links, devices and FIFOs are detected while copying the source tree. A stale `release.hmac` is deleted when no secret is given. Symlink entries use mode `0755`.
- 6.10.3: `BuildJobRequest = { revision, metadata? }`, `BuildWorkerOutput = { artifactUrl?, sha256?, details? }`. A failed job's `error` is the thrown message.
- 6.10.4: the upload step is `curl --upload-file` (PUT). The Authorization header and `X-Gateway-HMAC` go to curl through `-K -` on stdin. The `deploy` job signs `release.json` itself (the packager is not given a secret, so `release.hmac` is unused in CI). `build-package` computes the `sha256` output with `sha256sum`. The revision is validated as a positive integer.
- 6.11.1: `bash` is installed in both runtime stages (the entrypoint uses `wait -n -p`). The entrypoint honors `GATEWAY_BIN`, `LITESTREAM_BIN`, `NODE_BIN`, `ANALYTICS_BIN` and `APP_DIR` overrides (used by tests). Exit `66` also covers a missing seed bundle. The credential check (exit 65) runs only for `DB_DRIVER=sqlite`. The `analytics-runtime` stage sets `HEALTHCHECK NONE` (no `wget` in bookworm-slim). Litestream is installed as `litestream-verified` then copied to `/usr/local/bin/litestream`. The Litestream 0.5.7 archive has the `litestream` binary at the archive root (checked).
- 6.11.2: `LITESTREAM_*` use `${VAR:-}` so replication is optional. PgBouncer also gets `DB_PORT`, `DB_USER`, `DB_PASSWORD`, `DB_NAME`, `AUTH_TYPE=scram-sha-256` and a `pg_isready` healthcheck against `127.0.0.1:6432` (not yet confirmed that `pg_isready` exists in the edoburu image). Analytics services in both stacks use `CMS_DATA_DIR=/data` and have no healthcheck (no listener). Mode A secrets share the anchor `x-cms-secrets`. Mode A also requires `R2_PUBLIC_URL` and `TLS_DOMAIN` with `:?`.
- 6.11.3: `build-standalone.sh` uses no bash-only syntax (the plan verifies it with `sh -n`). Invalid, zero or negative `CMS_WORKERS` / `WEB_CONCURRENCY` throw `[PM2 CONFIG ERROR]` (worker.ts clamps instead). `CMS_POOL_BASE_PORT` must be at most 65525. `systemd-analyze verify` prints only `Command /usr/local/bin/gateway is not executable` for the real unit, which is expected here; the test checks that this is the only line and that a temp copy with an existing `ExecStart` verifies clean.
- 6.11.4: `cms` and `cms.ps1` read `GATEWAY_HMAC_SECRET` then `DEPLOY_HMAC_SECRET` (S2 lists the reverse order for the TypeScript tools). Check order in `update`: usage 2, cloud 4, tools 5, manifest 4, secret 3. `cms.ps1` is stored LF and checked out CRLF (`.gitattributes`). `RUN_DOCKER_RUN` cases fail with "not implemented" if enabled. The no-build-tools image check uses `docker history`.

Integration (merged, then four fixes): the integration agent (55 cms tests, 288 SDK tests, Go `TestManifestParity*` 46 subtests under `-race`, 22 + 6 node:test cases) ran a real valkey-server with the cloud stack command (PING ok), a real litestream replicate then restore round trip with the entrypoint's flags, and a local-to-local rsync two-pass dry run. Mismatches found and fixed by fix agents:
1. `deploy/entrypoint.sh` `worker` mode ran `node /var/cms/current/apps/cms/server.js`, but a worker container only has `/app` (fix `fix-6.11.1-worker-entry`): an explicit `CMS_SERVER_JS` wins, else `$CMS_BASE_DIR/current/apps/cms/server.js` if it exists, else `$APP_DIR/apps/cms/server.js`, else exit 66. Workers never seed releases.
2. `deploy/systemd/cms.service` never created `/var/cms/apps` (fix `fix-6.11.3-systemd-link`): added `ExecStartPre=/bin/ln -sfn current/apps /var/cms/apps`.
3. `retention: 72h` at replica level is silently ignored by Litestream 0.5.7 (fix `fix-litestream-retention`): `deploy/litestream.yml` now has a top-level `snapshot: { interval: 24h, retention: 72h }`; `packages/cli/tests/ssh_sync.test.ts` was updated for the new structure. The real binary rejects `retention: banana` there.
4. Not fixed, deferred: the Go `ExecRunner` default worker command is `node server.js` (`apps/gateway/internal/supervisor/pool_manager.go:607`), but the monorepo standalone puts `server.js` at `apps/cms/server.js`. It is V1-M5 code outside this milestone. Every V2-M5 file sets `CMS_WORKER_CMD=node apps/cms/server.js`, and the guard test (`cross_checks.test.ts`) was re-scoped to assert that explicit setting (fix `fix-integration-worker-cmd-guard`).
Gate (fix-6.11.4-history-scope): the smoke history check now inspects only the layers above the `NODE_IMAGE` base and also checks for `npm`/`npx`/`corepack`/`yarn` removal. A new filesystem case exports the image with `docker image save`, applies whiteouts and checks paths and ownership. The healthcheck is read from `{{json .Config.Healthcheck}}` (podman does not include it in `{{json .Config}}`). The gate image is 420 MiB, which is logged only (see tasks.md Deferred).
Advisory: there is no `.dockerignore` (not in the blueprint), so the repo root is the build context. Podman reads only the paths named in `COPY`.

fix-litestream-db-path (merged `a200400`):
- `deploy/litestream.yml` now replicates `${CMS_DATA_DIR}/cms.db`. `packages/cli/tests/ssh_sync.test.ts` line 51 was updated to match (13 passed, 1 skipped).
- Open finding, not fixed (V2-M4 `packages/cli`, out of scope): `packages/cli/src/lib/migrationOrchestrator.ts` builds the source and target database path as `<dataDir>/data/cms.db` (default data dir `/var/cms`). The real path is `<CMS_DATA_DIR>/cms.db` with `CMS_DATA_DIR=/var/cms/shared`. Listed under Deferred.

## Step 0 tool inventory

Installed under `<tools-dir>` (outside the repo, listed in `.git/info/exclude`), checksums verified. Full log: `.agents/tasks/task-v2-m5/logs/tools.txt`.

| Tool | Version | Verification | Notes |
| :--- | :--- | :--- | :--- |
| shellcheck | 0.11.0 | aqua via mise, second download matched sha256 (no checksum file published) | |
| hadolint | 2.15.1 | sha256 matches release `checksums.sha256` | |
| yq (mikefarah) | v4.54.3 | sha256 matches release `checksums` | |
| litestream | 0.5.7 | sha256 matches release `checksums.txt` | `litestream version` prints `0.5.7` |
| rsync | 3.5.2 | built from source, sha256 matches the Homebrew formula | `--disable-xxhash --disable-zstd --disable-lz4 --disable-openssl --disable-md2man --disable-idn` |
| pm2 | 7.1.3 | `npm install --prefix <tools-dir>/node` with Node 24 | always set `PM2_HOME=<tools-dir>/pm2home`; never start a daemon, validate by `require()` |
| pwsh | 7.7.0 | sha256 matches the GitHub release digest | env: `DOTNET_SYSTEM_GLOBALIZATION_INVARIANT=1 DOTNET_CLI_HOME=XDG_DATA_HOME=XDG_CONFIG_HOME=XDG_CACHE_HOME=<tools-dir>/pwshhome...` |
| valkey-server | 9.0.6 | system | the stack pins 8.0.13; the settings used load in both |
| systemd-analyze | 252 | system | |
| container runtime | podman 5.2.3 behind `<tools-dir>/bin/docker` | conmon v2.2.1, netavark v2.1.0 (sha256 verified) | `docker build` works (scratch, alpine + `RUN` + `USER`). `docker run` fails (`crun: mount proc: Operation not permitted`). |

PATH for every command and sub-agent: `export PATH=<tools-dir>/bin:<tools-dir>/node/node_modules/.bin:<node24-bin>:$PATH npm_config_verify_deps_before_run=false`.
