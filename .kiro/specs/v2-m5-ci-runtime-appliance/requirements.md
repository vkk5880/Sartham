# Requirements Document

## Introduction

V2-M5 moves every production build off the server and ships the runtime as a zero-build appliance.

1. A CI factory builds the CMS off-box, packages the Next.js standalone output into a clean `rev_{N}.tar.gz`, writes a `release.json` manifest, signs it with `X-Gateway-HMAC` and calls the V2-M4 `POST /internal/deploy`. Rapid commits coalesce to the newest revision. The manifest contract lives in `@sartham/sdk` and matches the Go supervisor `manifest.go` byte for byte.
2. A multi-stage runtime image carries only the Go gateway, Node, the pre-built standalone bundle and Litestream v0.5.7. It runs as a non-root user, contains no build tools and restores the SQLite database from its replica on boot.
3. Two Docker Compose stacks (Mode B single VPS with SQLite + Litestream, Mode A cloud with Postgres + PgBouncer + Valkey + R2) and optional bare-metal helpers (PM2, systemd, off-box build scripts) run that image or bundle.
4. A turnkey `./cms` (`cms.ps1`) operator CLI starts, stops, inspects, updates and verifies an appliance, and a smoke suite checks image hygiene and cutover behavior.

Source plan: `/docs/plans/milestone-v2-m5/` (README, OUTPUTS, CHECKPOINT-V2-M5-VERIFICATION and 8 task files: 6.10.1 to 6.10.4, 6.11.1 to 6.11.4). Upstream contracts: the V1-M1, V1-M5 and V2-M4 `OUTPUTS.md` registries and what actually shipped in `/.kiro/specs/v2-m4-live-restore-dual-pool/design.md`. The existing code is the truth where it differs (see design.md "Contract differences").

Out of scope (anti-scope):

- V2-M4: the Go supervisor, `POST /internal/deploy` route, dual-pool swapper, `WriteHoldBarrier`, rollback watchdog and the `litestream.yml` design. V2-M5 only consumes them. One exception: `deploy/litestream.yml` carries a wrong database path (`${CMS_DATA_DIR}/data/cms.db`, the app uses `${CMS_DATA_DIR}/cms.db`). A single-line fix task (`wt/fix-litestream-db-path`) corrects it and nothing else in V2-M4 changes.
- V2-M6: `apps/analytics` internals (DuckDB reader/writer/server, `parquet_sink.go`). V2-M5 only builds the binary (optional target) and mounts the telemetry directory read-only.
- V2-M1: the QuickJS sandbox, `mycms build` and the `packages/cli` scaffold. `./cms` is not `mycms`.
- Creating, editing or pushing anything under `.github/workflows/` as part of this milestone. CI templates were authored in `/deploy/github-workflows/`. (Later work added manual-only live copies under `/.github/workflows/`.)
- Any benchmark run. Image size, cold boot, cutover timing and L1 latency claims are skipped cases (see tasks.md "Deferred").
- Editing `/docs`, the root `/OUTPUTS.md`, any locked file (`package.json`, lockfiles, `tsconfig*`, vitest configs, `go.mod`, `go.sum`), or installing any dependency.
- Running a real container (`docker run`), a real GitHub Actions run, a real S3/R2 bucket or a real host. Only `docker build` is allowed, and only at the gate.

## Requirements

### Requirement 1: SDK ReleaseManifest contract and HMAC helpers (6.10.1)

**User Story:** As a release engineer, I want one typed manifest schema and one signing helper shared by CI, the packager and the CLI, so that TypeScript and the Go supervisor accept and reject exactly the same payloads.

#### Acceptance Criteria
1. THE module `@sartham/sdk/deploy/releaseManifest` (also re-exported from `@sartham/sdk`) SHALL export the symbols listed in design.md "Contracts" (6.10.1).
2. WHEN `ReleaseManifestSchema` parses an object, THE system SHALL accept it only if `revision` is a safe integer of 1 or more, `sha256` matches `^[a-f0-9]{64}$`, `migrationMode` is `none`, `expand_safe` or `exclusive_lock`, `artifactUrl` is an absolute URL with a host and no embedded credentials, and `createdAt` is a calendar-valid UTC ISO-8601 timestamp ending in `Z`.
3. THE schema SHALL accept `https:` for any host and `http:` only for loopback hosts (`localhost`, `127.0.0.0/8`, `::1`), and SHALL reject every other scheme. This matches `validateArtifactURL` in `manifest.go`.
4. THE schema SHALL reject unknown keys (strict object) and the zero timestamp `0001-01-01T00:00:00Z`, matching `DisallowUnknownFields` and `CreatedAt.IsZero()` in Go.
5. WHEN `signDeployPayload(rawBody, secret)` runs, THE system SHALL return the lowercase 64-character hex HMAC-SHA256 of the exact bytes, and SHALL throw on an empty or whitespace-only secret.
6. WHEN `verifyDeploySignature(rawBody, signatureHex, secret)` runs, THE system SHALL compare in constant time (`crypto.timingSafeEqual`) and SHALL return `false` for a 1-byte body change, a wrong secret, an empty or blank secret, a non-hex or wrong-length signature. It SHALL trim the signature and accept upper or lower case hex, as `VerifyDeployHMAC` does.
7. THE WebCrypto variants (`signDeployPayloadWebCrypto`, `verifyDeploySignatureWebCrypto`) SHALL return the same digests as the Node variants for the same inputs.
8. THE module SHALL add no dependency beyond `zod` 4.6.7 and built-ins, and SHALL not edit any `package.json`.

### Requirement 2: Standalone artifact packager (6.10.2)

**User Story:** As a release engineer, I want the build output turned into a secret-free, path-safe tarball and a matching manifest, so that the gateway can unpack and verify it without trusting the build host.

#### Acceptance Criteria
1. THE script `scripts/package-standalone.ts` SHALL export `packageStandaloneRelease`, `scanBundlePurity`, `normalizeTarEntryPath`, `runCli` and the option and result types listed in design.md "Contracts" (6.10.2), and SHALL run as a CLI with the flags listed there.
2. WHEN it runs, THE system SHALL stage a copy of `<cmsRoot>/.next/standalone`, add `<cmsRoot>/public` as `apps/cms/public` and `<cmsRoot>/.next/static` as `apps/cms/.next/static`, scan the staging tree and archive it. It SHALL not modify the build output and SHALL not invoke `next build`, `pnpm install` or `tsc`.
3. WHEN `requireWasm` is true (default), THE system SHALL fail if the staged tree has no `.wasm` file and SHALL keep every `.wasm` file in the archive.
4. THE system SHALL strip every file whose name starts with `.env` (at any depth, including `node_modules`) from the archive and list it in `strippedPaths`.
5. IF the staged tree contains a Zone 2 or Zone 3 path (design.md "Shared data shapes" S3 exclusion table) and `failOnZoneLeak` is true (default), THEN the system SHALL throw an error naming each violation and SHALL write no tarball and no manifest.
6. THE system SHALL reject a symlink whose target leaves the staging root, a hard link, a device or FIFO, a file name containing `\`, a NUL byte, a `..` segment or an absolute path, and SHALL emit only regular files, directories and contained relative symlinks with POSIX `/` separators.
7. THE tarball SHALL be written by a dependency-free writer (`node:zlib` plus a ustar/PAX encoder) because `tar` is not resolvable from `/scripts`. Entries SHALL be sorted, with mtime from `now` (or `createdAt`), uid/gid 0, and long names carried by PAX headers. The Go deployer and the system `tar` SHALL both extract it.
8. THE system SHALL fail closed if the archive exceeds 512 MiB, a file exceeds 128 MiB or the entry count exceeds 200000 (the Go deployer limits).
9. WHEN packaging succeeds, THE system SHALL compute SHA-256 over the emitted `.tar.gz` bytes, write `release.json` (key order `revision`, `sha256`, `migrationMode`, `artifactUrl`, `createdAt`, two-space indent, trailing newline) validated through `ReleaseManifestSchema`, and return the fields of `PackageStandaloneResult`.
10. WHEN an HMAC secret is available (`--hmac-secret`, else `DEPLOY_HMAC_SECRET`, else `GATEWAY_HMAC_SECRET`), THE CLI SHALL also write `release.hmac` (`<64 hex>\n`, HMAC over the exact bytes of `release.json`), and SHALL never print the secret or the digest key.
11. THE script SHALL import the SDK contract through a relative path (`../packages/sdk/src/deploy/releaseManifest`) and SHALL not be imported by anything under `apps/cms/src`, so Next.js never traces it.

### Requirement 3: Coalescing revision queue (6.10.3)

**User Story:** As a release engineer, I want rapid overlapping edits to collapse into one clean build of the newest revision, so that CI never runs parallel build stampedes and never drops the final edit.

#### Acceptance Criteria
1. THE module `@/lib/deploy/coalescingQueue` SHALL export the symbols listed in design.md "Contracts" (6.10.3).
2. THE queue SHALL run at most one `BuildWorkerAdapter.runBuild` at a time.
3. WHEN `rev_42` is building and `rev_43` then `rev_44` are enqueued, THE system SHALL let `rev_42` finish undisturbed, resolve `rev_43` as `{ status: 'coalesced', supersededBy: 44 }`, run exactly one follow-up build for `rev_44` (adapter calls `[42, 44]`) and end `idle`.
4. IF the active build fails or throws, THEN the system SHALL resolve that job as `failed` (never reject the queue) and SHALL still run the pending revision afterwards.
5. WHEN a revision is less than or equal to the active, pending or latest revision, THE system SHALL resolve it as `stale` (or `duplicate`) without regressing `latestRevision`.
6. THE snapshot SHALL report `status`, `activeRevision`, `pendingRevision`, `latestRevision`, `completedCount` and `coalescedCount`, and `waitForIdle()` SHALL resolve only when no build is active or pending.
7. THE module SHALL accept any `BuildWorkerAdapter` (webhook or ephemeral container) through the constructor, hold no database or Payload state, and import nothing from packaging or CI code.

### Requirement 4: CI and release workflow templates (6.10.4)

**User Story:** As a repository owner, I want ready-to-copy CI and release workflows that build off-box and trigger a signed deploy, without pushing anything to `.github/workflows/`.

#### Acceptance Criteria
1. THE files `deploy/github-workflows/ci.yml` and `deploy/github-workflows/build-release.yml` SHALL parse as YAML and use the job, secret and variable names in design.md "Shared data shapes" S10.
2. THE `ci.yml` template SHALL run `pnpm install --frozen-lockfile`, `pnpm tsx scripts/check-theme-licenses.ts`, ESLint, `pnpm typecheck`, `go test -race ./...` in `apps/gateway` and `apps/analytics`, the Vitest suites and the `deploy/tests` static suite.
3. THE `build-release.yml` template SHALL run on `push` to `main` with `paths-ignore` for docs, on `workflow_dispatch` with a `migrationMode` choice input (`none`, `expand_safe`, `exclusive_lock`) and an optional `revision` input, run the license and pin checks, build the CMS, run `scripts/package-standalone.ts`, upload `rev_{N}.tar.gz`, and call `POST <GATEWAY_DEPLOY_URL>/internal/deploy` with the unchanged `release.json` bytes (`--data-binary`) and `X-Gateway-HMAC`.
4. THE templates SHALL use `concurrency` with `cancel-in-progress: false` for the release job, pin every action to an exact version tag, set least-privilege `permissions`, and contain no plaintext secret and no secret on a command line.
5. THE file `deploy/README.md` SHALL explain how to copy the templates into `.github/workflows/`, list the secrets and variables, and state that `/internal/deploy` listens on the gateway loopback address so `GATEWAY_DEPLOY_URL` must reach it through a private route.
6. THE task SHALL create no file under `.github/workflows/`. (Superseded after this spec: `/.github/workflows/` now exists with manual-only copies, and `deploy/tests/workflows.test.ts` asserts those copies equal the templates apart from the removed automatic triggers.)

### Requirement 5: Zero-build runtime image and entrypoint (6.11.1)

**User Story:** As an operator, I want a small non-root image with no build tools that restores its database on boot and shuts down cleanly, so that a replaced server recovers by itself.

#### Acceptance Criteria
1. THE file `deploy/Dockerfile.runtime` SHALL be multi-stage with the stage names, build args, paths and base image tags in design.md "Shared data shapes" S4, and SHALL pass `hadolint`.
2. THE final `runtime` stage SHALL set `USER 10001:10001`, define a `HEALTHCHECK`, use `COPY --chown`, and use no remote `ADD`. It SHALL not copy `.env*` and SHALL not use `COPY . ` or `ADD . `.
3. THE final stage SHALL contain no `pnpm`, `tsc`, `@tailwindcss/cli`, `next build`, `gcc`, Go toolchain, `npm`, `npx`, `corepack` or `yarn`, and SHALL include only the gateway binary, optional analytics binary, Node, Litestream v0.5.7 (checksum verified in a build stage) and the extracted release.
4. THE Dockerfile SHALL consume a pre-built `rev_N.tar.gz` through the required `RELEASE_TARBALL` build arg and SHALL fail the build with a clear message when it is missing.
5. THE file `deploy/entrypoint.sh` SHALL start with `#!/usr/bin/env bash` and `set -euo pipefail`, pass `shellcheck` and `bash -n`, and support the modes, env variables and exit codes in design.md S5.
6. WHEN mode is `gateway`, `DB_DRIVER=sqlite` and `LITESTREAM_BUCKET` is set, THE entrypoint SHALL run `litestream restore -if-replica-exists -if-db-not-exists` for `${CMS_DATA_DIR}/cms.db` before the gateway starts, then run `litestream replicate` beside the gateway. IF the database already exists, THEN it SHALL NOT overwrite it.
7. THE entrypoint SHALL create the Zone 3 directories under `CMS_DATA_DIR`, seed `/var/cms/releases/rev_0` from `/app` when no release exists, and (re)create `/var/cms/current` and `/var/cms/apps` links as in S5.
8. WHEN the container receives SIGTERM or SIGINT, THE entrypoint SHALL signal the gateway first, wait up to `ENTRYPOINT_STOP_TIMEOUT` seconds, then signal Litestream and wait, and SHALL exit with the gateway status.
9. THE entrypoint SHALL read secrets from the environment or from `<NAME>_FILE` paths and SHALL never echo a secret value.

### Requirement 6: Mode B VPS and Mode A cloud Compose stacks (6.11.2)

**User Story:** As an operator, I want one Compose file for a single VPS and one for a scaled cloud cluster, so that the same image runs in both modes with no rebuild.

#### Acceptance Criteria
1. THE files `deploy/docker-compose.vps.yml` and `deploy/docker-compose.cloud.yml` SHALL parse with `yq`, use the service, volume and network names in design.md S7 and contain no real secret (`${VAR:?required}` for every secret).
2. THE VPS stack SHALL set `DB_DRIVER=sqlite`, `MODERNC_SQLITE_OFD_LOCK=1`, `CMS_WORKERS=${CMS_WORKERS:-auto}`, `CMS_DATA_DIR=/var/cms/shared`, mount `shared` and `releases` host directories and `deploy/litestream.yml` read-only at `/etc/litestream.yml`, publish `80` and `443` with the unprivileged-port sysctl, and support `CMS_MODE` `headless`, `studio` and `visual` through the environment only.
3. THE cloud stack SHALL define `gateway`, `cms-worker` (`deploy.replicas: ${CMS_REPLICAS:-2}`, `DB_DRIVER=postgres`, `STORAGE_DRIVER=r2`), `postgres`, `pgbouncer`, `valkey` and an optional `analytics` profile, with `VALKEY_URL` set and Valkey at 8.0 or later (BSD-3-Clause). No Redis image SHALL appear.
4. THE `analytics` service in both stacks SHALL be under `profiles: ["analytics"]` and SHALL mount only the telemetry directory, read-only, and SHALL never mount `cms.db`.
5. EVERY core service SHALL define a `healthcheck` (`/api/health`, `pg_isready`, `valkey-cli ping`).
6. THE Valkey `command` of the cloud stack SHALL start a real `valkey-server` that answers `PING` when run with the same arguments on a loopback port.

### Requirement 7: PM2 cluster, systemd unit and off-box build scripts (6.11.3)

**User Story:** As an operator of a bare-metal host, I want a PM2 config, a hardened systemd unit and build scripts for Linux and Windows build machines, so that I can run or produce releases without Docker.

#### Acceptance Criteria
1. THE file `deploy/ecosystem.config.cjs` SHALL load with `require()` and export `{ apps }` with one fork-mode app per worker named `sartham-cms-<i>`, `PORT` = `CMS_POOL_BASE_PORT + i` (default 3010), `WORKER_INDEX`, `WORKER_TOTAL`, `HOSTNAME=127.0.0.1`, `CMS_DATA_DIR`, `DB_DRIVER`, `MODERNC_SQLITE_OFD_LOCK=1`, `CMS_MODE`, `kill_timeout: 8000` and a `--max-old-space-size` bound, and SHALL run `apps/cms/server.js` directly (never `next start` or `pnpm`).
2. THE worker count SHALL follow `CMS_WORKERS` (`auto` or an integer), then `WEB_CONCURRENCY`, then the `calculateRecommendedWorkers` formula (`min(cpus, max(1, floor((RAM_MB - 256) / 250)))`), clamped to 1..10.
3. THE file `deploy/systemd/cms.service` SHALL pass `systemd-analyze verify` (or report only the missing-binary note), set `User=sartham`, `WorkingDirectory=/var/cms/current`, `Environment=CMS_DATA_DIR=/var/cms/shared`, `Environment=CMS_WORKERS=auto`, `Restart=always`, `TimeoutStopSec=15`, `NoNewPrivileges=true`, and contain no `next build`, `pnpm` or secret.
4. THE files `deploy/build-standalone.sh` and `deploy/build-standalone.ps1` SHALL accept the flags in S11, run the license check, `pnpm --filter cms build` and `scripts/package-standalone.ts` with fail-fast exit codes, optionally run `docker build` of the runtime image, and the shell script SHALL pass `shellcheck` and `bash -n`. The PowerShell script SHALL parse cleanly with the PowerShell parser when `pwsh` is available.
5. THE helpers SHALL never run `next build` or `pnpm` on a production host path (`/var/cms`).

### Requirement 8: Turnkey `./cms` CLI and smoke suite (6.11.4)

**User Story:** As an operator, I want one command to start, inspect, update and verify the appliance, and a test suite that proves the image and cutover behave.

#### Acceptance Criteria
1. THE files `cms` (executable bash) and `cms.ps1` SHALL expose `start | stop | status | logs | update | verify` with the flags, environment and exit codes in S9, and SHALL pass `bash -n`, `shellcheck` and the PowerShell parser.
2. `start`, `stop` and `logs` SHALL wrap `docker compose -p sartham-<mode> -f deploy/docker-compose.<mode>.yml`. `status` SHALL query `/api/health` and `/internal/metrics`.
3. WHEN `update` runs, THE CLI SHALL read the manifest, SHALL fail with exit 4 if `.revision` differs from a numeric `<rev>` argument or if the manifest is invalid, SHALL fail with exit 3 if no HMAC secret is set, SHALL compute `X-Gateway-HMAC` over the exact manifest bytes using `node` with the secret read from the environment (never from argv), and SHALL POST to `/internal/deploy` without recreating containers.
4. THE CLI SHALL never print or log the secret, and SHALL print help and exit 0 for `--help`.
5. IN cloud mode, `update` SHALL exit 4 with an explanation, because `/internal/deploy` exists only when the gateway supervises its own workers.
6. THE file `deploy/tests/docker_smoke.test.ts` SHALL cover CLI argument and signing behavior against a local HTTP listener with a stub `docker` on `PATH` (always runs), image hygiene and build checks (`RUN_DOCKER_SMOKE=1`), run-based cases (`RUN_DOCKER_RUN=1`) and timing claims (skipped, `RUN_BENCHMARKS`). No production code SHALL contain mocks.

### Requirement 9: Cross-task integration and gate (integration, checkpoint)

**User Story:** As a maintainer, I want the real packager, SDK, Go verifier and deploy files proven to agree, so that a release built in CI deploys on a real gateway.

#### Acceptance Criteria
1. THE test `apps/cms/tests/deploy_integration.test.ts` SHALL run the real packager on a synthetic standalone tree and assert tarball contents, `release.json`, fail-closed leaks, SDK validation, system `tar` containment and the rev_43 + rev_44 coalescing result.
2. THE test `apps/gateway/internal/supervisor/manifest_parity_test.go` SHALL verify TypeScript-signed golden vectors with the real `manifest.go` (`VerifyDeployHMAC`, `ParseAndValidateReleaseManifest`, the HTTP handler status codes 401 and 400) under `go test -race`.
3. THE static and tool cross-checks SHALL prove that names, paths, ports and env variables in design.md "Shared data shapes" agree across the Dockerfile, entrypoint, both Compose files, systemd, PM2, `cms`, build scripts and workflows, and that no real-looking secret exists.
4. WHEN the matching tool is installed, THE tests SHALL run shellcheck, hadolint, yq, `systemd-analyze verify`, a real `valkey-server` PING, a real `litestream` replicate then restore round trip to a `file://` replica, and a local-to-local `rsync` two-pass dry run that excludes `cms.db*`. WHEN a tool is absent they SHALL skip with a clear message.
5. THE gate on `main` SHALL pass: typecheck, SDK and targeted cms tests, Go `go vet` and `go test -race`, ESLint on changed files, `check-theme-licenses.ts`, `test-workspace.ts`, `next build` (no new "whole project traced" warnings and `scripts/package-standalone.ts` not traced), a real packager run against the real standalone output, and the container build when the runtime works.
6. THE milestone SHALL change no locked file, create nothing under `.github/`, add no git tag and run no benchmark.
