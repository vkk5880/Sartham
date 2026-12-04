---
inclusion: always
---

# Paths and Environment Mapping

The repo moves between machines (dev boxes, VMs, sandboxes, Codespaces, CI). Paths written in plans, prompts, steering or specs must work on any of them.

## Rule

- Every path in docs, specs, reports and briefings is **repo-root-relative** and starts with `/`: `/apps/cms/src/...`, `/packages/sdk/...`, `/docs/plans/...`, `/.kiro/specs/...`. Here `/` means the repo root, not the filesystem root.
- Never write a machine-specific absolute path (a user home directory, a sandbox mount, a drive letter, `file:///`) into a repo file. Never write usernames or host names.
- Locations outside the repo are written only as these placeholders:
  - `<repo root>`: the checkout (`git rev-parse --show-toplevel`).
  - `<tools-dir>`: where host tools are installed (outside the repo).
  - `<worktree-dir>`: where task worktrees are created (outside the repo or under `<repo root>/.worktrees/`).
  - `<node24-bin>`: the bin directory of the Node 24+ install.
  - `<home>`: the user's home directory.
- When a plan, prompt or older file names a machine-specific path, strip the machine prefix and resolve the rest against the current repo root (for example a `.../Sartham/docs/plans/x/OUTPUTS.md` path becomes `/docs/plans/x/OUTPUTS.md`).
- Resolve placeholders on the current host: pick a location that exists and has more than 500 MB free. Scratch dirs and live test databases use `mktemp -d` only.
- PATH exports that reference missing directories are rewritten to the host's real tool locations (detect them with `command -v`). Record the mapping in the milestone's local `logs/tools.txt` (git-ignored), never in a committed file.
- If a host toolchain differs from `version-overrides.md` (for example Go or PostgreSQL), install the pinned version into `<tools-dir>`. Never change the pin to match the host.
