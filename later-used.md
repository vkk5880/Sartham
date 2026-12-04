# Later Used & Continuation Staging

Follow-ups that are not yet implemented. Completed work is tracked in the milestone `OUTPUTS.md` files and in `/.kiro/specs/`.

## Open items

- **Full benchmark run:** `/benchmarks/` is written but never run locally. Run it through the manual `workflow_dispatch` workflow `.github/workflows/benchmarks.yml` on GitHub Actions.
- **Build-based tests:** `cms_mode.test.ts` and `auth-integration.test.ts` need `next build`. They run on GitHub Actions only.
- **Gateway telemetry:** `CollectionSlug` is derived from `/api/ext/<slug>` paths and from the first standard LiveSlot table. Other routes leave it empty.
- **CMS telemetry producers:** only `/api/live-query` and `/api/live-slots` emit `NEXT_SSR_POOL` events. Other SSR routes do not emit yet.
- **Redirects:** `/` and `/blog` (index) have no not-found branch, so no redirect lookup runs there. Add a lookup if those routes ever return 404.
- **Session cache:** the per-worker 10 s session verification cache means a revoked session can stay valid on other workers for up to 10 s.
- **Import map:** run `payload generate:importmap` once on a dev box and commit the result to confirm the hand-edited entries match.
