---
inclusion: auto
name: specs
description: How to create a Kiro spec from a milestone plan in /docs/plans and how to execute and track spec tasks. Use when creating, updating or running a spec, or when checking milestone progress.
---

# Specs from Milestone Plans

## Mapping (one milestone becomes one spec)

Create specs one at a time, in dependency order, only when the user asks for a milestone. Do not create all 17 at once.

| Milestone plan folder | Spec folder |
| :--- | :--- |
| `milestone-v1-m1` | `/.kiro/specs/v1-m1-foundation/` |
| `milestone-v1-m2a-base` | `/.kiro/specs/v1-m2a-base/` |
| `milestone-v1-m2b-admin` | `/.kiro/specs/v1-m2b-admin/` |
| `milestone-v1-m2c-host` | `/.kiro/specs/v1-m2c-host/` |
| `milestone-v1-m2d-frontend` | `/.kiro/specs/v1-m2d-frontend/` |
| `milestone-v1-m3` | `/.kiro/specs/v1-m3-core-modules/` |
| `milestone-v1-m4` | `/.kiro/specs/v1-m4-dynamic-schemas/` |
| `milestone-v1-m5` | `/.kiro/specs/v1-m5-gateway/` |
| `milestone-v1-m6` | `/.kiro/specs/v1-m6-setup-wizard/` |
| `milestone-v2-m1` … `milestone-v2-m8` | `/.kiro/specs/v2-m<n>-<short-name>/` |

## Sources to read for a spec

- The milestone's `README.md`, every task file, `OUTPUTS.md` and `CHECKPOINT-*.md`.
- `/docs/prebuiltfiles/directory-blueprint.md` for paths.
- `/docs/prebuiltfiles/FEATURES.md` and `/docs/prebuiltfiles/later-used.md` for items that target this milestone.
- `/docs/M<n>-REVIEW.md` for known review findings on this milestone.

## The three spec files

1. **`requirements.md`**: an introduction, then numbered requirements. Each requirement has a user story and EARS acceptance criteria (`WHEN … THE SYSTEM SHALL …`, `IF … THEN …`). Derive them from each task's objective and invariants. Include anti-scope as explicit out-of-scope notes.
2. **`design.md`**: an overview, the architecture and data flow, the files and components involved, a **Contracts** section restating the milestone `OUTPUTS.md` entries (`Import / Route / Slug`, `In`, `Out`, `Constraint`), invariants and security, error handling, and the testing strategy including the checkpoint gate. Write it concisely in your own words, with no code dumps.
3. **`tasks.md`**: a Kiro checkbox list that keeps the plan's IDs.
   - Each plan workstream is a top-level task (e.g. `- [ ] 1.1 Monorepo scaffold`). Each plan task file is a sub-task (e.g. `- [ ] 1.1.1 Workspace config`).
   - Sub-task bullets list the files, depends-on, failing tests to write, implementation directives, the verify command translated to PowerShell, the commit message, `_Requirements: x.y_` and `_Plan: /docs/plans/<milestone>/<task-file>.md_`.
   - Drop plan Step 4 instructions that say to edit `OUTPUTS.md` or to `git add docs/...`. Contract confirmation happens in `design.md` instead.
   - End the list with the checkpoint task, then a `## Deferred` section.

## Execution and tracking

- Kiro's `tasks.md` checkboxes replace `MASTER-TRACKER.md`. A task is checked once its branch is merged into `main` and its quick test passed. If it later fails the batch gate, the main session unchecks it and fixes it. A spec is signed off only when the final gate passes.
- Before running a sub-task, read its `_Plan:_` file for the full detail. The spec summarises the plan and the plan file stays authoritative. For a contract owned by another task, read `/docs/plans/<milestone>/OUTPUTS.md` instead of that task's code.
- A spec run works in parallel by default. See `git-workflow.md` for worktrees, limits and the batch gate.
- Only the main session edits `/.kiro/specs/**`.
- Deferred or out-of-scope findings go under `## Deferred` in the spec they target. If that spec does not exist yet, record them in the current spec.
