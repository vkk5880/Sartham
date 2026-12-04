---
inclusion: always
---

# Prebuilt Files (unlocked)

All V1 and V2 milestones are implemented, so the prebuilt manifests and config files are no longer locked. Edit them whenever a task needs it.

## Files that used to be locked

- `/directory-blueprint.md`
- `/.npmrc`, `/package.json`, `/pnpm-lock.yaml`, `/pnpm-workspace.yaml`, `/tsconfig.base.json`
- `/.gitignore`, `/.gitattributes`
- `/apps/cms/{package.json,tsconfig.json,vitest.config.ts}`
- `/apps/gateway/{go.mod,go.sum}`, `/apps/analytics/{go.mod,go.sum}`
- `/packages/sdk/{package.json,tsconfig.json}`, `/packages/sandbox/{package.json,tsconfig.json,vitest.config.ts}`, `/packages/cli/{package.json,tsconfig.json,vitest.config.ts}`

## Rules that still apply

- Keep exact pins: no `^`, `~` or `@latest`. Workspace deps use `workspace:*`. Versions follow `version-overrides.md`.
- Change a manifest only for a stated reason, and say in the report which of these files changed and why.
- Do not hand-edit `/pnpm-lock.yaml` or `go.sum`. Regenerate them with `pnpm install` or `go mod tidy` after a manifest change, and commit them together with the manifest.
- Folder changes still follow `structure.md`. Changing `/directory-blueprint.md` needs the user's approval in chat.
- Run `pnpm check:licenses` and `pnpm check:workspace` (on GitHub Actions) after any manifest change.
