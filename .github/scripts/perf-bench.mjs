#!/usr/bin/env node
// Offline micro-benchmarks for magpie-multi-usage hot paths.
//
// Usage: node .github/scripts/perf-bench.mjs [--root <checkout>] [--out <file>] [--runs <n>]
//
// The benchmarked modules are imported from --root (default: this checkout),
// so the same script can measure a baseline worktree and the current commit.
// Everything is in-memory or inside a disposable temp dir: no network, no
// real HOME, no ~/.config/magpie access.

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
const load = (rel) => import(pathToFileURL(path.join(root, rel)).href);

const aggregator = await load("src/aggregator.mjs");
const atomicFs = await load("src/atomic-fs.mjs");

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

const benchmarks = [
  ["normalize-feed-rows", () => {
    for (const month of MONTHS) for (const row of rawByMonth.get(month)) normalize(row);
  }],
  ["build-monthly-snapshot", () => {
    for (const month of MONTHS) {
      aggregator.buildMonthlySnapshot({
        deviceId: "device-0",
        month,
        rows: normalizedByMonth.get(month),
        updatedAt: "2026-12-01T00:00:00.000Z",
      });
    }
  }],
  ...["today", "7d", "30d", "all"].map((range) => [`aggregate-devices-${range}`, () => {
    aggregator.aggregateDevices({ devices: deviceSnapshots, range, todayDay: "2026-12-15", timeZone: "UTC" });
  }]),
  ["canonical-json-sha256", () => {
    atomicFs.sha256CanonicalJson(deviceSnapshots[0].months);
  }],
  ["write-json-atomic", async () => {
    await atomicFs.writeJsonAtomic(path.join(tmp, `out-${writeSeq++ % 4}.json`), payload);
  }],
];

function median(sorted) {
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

const results = {};
try {
  for (const [name, fn] of benchmarks) {
    for (let i = 0; i < 3; i++) await fn(); // warm-up
    const samples = [];
    for (let i = 0; i < runs; i++) {
      const start = performance.now();
      await fn();
      samples.push(performance.now() - start);
    }
    samples.sort((a, b) => a - b);
    results[name] = {
      medianMs: Number(median(samples).toFixed(3)),
      p95Ms: Number(samples[Math.min(samples.length - 1, Math.ceil(samples.length * 0.95) - 1)].toFixed(3)),
      minMs: Number(samples[0].toFixed(3)),
    };
  }
} finally {
  rmSync(tmp, { recursive: true, force: true });
}

const report = {
  node: process.version,
  platform: `${process.platform}-${process.arch}`,
  runs,
  results,
};
const json = JSON.stringify(report, null, 2);
if (out) writeFileSync(out, `${json}\n`);
else process.stdout.write(`${json}\n`);
