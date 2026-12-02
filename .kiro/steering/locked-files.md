---
inclusion: always
---

# Locked Files (do not edit without permission)

> Exception: `version-overrides.md` lets the master agent (never sub-agents) change these files, and create missing ones, when a version update requires it.

These files are pre-placed in the repo and are locked. Do not edit, overwrite, regenerate, reformat, rename, move or delete any of them unless the user's prompt specifically names the file and allows the change. Permission given once does not carry over to later prompts or other files.

## The locked set

- `/directory-blueprint.md`
- `/.npmrc`, `/package.json`, `/pnpm-lock.yaml`, `/pnpm-workspace.yaml`, `/tsconfig.base.json`
- `/.gitignore`, `/.gitattributes`
- `/apps/cms/{package.json,tsconfig.json,vitest.config.ts}`
- `/apps/gateway/{go.mod,go.sum}`
- `/apps/analytics/{go.mod,go.sum}`
- `/packages/sdk/{package.json,tsconfig.json}`
- `/packages/sandbox/{package.json,tsconfig.json,vitest.config.ts}`
- `/packages/cli/{package.json,tsconfig.json,vitest.config.ts}`

## Rules

- If a task seems to need a change to one of these files, stop and ask the user. Do not work around it.
- Never run `pnpm add`, `pnpm update`, `go get` or `go mod tidy`. They rewrite locked manifests. Install with `pnpm install --frozen-lockfile`.
- Plan tasks that say to "author", "create" or "update" a locked file become checks: confirm the file exists and matches its source in `/docs/prebuiltfiles/`, then continue without writing it.
- Copying from `/docs/prebuiltfiles/` into the repo is allowed only when the prompt explicitly says to copy, names the files, and only those files are copied.
- If the user grants permission, change only the named file, and say in the report which locked file changed.
