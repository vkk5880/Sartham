---
inclusion: always
---

# Coding Standards

Distilled from the repo governance rules (`/docs/prebuiltfiles/AGENTS.md`, `/docs/prebuiltfiles/plan-rules.md`).

## Scope

- Work only on the active spec task. Do not build future tasks or milestones early.
- If you find something that belongs to later work, add it to the `## Deferred` section of the owning spec's `tasks.md` and return to the task.
- Answer status questions directly, without exploring the codebase.
- Plans in `/docs/` are read-only. Never edit, split or rewrite them.

## TDD loop for every task

1. Write the failing tests named in the task.
2. Write production code that satisfies them, following the task's directives.
3. Run the task's **quick test** only (see `tech.md`): one test file, no install, no build, 30 seconds at most. Keep the output as proof.
4. Confirm the exports match the contract in the spec's `design.md` and the milestone `OUTPUTS.md`. If they must differ, record the delta and say so in your report.
5. Commit with the task's conventional commit message.

A task is merged when its quick test passes. A task is **verified** only when the batch gate on `main` (the task's full `Verify:` line, typecheck and the targeted tests for the batch; full suites run on GitHub Actions per `testing.md`) passes. Report which of the two you have.

## Production hygiene

- No mocks, fixtures, dummy records, simulated bypasses or test-only stubs in production code (`/apps/*/src/`, Go `internal/`, handlers, collections, components).
- Mocks and stubs go in `/tests/`, `*.test.ts`, `*.spec.ts`, `*_test.go` or fixture folders. If an upstream contract has not landed yet, stub it there.
- Secrets come from env vars, never from code or logs. Compare HMACs in constant time. Whitelist SQL identifiers. Follow the security invariants each task lists.

## Contracts

- Each spec's `design.md` holds the locked `Import / Route / Slug`, `In:`, `Out:` and `Constraint:` contracts, taken from the milestone `OUTPUTS.md`. Match them exactly.
- When a task needs a contract owned by another milestone that has no spec yet, read it from `/docs/plans/<milestone>/OUTPUTS.md`.
