---
inclusion: always
---

# Git Workflow

- `main` holds only merged work. Never commit task code directly on `main`. Spec and steering edits under `/.kiro/` may be committed on `main`.
- `/docs/` is git-ignored. Never `git add` anything under `docs/`, even if a plan's commit step lists it.
- Commit messages follow Conventional Commits and use the exact message from the task (`feat(...)`, `test(...)`, `chore(...)`).

## Default: sequential tasks in the Kiro IDE

1. `git switch -c wt/<task-id> main`
2. Implement, verify and commit atomically on that branch.
3. `git switch main` then `git merge --no-ff wt/<task-id>`
4. Check `git merge-base --is-ancestor wt/<task-id> main`, then `git branch -d wt/<task-id>`.
5. Push `main` and the branch only when an `origin` remote exists.

## Parallel tasks (default for `spec run`)

Run independent tasks side by side: up to 15 sub-agents at once, taken from the current wave of the spec's Task Dependency Graph. A task starts only when everything in its `Depends on` line is merged into `main`. Fall back to the sequential flow above for a single task or a strict chain.

**Worktrees are for writing code only.**
- Create each one outside `/home` (small disk): `git worktree add <worktree-dir>/<task-id> -b wt/<task-id> main`. Use `<worktree-dir>` unless the user names another location.
- Never run `pnpm install`, `npm install`, `go mod download` or any other install in a worktree. Never build (`next build`, `go build`, full `tsc`) in one.
- To run a quick test, symlink the existing `node_modules` folders from the main checkout (`/node_modules`, `/apps/*/node_modules`, `/packages/*/node_modules`). A symlink costs no disk. Cross-package imports then resolve to what is already merged on `main`, so a task must rely on contracts, not on unmerged sibling code.
- The main session adds `node_modules` once to `.git/info/exclude` (local only, `.gitignore` stays untouched) so the symlinks are never staged. Stage files by name.
- Delete the worktree and its branch as soon as its merge into `main` is confirmed.
- Before dispatching a wave, check `df -h / /home`. Stop if either has under 500 MB free.

**Contracts come from `OUTPUTS.md`, not from other tasks.** When a task needs a function signature, route or type that another task owns, the sub-agent reads it, read-only, from `/docs/plans/<milestone>/OUTPUTS.md` (and the spec's `design.md` Contracts). It does not wait for or open the other task's code. If the contract is not there, it reports it and stops that task.

**Sub-agents** receive the task text and the contracts it needs, write code and its test file, run only the quick test (see `tech.md`), commit on their branch, and report: changed files, quick-test output, contract differences, deferred items. They never edit `/.kiro/specs/**`.

**Main session (handler).**
- Merges with `--no-ff` as each branch finishes, checks `git merge-base --is-ancestor`, removes the worktree and branch, and checks the task off in `tasks.md`.
- Runs the **batch gate** on `main` after every 10 to 20 merged tasks, at the end of each wave if that comes sooner, and again at the end of the spec. See `tech.md` and `testing.md` (full suites run on GitHub Actions). Tasks that fail the gate are unchecked and fixed on a new `wt/fix-<task-id>` branch.
- Applies reported contract differences to `design.md`, and records deferred items.
