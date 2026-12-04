---
inclusion: always
---

# Paths and Environment Mapping

The repo moves between machines (Windows dev box, VMs, sandboxes, codespaces). Absolute paths written in plans, prompts, steering or specs may point at a machine that is not the current one.

## Rule

- Every path in docs, specs, reports and briefings is **repo-root-relative** and starts with `/`: `/apps/cms/src/...`, `/packages/sdk/...`, `/docs/plans/...`, `/.kiro/specs/...`. `/` means the repo root, not the filesystem root.
- Never write a machine-specific absolute path (`/home/<user>/Sartham`, `/projects/sandbox/Sartham`, `C:\...`, `file:///`) into a repo file.
- When a plan, prompt or steering file names a machine-specific path, strip the old repo prefix and resolve the rest against the current repo root. Examples:
  - `/docs/plans/x/OUTPUTS.md` -> `<repo root>/docs/plans/x/OUTPUTS.md`
  - `/projects/sandbox/Sartham/.worktrees/<id>` -> `<repo root>/.worktrees/<id>`
- Paths outside the repo (tool installs, worktrees, temp dirs) are resolved for the current host. Use the first location that exists and has more than 500 MB free:
  - Tools: `/projects/sandbox/.tools`, else `/var/tmp/sartham-tools`.
  - Worktrees: `<repo root>/.worktrees/<id>` when a prompt asks for it, else `/var/tmp/sartham-wt/<id>`.
  - Scratch and live databases: `mktemp -d` only.
- PATH exports in prompts that reference missing directories are rewritten to the host's real tool locations (detect them with `command -v`). Record the mapping used in the milestone's `logs/tools.txt`.
- If a toolchain on the host differs from `version-overrides.md` (for example Go or PostgreSQL), install the pinned version into the tools directory above. Never change the pin to match the host.

## Current host (detect, do not assume)

Find the repo root with `git rev-parse --show-toplevel`. Do not hard-code it in repo files.
