# Design: Audit Fixes

## Overview

Each fix is a small, file-scoped change that follows existing patterns. To avoid merge conflicts, no sub-agent edits `/apps/cms/src/payload.config.ts`. Agents export a factory (for example `registerAiBatchJobHandler`, `bootTrustedPlugins`, `mcpPluginConfig`) and the main session wires all of them into `payload.config.ts` (`onInit`, `plugins`, `defaultDepth`) in one commit.

## File ownership (no overlap between tasks)

| Task | Files |
| :--- | :--- |
| A1 redirects | `/apps/cms/src/lib/redirects/resolveRedirect.ts` (+test), `/apps/cms/src/app/(frontend)/[...slug]/page.tsx` |
| A2 plugins | `/apps/cms/src/lib/plugins/bootPlugins.ts`, `/apps/cms/src/hooks/pluginDispatch.ts`, hook arrays in Posts/Pages/CustomEntries, `/apps/cms/src/app/api/ext/[...slug]/route.ts` |
| A3 AI | `/apps/cms/src/globals/AISettings.ts`, `/apps/cms/src/mastra/aiBatchJob.ts`, `/apps/cms/src/lib/ai/mcpPlugin.ts`, `/apps/cms/src/app/(payload)/api/mcp/route.ts` |
| A4 telemetry (CMS) | `/apps/cms/src/lib/admin/telemetryClient.ts` |
| A4 telemetry (Go) + A7 env | `/apps/gateway/internal/gateway/app.go` (+ tests) |
| A5 benchmarks | `/benchmarks/**` |
| A6 perf | `/apps/cms/src/collections/Posts.ts` (versions, defaultPopulate only), `/apps/cms/src/collections/Users.ts` |
| A8/A9 small CMS | `/apps/cms/src/features/seo/{sitemap,pipeline,plugin}.ts`, `/apps/cms/src/proxy.ts` |
| Main session | `/apps/cms/src/payload.config.ts` |

## Contracts

- `resolveRedirect(path, payload?) -> { to: string; statusCode: 301 | 302 } | null`; `performConfiguredRedirectIfFound(path)` calls Next `redirect`/`permanentRedirect`. Import: `@/lib/redirects/resolveRedirect`. Matches `/directory-blueprint.md`.
- Plugin dispatch uses the existing `dispatchPluginHook` from `@/lib/plugins/consentGate`.
- Gateway telemetry uses the existing `telemetry.EdgeTelemetryEvent` shape. No wire change.

## Invariants and security

- Redirect targets are validated; open redirects through `//host` or `javascript:` are rejected.
- Plugin dispatch errors never fail the host write; capability checks stay in `consentGate`.
- Worker env forwarding is an allowlist; only listed names are copied, and only when non-empty. Secrets are never logged.
- No mocks in production code. Tests go in `*.test.ts` and `*_test.go`.

## Testing strategy

Per the user's instruction, sub-agents write code and tests in worktrees and do not run anything. The main session merges, then runs targeted Vitest files, `tsc --noEmit` for `apps/cms` and `go test -race ./internal/gateway/...` on `main` only. No build, no full suite, no benchmarks.

## Version overrides

None.
