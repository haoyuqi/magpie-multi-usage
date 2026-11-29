# Code Map

## Repository structure

| Path | Layer | Responsibility | Key invariants |
| --- | --- | --- | --- |
| [package.json](../package.json) | Manifest | Magpie plugin manifest (`magpie.page`, `magpie.page.service`, `magpie.hooks`, `options`) | Pure ESM, zero runtime npm dependencies, `permissions: []`, zero secret keys in `options` |
| [index.mjs](../index.mjs) | Service Entrypoint | Magpie OpenCode v1 `server(input, options)` entrypoint | Importing never binds a port; treats `input.directory` (`settings.Dir()`) strictly as read-only `magpieConfigDir`; clears startup singleton on terminal bind failure |
| [hooks.mjs](../hooks.mjs) | Hook Entrypoint | Headless Magpie gateway hook for debounced background publishing | Exports pure no-op pass-through `onRequest()` returning `undefined` (required by Magpie's Bun host loader) and non-blocking async `onResponse()`; shares the exact same `dataDir` and `SyncEngine` as `index.mjs` |
| [page/index.html](../page/index.html) | Launcher | Sandboxed Magpie iframe launcher shell | Zero inline scripts; `connect-src 'none'` compatible; loads `_magpie/bridge.js` and `boot.js` |
| [page/boot.js](../page/boot.js) | Launcher | Reads `_magpie/bridge.js` metadata and redirects to `magpie.service` or `127.0.0.1:<port>` | Zero `fetch`/`XHR`/`WebSocket`/`localStorage`/`cookie` usage; navigates only via `location.replace` |
| [page/icon.svg](../page/icon.svg) | Launcher | Monochrome `currentColor` SVG icon for Magpie sidebar | Static `16x16` viewBox SVG |
| [src/atomic-fs.mjs](../src/atomic-fs.mjs) | Storage | Atomic temp-file + rename writes, strict JSON reads, path containment guard, cross-process lockfile, canonical JSON, and SHA-256 helpers | `readJsonStrict` separates `missing` from `IO_ERROR`/`PARSE_ERROR`; `canonicalJson` preserves reserved keys like `__proto__`; `withFileLock` serializes cross-process mutations |
| [src/config.mjs](../src/config.mjs) | Config & Secrets | Resolves read-only `magpieConfigDir` and isolated `dataDir` outside `~/.config/magpie`, validates settings/tokens, manages `0600` `credentials.json` and env PAT | Strips secret keys from `config.json`; enforces `0600` mode on POSIX `credentials.json`; `getPublicConfigView` never returns raw PATs |
| [src/magpie-client.mjs](../src/magpie-client.mjs) | Local Ingestion | Discovers local loopback gateway, resolves persistent device ID, pulls incremental usage feed into monthly JSON ledgers under file lock | Strictly read-only toward Magpie; rejects HTTP redirects (`redirect: "error"`) and oversized responses; applies `rows`/`deleted` in `seq` order; rebuilds lost row index; handles `410`/`400` rebuilds |
| [src/aggregator.mjs](../src/aggregator.mjs) | Aggregation | Normalizes rows, validates calendar dates, applies `via` deduplication, builds `schemaVersion: 1` monthly snapshots/manifests, aggregates multi-device ranges | Strips unapproved row fields; uses null-prototype maps for `__proto__` safety; aligns `computeCacheHitRatio` with Magpie `cacheRead / (input + cacheRead + cacheWrite)` |
| [src/github-store.mjs](../src/github-store.mjs) | Remote Relay | Dedicated private GitHub relay using Git Data API single-commit atomic publishing and Contents/Blobs API pulls | Re-verifies `private === true` and immutable `repoId` before every read and ref update (`PUBLIC_REPO_REFUSED`); advances branch ref with CAS `force: false`; falls back to Git Blobs API for >1 MB files; rejects file prefix targets |
| [src/sync-engine.mjs](../src/sync-engine.mjs) | Orchestration | Single-flight ingest/push/pull, debounced background publish, target-scoped remote cache with staged generation commit, `304` self-healing, and read-time aggregation | Never mixes generations when a multi-month pull fails; keys cache & push state by `(repoId, branch, prefix)`; zero writes when unchanged or `pushEnabled: false` |
| [src/http-server.mjs](../src/http-server.mjs) | Local HTTP Service | `127.0.0.1` HTTP server, security guards, sandbox `Origin: null` CORS + `OPTIONS` preflight, token bootstrap, `/api/*` routes, and rolling-restart `EADDRINUSE` recovery | Binds strictly to `127.0.0.1`; enforces loopback `Host`/`Origin`/navigation checks; scoped CORS on JS modules and `/api/*` (never on HTML); explicit loopback CSP source for WebKit; upfront atomic validation on `POST /api/config`; settles `ready` cleanly on `close()` |
| [src/ui/index.html](../src/ui/index.html) | UI | Magpie-native usage dashboard layout (compact segmented toolbar, 4-tile `.stats` hairline grid, two-tone `.chart` bar card, Finder-style `.list` device rows, tabbed Agents/Models/Providers breakdown card, relay status footer, centered Settings modal) | Relative `./` asset URLs; inline empty favicon; bootstrap token injected with per-response CSP nonce |
| [src/ui/app.css](../src/ui/app.css) | UI | Magpie-aligned light/dark theme styles inheriting `--magpie-*` tokens with responsive breakpoints and `prefers-reduced-motion` support | Pure CSS, zero external assets; marks status with dots/tags; `.pill-btn-primary` keeps the `--accent` background on hover, and `:not(:disabled)` keeps hover feedback off disabled buttons |
| [src/ui/view-model.mjs](../src/ui/view-model.mjs) | UI View-Model | Pure formatters, EN/ZH i18n catalog, token mix breakdown (`buildTokenMix`), stacked daily chart geometry, and warning extraction | Pure ESM, zero DOM dependency, directly testable in Node and Bun |
| [src/ui/app.js](../src/ui/app.js) | UI Controller | Fetches `./api/*` with `X-Multi-Usage-Token`, auto-ingests local Magpie usage on boot (`push: false, pull: false`), renders 4-tile KPIs, hoverable two-tone daily bars, clickable device filter rows, tabbed Agents/Models/Providers list, relay footer, and Settings modal with persisted language selection | Strictly relative `./api/*` requests; zero `innerHTML`/`outerHTML`; request-generation guard against stale range/device responses; surfaces sync push/pull errors in Save & Sync |
| [.github/workflows/ci.yml](../.github/workflows/ci.yml) | CI | Dual-runtime GitHub Actions offline test workflow (`Test (Node 22)`, `Test (Node 24)`, `Test (Bun)`, and `CI result`), reusable via `workflow_call` | Runs with isolated `HOME=$(mktemp -d)` and read-only token permissions; Node jobs enforce the 100% coverage gate via `.github/scripts/coverage-gate.mjs` |
| [.github/scripts/coverage-gate.mjs](../.github/scripts/coverage-gate.mjs) | CI Helper | Pure-ESM coverage gate running the offline suite with coverage and failing unless every plugin source file (top-level `*.mjs` and `src/**/*.mjs`) stays at line >= 99% / branch >= 98% / funcs >= 99%; supports both the Node 22 TAP report (all files, stderr) and the Node >= 23 spec report (misses-only, stdout) | Never gates `test/`, `.github/`, or browser-only assets; required modules missing from the report (or failing an import smoke check) fail the gate |
| [.github/workflows/release.yml](../.github/workflows/release.yml) | Release | Tag-triggered (`v*`) release pipeline validating tag/version parity on `main`, running CI, publishing to npm with provenance (OIDC or `NPM_TOKEN`), generating bilingual AI release notes, and creating the GitHub Release; `workflow_dispatch` previews notes only | Never publishes on `workflow_dispatch`; idempotent against already-published npm versions and GitHub Releases |
| [.github/scripts/release-notes.mjs](../.github/scripts/release-notes.mjs) | Release Helper | Pure-ESM validator and bilingual EN/ZH AI release notes generator (`validate` and `generate` commands) | Enforces strict `vX.Y.Z` tag, `origin/main` ancestry, `package.json` version parity, HTTPS AI endpoint, full source coverage, and secret-leak rejection |
| [.github/scripts/release-notes.test.mjs](../.github/scripts/release-notes.test.mjs) | Tests | Offline unit tests for release tag validation, manifest runtime diffing, bilingual Markdown rendering, retry logic, and secret-leak guards | Zero live network calls, runs under both Node and Bun in CI |
| [test/helpers/fake-github.mjs](../test/helpers/fake-github.mjs) | Test Helper | In-memory fake GitHub server supporting repo metadata, branches, Contents API (`304`, >1 MB blob fallback), and Git Data API (blobs/trees/commits/CAS refs) | Loopback ephemeral port only |
| [test/*.test.mjs](../test/) | Tests | Offline unit, security, failpoint, and end-to-end test suites covering all modules | Zero external network, temp directories only, all servers/timers closed |

## Local HTTP API routes (`src/http-server.mjs`)

- `OPTIONS /api/*` — CORS preflight returning `204` with scoped `Access-Control-Allow-Origin` (`null` or validated loopback origin) before token auth.
- `GET /api/health` — anonymous health probe returning `{ ok: true, version }`.
- `GET /api/summary?range=today|7d|30d|all&device=all|<deviceId>` — token-authenticated aggregated multi-device summary.
- `POST /api/refresh` — token-authenticated immediate local ingest, optional push, and remote pull.
- `GET /api/config` — token-authenticated non-sensitive config view (`tokenConfigured`, `tokenSource`, masked `tokenHint`).
- `POST /api/config` — token-authenticated config update validating config and token upfront before writing; empty `githubToken` preserves existing PAT, `clearToken: true` deletes `credentials.json`.
- `POST /api/test-connection` — token-authenticated non-mutating private-repo and branch reachability check (fails with `BRANCH_NOT_FOUND` if the target branch is uninitialized).

## Runtime paths (plugin data directory)

All plugin-owned files live inside `<dataDir>` strictly outside `~/.config/magpie` (resolved identically by `index.mjs` and `hooks.mjs` via `resolveDataDir` in [src/config.mjs](../src/config.mjs): `MAGPIE_MULTI_USAGE_DATA_DIR` -> `options.dataDir` -> `$XDG_DATA_HOME/magpie-multi-usage` or `~/.local/share/magpie-multi-usage` on POSIX, `%LOCALAPPDATA%\magpie-multi-usage` on Windows):

- `<dataDir>/config.json` (`0600`): non-sensitive plugin settings (never contains PATs).
- `<dataDir>/credentials.json` (`0600`): GitHub PAT storage (unless supplied via `MAGPIE_MULTI_USAGE_GITHUB_TOKEN`).
- `<dataDir>/state.json` (`0600`): fallback persistent device ID, local feed cursor, target-scoped push state, and remote sync metadata/ETags.
- `<dataDir>/.sync.lock` (`0600`): cooperative cross-process lockfile serializing ledger and state writes.
- `<dataDir>/local-months/<YYYY-MM>.json` (`0600`): sanitized local ledger partitions keyed by Magpie row ID.
- `<dataDir>/local-row-index.json` (`0600`): compact `rowId -> YYYY-MM` index for tombstone deletions (auto-rebuilt if missing).
- `<dataDir>/remote-cache/<targetKey>/<deviceId>/current.json` & `generations/<genId>/{manifest.json,<YYYY-MM>.json}` (`0600`): atomically committed, hash-verified remote device generations scoped per `(repoId, branch, prefix)`.

Read-only Magpie files (never written by this plugin):

- `<magpieConfigDir>/settings.json`: optional fallback `port` when `MAGPIE_ADDR` is not set.
- `<magpieConfigDir>/usage-computer.json`: optional persistent device `id` and `name`.
