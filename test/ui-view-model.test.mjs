import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";
import {
  ACTIVITY_WEEKDAY_KEYS,
  BUNDLED_ICON_KEYS,
  MESSAGES,
  activityGridFocusTarget,
  activityMetricValue,
  assignModelColorSlots,
  buildCalendarHeatmapModel,
  buildDailyChartModel,
  buildHourlyHeatmapModel,
  buildModelTrendPaths,
  buildModelTrendScale,
  buildTokenMix,
  buildTrendAxisModel,
  computeActivityStats,
  computeHeatLevel,
  extractDeviceWarnings,
  extractSyncBanners,
  formatCompactTokens,
  formatCoverageWindow,
  formatExactNumber,
  formatHourWindow,
  formatLogPreviewLine,
  formatLogRetentionHint,
  formatPercent,
  formatSyncFooterMeta,
  formatTestConnectionFeedback,
  formatTimestamp,
  formatTrendPointLabel,
  formatTrendPointTitle,
  formatUsd,
  isUnverifiedEmptyTrendPoint,
  resolveLang,
  resolveUiEffectiveLogLevel,
  statusLabel,
  t,
  trendFocusTarget,
  trendLabelEvery,
  trendShowLabel,
  breakdownLabel,
  vendorIconForAgent,
  vendorIconForModel,
  vendorIconForProvider,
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

  it("resolves language with fallbacks and keeps en/zh catalogs aligned", () => {
    assert.equal(resolveLang(), "en");
    assert.equal(resolveLang(null), "en");
    assert.equal(resolveLang(""), "en");
    assert.equal(resolveLang("  zh-TW "), "zh");
    assert.equal(resolveLang("ZH"), "zh");
    assert.equal(resolveLang("fr-FR"), "en");
    assert.equal(resolveLang(42), "en");

    assert.equal(t("en", "__missing__"), "__missing__");
    assert.equal(t("zh", "__missing__"), "__missing__");

    const enKeys = Object.keys(MESSAGES.en).sort();
    const zhKeys = Object.keys(MESSAGES.zh).sort();
    assert.deepEqual(zhKeys, enKeys, "en and zh catalogs must define the exact same key set");
    assert.ok(enKeys.length >= 60, "expected the redesigned dashboard catalog to stay non-trivial");

    for (const lang of ["en", "zh"]) {
      assert.equal(t(lang, "topAgentsHeading"), "Agents");
      assert.equal(t(lang, "topModelsHeading"), "Models");
      assert.equal(t(lang, "topProvidersHeading"), "Providers");
      assert.equal(t(lang, "kpiPoints"), "pp");
    }
    assert.match(t("en", "fieldDeviceNameHelp"), /GitHub relay repo/i);
    assert.match(t("en", "fieldDeviceNameHelp"), /hostname/i);
    // Intentional zh assertion for localized device name repo storage hint.
    assert.match(t("zh", "fieldDeviceNameHelp"), /GitHub 中继仓库/);
  });

  it("covers every i18n key referenced by the UI with an entry in both catalogs", async () => {
    const appJs = await fs.readFile(path.join(path.resolve(import.meta.dirname, "..", "src", "ui"), "app.js"), "utf8");
    const usedKeys = new Set();
    for (const match of appJs.matchAll(/\bt\(\s*[A-Za-z0-9_.]+,\s*"([A-Za-z0-9_]+)"\s*\)/g)) {
      usedKeys.add(match[1]);
    }
    assert.ok(usedKeys.size >= 40, "expected a meaningful number of literal t() keys in app.js");

    for (const key of usedKeys) {
      assert.ok(Object.hasOwn(MESSAGES.en, key), `missing en i18n key used by app.js: ${key}`);
      assert.ok(Object.hasOwn(MESSAGES.zh, key), `missing zh i18n key used by app.js: ${key}`);
    }
  });

  it("formats timestamps, status labels, and exact numbers deterministically", () => {
    assert.equal(formatTimestamp(null, "en"), "Never");
    assert.equal(formatTimestamp("", "zh"), "从未");
    assert.equal(formatTimestamp("not-a-date", "en"), "not-a-date");

    // Build the instant from local clock components so the expected string is timezone-independent.
    const localInstant = new Date(2026, 10, 28, 9, 5).toISOString();
    assert.equal(formatTimestamp(localInstant), "2026-11-28 09:05");
    assert.equal(formatTimestamp(localInstant, "zh"), "2026-11-28 09:05");

    assert.equal(statusLabel("ok", "en"), "Synced");
    assert.equal(statusLabel("stale", "en"), "Cached");
    assert.equal(statusLabel("error", "en"), "Error");
    assert.equal(statusLabel("empty", "en"), "No data");
    assert.equal(statusLabel("error", "zh"), "异常");
    assert.equal(statusLabel("unknown", "zh"), "无数据");

    assert.equal(formatExactNumber(1234567.4), "1,234,567");
    assert.equal(formatExactNumber(null), "0");
    assert.equal(formatCompactTokens(0), "0");
    assert.equal(formatCompactTokens(-15400), "-15.4K");
    assert.equal(formatCompactTokens(Number.NaN), "0");
  });

  it("assigns Magpie color slots independent of rank and resolves collisions", () => {
    const ids = ["u", "n", "g", "a", "b", "c", "d", "e", "u"];
    const expected = [
      ["a", 7], ["b", 1], ["c", 2], ["d", 3], ["e", 4], ["g", 6], ["n", 5],
    ];
    assert.deepEqual([...assignModelColorSlots(ids)], expected);
    assert.deepEqual([...assignModelColorSlots([...ids].reverse())], expected);
    assert.deepEqual([...assignModelColorSlots([
      "openai/gpt-5.2", "deepseek/deepseek-v3.2", "google/gemini-3-pro",
      "anthropic/claude-sonnet-4-5", "moonshotai/kimi-k2.5",
    ])], [
      ["anthropic/claude-sonnet-4-5", 7],
      ["deepseek/deepseek-v3.2", 1],
      ["google/gemini-3-pro", 3],
      ["moonshotai/kimi-k2.5", 2],
      ["openai/gpt-5.2", 5],
    ]);
    assert.deepEqual([MESSAGES.en.trendModels, MESSAGES.en.trendLine], ["Bar chart", "Line chart"]);
    // Assert the Chinese UI labels alongside their English counterparts.
    assert.deepEqual([MESSAGES.zh.trendModels, MESSAGES.zh.trendLine], ["柱状图", "折线图"]);
  });

  it("uses Magpie's four-step zero-based trend scale and whole-token ticks for small totals", () => {
    assert.deepEqual(buildModelTrendScale(0), { max: 4, intervals: 4, step: 1 });
    assert.deepEqual(buildModelTrendScale(1), { max: 1, intervals: 1, step: 1 });
    assert.deepEqual(buildModelTrendScale(4_240_000), { max: 8_000_000, intervals: 4, step: 2_000_000 });
    assert.deepEqual(buildModelTrendScale(1_170_000), { max: 2_000_000, intervals: 4, step: 500_000 });
    assert.deepEqual(buildModelTrendScale(750), { max: 800, intervals: 4, step: 200 });
  });

  it("curves between verified model values without bridging unknown hours", () => {
    assert.deepEqual(buildModelTrendPaths([null, null], 10), []);
    assert.deepEqual(buildModelTrendPaths([0, 5, 0, null, 2], 10), [
      {
        line: "M10 100C16.667 100 23.333 50 30 50C36.667 50 43.333 100 50 100",
        area: "M10 100C16.667 100 23.333 50 30 50C36.667 50 43.333 100 50 100L50 100L10 100Z",
      },
      { line: "M90 80h.001", area: "" },
    ]);
    assert.deepEqual(buildModelTrendPaths([0, 2, 4], 10)[0].line,
      "M16.667 100C27.778 100 38.889 86.667 50 80C61.111 73.333 72.222 60 83.333 60");
  });

  it("keeps token mix and chart geometry zero-safe with stacked invariants", () => {
    const emptyMix = buildTokenMix({});
    for (const segment of emptyMix) {
      assert.equal(segment.value, 0);
      assert.equal(segment.pct, 0);
    }

    const fullMix = buildTokenMix({ input: 200, output: 100, cacheRead: 700, cacheWrite: 0 });
    assert.ok(Math.abs(fullMix.reduce((sum, m) => sum + m.pct, 0) - 100) < 1e-9);

    const emptyChart = buildDailyChartModel([]);
    assert.equal(emptyChart.bars.length, 0);
    assert.equal(emptyChart.maxTokens, 0);
    assert.equal(emptyChart.ticks[2].value, 1);

    const single = buildDailyChartModel([
      {
        day: "2026-11-28",
        calls: 1,
        input: 1000,
        output: 500,
        cacheRead: 2500,
        cacheWrite: 0,
        totalTokens: 4000,
        cost: 0.2,
      },
    ]);
    const bar = single.bars[0];
    assert.equal(bar.showLabel, true);
    assert.equal(bar.segments.length, 3);
    assert.equal(bar.segments[0].key, "input");
    const stackedHeight = bar.segments.reduce((sum, seg) => sum + seg.height, 0);
    assert.ok(Math.abs(stackedHeight - single.plotHeight) < 1e-9);
    assert.ok(Math.abs(bar.segments.at(-1).y - single.padTop) < 1e-9);

    const oddDay = buildDailyChartModel([
      { day: "20261128", calls: 1, input: 10, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 10, cost: 0 },
    ]);
    assert.equal(oddDay.bars[0].shortDay, "20261128");

    const manyDays = Array.from({ length: 12 }, (_, idx) => ({
      day: `2026-11-${String(idx + 1).padStart(2, "0")}`,
      calls: 1,
      input: 10,
      output: 5,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 15,
      cost: 0,
    }));
    const many = buildDailyChartModel(manyDays);
    assert.equal(many.bars.length, 12);
    assert.equal(many.bars[0].showLabel, true);
    assert.equal(many.bars[1].showLabel, false);
  });

  it("filters device warnings strictly by status and lastError with id fallback", () => {
    const warnings = extractDeviceWarnings([
      { deviceId: "1111111111111111", displayName: "Healthy", status: "ok", lastError: "ignored on ok" },
      { deviceId: "2222222222222222", displayName: "Silent Stale", status: "stale", lastError: null },
      { deviceId: "3333333333333333", status: "error", lastError: "GitHub 502" },
    ]);
    assert.equal(warnings.length, 1);
    assert.equal(warnings[0].deviceId, "3333333333333333");
    assert.equal(warnings[0].displayName, "3333333333333333");
    assert.equal(warnings[0].lastError, "GitHub 502");
  });

  it("treats absent and non-numeric chart and percent inputs as zero", () => {
    assert.equal(formatPercent(0), "0.0%");
    assert.equal(formatPercent(undefined), "0.0%");
    assert.equal(formatPercent("0.25"), "25.0%");

    const sparse = buildDailyChartModel([{ day: undefined }, {}]);
    assert.equal(sparse.bars.length, 2);
    assert.equal(sparse.bars[0].shortDay, "");
    assert.equal(sparse.bars[0].totalTokens, 0);
    assert.equal(sparse.bars[0].segments.length, 0);
    assert.equal(sparse.maxTokens, 0);

    const zeroTotal = buildDailyChartModel([{ day: "2026-11-28", totalTokens: 0, input: 0 }]);
    assert.equal(zeroTotal.bars[0].totalTokens, 0);
    assert.equal(zeroTotal.bars[0].shortDay, "11-28");
  });

  it("formats hourly and daily trend labels, titles, and sparse axis intervals", () => {
    assert.equal(formatTrendPointLabel({ day: "2026-11-28", hour: 9, label: "09:00" }), "09:00");
    assert.equal(formatTrendPointLabel({ day: "2026-11-28", hour: 0 }), "00:00");
    assert.equal(formatTrendPointTitle({ day: "2026-11-28", hour: 9 }), "2026-11-28 09:00");
    assert.equal(formatTrendPointLabel({ day: "2026-11-28", label: "11-28" }), "11-28");
    assert.equal(formatTrendPointTitle({ day: "2026-11-28", label: "11-28" }), "2026-11-28");
    assert.equal(formatTrendPointLabel({ day: "20261128" }), "20261128");
    assert.equal(formatTrendPointLabel({}), "");
    assert.equal(formatTrendPointTitle({}), "");
    assert.equal(formatTrendPointLabel(null), "");
    assert.equal(formatTrendPointTitle(undefined), "");
    assert.equal(formatTrendPointLabel({ day: "2026-11-28", hour: 24 }), "11-28");

    assert.equal(trendLabelEvery(0), 1);
    assert.equal(trendLabelEvery(7), 1);
    assert.equal(trendLabelEvery(8), 1);
    assert.equal(trendLabelEvery(24), 4);
    assert.equal(trendLabelEvery(30), 5);
    assert.equal(trendLabelEvery(60), 12);
    assert.equal(trendLabelEvery("not-a-number"), 1);

    assert.equal(isUnverifiedEmptyTrendPoint({ totalTokens: 0, calls: 0, cost: 0 }, "partial"), true);
    assert.equal(isUnverifiedEmptyTrendPoint({ totalTokens: 0, calls: 0, cost: 0 }, "ok"), false);
    assert.equal(isUnverifiedEmptyTrendPoint({ totalTokens: 0, calls: 1, cost: 0 }, "partial"), false);
    assert.equal(isUnverifiedEmptyTrendPoint({ totalTokens: 0, calls: 0, cost: 0.2 }, "partial"), false);
    assert.equal(isUnverifiedEmptyTrendPoint({ totalTokens: 0, errors: 1 }, "partial"), false);
    assert.equal(isUnverifiedEmptyTrendPoint(null, "partial"), false);
  });

  it("labels exactly the 12 even hours for Today while keeping all 24 hourly bars", () => {
    const hours = Array.from({ length: 24 }, (_, hour) => ({
      day: "2026-11-28",
      hour,
      totalTokens: hour * 10,
    }));
    const axis = buildTrendAxisModel(hours, { bucket: "hour", every: trendLabelEvery(24) });
    assert.equal(hours.length, 24);
    assert.equal(axis.length, 24);

    const shown = axis.filter((entry) => entry.show);
    assert.equal(shown.length, 12);
    assert.deepEqual(
      shown.map((entry) => entry.fullLabel),
      ["00:00", "02:00", "04:00", "06:00", "08:00", "10:00", "12:00", "14:00", "16:00", "18:00", "20:00", "22:00"],
    );
    assert.deepEqual(
      shown.map((entry) => entry.compactLabel),
      ["00", "02", "04", "06", "08", "10", "12", "14", "16", "18", "20", "22"],
    );
    assert.equal(axis[23].show, false, "23:00 must not have an axis label");
  });

  it("keeps terminal date-axis ticks separated and resolves roving chart focus", () => {
    const summaryLabels = (count, every) => Array.from(
      { length: count },
      (_, index) => (trendShowLabel(index, count, every) ? index : null),
    ).filter((index) => index !== null);

    assert.deepEqual(summaryLabels(7, trendLabelEvery(7)), [0, 1, 2, 3, 4, 5, 6]);
    assert.deepEqual(summaryLabels(24, trendLabelEvery(24)), [0, 4, 8, 12, 16, 23]);
    assert.deepEqual(summaryLabels(30, trendLabelEvery(30)), [0, 5, 10, 15, 20, 29]);

    const dateAxis = buildTrendAxisModel(
      Array.from({ length: 30 }, (_, index) => ({ day: `2026-11-${String((index % 28) + 1).padStart(2, "0")}` })),
      { bucket: "day", every: trendLabelEvery(30) },
    );
    assert.deepEqual(
      dateAxis.filter((entry) => entry.show).map((entry) => entry.index),
      [0, 5, 10, 15, 20, 29],
    );
    assert.deepEqual(
      dateAxis.filter((entry) => entry.show).map((entry) => entry.fullLabel),
      dateAxis.filter((entry) => entry.show).map((entry) => entry.compactLabel),
    );
    assert.equal(trendShowLabel(0, 1, 1), true);
    assert.equal(trendShowLabel(-1, 24, 4), false);
    assert.equal(trendShowLabel(24, 24, 4), false);
    assert.equal(trendShowLabel(3, 24, 0), true);
    assert.equal(trendShowLabel(3.5, 24, 4), false);
    assert.equal(trendShowLabel("0", 24, 4), false);
    assert.equal(trendShowLabel(0, 0, 1), false);

    assert.equal(trendFocusTarget(0, "ArrowRight", 24), 1);
    assert.equal(trendFocusTarget(0, "ArrowDown", 24), 1);
    assert.equal(trendFocusTarget(10, "ArrowLeft", 24), 9);
    assert.equal(trendFocusTarget(10, "ArrowUp", 24), 9);
    assert.equal(trendFocusTarget(23, "ArrowRight", 24), 23);
    assert.equal(trendFocusTarget(0, "ArrowLeft", 24), 0);
    assert.equal(trendFocusTarget(12, "Home", 24), 0);
    assert.equal(trendFocusTarget(12, "End", 24), 23);
    assert.equal(trendFocusTarget(12, "Tab", 24), null);
    assert.equal(trendFocusTarget(12, "Enter", 24), null);
    assert.equal(trendFocusTarget(0, "ArrowRight", 0), null);
    assert.equal(trendFocusTarget(99, "ArrowRight", 24), 1);
    assert.equal(trendFocusTarget(-3, "ArrowLeft", 24), 0);
    assert.equal(trendFocusTarget("bad", "End", 24), 23);
    assert.equal(trendFocusTarget(0, "ArrowRight", "24"), 1);
  });

  it("labels distinct clients and local sessions only in their own tabs", () => {
    assert.equal(breakdownLabel("agents", "agy"), "Antigravity CLI");
    assert.equal(breakdownLabel("agents", "antigravity"), "Antigravity");
    assert.equal(breakdownLabel("agents", "agy#work"), "agy#work");
    assert.equal(breakdownLabel("agents", "__proto__"), "__proto__");
    assert.equal(breakdownLabel("providers", "session-unknown"), "Local session");
    assert.equal(breakdownLabel("providers", "agy"), "agy");
    assert.equal(breakdownLabel("models", "session-unknown"), "session-unknown");
  });

  it("maps model families and provider names to bundled vendor logos", () => {
    const modelPairs = [
      ["claude", "claude-color"],
      ["gpt", "openai"],
      ["o1", "openai"],
      ["o3", "openai"],
      ["o4", "openai"],
      ["codex", "openai"],
      ["gemini", "gemini-color"],
      ["gemma", "gemini-color"],
      ["deepseek", "deepseek-color"],
      ["grok", "xai"],
      ["kimi", "kimi"],
      ["moonshot", "kimi"],
      ["glm", "zhipu-color"],
      ["qwen", "qwen-color"],
      ["qwq", "qwen-color"],
      ["mistral", "mistral-color"],
      ["codestral", "mistral-color"],
      ["devstral", "mistral-color"],
      ["magistral", "mistral-color"],
      ["minimax", "minimax-color"],
      ["mimo", "mimocode"],
      ["xiaomi", "mimocode"],
      ["step", "stepfun"],
    ];
    for (const [prefix, icon] of modelPairs) {
      assert.equal(vendorIconForModel(prefix), icon, prefix);
      assert.equal(vendorIconForModel(`${prefix}-chat`), icon, `${prefix}-chat`);
      assert.equal(vendorIconForModel(prefix.toUpperCase()), icon, prefix.toUpperCase());
    }

    // Relay ids match the model segment only, cache the last segment, and are
    // matched case-insensitively.
    assert.equal(vendorIconForModel("openrouter/claude-3.7"), "claude-color");
    assert.equal(vendorIconForModel("relay/vendor/DeepSeek-V3"), "deepseek-color");
    assert.equal(vendorIconForModel("claude-3.7"), "claude-color");
    assert.equal(vendorIconForModel("unknown-model"), "");
    assert.equal(vendorIconForModel(""), "");
    assert.equal(vendorIconForModel(null), "");
    assert.equal(vendorIconForModel(undefined), "");
    assert.equal(vendorIconForModel(42), "");

    const providerPairs = [
      ["anthropic", "claude-color"],
      ["claude", "claude-color"],
      ["openai", "openai"],
      ["codex", "codex-color"],
      ["chatgpt", "codex-color"],
      ["google", "gemini-color"],
      ["gemini", "gemini-color"],
      ["vertex", "vertexai-color"],
      ["vertexai", "vertexai-color"],
      ["google-vertex", "vertexai-color"],
      ["antigravity", "antigravity-color"],
      ["agy", "antigravity-color"],
      ["copilot", "githubcopilot"],
      ["github-copilot", "githubcopilot"],
      ["kiro", "kiro-color"],
      ["deepseek", "deepseek-color"],
      ["xai", "xai"],
      ["kimi", "kimi"],
      ["moonshot", "kimi"],
      ["moonshot-cn", "kimi"],
      ["kimi-code", "kimi"],
      ["kimi-code-cn", "kimi"],
      ["zhipu", "zhipu-color"],
      ["zai", "zhipu-color"],
      ["qwen", "qwen-color"],
      ["qwen-cn", "qwen-color"],
      ["qwen-token-plan", "qwen-color"],
      ["qwencloud", "qwen-color"],
      ["qwencloud-token-plan", "qwen-color"],
      ["qwen-decision", "qwen-color"],
      ["alibaba", "qwen-color"],
      ["bailian", "bailian-color"],
      ["bailian-token-plan", "bailian-color"],
      ["alibaba-token-plan", "bailian-color"],
      ["bailian-decision", "bailian-color"],
      ["baidu-qianfan", "baiducloud-color"],
      ["qianfan", "baiducloud-color"],
      ["tencent-cloud", "tencentcloud-color"],
      ["tencentcloud", "tencentcloud-color"],
      ["huaweicloud", "huaweicloud-color"],
      ["huawei-cloud", "huaweicloud-color"],
      ["volcengine", "volcengine-color"],
      ["volcengine-decision", "volcengine-color"],
      ["ark", "volcengine-color"],
      ["mistral", "mistral-color"],
      ["minimax", "minimax-color"],
      ["minimax-cn", "minimax-color"],
      ["xiaomi", "mimocode"],
      ["stepfun", "stepfun"],
      ["stepfun-cn", "stepfun"],
      ["groq", "groq"],
      ["openrouter", "openrouter"],
      ["azure", "azure-color"],
      ["azure-openai", "azure-color"],
      ["bedrock", "bedrock-color"],
      ["bedrock-mantle", "bedrock-color"],
      ["ollama", "ollama"],
      ["ollama-cloud", "ollama"],
      ["lmstudio", "lmstudio"],
      ["lm-studio", "lmstudio"],
      ["vercel", "vercel"],
      ["vercel-jev", "vercel"],
      ["together", "together-color"],
      ["togetherai", "together-color"],
      ["fireworks", "fireworks-color"],
      ["fireworks-nexus", "fireworks-color"],
      ["siliconflow", "siliconcloud-color"],
      ["siliconcloud", "siliconcloud-color"],
      ["nvidia", "nvidia-color"],
      ["nvidia-nim", "nvidia-color"],
      ["cloudflare", "cloudflare-color"],
      ["cloudflare-jev", "cloudflare-color"],
      ["workersai", "cloudflare-color"],
      ["modelscope", "modelscope-color"],
      ["aihubmix", "aihubmix-color"],
      ["302ai", "ai302-color"],
      ["voyage", "voyage-color"],
      ["voyageai", "voyage-color"],
      ["opencode", "opencode"],
      ["opencode-go", "opencode"],
      ["opencode-zen", "opencode"],
      ["cline", "cline"],
      ["clinepass", "cline"],
      ["kilo", "kilo"],
      ["nebius", "nebius"],
      ["perplexity", "perplexity-color"],
      ["cohere", "cohere-color"],
      ["huggingface", "huggingface-color"],
      ["github", "github"],
      ["magpie", "magpie"],
      ["remote-magpie", "magpie"],
      ["qoder", "qoder"],
      ["qoder-cn", "qoder"],
    ];
    for (const [provider, icon] of providerPairs) {
      assert.equal(vendorIconForProvider(provider), icon, provider);
      assert.equal(vendorIconForProvider(provider.toUpperCase()), icon, provider.toUpperCase());
    }

    // Provider lookup is an exact match, never a prefix or prototype hit.
    assert.equal(vendorIconForProvider("openai-compatible"), "");
    assert.equal(vendorIconForProvider("anthropic "), "");
    assert.equal(vendorIconForProvider(""), "");
    assert.equal(vendorIconForProvider("__proto__"), "");
    assert.equal(vendorIconForProvider("constructor"), "");
    assert.equal(vendorIconForProvider(null), "");
    assert.equal(vendorIconForProvider(42), "");

    const agentPairs = [
      ["claude", "claudecode-color"],
      ["claude-code", "claudecode-color"],
      ["Claude Code", "claudecode-color"],
      ["cc", "claudecode-color"],
      ["claude-desktop", "claudecode-color"],
      ["codex", "codex-color"],
      ["codex-cli", "codex-color"],
      ["gemini", "geminicli-color"],
      ["gemini-cli", "geminicli-color"],
      ["Gemini CLI", "geminicli-color"],
      ["agy", "antigravity-color"],
      ["antigravity", "antigravity-color"],
      ["antigravity-cli", "antigravity-color"],
      ["opencode", "opencode"],
      ["cursor", "cursor"],
      ["cursor-agent", "cursor"],
      ["zed", "zed"],
      ["vscode", "vscode"],
      ["vscodium", "vscode"],
      ["copilot", "githubcopilot"],
      ["gh-copilot", "githubcopilot"],
      ["cline", "cline"],
      ["roo", "roocode"],
      ["roocode", "roocode"],
      ["kilo", "kilo"],
      ["kilocode", "kilo"],
      ["windsurf", "windsurf"],
      ["trae", "trae"],
      ["kiro", "kiro-color"],
      ["amp", "amp-color"],
      ["goose", "goose"],
      ["pi", "pi"],
      ["devin", "devin"],
      ["droid", "factory"],
      ["factory", "factory"],
      ["hermes", "hermes"],
      ["hermes-agent", "hermes"],
      ["kimi", "kimi"],
      ["kimi-code", "kimi"],
      ["qwen", "qwen-color"],
      ["qwen-code", "qwen-color"],
      ["mimocode", "mimocode"],
      ["stepcode", "stepfun"],
      ["qoder", "qoder"],
      ["codebuddy", "codebuddy-color"],
      ["openclaw", "openclaw"],
      ["cherrystudio", "cherrystudio-color"],
      ["Cherry Studio", "cherrystudio-color"],
      ["lobehub", "lobehub-color"],
      ["raycast", "raycast"],
      ["obsidian", "obsidian"],
      ["grok", "xai"],
      ["magpie", "magpie"],
      ["curl", "curl"],
      ["memory", "memory"],
    ];
    for (const [agent, icon] of agentPairs) {
      assert.equal(vendorIconForAgent(agent), icon, agent);
      assert.equal(vendorIconForAgent(agent.toUpperCase()), icon, agent.toUpperCase());
    }

    // Profile-scoped Magpie agent ids resolve by their base id; unknown,
    // prefix-only, prototype, and non-string inputs return "".
    assert.equal(vendorIconForAgent("hermes#work"), "hermes");
    assert.equal(vendorIconForAgent("claude#personal"), "claudecode-color");
    assert.equal(vendorIconForAgent("#only-profile"), "");
    assert.equal(vendorIconForAgent("claude-custom"), "");
    assert.equal(vendorIconForAgent("claude "), "");
    assert.equal(vendorIconForAgent(""), "");
    assert.equal(vendorIconForAgent("__proto__"), "");
    assert.equal(vendorIconForAgent("constructor"), "");
    assert.equal(vendorIconForAgent(null), "");
    assert.equal(vendorIconForAgent(42), "");
  });

  it("keeps bundled SVG icon files in sync with view-model mappings and free of scripts or external URLs", async () => {
    const iconsDir = path.resolve(import.meta.dirname, "..", "src", "ui", "icons");
    const diskEntries = (await fs.readdir(iconsDir)).sort();
    const expectedEntries = BUNDLED_ICON_KEYS.map((key) => `${key}.svg`).sort();

    assert.deepEqual(diskEntries, expectedEntries, "src/ui/icons/ must match BUNDLED_ICON_KEYS 1-to-1");
    for (const key of BUNDLED_ICON_KEYS) {
      assert.match(key, /^[a-z0-9-]+$/, `invalid icon key: ${key}`);
      const content = await fs.readFile(path.join(iconsDir, `${key}.svg`), "utf8");
      assert.match(content, /<svg[\s>]/i, `${key}.svg must be an SVG document`);
      assert.doesNotMatch(content, /<script\b/i, `${key}.svg must not contain <script>`);
      assert.doesNotMatch(content, /\bon[a-z]+\s*=/i, `${key}.svg must not contain inline event handlers`);
      assert.doesNotMatch(content, /<foreignObject\b/i, `${key}.svg must not contain <foreignObject>`);
      const withoutXmlns = content.replace(/http:\/\/www\.w3\.org\/(2000\/svg|1999\/xlink)/g, "");
      assert.doesNotMatch(withoutXmlns, /https?:\/\//i, `${key}.svg must not reference external URLs`);
      assert.doesNotMatch(withoutXmlns, /url\(\s*["']?(?!#)/i, `${key}.svg must not contain external url()`);
      assert.doesNotMatch(withoutXmlns, /\b(?:xlink:)?href\s*=\s*["']?(?!#)/i, `${key}.svg must not contain external href`);
    }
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

  it("formats test-connection feedback from top-level canPush without mislabeling unknown permissions", () => {
    assert.equal(
      formatTestConnectionFeedback({ repo: "a/b", branch: "main", branchExists: true, canPush: true }),
      "Private repository verified: a/b [main, read/write token]",
    );
    assert.equal(
      formatTestConnectionFeedback({ repo: "a/b", branch: "main", branchExists: true, canPush: false }, "en"),
      "Private repository verified: a/b [main, read-only token]",
    );
    assert.equal(
      formatTestConnectionFeedback({ repo: "a/b", branch: "main", branchExists: true, canPush: null }, "en"),
      "Private repository verified: a/b [main]",
    );
    // Intentional zh assertion for the localized feedback string.
    assert.equal(
      formatTestConnectionFeedback({ repo: "a/b", branch: "main", branchExists: false, canPush: true }, "zh"),
      "私有仓库校验通过: a/b [main (空仓库，首次同步将自动初始化), 读写权限]",
    );
    assert.equal(
      formatTestConnectionFeedback(null, "en"),
      "Private repository verified:  [ (empty repo, will initialize on first sync)]",
    );
  });

  it("formats separated sync footer timestamps and deduplicated sync error banners in EN and ZH", () => {
    const localIso = new Date(2026, 10, 28, 9, 5).toISOString();
    const pullIso = new Date(2026, 10, 28, 9, 10).toISOString();
    const pushIso = new Date(2026, 10, 28, 9, 12).toISOString();

    assert.equal(formatSyncFooterMeta(null, "en"), "Last synced: Never");
    assert.equal(
      formatSyncFooterMeta({ repoConfigured: false, lastLocalSyncAt: localIso }, "en"),
      "Last synced: 2026-11-28 09:05",
    );
    // Intentional zh assertion for localized footer text.
    assert.equal(
      formatSyncFooterMeta({ repoConfigured: false, lastLocalSyncAt: null }, "zh"),
      "最近同步: 从未",
    );

    assert.equal(
      formatSyncFooterMeta({
        repoConfigured: true,
        pushEnabled: true,
        lastLocalSyncAt: localIso,
        lastPullAt: pullIso,
        lastPushAt: pushIso,
      }, "en"),
      "Local: 2026-11-28 09:05 · Pulled: 2026-11-28 09:10 · Pushed: 2026-11-28 09:12",
    );
    assert.equal(
      formatSyncFooterMeta({
        repoConfigured: true,
        pushEnabled: false,
        lastLocalSyncAt: localIso,
        lastPullAt: null,
        lastPushAt: pushIso,
      }, "en"),
      "Local: 2026-11-28 09:05 · Pulled: Never",
    );
    // Intentional zh assertion for localized multi-timestamp footer.
    assert.equal(
      formatSyncFooterMeta({
        repoConfigured: true,
        pushEnabled: true,
        lastLocalSyncAt: localIso,
        lastPullAt: pullIso,
        lastPushAt: pushIso,
      }, "zh"),
      "本地: 2026-11-28 09:05 · 拉取: 2026-11-28 09:10 · 推送: 2026-11-28 09:12",
    );

    assert.deepEqual(extractSyncBanners(null), []);
    assert.deepEqual(extractSyncBanners({ repoConfigured: false, lastPullError: "ignored" }), []);

    assert.deepEqual(
      extractSyncBanners({
        repoConfigured: true,
        pushEnabled: true,
        lastPullError: "GitHub 401 Bad credentials",
        lastPushError: "GitHub 403 Forbidden",
      }, undefined, "en"),
      [
        { kind: "pull", status: "error", text: "Remote pull failed: GitHub 401 Bad credentials" },
        { kind: "push", status: "error", text: "Publish failed: GitHub 403 Forbidden" },
      ],
    );

    // Exact match with a device warning suppresses duplicate pull banner; different error stays visible.
    assert.deepEqual(
      extractSyncBanners(
        {
          repoConfigured: true,
          pushEnabled: false,
          lastPullError: "GitHub timeout",
          lastPushError: "Should hide when push disabled",
        },
        [null, { deviceId: "2222222222222222", lastError: "GitHub timeout" }],
        "en",
      ),
      [],
    );

    // Intentional zh assertion for localized error banners.
    assert.deepEqual(
      extractSyncBanners(
        {
          repoConfigured: true,
          pushEnabled: true,
          lastPullError: "Network timeout",
          lastPushError: "Ref conflict",
        },
        [{ deviceId: "2222222222222222", lastError: "Different error" }],
        "zh",
      ),
      [
        { kind: "pull", status: "error", text: "远端拉取失败: Network timeout" },
        { kind: "push", status: "error", text: "本地推送失败: Ref conflict" },
      ],
    );

    assert.deepEqual(
      extractSyncBanners(
        {
          repoConfigured: false,
          legacyUnimported: { path: "/legacy", reason: "WORLD_WRITABLE_ANCESTOR", acknowledged: false },
        },
        [],
        "en",
      ),
      [
        {
          kind: "legacy",
          status: "warn",
          text: "Using fallback data directory; previous data was not auto-imported due to unsafe parent folder permissions. Auto-publish is paused until you save Settings.",
        },
      ],
    );
    assert.deepEqual(
      extractSyncBanners(
        {
          repoConfigured: false,
          legacyUnimported: { path: "/legacy", reason: "WORLD_WRITABLE_ANCESTOR", acknowledged: true },
        },
        [],
        "zh",
      ),
      [],
    );
  });

  it("computes effective log levels, retention hints, and preview lines cleanly in EN and ZH", () => {
    assert.equal(resolveUiEffectiveLogLevel(), "off");
    assert.equal(resolveUiEffectiveLogLevel({ draftLevel: "debug", config: {} }), "debug");
    assert.equal(resolveUiEffectiveLogLevel({ draftLevel: "info", config: { logDisabledReason: "INSECURE_LOG_TARGET" } }), "off");
    assert.equal(resolveUiEffectiveLogLevel({ draftLevel: "off", config: { logLevelSource: "env", effectiveLogLevel: "warn" } }), "warn");
    assert.equal(resolveUiEffectiveLogLevel({ draftLevel: "off", config: { logLevelSource: "env", effectiveLogLevel: "" } }), "off");

    assert.equal(formatLogRetentionHint(), "Keeps up to 3 files (2 MiB each, up to 6 MiB total).");
    assert.equal(formatLogRetentionHint(2, 1, "en"), "Keeps up to 1 file (2 MiB each, up to 2 MiB total).");
    assert.equal(formatLogRetentionHint(2, 3, "en"), "Keeps up to 3 files (2 MiB each, up to 6 MiB total).");
    // Intentional zh assertion for localized Settings logging retention hint.
    assert.equal(formatLogRetentionHint(5, 10, "zh"), "最多保留 10 个文件（单文件上限 5 MiB，总上限约 50 MiB）。");

    assert.equal(formatLogPreviewLine(), " []  — ");
    assert.equal(
      formatLogPreviewLine({
        ts: "2026-12-06T00:00:00Z",
        level: "info",
        event: "server.ready",
        msg: "Listening",
        meta: { port: 18792 },
      }),
      "2026-12-06T00:00:00Z [INFO] server.ready — Listening (port=18792)",
    );
    assert.equal(
      formatLogPreviewLine({ ts: "t", level: "warn", event: "e", msg: "m", meta: {} }),
      "t [WARN] e — m",
    );
  });

  it("builds hourly/calendar activity heatmap models, stats, and 2D keyboard navigation", () => {
    assert.equal(ACTIVITY_WEEKDAY_KEYS.length, 7);
    assert.equal(activityMetricValue(null, "tokens"), 0);
    assert.equal(activityMetricValue({ totalTokens: 100, calls: 3, cost: 0.2 }, "tokens"), 100);
    assert.equal(activityMetricValue({ totalTokens: 100, calls: 3, cost: 0.2 }, "calls"), 3);
    assert.equal(activityMetricValue({ totalTokens: 100, calls: 3, cost: 0.2 }, "cost"), 0.2);
    assert.equal(computeHeatLevel(0, 100), 0);
    assert.equal(computeHeatLevel(50, 0), 0);
    assert.equal(computeHeatLevel(25, 100), 1);
    assert.equal(computeHeatLevel(50, 100), 2);
    assert.equal(computeHeatLevel(75, 100), 3);
    assert.equal(computeHeatLevel(100, 100), 4);
    const days = [1, 2, 3, 4, 5, 6, 7, 8, 1000].map((calls, i) => ({
      day: "2026-11-0" + (i + 1), weekday: (i + 6) % 7, calls,
    }));
    const dense = buildCalendarHeatmapModel({ calendar: { days, availability: "ok" } }, "calls");
    assert.deepEqual(dense.weeks.flat().filter((cell) => cell.day).map((cell) => cell.level),
      [1, 1, 1, 2, 2, 3, 3, 4, 4]);
    assert.equal(formatHourWindow(9), "09:00–10:00");
    assert.equal(formatHourWindow(23), "23:00–00:00");

    const matrix = Array.from({ length: 7 }, () => Array.from({ length: 24 }, () => ({ calls: 0, totalTokens: 0, cost: 0 })));
    matrix[0][14] = { calls: 4, totalTokens: 400, cost: 0.12 };
    matrix[2][14] = { calls: 2, totalTokens: 200, cost: 0.08 };
    matrix[2][9] = { calls: 5, totalTokens: 100, cost: 0.5 };

    const activity = {
      availability: "ok",
      hourly: {
        availability: "partial",
        matrix,
        coveredWeekdays: [true, false, true, true, true, true, true],
        dailyOnly: { calls: 1, totalTokens: 50, cost: 0.01 },
      },
      calendar: {
        availability: "ok",
        startDay: "2026-11-25",
        endDay: "2026-12-02",
        truncated: false,
        days: [
          { day: "2026-11-25", weekday: 2, calls: 0, totalTokens: 0, cost: 0, hasHourly: false, hasDailyOnly: false, missing: true },
          { day: "2026-11-26", weekday: 3, calls: 0, totalTokens: 0, cost: 0, hasHourly: false, hasDailyOnly: false, missing: false },
          { day: "2026-11-27", weekday: 4, calls: 3, totalTokens: 300, cost: 0.1, hasHourly: true, hasDailyOnly: false, missing: false },
          { day: "2026-11-28", weekday: 5, calls: 6, totalTokens: 600, cost: 0.3, hasHourly: true, hasDailyOnly: false, missing: false },
          { day: "2026-11-29", weekday: 6, calls: 1, totalTokens: 100, cost: 0.05, hasHourly: false, hasDailyOnly: true, missing: false },
          { day: "2026-11-30", weekday: 0, calls: 0, totalTokens: 0, cost: 0, hasHourly: false, hasDailyOnly: false, missing: false },
          { day: "2026-12-01", weekday: 1, calls: 2, totalTokens: 200, cost: 0.08, hasHourly: true, hasDailyOnly: false, missing: false },
          { day: "2026-12-02", weekday: 2, calls: 1, totalTokens: 150, cost: 0.04, hasHourly: true, hasDailyOnly: false, missing: false },
        ],
      },
      stats: { activeDays: 5, totalDays: 8, avgCallsPerActiveDay: 2.6 },
    };

    const tokenStats = computeActivityStats(activity, { metric: "tokens" });
    assert.deepEqual(tokenStats.peakHour, { hour: 14, label: "14:00–15:00", value: 600 });
    assert.deepEqual(tokenStats.peakDay, { day: "2026-11-28", value: 600 });
    assert.equal(tokenStats.activeDays, 5);
    assert.equal(tokenStats.avgCallsPerActiveDay, 2.6);

    const costStats = computeActivityStats(activity, { metric: "cost", daily: [{ day: "2026-10-01", cost: 1.5, totalTokens: 100, calls: 1 }] });
    assert.deepEqual(costStats.peakHour, { hour: 9, label: "09:00–10:00", value: 0.5 });
    assert.deepEqual(costStats.peakDay, { day: "2026-10-01", value: 1.5 });

    const emptyStats = computeActivityStats({ hourly: { availability: "unavailable" }, calendar: { days: [] } });
    assert.equal(emptyStats.peakHour, null);
    assert.equal(emptyStats.peakDay, null);
    assert.equal(emptyStats.activeDays, 0);
    assert.equal(emptyStats.avgCallsPerActiveDay, null);

    const hourlyModel = buildHourlyHeatmapModel(activity, "tokens");
    assert.equal(hourlyModel.availability, "partial");
    assert.equal(hourlyModel.maxValue, 400);
    assert.equal(hourlyModel.hourMaxValue, 600);
    assert.equal(hourlyModel.coveredDayCount, 6);
    assert.equal(hourlyModel.hourTotals.length, 24);
    assert.equal(hourlyModel.hourTotals[14].value, 600);
    assert.equal(hourlyModel.hourTotals[14].ratio, 1);
    assert.equal(hourlyModel.hourTotals[14].isPeak, true);
    assert.equal(hourlyModel.hourTotals[14].state, "active");
    assert.equal(hourlyModel.hourTotals[0].state, "zero");
    assert.equal(hourlyModel.rows[0].cells[14].state, "active");
    assert.equal(hourlyModel.rows[0].cells[14].level, 4);
    assert.equal(hourlyModel.rows[0].cells[0].state, "zero");
    assert.equal(hourlyModel.rows[0].cells[0].level, 0);
    assert.equal(hourlyModel.rows[1].cells[0].state, "out-of-range");
    assert.equal(hourlyModel.rows[1].cells[0].level, -1);

    const unavailableHourly = buildHourlyHeatmapModel(null, "tokens");
    assert.equal(unavailableHourly.availability, "unavailable");
    assert.equal(unavailableHourly.coveredDayCount, 0);
    assert.equal(unavailableHourly.hourTotals[0].state, "missing");
    assert.equal(unavailableHourly.rows[0].cells[0].state, "missing");

    const calModel = buildCalendarHeatmapModel(activity, "tokens");
    assert.equal(calModel.weeks.length, 2);
    assert.equal(calModel.weeks[0][0].state, "out-of-range");
    assert.equal(calModel.weeks[0][2].state, "missing");
    assert.equal(calModel.weeks[0][3].state, "zero");
    assert.equal(calModel.weeks[0][5].state, "active");
    assert.equal(calModel.weeks[0][5].level, 4);
    assert.equal(calModel.weeks[1][6].state, "out-of-range");

    const crossMonth = buildCalendarHeatmapModel({
      calendar: {
        availability: "ok",
        startDay: "2026-11-29",
        endDay: "2026-12-01",
        days: [
          { day: "2026-11-29", weekday: 6, calls: 1, totalTokens: 10, cost: 0.01, hasHourly: true, hasDailyOnly: false, missing: false },
          { day: "2026-11-30", weekday: 0, calls: 0, totalTokens: 0, cost: 0, hasHourly: false, hasDailyOnly: false, missing: false },
          { day: "2026-12-01", weekday: 1, calls: 2, totalTokens: 20, cost: 0.02, hasHourly: true, hasDailyOnly: false, missing: false },
        ],
      },
    }, "tokens");
    assert.equal(crossMonth.weeks[1][1].day, "2026-12-01");

    const emptyCal = buildCalendarHeatmapModel(null, "tokens");
    assert.equal(emptyCal.weeks.length, 0);

    assert.equal(activityGridFocusTarget(0, "ArrowRight", { cols: 24, count: 168 }), 1);
    assert.equal(activityGridFocusTarget(1, "ArrowLeft", { cols: 24, count: 168 }), 0);
    assert.equal(activityGridFocusTarget(0, "ArrowDown", { cols: 24, count: 168 }), 24);
    assert.equal(activityGridFocusTarget(24, "ArrowUp", { cols: 24, count: 168 }), 0);
    assert.equal(activityGridFocusTarget(50, "Home", { cols: 24, count: 168 }), 0);
    assert.equal(activityGridFocusTarget(50, "End", { cols: 24, count: 168 }), 167);
    assert.equal(activityGridFocusTarget(50, "Tab", { cols: 24, count: 168 }), null);
    assert.equal(activityGridFocusTarget(0, "ArrowRight", { cols: 24, count: 0 }), null);
    assert.equal(activityGridFocusTarget(-1, "ArrowRight", { cols: 24, count: 10 }), 1);
  });
});
