# Implementation Plan: V2-M5 Off-Box CI/CD Factory, Zero-Build Runtime Appliance and Multi-Core Turnkey Bundles

Plan files live in `/docs/plans/milestone-v2-m5/`. Each sub-task reads its `_Plan:_` file for full detail. Contracts and shared names come from `design.md` ("Contracts", "Shared data shapes"). File ownership is in `design.md` "File ownership".

Rules for this spec: two waves on `wt/<task-id>` worktrees. Wave A: 6.10.1 and `fix-litestream-db-path` (disjoint files). Wave B (one response): 6.10.2, 6.10.3, 6.10.4, 6.11.1, 6.11.2, 6.11.3, 6.11.4. "Depends on" lines in the plan are contract dependencies only: every agent codes against `design.md`, never against sibling files. Then the integration task, then the gate on `main`. A task self-tests only its own test files, only if they finish in under 30 s, with no `pnpm`, build, install, full suite, Playwright or container build. Allowed direct checks: ESLint on its own files, `node_modules/.bin/tsc --noEmit` for its package, `bash -n`, and the Step 0 tools (shellcheck, hadolint, yq, `systemd-analyze verify`, pm2 config `require()`, `pwsh` parser) on its own files. Plan steps that edit `OUTPUTS.md` or `git add docs/...` are dropped. Plan steps that add or pin a dependency become checks. No benchmark runs (numeric claims are skipped cases, see "Deferred"). Nothing under `.github/workflows/`. Verify commands are the Linux (bash) forms and run on `main` at the gate. Paths are repo-relative.

Tool PATH for every command: `export PATH=/projects/sandbox/.tools/bin:/projects/sandbox/.tools/node/node_modules/.bin:/root/.nvm/versions/node/v24.22.1/bin:$PATH npm_config_verify_deps_before_run=false`.

Self-test commands: cms/sdk Vitest `cd <wt>/apps/cms && timeout 30 node_modules/.bin/vitest run <file>` (same from `<wt>/packages/sdk`); `node:test` files `cd <wt> && timeout 30 node --import tsx --test <file>`.

Dependency graph (contract dependencies): 6.10.1 -> 6.10.2, 6.10.3. 6.10.2 -> 6.10.4, 6.11.1, 6.11.3, 6.11.4. 6.11.1 -> 6.11.2 -> 6.11.4. 6.11.3 -> 6.11.4.

The main session checks a task off after its branch is merged and its self-test passed.

- [x] 1. Off-box CI and packaging (6.10)
  - [x] 1.1 6.10.1 SDK ReleaseManifest contract and HMAC helpers
    - Files: `packages/sdk/src/deploy/releaseManifest.ts`, `packages/sdk/src/deploy/releaseManifest.test.ts`, `packages/sdk/src/index.ts` (one export line)
    - Owner notes: `packages/sdk/package.json` is locked and its `exports` map already has `./deploy/releaseManifest` and `./deploy/*` (check only). Zero new dependencies (`zod` 4.6.7, `node:crypto`, `globalThis.crypto.subtle`). Rules in design.md S1 and S2 (https or loopback http, strict keys, `Z` timestamp, zero time rejected). Build test fixtures through the schema (zod output types make defaulted fields required). Note for the gate: `@sartham/sdk` index is imported by client code, so `node:crypto` in the index re-export may break the Next client bundle. If `next build` fails on it, the fix agent keeps `ReleaseManifestSchema`, types and the WebCrypto helpers on the index and leaves the `node:crypto` helpers on the subpath only.
    - Test: all three modes valid; reject revision 0, negative, 1.5, unsafe int, uppercase or short sha256, unknown mode, `https://user:pass@host/x`, `ftp:`, `http://example.com/x`, `http://127.0.0.1:9/x` accepted, `http://localhost/x` accepted, `http://[::1]/x` accepted, bad month or day timestamp, no `Z`, zero time, unknown key. Sign and verify exact bytes, string and `Uint8Array`; false on 1-byte tamper, wrong secret, empty or blank secret, malformed hex, wrong length; uppercase hex accepted; Node and WebCrypto digests equal; a fixed secret and body produce a fixed known hex.
    - Verify: `cd packages/sdk && node_modules/.bin/vitest run src/deploy/releaseManifest.test.ts && node_modules/.bin/tsc --noEmit`
    - Commit: `feat(sdk): add locked ReleaseManifest schema and HMAC deploy helpers`
    - _Requirements: 1.1, 1.2, 1.3, 1.4, 1.5, 1.6, 1.7, 1.8_
    - _Plan: /docs/plans/milestone-v2-m5/task-6.10-off-box-ci-and-packaging/task-6.10.1-sdk-release-manifest-contract.md_
  - [x] 1.2 6.10.2 3-zone standalone artifact packager
    - Files: `scripts/package-standalone.ts`, `apps/cms/src/lib/deploy/packageStandalone.test.ts`
    - Owner notes: no `tar` import (not resolvable from `/scripts`), no `zod` import (use `../packages/sdk/src/deploy/releaseManifest` by relative path), only `node:*` built-ins. Write the ustar/PAX encoder and gzip with `node:zlib` (deterministic output, see S3). Exclusion table and layout in design.md S3. Never call `next build`, `pnpm` or `tsc`. Never print the secret. Must not be imported from `apps/cms/src` outside the test. The 6.10.1 SDK file does not exist on the branch when 6.10.2 starts only if wave A is not merged. Wave A is merged first, so import the real file.
    - Test: fixture standalone dir (`apps/cms/server.js`, `apps/cms/.next/server/x.js`, a `quickjs.wasm`, `node_modules/pkg/.env.example`), `public/`, `.next/static/`, `.env` and `.env.production` -> tarball has static, public and wasm entries, 0 `.env*` entries, POSIX names, `release.json` valid via the schema and `sha256` equals the archive bytes; the build output directory is unchanged. Zone traps (`data/cms.db`, `data/.installed`, `starters/theme-shop-demo/`, `spikes/spike1/`, root `uploads/`, `cms.db-wal`) fail closed with explicit violations and write no output. `normalizeTarEntryPath` cases (`a\\b`, `./a`, `..`, `/a`, `C:\\x`, NUL). Symlink escaping the root fails; contained symlink kept. Missing wasm fails with `requireWasm`, passes with `--no-require-wasm`. CLI: flags, exit 2 on missing `--revision`, `release.hmac` written only with a secret, secret never in output. Extract with the `tar` package of `apps/cms` and list entries.
    - Verify: `cd apps/cms && node_modules/.bin/vitest run src/lib/deploy/packageStandalone.test.ts`, then `node_modules/.bin/tsx scripts/check-theme-licenses.ts` and `node_modules/.bin/tsc --noEmit` at the gate.
    - Commit: `feat(deploy): implement 3-zone pure standalone tarball and release.json packager`
    - _Requirements: 2.1, 2.2, 2.3, 2.4, 2.5, 2.6, 2.7, 2.8, 2.9, 2.10, 2.11_
    - _Plan: /docs/plans/milestone-v2-m5/task-6.10-off-box-ci-and-packaging/task-6.10.2-standalone-artifact-packager.md_
  - [x] 1.3 6.10.3 Scenario 7 coalescing revision queue
    - Files: `apps/cms/src/lib/deploy/coalescingQueue.ts`, `apps/cms/src/lib/deploy/deploy.test.ts`
    - Owner notes: pure in-process module, no I/O, no Payload, no import of packaging or SDK code. Result and snapshot shapes in design.md 6.10.3. `/* turbopackIgnore */` is not needed (no path joins).
    - Test: `rev_42` paused on a deferred promise, then `rev_43`, `rev_44` -> `rev_42` completes undisturbed, `rev_43` resolves `{ status: 'coalesced', supersededBy: 44 }`, adapter calls `[42, 44]`, snapshot `idle` with `completedCount` 2 and `coalescedCount` 1. `rev_42` throws -> `failed`, `rev_44` still runs. Stale and duplicate revisions do not regress `latestRevision`. Invalid revision rejects. `waitForIdle` resolves only when idle. Swap webhook and ephemeral-container adapter mocks. Never more than one active `runBuild`.
    - Verify: `cd apps/cms && node_modules/.bin/vitest run src/lib/deploy/deploy.test.ts`, then ESLint and `tsc --noEmit` at the gate.
    - Commit: `feat(deploy): implement Scenario 7 coalescing revision queue and BuildWorkerAdapter`
    - _Requirements: 3.1, 3.2, 3.3, 3.4, 3.5, 3.6, 3.7_
    - _Plan: /docs/plans/milestone-v2-m5/task-6.10-off-box-ci-and-packaging/task-6.10.3-coalescing-revision-queue.md_
  - [x] 1.4 6.10.4 CI and release workflow templates
    - Files: `deploy/github-workflows/ci.yml`, `deploy/github-workflows/build-release.yml`, `deploy/README.md`, `deploy/tests/workflows.test.ts`
    - Owner notes: names, triggers, pins and secrets in design.md S10. Never create `.github/`. `node:test` file, parse YAML with `yq -o=json` (skip with a message if `yq` is absent) plus text checks. `--data-binary @release.json` for the deploy call. Secrets only through `env:` and `${{ secrets.* }}`, never inline on a command line. README states the loopback-only deploy endpoint.
    - Test: both files parse; `ci.yml` has `check-theme-licenses.ts`, `typecheck`, `lint`, `go test -race`, `--frozen-lockfile`, jobs `verify` and `go-tests`; `build-release.yml` has `package-standalone.ts`, the three `migrationMode` choices, `paths-ignore`, `cancel-in-progress: false`, `X-Gateway-HMAC`, `/internal/deploy`, `--data-binary`, jobs `verify`, `build-package`, `deploy`; every `uses:` has an exact `vX.Y.Z` tag from S10; no `.github/workflows` directory; no `password`, `token:` literal or `secrets.` outside `env:` or `with:`. `yq` and a text scan both pass.
    - Verify: `node --import tsx --test deploy/tests/workflows.test.ts && test ! -d .github/workflows && yq '.' deploy/github-workflows/ci.yml >/dev/null && yq '.' deploy/github-workflows/build-release.yml >/dev/null`
    - Commit: `chore(ci): add off-box ci and standalone release workflow templates in deploy/github-workflows`
    - _Requirements: 4.1, 4.2, 4.3, 4.4, 4.5, 4.6_
    - _Plan: /docs/plans/milestone-v2-m5/task-6.10-off-box-ci-and-packaging/task-6.10.4-ci-and-release-workflow-templates.md_

- [x] 2. Zero-build runtime appliances (6.11)
  - [x] 2.1 6.11.1 Zero-build Dockerfile and auto-recover entrypoint
    - Files: `deploy/Dockerfile.runtime`, `deploy/entrypoint.sh`, `deploy/tests/runtime_image.test.ts`
    - Owner notes: stages, args, paths, user, healthcheck, env table, exit codes, restore command and seeding in design.md S4 and S5. Context is the repo root with explicit `COPY` paths only (`apps/gateway/`, `apps/analytics/`, `deploy/entrypoint.sh`, `deploy/litestream.yml`, the `RELEASE_TARBALL`). No container build in a worktree. `hadolint`, `shellcheck`, `bash -n` clean (justified `# hadolint ignore=` only). Litestream archive downloaded in `litestream-fetch` and checked with `sha256sum -c`. The entrypoint reads `litestream.yml` only through `-config`.
    - Test (`node:test`, text and tool checks): stage names and order; `USER 10001:10001`; `HEALTHCHECK`; `COPY --chown`; no `ADD http`, no `COPY . `; no `.env` copy; exact tags from S4; final stage has no `pnpm`, `tsc`, `gcc`, `go`, `npm`, `corepack` installs; `RELEASE_TARBALL` required; entrypoint has shebang, `set -euo pipefail`, the exact restore substring `litestream restore -if-replica-exists -if-db-not-exists`, SIGTERM trap ordering (gateway then litestream), exit codes 64/65/66/70/71, `_FILE` support, no `eval`, no `echo` of a secret variable; run the entrypoint in a temp dir with stub `litestream`, `gateway` and `node` on `PATH` for: mode `worker` execs node with `CMS_SERVER_JS`; restore skipped without a bucket; restore runs before the gateway starts; the restore call always carries `-if-db-not-exists` (stub `litestream` records its args) so an existing `cms.db` is never overwritten; missing Litestream credentials exit 65; SIGTERM stops the gateway first and exits with its status. `shellcheck`, `hadolint` when present.
    - Verify: `bash -n deploy/entrypoint.sh && grep -q "USER " deploy/Dockerfile.runtime && grep -q "litestream restore -if-replica-exists" deploy/entrypoint.sh && node --import tsx --test deploy/tests/runtime_image.test.ts`, plus `shellcheck deploy/entrypoint.sh` and `hadolint deploy/Dockerfile.runtime` at the gate.
    - Commit: `chore(deploy): author <180MB zero-build Dockerfile.runtime and auto-recover entrypoint`
    - _Requirements: 5.1, 5.2, 5.3, 5.4, 5.5, 5.6, 5.7, 5.8, 5.9_
    - _Plan: /docs/plans/milestone-v2-m5/task-6.11-zero-build-runtime-appliances/task-6.11.1-zero-build-runtime-dockerfile.md_
  - [x] 2.2 6.11.2 Mode B VPS and Mode A cloud Compose stacks
    - Files: `deploy/docker-compose.vps.yml`, `deploy/docker-compose.cloud.yml`, `deploy/tests/compose.test.ts`
    - Owner notes: service, volume, network, image and env names in design.md S7. Secrets only as `${VAR:?...}`. No Redis. Valkey 8.0 line only. Analytics isolation by telemetry-only read-only mount. `docker compose config` is not available, so use `yq` plus text checks.
    - Test (`node:test`): both files parse with `yq`; VPS has `DB_DRIVER=sqlite`, `MODERNC_SQLITE_OFD_LOCK=1`, `CMS_WORKERS` default `auto`, `CMS_DATA_DIR=/var/cms/shared`, the `litestream.yml` mount `:ro`, ports 80 and 443, the sysctl, `CMS_MODE` from env, analytics under `profiles` with exactly one `:ro` telemetry mount and no `cms.db`; cloud has `gateway`, `cms-worker` (`replicas`, `STORAGE_DRIVER=r2`, `DB_DRIVER=postgres`), `postgres`, `pgbouncer`, `valkey` 8.0, `VALKEY_URL`, `CERTMAGIC_STORAGE`, healthchecks on every core service, no `redis` image; no literal password, token or key anywhere (secret scan on values).
    - Verify: `yq '.' deploy/docker-compose.vps.yml >/dev/null && yq '.' deploy/docker-compose.cloud.yml >/dev/null && node --import tsx --test deploy/tests/compose.test.ts`
    - Commit: `chore(deploy): author Mode B fixed-disk VPS and Mode A cloud Compose stacks`
    - _Requirements: 6.1, 6.2, 6.3, 6.4, 6.5, 6.6_
    - _Plan: /docs/plans/milestone-v2-m5/task-6.11-zero-build-runtime-appliances/task-6.11.2-mode-b-vps-and-mode-a-cloud-compose.md_
  - [x] 2.3 6.11.3 PM2 cluster, systemd unit and build helpers
    - Files: `deploy/ecosystem.config.cjs`, `deploy/systemd/cms.service`, `deploy/build-standalone.sh`, `deploy/build-standalone.ps1`, `deploy/tests/bare_metal.test.ts`
    - Owner notes: names and flags in design.md S8 and S11. The PM2 config is CommonJS with no top-level side effects and is validated by `require()` in a child process with controlled env (never `pm2 start`; always `PM2_HOME=/projects/sandbox/.tools/pm2home` if the `pm2` binary is touched). The shell script follows the shell rules and never runs on `/var/cms`. `pwsh` needs `DOTNET_SYSTEM_GLOBALIZATION_INVARIANT=1 DOTNET_CLI_HOME=XDG_DATA_HOME=XDG_CONFIG_HOME=XDG_CACHE_HOME=/projects/sandbox/.tools/pwshhome/...` (create the directories under that path).
    - Test (`node:test`): `require` the PM2 config with `CMS_WORKERS=3` -> 3 apps, ports 3010..3012, `WORKER_INDEX` 0..2, `WORKER_TOTAL=3`, names `sartham-cms-<i>`, `script` ends with `apps/cms/server.js`, no `next start` or `pnpm`, `kill_timeout` 8000, `MODERNC_SQLITE_OFD_LOCK='1'`; `CMS_WORKERS=auto` clamps to 1..10; invalid value throws a clear error. `cms.service` keys from S8, no `next build`, no `pnpm`, no secret; `systemd-analyze verify` (accept only the missing-binary note, else clean). `build-standalone.sh`: `bash -n`, `shellcheck`, `--help`, exit 2 on missing `--revision`, order of steps (run with stub `pnpm` and `docker` on `PATH` that record args): license check, build, package, optional image; `--skip-build`, `--skip-license-check`, `--build-image` honored; refuses under `/var/cms`. `.ps1`: parser check with `pwsh` when available, parameters present, same step order by text.
    - Verify: `bash -n deploy/build-standalone.sh && node -e "const c=require('./deploy/ecosystem.config.cjs'); if(!Array.isArray(c.apps)||c.apps.length<1) throw new Error('pm2')" && node --import tsx --test deploy/tests/bare_metal.test.ts`, plus `shellcheck deploy/build-standalone.sh` and `systemd-analyze verify` at the gate.
    - Commit: `chore(deploy): add pm2 cluster, systemd unit, and cross-platform standalone build scripts`
    - _Requirements: 7.1, 7.2, 7.3, 7.4, 7.5_
    - _Plan: /docs/plans/milestone-v2-m5/task-6.11-zero-build-runtime-appliances/task-6.11.3-pm2-systemd-and-build-helpers.md_
  - [x] 2.4 6.11.4 Turnkey `./cms` CLI and smoke suite
    - Files: `cms` (mode 100755), `cms.ps1`, `deploy/tests/docker_smoke.test.ts`
    - Owner notes: commands, flags, defaults, exit codes and signing rules in design.md S9. Distinct from `mycms`. Sign with `node` and the secret from the environment, never with `openssl -hmac` and never on argv. `--local` and `--live` meaning as in S9. The test starts a local `node:http` listener on an ephemeral loopback port to receive `POST /internal/deploy` and puts a stub `docker` script on `PATH` to record compose arguments (stubs live in the test only). Docker cases are gated by `RUN_DOCKER_SMOKE` (build and inspect) and `RUN_DOCKER_RUN` (run based); timing numbers are skipped cases gated by `RUN_BENCHMARKS`.
    - Test (`node:test`): `cms --help` exit 0 and lists the six commands; unknown command exit 2; `update` without a secret exit 3; with `GATEWAY_HMAC_SECRET` and a manifest the listener receives header `X-Gateway-HMAC` equal to `HMAC-SHA256(secret, bytes)` computed in the test with `node:crypto`, `Content-Type: application/json`, body bytes identical to the file; revision mismatch exit 4; invalid manifest exit 4; cloud mode `update` exit 4; the secret never appears in stdout, stderr or the recorded `docker` args; `start`, `stop`, `logs` call `docker compose -p sartham-vps -f deploy/docker-compose.vps.yml ...` with `up -d`, `down`, `logs`; `--mode cloud` selects the cloud file; `--analytics` adds `--profile analytics`; `status --local` against a local listener returning 200 exits 0 and returns 1 on 503; missing `docker` exit 5; `bash -n cms`, `shellcheck cms`; `cms.ps1` parser check with `pwsh` when available. Docker-gated: image built from a fixture tarball is under 180 MB (skipped as a number, see Deferred), user is non-root, no `pnpm`, `tsc`, `next`, `gcc` in the image history and filesystem listing, healthcheck defined.
    - Verify: `bash -n cms && node --import tsx --test deploy/tests/docker_smoke.test.ts`, plus `shellcheck cms` at the gate.
    - Commit: `feat(deploy): add turnkey ./cms appliance CLI and zero-build container smoke suite`
    - _Requirements: 8.1, 8.2, 8.3, 8.4, 8.5, 8.6_
    - _Plan: /docs/plans/milestone-v2-m5/task-6.11-zero-build-runtime-appliances/task-6.11.4-turnkey-appliance-cli-and-smoke-suite.md_

- [x] 3. Upstream fix
  - [x] 3.1 fix-litestream-db-path Correct the replicated database path
    - Files: `deploy/litestream.yml` (the `path:` value only)
    - Owner notes: V2-M4 file, changed by a fix agent because the app and gateway use `${CMS_DATA_DIR}/cms.db` (`getDbPath()`, `dbPath()`), so the shipped path replicates a file that never exists. Change `${CMS_DATA_DIR}/data/cms.db` to `${CMS_DATA_DIR}/cms.db`, update the comment if it names the old path, change nothing else. Check `packages/cli/tests/ssh_sync.test.ts` still passes if it reads the file (run only that file, under 30 s, from `packages/cli`).
    - Verify: `yq '.dbs[0].path' deploy/litestream.yml` prints `${CMS_DATA_DIR}/cms.db`.
    - Commit: `fix(deploy): replicate cms.db at the real CMS_DATA_DIR path`

- [x] 4. Cross-task integration
  - [x] 4.1 Integration tests (wt/fix-integration)
    - Files: `apps/cms/tests/deploy_integration.test.ts`, `packages/sdk/tests/deploy_hmac_vectors.json`, `apps/gateway/internal/supervisor/manifest_parity_test.go`, `deploy/tests/cross_checks.test.ts`, `deploy/tests/tool_runs.test.ts`
    - Owner notes: test files and one golden JSON only. Runs after every task and the upstream fix are merged. Real merged code, no stand-ins. It reports mismatches; it does not edit task code. Go test runs under `-race`.
    - Test: see requirement 9.1 to 9.4 and the task prompt (real packager on a synthetic tree, SDK validation, system `tar` containment, rev_43 + rev_44 coalescing, TS and Go HMAC parity vectors and handler status codes 401 and 400, name agreement across all deploy files, YAML parse, shellcheck, hadolint, `systemd-analyze verify`, PM2 `require`, no real-looking secret, `.github/workflows` untouched, real `valkey-server` PING with the cloud command arguments, real `litestream` replicate then restore round trip, `rsync` local two-pass dry run excluding `cms.db*`).
    - Verify: `cd apps/cms && node_modules/.bin/vitest run tests/deploy_integration.test.ts`; `cd apps/gateway && go test -race -count=1 ./internal/supervisor/ -run TestManifestParity`; `node --import tsx --test deploy/tests/cross_checks.test.ts deploy/tests/tool_runs.test.ts`
    - Commit: `test(deploy): add v2-m5 cross-task integration and tool run tests`
    - _Requirements: 9.1, 9.2, 9.3, 9.4_

- [x] 5. Checkpoint V2-M5 (gate on main)
  - [x] 5.1 Gate and sign-off
    - Run on `main` with the Step 0 PATH (Node 24 first), logs under `.agents/tasks/task-v2-m5/logs/`:
      - `cd apps/cms && node_modules/.bin/tsc --noEmit`; `cd packages/sdk && node_modules/.bin/tsc --noEmit`; the root scripts are typechecked through the packager test import.
      - `cd packages/sdk && node_modules/.bin/vitest run`.
      - `cd apps/gateway && gofmt -l . && go vet ./... && go test -race -count=1 ./...`.
      - cms targeted: `src/lib/deploy/packageStandalone.test.ts`, `src/lib/deploy/deploy.test.ts`, `tests/deploy_integration.test.ts`, plus nearby existing tests (`theme_license_guard`, `setup_lockfile`, `payload.config`, `admin_import_boundaries`). `node --import tsx --test deploy/tests/*.test.ts scripts/verify-milestone-v1.test.ts scripts/check-theme-licenses.test.ts`.
      - ESLint on changed `apps/cms` TS files (0 errors, 0 warnings).
      - shellcheck, hadolint, yq and `systemd-analyze verify` on every shipped deploy file; PM2 `require`; `pwsh` parser on both `.ps1` files.
      - `node_modules/.bin/tsx scripts/check-theme-licenses.ts` and `node_modules/.bin/tsx scripts/test-workspace.ts`.
      - Build on `main`: `cd apps/cms && PAYLOAD_SECRET=build-only-secret-0123456789abcdef DB_DRIVER=sqlite CMS_DATA_DIR=$(mktemp -d) node_modules/.bin/next build --experimental-next-config-strip-types` (exit 0, no new "whole project traced" warnings against the baseline of 5 in `postgresSnapshot.ts` and `sqliteSnapshot.ts`; `scripts/package-standalone.ts` not traced).
      - Real packager run against the real `apps/cms/.next/standalone` into a temp output directory: 0 forbidden entries, `.wasm` present if built, POSIX paths, `release.json` sha256 equals the archive, manifest validates with the SDK schema, extraction with system `tar` stays contained, archive size logged.
      - Container build (the runtime works for `docker build`): `docker build -f deploy/Dockerfile.runtime --build-arg RELEASE_TARBALL=<packaged tarball> -t sartham/cms-runtime:gate .` with a 20 minute timeout, then `RUN_DOCKER_SMOKE=1 node --import tsx --test deploy/tests/docker_smoke.test.ts` (functional build and inspect cases). `docker run` cases and numbers are deferred.
    - Evidence section is added here when the gate passes. Commit: `chore(specs): check off V2-M5 tasks with checkpoint evidence`.
    - _Requirements: 9.5, 9.6_

## Checkpoint evidence (main)

Run on `main` (HEAD `997356e`) with the Step 0 PATH (Node 24.22.1 first, `npm_config_verify_deps_before_run=false`, direct `node_modules/.bin/*`, no `pnpm`). Logs in `.agents/tasks/task-v2-m5/logs/` (local, not committed): `tools.txt`, `baseline.txt`, `gate1.txt`, `gate2.txt`, `gate3.txt`, `next-build.txt`, `packager.txt`, `packager-verify.txt`, `docker-build.txt`, `docker-inspect.txt`, `final-gate.txt`.

Merges (merge commits on `main`): spec `c5e351b`; wave A 6.10.1 (`8db64e6`), fix-litestream-db-path (`a200400`); wave B 6.10.2 (`02474cf`), 6.10.3 (`d1f071c`), 6.10.4 (`c4b0d3a`), 6.11.1 (`d63c568`), 6.11.2 (`4851832`), 6.11.3 (`1f1b526`), 6.11.4 (`fab1118`); integration (`f85abe3`); fixes fix-6.11.1-worker-entry (`125fbba`), fix-6.11.3-systemd-link (`3e15dc0`), fix-litestream-retention (`2f68a43`), fix-integration-worker-cmd-guard (`cbda88f`); gate fix fix-6.11.4-history-scope (`997356e`).

Tools: shellcheck 0.11.0, hadolint 2.15.1, yq v4.54.3, litestream 0.5.7, rsync 3.5.2, pm2 7.1.3 (require only), pwsh 7.7.0, valkey-server 9.0.6, systemd-analyze 252, podman 5.2.3 behind a `docker` shim (build and inspect only).

- Typecheck: `tsc --noEmit` exit 0 in `apps/cms`, `packages/sdk` and `packages/cli`. `scripts/package-standalone.ts` is typechecked through the cms test import.
- SDK Vitest: 11 files, 288 passed (includes `releaseManifest.test.ts` 50).
- Go: `gofmt -l .` empty, `go vet ./...` clean, `go test -race -count=1 ./...` all 11 packages ok. `TestManifestParity*`: 46 subtests passed (TS-signed vectors verified by `VerifyDeployHMAC`, `SignDeployHMAC` equal, `ParseAndValidateReleaseManifest` agrees, real `/internal/deploy` handler: TS-packaged and signed tarball 200, bad signature 401, bad sha256 400, 16 invalid manifests 400, blank secret rejected).
- cms Vitest targeted (`packageStandalone` 35, `deploy` 16, `deploy_integration` 55, `theme_license_guard`, `setup_lockfile`, `payload.config`, `admin_import_boundaries`): 7 files, 238 passed.
- `packages/cli` `ssh_sync.test.ts`: 13 passed, 1 skipped.
- node:test `deploy/tests/*.test.ts` + `scripts/check-theme-licenses.test.ts` + `scripts/verify-milestone-v1.test.ts`: 238 tests, 224 passed, 0 failed, 14 skipped (RUN_DOCKER_SMOKE, RUN_DOCKER_RUN, RUN_BENCHMARKS, and the `/var/cms` cwd case).
- Real tool runs (in `tool_runs.test.ts`): valkey-server with the cloud `command` on a random loopback port answered PING and shut down; litestream `databases` lists `${CMS_DATA_DIR}/cms.db`, a replicate then restore round trip to a `file://` replica with the entrypoint's exact restore flags returned identical rows and did not overwrite an existing db, `snapshot.retention` is validated by the binary; rsync two-pass local dry run with the shipped `ZONE3_EXCLUDED_PATTERNS` never listed `cms.db*` or `.env*`.
- ESLint on the 4 changed `apps/cms` TS files: 0 errors, 0 warnings. `check-theme-licenses.ts`: 0 violations. `test-workspace.ts`: all checks passed.
- Static tools: `bash -n` and shellcheck clean on `deploy/entrypoint.sh`, `deploy/build-standalone.sh`, `cms`; hadolint clean on `deploy/Dockerfile.runtime`; yq parses both Compose files, both workflow templates and `litestream.yml`; `systemd-analyze verify` prints only `Command /usr/local/bin/gateway is not executable` (expected on this host; a temp copy with an existing `ExecStart` is clean); `deploy/ecosystem.config.cjs` loads with `require()`; pwsh parser 0 errors on `cms.ps1` and `deploy/build-standalone.ps1`.
- `next build` (`PAYLOAD_SECRET=build-only-secret-0123456789abcdef DB_DRIVER=sqlite CMS_DATA_DIR=<tmp> next build --experimental-next-config-strip-types`): exit 0, 5 "whole project traced" warnings identical to the baseline (`postgresSnapshot.ts:193:23`, `:268:20`, `sqliteSnapshot.ts:110:10`, `:112:21`, `:164:20`). `scripts/package-standalone.ts` is not traced. `payload-types.ts` unchanged. Only `deploy/tests/docker_smoke.test.ts` changed after the build.
- Real packager run against `apps/cms/.next/standalone` (194 MB): `rev_1.tar.gz` 49,446,617 bytes, 6546 entries, 7 `.wasm`, 182 `.next/static` entries, 0 stripped, 7.4 s. `release.json` sha256 equals the archive, validates with `ReleaseManifestSchema`, ends with a newline. 0 entries with `\`, absolute, `..` or `./`; 0 `.env*`; 0 Zone 2/3 entries; system `tar` extraction contained (0 escaping symlinks), `apps/cms/server.js` present.
- Container build: `docker build --no-cache -f deploy/Dockerfile.runtime --build-arg RELEASE_TARBALL=dist/release/rev_1.tar.gz -t sartham/cms-runtime:gate .` exit 0 (1 m 35 s). `User=10001:10001`, healthcheck `wget ... /api/health`. Smoke suite with `RUN_DOCKER_SMOKE=1`: 34 tests, 26 passed, 0 failed, 8 skipped (run and benchmark cases). Filesystem export: no npm, npx, corepack, yarn, pnpm, tsc, gcc, cc, go, `next` CLI, `typescript/bin/tsc`, `@tailwindcss/cli` or `.env*`; node, gateway, litestream, entrypoint, `/app/apps/cms/server.js`, `/etc/litestream.yml` present; `/app`, `/var/cms/shared`, `/var/cms/releases` owned by 10001. Image size logged only: 440,088,274 bytes (420 MiB), see Deferred.
- Locked files: 0 changes (`git diff --name-only 3ab065b..HEAD` has no `package.json`, lockfile, workspace file, `tsconfig*`, vitest config, `go.mod` or `go.sum`). Nothing under `.github/` or `docs/`. No tags. No benchmark run.

Bugs found and fixed:
1. `deploy/litestream.yml` replicated `${CMS_DATA_DIR}/data/cms.db`, a file the app never writes (found while writing the spec). Fixed on `wt/fix-litestream-db-path` with the matching V2-M4 test assertion.
2. `packages/sdk` could not typecheck `node:crypto` (no `@types/node`, locked manifest). Fixed in 6.10.1 with an ambient `nodeCrypto.d.ts`.
3. Integration: cloud `cms-worker` could not find `server.js` (fix-6.11.1-worker-entry); bare-metal systemd never created `/var/cms/apps` (fix-6.11.3-systemd-link); replica-level `retention: 72h` was silently ignored by Litestream 0.5.7 (fix-litestream-retention); the Go default worker command guard was re-scoped to V2-M5 files (fix-integration-worker-cmd-guard).
4. Gate: the smoke suite's history check flagged the Node base image's own build layer and read the healthcheck from a field podman does not fill (fix-6.11.4-history-scope, which also added a filesystem export check).
5. Environment, not code: the podman shim needed a 65536-id user namespace (`chown 10001` failed under a single-id map), `--format docker` (OCI drops `HEALTHCHECK`) and a signature policy for `save`. Recorded in `tools.txt`.

## Deferred

- Runtime image size: the gate image is 420 MiB, over the plan's 180 MB target. Most of it is the 194 MB standalone tree (traced `node_modules`) plus Node and the gateway. Size is a numeric claim and does not gate sign-off. Shrinking it (pruning traced dev-only packages, `--squash`, distroless Node) is follow-up work.
- Image size under 180 MB, cold boot under 30 s, tarball cutover under 20 ms, L1 cache under 1 ms p95 and 1,000-request worker balance: skipped cases, manual GitHub Actions only (`.kiro/steering/benchmarks.md`). Image size is logged at the gate but never gates sign-off.
- `docker run` based smoke cases (non-root `id -u` at runtime, `which pnpm` inside a running container, Mode A and Mode B boot, `CMS_MODE=headless` returning 404 on `/`, live cutover, Layer 2 `<LiveSlot>`): `docker run` fails in this sandbox (`crun: mount proc: Operation not permitted`). They stay behind `RUN_DOCKER_RUN`.
- Real GitHub Actions runs of `ci.yml` and `build-release.yml`, and a real artifact upload and signed deploy against a live gateway.
- Copying the templates into `.github/workflows/` (needs a token with `workflow` scope).
- Benchmark workflow `benchmarks.yml` (separate branch and a pull request through `gh api`, never `main`).
- Live Litestream replication to a real S3 or R2 bucket, and a full replica-to-new-host restore of a production database (the file replica round trip is tested).
- Real SSH between hosts for `rsync` (only a local two-pass dry run is tested).
- Distributed certmagic storage on Valkey or R2 (the gateway only has file storage).
- V2-M6 analytics server (`--serve`) and its container health check.
- Windows PowerShell execution of `cms.ps1` and `build-standalone.ps1` beyond the parser check, and a real Windows run.
- Go `ExecRunner` default worker command `node server.js` (`apps/gateway/internal/supervisor/pool_manager.go`) does not match the standalone layout (`apps/cms/server.js`). V1-M5 code, not changed here. V2-M5 files always set `CMS_WORKER_CMD`.
- `migrate-server` (V2-M4, `packages/cli/src/lib/migrationOrchestrator.ts`) assumes the database at `<dataDir>/data/cms.db` with default data dir `/var/cms`. The real path is `/var/cms/shared/cms.db`. Needs a V2-M4 follow-up (not changed here).
- Mode A `./cms update` through `/internal/deploy` (cloud rolls out by replacing the `cms-worker` image).
