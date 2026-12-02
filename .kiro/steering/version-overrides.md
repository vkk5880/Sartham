---
inclusion: always
---

# Version Overrides (global, highest precedence for versions)

The table below is the target version set. It replaces every older version pin found in `/docs/plans/**`, `/docs/prebuiltfiles/**`, other steering files (including `tech.md`) and existing specs.

## Precedence

- For any package or toolchain version, this file wins over `tech.md`, `locked-files.md`, `structure.md`, the plans in `/docs/` and any `design.md` or `tasks.md`.
- Everything else in those files still applies. Only versions are overridden.
- If a plan or spec names an older version, use the target version from this table and do not ask.

## Docs stay untouched

- `/docs/` remains read-only and git-ignored. Do not edit plan files to update versions.
- When creating or updating a spec (`requirements.md`, `design.md`, `tasks.md`) or any repo file, write the target version from this table, never the old one from the plan.
- Record each substitution in the spec's `design.md` under a `## Version overrides` heading (old version, new version) so the difference from the plan is visible.

## Who may apply version changes

- Only the master agent (the main session / handler) may apply version changes. Sub-agents and worktree tasks must never edit manifests, lockfiles or toolchain files. If a sub-agent task needs a version change, it reports it and stops.
- For a version update, the master agent may edit or create any file the update requires, including files listed in `locked-files.md` (`/package.json`, `/pnpm-lock.yaml`, `/pnpm-workspace.yaml`, `/tsconfig.base.json`, `/.npmrc`, per-package `package.json`, `tsconfig.json`, `vitest.config.ts`, `go.mod`, `go.sum`) and files that do not exist yet.
- This permission covers version-driven changes only (pins, engines, `packageManager`, `go` directive, lockfile regeneration, config changes forced by a new major version). Do not use it for other edits to locked files.
- Still follow `structure.md`: create no folders outside the blueprint.
- Regenerating a lockfile or `go.sum` is allowed for this purpose, using `pnpm install` or `go mod tidy` run by the master agent. Report in the final message which locked files changed and why.
- Commit version changes on their own branch or commit with a `chore(deps): ...` message. Never `git add` anything under `docs/`.

## Pin rules

- Exact pins only: no `^`, `~` or `@latest`. Workspace deps use `workspace:*`.
- If a target version does not exist on the registry or breaks install or tests, stop and report it. Do not substitute another version silently.

## Target versions

Held-back pins (user decision):

- `@lhci/cli` stays at `0.15.1`. Version `0.16.1` pulls in Lighthouse 13, which adds `sentry@0.50.0` (`FSL-1.1-Apache-2.0`) and `argparse@3.0.4` (`PSF-2.0`), and both fail `pnpm check:licenses`. Do not weaken the license guard or its tests to allow `0.16.1`.


| Package / Toolchain | Target Version |
| --- | --- |
| `node` | `>=24.0.0` (`26.13.0`) |
| `pnpm` | `12.25.1` |
| `go` | `1.27.4` |
| `typescript` | `7.0.2` |
| `tsx` | `4.23.15` |
| `esbuild` | `0.28.2` |
| `glob` | `15.0.0` |
| `next` | `16.4.6` |
| `react` | `19.3.1` |
| `react-dom` | `19.3.1` |
| `payload` | `3.94.2` |
| `@payloadcms/next` | `3.94.2` |
| `@payloadcms/ui` | `3.94.2` |
| `@payloadcms/db-sqlite` | `3.94.2` |
| `@payloadcms/db-postgres` | `3.94.2` |
| `@payloadcms/richtext-lexical` | `3.94.2` |
| `@payloadcms/live-preview-react` | `3.94.2` |
| `@payloadcms/plugin-form-builder` | `3.94.2` |
| `@payloadcms/plugin-mcp` | `3.94.2` |
| `@payloadcms/plugin-redirects` | `3.94.2` |
| `@payloadcms/plugin-seo` | `3.94.2` |
| `@delmaredigital/payload-puck` | `0.12.4` |
| `@puckeditor/core` | `0.24.0` |
| `payload-inline-visual-editor` | `1.0.1` |
| `@payload-inline-visual-editor/react` | `1.0.1` |
| `tailwindcss` | `4.3.5` |
| `@tailwindcss/postcss` | `4.3.5` |
| `@tailwindcss/cli` | `4.3.5` |
| `@base-ui/react` | `1.9.0` |
| `lucide-react` | `1.86.0` |
| `tw-animate-css` | `1.4.0` |
| `class-variance-authority` | `0.7.1` |
| `clsx` | `2.1.1` |
| `tailwind-merge` | `3.7.2` |
| `zod` | `4.6.7` |
| `@mastra/core` | `1.86.0` |
| `sharp` | `0.35.6` |
| `@aws-sdk/client-s3` | `3.1183.0` |
| `@aws-sdk/lib-storage` | `3.1183.0` |
| `nodemailer` | `10.6.2` |
| `resend` | `6.41.0` |
| `@getbrevo/brevo` | `6.2.0` |
| `archiver` | `8.0.0` |
| `tar` | `8.0.2` |
| `sax` | `1.6.1` |
| `quickjs-emscripten` | `0.32.0` |
| `vitest` | `5.1.2` |
| `@testing-library/react` | `16.3.3` |
| `jsdom` | `31.0.1` |
| `@playwright/test` | `1.65.1` |
| `@axe-core/playwright` | `4.14.1` |
| `@lhci/cli` | `0.15.1` (held back, see note) |
| `eslint` | `9.39.5` |
| `eslint-config-next` | `16.4.6` |
| `@types/node` | `26.6.11` |
| `@types/react` | `19.3.3` |
| `@types/react-dom` | `19.3.0` |
| `@types/archiver` | `8.0.0` |
| `@types/nodemailer` | `8.0.2` |
| `@types/sax` | `1.2.7` |
| `github.com/caddyserver/certmagic` | `v0.25.6` |
| `github.com/go-chi/chi/v5` | `v5.5.0` |
| `github.com/golang-jwt/jwt/v5` | `v5.3.1` |
| `github.com/jackc/pgx/v5` | `v5.13.0` |
| `github.com/maypok86/otter/v2` | `v2.4.0` |
| `github.com/prometheus/client_golang` | `v1.25.0` |
| `github.com/valkey-io/valkey-go` | `v1.0.80` |
| `go.uber.org/zap` | `v1.28.0` |
| `golang.org/x/net` | `v0.63.0` |
| `golang.org/x/sys` | `v0.50.0` |
| `modernc.org/sqlite` | `v1.62.0` |
| `github.com/duckdb/duckdb-go/v2` | `v2.20001.0` |
