#!/usr/bin/env node
// CI coverage gate for magpie-multi-usage.
//
// Runs the offline Node test suite with coverage and fails unless every
// plugin source file (top-level *.mjs and src/**/*.mjs) meets the
// thresholds below. Test files, test helpers, and .github scripts are
// never gated. Browser-only assets (src/ui/app.js, page/boot.js,
// HTML/CSS/SVG) are not loadable by the Node suite and are therefore
// outside this gate; they are exercised in the real Magpie host.
//
// Threshold rationale: the current suite achieves 100% line and function
// coverage and >= 98.9% branch coverage on every gated file. The three
// sub-100 branch spots are two provably dead fallbacks
// (src/ui/view-model.mjs `|| MESSAGES.en`, src/sync-engine.mjs
// `config.prefix || "devices"`) and one V8 implicit-completion artifact
// in src/github-store.mjs `request()` (try always returns, catch always
// throws, so V8's fall-off-the-end counter is unreachable by any test).
// Thresholds leave margin for V8 counting variance between Node 22 and
// Node 24 while still catching any real coverage regression.
//
// Reporter compatibility:
// - Node 22 (TAP): report on stderr, "# "-prefixed lines, lists every
//   loaded file. A gated file missing from the report fails the gate.
// - Node >= 23 (spec): report on stdout, "ℹ "-prefixed lines, lists ONLY
//   files with uncovered lines. Any gated file appearing below threshold
//   fails the gate; gated files absent from the report are verified
//   importable instead.
//
// Exit codes: 0 = gate passed, 1 = tests failed or coverage below
// threshold, 2 = coverage report unreadable.

import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

const THRESHOLDS = { line: 99, branch: 98, funcs: 99 };

// Files the suite must exercise. On Node 22 each must appear in the
// report; on newer Node (misses-only report) each must import cleanly so a
// silently-broken module cannot escape enforcement entirely.
const REQUIRED = [
  "hooks.mjs",
  "index.mjs",
  "src/aggregator.mjs",
  "src/atomic-fs.mjs",
  "src/config.mjs",
  "src/github-store.mjs",
  "src/http-server.mjs",
  "src/magpie-client.mjs",
  "src/sync-engine.mjs",
  "src/ui/view-model.mjs",
];

function inGateScope(p) {
  if (!p.endsWith(".mjs")) return false;
  if (p.startsWith("test/") || p.startsWith(".github/")) return false;
  if (p === "all files") return false;
  return /^[^/]+\.mjs$/.test(p) || p.startsWith("src/");
}

function discoverTestFiles() {
  const files = readdirSync(path.join(root, "test"))
    .filter((f) => f.endsWith(".test.mjs"))
    .map((f) => `test/${f}`)
    .sort();
  files.push(".github/scripts/release-notes.test.mjs");
  return files;
}

function runSuite(coverageFlag) {
  return spawnSync(
    process.execPath,
    ["--test", coverageFlag, ...discoverTestFiles()],
    { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
  );
}

// Node >= 24 stabilized the flag as --test-coverage; Node 22 uses the
// experimental spelling. Try one, fall back to the other.
let res = runSuite("--experimental-test-coverage");
if (res.status !== 0 && /bad option|unknown option/i.test(String(res.stderr))) {
  res = runSuite("--test-coverage");
}

// Surface the full test output and coverage report in CI logs.
process.stdout.write(res.stdout ?? "");
process.stderr.write(res.stderr ?? "");

if (res.status !== 0) {
  console.error(`coverage gate: test suite failed (exit ${res.status})`);
  process.exit(1);
}

// Parse the coverage table from whichever stream carried it. Directory
// rows carry no numbers; file rows are indented one level deeper than
// their parent directory row.
const output = `${res.stdout ?? ""}\n${res.stderr ?? ""}`;
const rows = new Map();
const dirs = [];
let mode = null; // "tap" | "spec"
for (const rawLine of output.split("\n")) {
  const marker = rawLine.match(/^\s*([#\u2139])\sstart of coverage report\s*$/);
  if (marker) {
    mode = marker[1] === "#" ? "tap" : "spec";
    continue;
  }
  const row = rawLine.match(/^\s*([#\u2139])\s(.+)$/);
  if (!row) continue;
  const body = row[2];
  if (!body.includes("|")) continue;
  const indent = body.length - body.trimStart().length;
  const cells = body.split("|").map((c) => c.trim());
  if (cells.length < 4) continue;
  const [name, linePct, branchPct, funcPct] = cells;
  const numeric = (v) => /^\d+(\.\d+)?$/.test(v ?? "");
  if (name === "file") continue; // table header
  if (!numeric(linePct) || !numeric(branchPct) || !numeric(funcPct)) {
    dirs[indent] = name; // directory row
    continue;
  }
  const dir = dirs.slice(0, indent).filter(Boolean).join("/");
  const file = dir ? `${dir}/${name}` : name;
  rows.set(file, { line: Number(linePct), branch: Number(branchPct), funcs: Number(funcPct) });
}

if (mode === null || rows.size === 0) {
  console.error("coverage gate: no coverage report found in test output");
  process.exit(2);
}

const failures = [];
for (const file of new Set([...REQUIRED, ...rows.keys()])) {
  if (!inGateScope(file)) continue;
  const cov = rows.get(file);
  if (!cov) continue; // handled below per reporter mode
  if (cov.line < THRESHOLDS.line || cov.branch < THRESHOLDS.branch || cov.funcs < THRESHOLDS.funcs) {
    failures.push(
      `${file}: line ${cov.line.toFixed(2)}% | branch ${cov.branch.toFixed(2)}% | funcs ${cov.funcs.toFixed(2)}% ` +
        `(need line >=${THRESHOLDS.line}% | branch >=${THRESHOLDS.branch}% | funcs >=${THRESHOLDS.funcs}%)`,
    );
  }
}

const missing = REQUIRED.filter((f) => !rows.has(f));
if (mode === "tap" && missing.length > 0) {
  console.error("coverage gate: required files never loaded by the test suite:");
  for (const file of missing) console.error(`  ${file}`);
  failures.push("required file(s) missing from the coverage report");
}

if (mode === "spec" && missing.length > 0) {
  // Misses-only report: absent files may simply be fully covered, so prove
  // each one still imports cleanly (a broken module would otherwise
  // silently vanish from the report).
  const urls = missing.map((f) => pathToFileURL(path.join(root, f)).href);
  const code = `await Promise.all(${JSON.stringify(urls)}.map((u) => import(u)));`;
  const smoke = spawnSync(process.execPath, ["--input-type=module", "-e", code], {
    cwd: root,
    encoding: "utf8",
  });
  if (smoke.status !== 0) {
    console.error("coverage gate: required files failed to import:");
    for (const file of missing) console.error(`  ${file}`);
    process.stderr.write(smoke.stderr ?? "");
    failures.push("required file(s) failed import smoke check");
  }
}

console.log("coverage gate: plugin source files");
if (mode === "spec") {
  console.log("  (reporter lists only files with uncovered lines; files absent are fully covered)");
} else {
  for (const file of [...rows.keys()].filter(inGateScope).sort()) {
    const cov = rows.get(file);
    console.log(
      `  ${file}: line ${cov.line.toFixed(2)}% | branch ${cov.branch.toFixed(2)}% | funcs ${cov.funcs.toFixed(2)}%`,
    );
  }
}

if (failures.length > 0) {
  console.error("coverage gate: coverage below threshold:");
  for (const f of failures) console.error(`  ${f}`);
  console.error("coverage gate: FAILED");
  process.exit(1);
}

console.log(
  `coverage gate: PASSED (all plugin source files at line >=${THRESHOLDS.line}% / branch >=${THRESHOLDS.branch}% / funcs >=${THRESHOLDS.funcs}%)`,
);
