# Code Map

## Repository structure

| Path | Layer | Responsibility | Key invariants |
| --- | --- | --- | --- |
| [package.json](../package.json) | Manifest | Magpie plugin manifest (`magpie.page`, `magpie.page.service`, `magpie.hooks`, `options`) | Pure ESM, zero runtime npm dependencies, `permissions: []`, zero secret keys in `options` |
| [index.mjs](../index.mjs) | Service Entrypoint | Magpie OpenCode v1 `server(input, options)` entrypoint | Importing never binds a port; lazily starts local service once using shared `SyncEngine` and isolated `input.directory` |
| [hooks.mjs](../hooks.mjs) | Hook Entrypoint | Headless async `onResponse` trigger for debounced background publishing | Exports `onResponse` only (never `onRequest`); never throws or blocks; shares `SyncEngine` without requiring HTTP server startup |
| [page/index.html](../page/index.html) | Launcher | Sandboxed Magpie iframe launcher shell | Zero inline scripts; `connect-src 'none'` compatible; loads `_magpie/bridge.js` and `boot.js` |
| [page/boot.js](../page/boot.js) | Launcher | Reads `_magpie/bridge.js` metadata and redirects to `magpie.service` or `127.0.0.1:<port>` | Zero `fetch`/`XHR`/`WebSocket`/`localStorage`/`cookie` usage; navigates only via `location.replace` |
| [page/icon.svg](../page/icon.svg) | Launcher | Monochrome `currentColor` SVG icon for Magpie sidebar | Static `16x16` viewBox SVG |
| [src/atomic-fs.mjs](../src/atomic-fs.mjs) | Storage | Atomic temp-file + rename writes, strict JSON reads, canonical JSON, and SHA-256 helpers | `readJsonStrict` separates `missing` from `IO_ERROR`/`PARSE_ERROR`; never treats corrupt JSON as empty |
| [src/config.mjs](../src/config.mjs) | Config & Secrets | Resolves `magpieConfigDir` and isolated `dataDir`, validates settings, manages `0600` `credentials.json` and env PAT | Strips secret keys from `config.json`; `getPublicConfigView` never returns raw PATs; throws on corrupt config/credentials |
| [src/magpie-client.mjs](../src/magpie-client.mjs) | Local Ingestion | Discovers local loopback gateway, resolves persistent device ID, pulls incremental usage feed into monthly JSON ledgers | Strictly read-only toward Magpie; enforces loopback gateway URL; handles `deleted` tombstones and `410`/`400` cursor rebuilds |
| [src/aggregator.mjs](../src/aggregator.mjs) | Aggregation | Normalizes rows, applies `via` deduplication, builds `schemaVersion: 1` monthly snapshots and manifests, aggregates multi-device ranges | Strips unapproved row fields; `totalTokens = input + output + cacheRead + cacheWrite`; content hash excludes volatile `revision`/`updatedAt` |
| [src/github-store.mjs](../src/github-store.mjs) | Remote Relay | Dedicated private GitHub Contents API adapter with repo safety gate, two-phase publish, conflict retry, and ETag/hash incremental pull | Refuses `private !== true` (`PUBLIC_REPO_REFUSED`) before any read/write; restricts writes strictly to `<prefix>/<deviceId>/`; validates remote schemas and content hashes |
| [src/sync-engine.mjs](../src/sync-engine.mjs) | Orchestration | Single-flight push/pull, debounced background publish, bounded-concurrency remote sync, and read-time aggregation | Zero GitHub writes when unchanged or `pushEnabled: false`; preserves last-good cache on partial/total failures; exposes process-wide shared engine |
| [src/http-server.mjs](../src/http-server.mjs) | Local HTTP Service | `127.0.0.1` HTTP server, security guards, token bootstrap, `/api/*` routes, static UI serving, and rolling-restart `EADDRINUSE` recovery | Binds strictly to `127.0.0.1`; enforces loopback `Host`/`Origin`/navigation checks and per-process `X-Multi-Usage-Token`; never sets cookies or echoes PATs |
| [src/ui/index.html](../src/ui/index.html) | UI | Responsive dashboard layout and Settings slide-over drawer | Relative `./` asset URLs; bootstrap token injected with per-response CSP nonce |
| [src/ui/app.css](../src/ui/app.css) | UI | Light/dark theme styles inheriting `--magpie-*` tokens | Pure CSS, zero external assets; marks status with dots/swatches |
| [src/ui/view-model.mjs](../src/ui/view-model.mjs) | UI View-Model | Pure formatters, EN/ZH i18n catalog, stacked daily SVG chart geometry, and warning extraction | Pure ESM, zero DOM dependency, directly testable in Node and Bun |
| [src/ui/app.js](../src/ui/app.js) | UI Controller | Fetches `./api/*` with `X-Multi-Usage-Token`, renders KPIs, device table, SVG trend, top models/agents, and Settings drawer | Strictly relative `./api/*` requests; zero `innerHTML`/`outerHTML` (DOM built via `textContent` and `createElementNS`) |
| [.github/workflows/ci.yml](../.github/workflows/ci.yml) | CI | Dual-runtime GitHub Actions offline test workflow (`Test (Node 24)`, `Test (Bun)`, and `CI result`) | Runs with isolated `HOME=$(mktemp -d)` and read-only token permissions |
| [test/atomic-fs.test.mjs](../test/atomic-fs.test.mjs) | Tests | Verifies atomic writes, file modes, strict missing vs parse-error semantics, and canonical SHA-256 stability | Temp directories only |
| [test/config.test.mjs](../test/config.test.mjs) | Tests | Verifies manifest invariants, `dataDir` precedence, input validation, secret stripping, `0600` credentials, and public config masking | Temp directories only, isolated env |
| [test/magpie-client.test.mjs](../test/magpie-client.test.mjs) | Tests | Verifies gateway discovery, read-only device ID fallback, pagination, sensitive-field stripping, tombstones, `410` rebuild, and cursor stall protection | Ephemeral `127.0.0.1` fake server, temp directories only |
| [test/aggregator.test.mjs](../test/aggregator.test.mjs) | Tests | Verifies token accounting, `via` filtering, error counting, manifest coverage, range filters, and stale-device cache retention | Pure offline unit tests |
| [test/github-store.test.mjs](../test/github-store.test.mjs) | Tests | Verifies `PUBLIC_REPO_REFUSED`, two-phase month-then-manifest order, `409` conflict retry, ETag `304`, read-only token guard, and hash validation | Ephemeral `127.0.0.1` fake GitHub API |
| [test/sync-engine.test.mjs](../test/sync-engine.test.mjs) | Tests | Verifies idempotent double refresh (0 writes when unchanged), partial device failure cache retention, read-only viewer mode, and debounce cooldown | Ephemeral fake Magpie + fake GitHub API, temp directories only |
| [test/hooks.test.mjs](../test/hooks.test.mjs) | Tests | Verifies `hooks.mjs` exports only `onResponse` (never `onRequest`) and runs non-blocking standalone | Temp directories only |
| [test/http-server.test.mjs](../test/http-server.test.mjs) | Tests | Verifies `Host`/`Origin`/navigation/`X-Multi-Usage-Token` security checks, PAT non-disclosure, `EADDRINUSE` recovery, sandboxed launcher invariants, and `index.mjs` lifecycle | Loopback ephemeral ports, temp directories only |
| [test/ui-view-model.test.mjs](../test/ui-view-model.test.mjs) | Tests | Verifies UI formatters, EN/ZH i18n, stacked SVG geometry, device warnings, relative `./` paths, and zero `innerHTML` | Pure offline unit tests |
| [test/e2e-flow.test.mjs](../test/e2e-flow.test.mjs) | Tests | End-to-end HTTP + SyncEngine + fake Magpie + fake GitHub verification across setup, public-repo refusal, two-phase publish, idempotency, and remote failure cache retention | Loopback ephemeral ports, temp directories only |

## Local HTTP API routes (`src/http-server.mjs`)

- `GET /api/health` — anonymous health probe returning `{ ok: true, version }`.
- `GET /api/summary?range=today|7d|30d|all&device=all|<deviceId>` — token-authenticated aggregated multi-device summary.
- `POST /api/refresh` — token-authenticated immediate local ingest, optional push, and remote pull.
- `GET /api/config` — token-authenticated non-sensitive config view (`tokenConfigured`, `tokenSource`, masked `tokenHint`).
- `POST /api/config` — token-authenticated config update; empty `githubToken` preserves existing PAT, `clearToken: true` deletes `credentials.json`.
- `POST /api/test-connection` — token-authenticated non-mutating private-repo and branch reachability check.

## Runtime paths (plugin data directory)

All plugin-owned files live inside `<dataDir>` (resolved by `resolveDataDir` in [src/config.mjs](../src/config.mjs): `input.directory` -> `MAGPIE_MULTI_USAGE_DATA_DIR` -> `options.dataDir` -> `<magpieConfigDir>/plugin-data/magpie-multi-usage`):

- `<dataDir>/config.json` (`0600`): non-sensitive plugin settings (never contains PATs).
- `<dataDir>/credentials.json` (`0600`): GitHub PAT storage (unless supplied via `MAGPIE_MULTI_USAGE_GITHUB_TOKEN`).
- `<dataDir>/state.json` (`0600`): fallback persistent device ID, local feed cursor, push revision/hash cache, and remote device sync metadata/ETags.
- `<dataDir>/local-months/<YYYY-MM>.json` (`0600`): sanitized local ledger partitions keyed by Magpie row ID.
- `<dataDir>/local-row-index.json` (`0600`): compact `rowId -> YYYY-MM` index for tombstone deletions.
- `<dataDir>/remote-cache/<deviceId>/manifest.json` & `<YYYY-MM>.json` (`0600`): validated last-good snapshots for remote devices.

Read-only Magpie files (never written by this plugin):

- `<magpieConfigDir>/settings.json`: optional fallback `port` when `MAGPIE_ADDR` is not set.
- `<magpieConfigDir>/usage-computer.json`: optional persistent device `id` and `name`.
