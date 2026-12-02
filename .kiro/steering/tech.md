---
inclusion: always
---

# Tech Stack, Locked Manifests & Commands

## Stack (exact pins, never widen)

> Versions below are superseded by `version-overrides.md`. Use that table where they differ.

- Node `>=24.0.0` (`26.13.0`), pnpm `12.25.1`, TypeScript `7.0.2`, Vitest `5.1.2`, `tsx` `4.23.15`.
- Next.js `16.4.6` (`output: 'standalone'`), Payload `3.94.2`, React `19.3.1`, Tailwind CSS v4, Zod `4.6.7`.
- Go `1.27.4` for `/apps/gateway` (module `github.com/sartham/gateway`) and `/apps/analytics` (module `github.com/sartham/analytics`).
- SQLite WAL and PostgreSQL 17.

## Locked manifests

The full V1+V2 dependency graph is pre-resolved. These files are never hand-written, regenerated, upgraded or downgraded:

`/.npmrc`, `/package.json`, `/pnpm-lock.yaml`, `/pnpm-workspace.yaml`, `/tsconfig.base.json`, `/apps/cms/{package.json,tsconfig.json,vitest.config.ts}`, `/apps/gateway/{go.mod,go.sum}`, `/apps/analytics/{go.mod,go.sum}`, `/packages/sdk/{package.json,tsconfig.json}`, `/packages/sandbox/{package.json,tsconfig.json,vitest.config.ts}`, `/packages/cli/{package.json,tsconfig.json,vitest.config.ts}`.

- All of these files are already in the repo, copied byte-for-byte from `/docs/prebuiltfiles/`. They are locked: see `locked-files.md`. Change one only when the user's prompt names the file and allows it.
- Copy from `/docs/prebuiltfiles/` only when the prompt explicitly says to, and only the files it names.
- Never run `pnpm add`, `pnpm update`, `go get` or `go mod tidy`. Install with `pnpm install --frozen-lockfile`.
- No `^`, `~` or `@latest` anywhere. Workspace deps use `workspace:*`.

## Verification (two levels)

**Quick test (inside a task or worktree).** One test file for the files the task changed, finishing in about 10 to 30 seconds, with no install and no build.
- TS: `pnpm --filter <cms|@sartham/sdk|@cms/sandbox|@sartham/cli> test <test-path>`, or `pnpm exec tsx --test <file>` for scripts.
- Go: `go test ./<pkg>/... -run <TestName>` only when it runs within the limit.
- Skip typecheck, `next build`, E2E and anything heavy. They belong to the gate.

**Batch gate (main session, on `main`).** Runs after every 10 to 20 merged tasks, at the end of a wave, and at the end of the spec:
1. `pnpm install --frozen-lockfile` if the lockfile or a manifest changed.
2. `pnpm --filter <pkg> typecheck` for each package the batch touched.
3. The targeted tests for every task in the batch, plus the tasks' full `Verify:` lines.
4. `go test ./<pkg>/...` in `/apps/gateway` or `/apps/analytics` if Go code changed.
5. `pnpm check:licenses` and `pnpm check:workspace`.

Run full suites, `next build` or E2E only when the task is a checkpoint, build or E2E gate.

## Environment

- The dev machine runs Windows and PowerShell. Plan verify commands are written in bash, so translate them to PowerShell (e.g. `test "$(pnpm -v)" = "12.25.1"` becomes `if ((pnpm -v) -ne '12.25.1') { exit 1 }`).
- Use repo-relative paths that start with `/` in docs and reports. No `file:///` URIs or home paths.
