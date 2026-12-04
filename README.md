<div align="center">

# Sartham

### Build dynamically. Serve at static speed. Stay in control.

**An open-source, AI-native CMS and commerce engine built with Go, Next.js, React and Payload.**

Visual building, headless content, edge caching, live dynamic values, AI automation, sandboxed plugins and infrastructure control in one self-hosted platform.

[![Docker Hub](https://img.shields.io/badge/Docker_Hub-vijay5880%2Fsartham-2496ED?logo=docker&logoColor=white)](https://hub.docker.com/r/vijay5880/sartham)
[![GHCR](https://img.shields.io/badge/GHCR-container_image-181717?logo=github)](https://github.com/vkk5880/Sartham/pkgs/container/sartham)
[![License](https://img.shields.io/badge/License-AGPL_v3-blue)](LICENSE)
[![Built with Kiro](https://img.shields.io/badge/Built_with-Kiro-805AD5)](https://kiro.dev/)
[![Build Image](https://github.com/vkk5880/Sartham/actions/workflows/build-image.yml/badge.svg)](https://github.com/vkk5880/Sartham/actions/workflows/build-image.yml)
![Go](https://img.shields.io/badge/Go-1.27.4-00ADD8?logo=go&logoColor=white)
![Next.js](https://img.shields.io/badge/Next.js-16.4.6-000000?logo=nextdotjs)
![Payload](https://img.shields.io/badge/Payload-3.94.2-000000)
![React](https://img.shields.io/badge/React-19.3.1-61DAFB?logo=react&logoColor=black)

<img src="assets/readme/visual-editor.png" alt="Sartham visual editor with draft, publish and layout controls above a live editorial page" width="900">

<sub>A real frame from the Playwright end-to-end recording of the inline visual editor.</sub>

[Get it](#1-get-sartham) · [Why](#2-why-sartham) · [LiveSlots](#3-liveslots) · [AI](#5-ai-native-cms) · [Plugins](#6-sandboxed-extensions) · [Screenshots](#screenshots) · [Open-source libraries](#open-source-libraries) · [Directory blueprint](#directory-blueprint)

</div>

---

## 1. Get Sartham

| Distribution | Package |
|---|---|
| Docker Hub | `vijay5880/sartham` |
| GitHub Container Registry | `ghcr.io/vkk5880/sartham` |
| Source | [github.com/vkk5880/Sartham](https://github.com/vkk5880/Sartham) |
| Product recordings | [GitHub Releases](https://github.com/vkk5880/Sartham/releases) |

```bash
docker pull vijay5880/sartham:latest            # Docker Hub
docker pull ghcr.io/vkk5880/sartham:latest      # GitHub Container Registry
```

Deploy on your own VPS (set the domain, credentials, secrets and persistent storage first, see the [deployment guide](deploy/README.md)):

```bash
git clone https://github.com/vkk5880/Sartham.git
cd Sartham

CMS_IMAGE=ghcr.io/vkk5880/sartham:latest \
docker compose -f deploy/docker-compose.vps.yml up -d
```

[View the successful container publishing run](https://github.com/vkk5880/Sartham/actions/runs/47399727995)

---

## 2. Why Sartham

Site owners usually trade off flexibility, performance, security and simplicity. Traditional CMS platforms accumulate plugin overhead. Static sites are fast but make live data and commerce harder. Headless CMS platforms leave you to assemble rendering, editing, deployment and infrastructure yourself.

Sartham puts static-like speed, live data, visual editing, AI workflows and full infrastructure control in one system.

| Problem | Sartham's approach |
|---|---|
| Repeated server-side rendering | Go-powered HTML edge cache |
| Static pages with stale dynamic data | LiveSlot hydration |
| AI changes that are hard to trust | Rule gates, approvals and granular rollback |
| Extensions with unrestricted host access | Capability-controlled Wasm sandbox |
| Complex website development | Visual editing and reusable React blocks |
| Rigid content structures | Runtime custom schema builder |
| Hard platform migration | Integrated WordPress migrator |
| Deploy downtime | Dual worker pools and controlled cutover |
| Hosting restrictions | Self-hosted container distribution |

---

## 3. LiveSlots

The Go gateway caches the reusable HTML shell and fills designated dynamic values while it streams the response. A product page reuses its cached layout and still shows live prices, stock and user-aware values.

```mermaid
flowchart LR
    A[Visitor Request] --> B[Go Gateway]
    B --> C{Route and Cache Policy}
    C -->|Cache HIT| D[Cached HTML Shell]
    C -->|Cache MISS| E[Next.js Renderer]
    E --> F[Store Reusable Shell]
    F --> D
    D --> G[LiveSlot Hydrator]
    H[Live Data Resolvers] --> G
    G --> I[Stream Final HTML]
    C -->|Private or Bypass| J[Dynamic Origin]
    J --> I
```

| Cached | Dynamic LiveSlots |
|---|---|
| Page structure | Product prices |
| Header and footer | Stock availability |
| Article layout | Cart count |
| Theme styling | View counters |
| Product descriptions | Supported authentication-aware values |

**Delivery stack:** L1 in-memory HTML cache, L2 disk or Valkey, streaming hydration, singleflight deduplication, stale-while-revalidate, targeted and version-based invalidation, anonymous public API caching, per-worker SSR memory cache, native full-text search, pooled upstream connections.

[Gateway](apps/gateway) · [LiveSlot components](apps/cms/src/components/slots)

### Route policy

| Route type | Delivery |
|---|---|
| Public articles | Cached HTML |
| Landing pages | Cached HTML with optional LiveSlots |
| Product pages | Cached shell with dynamic values |
| Personalized pages | Complete SSR where configured |
| Admin, checkout, cart | Cache bypass |
| Draft and preview | Private rendering |
| Public posts and search APIs | Controlled anonymous edge caching |
| Custom template routes | Configurable rendering and TTL |

```mermaid
flowchart TD
    A[Incoming Request] --> B[Normalize Route]
    B --> C{Reserved or Private?}
    C -->|Yes| D[Direct Origin]
    C -->|No| E[Resolve Route Policy]
    E --> F{Render Mode}
    F -->|Public Cached| G[Cache and LiveSlots]
    F -->|Complete SSR| H[Server Rendering]
    F -->|Always Bypass| D
    G --> I[Response]
    H --> I
    D --> I
```

Route configurations are validated before atomic replacement. [Route engine source](apps/gateway/internal/cache/route_tree.go)

---

## 4. Operating modes

Set `CMS_MODE` to `headless`, `studio` or `visual`.

| Capability | Headless | Studio | Visual |
|---|:---:|:---:|:---:|
| Content management and APIs | ✓ | ✓ | ✓ |
| Administration | ✓ | ✓ | ✓ |
| Integrated theme presentation | | ✓ | ✓ |
| Visual website editing | | Mode-dependent | ✓ |
| AI and MCP | ✓ | ✓ | ✓ |

---

## 5. AI-native CMS

Mastra workflows and the Model Context Protocol (MCP) let editors, administrators and external agents run supported content and design operations through controlled interfaces.

| Capability | What it does |
|---|---|
| AI Live Designer | Generates page layouts from approved visual blocks |
| SEO Newsroom | Generates titles, descriptions, keywords and structured data |
| WordPress Content Cleaner | Converts and sanitizes legacy content |
| MCP Gateway | Connects external AI agents to supported CMS operations |
| Bulk workflows | Processes multiple documents with approval controls |
| Model discovery | Picks models directly from supported providers |
| AI audit history | Tracks AI-generated changes |
| Granular rollback | Reverses an AI batch without overwriting later human edits |

Bring your own provider: OpenAI, Anthropic, Gemini and Ollama, subject to the endpoint security policy. Credentials are encrypted and model selection needs no rebuild.

```mermaid
flowchart TD
    A[Admin or External AI Agent] --> B[AI Workflow or MCP Gateway]
    B --> C[Authentication and Permissions]
    C --> D[Document Locks and Rule Validation]
    D --> E{Operation Allowed?}
    E -->|No| F[Reject Operation]
    E -->|Yes| G{Approval Required?}
    G -->|Yes| H[Pending Review]
    H --> I{Administrator Approval}
    I -->|Rejected| F
    I -->|Approved| J[Apply Changes]
    G -->|No| J
    J --> K[Audit Log and Batch ID]
    K --> L[Cache Invalidation]
    K --> M[Granular Rollback]
```

MCP mutations: batches of 1 to 5 documents proceed after validation, 6 to 25 need approval, larger batches, protected collections and destructive deletes are restricted. Every AI change carries a batch identifier.

[AI specs](.kiro/specs/v2-m2-ai-workflows) · [Workflows](apps/cms/src/mastra/workflows) · [Rule engine](apps/cms/src/lib/ai)

---

## 6. Sandboxed extensions

| Runtime | Purpose |
|---|---|
| QuickJS-Wasm | Isolated execution for lightweight plugins |
| Trusted ESM | Native execution for trusted, signature-validated extensions |
| Sandboxed iframe | Isolated plugin administration UI |

Dry runs execute against cloned input and produce a JSON patch without writing to the production database.

```mermaid
flowchart LR
    A[Plugin Package] --> B[Manifest and Security Scan]
    B --> C[Capability Validation]
    C --> D[Sandbox Dry Run]
    D --> E[Change Preview]
    E --> F[Administrator Consent]
    F --> G[Controlled Execution]
    G --> H[Audit Logging]
```

**Limits and controls:** 50 ms execution cap and 16 MB memory cap for Wasm plugins, capability-based database permissions, restricted network access, SSRF protection, consent management, signature validation, package scanning, protected system collections.

[Sandbox source](packages/sandbox) · [Plugin runtime specs](.kiro/specs/v2-m1-plugin-runtime)

---

## 7. Visual building, schemas, themes

**Visual editor:** Puck page composition, inline editing, live preview, editable header and footer, responsive layouts, theme tokens, light and dark appearance, draft and publish.

**Nine universal blocks:** Hero, FeatureGrid, FeatureSplit, PricingTable, StatsBand, LogoCloud, FAQAccordion, ContactForm, CollectionQuery. AI-generated layouts use the same blocks.

**Schema builder:** custom collections, visual field configuration, validation rules, dynamic entries, JSON schema preview, template linking, multi-locale schemas, SQLite and PostgreSQL storage. [Specs](.kiro/specs/v1-m4-dynamic-schemas)

**Developer ecosystem:** theme SDK and manifests, runtime theme loading, plugin SDK, `mycms build` (bundling, manifest validation, security scan, checksums, signing), starter kits and MCP. [SDK](packages/sdk) · [CLI](packages/cli) · [Starters](starters)

### Publishing, membership and commerce

| Publishing | Membership | Commerce |
|---|---|---|
| Pages and articles | Member authentication | Live product pricing |
| Lexical rich text | Public and restricted content | Stock availability |
| Media management | Paid-content gating | Dynamic cart indicators |
| Drafts and versions | Registration | Extensible payment drivers |
| Menus and layouts | Payment-provider interfaces | Webhook handling |
| Full-text search | Checkout and portal endpoints | Storefront theme starter |
| SEO, JSON-LD, sitemap, robots.txt | Private site configuration | |
| Redirects and visibility controls | | |

Payment and email integrations are drivers. Third-party providers are not bundled into the core.

---

## 8. WordPress migration

```mermaid
flowchart LR
    A[WordPress Export or API] --> B[Streaming Import]
    B --> C[Staging]
    C --> D[Content Sanitization]
    D --> E[Media Processing]
    E --> F[Redirect Mapping]
    F --> G[Sartham Content]
```

WXR parsing, REST import, media download, sanitization, staging, background jobs and redirect mapping. An optional AI workflow cleans legacy shortcodes and HTML into structured editor content. [Migrator](apps/cms/src/features/migrator)

---

## 9. Analytics

Telemetry runs through a dedicated Go, DuckDB and Apache Parquet pipeline, separate from the CMS database.

```mermaid
flowchart LR
    A[Go Gateway] --> B[Analytics Daemon]
    B --> C[Parquet Telemetry Shards]
    C --> D[DuckDB Queries]
    D --> E[Admin Dashboard]
```

[Analytics engine](apps/analytics)

---

## 10. Infrastructure

| | Single server | Scaled |
|---|---|---|
| Database | SQLite WAL | PostgreSQL 17 |
| Edge gateway | Go | Go |
| Cache | RAM and disk | RAM and Valkey |
| CMS workers | Supervised Node.js workers | Multiple workers |
| Replication | Litestream | PostgreSQL infrastructure |
| Connections | Local database | PgBouncer |
| Deployment | Docker Compose on a VPS | Cloud Compose stack |

**Operations:** guided install wizard, automatic worker supervision, health checks, scheduled backups, SQLite and PostgreSQL snapshots, ZIP exports, verified restores, live restore with safety snapshots, S3-compatible sync, dual-pool deployment with controlled cutover, rollback watchdog, HMAC-signed deployment requests.

| Setup archetype | Designed for |
|---|---|
| Editorial Newsroom | Blogs, news and publications |
| Business Agency | Companies and professional sites |
| Storefront Shop | Product-oriented sites |
| Directory Listings | Structured directories |
| Headless API | Custom applications |

---

## 11. Benchmarks

Results from the GitHub Actions run on December 4, 2026 ([run](https://github.com/vkk5880/Sartham/actions/runs/47326452442)). They are workload-specific microbenchmarks and snapshot tests, not claims about full-site latency or maximum production requests per second.

| Benchmark | Result |
|---|---:|
| Gateway cache version purge | **6.373 µs/op** |
| End-to-end cache purge | **10.129 µs/op** |
| Concurrent request collapse | **10,000:1** (1 origin load, 0 dropped) |
| SQLite snapshot p95 | **20.8 ms** |
| Concurrent writes during snapshot | **2,000** (0 failed, 0 busy errors) |

Environment: Linux x64, AMD EPYC 9V74, 4 cores, about 16 GB RAM, Node.js 24. A k6 harness compares Sartham with WordPress on SQLite, PostgreSQL and MariaDB (500 articles, 80% HTML, 15% list API, 5% search). [Harness](benchmarks/README.md)

---

## 12. System architecture

```mermaid
flowchart TB
    U[Visitors and Applications] --> G[Go Edge Gateway]
    G --> R[Route Policy Engine]
    R --> C[L1 RAM and L2 Cache]
    R --> W[CMS Worker Pool]
    C --> L[LiveSlot Hydrator]
    W --> L
    L --> U

    A[Administrator] --> CMS[Next.js and Payload CMS]
    W --> CMS

    CMS --> V[Visual Editor and Theme Host]
    CMS --> AI[Mastra AI and MCP]
    CMS --> P[Plugin Runtime]
    CMS --> S[Dynamic Schema Engine]

    P --> WASM[QuickJS-Wasm Sandbox]
    AI --> RULES[Approvals and Audit Logs]

    CMS --> DB[(SQLite or PostgreSQL)]
    CMS --> B[Backup and Restore]

    G --> T[Go Analytics Daemon]
    T --> D[DuckDB and Parquet]
```

The Go gateway handles delivery and routing. Next.js and Payload handle content, editing and rendering. The sandbox runs extensions. Mastra runs AI workflows. DuckDB handles analytics apart from transactional storage.

---

## Screenshots

Frames taken from the real Playwright end-to-end recordings of this repository (no mockups, no GIFs).

<table>
<tr>
<td width="50%"><img src="assets/readme/visual-editor.png" alt="Visual editor toolbar"><br><sub><b>Visual editor.</b> Draft, publish and layout controls over the live page.</sub></td>
<td width="50%"><img src="assets/readme/inline-edit-result.png" alt="Edited headline after inline editing"><br><sub><b>Inline editing.</b> The edited headline persists after publish.</sub></td>
</tr>
<tr>
<td width="50%"><img src="assets/readme/editorial-grid.png" alt="Editorial grid layout"><br><sub><b>Editorial grid layout.</b></sub></td>
<td width="50%"><img src="assets/readme/editorial-list.png" alt="Editorial list layout"><br><sub><b>Editorial list layout.</b></sub></td>
</tr>
<tr>
<td colspan="2" align="center"><img src="assets/readme/mobile-nav.png" alt="Mobile layout at 375px" height="420"><br><sub><b>Mobile layout at 375 px.</b></sub></td>
</tr>
</table>

### Full recordings

| Demonstration | Recording |
|---|---|
| Inline visual editing | [Watch video](https://github.com/vkk5880/Sartham/releases/download/e2e-videos-run-9/inline_visual_editor-edito-e6096-ine-and-the-change-persists-chromium.webm) |
| Header and footer editing | [Watch video](https://github.com/vkk5880/Sartham/releases/download/e2e-videos-run-9/inline_visual_editor-edito-f178f--PostHero-Header-and-Footer-chromium.webm) |
| Mobile navigation | [Watch video](https://github.com/vkk5880/Sartham/releases/download/e2e-videos-run-9/theme_chrome-mobile-drawer-4f2f2-scape-dismisses-it-at-375px-chromium-retry1.webm) |
| Search modal | [Watch video](https://github.com/vkk5880/Sartham/releases/download/e2e-videos-run-9/theme_chrome-search-trigge-69086--modal-and-Escape-closes-it-chromium-retry1.webm) |
| Light and dark modes | [Watch video](https://github.com/vkk5880/Sartham/releases/download/e2e-videos-run-9/theme_chrome-theme-toggle-writes-zero-cookies-chromium-retry1.webm) |
| Editorial grid and list layouts | [Watch video](https://github.com/vkk5880/Sartham/releases/download/e2e-videos-run-9/theme_editorial_templates--bf870--grid-and-list-feed-layouts-chromium-retry1.webm) |
| **All recordings** | [Watch in one video](https://github.com/vkk5880/Sartham/releases/download/e2e-videos-run-9/all-recordings.webm) |

<!-- e2e-videos:start -->
Latest recordings: commit `d6247a1`, release [`e2e-videos-run-12`](https://github.com/vkk5880/Sartham/releases/tag/e2e-videos-run-12). Click a recording for the full video.

**[Watch all recordings in one video](https://github.com/vkk5880/Sartham/releases/download/e2e-videos-run-12/all-recordings.webm)**

**inline_visual_editor-anony-6b49e-ookies-and-private-no-store-chromium**

[![inline_visual_editor-anony-6b49e-ookies-and-private-no-store-chromium](https://github.com/vkk5880/Sartham/releases/download/e2e-videos-run-12/inline_visual_editor-anony-6b49e-ookies-and-private-no-store-chromium.gif)](https://github.com/vkk5880/Sartham/releases/download/e2e-videos-run-12/inline_visual_editor-anony-6b49e-ookies-and-private-no-store-chromium.webm)

**inline_visual_editor-anony-84040-ookies-and-private-no-store-chromium**

[![inline_visual_editor-anony-84040-ookies-and-private-no-store-chromium](https://github.com/vkk5880/Sartham/releases/download/e2e-videos-run-12/inline_visual_editor-anony-84040-ookies-and-private-no-store-chromium.gif)](https://github.com/vkk5880/Sartham/releases/download/e2e-videos-run-12/inline_visual_editor-anony-84040-ookies-and-private-no-store-chromium.webm)

**inline_visual_editor-edito-e6096-ine-and-the-change-persists-chromium**

[![inline_visual_editor-edito-e6096-ine-and-the-change-persists-chromium](https://github.com/vkk5880/Sartham/releases/download/e2e-videos-run-12/inline_visual_editor-edito-e6096-ine-and-the-change-persists-chromium.gif)](https://github.com/vkk5880/Sartham/releases/download/e2e-videos-run-12/inline_visual_editor-edito-e6096-ine-and-the-change-persists-chromium.webm)

**inline_visual_editor-edito-f178f--PostHero-Header-and-Footer-chromium**

[![inline_visual_editor-edito-f178f--PostHero-Header-and-Footer-chromium](https://github.com/vkk5880/Sartham/releases/download/e2e-videos-run-12/inline_visual_editor-edito-f178f--PostHero-Header-and-Footer-chromium.gif)](https://github.com/vkk5880/Sartham/releases/download/e2e-videos-run-12/inline_visual_editor-edito-f178f--PostHero-Header-and-Footer-chromium.webm)

**theme_chrome-3-level-keybo-f2ef2-loses-with-Escape-at-1280px-chromium-retry1**

[![theme_chrome-3-level-keybo-f2ef2-loses-with-Escape-at-1280px-chromium-retry1](https://github.com/vkk5880/Sartham/releases/download/e2e-videos-run-12/theme_chrome-3-level-keybo-f2ef2-loses-with-Escape-at-1280px-chromium-retry1.gif)](https://github.com/vkk5880/Sartham/releases/download/e2e-videos-run-12/theme_chrome-3-level-keybo-f2ef2-loses-with-Escape-at-1280px-chromium-retry1.webm)

**theme_chrome-header-layout-07241-zero-WCAG-2-2-AA-violations-chromium-retry1**

[![theme_chrome-header-layout-07241-zero-WCAG-2-2-AA-violations-chromium-retry1](https://github.com/vkk5880/Sartham/releases/download/e2e-videos-run-12/theme_chrome-header-layout-07241-zero-WCAG-2-2-AA-violations-chromium-retry1.gif)](https://github.com/vkk5880/Sartham/releases/download/e2e-videos-run-12/theme_chrome-header-layout-07241-zero-WCAG-2-2-AA-violations-chromium-retry1.webm)

**theme_chrome-header-layout-090e1-zero-WCAG-2-2-AA-violations-chromium-retry1**

[![theme_chrome-header-layout-090e1-zero-WCAG-2-2-AA-violations-chromium-retry1](https://github.com/vkk5880/Sartham/releases/download/e2e-videos-run-12/theme_chrome-header-layout-090e1-zero-WCAG-2-2-AA-violations-chromium-retry1.gif)](https://github.com/vkk5880/Sartham/releases/download/e2e-videos-run-12/theme_chrome-header-layout-090e1-zero-WCAG-2-2-AA-violations-chromium-retry1.webm)

**theme_chrome-header-layout-315eb-zero-WCAG-2-2-AA-violations-chromium-retry1**

[![theme_chrome-header-layout-315eb-zero-WCAG-2-2-AA-violations-chromium-retry1](https://github.com/vkk5880/Sartham/releases/download/e2e-videos-run-12/theme_chrome-header-layout-315eb-zero-WCAG-2-2-AA-violations-chromium-retry1.gif)](https://github.com/vkk5880/Sartham/releases/download/e2e-videos-run-12/theme_chrome-header-layout-315eb-zero-WCAG-2-2-AA-violations-chromium-retry1.webm)

**theme_chrome-header-layout-337b5-zero-WCAG-2-2-AA-violations-chromium-retry1**

[![theme_chrome-header-layout-337b5-zero-WCAG-2-2-AA-violations-chromium-retry1](https://github.com/vkk5880/Sartham/releases/download/e2e-videos-run-12/theme_chrome-header-layout-337b5-zero-WCAG-2-2-AA-violations-chromium-retry1.gif)](https://github.com/vkk5880/Sartham/releases/download/e2e-videos-run-12/theme_chrome-header-layout-337b5-zero-WCAG-2-2-AA-violations-chromium-retry1.webm)

**theme_chrome-header-layout-45d79-zero-WCAG-2-2-AA-violations-chromium-retry1**

[![theme_chrome-header-layout-45d79-zero-WCAG-2-2-AA-violations-chromium-retry1](https://github.com/vkk5880/Sartham/releases/download/e2e-videos-run-12/theme_chrome-header-layout-45d79-zero-WCAG-2-2-AA-violations-chromium-retry1.gif)](https://github.com/vkk5880/Sartham/releases/download/e2e-videos-run-12/theme_chrome-header-layout-45d79-zero-WCAG-2-2-AA-violations-chromium-retry1.webm)

**theme_chrome-header-layout-8eaa5-zero-WCAG-2-2-AA-violations-chromium-retry1**

[![theme_chrome-header-layout-8eaa5-zero-WCAG-2-2-AA-violations-chromium-retry1](https://github.com/vkk5880/Sartham/releases/download/e2e-videos-run-12/theme_chrome-header-layout-8eaa5-zero-WCAG-2-2-AA-violations-chromium-retry1.gif)](https://github.com/vkk5880/Sartham/releases/download/e2e-videos-run-12/theme_chrome-header-layout-8eaa5-zero-WCAG-2-2-AA-violations-chromium-retry1.webm)

**theme_chrome-header-layout-8eb57-zero-WCAG-2-2-AA-violations-chromium-retry1**

[![theme_chrome-header-layout-8eb57-zero-WCAG-2-2-AA-violations-chromium-retry1](https://github.com/vkk5880/Sartham/releases/download/e2e-videos-run-12/theme_chrome-header-layout-8eb57-zero-WCAG-2-2-AA-violations-chromium-retry1.gif)](https://github.com/vkk5880/Sartham/releases/download/e2e-videos-run-12/theme_chrome-header-layout-8eb57-zero-WCAG-2-2-AA-violations-chromium-retry1.webm)

**theme_chrome-header-layout-baea1-zero-WCAG-2-2-AA-violations-chromium-retry1**

[![theme_chrome-header-layout-baea1-zero-WCAG-2-2-AA-violations-chromium-retry1](https://github.com/vkk5880/Sartham/releases/download/e2e-videos-run-12/theme_chrome-header-layout-baea1-zero-WCAG-2-2-AA-violations-chromium-retry1.gif)](https://github.com/vkk5880/Sartham/releases/download/e2e-videos-run-12/theme_chrome-header-layout-baea1-zero-WCAG-2-2-AA-violations-chromium-retry1.webm)

**theme_chrome-header-layout-db730-zero-WCAG-2-2-AA-violations-chromium-retry1**

[![theme_chrome-header-layout-db730-zero-WCAG-2-2-AA-violations-chromium-retry1](https://github.com/vkk5880/Sartham/releases/download/e2e-videos-run-12/theme_chrome-header-layout-db730-zero-WCAG-2-2-AA-violations-chromium-retry1.gif)](https://github.com/vkk5880/Sartham/releases/download/e2e-videos-run-12/theme_chrome-header-layout-db730-zero-WCAG-2-2-AA-violations-chromium-retry1.webm)

**theme_chrome-mobile-drawer-4f2f2-scape-dismisses-it-at-375px-chromium-retry1**

[![theme_chrome-mobile-drawer-4f2f2-scape-dismisses-it-at-375px-chromium-retry1](https://github.com/vkk5880/Sartham/releases/download/e2e-videos-run-12/theme_chrome-mobile-drawer-4f2f2-scape-dismisses-it-at-375px-chromium-retry1.gif)](https://github.com/vkk5880/Sartham/releases/download/e2e-videos-run-12/theme_chrome-mobile-drawer-4f2f2-scape-dismisses-it-at-375px-chromium-retry1.webm)

**theme_chrome-search-trigge-69086--modal-and-Escape-closes-it-chromium-retry1**

[![theme_chrome-search-trigge-69086--modal-and-Escape-closes-it-chromium-retry1](https://github.com/vkk5880/Sartham/releases/download/e2e-videos-run-12/theme_chrome-search-trigge-69086--modal-and-Escape-closes-it-chromium-retry1.gif)](https://github.com/vkk5880/Sartham/releases/download/e2e-videos-run-12/theme_chrome-search-trigge-69086--modal-and-Escape-closes-it-chromium-retry1.webm)

**theme_chrome-theme-toggle-writes-zero-cookies-chromium-retry1**

[![theme_chrome-theme-toggle-writes-zero-cookies-chromium-retry1](https://github.com/vkk5880/Sartham/releases/download/e2e-videos-run-12/theme_chrome-theme-toggle-writes-zero-cookies-chromium-retry1.gif)](https://github.com/vkk5880/Sartham/releases/download/e2e-videos-run-12/theme_chrome-theme-toggle-writes-zero-cookies-chromium-retry1.webm)

**theme_editorial_templates--065ad-ier-hides-the-body-sentinel-chromium-retry1**

[![theme_editorial_templates--065ad-ier-hides-the-body-sentinel-chromium-retry1](https://github.com/vkk5880/Sartham/releases/download/e2e-videos-run-12/theme_editorial_templates--065ad-ier-hides-the-body-sentinel-chromium-retry1.gif)](https://github.com/vkk5880/Sartham/releases/download/e2e-videos-run-12/theme_editorial_templates--065ad-ier-hides-the-body-sentinel-chromium-retry1.webm)

**theme_editorial_templates--35b99-itorial-free-story-at-768px-chromium-retry1**

[![theme_editorial_templates--35b99-itorial-free-story-at-768px-chromium-retry1](https://github.com/vkk5880/Sartham/releases/download/e2e-videos-run-12/theme_editorial_templates--35b99-itorial-free-story-at-768px-chromium-retry1.gif)](https://github.com/vkk5880/Sartham/releases/download/e2e-videos-run-12/theme_editorial_templates--35b99-itorial-free-story-at-768px-chromium-retry1.webm)

**theme_editorial_templates--37408-critical-issues-on-at-375px-chromium-retry1**

[![theme_editorial_templates--37408-critical-issues-on-at-375px-chromium-retry1](https://github.com/vkk5880/Sartham/releases/download/e2e-videos-run-12/theme_editorial_templates--37408-critical-issues-on-at-375px-chromium-retry1.gif)](https://github.com/vkk5880/Sartham/releases/download/e2e-videos-run-12/theme_editorial_templates--37408-critical-issues-on-at-375px-chromium-retry1.webm)

**theme_editorial_templates--4027a-ier-hides-the-body-sentinel-chromium-retry1**

[![theme_editorial_templates--4027a-ier-hides-the-body-sentinel-chromium-retry1](https://github.com/vkk5880/Sartham/releases/download/e2e-videos-run-12/theme_editorial_templates--4027a-ier-hides-the-body-sentinel-chromium-retry1.gif)](https://github.com/vkk5880/Sartham/releases/download/e2e-videos-run-12/theme_editorial_templates--4027a-ier-hides-the-body-sentinel-chromium-retry1.webm)

**theme_editorial_templates--59fe4-critical-issues-on-at-768px-chromium-retry1**

[![theme_editorial_templates--59fe4-critical-issues-on-at-768px-chromium-retry1](https://github.com/vkk5880/Sartham/releases/download/e2e-videos-run-12/theme_editorial_templates--59fe4-critical-issues-on-at-768px-chromium-retry1.gif)](https://github.com/vkk5880/Sartham/releases/download/e2e-videos-run-12/theme_editorial_templates--59fe4-critical-issues-on-at-768px-chromium-retry1.webm)

**theme_editorial_templates--5d1e1-ier-hides-the-body-sentinel-chromium-retry1**

[![theme_editorial_templates--5d1e1-ier-hides-the-body-sentinel-chromium-retry1](https://github.com/vkk5880/Sartham/releases/download/e2e-videos-run-12/theme_editorial_templates--5d1e1-ier-hides-the-body-sentinel-chromium-retry1.gif)](https://github.com/vkk5880/Sartham/releases/download/e2e-videos-run-12/theme_editorial_templates--5d1e1-ier-hides-the-body-sentinel-chromium-retry1.webm)

**theme_editorial_templates--7200b-itorial-free-story-at-375px-chromium-retry1**

[![theme_editorial_templates--7200b-itorial-free-story-at-375px-chromium-retry1](https://github.com/vkk5880/Sartham/releases/download/e2e-videos-run-12/theme_editorial_templates--7200b-itorial-free-story-at-375px-chromium-retry1.gif)](https://github.com/vkk5880/Sartham/releases/download/e2e-videos-run-12/theme_editorial_templates--7200b-itorial-free-story-at-375px-chromium-retry1.webm)

**theme_editorial_templates--b5d7d-torial-free-story-at-1280px-chromium-retry1**

[![theme_editorial_templates--b5d7d-torial-free-story-at-1280px-chromium-retry1](https://github.com/vkk5880/Sartham/releases/download/e2e-videos-run-12/theme_editorial_templates--b5d7d-torial-free-story-at-1280px-chromium-retry1.gif)](https://github.com/vkk5880/Sartham/releases/download/e2e-videos-run-12/theme_editorial_templates--b5d7d-torial-free-story-at-1280px-chromium-retry1.webm)

**theme_editorial_templates--bf870--grid-and-list-feed-layouts-chromium-retry1**

[![theme_editorial_templates--bf870--grid-and-list-feed-layouts-chromium-retry1](https://github.com/vkk5880/Sartham/releases/download/e2e-videos-run-12/theme_editorial_templates--bf870--grid-and-list-feed-layouts-chromium-retry1.gif)](https://github.com/vkk5880/Sartham/releases/download/e2e-videos-run-12/theme_editorial_templates--bf870--grid-and-list-feed-layouts-chromium-retry1.webm)

**theme_editorial_templates--e8ed8-and-warm-SSR-is-under-30-ms-chromium-retry1**

[![theme_editorial_templates--e8ed8-and-warm-SSR-is-under-30-ms-chromium-retry1](https://github.com/vkk5880/Sartham/releases/download/e2e-videos-run-12/theme_editorial_templates--e8ed8-and-warm-SSR-is-under-30-ms-chromium-retry1.gif)](https://github.com/vkk5880/Sartham/releases/download/e2e-videos-run-12/theme_editorial_templates--e8ed8-and-warm-SSR-is-under-30-ms-chromium-retry1.webm)

**theme_editorial_templates--fdb76-ritical-issues-on-at-1280px-chromium-retry1**

[![theme_editorial_templates--fdb76-ritical-issues-on-at-1280px-chromium-retry1](https://github.com/vkk5880/Sartham/releases/download/e2e-videos-run-12/theme_editorial_templates--fdb76-ritical-issues-on-at-1280px-chromium-retry1.gif)](https://github.com/vkk5880/Sartham/releases/download/e2e-videos-run-12/theme_editorial_templates--fdb76-ritical-issues-on-at-1280px-chromium-retry1.webm)

<!-- e2e-videos:end -->

---

## Open-source libraries

Sartham is built on open-source software. Versions are the exact pins in the manifests. Licenses are read from the installed packages and Go module metadata.

### Web application (`/apps/cms`)

| Area | Library | Version | License |
|---|---|---|---|
| Framework | [Next.js](https://github.com/vercel/next.js) | 16.4.6 | MIT |
| UI runtime | [React](https://github.com/facebook/react), React DOM | 19.3.1 | MIT |
| CMS core | [Payload](https://github.com/payloadcms/payload) | 3.94.2 | MIT |
| Payload | `@payloadcms/next`, `ui`, `db-sqlite`, `db-postgres`, `richtext-lexical`, `live-preview-react` | 3.94.2 | MIT |
| Payload plugins | `plugin-form-builder`, `plugin-mcp`, `plugin-redirects`, `plugin-seo` | 3.94.2 | MIT |
| Visual editor | [Puck](https://github.com/puckeditor/puck) (`@puckeditor/core`) | 0.24.0 | MIT |
| Puck for Payload | `@delmaredigital/payload-puck` | 0.12.4 | MIT |
| Inline editing | `payload-inline-visual-editor`, `@payload-inline-visual-editor/react` | 1.0.1 | MIT |
| UI primitives | [Base UI](https://github.com/mui/base-ui) (`@base-ui/react`) | 1.9.0 | MIT |
| Icons | [Lucide](https://github.com/lucide-icons/lucide) (`lucide-react`) | 1.86.0 | ISC |
| Styling | [Tailwind CSS](https://github.com/tailwindlabs/tailwindcss), `@tailwindcss/postcss` | 4.3.5 | MIT |
| Styling helpers | `tw-animate-css` | 1.4.0 | MIT |
| | `class-variance-authority` | 0.7.1 | Apache-2.0 |
| | `clsx` | 2.1.1 | MIT |
| | `tailwind-merge` | 3.7.2 | MIT |
| AI workflows | [Mastra](https://github.com/mastra-ai/mastra) (`@mastra/core`) | 1.86.0 | Apache-2.0 |
| Validation | [Zod](https://github.com/colinhacks/zod) | 4.6.7 | MIT |
| Images | [sharp](https://github.com/lovell/sharp) | 0.35.6 | Apache-2.0 |
| Backups | `@aws-sdk/client-s3`, `@aws-sdk/lib-storage` | 3.1183.0 | Apache-2.0 |
| | `archiver` | 8.0.0 | MIT |
| | `tar` | 8.0.2 | BlueOak-1.0.0 |
| Email drivers | `nodemailer` | 10.6.2 | MIT-0 |
| | `resend` | 6.41.0 | MIT |
| | `@getbrevo/brevo` | 6.2.0 | MIT |
| WordPress import | `sax` | 1.6.1 | BlueOak-1.0.0 |

### Packages (`/packages/*`)

| Package | Library | Version | License |
|---|---|---|---|
| `@cms/sandbox` | [quickjs-emscripten](https://github.com/justjake/quickjs-emscripten) | 0.32.0 | MIT |
| `@sartham/cli` | [esbuild](https://github.com/evanw/esbuild) | 0.28.2 | MIT |
| `@sartham/cli` | `@tailwindcss/cli` | 4.3.5 | MIT |
| `@sartham/cli`, scripts | [tsx](https://github.com/privatenumber/tsx) | 4.23.15 | MIT |
| `@sartham/sdk` | Zod | 4.6.7 | MIT |

### Go gateway (`/apps/gateway`)

| Purpose | Module | Version | License |
|---|---|---|---|
| Automatic HTTPS | [certmagic](https://github.com/caddyserver/certmagic) | v0.25.6 | Apache-2.0 |
| Routing | [chi](https://github.com/go-chi/chi) | v5.5.0 | MIT |
| Tokens | [golang-jwt](https://github.com/golang-jwt/jwt) | v5.3.1 | MIT |
| PostgreSQL | [pgx](https://github.com/jackc/pgx) | v5.13.0 | MIT |
| RAM cache | [otter](https://github.com/maypok86/otter) | v2.4.0 | Apache-2.0 |
| Metrics | [client_golang](https://github.com/prometheus/client_golang) | v1.25.0 | Apache-2.0 |
| Distributed cache | [valkey-go](https://github.com/valkey-io/valkey-go) | v1.0.80 | Apache-2.0 |
| Logging | [zap](https://github.com/uber-go/zap) | v1.28.0 | MIT |
| Networking and system | `golang.org/x/net`, `golang.org/x/sys` | v0.63.0, v0.50.0 | BSD-3-Clause |
| SQLite (pure Go) | [modernc.org/sqlite](https://gitlab.com/cznic/sqlite) | v1.62.0 | BSD-3-Clause |

### Go analytics (`/apps/analytics`)

| Purpose | Module | Version | License |
|---|---|---|---|
| Columnar engine | [duckdb-go](https://github.com/duckdb/duckdb-go) | v2.20001.0 | MIT |
| SQLite (pure Go) | modernc.org/sqlite | v1.62.0 | BSD-3-Clause |

### Tooling and tests

| Tool | Version | License |
|---|---|---|
| [TypeScript](https://github.com/microsoft/TypeScript) | 7.0.2 | Apache-2.0 |
| [Vitest](https://github.com/vitest-dev/vitest) | 5.1.2 | MIT |
| [Playwright](https://github.com/microsoft/playwright) (`@playwright/test`) | 1.65.1 | Apache-2.0 |
| `@axe-core/playwright` | 4.14.1 | MPL-2.0 |
| `@testing-library/react` | 16.3.3 | MIT |
| jsdom | 31.0.1 | MIT |
| `@lhci/cli` (Lighthouse CI) | 0.15.1 | Apache-2.0 |
| ESLint, `eslint-config-next` | 9.39.5, 16.4.6 | MIT |
| glob | 15.0.0 | BlueOak-1.0.0 |
| `@types/*` | pinned | MIT |

### Runtime and infrastructure (not bundled as npm or Go dependencies)

| Software | Role |
|---|---|
| [SQLite](https://sqlite.org/) | Single-server database (WAL mode) |
| [PostgreSQL](https://www.postgresql.org/) 17 | Scaled database |
| [PgBouncer](https://www.pgbouncer.org/) | PostgreSQL connection pooling |
| [Valkey](https://valkey.io/) | Distributed cache |
| [Litestream](https://litestream.io/) | SQLite WAL replication |
| [DuckDB](https://duckdb.org/) and [Apache Parquet](https://parquet.apache.org/) | Analytics engine and file format |
| [Docker](https://www.docker.com/) | Container packaging |
| [k6](https://k6.io/) | Load-testing harness |
| [Mermaid](https://mermaid.js.org/) | Diagrams in this README |

Run `pnpm check:licenses` (GitHub Actions) to audit the dependency licenses in CI.

---

## Directory blueprint

The full, locked monorepo layout. Also kept in [directory-blueprint.md](directory-blueprint.md).

<details>
<summary><b>Open the complete directory tree</b></summary>

```text
/
├── .github/                                 # (Operator-copied CI/CD templates — staged in /deploy/github-workflows/ until pushed with `workflow` token scope)
│   └── workflows/
│       ├── ci.yml                           # (Staged at /deploy/github-workflows/ci.yml) Lint, typecheck, unit tests
│       └── build-release.yml                # (Staged at /deploy/github-workflows/build-release.yml) Off-Box Build Factory (emits standalone tarball)
│
├── apps/
│   ├── cms/                                 # Next.js 16.4.6 (`standalone`) + Payload 3.94.2
│   │   ├── migrations/                      # Locked 15-step dual-dialect DB migrations
│   │   │   ├── sqlite/                      # Mode B SQLite WAL migrations (15 .ts migrations + 11 Drizzle .json snapshots + index.ts)
│   │   │   └── postgres/                    # Mode A PostgreSQL migrations (15 .ts migrations + 11 Drizzle .json snapshots + index.ts)
│   │   ├── public/                          # Static public assets copied into standalone bundle
│   │   │   └── .gitkeep                     # Tracks empty public/ directory in git
│   │   ├── scripts/
│   │   │   └── reset-setup-token.ts         # CLI: `pnpm --filter cms setup:reset-token` (pre-install only)
│   │   ├── src/
│   │   │   ├── app/
│   │   │   │   ├── (frontend)/              # Cache-pure public website (ZERO cookies()/draftMode(), Import Map)
│   │   │   │   │   ├── globals.css          # Frontend-only Tailwind v4 (@theme inline + typeset)
│   │   │   │   │   ├── page.tsx             # Cache-pure root editorial/theme page
│   │   │   │   │   ├── [...slug]/page.tsx   # Universal dynamic Puck/block renderer (Pages, Custom Content)
│   │   │   │   │   ├── blog/                # High-speed structured editorial routes (index, [slug], tag, author)
│   │   │   │   │   ├── login/page.tsx       # Cache-pure member sign-in/sign-up, strictly isolated from /admin
│   │   │   │   │   ├── setup/               # First-Boot Setup Wizard (page.tsx, error.tsx, ArchetypeCardGrid.tsx, SetupWizardClient.tsx)
│   │   │   │   │   └── layout.tsx           # Cache-pure root layout + Shared React 19 Import Map
│   │   │   │   ├── (frontend-preview)/      # Middleware-rewritten authenticated visual/draft preview
│   │   │   │   │   ├── __preview/           # Canonical preview modules (imported by Vitest & %5F_preview bridge)
│   │   │   │   │   │   ├── page.tsx         # Home draft preview SSR (DockTargetMeta + editorial preview)
│   │   │   │   │   │   ├── [...slug]/page.tsx # Split-pane Puck live preview & draft SSR
│   │   │   │   │   │   ├── blog/            # Draft editorial preview routes (page.tsx, [slug]/page.tsx, tag/[slug]/page.tsx, author/[slug]/page.tsx)
│   │   │   │   │   │   └── layout.tsx       # AdminFrontendDock, InlineVisualProvider, ThemePreviewListener
│   │   │   │   │   └── %5F_preview/         # Next.js 16 URL-escaped App Router bridge (targets proxy.ts /__preview rewrites)
│   │   │   │   │       ├── page.tsx         # Re-exports __preview/page.tsx
│   │   │   │   │       ├── [...slug]/page.tsx # Re-exports __preview/[...slug]/page.tsx
│   │   │   │   │       ├── blog/
│   │   │   │   │       │   ├── page.tsx     # Re-exports __preview/blog/page.tsx
│   │   │   │   │       │   ├── [slug]/page.tsx # Re-exports __preview/blog/[slug]/page.tsx
│   │   │   │   │       │   ├── tag/[slug]/page.tsx # Re-exports __preview/blog/tag/[slug]/page.tsx
│   │   │   │   │       │   └── author/[slug]/page.tsx # Re-exports __preview/blog/author/[slug]/page.tsx
│   │   │   │   │       └── layout.tsx       # Re-exports __preview/layout.tsx
│   │   │   │   ├── (payload)/               # Payload Admin Dashboard & Core APIs
│   │   │   │   │   ├── custom.css           # Isolated layered TW v4 (scoped preflight) + --admin-* + Payload bridge
│   │   │   │   │   ├── layout.tsx           # RootLayout with htmlProps data-admin-skin + importMap
│   │   │   │   │   ├── admin/[[...segments]]/page.tsx
│   │   │   │   │   ├── admin/importMap.js   # Guarded Payload component map
│   │   │   │   │   ├── admin/custom/        # theme-customizer, themes/{page.tsx,actions.ts}, schema-builder, backups, plugins, ext/[pluginId], migrator/page.tsx, undo/page.tsx
│   │   │   │   │   ├── api/[...slug]/route.ts
│   │   │   │   │   ├── api/mcp/route.ts     # Streamable HTTP MCP Gateway (6-stage rule gate + 423 locks)
│   │   │   │   │   ├── api/migrator/        # upload/route.ts, jobs/route.ts, jobs/[id]/events/route.ts (cross-worker SSE)
│   │   │   │   │   └── api/admin/           # create-puck-page, command-search, purge-cache, quick-draft
│   │   │   │   │       ├── ai/{models/route.ts,undo/route.ts,batch/route.ts} # SSRF-guarded model discovery, superadmin < 5 s AI batch undo/review API & superadmin Mastra `ai_batch` enqueue/list API
│   │   │   │   │       ├── plugins/{consent/route.ts,[pluginId]/rpc/route.ts} # Plugin consent API & Door 3 RPC executor
│   │   │   │   │       ├── schemas/publish/route.ts         # Staged schema DDL + metadata publication endpoint
│   │   │   │   │       └── backups/{route.ts,archive/route.ts,restore/route.ts} # Admin backup trigger, list, archive download & live 1-click restore
│   │   │   │   ├── api/
│   │   │   │   │   ├── draft/route.ts       # Authenticated draftMode() toggle for (frontend-preview)
│   │   │   │   │   ├── ext/[...slug]/route.ts      # Catch-All Door 2 (Dynamic Schemas & Plugins)
│   │   │   │   │   ├── forms/submit/route.ts       # Hardened CSRF + honeypot form submission endpoint
│   │   │   │   │   ├── health/route.ts             # Go Supervisor readiness & liveness probe
│   │   │   │   │   ├── internal/deploy/revision/route.ts # HMAC-protected Coalescing Revision Queue trigger & snapshot
│   │   │   │   │   ├── internal/quiesce/route.ts   # HMAC-protected graceful writer drain
│   │   │   │   │   ├── live-query/route.ts         # Authenticated :auth LiveSlot endpoint
│   │   │   │   │   ├── live-slots/route.ts         # Local dev fallback for batched LiveSlot reads
│   │   │   │   │   ├── paywalls/{checkout,content,portal,register,webhook/[provider]}/route.ts # Plugin-only PaymentDriver checkout/portal/webhooks + private unlock & member signup
│   │   │   │   │   ├── search/route.ts             # Native dual-dialect FTS5/GIN ranked search endpoint
│   │   │   │   │   ├── setup/route.ts              # First-boot GET/POST /api/setup (bootstrap token + replay 403)
│   │   │   │   │   └── runtime/
│   │   │   │   │       ├── plugins/[...path]/route.ts   # Non-credentialed CORS static asset server ($CMS_DATA_DIR/plugins/)
│   │   │   │   │       ├── sandbox-host/[pluginId]/route.ts # Isolated Door 3 HTML host with independent strict CSP
│   │   │   │   │       ├── sandbox-shim/[pkg]/route.ts  # Standalone pinned React 19 ESM shims for opaque 'null'-origin iframes
│   │   │   │   │       ├── shim/[...pkg]/route.ts       # Shared React 19 Browser Import Map shims
│   │   │   │   │       └── themes/[...path]/route.ts    # Local dev fallback serving $CMS_DATA_DIR/themes/
│   │   │   │   ├── robots.txt/route.ts      # Dynamic robots.txt endpoint
│   │   │   │   └── sitemap.xml/route.ts     # Streaming XML sitemap (+ /sitemap-*.xml via proxy.ts)
│   │   │   ├── collections/                 # Payload Core & System Collections:
│   │   │   │   ├── Users.ts                 # Auth, RBAC roles (superadmin, editor, member), adminSkin & provider-agnostic billing lock
│   │   │   │   ├── Media.ts                 # Sharp WebP/AVIF resizing + local adapter
│   │   │   │   ├── Pages.ts                 # Freeform marketing pages (Puck JSON + blocksAsJSON)
│   │   │   │   ├── Posts.ts                 # Structured articles (Lexical + isPaid paywall + JSON categories/tags)
│   │   │   │   ├── TemplateRoutes.ts        # Dynamic route cache policies (public_cached/complete_ssr/always_bypass)
│   │   │   │   ├── AuditLogs.ts             # Immutable audit trail
│   │   │   │   ├── PendingApprovals.ts      # Human-in-the-loop review queue
│   │   │   │   ├── Jobs.ts                  # Resumable background jobs (fenced lease + durable 'email' outbox)
│   │   │   │   ├── CustomSchemas.ts         # Door 1: Stores Zod/JSON field blueprints
│   │   │   │   ├── CustomEntries.ts         # Door 1: Permanent dynamic content records
│   │   │   │   ├── CustomEntryUniqueKeys.ts # Static uniqueness ledger for JSONB `unique` fields
│   │   │   │   └── PluginRecords.ts         # Door 1: Permanent marketplace plugin storage
│   │   │   ├── features/                    # Tier-1 Native Core & Editor Modules (each exposes client.ts R041 barrel where UI exists):
│   │   │   │   ├── puck/                    # Payload-Puck config, plugin, styles & hydration
│   │   │   │   ├── inline-editor/           # payload-inline-visual-editor plugin, provider & pure editableField helper
│   │   │   │   ├── menus/                   # Navigation trees & WCAG disclosure UI:
│   │   │   │   │   ├── collection.ts        # NavigationMenus collection + Header & Footer globals
│   │   │   │   │   ├── resolver.ts          # Safe 3-level menu tree & internal link resolver
│   │   │   │   │   ├── component.tsx        # Cache-pure MenuNav & SiteFooterNav RSCs
│   │   │   │   │   ├── menuNavClient.tsx    # Client 3-level disclosure tree
│   │   │   │   │   ├── mobileDrawer.tsx     # Base UI Sheet mobile menu drawer
│   │   │   │   │   ├── client.ts            # R041 browser-safe client barrel
│   │   │   │   │   └── index.ts             # Server-only feature barrel
│   │   │   │   ├── seo/                     # Dual-Mode SEO (On-Save static + On-Request dynamic hooks, sitemaps, serverUrl.ts base-URL env fallback)
│   │   │   │   ├── forms/                   # Visual form builder, CSRF, honeypot & email notifications:
│   │   │   │   │   ├── plugin.ts            # @payloadcms/plugin-form-builder wrapper & multiselect block
│   │   │   │   │   ├── honeypot.ts          # Honeypot bot trap helpers
│   │   │   │   │   ├── csrf.ts              # Strict Origin + Sec-Fetch-Site CSRF guard
│   │   │   │   │   ├── submissions.ts       # Zod validation, idempotency digest & submission processor
│   │   │   │   │   ├── emailNotifier.ts     # Transactional email outbox notifier
│   │   │   │   │   ├── formComponent.tsx    # Client FormIsland component
│   │   │   │   │   ├── client.ts            # R041 browser-safe client barrel (FormIsland)
│   │   │   │   │   └── index.ts             # Server-only feature barrel
│   │   │   │   ├── migrator/                # Streaming WP WXR/REST importer (saxParser, lexicalSanitizer, mediaDownloader, restImporter, redirectMapper, staging, jobRunner, MigratorConsoleClient)
│   │   │   │   └── paywalls/                # Plugin-only PaymentDriver registry (zero built-in Stripe) & open EmailDriver registry:
│   │   │   │       ├── collections.ts       # SubscriptionTiers, Subscriptions, BillingEvents, BillingSettings & EmailSettings
│   │   │   │       ├── emailAdapter.ts      # Open EmailDriver registry (Brevo, Resend & SMTP pre-installed)
│   │   │   │       ├── emailOutbox.ts       # Durable fenced 'email' Jobs outbox worker
│   │   │   │       ├── paymentRegistry.ts   # Plugin-only PaymentDriver registry & checkout/portal helpers
│   │   │   │       ├── paywallGate.ts       # DB-authoritative query-level isPaid content gate
│   │   │   │       ├── paywallComponent.tsx # Client PaywallBarrierIsland & resolveSafeLoginHref
│   │   │   │       ├── webhook.ts           # Provider-agnostic ACID webhook processor
│   │   │   │       ├── templates/index.ts   # Escaped HTML/text transactional email templates
│   │   │   │       ├── client.ts            # R041 browser-safe client barrel (PaywallBarrierIsland)
│   │   │   │       └── index.ts             # Server-only feature barrel
│   │   │   ├── fields/                      # Shared Payload field factories:
│   │   │   │   ├── lexical/
│   │   │   │   │   └── blocks.ts            # Custom Lexical block schemas (LexicalCalloutBlock, LexicalCodeBlock, DEFAULT_LEXICAL_BLOCKS)
│   │   │   │   └── lexicalEditor.ts         # Standardized createLexicalEditor() factory
│   │   │   ├── blocks/                      # Universal Visual Block Payload Schemas (`blockReferences`):
│   │   │   │   ├── Hero.ts                  # HeroBlock schema (plus FeatureGrid, FeatureSplit, PricingTable,
│   │   │   │   └── index.ts                 # StatsBand, LogoCloud, FAQAccordion, ContactForm, CollectionQuery)
│   │   │   ├── components/                  # UI primitives, admin shell, host presenters & client islands:
│   │   │   │   ├── ui/                      # SHARED pure shadcn/ui Base UI primitives (ZERO @payloadcms/* imports)
│   │   │   │   ├── ai/                      # ADMIN-ONLY AI controls (DynamicModelDropdown.tsx, DynamicModelDropdownField.tsx, AiBatchTriggerCard.tsx, UndoBatchCard.tsx)
│   │   │   │   ├── ai-elements/             # ADMIN-ONLY Base UI AI primitives (chat, prompt-input, reasoning, tool, checkpoint, confirmation, trace)
│   │   │   │   ├── kibo/                    # ADMIN-ONLY Kibo UI upload primitives (Dropzone.tsx)
│   │   │   │   ├── admin-shell/             # ADMIN-ONLY WP-familiar shell (AdminSidebar{,Client}, TopUtilityBar{,Client}, RowQuickActions{,Client}, AdminSkinSwitcher, AdminGraphics, CommandPalette, DashboardView, PurgeCacheButton, QuickDraftCard, SiteHealthCard, AdminFrontendDock, PluginSandboxFrame)
│   │   │   │   ├── theme-customizer/        # ADMIN-ONLY theme customizer & Zone 3 gallery UI:
│   │   │   │   │   ├── ColorTokenPicker.tsx # 6-preset selector & Light/Dark oklch token editor
│   │   │   │   │   ├── CustomSettingsControls.tsx # Manifest customSettings dynamic controls
│   │   │   │   │   ├── CustomizerShell.tsx  # Split-pane live customizer shell
│   │   │   │   │   ├── LayoutControls.tsx   # Layout, scheme & reading-progress controls
│   │   │   │   │   ├── PreviewBridge.tsx    # Same-origin iframe preview message sender
│   │   │   │   │   ├── ThemeGallery.tsx     # Zone 1 & Zone 3 theme switcher gallery
│   │   │   │   │   └── TypographyControls.tsx # Font stack, typeset size/leading & radius controls
│   │   │   │   ├── schema-builder/          # ADMIN-ONLY visual schema builder & Door 3 DynamicEntryManager UI:
│   │   │   │   │   ├── CollectionEditor.tsx # Schema slug, storage engine & RBAC editor
│   │   │   │   │   ├── DynamicEntryManager.tsx # Door 3 dynamic entry CRUD table, modal & locale switcher
│   │   │   │   │   ├── FieldEditor.tsx      # 14-type field palette & Sheet inspector
│   │   │   │   │   ├── LiveJsonSchemaPreview.tsx # Live JSON Schema & TypeScript interface preview
│   │   │   │   │   ├── SchemaBuilderShell.tsx # Split-pane schema builder & locale settings shell
│   │   │   │   │   ├── TemplateLinker.tsx   # Puck template & LiveSlot token linker
│   │   │   │   │   └── ValidationRules.tsx  # ReDoS-guarded regex & scalar validation editor
│   │   │   │   ├── plugins/                 # ADMIN-ONLY plugin consent & dry-run diff UI (PluginConsentManager, DryRunViewer)
│   │   │   │   ├── backups/                 # ADMIN-ONLY BackupManagerClient UI
│   │   │   │   ├── blocks/                  # Host presentational block components, blockShared.ts, BlockRenderer & PuckPageRenderer
│   │   │   │   ├── lexical/                 # .typeset LexicalRenderer, CalloutBlock, CodeBlock, MediaBlock
│   │   │   │   ├── slots/                   # Developer <LiveSlot> wrappers (PriceField, StockBadge, ViewCounter, CartCountBadge)
│   │   │   │   ├── runtime/                 # HostReactBridge, ThemePreviewListener
│   │   │   │   ├── islands/                 # Universal Client State Islands (AppIslandShell, LiveSlot, AuthIsland, MemberAuthForm, memberAuthUtils.ts, CartDrawerIsland, SearchModalIsland)
│   │   │   │   ├── ThemeModeScript.tsx      # Zero-FOUC inline light/dark mode <head> script
│   │   │   │   └── LivePreviewWrapper.tsx   # Split-pane Payload live preview ((frontend-preview))
│   │   │   ├── themes/                      # Zone 1: Tier-1 Built-in Starter Themes (compiled natively):
│   │   │   │   └── editorial-newsroom/      # index.ts, theme.manifest.ts, templates/ (6), partials/ (13)
│   │   │   ├── db/                          # Dual-DB Engine Seam:
│   │   │   │   ├── index.ts                 # Runtime adapter switch based on DB_DRIVER
│   │   │   │   ├── resolveRuntimeDbModule.ts # Standalone .pnpm native DB driver deduplicator (@libsql/client, pg)
│   │   │   │   ├── migrations.ts            # Dual-dialect migration runner, rollback & WAL truncate checkpoint
│   │   │   │   ├── sqlite.ts                # Mode B: SQLite WAL (busyTimeout: 5000, pushDevSchema guard)
│   │   │   │   ├── postgres.ts              # Mode A: Postgres + PgBouncer + ACID
│   │   │   │   └── preflight.ts             # Mount-type & block storage verification guard
│   │   │   ├── globals/                     # ThemeTokens.ts, SiteSettings.ts, SystemSettings.ts, AISettings.ts
│   │   │   ├── lib/                         # Core utilities:
│   │   │   │   ├── utils.ts                 # Shared `cn()` class utility
│   │   │   │   ├── paths.ts                 # Canonical $CMS_DATA_DIR & SQLite path resolution
│   │   │   │   ├── worker.ts                # Worker identity & RAM/CPU auto-sizing helpers
│   │   │   │   ├── cms-mode.ts              # CMS_MODE flags & isSystemRoute exemptions
│   │   │   │   ├── ai/                      # providers.ts (BYOK AES-256-GCM + SSRF discovery), documentLocks.ts (423), ruleGate.ts (6-stage MCP gate), rollback.ts (< 5 s aiBatchId undo)
│   │   │   │   ├── auth/                    # access.ts (Stateless RBAC helpers) & sessionCache.ts (10 s worker-local session verify cache)
│   │   │   │   ├── cache/                   # purge.ts (signed v1 HMAC gateway purge client) & frontendMemoryCache.ts (worker SWR global/menu cache)
│   │   │   │   ├── jobs/{runner,lease}.ts   # Fenced job runner & SQLite/Postgres lease fencing
│   │   │   │   ├── admin/                   # requireAdminRole, renderAdminCustomView, guardCustomAdminView, capabilities, navConfig, editorLinks, duplicateSlugHook, telemetryClient, pluginRpcBridge, pluginSandboxDoc
│   │   │   │   ├── deploy/                  # coalescingQueue.ts (Scenario 7 single-active-build revision queue) , revisionQueue.ts (shared-state queue + webhook build adapter) & sharedState.ts (file-backed nonce store + cross-worker build lease)
│   │   │   │   ├── plugins/                 # consentGate.ts, trustedLoader.ts, dryRun.ts, paths.ts (2-runtime dispatcher & dry-run isolate) & bootPlugins.ts (boot-time trusted plugin loader)
│   │   │   │   ├── redirects/
│   │   │   │   │   ├── normalizePath.ts     # Dependency-free redirect `from` path normalizer
│   │   │   │   │   └── resolveRedirect.ts   # Live 301/302 redirect lookup & performConfiguredRedirectIfFound helper
│   │   │   │   ├── themes/                  # tokenCompiler, fontLoader, presets, paths, scanner, registry, editorialMapper
│   │   │   │   ├── seo/                     # Pure static Schema.org jsonLd.ts & metadata.ts
│   │   │   │   ├── lifecycle/               # quiesce.ts (in-flight writer drain) & hmac.ts (v1 replay-safe HMAC)
│   │   │   │   ├── runtime/                 # importMap.ts (deterministic Flight CSP hashes), themeBundleTrust.ts, esmBlockLoader.tsx
│   │   │   │   ├── schemas/                 # Dynamic schema lifecycle, DDL, query & LiveSlot modules:
│   │   │   │   │   ├── storageRegistry.ts   # Open StorageEngineDriver registry ('jsonb' base + 'table' pre-installed)
│   │   │   │   │   ├── validator.ts         # Zod blueprints + registerCustomFieldValidator hook (14 built-in types)
│   │   │   │   │   ├── ddl.ts               # Safe parameterized SQL DDL generator (ext_<slug>)
│   │   │   │   │   ├── migrationRunner.ts   # Atomic staged DDL & metadata publication runner
│   │   │   │   │   ├── pluginProvisioner.ts # Owner-aware idempotent plugin/theme schema provisioner
│   │   │   │   │   ├── schemaLifecycle.ts   # Trusted schema lifecycle service
│   │   │   │   │   ├── extQueryExecutor.ts  # Door 2 dual-engine query executor
│   │   │   │   │   └── liveSlotResolver.ts  # LiveSlot resolver with explicit liveSlotPublic opt-in
│   │   │   │   ├── backups/                 # Dual-driver backup provider, archive verification & encrypted S3 sync:
│   │   │   │   │   ├── provider.ts          # Unified BackupProvider interface (VACUUM INTO / pg_dump)
│   │   │   │   │   ├── storageRegistry.ts   # Open BackupStorageDriver registry ('local' base + 's3' pre-installed)
│   │   │   │   │   ├── diskPreflight.ts     # Backup disk space & destination preflight guard
│   │   │   │   │   ├── sqliteSnapshot.ts    # SQLite WAL-safe VACUUM INTO snapshotter
│   │   │   │   │   ├── postgresSnapshot.ts  # PostgreSQL pg_dump logical snapshotter
│   │   │   │   │   ├── zipExporter.ts       # Deterministic archive packager (DB snapshot + media/manifest)
│   │   │   │   │   ├── restoreVerifier.ts   # Isolated archive integrity & restore verification
│   │   │   │   │   ├── liveRestorer.ts      # Atomic 1-click live backup restorer, pre-restore snapshot & rollback
│   │   │   │   │   ├── s3Sync.ts            # Encrypted off-box S3/R2 backup upload & retention sync
│   │   │   │   │   ├── scheduler.ts         # Backup scheduler dispatching fenced Jobs
│   │   │   │   │   ├── scheduleStore.ts     # Persistent backup schedule & retention state store
│   │   │   │   │   └── secretCrypto.ts      # Server-side envelope encryption for S3 credentials
│   │   │   │   └── setup/                   # First-boot wizard contracts, lockfile, bootstrapToken, archetypes & seeder:
│   │   │   │       ├── contracts.ts         # Browser-safe Zod schemas & archetype metadata
│   │   │   │       ├── lockfile.ts          # Atomic .installed marker & ownership-verified .installed.lock
│   │   │   │       ├── bootstrapToken.ts    # One-time setup token lifecycle & timing-safe verification
│   │   │   │       ├── archetypes.ts        # Unified 5-archetype registry (+ archetypes/*.ts: types, editorialNewsroomSeed, businessAgencySeed, directoryListingsSeed, storefrontShopSeed, headlessApiSeed)
│   │   │   │       ├── seedData.ts          # Transactional batch archetype seeder
│   │   │   │       └── wizard.ts            # Authoritative DB singleton orchestrator & crash recovery
│   │   │   ├── mastra/                      # Apache-2.0 @mastra/core@1.86.0 autonomous AI runtime & leased workflows (v2w4):
│   │   │   │   ├── index.ts                 # SSRF-guarded fetch, Mastra runtime factory & Jobs lease runner
│   │   │   │   ├── llmClient.ts             # Real BYOK LLM invocation client with deterministic offline fallback
│   │   │   │   ├── aiBatchJob.ts            # 'ai_batch' Jobs handler running the Mastra workflows
│   │   │   │   ├── aiBatchWorker.ts         # Single-timer claimer that runs queued 'ai_batch' jobs through the leased runner
│   │   │   │   ├── mastra.test.ts           # Autonomous DAG, quiesce checkpoint & approval staging unit suite
│   │   │   │   └── workflows/               # wpLexicalCleaner.ts, seoNewsroom.ts, aiLiveDesigner.ts
│   │   │   ├── hooks/                       # purgeGateway.ts (HMAC O(1) version bump), duplicateSlug.ts & pluginDispatch.ts (plugin afterChange/afterDelete dispatch)
│   │   │   ├── proxy.ts                     # CMS_MODE gating, per-plane CSP, CSRF & visual auth/draft rewrite -> (frontend-preview)
│   │   │   ├── payload.config.ts            # Central Payload 3.94.2 configuration
│   │   │   └── payload-types.ts             # Generated Payload TypeScript collection & global contracts
│   │   ├── components.json                  # Base UI / shadcn component generator config
│   │   ├── postcss.config.mjs               # Tailwind CSS v4 PostCSS plugin config
│   │   ├── next.config.ts                   # output: 'standalone', .wasm outputFileTracingIncludes, sandbox-shim rewrites & /setup no-store headers
│   │   ├── eslint.config.mjs                # Plane isolation & import boundary rules
│   │   ├── vitest.config.ts                 # Vitest config + payloadPuckClientShim alias
│   │   ├── playwright.config.ts             # Standalone Playwright config
│   │   ├── tsconfig.json                    # Extends tsconfig.base.json with @/* aliases
│   │   └── package.json
│   │
│   └── gateway/                             # Go 1.27.4 Permanent Edge Gateway & Supervisor
│       ├── cmd/
│       │   └── gateway/                     # Entrypoint (main.go, main_test.go — Ports 80/443, Let's Encrypt autocert)
│       ├── internal/
│       │   ├── config/                      # Typed env/CLI config loader & disk/RAM settings
│       │   ├── gateway/                     # app.go — Composable router, deferredSQLiteReader, barrier/deploy wiring & 4-phase shutdown
│       │   ├── barrier/                     # barrier.go — Bounded Write-Hold Barrier (<= 2 MiB, <= 500 FIFO queue) & worker quiesce coordinator
│       │   ├── proxy/                       # Upstream reverse proxy, /_themes/*, /_plugins/*, balancer, signed purge & certstorage_valkey.go (distributed certmagic storage)
│       │   ├── cache/                       # L1 otter/v2 RAM (<1ms) + L2 NVMe/Valkey + route_tree.go + SWR + Auth Bypass
│       │   ├── singleflight/                # 10,000:1 thundering herd collision reducer & dynamic micro-TTL
│       │   ├── hydrator/                    # Hybrid LiveSlot edge hydrator (HTML + API), custom_resolvers.go & capture.go (per-request telemetry capture)
│       │   ├── supervisor/                  # Worker pool manager, disk guard, manifest.go, deployer.go, supervisor.go (<1ms Dual-Pool swap) & rollback.go (60s auto-rollback)
│       │   ├── telemetry/                   # W3C OTel traceparent, Prometheus /internal/metrics & parquet_sink.go (non-blocking X-Gateway-HMAC batch emitter)
│       │   └── egress/                      # Post-DNS SSRF firewall (blocks RFC1918 & 169.254.169.254)
│       ├── go.mod
│       └── go.sum
│   │
│   └── analytics/                           # Go 1.27.4 / DuckDB Parquet Analytics Reader, Atomic Writer, CLI & --serve HTTP Daemon
│       ├── cmd/
│       │   └── analytics/                   # CLI & `--serve` daemon entrypoint (main.go — stdout JSON CLI or loopback 127.0.0.1:4010 server)
│       ├── internal/
│       │   ├── api/                         # server.go — HMAC-authenticated ingest (`/internal/telemetry/ingest`), OLAP queries (`/internal/analytics/*`) & `/internal/metrics`
│       │   └── duckdb/                      # schema.go (V1/V2 3-layer schema & PII scrubber), writer.go (atomic ZSTD Parquet writer & pruner), reader.go (read-only 3-layer OLAP reader)
│       ├── go.mod
│       └── go.sum
│
├── packages/                                # Shared Monorepo TypeScript Packages
│   ├── sdk/                                 # Shared TS contracts & manifest Zod schemas (`@sartham/sdk`)
│   │   ├── src/
│   │   │   ├── index.ts                     # Root package barrel
│   │   │   ├── contracts.ts                 # MediaAsset, AuthorProfile, ArticleData, ThemeManifest, IslandProps
│   │   │   ├── telemetry.ts                 # V1/V2 3-layer telemetry schemas, PII scrubber & bounded TelemetryBuffer
│   │   │   ├── deploy/                      # releaseManifest.ts (off-box ReleaseManifest & X-Gateway-HMAC contracts)
│   │   │   ├── themes/                      # Theme contracts, CSS token sanitizer & manifest Zod schema (contracts.ts, tokens.ts, manifestSchema.ts, index.ts)
│   │   │   ├── features/                    # Core module & migrator contracts (menus.ts, seo.ts, forms.ts, paywalls.ts, migrator.ts)
│   │   │   ├── schemas/                     # customEntryContracts.ts (14 built-in field types, localized schema/entry contracts, plugin manifest contracts)
│   │   │   └── backups/                     # backupContracts.ts (archive DTOs, BackupStorageDriver contracts)
│   │   ├── package.json
│   │   └── tsconfig.json
│   ├── sandbox/                             # QuickJS-Wasm Micro-Sandbox & Capability Bitmask (`@cms/sandbox`)
│   │   ├── src/
│   │   │   ├── index.ts                     # Root package barrel
│   │   │   ├── runtime.ts                   # QuickJS-Wasm 0.32.0 RELEASE_SYNC wrapper, 50ms watchdog, 16MB heap cap & DNS-pinned SSRF fetch/crypto bridge
│   │   │   ├── pool.ts                      # FIFO isolate pool, poisoned-isolate replacement & quiesce drain tracking
│   │   │   ├── manifest.ts                  # Plugin manifest Zod parser & MIT/Apache-2.0/BSD-3-Clause gate
│   │   │   └── permissionCache.ts           # < 100ns RAM capability bitmask & HARD_BLOCKED_PLUGIN_COLLECTIONS
│   │   ├── package.json
│   │   ├── tsconfig.json
│   │   └── vitest.config.ts
│   └── cli/                                 # `mycms` Developer & Migration CLI (`@sartham/cli` — Implemented in `v2w2`)
│       ├── bin/
│       │   └── mycms.mjs                    # Node ESM CLI shim entrypoint (`bin.mycms`)
│       ├── src/
│       │   ├── index.ts                     # CLI subcommand router (`build`, `migrate-server`)
│       │   ├── commands/                    # build.ts, migrate-server.ts
│       │   └── lib/                         # validateManifest.ts, securityScan.ts, bundleEsm.ts, compileTailwind.ts, sshSync.ts, migrationOrchestrator.ts
│       ├── package.json
│       ├── tsconfig.json
│       └── vitest.config.ts
│
├── deploy/                                  # Zero-Build Runtime, Mode A/B Stacks, Off-Box CI/CD & Litestream (`v2w2`, `v2w3`)
│   ├── README.md                            # Copy instructions for GitHub Actions templates
│   ├── Dockerfile.runtime                   # Multi-stage zero-build runtime container (< 180 MB, non-root)
│   ├── entrypoint.sh                        # Litestream auto-recover & SIGTERM graceful entrypoint
│   ├── docker-compose.vps.yml               # Mode B VPS stack (SQLite WAL + Litestream + /var/cms/shared)
│   ├── docker-compose.cloud.yml             # Mode A Cloud stack (Postgres + PgBouncer + Valkey + R2)
│   ├── ecosystem.config.cjs                 # PM2 fork cluster config (CMS_WORKERS=auto)
│   ├── build-standalone.sh                  # Cross-platform POSIX off-box release builder
│   ├── build-standalone.ps1                 # Windows PowerShell off-box release builder
│   ├── litestream.yml                       # Litestream v0.5.7 WAL replication config (`sync-interval: 1s`, `retention: 72h`)
│   ├── systemd/
│   │   └── cms.service                      # Bare-metal systemd unit (User=cms, /var/cms/current)
│   ├── tests/
│   │   └── docker_smoke.test.ts             # Turnkey appliance & Compose smoke test suite
│   └── github-workflows/
│       ├── ci.yml                           # Lint, typecheck & unit test workflow template
│       └── build-release.yml                # Off-Box Build Factory workflow template
│
├── starters/                                # Zone 2 Isolated Starter Kits (Excluded from Next.js/workspace)
│   ├── theme-shop-demo/                     # Demo shop theme starter (Puck + Tailwind v4)
│   └── plugin-hello-world/                  # Demo Wasm + sandboxed React UI plugin starter
│
├── data/                                    # Zone 3: Persistent Runtime Data ($CMS_DATA_DIR, Ignored by Git)
│   ├── .installed                           # Setup lockfile (created on boot setup completion)
│   ├── .installed.lock                      # Ephemeral ownership-verified setup mutex (auto-removed)
│   ├── .setup-token                         # Ephemeral one-time bootstrap token (consumed on setup completion)
│   ├── cms.db                               # Mode B SQLite WAL database
│   ├── backups/                             # Runtime backup storage ($CMS_DATA_DIR/backups/*)
│   │   ├── catalog.json                     # Trusted archive metadata catalog
│   │   ├── snapshots/                       # Staged SQLite/Postgres DB snapshots
│   │   └── archives/                        # Exported & verified backup ZIP archives
│   ├── uploads/                             # Local media asset directory (Mode B)
│   ├── telemetry/                           # Telemetry data directory
│   ├── themes/                              # Installed runtime themes (served by Go /_themes/* or dev fallback)
│   └── plugins/                             # Installed runtime plugins (V2)
│
├── assets/                                  # Static repo assets (not shipped in the runtime image)
│   └── readme/                              # README screenshots (PNG frames from the Playwright e2e recordings)
│
├── benchmarks/                              # Standalone CMS vs. WordPress k6 load & breakpoint benchmark suite
│   ├── configs/                             # Equal-treatment Nginx & PHP-FPM templates
│   ├── k6/                                  # Grafana k6 open-loop & closed-loop workload suite
│   ├── results/latest/                      # Empirical JSON summaries & environment metadata
│   ├── scripts/                             # Stack lifecycle, seeding, migration & analysis runners
│   ├── BENCHMARK_REPORT.md                  # Empirical head-to-head benchmark report
│   └── README.md                            # Reproduction guide & equal-treatment controls
│
├── docs/                                    # Architectural specifications and plans
│   ├── plans/
│   │   ├── 2026-11-23-theme-architecture-and-implementation-plan.md # Historical Phase 2 theme/admin design spec
│   │   ├── 2026-11-24-dual-engine-dynamic-storage.md                # Historical dual-engine storage design spec
│   │   ├── 2026-11-24-dynamic-caching-and-pluggable-blocks.md       # Historical route caching & LiveSlot design spec
│   │   ├── 2026-12-01-cms-vs-wordpress-bottleneck-audit.md          # Empirical CMS vs. WordPress bottleneck audit & V2-M8 architecture
│   │   ├── POST-IMPLEMENTATION-RECONCILIATION.md # Post-V1 ledger & historical-doc mapping
│   │   ├── milestone-v1-*/                  # 9 authoritative V1 milestone plan & OUTPUTS.md folders
│   │   └── milestone-v2-*/                  # 8 authoritative V2 milestone plan & OUTPUTS.md folders (`milestone-v2-m1` .. `milestone-v2-m8`)
│   ├── tasks/                               # Non-authoritative task index & roadmap overview
│   └── M1-REVIEW.md .. M6-REVIEW.md         # Historical AI review notes (superseded by milestone-v1-*/)
│
├── scripts/                                 # Verification, Packaging & Workspace Tooling
│   ├── check-theme-licenses.ts              # Commercial license & exact-pin dependency guard
│   ├── package-standalone.ts                # Standalone `.tar.gz` + `release.json` packager & purity scanner (`v2w2`)
│   ├── test-workspace.ts                    # Targeted workspace test helper
│   └── verify-milestone-v1.ts               # Master V1 verification & OUTPUTS.md completeness runner
│
├── AGENTS.md                                # Repository operating directives (symlink to AGENT.md)
├── OUTPUTS.md                               # Master 17-milestone API contract registry index
├── FEATURES.md                              # Emergent features & plan upgrades log
├── later-used.md                            # Staged follow-ups & continuation notes
├── plan-rules.md                            # Mandatory plan authoring & reconciliation rules
├── directory-blueprint.md                   # Canonical monorepo directory blueprint
├── README.md                                # Monorepo overview & quickstart guide
├── cms                                      # Turnkey appliance CLI wrapper (start|stop|status|logs|update|verify)
├── cms.ps1                                  # Windows PowerShell turnkey appliance CLI wrapper
├── .gitignore                               # Ignores node_modules, .next, dist, data/*.db*, data/uploads/*, data/telemetry/*
├── .npmrc                                   # shamefully-hoist=false, strict-peer-dependencies=false
├── package.json                             # Monorepo root package.json
├── pnpm-workspace.yaml                      # apps/*, packages/*
└── tsconfig.base.json                       # Shared strict TypeScript base config
```

</details>

| Top-level path | Role |
|---|---|
| `/apps/gateway` | Go edge gateway and supervisor |
| `/apps/cms` | Next.js and Payload CMS |
| `/apps/analytics` | Go and DuckDB analytics |
| `/packages/sdk` | Shared contracts (`@sartham/sdk`) |
| `/packages/sandbox` | QuickJS-Wasm sandbox (`@cms/sandbox`) |
| `/packages/cli` | `mycms` developer CLI (`@sartham/cli`) |
| `/deploy` | Runtime image, Compose stacks, systemd, Litestream, workflow templates |
| `/starters` | Theme and plugin starter kits |
| `/benchmarks` | k6 benchmark harness |
| `/.kiro` | Specs and steering |

---

## How it was built with Kiro

The project followed a specification-driven workflow: architecture plans, API contracts and milestone dependencies first, then Kiro requirements, designs and implementation tasks, parallel development, integration, tests and reviews, and a container release.

```mermaid
flowchart LR
    A[Vision and Planning] --> B[Kiro Requirements]
    B --> C[Technical Design]
    C --> D[Implementation Tasks]
    D --> E[Parallel Development]
    E --> F[Integration]
    F --> G[Tests and Reviews]
    G --> H[Container Release]
    G -->|Issues found| C
```

Seventeen milestones cover V1 (foundation, CMS, modules, dynamic schemas, infrastructure, setup) and V2 (plugins, AI, migration, operations, distribution, analytics, commerce, optimization). Steering documents hold the architecture rules, coding standards, testing expectations and benchmark policy.

[Specs](.kiro/specs) · [Steering](.kiro/steering) · Built for **KiroWeen**.

---

## Local development

Requirements: Node.js 24 or newer, pnpm 12.25.1, Go 1.27.4, PostgreSQL 17 (optional).

```bash
git clone https://github.com/vkk5880/Sartham.git
cd Sartham
pnpm install --frozen-lockfile
pnpm dev                       # http://localhost:3000/setup
```

Minimum environment: `PAYLOAD_SECRET` (32+ characters), `DB_DRIVER` (`sqlite` or `postgres`), `CMS_DATA_DIR`, and `DATABASE_URL` for PostgreSQL.

```bash
cd apps/gateway && go run ./cmd/gateway     # gateway
pnpm typecheck && pnpm lint                 # checks
cd apps/gateway && go test -race ./...      # Go tests
```

Full test suites, `next build`, release builds, image publishing and benchmarks run through manually triggered GitHub Actions workflows.

---

## Security

Role-based access control, document locking, encrypted AI credentials, sandboxed plugins, restricted egress, signed internal deployment operations, audit logging and private cache policies. Report vulnerabilities privately through GitHub Security Advisories (Security tab, "Report a vulnerability").

## License

GNU Affero General Public License v3.0. See [LICENSE](LICENSE).

<div align="center">

**Sartham. Build dynamically. Serve at static speed. Stay in control.**

[Docker Hub](https://hub.docker.com/r/vijay5880/sartham) · [GitHub Packages](https://github.com/vkk5880/Sartham/pkgs/container/sartham) · [Star the repository](https://github.com/vkk5880/Sartham) · [Report an issue](https://github.com/vkk5880/Sartham/issues)

</div>
