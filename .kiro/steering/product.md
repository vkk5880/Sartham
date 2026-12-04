---
inclusion: always
---

# Product: Sartham

Sartham is a self-hosted CMS and commerce engine, built from scratch in this repo against plans that are already written.

- `/apps/gateway` (Go): edge reverse proxy. It serves cached HTML from RAM, fills live values (LiveSlots) into the stream, and supervises CMS workers.
- `/apps/cms` (Next.js 16 + Payload 3): admin control plane, theme host and public renderer.
- `/apps/analytics` (Go + DuckDB): telemetry stored as Parquet shards.
- `/packages/sdk` (`@sartham/sdk`), `/packages/sandbox` (`@cms/sandbox`), `/packages/cli` (`@sartham/cli`, the `mycms` CLI).
- Storage runs on SQLite WAL (Mode B, single box) or PostgreSQL 17 (Mode A, scaled).

## Where the plans live

The source plans are local-only in `/docs/` (git-ignored) and are **read-only**:

- `/docs/plans/milestone-*/`: 17 milestones (V1-M1, V1-M2A/B/C/D, V1-M3 to V1-M6, V2-M1 to V2-M8), each with `README.md`, `OUTPUTS.md` (locked API contracts), task files and a checkpoint runbook.
- `/docs/prebuiltfiles/`: the governance rules the steering here is based on, the directory blueprint, the feature log and the original dependency manifests (no longer locked).

Each milestone is turned into one Kiro spec under `/.kiro/specs/`, one at a time. The Kiro specs are the working source of truth for implementation and progress. See the `specs` steering.

Plan docs use wording like "Implemented & Verified" and "on disk" to describe the target state the contracts were reconciled against. Nothing is implemented in this repo until its spec task is checked off.
