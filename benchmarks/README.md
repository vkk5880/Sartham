# CMS vs WordPress benchmark harness

Files: `scripts/manage-stack.sh` (stack lifecycle), `configs/nginx-sartham.conf.tpl` (Nginx front for Sartham), `k6/cms-suite.js` (workloads), `results/latest/` (output, summaries only).

## Policy

Do not run this locally or in a parallel worker phase. Full runs happen only through the manual `workflow_dispatch` workflow `.github/workflows/benchmarks.yml` on an idle host. No secrets are stored here; `manage-stack.sh` generates a per-run secret.

## Stacks

`scripts/manage-stack.sh start <sartham-sqlite|sartham-postgres|wordpress-mariadb> [0|1]`, then `stop` or `status`. The last argument is `edge_mode`: `1` puts the Go gateway in front of the workers, `0` uses Nginx only. The WordPress lane is provisioned by the workflow from its own templates.

Required env: `RELEASE_DIR` (extracted standalone release), `DATABASE_URL` (PostgreSQL lane), `GATEWAY_BIN` (when `edge_mode=1`). `stop` signals only the PIDs recorded under its own runtime directory, never `pkill`.

## Multi-core worker topology

- `CMS_WORKERS` defaults to `min(12, max(4, nproc - 4))`, leaving headroom for PostgreSQL, Nginx, the gateway and k6.
- Workers listen on `13010 .. 13010+N-1` and receive `WORKER_INDEX` and `WORKER_TOTAL`.
- `DB_POOL_MAX = 180 / CMS_WORKERS` and the script refuses to start unless `CMS_WORKERS * DB_POOL_MAX <= DB_MAX_TOTAL_CONNECTIONS` (default 240, matching PostgreSQL `max_connections`).
- PostgreSQL: reads and writes are balanced across all N workers (`least_conn`, `keepalive 256`).
- SQLite: writes go only to worker 0. Reads go to workers `1..N-1`, with worker 0 as `backup`, so write bursts do not block read event loops.
- Readiness checks run in parallel.

## Equal-treatment controls

Same 500 published articles, slugs, taxonomies and search terms on every stack. One stack at a time on `127.0.0.1:18080`, durable storage, the same k6 version and the same request mix (80% HTML, 15% list API, 5% search). Both lanes use multi-core workers (Node workers vs PHP-FPM children).

| Request | Sartham | WordPress |
| --- | --- | --- |
| HTML | `/`, `/blog/<slug>` | same paths |
| List API | `/api/posts?limit=10` | `/wp-json/wp/v2/posts?per_page=10` |
| Search | `/api/search?q=<term>&limit=10` (accepts `docs` or `results` array) | `/?s=<term>` |

## Workloads

`MODEL=open` (default) uses a `ramping-arrival-rate` executor driven by `RATE`, which exposes queueing and coordinated-omission effects. `MODEL=closed` uses `ramping-vus` driven by `VUS`. Also `TARGET`, `BASE_URL`, `DURATION`, `SLUGS`, `TERMS`.

```
k6 run -e TARGET=sartham -e MODEL=open -e RATE=400 k6/cms-suite.js
```

## Background

Rationale and baseline numbers: `/docs/plans/2026-12-01-cms-vs-wordpress-bottleneck-audit.md` (local-only, git-ignored).
