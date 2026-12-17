#!/usr/bin/env node
// Offline benchmarks for magpie-multi-usage: pure hot paths, local HTTP API,
// sync engine (ingest/push/pull) against in-process fake Magpie and GitHub
// servers, CLI startup, and the dashboard page controller (mini-dom).
//
// Usage: node .github/scripts/perf-bench.mjs [--root <checkout>] [--out <file>] [--runs <n>]
//
// Plugin modules are imported from --root (default: this checkout), so the
// same script can measure a baseline worktree and the current commit. Test
// helpers (fake GitHub, mini-dom) always come from this script's checkout.
// A benchmark that throws is recorded under `errors`; the script still writes
// its report and exits 0 so one broken case never hides the rest.
// Everything is in-memory or inside a disposable temp dir: no network, no
// real HOME, no ~/.config/magpie access.

import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath, pathToFileURL } from "node:url";

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(arg("root", path.join(here, "..", "..")));
const out = arg("out", "");
const runs = Math.max(5, Number(arg("runs", "15")) || 15);
const repoRoot = path.resolve(here, "..", "..");
const load = (rel) => import(pathToFileURL(path.join(root, rel)).href);
const loadHelper = (rel) => import(pathToFileURL(path.join(repoRoot, rel)).href);

const aggregator = await load("src/aggregator.mjs");
const atomicFs = await load("src/atomic-fs.mjs");
const viewModel = await load("src/ui/view-model.mjs");
const { createFakeGitHubServer } = await loadHelper("test/helpers/fake-github.mjs");
const miniDom = await loadHelper("test/helpers/mini-dom.mjs");
const httpServerMod = await load("src/http-server.mjs").catch(() => null);
const syncEngineMod = await load("src/sync-engine.mjs").catch(() => null);

// Deterministic synthetic ledger: 6 months x 28 days x 3 agents x 4 models.
const MONTHS = ["2026-07", "2026-08", "2026-09", "2026-10", "2026-11", "2026-12"];
const AGENTS = ["claude", "codex", "gemini"];
const MODELS = ["m-a", "m-b", "m-c", "m-d"];
const DEVICES = 8;
const ROWS_PER_DAY = 40;

function makeRawRows(month) {
  const rows = [];
  let n = 0;
  for (let d = 1; d <= 28; d++) {
    for (let k = 0; k < ROWS_PER_DAY; k++) {
      n += 1;
      const hh = String(k % 24).padStart(2, "0");
      rows.push({
        id: `${month}-${n}`,
        t: `${month}-${String(d).padStart(2, "0")}T${hh}:15:00Z`,
        agent: AGENTS[n % AGENTS.length],
        provider: "anthropic",
        model: MODELS[n % MODELS.length],
        in: 1000 + (n % 97),
        out: 200 + (n % 31),
        cache_read: 4000 + (n % 13),
        cache_write: 100,
        cost: 0.01 + (n % 7) / 1000,
        status: n % 50 === 0 ? 500 : 200,
        via: "",
      });
    }
  }
  return rows;
}

const rawByMonth = new Map(MONTHS.map((m) => [m, makeRawRows(m)]));
const normalize = aggregator.createFeedRowNormalizer({ timeZone: "UTC" });
const normalizedByMonth = new Map(MONTHS.map((m) => [m, rawByMonth.get(m).map(normalize)]));
const deviceSnapshots = Array.from({ length: DEVICES }, (_, i) => ({
  deviceId: `device-${i}`,
  displayName: `Device ${i}`,
  verified: true,
  status: "ok",
  months: MONTHS.map((month) => aggregator.buildMonthlySnapshotData({
    deviceId: `device-${i}`,
    month,
    rows: normalizedByMonth.get(month),
    updatedAt: "2026-12-01T00:00:00.000Z",
  })),
}));

const tmp = mkdtempSync(path.join(os.tmpdir(), "magpie-perf-"));
const payload = { schemaVersion: 1, rows: normalizedByMonth.get("2026-12").slice(0, 500) };
let writeSeq = 0;

// ---------------------------------------------------------------------------
// Fixture: real SyncEngine + HTTP server over fake Magpie gateway and fake
// GitHub relay (all in-process, loopback only, temp dirs only).
// ---------------------------------------------------------------------------
const NOW_ISO = "2026-12-15T12:00:00Z";
const REMOTE_DEVICES = 7;
const LOCAL_MONTHS = MONTHS.slice(-2);
const REPO = "owner/private-stats";
const PAT = "github_pat_PERF_FIXTURE_TOKEN";
const LOCAL_ID = "1111111111111111";
const localFeed = LOCAL_MONTHS.flatMap((m) => rawByMonth.get(m)).map((row, i) => ({ ...row, seq: i + 1 }));

function httpCall({ port, method = "GET", reqPath = "/", headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, method, path: reqPath, headers, agent: false }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString("utf8") }));
    });
    req.on("error", reject);
    if (body !== null) req.write(body);
    req.end();
  });
}

function startFakeMagpie() {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    const cursor = url.searchParams.get("cursor") || "start";
    const limit = Number(url.searchParams.get("limit")) || 500;
    const offset = cursor === "start" ? 0 : Number(cursor.slice(1)) || 0;
    const rows = localFeed.slice(offset, offset + limit);
    const next = offset + rows.length;
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ rows, deleted: [], next_cursor: `c${next}`, has_more: next < localFeed.length }));
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server)));
}

function seedRemoteDevices(fakeGitHub) {
  for (let i = 0; i < REMOTE_DEVICES; i++) {
    const deviceId = String(i + 2).repeat(32).slice(0, 32);
    const snapshots = MONTHS.map((month) => aggregator.buildMonthlySnapshot({
      deviceId,
      month,
      rows: normalizedByMonth.get(month),
      updatedAt: "2026-12-14T00:00:00.000Z",
    }).snapshot);
    for (const snap of snapshots) fakeGitHub.seedFile(REPO, `devices/${deviceId}/${snap.month}.json`, snap);
    fakeGitHub.seedFile(REPO, `devices/${deviceId}/manifest.json`, aggregator.buildDeviceManifest({
      deviceId,
      displayName: `Remote ${i}`,
      updatedAt: "2026-12-14T00:00:00.000Z",
      snapshots,
    }));
  }
}

/** Build a fresh engine (+ optional server and saved config) in its own temp dir. */
async function createEnv({ server = true, configure = true } = {}) {
  const dir = mkdtempSync(path.join(tmp, "env-"));
  const dataDir = path.join(dir, "plugin-data");
  const magpieDir = path.join(dir, "magpie");
  mkdirSync(magpieDir, { recursive: true });
  writeFileSync(path.join(magpieDir, "usage-computer.json"), JSON.stringify({ id: LOCAL_ID, name: "Perf Workstation" }));
  const fakeGitHub = createFakeGitHubServer({ expectedToken: PAT, repos: { [REPO]: { id: 2, private: true } } });
  seedRemoteDevices(fakeGitHub);
  const fakeMagpie = await startFakeMagpie();
  const apiBaseUrl = await fakeGitHub.listen();
  const engine = syncEngineMod.createSyncEngine({
    dataDir,
    magpieConfigDir: magpieDir,
    gatewayBaseUrl: `http://127.0.0.1:${fakeMagpie.address().port}`,
    apiBaseUrl,
    timeZone: "UTC",
    now: () => Date.parse(NOW_ISO),
    env: {},
  });
  const env = { dir, engine, port: 0, headers: null };
  const srv = server ? await httpServerMod.startHttpServer({ port: 0, dataDir, magpieConfigDir: magpieDir, env: {}, engine }) : null;
  env.close = async () => {
    await srv?.close();
    await fakeGitHub.close();
    await new Promise((resolve) => fakeMagpie.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  };
  env.api = (method, reqPath, body) => httpCall({
    port: env.port, method, reqPath, headers: env.headers, body: body === undefined ? null : JSON.stringify(body),
  });
  try {
    if (srv) {
      env.port = srv.port;
      const host = `127.0.0.1:${srv.port}`;
      const page = await httpCall({ port: srv.port, reqPath: "/", headers: { Host: host, "Sec-Fetch-Mode": "navigate" } });
      const token = page.text.match(/window\.__MULTI_USAGE_TOKEN__="([0-9a-f]+)"/)?.[1];
      env.headers = { Host: host, Origin: "null", [httpServerMod.TOKEN_HEADER]: token, "Content-Type": "application/json" };
      if (configure) {
        const res = await env.api("POST", "/api/config", {
          deviceName: "Perf Workstation", repo: REPO, githubToken: PAT, pushEnabled: true, filterForwarded: true,
        });
        if (res.status !== 200) throw new Error(`config save failed: ${res.status}`);
      }
    }
  } catch (err) {
    await env.close();
    throw err;
  }
  return env;
}

async function expectOk(res, what) {
  if (res.status !== 200) throw new Error(`${what} returned HTTP ${res.status}`);
  return res;
}

// Shared warm environment for read-only HTTP benchmarks (built on first use).
let warmEnvPromise = null;
function warmEnv() {
  warmEnvPromise ??= (async () => {
    const env = await createEnv();
    await expectOk(await env.api("POST", "/api/refresh", { range: "7d", device: "all" }), "warm refresh");
    return env;
  })();
  return warmEnvPromise;
}

// ---------------------------------------------------------------------------
// Dashboard page controller (real src/ui/app.js on mini-dom, stubbed fetch).
// ---------------------------------------------------------------------------
let pageSeq = 0;
async function bootDashboard() {
  const env = await warmEnv();
  const responses = new Map();
  for (const range of ["today", "7d", "30d", "all"]) {
    for (const device of ["all", LOCAL_ID]) {
      const res = await expectOk(await env.api("GET", `/api/summary?range=${range}&device=${device}`), "summary");
      responses.set(`${range}|${device}`, JSON.parse(res.text));
    }
  }
  const config = JSON.parse((await expectOk(await env.api("GET", "/api/config"), "config")).text);
  const jsonResponse = (data) => ({ ok: true, status: 200, async json() { return data; } });
  const fetchImpl = async (input) => {
    const [route, query] = String(input).split("?");
    if (route === "./api/config") return jsonResponse(config);
    if (route === "./api/summary") {
      const q = new URLSearchParams(query);
      return jsonResponse(responses.get(`${q.get("range")}|${q.get("device") || "all"}`) ?? responses.get(`7d|all`));
    }
    if (route === "./api/refresh") return jsonResponse({ summary: null });
    throw new Error(`unexpected offline fetch: ${route}`);
  };
  const uiDir = path.join(root, "src", "ui");
  const html = readFileSync(path.join(uiDir, "index.html"), "utf8");
  const entryDir = mkdtempSync(path.join(tmp, "ui-"));
  const raw = readFileSync(path.join(uiDir, "app.js"), "utf8").replace(
    /from\s+"\.\/([^"]+)"/g,
    (_m, file) => `from ${JSON.stringify(pathToFileURL(path.join(uiDir, file)).href)}`,
  );
  const entry = path.join(entryDir, `app-${++pageSeq}.mjs`);
  writeFileSync(entry, raw);
  const document = miniDom.createDom(html);
  const window = miniDom.createWindow(document);
  const saved = new Map();
  for (const [name, value] of [["document", document], ["window", window], ["navigator", { language: "en" }], ["fetch", fetchImpl]]) {
    saved.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  }
  const restore = async () => {
    // Let boot-time background work (local sync, refresh) finish before the
    // stubbed globals disappear.
    await new Promise((resolve) => setTimeout(resolve, 60));
    for (const [name, d] of saved) d ? Object.defineProperty(globalThis, name, d) : delete globalThis[name];
    rmSync(entryDir, { recursive: true, force: true });
  };
  const get = (id) => document.getElementById(id);
  return { document, get, restore, entryUrl: pathToFileURL(entry).href };
}

process.on("unhandledRejection", (err) => {
  console.error(`::warning::perf-bench: unhandled rejection: ${String(err?.message || err).slice(0, 200)}`);
});

const rendered = (get) => get("kpi-strip").children.length > 1;

// ---------------------------------------------------------------------------
// Benchmark list. { name, fn(ctx), setup?(): ctx (untimed, per iteration), teardown?(ctx), runs? }
// ---------------------------------------------------------------------------
const bench = (name, fn, opts = {}) => ({ name, fn, ...opts });
const HEAVY_RUNS = Math.min(runs, 7);
const cliEnv = () => {
  const dir = mkdtempSync(path.join(tmp, "cli-"));
  return { dir, env: { PATH: process.env.PATH, HOME: dir, MAGPIE_MULTI_USAGE_DATA_DIR: path.join(dir, "data"), MAGPIE_CONFIG_DIR: path.join(dir, "magpie") } };
};
const runCli = (ctx, ...args) => {
  const res = spawnSync(process.execPath, [path.join(root, "bin", "cli.mjs"), ...args], { env: ctx.env, encoding: "utf8" });
  if (res.error || res.status === null) throw new Error(`cli failed: ${res.error?.message || res.signal}`);
};

const trendDays = Array.from({ length: 30 }, (_, i) => ({
  day: `2026-12-${String(i % 28 + 1).padStart(2, "0")}`, calls: 10 + i, errors: i % 3, input: 1000 + i, output: 200,
  cacheRead: 3000, cacheWrite: 100, cost: 0.5, totalTokens: 4300 + i,
}));
const hourlyRows = normalizedByMonth.get("2026-12").filter((r) => r.day === "2026-12-15");
const bigRows = MONTHS.flatMap((m) => normalizedByMonth.get(m));

const benchmarks = [
  // --- pure computation ---------------------------------------------------
  bench("normalize-feed-rows", () => {
    for (const month of MONTHS) for (const row of rawByMonth.get(month)) normalize(row);
  }),
  bench("build-monthly-snapshot", () => {
    for (const month of MONTHS) {
      aggregator.buildMonthlySnapshot({ deviceId: "device-0", month, rows: normalizedByMonth.get(month), updatedAt: "2026-12-01T00:00:00.000Z" });
    }
  }),
  bench("build-hourly-trend", () => {
    aggregator.buildHourlyTrendPoints(hourlyRows, { day: "2026-12-15", timeZone: "UTC" });
  }),
  bench("build-device-manifest", () => {
    aggregator.buildDeviceManifest({ deviceId: "device-0", displayName: "d", updatedAt: "2026-12-01T00:00:00.000Z", snapshots: deviceSnapshots[0].months });
  }),
  ...["today", "7d", "30d", "all"].map((range) => bench(`aggregate-devices-${range}`, () => {
    aggregator.aggregateDevices({ devices: deviceSnapshots, range, todayDay: "2026-12-15", timeZone: "UTC" });
  })),
  bench("aggregate-devices-one-device", () => {
    aggregator.aggregateDevices({ devices: deviceSnapshots, range: "all", deviceFilter: "device-3", todayDay: "2026-12-15", timeZone: "UTC" });
  }),
  bench("canonical-json-sha256", () => {
    atomicFs.sha256CanonicalJson(deviceSnapshots[0].months);
  }),
  bench("write-json-atomic", async () => {
    await atomicFs.writeJsonAtomic(path.join(tmp, `out-${writeSeq++ % 4}.json`), payload);
  }),
  bench("read-json-verified", async () => {
    await atomicFs.readJsonVerified(path.join(tmp, "out-0.json"));
  }, { setup: async () => { await atomicFs.writeJsonAtomic(path.join(tmp, "out-0.json"), payload); } }),
  bench("with-file-lock", async () => {
    await atomicFs.withFileLock(path.join(tmp, "perf.lock"), async () => {});
  }),
  // --- dashboard view-model (pure UI code) -------------------------------
  bench("ui-chart-model", () => {
    viewModel.buildDailyChartModel(trendDays);
    viewModel.buildTrendAxisModel(trendDays.map((d) => ({ key: d.day, day: d.day, label: d.day.slice(5) })), { bucket: "day", every: 1 });
  }),
  bench("ui-formatters", () => {
    for (const row of bigRows.slice(0, 2000)) {
      viewModel.formatCompactTokens(row.in + row.out);
      viewModel.formatUsd(row.cost);
      viewModel.vendorIconForModel(row.model);
    }
  }),
  // --- HTTP server --------------------------------------------------------
  bench("http-cold-start", async (env) => {
    await httpCall({ port: env.port, reqPath: "/", headers: { Host: `127.0.0.1:${env.port}`, "Sec-Fetch-Mode": "navigate" } });
  }, { runs: HEAVY_RUNS, includeSetup: true, setup: () => createEnv({ configure: false }), teardown: (env) => env.close() }),
  bench("http-static-assets", async () => {
    const env = await warmEnv();
    for (const asset of ["/", "/app.css", "/app.js", "/view-model.mjs"]) {
      await expectOk(await httpCall({ port: env.port, reqPath: asset, headers: { Host: env.headers.Host, Origin: "null", "Sec-Fetch-Mode": "navigate" } }), asset);
    }
  }),
  bench("http-health", async () => {
    const env = await warmEnv();
    await expectOk(await httpCall({ port: env.port, reqPath: "/api/health", headers: { Host: env.headers.Host, Origin: "null" } }), "health");
  }),
  bench("http-config-get", async () => {
    await expectOk(await (await warmEnv()).api("GET", "/api/config"), "config");
  }),
  bench("http-logs-get", async () => {
    await expectOk(await (await warmEnv()).api("GET", "/api/logs?limit=200"), "logs");
  }),
  bench("http-test-connection", async () => {
    await expectOk(await (await warmEnv()).api("POST", "/api/test-connection", { repo: REPO, branch: "main", prefix: "devices", githubToken: PAT }), "test-connection");
  }, { runs: HEAVY_RUNS }),
  ...["today", "7d", "30d", "all"].map((range) => bench(`http-summary-${range}`, async () => {
    await expectOk(await (await warmEnv()).api("GET", `/api/summary?range=${range}&device=all`), "summary");
  })),
  bench("http-summary-one-device", async () => {
    await expectOk(await (await warmEnv()).api("GET", `/api/summary?range=30d&device=${LOCAL_ID}`), "summary");
  }),
  // --- sync engine over HTTP (fresh state per iteration) -------------------
  bench("sync-ingest-local", async (env) => {
    await expectOk(await env.api("POST", "/api/refresh", { range: "7d", device: "all", push: false, pull: false }), "ingest");
  }, { runs: HEAVY_RUNS, setup: () => createEnv(), teardown: (env) => env.close() }),
  bench("sync-ingest-incremental", async (env) => {
    await expectOk(await env.api("POST", "/api/refresh", { range: "7d", device: "all", push: false, pull: false }), "ingest");
  }, {
    runs: HEAVY_RUNS,
    setup: async () => {
      const env = await createEnv();
      await expectOk(await env.api("POST", "/api/refresh", { range: "7d", device: "all", push: false, pull: false }), "seed ingest");
      return env;
    },
    teardown: (env) => env.close(),
  }),
  bench("sync-push", async (env) => {
    await expectOk(await env.api("POST", "/api/refresh", { range: "7d", device: "all", pull: false }), "push");
  }, { runs: HEAVY_RUNS, setup: () => createEnv(), teardown: (env) => env.close() }),
  bench("sync-push-up-to-date", async (env) => {
    await expectOk(await env.api("POST", "/api/refresh", { range: "7d", device: "all", pull: false }), "push up-to-date");
  }, {
    runs: HEAVY_RUNS,
    setup: async () => {
      const env = await createEnv();
      await expectOk(await env.api("POST", "/api/refresh", { range: "7d", device: "all", pull: false }), "seed push");
      return env;
    },
    teardown: (env) => env.close(),
  }),
  bench("sync-pull-cold", async (env) => {
    await expectOk(await env.api("POST", "/api/refresh", { range: "7d", device: "all", ingest: false, push: false }), "pull");
  }, { runs: HEAVY_RUNS, setup: () => createEnv(), teardown: (env) => env.close() }),
  bench("sync-pull-warm", async (env) => {
    await expectOk(await env.api("POST", "/api/refresh", { range: "7d", device: "all", ingest: false, push: false }), "pull");
  }, {
    runs: HEAVY_RUNS,
    setup: async () => {
      const env = await createEnv();
      await expectOk(await env.api("POST", "/api/refresh", { range: "7d", device: "all", ingest: false, push: false }), "seed pull");
      return env;
    },
    teardown: (env) => env.close(),
  }),
  bench("sync-pull-unchanged", async (env) => {
    const res = await env.engine.pullRemote({ automatic: true });
    if (!res?.ok) throw new Error(`unchanged pull failed: ${res?.error || "unknown"}`);
  }, {
    runs: HEAVY_RUNS,
    setup: async () => {
      const env = await createEnv();
      const seed = await env.engine.pullRemote({ automatic: false });
      if (!seed?.ok) throw new Error(`seed unchanged pull failed: ${seed?.error || "unknown"}`);
      return env;
    },
    teardown: (env) => env.close(),
  }),
  bench("sync-full-refresh", async (env) => {
    await expectOk(await env.api("POST", "/api/refresh", { range: "all", device: "all" }), "refresh");
  }, { runs: HEAVY_RUNS, setup: () => createEnv(), teardown: (env) => env.close() }),
  // --- CLI ---------------------------------------------------------------
  bench("cli-startup-help", (ctx) => runCli(ctx, "--help"), { runs: HEAVY_RUNS, setup: cliEnv }),
  bench("cli-status", (ctx) => runCli(ctx, "status", "--json"), { runs: HEAVY_RUNS, setup: cliEnv }),
  // --- dashboard page controller ------------------------------------------
  bench("ui-first-render", async (page) => {
    await import(page.entryUrl);
    await miniDom.settleUntil(() => rendered(page.get));
  }, { runs: HEAVY_RUNS, includeSetup: false, setup: bootDashboard, teardown: (page) => page.restore() }),
  ...[0, 2, 3].map((index) => bench(`ui-switch-range-${{ 0: "today", 2: "30d", 3: "all" }[index]}`, async (page) => {
    const before = page.get("kpi-strip").children[0];
    await miniDom.fireEvent(page.get("range-group").children[index], "click");
    await miniDom.settleUntil(() => rendered(page.get) && page.get("kpi-strip").children[0] !== before);
  }, {
    runs: HEAVY_RUNS,
    setup: async () => {
      const page = await bootDashboard();
      await import(page.entryUrl);
      await miniDom.settleUntil(() => rendered(page.get));
      return page;
    },
    teardown: (page) => page.restore(),
  })),
  bench("ui-switch-device", async (page) => {
    const tabs = page.get("device-tabs").children;
    const before = page.get("kpi-strip").children[0];
    await miniDom.fireEvent(tabs[tabs.length > 1 ? 1 : 0], "click");
    await miniDom.settleUntil(() => rendered(page.get) && page.get("kpi-strip").children[0] !== before);
  }, {
    runs: HEAVY_RUNS,
    setup: async () => {
      const page = await bootDashboard();
      await import(page.entryUrl);
      await miniDom.settleUntil(() => rendered(page.get));
      return page;
    },
    teardown: (page) => page.restore(),
  }),
];

function median(sorted) {
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

const round = (n) => Number(n.toFixed(3));
const results = {};
const errors = {};

async function measure(b) {
  const n = b.runs ?? runs;
  const warmups = b.setup ? 1 : 3;
  const samples = [];
  for (let i = 0; i < warmups + n; i++) {
    let ctx;
    const t0 = performance.now();
    try {
      if (b.setup) ctx = await b.setup();
      const start = b.includeSetup ? t0 : performance.now();
      await b.fn(ctx);
      if (i >= warmups) samples.push(performance.now() - start);
    } finally {
      if (b.teardown && ctx !== undefined) await b.teardown(ctx);
    }
  }
  samples.sort((a, c) => a - c);
  return {
    medianMs: round(median(samples)),
    p95Ms: round(samples[Math.min(samples.length - 1, Math.ceil(samples.length * 0.95) - 1)]),
    minMs: round(samples[0]),
  };
}

try {
  for (const b of benchmarks) {
    try {
      results[b.name] = await measure(b);
    } catch (err) {
      errors[b.name] = String(err?.message || err).slice(0, 300);
      console.error(`::warning::perf-bench: ${b.name} failed: ${errors[b.name]}`);
    }
  }
} finally {
  if (warmEnvPromise) await (await warmEnvPromise.catch(() => null))?.close();
  rmSync(tmp, { recursive: true, force: true });
}

const report = {
  node: process.version,
  platform: `${process.platform}-${process.arch}`,
  runs,
  results,
  errors,
};
const json = JSON.stringify(report, null, 2);
if (out) writeFileSync(out, `${json}\n`);
else process.stdout.write(`${json}\n`);
process.exit(0); // fixtures may leave idle sockets; the report is already written
