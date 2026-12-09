#!/usr/bin/env node
// Compare two perf-bench.mjs reports and print a Markdown table.
//
// Usage: node .github/scripts/perf-compare.mjs <base.json|-> <head.json>
//
// A benchmark is "warn" when the head median is >= WARN_RATIO slower than
// base and "fail" at >= FAIL_RATIO, but only when the absolute slowdown is at
// least MIN_DELTA_MS (sub-millisecond jitter is never a regression).
// A benchmark listed under the head report's `errors` counts as a failure.
// Exit codes: 0 = ok/warn only, 1 = at least one failure, 2 = unreadable input.

import { readFileSync } from "node:fs";

export const WARN_RATIO = 1.25;
export const FAIL_RATIO = 1.5;
export const MIN_DELTA_MS = 0.5;

export function classify(baseMs, headMs) {
  if (!(baseMs > 0)) return "new";
  const delta = headMs - baseMs;
  const ratio = headMs / baseMs;
  if (delta < MIN_DELTA_MS) return ratio <= 1 / WARN_RATIO ? "faster" : "ok";
  if (ratio >= FAIL_RATIO) return "fail";
  if (ratio >= WARN_RATIO) return "warn";
  return ratio <= 1 / WARN_RATIO ? "faster" : "ok";
}

export function compare(base, head) {
  const failedRows = Object.entries(head.errors || {}).map(([name, message]) => ({
    name, baseMs: base?.results?.[name]?.medianMs ?? null, headMs: "-", p95Ms: "-", status: "error", message,
  }));
  const rows = Object.entries(head.results).map(([name, h]) => {
    const b = base?.results?.[name];
    return { name, baseMs: b?.medianMs ?? null, headMs: h.medianMs, p95Ms: h.p95Ms, status: b ? classify(b.medianMs, h.medianMs) : "new" };
  });
  return [...rows, ...failedRows];
}

export function renderMarkdown(rows, head, hasBase) {
  const icon = { ok: "✅", faster: "🚀", warn: "⚠️", fail: "❌", error: "💥", new: "🆕" };
  const lines = [
    "## Performance benchmarks",
    "",
    `Node ${head.node} on ${head.platform}, median of ${head.runs} runs${hasBase ? "" : " (no baseline)"}.`,
    "",
    "| Benchmark | Base (ms) | Head (ms) | Δ | p95 (ms) | |",
    "| --- | ---: | ---: | ---: | ---: | --- |",
  ];
  for (const r of rows) {
    const delta = r.baseMs && typeof r.headMs === "number" ? `${((r.headMs / r.baseMs - 1) * 100).toFixed(1)}%` : "-";
    lines.push(`| ${r.name} | ${r.baseMs ?? "-"} | ${r.headMs} | ${delta} | ${r.p95Ms} | ${icon[r.status]} |`);
  }
  return lines.join("\n");
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith("perf-compare.mjs")) {
  try {
    const [basePath, headPath] = process.argv.slice(2);
    const head = JSON.parse(readFileSync(headPath, "utf8"));
    const base = basePath && basePath !== "-" ? JSON.parse(readFileSync(basePath, "utf8")) : null;
    const rows = compare(base, head);
    process.stdout.write(`${renderMarkdown(rows, head, Boolean(base))}\n`);
    const failed = rows.filter((r) => r.status === "fail" || r.status === "error");
    for (const r of rows.filter((x) => x.status === "warn")) console.error(`::warning::perf: ${r.name} ${r.baseMs}ms -> ${r.headMs}ms`);
    for (const r of failed) console.error(`::error::perf ${r.status === "error" ? `benchmark failed: ${r.name}: ${r.message}` : `regression: ${r.name} ${r.baseMs}ms -> ${r.headMs}ms`}`);
    process.exitCode = failed.length ? 1 : 0;
  } catch (err) {
    console.error(`perf-compare: ${err.message}`);
    process.exitCode = 2;
  }
}
