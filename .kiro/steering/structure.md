---
inclusion: always
---

# Project Structure (locked)

The directory structure is locked to the blueprint below. Every plan and spec task must follow it.

- Before creating any file or folder, check that its path exists in the blueprint.
- Never create, rename, move or delete a folder that is not in the blueprint. If a task needs one, stop and ask the user for explicit permission first.
- Only change `/directory-blueprint.md` itself when the user explicitly approves it in chat.
- Production code never contains mocks, fixtures or test stubs. Those go in test locations (`tests/`, `*.test.ts`, `*.spec.ts`, `*_test.go`).

#[[file:directory-blueprint.md]]
