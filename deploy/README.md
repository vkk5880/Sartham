# Deploy

## GitHub Actions templates

`deploy/github-workflows/` holds the two workflow templates. Manual-only copies of both are active in `.github/workflows/`: they have no `push` or `pull_request` trigger and run only from the Actions tab (`workflow_dispatch`). To refresh a copy after changing a template:

```bash
mkdir -p .github/workflows
cp deploy/github-workflows/ci.yml deploy/github-workflows/build-release.yml .github/workflows/
```

Then restore the manual-only `on:` block (`deploy/tests/workflows.test.ts` checks it). Pushing files under `.github/workflows/` needs a token with the `workflow` scope.

- `ci.yml` (`CI`): lint, typecheck, tests, theme license check, deploy template tests, and Go tests with `-race` for the gateway and analytics.
- `build-release.yml` (`Build Release`): verifies, builds the CMS, packages `rev_<N>.tar.gz` and `release.json`, uploads the tarball, then signs and POSTs `release.json` to the gateway.

### Secrets and variables

| Name | Kind | Purpose |
| :--- | :--- | :--- |
| `ARTIFACT_UPLOAD_TOKEN` | secret | Bearer token for uploading the tarball |
| `GATEWAY_HMAC_SECRET` | secret | Shared secret for the `X-Gateway-HMAC` signature |
| `GATEWAY_DEPLOY_URL` | secret | Base URL of the gateway internal deploy endpoint |
| `ARTIFACT_UPLOAD_URL` | variable | Base URL the tarball is uploaded to (`PUT <url>/rev_<N>.tar.gz`) |
| `ARTIFACT_BASE_URL` | variable | Base URL the gateway downloads from (written to `artifactUrl`) |

### Revisions and coalescing

The revision is the `revision` input of a manual run, or the GitHub run number. `migrationMode` is `none`, `expand_safe` or `exclusive_lock` (default `none`) on manual runs and `none` on pushes. The workflow uses `concurrency: build-release` with `cancel-in-progress: false`. GitHub keeps one run in progress and one pending, and replaces older pending runs with the newest, so bursts of pushes coalesce.

### Deploy endpoint

The deploy job sends `POST <GATEWAY_DEPLOY_URL>/internal/deploy` with the exact `release.json` bytes (`curl --data-binary`) and an `X-Gateway-HMAC` header (hex HMAC-SHA256 of those bytes). Any response other than 200 fails the job.

The gateway serves this route on its loopback internal address only. `GATEWAY_DEPLOY_URL` must therefore reach it through a private route, such as an SSH tunnel, a VPN or a private-network reverse proxy that forwards to the loopback listener. Do not expose the endpoint publicly. GitHub-hosted runners cannot reach a loopback address, so use a self-hosted runner or a tunnel.

## Other files

`litestream.yml`, `Dockerfile.runtime`, `entrypoint.sh`, `docker-compose.vps.yml`, `docker-compose.cloud.yml`, `ecosystem.config.cjs`, `systemd/cms.service`, `build-standalone.sh` and `build-standalone.ps1` live in this directory. See each file for details.

## Analytics daemon

The analytics daemon is the only writer of `$CMS_DATA_DIR/telemetry` (Parquet shards); the gateway and the CMS never write there. It is off by default. Enable it with `docker compose --profile analytics up -d` and set `ANALYTICS_INTERNAL_URL=http://analytics:4010` for the gateway (empty or unset disables the telemetry sink). The service listens on port 4010 on the internal network only, needs `GATEWAY_HMAC_SECRET` and `INTERNAL_HMAC_SECRET`, mounts only the telemetry subdirectory read-write, and has a Compose health check. `analytics --telemetry-dir ...` still runs the V1 CLI report.
