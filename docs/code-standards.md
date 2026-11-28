# Code Standards

## Runtime and dependencies

- **Pure ESM, zero runtime dependencies**: Every module in `src/` and `test/` uses standard ES modules and Node/Bun built-ins only (`node:crypto`, `node:fs/promises`, `node:http`, `node:os`, `node:path`, `node:test`, `node:assert/strict`).
- **Dual-runtime compatibility (Bun + Node)**: Production code targets Magpie's bundled Bun plugin host and must run identically under Node 22+ and Bun without native addons or runtime-specific shims.
- **English-only repository**: Source code, comments, tests, documentation, and commit messages stay in English. Localized strings are permitted only in `package.json` Magpie metadata (`magpie.summary`, `magpie.page.titles`), UI i18n dictionaries (`src/ui/view-model.mjs`), localized README translations (`README.zh-CN.md`), and bilingual release-note templates/tests (`.github/scripts/release-notes*.mjs`).

## Data integrity and error handling

- **Failed read, parse, or hash means unknown, never empty**: Always use `readJsonStrict()` from [src/atomic-fs.mjs](../src/atomic-fs.mjs). Treat `status: "missing"` as absent, and treat `status: "error"` as an explicit failure so corrupted `config.json`, `credentials.json`, `state.json`, ledgers, or Magpie `settings.json` are never silently overwritten with defaults or empty data.
- **Atomic writes, path containment, and cross-process locking**: Persist all plugin JSON state and cache files via `writeJsonAtomic()`. Validate all persisted month/device/generation identifiers before path joins and enforce `assertContainedPath()`. Serialize local ledger and `state.json` mutations across processes with `withFileLock(<dataDir>/.sync.lock)`.
- **Deterministic hashing and reserved keys**: Use `sha256CanonicalJson()` over content-only snapshot fields (excluding volatile `revision` and `updatedAt`) and null-prototype / `Object.defineProperty` maps so literal `"__proto__"` keys cannot pollute prototypes or disappear from hashes or breakdowns.
- **Atomic remote publish and staged remote cache commit**:
  - [src/github-store.mjs](../src/github-store.mjs) publishes all changed `<YYYY-MM>.json` files and `manifest.json` in a single atomic Git Data API commit with compare-and-swap (`force: false`) ref updates so readers never observe dangling manifest hashes.
  - [src/sync-engine.mjs](../src/sync-engine.mjs) stages downloaded remote months into a fresh `generations/<genId>/` directory and atomically flips `current.json` only after every required month passes schema and SHA-256 verification. On `304 Not Modified`, verify the committed generation's files and hashes before accepting it, self-healing if any file is missing or corrupt.
  - Key remote cache directories and push state by immutable `(repoId, branch, prefix)` so switching relay targets never mixes stale devices or ETags.
- **Per-device fault isolation**: Remote sync runs per device with bounded concurrency and `Promise.allSettled`-style isolation. When one device fails, preserve its last committed generation untouched and mark it `stale` or `error`.
- **Change scope**: Follow every behavior change across its full call path and fix sibling cases of the same bug pattern in the same PR.

## Security and Magpie boundaries

- **Zero Magpie decryption keys and zero writes to Magpie**: Never read `.magpie-backup`, `.magpie-usage`, `providers.json`, `logins.json`, `sync.json`, or `plugin-auth.json`, and never write inside `~/.config/magpie/*`. Treat `input.directory` passed by Magpie's plugin host (`settings.Dir()`) strictly as read-only `magpieConfigDir`; store all plugin data in the isolated `dataDir` outside `~/.config/magpie`.
- **Dedicated private GitHub repository gate**: [src/github-store.mjs](../src/github-store.mjs) re-verifies `repo.private === true` and immutable `repoId` directly against GitHub metadata before reads and immediately before every branch ref update, rejecting public repositories with `PUBLIC_REPO_REFUSED`. Writes are restricted strictly to `<prefix>/<selfDeviceId>/`. Note that GitHub's separate metadata check and ref update are not a single server-side transaction; repository privacy must also be protected via GitHub repository permissions.
- **Read-only headless hook**: [hooks.mjs](../hooks.mjs) exports a pure no-op pass-through `onRequest()` returning `undefined` (required by Magpie's Bun host loader to load `magpie.hooks` and invoke `onResponse`) and an async debounced `onResponse()` that never throws, mutates requests, or depends on `index.mjs` having started.
- **Magpie sandbox launcher (`page/`)**: `page/index.html` and `page/boot.js` run under `sandbox="allow-scripts"` and `connect-src 'none'`: zero inline scripts, zero `fetch`/`XHR`/`WebSocket`/`localStorage`/`cookie` usage, navigating only via `location.replace(...)` after reading `_magpie/bridge.js`.
- **Local HTTP service (`src/http-server.mjs`)**:
  - Binds strictly to `127.0.0.1` and enforces loopback client address, loopback `Host`, and absent/`null`/same-origin `Origin`.
  - Requires `Sec-Fetch-Mode: navigate` (or plain-HTTP `magpie web --lan` HTML navigation) on token-bearing `GET /` and `GET /index.html`, injecting `window.__MULTI_USAGE_TOKEN__` with a per-response CSP nonce and never setting `Set-Cookie` or `Access-Control-Allow-Origin` on HTML.
  - Supports Magpie's sandboxed opaque (`Origin: null`) iframe and `magpie web` response sandbox by handling `OPTIONS /api/*` (`204`) before token auth and returning narrowly scoped `Access-Control-Allow-Origin` (`"null"` or exact validated loopback origin, `Vary: Origin`) on JS modules (`/app.js`, `/view-model.mjs`) and `/api/*`.
  - Authenticates `/api/*` (except anonymous `GET /api/health` and `OPTIONS` preflight) via `X-Multi-Usage-Token` (`crypto.timingSafeEqual`). Consistent with Magpie's own loopback gateway, this boundary assumes a trusted single-user OS account on loopback.
  - Validates both config fields and optional token syntax upfront before writing on `POST /api/config`.
  - Handles `EADDRINUSE` during Magpie rolling restarts asynchronously with exponential backoff, settles `ready` cleanly on `close()`, and clears the startup singleton in `index.mjs` on terminal bind failure.
- **Safe UI rendering (`src/ui/`)**: Build all DOM and SVG elements using `document.createElement`, `document.createElementNS`, and `textContent`. Never assign untrusted data or template strings to `innerHTML` or `outerHTML`, keep all fetch calls relative (`./api/*`), guard async renders with a monotonic request generation counter, and report actual push/pull failures after Save & Sync.
- **Loopback-only Magpie ingestion**: `resolveGatewayBaseUrl()` accepts only loopback origins (`127.0.0.1`, `localhost`, `::1`, after rewriting wildcard bind addresses `0.0.0.0`/`::` to `127.0.0.1`). Feed requests pass `redirect: "error"` and enforce a bounded response size.
- **Allowlisted ledger fields**: `normalizeFeedRow()` in [src/aggregator.mjs](../src/aggregator.mjs) keeps only non-sensitive usage counters and labels, validates real Gregorian calendar dates and `day`/`month` consistency, and drops prompts, responses, headers, and account metadata.
- **Secret isolation**: `sanitizeConfig()` drops unknown and secret keys so PATs never enter `config.json` or `plugins.json`. Store PATs only in `0600` `<dataDir>/credentials.json` (refusing group/world-readable modes on POSIX) or `MAGPIE_MULTI_USAGE_GITHUB_TOKEN`, redact PATs from sanitized error strings, and expose only masked hints (`maskToken()`) in public config views.

## Token accounting and deduplication

- **No cache double-counting**: Keep `cacheRead` and `cacheWrite` separate from `input`, and compute `totalTokens = input + output + cacheRead + cacheWrite`.
- **Cache hit ratio**: Match Magpie's `Totals.HitRate()` (`cacheRead / (input + cacheRead + cacheWrite)`).
- **Forwarding deduplication**: Exclude rows where `via !== ""` when `filterForwarded` is enabled (default), recording the count in `excludedForwarded` (assumes originating Magpie nodes also report into the relay).
- **Error counting**: Count a row as an error only when `!row.canceled && (row.status >= 400 || row.status === 0)`.

## Testing standards

- **Offline and isolated**: Tests must never touch real `HOME`, `~/.config/magpie`, or live external networks. Always create disposable temp directories (`fs.mkdtemp`) and clean them up in `finally`.
- **i18n catalog coverage**: `MESSAGES.en` and `MESSAGES.zh` in [src/ui/view-model.mjs](../src/ui/view-model.mjs) must define the exact same key set, and every literal `t(lang, "key")` key referenced by [src/ui/app.js](../src/ui/app.js) must exist in both catalogs (enforced by `test/ui-view-model.test.mjs`).
- **Intentional non-ASCII fixtures**: Keep tests in English, except deliberately non-ASCII data exercising CJK/UTF-8 persistence or asserting the `zh` i18n catalog, each with a brief comment stating that intent (see the `deviceName` round-trip in `test/e2e-flow.test.mjs`).
- **Resource cleanup**: Close every ephemeral HTTP server and clear every timer created by a test before the test exits.
- **Dual-runtime verification**: Run both `node --test test/*.test.mjs` and `bun test test/` with an isolated `HOME` (e.g., `HOME=$(mktemp -d)`) inside the development container and in GitHub Actions CI (Node 22, Node 24, and Bun) before merging a PR.
- **Coverage gate**: Every plugin source file (top-level `*.mjs` and `src/**/*.mjs`) must stay at line >= 99%, branch >= 98%, and function >= 99% coverage. [.github/scripts/coverage-gate.mjs](../.github/scripts/coverage-gate.mjs) runs the offline suite with coverage and fails below those thresholds; it is enforced by the `Test (Node 22)` and `Test (Node 24)` CI jobs. The suite currently reaches 100% line and function coverage on every gated file; the three sub-100 branch spots (two provably dead fallbacks in `src/ui/view-model.mjs` and `src/sync-engine.mjs`, one V8 implicit-completion artifact in `src/github-store.mjs`) are documented in the gate script header. Browser-only assets (`src/ui/app.js`, `page/boot.js`, HTML/CSS/SVG) are not loadable by the Node suite and are outside the gate; test files, test helpers, and `.github` scripts are never gated.
- **Red-before-fix**: Every new security guard or bug fix must include a test that fails when the guard or fix is removed.
