import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";
import {
  buildDailyChartModel,
  buildTokenMix,
  extractDeviceWarnings,
  formatCompactTokens,
  formatCoverageWindow,
  formatPercent,
  formatUsd,
  resolveLang,
  statusLabel,
  t,
} from "../src/ui/view-model.mjs";

describe("ui view-model and safety invariants", () => {
  it("formats compact tokens, USD, percentages, coverage, and bilingual labels", () => {
    assert.equal(formatCompactTokens(950), "950");
    assert.equal(formatCompactTokens(15400), "15.4K");
    assert.equal(formatCompactTokens(2_450_000), "2.45M");
    assert.equal(formatCompactTokens(1_500_000_000), "1.50B");

    assert.equal(formatUsd(0), "$0.00");
    assert.equal(formatUsd(0.0025), "$0.0025");
    assert.equal(formatUsd(1.846), "$1.85");

    assert.equal(formatPercent(0.7525), "75.3%");
    assert.equal(formatCoverageWindow({ firstDay: null, lastDay: null }), "—");
    assert.equal(formatCoverageWindow({ firstDay: "2026-11-28", lastDay: "2026-11-28" }), "2026-11-28");
    assert.equal(
      formatCoverageWindow({ firstDay: "2026-10-01", lastDay: "2026-11-28" }),
      "2026-10-01 ~ 2026-11-28",
    );

    assert.equal(resolveLang("zh-CN"), "zh");
    assert.equal(resolveLang("en-US"), "en");
    assert.equal(t("en", "title"), "Multi-Device Usage");
    assert.equal(t("zh", "title"), "多端用量");
    assert.equal(statusLabel("stale", "en"), "Cached");

    const mix = buildTokenMix({ input: 200, output: 100, cacheRead: 700, cacheWrite: 0 });
    assert.equal(mix.find((m) => m.key === "cacheRead").pct, 70);
    assert.equal(mix.find((m) => m.key === "input").pct, 20);
  });

  it("computes stacked daily chart segments and extracts device warnings", () => {
    const model = buildDailyChartModel([
      {
        day: "2026-11-27",
        calls: 10,
        input: 1000,
        output: 500,
        cacheRead: 2500,
        cacheWrite: 0,
        totalTokens: 4000,
        cost: 0.2,
      },
      {
        day: "2026-11-28",
        calls: 5,
        input: 500,
        output: 250,
        cacheRead: 1000,
        cacheWrite: 250,
        totalTokens: 2000,
        cost: 0.1,
      },
    ]);

    assert.equal(model.maxTokens, 4000);
    assert.equal(model.bars.length, 2);
    assert.equal(model.bars[0].segments.length, 3);
    assert.equal(model.bars[1].segments.length, 4);
    assert.equal(model.bars[0].shortDay, "11-27");

    const warnings = extractDeviceWarnings([
      { deviceId: "1111111111111111", displayName: "Local", status: "ok", lastError: null },
      {
        deviceId: "2222222222222222",
        displayName: "Remote B",
        status: "stale",
        lastSyncedAt: "2026-11-27T12:00:00Z",
        lastError: "GitHub timeout",
      },
    ]);
    assert.equal(warnings.length, 1);
    assert.equal(warnings[0].displayName, "Remote B");
    assert.equal(warnings[0].lastError, "GitHub timeout");
  });

  it("enforces relative ./ paths and safe DOM rendering in src/ui/app.js", async () => {
    const uiDir = path.resolve(import.meta.dirname, "..", "src", "ui");
    const appJs = await fs.readFile(path.join(uiDir, "app.js"), "utf8");
    const indexHtml = await fs.readFile(path.join(uiDir, "index.html"), "utf8");

    assert.equal(appJs.includes("innerHTML"), false, "app.js must not use innerHTML");
    assert.equal(appJs.includes("outerHTML"), false, "app.js must not use outerHTML");
    assert.equal(appJs.includes('"/api/'), false, "app.js must use relative ./api/ URLs");
    assert.equal(appJs.includes("'/api/"), false, "app.js must use relative ./api/ URLs");
    assert.equal(appJs.includes("./api/summary"), true);
    assert.equal(appJs.includes("./api/refresh"), true);
    assert.equal(appJs.includes("./api/config"), true);
    assert.equal(appJs.includes("./api/test-connection"), true);
    assert.equal(indexHtml.includes('href="./app.css"'), true);
    assert.equal(indexHtml.includes('src="./app.js"'), true);
  });
});
