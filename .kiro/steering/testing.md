---
inclusion: always
---

# Local vs CI Testing Split

- Run locally in Codespaces ONLY:
  - TypeScript typechecks (`tsc --noEmit`)
  - ESLint on changed files
  - Targeted tests for modified files and direct neighbors
  - Changed Go packages (`go test -race ./pkg/...`)
- Do NOT run locally (defer to GitHub Actions):
  - Full 250+ file `apps/cms` Vitest baseline or full-suite gate
  - Next.js build-based tests (`cms_mode.test.ts`, `auth-integration.test.ts`)
  - Full-repo sweeps across untouched packages
