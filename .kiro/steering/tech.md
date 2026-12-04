---
inclusion: always
---

# Tech Stack, Manifests & Commands

## Stack (exact pins, never widen)

> Versions below are superseded by `version-overrides.md`. Use that table where they differ.

- Node `>=24.0.0` (`26.13.0`), pnpm `12.25.1`, TypeScript `7.0.2`, Vitest `5.1.2`, `tsx` `4.23.15`.
- Next.js `16.4.6` (`output: 'standalone'`), Payload `3.94.2`, React `19.3.1`, Tailwind CSS v4, Zod `4.6.7`.
- Go `1.27.4` for `/apps/gateway` (module `github.com/sartham/gateway`) and `/apps/analytics` (module `github.com/sartham/analytics`).
- SQLite WAL and PostgreSQL 17.

## Manifests

The V1 and V2 dependency graph is resolved and the manifests are no longer locked (see `locked-files.md`):

`/.npmrc`, `/package.json`, `/pnpm-lock.yaml`, `/pnpm-workspace.yaml`, `/tsconfig.base.json`, `/apps/cms/{package.json,tsconfig.json,vitest.config.ts}`, `/apps/gateway/{go.mod,go.sum}`, `/apps/analytics/{go.mod,go.sum}`, `/packages/sdk/{package.json,tsconfig.json}`, `/packages/sandbox/{package.json,tsconfig.json,vitest.config.ts}`, `/packages/cli/{package.json,tsconfig.json,vitest.config.ts}`.

- Edit them when a task needs it. Install with `pnpm install --frozen-lockfile`. After a manifest change, regenerate the lockfile with `pnpm install` (or `go mod tidy`) and commit it with the manifest.
- Do not copy from `/docs/prebuiltfiles/` over files that already changed in the repo.
- No `^`, `~` or `@latest` anywhere. Workspace deps use `workspace:*`.

## Verification (two levels)

**Quick test (inside a task or worktree).** One test file for the files the task changed, finishing in about 10 to 30 seconds, with no install and no build.
- TS: `pnpm --filter <cms|@sartham/sdk|@cms/sandbox|@sartham/cli> test <test-path>`, or `pnpm exec tsx --test <file>` for scripts.
- Go: `go test ./<pkg>/... -run <TestName>` only when it runs within the limit.
- Skip typecheck, `next build`, E2E and anything heavy. They belong to the gate.

**Batch gate (main session, on `main`).** The local part follows `testing.md`. Runs after every 10 to 20 merged tasks, at the end of a wave, and at the end of the spec:
1. `pnpm install --frozen-lockfile` if the lockfile or a manifest changed.
2. `tsc --noEmit` for each package the batch touched, and ESLint on the changed files.
3. The targeted tests for every task in the batch.
4. `go test -race ./<pkg>/...` for changed Go packages in `/apps/gateway` or `/apps/analytics`.

Run on GitHub Actions only (manual `workflow_dispatch` workflows in `.github/workflows/`): the full `apps/cms` suite, `next build`, build-based tests, `pnpm check:licenses`, `pnpm check:workspace`, E2E and benchmarks.

## Environment

- The dev machine runs Windows and PowerShell. Plan verify commands are written in bash, so translate them to PowerShell (e.g. `test "$(pnpm -v)" = "12.25.1"` becomes `if ((pnpm -v) -ne '12.25.1') { exit 1 }`).
- Use repo-relative paths that start with `/` in docs and reports. No `file:///` URIs or home paths.
