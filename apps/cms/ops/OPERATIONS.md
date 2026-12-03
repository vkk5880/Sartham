# Operations notes

## 1. `CMS_DATA_DIR` must not be a symlink

The setup lockfile code (`apps/cms/src/lib/setup/lockfile.ts`) rejects a `CMS_DATA_DIR` that is itself a symlink. `.installed`, `.installed.lock` and `.setup-token` inside the directory are also opened without following symlinks.

Release-directory deployments often make `/var/cms/shared` a symlink. Resolve it once in the deployment unit and pass the real path:

```bash
# systemd ExecStartPre, entrypoint script, or env file generator
export CMS_DATA_DIR="$(realpath /var/cms/shared)"
```

Pass the same resolved value to the gateway and to every CMS worker, so all processes use the same disk path. A symlink in a parent directory is fine. Only the final path component is checked.

## 2. Existing installs that published a custom schema named `jobs`

`jobs` is a reserved slug, because it collides with Payload's `jobs` collection. A schema that was published with that slug before the reservation can no longer accept writes. Rename it to a free slug (for example `job-postings`). The steps below use `job-postings`.

Take a database backup first (`pg_dump`, or copy the SQLite file with the CMS stopped). Stop the CMS and gateway so nothing writes during the rename.

All statements run in one transaction.

**Both engines, `jsonb` storage (entries live in `custom_entries`):**

```sql
BEGIN;
UPDATE custom_schemas           SET slug = 'job-postings'        WHERE slug = 'jobs';
UPDATE custom_entries           SET schema_slug = 'job-postings' WHERE schema_slug = 'jobs';
UPDATE custom_entry_unique_keys SET schema_slug = 'job-postings' WHERE schema_slug = 'jobs';
COMMIT;
```

**`table` storage (rows live in `ext_jobs`).** Run the statements above, and also rename the table:

```sql
-- SQLite and PostgreSQL both accept this form
ALTER TABLE "ext_jobs" RENAME TO "ext_job_postings";
```

On PostgreSQL, the table's indexes and constraints keep their old `ext_jobs_*` names. This is harmless. Rename them afterwards with `ALTER INDEX ... RENAME TO ...` if you want them to match.

Then:

1. Check `SELECT slug, storage_engine FROM custom_schemas WHERE slug IN ('jobs','job-postings');` shows only `job-postings`.
2. Update any plugin manifest, Puck template (`puck_template_slug`), live-slot token or client code that referred to `jobs`. The REST path changes from `/api/ext/jobs` to `/api/ext/job-postings`.
3. Start the CMS and gateway, then purge the cache (a `version_bump` purge from the admin UI is enough).

## 3. Local SQLite development after `ext_*` tables exist

Drizzle dev push is disabled automatically once any `ext_*` table exists in the local SQLite database (`hasDynamicExtTables` in `apps/cms/src/db/sqlite.ts`). Push would otherwise drop those tables, because it does not know about them.

From then on, change core collections or globals through migrations:

```bash
pnpm --filter cms payload migrate:create <name>
pnpm --filter cms payload migrate
```

Commit the generated files in `apps/cms/migrations/sqlite` and, for PostgreSQL parity, `apps/cms/migrations/postgres`. To go back to push-based development, use a fresh local database with no `ext_*` tables.

## 4. Client IP and rate limiting behind a proxy

`/api/forms/submit` and `/api/setup` key their rate limits on the client address. Without `TRUST_PROXY_HEADERS=true` (and `TRUST_PROXY=true` for `/api/setup`) they ignore `x-forwarded-for`. Behind the gateway or any reverse proxy, every client then falls into one shared bucket, so one noisy client can lock out the rest.

- **Behind the gateway or a reverse proxy that overwrites `x-forwarded-for`:** set `TRUST_PROXY_HEADERS=true` and `TRUST_PROXY=true`. Only do this when the proxy is the sole way to reach the CMS, because the header is otherwise client-controlled.
- **Directly exposed Next server:** leave both unset. The connection address is used when the runtime provides one.
