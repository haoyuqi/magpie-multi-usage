# Code Standards

## Runtime and dependencies

- **Pure ESM, zero runtime dependencies**: Every module in `src/` and `test/` uses standard ES modules and Node/Bun built-ins only (`node:crypto`, `node:fs/promises`, `node:http`, `node:os`, `node:path`, `node:test`, `node:assert/strict`).
- **Dual-runtime compatibility (Bun + Node)**: Production code targets Magpie's bundled Bun plugin host and must run identically under Node 22+ and Bun without native addons or runtime-specific shims.
- **English-only repository**: Source code, comments, tests, documentation, and commit messages stay in English. Localized strings are permitted only in `package.json` Magpie metadata (`magpie.summary`, `magpie.page.titles`) and UI i18n dictionaries (`src/ui/view-model.mjs`, `src/ui/app.js` language toggle).

## Data integrity and error handling

- **Failed read, parse, or hash means unknown, never empty**: Always use `readJsonStrict()` from [src/atomic-fs.mjs](../src/atomic-fs.mjs). Treat `status: "missing"` as absent, and treat `status: "error"` as an explicit failure so corrupted `config.json`, `credentials.json`, `state.json`, ledgers, or Magpie `settings.json` are never silently overwritten with defaults or empty data.
- **Atomic writes only**: Persist all plugin JSON state and remote cache files via `writeJsonAtomic()` (unique sibling temp file, `sync()`, explicit POSIX mode, atomic `rename()`). Never write directly over live state files.
- **Deterministic hashing**: Use `sha256CanonicalJson()` over content-only snapshot fields (excluding volatile `revision` and `updatedAt`) so unchanged monthly aggregates produce identical hashes and trigger zero writes.
- **Per-device fault isolation**: Remote sync in [src/sync-engine.mjs](../src/sync-engine.mjs) runs per device with bounded concurrency and `Promise.allSettled`-style isolation. When one device fails (timeout, bad payload, hash mismatch, or HTTP error), preserve its last-good cached manifest and monthly snapshots untouched and mark it `stale` or `error`.
- **Change scope**: Follow every behavior change across its full call path and fix sibling cases of the same bug pattern in the same PR.

## Security and Magpie boundaries

- **Zero Magpie decryption keys and zero writes to Magpie**: Never read `.magpie-backup`, `.magpie-usage`, `providers.json`, `logins.json`, `sync.json`, or `plugin-auth.json`, and never write inside `~/.config/magpie/*`.
- **Dedicated private GitHub repository gate**: [src/github-store.mjs](../src/github-store.mjs) must verify `repo.private === true` before reading or writing, rejecting public repositories with `PUBLIC_REPO_REFUSED`. Writes are restricted strictly to `<prefix>/<selfDeviceId>/`, follow two-phase publish (changed `<YYYY-MM>.json` files before `manifest.json`), and never delete other devices' files.
- **Read-only headless hook**: [hooks.mjs](../hooks.mjs) exports only async `onResponse` (never `onRequest`), must never throw or delay inference, and must work without `index.mjs` having been started.
- **Magpie sandbox launcher (`page/`)**: `page/index.html` and `page/boot.js` run under `sandbox="allow-scripts"` and `connect-src 'none'`: zero inline scripts, zero `fetch`/`XHR`/`WebSocket`/`localStorage`/`cookie` usage, navigating only via `location.replace(...)` after reading `_magpie/bridge.js`.
- **Local HTTP service (`src/http-server.mjs`)**:
  - Binds strictly to `127.0.0.1` and enforces loopback client address, loopback `Host`, and absent/`null`/same-origin `Origin`.
  - Requires `Sec-Fetch-Mode: navigate` (or plain-HTTP `magpie web --lan` HTML navigation: absent `Sec-Fetch-Mode`, absent `Origin`, and `Accept: text/html`) on token-bearing `GET /` and `GET /index.html`, injecting `window.__MULTI_USAGE_TOKEN__` with a per-response CSP nonce and never setting `Set-Cookie` or `Access-Control-Allow-Origin`.
  - Authenticates all `/api/*` routes (except anonymous `GET /api/health`) via `X-Multi-Usage-Token` using constant-time comparison (`crypto.timingSafeEqual`).
  - Handles `EADDRINUSE` during Magpie rolling restarts asynchronously with exponential backoff without blocking plugin load.
  - Serves only allowlisted static UI files (`app.css`, `app.js`, `view-model.mjs`) and keeps all frontend asset/API requests relative (`./`) for `magpie web` subpath proxy compatibility.
- **Safe UI rendering (`src/ui/`)**: Build all DOM and SVG elements using `document.createElement`, `document.createElementNS`, and `textContent`. Never assign untrusted data or template strings to `innerHTML` or `outerHTML`, and keep all fetch calls relative (`./api/*`).
- **Loopback-only Magpie ingestion**: `resolveGatewayBaseUrl()` accepts only loopback origins (`127.0.0.1`, `localhost`, `::1`, after rewriting wildcard bind addresses `0.0.0.0`/`::` to `127.0.0.1`).
- **Allowlisted ledger fields**: `normalizeFeedRow()` in [src/aggregator.mjs](../src/aggregator.mjs) keeps only non-sensitive usage counters and labels (`id`, `t`, `day`, `month`, `agent`, `provider`, `model`, `in`, `out`, `cacheRead`, `cacheWrite`, `cost`, `status`, `canceled`, `via`), dropping prompts, responses, headers, and account metadata.
- **Secret isolation**: `sanitizeConfig()` drops unknown and secret keys so PATs never enter `config.json` or `plugins.json`. Store PATs only in `0600` `<dataDir>/credentials.json` or `MAGPIE_MULTI_USAGE_GITHUB_TOKEN`, redact PATs from sanitized error strings, and expose only masked hints (`maskToken()`) in public config views.

## Token accounting and deduplication

- **No cache double-counting**: Keep `cacheRead` and `cacheWrite` separate from `input`, and compute `totalTokens = input + output + cacheRead + cacheWrite`.
- **Forwarding deduplication**: Exclude rows where `via !== ""` when `filterForwarded` is enabled (default), recording the count in `excludedForwarded`.
- **Error counting**: Count a row as an error only when `!row.canceled && (row.status >= 400 || row.status === 0)`.

## Testing standards

- **Offline and isolated**: Tests must never touch real `HOME`, `~/.config/magpie`, or live external networks. Always create disposable temp directories (`fs.mkdtemp`) and clean them up in `finally`.
- **Resource cleanup**: Close every ephemeral HTTP server and clear every timer created by a test before the test exits.
- **Dual-runtime verification**: Run both `node --test test/*.test.mjs` and `bun test test/` with an isolated `HOME` (e.g., `HOME=$(mktemp -d)`) inside the development container and in GitHub Actions CI before merging a PR.
- **Red-before-fix**: Every new security guard or bug fix must include a test that fails when the guard or fix is removed.
