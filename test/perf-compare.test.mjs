import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { classify, compare, renderMarkdown } from "../.github/scripts/perf-compare.mjs";

describe("perf-compare", () => {
  it("classifies by ratio and ignores sub-millisecond jitter", () => {
    assert.equal(classify(10, 10.5), "ok");
    assert.equal(classify(10, 13), "warn");
    assert.equal(classify(10, 16), "fail");
    assert.equal(classify(10, 6), "faster");
    assert.equal(classify(0.1, 0.4), "ok");
    assert.equal(classify(0, 1), "new");
  });

  it("renders a table and marks missing baselines as new", () => {
    const head = { node: "v22", platform: "linux-x64", runs: 5, results: { a: { medianMs: 2, p95Ms: 3 } } };
    const rows = compare(null, head);
    assert.equal(rows[0].status, "new");
    assert.match(renderMarkdown(rows, head, false), /\| a \| - \| 2 \| - \| 3 \| 🆕 \|/);
    const withBase = compare({ results: { a: { medianMs: 1 } } }, head);
    assert.equal(withBase[0].status, "fail");
  });

  it("reports benchmarks that errored in the head run", () => {
    const head = { node: "v22", platform: "linux-x64", runs: 5, results: {}, errors: { b: "boom" } };
    const rows = compare(null, head);
    assert.equal(rows[0].status, "error");
    assert.match(renderMarkdown(rows, head, false), /\| b \| - \| - \| - \| - \| 💥 \|/);
  });
});
