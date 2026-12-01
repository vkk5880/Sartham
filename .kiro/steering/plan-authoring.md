---
inclusion: fileMatch
fileMatchPattern: [".kiro/specs/**/*.md", "docs/**/*.md"]
---

# Spec & Plan Authoring Rules

Distilled from `/docs/prebuiltfiles/plan-rules.md`. These rules apply when writing Kiro spec documents. Files under `/docs/` are read-only unless the user explicitly asks to edit a plan.

## No code dumps

- Never paste implementation code (TS, Go, React or CSS blocks) into specs. Code is written fresh in the codebase and verified by tests.
- Specs hold exact file paths, behavioral rules, plain-English inputs and outputs, scope fences, test assertions and verify commands.
- Short config fragments or one-line signatures are fine inside contracts.

## Task granularity

- Each task should take 5 to 15 minutes and form one testable vertical slice.
- A task touches 2 to 4 files by default (source, test and an optional config or barrel file).
- A task may touch up to 6 to 8 files only when they form one cohesive slice of small files (about 100 lines or fewer each, about 500 lines in total).
- Never bundle unrelated features. Split heavy modules into sequential micro-tasks.

## Every spec task must state

- The files to touch or create, as repo-relative `/` paths.
- Its dependencies (preceding task IDs).
- The objective, plus a short anti-scope listing what is out of bounds.
- Its invariants (security, cache purity, framework caveats).
- The TDD steps: failing assertions, implementation directives, the verify command with its exit criteria, and the commit message.
- `_Requirements: x.y_` traceability.

## Single source of truth

- Each milestone has exactly one spec. Never keep competing task sets.
- Exact API signatures live only in the spec's `design.md` Contracts section. `tasks.md` describes inputs and outputs in plain English.
- When migrating a plan into a spec, every requirement, edge case and invariant must carry over. Check that before marking the spec ready.
