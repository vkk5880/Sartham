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

## Optional: parallel tasks

Use this only when the user asks for parallel execution.

- Give each task its own worktree outside the repo: `git worktree add ../sartham-wt/<task-id> -b wt/<task-id> main`, then run `pnpm install --frozen-lockfile` inside it.
- The main session dispatches one sub-agent per worktree. It passes the spec task text and the relevant `design.md` contracts as context, because worktrees do not contain `/docs/`.
- Sub-agents never edit `/.kiro/specs/**`. They report changed files, verify output, contract deltas and deferred items back to the main session.
- Streaming merge: once 2 worktrees finish, merge both with `--no-ff`, then merge each later one as it finishes. After each merge, the main session checks off the task in `tasks.md` and applies any reported deltas.
- Remove a worktree and its branch only after its merge into `main` is confirmed.
