import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { describe, it } from "node:test";
import {
  createDom,
  createWindow,
  findAllByClass,
  findByClass,
  fireEvent,
  settleUntil,
} from "./helpers/mini-dom.mjs";

const uiDir = path.resolve(import.meta.dirname, "..", "src", "ui");
const TODAY = "2026-11-28";

function pad(value) {
  return String(value).padStart(2, "0");
}

function shiftDay(day, offset) {
  const [year, month, date] = day.split("-").map(Number);
  const value = new Date(Date.UTC(year, month - 1, date + offset));
  return `${value.getUTCFullYear()}-${pad(value.getUTCMonth() + 1)}-${pad(value.getUTCDate())}`;
}

function makeDevice(deviceId, displayName, isLocal, tokens) {
  return {
    deviceId,
    displayName,
    isLocal,
    status: "ok",
    lastSyncedAt: "2026-11-28T12:00:00.000Z",
    lastError: null,
    coverage: { firstDay: "2026-10-30", lastDay: TODAY },
    totals: {
      calls: 1,
      errors: 0,
      excludedForwarded: 0,
      input: tokens,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      cost: 0.01,
      totalTokens: tokens,
      cacheHitRatio: 0,
    },
  };
}

function makeSummary(range) {
  let points;
  let startDay;
  let endDay;
  if (range === "today") {
    startDay = TODAY;
    endDay = TODAY;
    points = Array.from({ length: 24 }, (_, hour) => ({
      key: `${TODAY}T${pad(hour)}`,
      day: TODAY,
      hour,
      label: `${pad(hour)}:00`,
      calls: hour + 1,
      errors: 0,
      input: 100 + hour,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      cost: 0.01,
      totalTokens: 100 + hour,
      models: [
        { name: "gpt-5", totalTokens: 80 + hour, calls: 1, cost: 0.005 },
        { name: "claude", totalTokens: 20, calls: 1, cost: 0.005 },
      ],
    }));
  } else {
    const count = { "7d": 7, "30d": 30, all: 15 }[range] || 30;
    startDay = shiftDay(TODAY, -(count - 1));
    endDay = TODAY;
    points = Array.from({ length: count }, (_, index) => {
      const day = shiftDay(startDay, index);
      return {
        key: day,
        day,
        label: day.slice(5),
        calls: 1,
        errors: 0,
        input: 500 + index,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        cost: 0.01,
        totalTokens: 500 + index,
        ...(index > 0 ? {
          models: [
            { name: "gpt-5", totalTokens: 190 + index },
            { name: "claude", totalTokens: 100 },
            { name: "gemini", totalTokens: 75 },
            { name: "llama", totalTokens: 70 },
            { name: "one", totalTokens: 20 },
            { name: "two", totalTokens: 14 },
            { name: "three", totalTokens: 9 },
            { name: "four", totalTokens: 7 },
          ],
        } : {}),
      };
    });
  }

  return {
    range,
    deviceFilter: "all",
    bounds: { startDay, endDay },
    todayDay: TODAY,
    reportingTimeZone: "UTC",
    totals: {
      calls: 12,
      errors: 0,
      excludedForwarded: 0,
      input: 4000,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      cost: 0.12,
      totalTokens: 4000,
      cacheHitRatio: 0,
    },
    devices: [
      makeDevice("1111111111111111", "Local", true, 3000),
      makeDevice("2222222222222222", "Remote", false, 1000),
    ],
    daily: [],
    trend: {
      bucket: range === "today" ? "hour" : "day",
      timeZone: range === "today" ? "UTC" : null,
      startDay,
      endDay,
      points,
      dailyOnly: null,
      availability: "ok",
      sources: { verified: 2, stale: 0, unknown: 0 },
    },
    topModels: [
      {
        name: "claude-3.7-sonnet",
        calls: 4,
        input: 100,
        output: 50,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 150,
        cost: 0.02,
      },
      {
        name: "mystery-model",
        calls: 1,
        input: 10,
        output: 5,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 15,
        cost: 0.001,
      },
    ],
    topAgents: [
      {
        name: "claude",
        calls: 3,
        input: 80,
        output: 40,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 120,
        cost: 0.015,
      },
      {
        name: "opencode",
        calls: 2,
        input: 40,
        output: 20,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 60,
        cost: 0.008,
      },
      {
        name: "mystery-agent",
        calls: 1,
        input: 10,
        output: 5,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 15,
        cost: 0.001,
      },
    ],
    topProviders: [
      {
        name: "openrouter",
        calls: 2,
        input: 20,
        output: 10,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 30,
        cost: 0.004,
      },
      {
        name: "ollama",
        calls: 1,
        input: 10,
        output: 5,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 15,
        cost: 0,
      },
      {
        name: "session-unknown",
        calls: 1,
        input: 5,
        output: 5,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 10,
        cost: 0,
      },
    ],
    sync: {
      pushEnabled: false,
      repoConfigured: false,
      autoSyncIntervalMin: 3,
      lastLocalSyncAt: null,
      lastPushAt: null,
      lastPushError: null,
      lastPullAt: null,
      lastPullAttemptAt: null,
      lastPullError: null,
    },
  };
}

function response(data) {
  return {
    ok: true,
    status: 200,
    async json() {
      return data;
    },
  };
}

function errorResponse(status, data) {
  return {
    ok: false,
    status,
    async json() {
      return data;
    },
  };
}

let pageImportSeq = 0;

/**
 * Load a fresh execution of src/ui/app.js in both Node and Bun (Bun strips
 * query strings and resolves symlinks on import(), so each run gets an
 * isolated entry file whose relative imports point to the real uiDir modules).
 */
async function withFreshAppImport(fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "magpie-ui-page-"));
  try {
    const raw = await fs.readFile(path.join(uiDir, "app.js"), "utf8");
    const rewritten = raw.replace(
      /from\s+"\.\/([^"]+)"/g,
      (_match, file) => `from ${JSON.stringify(pathToFileURL(path.join(uiDir, file)).href)}`,
    );
    const entry = path.join(dir, `app-${++pageImportSeq}.mjs`);
    await fs.writeFile(entry, rewritten, "utf8");
    await fn(pathToFileURL(entry).href);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

function trackLocationNavigation(window, { allowReplace = true } = {}) {
  const replaceTargets = [];
  let reloadCalls = 0;
  if (allowReplace) {
    window.location.replace = (url) => {
      replaceTargets.push(String(url));
    };
  } else {
    window.location.replace = undefined;
  }
  window.location.reload = () => {
    reloadCalls += 1;
  };
  return { replaceTargets, getReloadCalls: () => reloadCalls };
}

function defaultStoredConfig(overrides = {}) {
  return {
    repo: "",
    branch: "",
    prefix: "devices",
    deviceId: "1111111111111111",
    deviceName: "Local",
    lang: "en",
    pushEnabled: false,
    filterForwarded: true,
    pushIntervalSec: 300,
    autoSyncIntervalMin: 3,
    tokenConfigured: true,
    tokenSource: "file",
    tokenHint: "masked-file-token",
    ...overrides,
  };
}

function installGlobals(document, window, fetchImpl) {
  const saved = new Map();
  for (const [name, value] of [
    ["document", document],
    ["window", window],
    ["navigator", { language: "en" }],
    ["fetch", fetchImpl],
  ]) {
    saved.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    Object.defineProperty(globalThis, name, {
      configurable: true,
      writable: true,
      value,
    });
  }
  return () => {
    for (const [name, descriptor] of saved) {
      if (descriptor) {
        Object.defineProperty(globalThis, name, descriptor);
      } else {
        delete globalThis[name];
      }
    }
  };
}

describe("real dashboard page controller (offline)", () => {
  for (const lang of ["en", "zh"]) {
    it(`handles late boot config with the ${lang} preference while Settings is open`, async () => {
      const html = await fs.readFile(path.join(uiDir, "index.html"), "utf8");
      const document = createDom(html);
      const window = createWindow(document);
      const bootConfig = Promise.withResolvers();
      const repo = "fixture/usage";
      let configCalls = 0;
      let refreshCalls = 0;
      const fetchImpl = async (input) => {
        const [route, query] = String(input).split("?");
        if (route === "./api/config") {
          return ++configCalls === 1 ? bootConfig.promise : response(defaultStoredConfig());
        }
        if (route === "./api/summary") {
          return response(makeSummary(new URLSearchParams(query).get("range")));
        }
        if (route === "./api/refresh") {
          refreshCalls += 1;
          return response({ summary: null });
        }
        throw new Error(`unexpected offline fetch: ${route}`);
      };
      const restoreGlobals = installGlobals(document, window, fetchImpl);
      const get = (id) => document.getElementById(id);
      const visibleNodes = () => ["kpi-strip", "trend-container", "device-tabs", "breakdown-list"]
        .map((id) => get(id).children[0]);
      try {
        await withFreshAppImport(async (moduleUrl) => {
          await import(moduleUrl);
          await settleUntil(() => get("kpi-strip").children.length > 1);
          const initialKpi = get("kpi-strip").children[0];
          await fireEvent(get("range-group").children[0], "click");
          await settleUntil(() => get("kpi-strip").children.length > 1 && get("kpi-strip").children[0] !== initialKpi);
          await fireEvent(get("settings-btn"), "click");
          await settleUntil(() => get("cfg-device-name").value === "Local");
          get("cfg-device-name").value = "Unsaved draft";
          const before = visibleNodes();
          assert.ok(before.every(Boolean));

          bootConfig.resolve(response(defaultStoredConfig({ repo, branch: "main", lang, autoSyncIntervalMin: 0 })));
          await settleUntil(() => refreshCalls === 1 && !get("refresh-btn").disabled);
          assert.ok(get("sync-footer").textContent.includes(repo));
          assert.equal(document.documentElement.lang, lang === "zh" ? "zh-CN" : "en");
          assert.equal(get("range-group").children[0].getAttribute("aria-pressed"), "true");
          assert.equal(get("settings-drawer").classList.contains("hidden"), false);
          assert.equal(get("cfg-device-name").value, "Unsaved draft");
          for (const [index, node] of visibleNodes().entries()) {
            if (lang === "en") {
              assert.equal(node, before[index]);
            } else {
              assert.notEqual(node, before[index]);
            }
          }
        });
      } finally {
        restoreGlobals();
      }
    });
  }
  it("renders dashboard trends and selection recovery, and preserves settings workflows across tabs", async () => {
    const html = await fs.readFile(path.join(uiDir, "index.html"), "utf8");
    const document = createDom(html);
    const window = createWindow(document);
    const navTracker = trackLocationNavigation(window);
    const summaries = {
      today: makeSummary("today"),
      "7d": makeSummary("7d"),
      "30d": makeSummary("30d"),
      all: makeSummary("all"),
    };
    let failSummary = false;
    let remoteHasHours = false;
    let storedConfig = {
      repo: "",
      branch: "",
      prefix: "devices",
      deviceId: "1111111111111111",
      deviceName: "Local",
      lang: "en",
      modelPalette: {
        light: ["#123456", "#234567", "#345678", "#456789"],
        dark: ["#654321", "#765432", "#876543", "#987654"],
      },
      pushEnabled: false,
      filterForwarded: true,
      pushIntervalSec: 300,
      tokenConfigured: true,
      tokenSource: "file",
      tokenHint: "masked-file-token",
    };
    let configPostError = null;
    let configGetError = null;
    let refreshError = null;
    let refreshPayloadOverride = null;
    const configPosts = [];
    const testConnPosts = [];
    let testConnResponse = {
      ok: true,
      repo: "alice/private-usage",
      branch: "main",
      branchExists: true,
      canPush: true,
    };
    const refreshCalls = [];

    const withRepoConfigured = (summary) => ({
      ...summary,
      sync: { ...summary.sync, repoConfigured: Boolean(storedConfig.repo) },
    });

    const fetchImpl = async (input, init = {}) => {
      const url = String(input);
      if (url.startsWith("./api/config")) {
        const method = init.method || "GET";
        if (method === "POST") {
          if (configPostError) {
            return {
              ok: false,
              status: 400,
              async json() {
                return { error: configPostError };
              },
            };
          }
          const body = JSON.parse(init.body);
          configPosts.push(body);
          const { githubToken, clearToken, ...fields } = body;
          storedConfig = { ...storedConfig, ...fields };
          if (storedConfig.tokenSource !== "env") {
            if (githubToken) {
              Object.assign(storedConfig, {
                tokenConfigured: true,
                tokenSource: "file",
                tokenHint: "masked-file-token",
              });
            } else if (clearToken) {
              Object.assign(storedConfig, { tokenConfigured: false, tokenSource: "none", tokenHint: "" });
            }
          }
        } else if (configGetError) {
          return {
            ok: false,
            status: 503,
            async json() {
              return { error: configGetError };
            },
          };
        }
        return response(storedConfig);
      }
      if (url.startsWith("./api/summary")) {
        if (failSummary) {
          throw new Error("offline summary failure");
        }
        const params = new URLSearchParams(url.split("?")[1] || "");
        const range = params.get("range") || "7d";
        const summary = withRepoConfigured(summaries[range] || summaries["7d"]);
        if (range === "today" && params.get("device") === "2222222222222222" && !remoteHasHours) {
          summary.trend = {
            ...summary.trend,
            points: [],
            dailyOnly: { day: TODAY, totalTokens: 1000, calls: 1, cost: 0.01 },
          };
        }
        return response(summary);
      }
      if (url.startsWith("./api/refresh")) {
        refreshCalls.push(init);
        if (refreshError) {
          return {
            ok: false,
            status: 500,
            async json() {
              return { error: refreshError };
            },
          };
        }
        const body = init.body ? JSON.parse(init.body) : {};
        const summary = withRepoConfigured(summaries[body.range] || summaries["7d"]);
        if (refreshPayloadOverride) {
          return response({ summary, ...refreshPayloadOverride });
        }
        return response({
          summary,
          local: { ok: true },
          push: { ok: true, skipped: true },
          pull: { ok: true, skipped: true },
        });
      }
      if (url.startsWith("./api/test-connection")) {
        testConnPosts.push(JSON.parse(init.body));
        return response(testConnResponse);
      }
      throw new Error(`unexpected offline fetch: ${url}`);
    };

    const restoreGlobals = installGlobals(document, window, fetchImpl);
    const moduleUrl = `${pathToFileURL(path.join(uiDir, "app.js")).href}?page-test=${Date.now()}-${++pageImportSeq}`;

    const trendContainer = () => document.getElementById("trend-container");
    const pointReadout = () => findByClass(trendContainer(), "model-trend-readout");
    const ranking = () => findByClass(trendContainer(), "model-trend-ranking");
    const bars = () => {
      const node = findByClass(trendContainer(), "bars");
      return node ? node.children : [];
    };
    const labels = () => {
      const node = findByClass(trendContainer(), "labels");
      return node ? node.children : [];
    };
    const shownLabels = () => labels().filter((node) => node.textContent !== "");
    const rangeButtons = () => document.getElementById("range-group").children;
    const deviceTabs = () => document.getElementById("device-tabs").children;
    const clickRange = (index) => fireEvent(rangeButtons()[index], "click");
    const clickDevice = (index) => fireEvent(deviceTabs()[index], "click");

    try {
      await import(moduleUrl);
      await settleUntil(() => refreshCalls.length > 0, { message: "boot refresh did not run" });
      await settleUntil(
        () => bars().length === 7 && document.getElementById("refresh-btn").disabled === false,
        { message: "initial 7d page did not settle" },
      );
      assert.equal(refreshCalls.length, 1, "unconfigured boot must skip pullIfStale");
      assert.deepEqual(JSON.parse(refreshCalls[0].body), {
        range: "7d",
        device: "all",
        push: false,
        pull: false,
      });
      assert.match(document.getElementById("sync-footer").textContent, /Local only/);
      assert.match(document.getElementById("sync-footer").textContent, /Last synced: Never/);

      assert.equal(document.documentElement.style["--model-light-1"], "#123456");
      assert.equal(document.documentElement.style["--model-dark-4"], "#987654");
      const chartMode = document.getElementById("trend-mode");
      assert.equal(chartMode.hidden, false);
      assert.equal(chartMode.children[0].getAttribute("aria-pressed"), "true");
      assert.equal(findAllByClass(bars()[1], "model-trend-swatch").length, 9);
      assert.match(bars()[1].getAttribute("aria-label"), /gpt-5 191.*Other models 7.*Model unavailable 15/);
      assert.match(bars()[0].getAttribute("aria-label"), /Model unavailable 500/);
      assert.match(ranking().textContent, /gpt-5/);
      assert.equal(findAllByClass(trendContainer(), "trend-jump").length, 0);
      const weeklyRanking = ranking().textContent;
      fireEvent(chartMode.children[1], "click");
      assert.equal(chartMode.children[1].getAttribute("aria-pressed"), "true");
      assert.equal(document.activeElement, chartMode.children[1]);
      assert.equal(findAllByClass(trendContainer(), "model-trend-curve").length, 9);
      assert.equal(ranking().textContent, weeklyRanking);
      assert.match(bars()[1].getAttribute("aria-label"), /501 tokens.*gpt-5 191/);

      // Today: 24 bars, 12 even-hour labels, no 23:00 axis label.
      clickRange(0);
      await settleUntil(() => bars().length === 24, { message: "Today chart did not render" });
      assert.equal(bars().length, 24);
      assert.equal(labels().length, 24);
      assert.equal(chartMode.hidden, false);
      assert.equal(chartMode.children[1].getAttribute("aria-pressed"), "true");
      assert.equal(findAllByClass(trendContainer(), "model-trend-curve").length, 2);
      assert.equal(findAllByClass(trendContainer(), "model-trend-band").length, 2);
      const rankText = ranking().textContent;
      assert.match(rankText, /Model ranking.*gpt-5.*2.2K.*claude.*480/);
      assert.equal(document.getElementById("trend-heading").hidden, false);
      assert.match(pointReadout().textContent, /23:00.*123 tokens/);
      assert.equal(bars()[23].getAttribute("aria-current"), "true");
      fireEvent(chartMode.children[0], "click");
      assert.equal(findAllByClass(bars()[1], "model-trend-swatch").length, 2);
      const stack = findByClass(bars()[1], "model-trend-stack");
      assert.equal(stack.style.height, `${101 / 200 * 100}%`);
      assert.deepEqual(stack.children.map((segment) => segment.style.flexGrow), ["81", "20"]);
      assert.match(bars()[1].getAttribute("aria-label"), /gpt-5 81.*claude 20/);

      const fullLabels = findAllByClass(trendContainer(), "axis-full").map((node) => node.textContent);
      const compactLabels = findAllByClass(trendContainer(), "axis-compact").map((node) => node.textContent);
      assert.deepEqual(fullLabels, [
        "00:00", "02:00", "04:00", "06:00", "08:00", "10:00",
        "12:00", "14:00", "16:00", "18:00", "20:00", "22:00",
      ]);
      assert.deepEqual(compactLabels, [
        "00", "02", "04", "06", "08", "10", "12", "14", "16", "18", "20", "22",
      ]);
      assert.equal(labels()[23].textContent, "", "23:00 must not have an axis label");

      // Odd-hour hover and keyboard detail use the full hourly bucket.
      const oddBar = bars()[1];
      assert.match(oddBar.getAttribute("aria-label"), /2026-11-28 01:00/);
      fireEvent(oddBar, "mouseenter");
      assert.match(pointReadout().textContent, /01:00.*101 tokens/);
      assert.equal(ranking().textContent, rankText);
      assert.equal(bars()[23].getAttribute("aria-current"), "true", "hover must only preview");
      fireEvent(oddBar, "mouseleave");
      assert.match(pointReadout().textContent, /23:00.*123/);

      bars()[0].focus();
      assert.equal(document.activeElement, bars()[0]);
      assert.equal(bars()[0].tabIndex, 0);
      assert.equal(bars()[1].tabIndex, -1);
      const tabEvent = fireEvent(bars()[0], "keydown", { key: "Tab" });
      assert.equal(tabEvent.defaultPrevented, false, "Tab must leave the chart");

      fireEvent(bars()[0], "keydown", { key: "ArrowRight" });
      assert.equal(document.activeElement, bars()[1]);
      assert.equal(bars()[1].tabIndex, 0);
      assert.equal(bars()[0].tabIndex, -1);
      assert.match(pointReadout().textContent, /01:00.*101/);
      assert.match(bars()[1].getAttribute("aria-label"), /101 tokens/);
      bars()[1].blur();
      assert.equal(document.activeElement, null);
      assert.match(pointReadout().textContent, /01:00.*101/);
      assert.equal(bars()[1].getAttribute("aria-current"), "true");
      fireEvent(bars()[3], "click");
      assert.equal(bars()[3].getAttribute("aria-current"), "true");
      assert.match(pointReadout().textContent, /03:00.*103/);

      clickDevice(2);
      await settleUntil(() => chartMode.hidden && trendContainer().textContent.includes("Hourly detail is unavailable"));
      assert.equal(bars().length, 0);
      assert.match(trendContainer().textContent, /Daily total without hourly detail/);
      // Remote device WITH hourly data renders the full 24-hour Today chart without daily-only notice.
      clickDevice(0);
      await settleUntil(() => bars().length === 24);
      remoteHasHours = true;
      clickDevice(2);
      await settleUntil(
        () => deviceTabs()[2].getAttribute("aria-selected") === "true" && bars().length === 24,
        { message: "remote device with hours should render 24-hour chart" },
      );
      assert.equal(chartMode.hidden, false);
      assert.equal(trendContainer().textContent.includes("Hourly detail is unavailable"), false);
      assert.equal(trendContainer().textContent.includes("Daily total without hourly detail"), false);
      remoteHasHours = false;
      clickDevice(0);
      await settleUntil(() => bars().length === 24);
      fireEvent(chartMode.children[1], "click");
      assert.match(pointReadout().textContent, /03:00.*103 tokens/);

      // 7d and 30d navigation retain every daily position.
      clickRange(1);
      await settleUntil(() => bars().length === 7, { message: "7d chart did not render" });
      assert.equal(labels().length, 7);
      assert.equal(shownLabels().length, 7);
      assert.equal(chartMode.children[1].getAttribute("aria-pressed"), "true");
      fireEvent(chartMode.children[0], "click");
      assert.equal(chartMode.children[0].getAttribute("aria-pressed"), "true");
      assert.match(bars()[0].getAttribute("aria-label"), /2026-11-22/);
      assert.match(bars()[6].getAttribute("aria-label"), /2026-11-28/);

      clickRange(2);
      await settleUntil(() => bars().length === 30, { message: "30d chart did not render" });
      assert.equal(labels().length, 30);
      assert.equal(chartMode.hidden, false);
      assert.equal(shownLabels().length, 6, "30d keeps the reviewed sparse date ticks");
      assert.match(bars()[0].getAttribute("aria-label"), /2026-10-30/);
      assert.match(bars()[29].getAttribute("aria-label"), /2026-11-28/);
      const monthRanking = ranking().textContent;
      assert.match(monthRanking, /Model ranking.*gpt-5/);
      const monthColor = findAllByClass(ranking(), "model-trend-swatch")[0].dataset.tone;
      fireEvent(chartMode.children[1], "click");
      assert.equal(findAllByClass(trendContainer(), "model-trend-curve").length, 9);
      assert.equal(ranking().textContent, monthRanking);
      assert.equal(findAllByClass(ranking(), "model-trend-swatch")[0].dataset.tone, monthColor);

      const monthBucket = bars()[1];
      const monthDetail = monthBucket.getAttribute("aria-label");
      assert.match(monthDetail, /2026-10-31.*gpt-5 191.*Other models 7/);
      const selectedMonthDetail = pointReadout().textContent;
      fireEvent(monthBucket, "mouseenter");
      assert.equal(monthBucket.title, "", "line hover must not open a native tooltip over the plot");
      const hoveredReadoutText = pointReadout().textContent;
      assert.match(hoveredReadoutText, /2026-10-31.*501 tokens.*gpt-5191.*Other models7.*Model unavailable15/, "show the full model breakdown below the chart");
      const readoutItems = findAllByClass(pointReadout(), "model-trend-readout-item");
      assert.equal(readoutItems.length, 9, "render one chip per model segment");
      assert.equal(findByClass(readoutItems[0], "model-trend-readout-name").textContent, "gpt-5");
      assert.equal(findByClass(readoutItems[0], "model-trend-readout-val").textContent, "191");
      assert.equal(findByClass(readoutItems[0], "model-trend-swatch").dataset.tone, monthColor);
      assert.equal(findByClass(readoutItems[7], "model-trend-readout-name").textContent, "Other models");
      assert.equal(findByClass(readoutItems[8], "model-trend-readout-name").textContent, "Model unavailable");
      fireEvent(monthBucket, "mouseleave");
      assert.equal(pointReadout().textContent, selectedMonthDetail);
      monthBucket.focus();
      assert.equal(pointReadout().textContent, hoveredReadoutText, "keyboard focus must show the same detail");

      clickRange(3);
      await settleUntil(() => bars().length === 15, { message: "All chart did not render" });
      assert.equal(chartMode.children[1].getAttribute("aria-pressed"), "true");
      assert.equal(findAllByClass(trendContainer(), "model-trend-curve").length, 9);
      fireEvent(bars()[4], "click");
      assert.match(pointReadout().textContent, /2026-11-18.*504 tokens/);
      fireEvent(chartMode.children[0], "click");
      assert.equal(findAllByClass(trendContainer(), "model-trend-stack").length, 15);
      assert.equal(bars()[4].getAttribute("aria-current"), "true");
      assert.equal(refreshCalls.length, 1, "range filter clicks must never trigger /api/refresh");

      // A failed different selection clears the chart but keeps device navigation.
      failSummary = true;
      clickRange(0);
      await settleUntil(
        () => bars().length === 0 && trendContainer().textContent.includes("Chart unavailable"),
        { message: "failed selection did not show unavailable" },
      );
      assert.equal(trendContainer().children.length, 1);
      assert.ok(deviceTabs().length >= 3, "device tabs must remain usable after failure");

      // Device navigation recovers with the next successful response.
      failSummary = false;
      clickDevice(1);
      await settleUntil(() => bars().length === 24, { message: "device navigation did not recover" });
      assert.equal(deviceTabs()[1].getAttribute("aria-selected"), "true");

      // Known agent, model, and provider rows show the bundled logo; unknown
      // names keep the generic glyph fallback.
      const breakdownTabs = () => document.getElementById("breakdown-tabs").children;
      const agentRows = document.getElementById("breakdown-list").children;
      assert.equal(findByClass(agentRows[0], "name").textContent, "Claude Code");
      assert.equal(findByClass(agentRows[0], "name").title, "claude");
      const claudeAgentLogo = findByClass(agentRows[0], "vendor-logo");
      assert.equal(claudeAgentLogo.tagName, "IMG");
      assert.equal(claudeAgentLogo.src, "./icons/claudecode-color.svg");
      assert.equal(claudeAgentLogo.alt, "");
      assert.equal(claudeAgentLogo.className, "vendor-logo");
      assert.equal(findByClass(agentRows[1], "vendor-logo").src, "./icons/opencode.svg");
      assert.equal(findByClass(agentRows[2], "vendor-logo"), null);
      assert.equal(findByClass(agentRows[2], "ic").children[0].tagName, "SVG");

      fireEvent(breakdownTabs()[1], "click");
      const modelRows = document.getElementById("breakdown-list").children;
      const modelLogo = findByClass(modelRows[0], "vendor-logo");
      assert.equal(modelLogo.tagName, "IMG");
      assert.equal(modelLogo.src, "./icons/claude-color.svg");
      assert.equal(modelLogo.alt, "");
      assert.equal(modelLogo.className, "vendor-logo");
      assert.equal(findByClass(modelRows[1], "vendor-logo"), null);
      assert.equal(findByClass(modelRows[1], "ic").children[0].tagName, "SVG");

      fireEvent(breakdownTabs()[2], "click");
      const providerRows = document.getElementById("breakdown-list").children;
      assert.equal(findByClass(providerRows[2], "name").textContent, "Local session");
      assert.equal(findByClass(providerRows[0], "vendor-logo").src, "./icons/openrouter.svg");
      assert.equal(findByClass(providerRows[1], "vendor-logo").src, "./icons/ollama.svg");
      assert.equal(findByClass(providerRows[2], "vendor-logo"), null);
      assert.equal(findByClass(providerRows[2], "ic").children[0].tagName, "SVG");

      // Sandboxed iframes without allow-forms drop native form submission before
      // dispatching submit in Chromium, so Save & Sync must work via button click
      // and explicit Enter key handling. Save & Sync keeps Settings open on any
      // save or sync failure and auto-closes with focus restoration on success.
      const saveBtn = document.getElementById("save-cfg-btn");
      assert.equal(saveBtn.getAttribute("type"), "button");

      const drawer = document.getElementById("settings-drawer");
      const usagePages = document.getElementById("usage-pages");
      const feedback = document.getElementById("drawer-feedback");
      const settingsBtn = document.getElementById("settings-btn");
      const form = document.getElementById("settings-form");
      const tabList = document.getElementById("settings-tabs");
      const generalTab = document.getElementById("settings-tab-general");
      const repoTab = document.getElementById("settings-tab-repo");
      const generalPanel = document.getElementById("settings-panel-general");
      const repoPanel = document.getElementById("settings-panel-repo");
      const advanced = document.getElementById("settings-advanced");
      const interval = document.getElementById("cfg-auto-sync-interval");
      const language = document.getElementById("cfg-lang");
      const deviceId = document.getElementById("cfg-device-id");
      const deviceName = document.getElementById("cfg-device-name");
      const forwarded = document.getElementById("cfg-filter-forwarded");
      const repo = document.getElementById("cfg-repo");
      const branch = document.getElementById("cfg-branch");
      const prefix = document.getElementById("cfg-prefix");
      const tokenInput = document.getElementById("cfg-token");
      const tokenHint = document.getElementById("token-hint");
      const clearToken = document.getElementById("clear-token-btn");
      const cooldown = document.getElementById("cfg-push-interval");
      const testConnBtn = document.getElementById("test-conn-btn");
      const optionLabels = () => interval.children.map((option) => option.textContent);
      const assertSelectedTab = (selectedTab) => {
        assert.equal(document.activeElement, selectedTab);
        for (const [tab, panel] of [[generalTab, generalPanel], [repoTab, repoPanel]]) {
          const selected = tab === selectedTab;
          assert.equal(tab.getAttribute("role"), "tab");
          assert.equal(tab.getAttribute("type"), "button");
          assert.equal(tab.getAttribute("aria-controls"), panel.id);
          assert.equal(tab.getAttribute("aria-selected"), String(selected));
          assert.equal(tab.tabIndex, selected ? 0 : -1);
          assert.equal(panel.getAttribute("role"), "tabpanel");
          assert.equal(panel.getAttribute("aria-labelledby"), tab.id);
          assert.equal(panel.classList.contains("hidden"), !selected);
        }
        assert.equal(testConnBtn.classList.contains("hidden"), selectedTab === generalTab);
      };

      // Open Settings from the not-configured banner button.
      const bannerBtn = findByClass(document.getElementById("banners"), "banner-action");
      assert.ok(bannerBtn, "expected Configure button in not-configured banner");
      bannerBtn.focus();
      fireEvent(bannerBtn, "click");
      await settleUntil(() => deviceId.value === "1111111111111111", {
        message: "settings drawer did not populate",
      });
      assert.equal(drawer.classList.contains("hidden"), false);
      assert.equal(tabList.getAttribute("role"), "tablist");
      assert.equal(tabList.getAttribute("aria-labelledby"), "drawer-title");
      assert.ok(form.contains(saveBtn));
      assert.ok(!generalPanel.contains(saveBtn) && !repoPanel.contains(saveBtn));
      assert.ok([language, deviceId, deviceName, forwarded, interval].every((field) => generalPanel.contains(field)));
      assert.ok([repo, branch, prefix, tokenInput, advanced].every((field) => repoPanel.contains(field)));
      assert.equal(deviceId.hasAttribute("readonly"), true);
      assert.equal(generalTab.textContent, "General");
      assert.equal(repoTab.textContent, "Sync Repository");
      assert.equal(document.getElementById("lbl-settings-advanced").textContent, "Advanced options");
      assert.equal(document.getElementById("lbl-auto-sync-interval").textContent, "Automatic sync interval");
      const intervalHelp = document.getElementById(interval.getAttribute("aria-describedby"));
      assert.equal(intervalHelp.textContent, "The running plugin service syncs by this interval. Manual pauses automatic sync and request-triggered publishing.");
      assert.deepEqual(interval.children.map((option) => option.value), ["0", "3", "15", "30", "60"]);
      assert.deepEqual(optionLabels(), ["Manual", "3 minutes", "15 minutes", "30 minutes", "60 minutes"]);
      assert.equal(interval.value, "3", "legacy configs should display the 3-minute default");
      assertSelectedTab(generalTab);
      assert.equal(fireEvent(generalTab, "keydown", { key: "Tab" }).defaultPrevented, false);

      deviceName.value = "dev-service";
      forwarded.checked = false;
      interval.value = "0";
      assert.equal(fireEvent(generalTab, "keydown", { key: "ArrowRight" }).defaultPrevented, true);
      assertSelectedTab(repoTab);
      assert.equal(advanced.tagName, "DETAILS");
      assert.equal(advanced.hasAttribute("open"), false);
      assert.ok(advanced.contains(cooldown));
      assert.equal(cooldown.value, "300");
      advanced.setAttribute("open", "");
      cooldown.value = "450";
      repo.value = "alice/private-usage";
      branch.value = "main";
      prefix.value = "usage-devices";
      tokenInput.value = "offline-draft-token";
      assert.equal(tokenHint.textContent, "Configured: masked-file-token");
      assert.equal(clearToken.classList.contains("hidden"), false);

      assert.equal(fireEvent(repoTab, "keydown", { key: "ArrowLeft" }).defaultPrevented, true);
      assertSelectedTab(generalTab);
      assert.equal(fireEvent(generalTab, "keydown", { key: "ArrowLeft" }).defaultPrevented, true);
      assertSelectedTab(repoTab);
      assert.equal(fireEvent(repoTab, "keydown", { key: "ArrowRight" }).defaultPrevented, true);
      assertSelectedTab(generalTab);
      assert.equal(fireEvent(generalTab, "keydown", { key: "End" }).defaultPrevented, true);
      assertSelectedTab(repoTab);
      assert.equal(fireEvent(repoTab, "keydown", { key: "Home" }).defaultPrevented, true);
      assertSelectedTab(generalTab);
      assert.equal(deviceName.value, "dev-service");
      assert.equal(forwarded.checked, false);
      assert.equal(interval.value, "0");
      assert.equal(configPosts.length, 0, "tab navigation must not submit the form");

      // Assert the zh i18n catalog on the real page, including hidden labels.
      language.value = "zh";
      fireEvent(language, "change");
      assert.equal(document.documentElement.lang, "zh-CN");
      assert.deepEqual(configPosts.at(-1), { lang: "zh" });
      assert.equal(generalTab.textContent, "常规");
      assert.equal(repoTab.textContent, "同步仓库");
      assert.equal(document.getElementById("lbl-settings-advanced").textContent, "高级选项");
      assert.equal(document.getElementById("lbl-auto-sync-interval").textContent, "自动同步间隔");
      assert.equal(intervalHelp.textContent, "插件服务运行时按此间隔同步。手动模式会暂停定时同步和请求触发的上报。");
      assert.deepEqual(optionLabels(), ["手动", "3 分钟", "15 分钟", "30 分钟", "60 分钟"]);
      assert.equal(tokenHint.textContent, "已配置： masked-file-token");

      language.value = "en";
      fireEvent(language, "change");
      assert.equal(document.documentElement.lang, "en");
      assert.deepEqual(configPosts, [{ lang: "zh" }, { lang: "en" }]);
      fireEvent(repoTab, "click");
      assertSelectedTab(repoTab);
      assert.equal(repo.value, "alice/private-usage");
      assert.equal(branch.value, "main");
      assert.equal(prefix.value, "usage-devices");
      assert.equal(tokenInput.value, "offline-draft-token");
      assert.equal(cooldown.value, "450");
      assert.equal(advanced.hasAttribute("open"), true);

      // 1) POST /api/config failure keeps Settings open and displays the error.
      configPostError = "Invalid repository format";
      repo.value = "bad-repo";
      fireEvent(saveBtn, "click");
      await settleUntil(
        () => !saveBtn.disabled && feedback.textContent.includes("Invalid repository format"),
        { message: "config error feedback did not render" },
      );
      assert.equal(drawer.classList.contains("hidden"), false, "drawer must stay open when config save fails");
      assert.equal(usagePages.classList.contains("hidden"), true);
      assert.ok(feedback.classList.contains("err"));

      // 2) Post-save /api/refresh HTTP error keeps Settings open and displays the error.
      configPostError = null;
      refreshError = "Gateway unreachable";
      repo.value = "alice/private-usage";
      fireEvent(clearToken, "click");
      assert.equal(tokenInput.value, "");
      assert.equal(tokenHint.textContent, "");
      assert.equal(clearToken.classList.contains("hidden"), true);
      fireEvent(generalTab, "click");
      assertSelectedTab(generalTab);
      assert.match(feedback.textContent, /Invalid repository format/);
      fireEvent(saveBtn, "click");
      await settleUntil(
        () => !saveBtn.disabled && feedback.textContent.includes("Gateway unreachable"),
        { message: "refresh error feedback did not render" },
      );
      assert.equal(drawer.classList.contains("hidden"), false, "drawer must stay open when refresh fails");
      assert.equal(usagePages.classList.contains("hidden"), true);
      assert.ok(feedback.classList.contains("err"));
      assert.deepEqual(configPosts.at(-1), {
        lang: "en",
        deviceName: "dev-service",
        repo: "alice/private-usage",
        branch: "main",
        prefix: "usage-devices",
        pushEnabled: false,
        filterForwarded: false,
        autoSyncIntervalMin: 0,
        pushIntervalSec: 450,
        logLevel: "off",
        logMaxSizeMb: 2,
        logMaxFiles: 3,
        clearToken: true,
      });
      assert.equal(interval.value, "0", "Manual should survive the save response");

      // 3) Post-save push error in 200 /api/refresh keeps Settings open.
      refreshError = null;
      refreshPayloadOverride = {
        local: { ok: true },
        push: { ok: false, error: "GitHub 403 Forbidden" },
        pull: { ok: true, skipped: false },
      };
      fireEvent(saveBtn, "click");
      await settleUntil(
        () => !saveBtn.disabled && feedback.textContent.includes("GitHub 403 Forbidden"),
        { message: "push error feedback did not render" },
      );
      assert.equal(drawer.classList.contains("hidden"), false, "drawer must stay open when push fails");
      assert.equal(usagePages.classList.contains("hidden"), true);
      assert.ok(feedback.classList.contains("err"));

      // 4) Per-device pull error without top-level pull.error keeps Settings open.
      refreshPayloadOverride = {
        local: { ok: true },
        push: { ok: true, skipped: false },
        pull: {
          ok: false,
          skipped: false,
          devices: {
            "2222222222222222": { ok: false, status: "error", error: "Remote manifest hash mismatch" },
          },
        },
      };
      fireEvent(saveBtn, "click");
      await settleUntil(
        () => !saveBtn.disabled && feedback.textContent.includes("Remote manifest hash mismatch"),
        { message: "per-device pull error feedback did not render" },
      );
      assert.equal(drawer.classList.contains("hidden"), false, "drawer must stay open on per-device pull failure");
      assert.equal(usagePages.classList.contains("hidden"), true);
      assert.ok(feedback.classList.contains("err"));

      // 5) Successful Save & Sync click auto-closes Settings and falls back focus
      // to #settings-btn because the original banner button was removed.
      refreshPayloadOverride = null;
      const postsBeforeSuccess = configPosts.length;
      fireEvent(saveBtn, "click");
      await settleUntil(() => configPosts.length === postsBeforeSuccess + 1 && !saveBtn.disabled, {
        message: "direct Save & Sync click did not persist config",
      });
      assert.equal(configPosts.at(-1).repo, "alice/private-usage");
      assert.equal(configPosts.at(-1).deviceName, "dev-service");
      assert.equal(drawer.classList.contains("hidden"), true, "settings drawer should auto-close after save & sync");
      assert.equal(usagePages.classList.contains("hidden"), false, "usage pages should return after save & sync");
      assert.equal(document.activeElement, settingsBtn, "focus must fall back to settings button when opener is detached");

      // 6) Reopen via #settings-btn and save via Enter key in input.
      deviceName.value = "";
      settingsBtn.focus();
      fireEvent(settingsBtn, "click");
      assert.equal(form.hasAttribute("inert"), true);
      await settleUntil(() => !form.hasAttribute("inert") && deviceName.value === "dev-service", {
        message: "settings drawer did not reload saved settings",
      });
      assertSelectedTab(generalTab);
      assert.equal(advanced.hasAttribute("open"), false);
      interval.value = "60";
      fireEvent(document.getElementById("overview-btn"), "click");
      assert.equal(settingsBtn.getAttribute("aria-current"), null);
      settingsBtn.focus();
      fireEvent(settingsBtn, "click");
      await settleUntil(() => interval.value === "0", {
        message: "saved Manual interval did not reload after discarding a draft",
      });
      deviceName.value = "dev-service-2";
      const postsBeforeEnter = configPosts.length;
      const enterEvent = fireEvent(form, "keydown", {
        key: "Enter",
        target: deviceName,
      });
      assert.equal(enterEvent.defaultPrevented, true);
      await settleUntil(() => configPosts.length === postsBeforeEnter + 1 && !saveBtn.disabled, {
        message: "Enter key in settings input did not persist config",
      });
      assert.equal(configPosts.at(-1).deviceName, "dev-service-2");
      assert.equal(configPosts.at(-1).autoSyncIntervalMin, 0);
      assert.equal(drawer.classList.contains("hidden"), true, "settings drawer should auto-close after Enter save");
      assert.equal(usagePages.classList.contains("hidden"), false);
      assert.equal(document.activeElement, settingsBtn, "focus should return to settings button after Enter save");

      // Test connection must read top-level canPush from /api/test-connection
      // (true -> read/write, false -> read-only, null -> omitted) and keep the
      // Settings drawer open.
      Object.assign(storedConfig, {
        tokenConfigured: true,
        tokenSource: "env",
        tokenHint: "masked-env-token",
      });
      fireEvent(settingsBtn, "click");
      await settleUntil(() => !form.hasAttribute("inert") && tokenHint.textContent.includes("masked-env-token"), {
        message: "settings drawer did not show the masked environment token",
      });
      fireEvent(repoTab, "click");
      assertSelectedTab(repoTab);
      assert.match(tokenHint.textContent, /MAGPIE_MULTI_USAGE_GITHUB_TOKEN/);
      assert.equal(clearToken.classList.contains("hidden"), true);
      assert.equal(tokenInput.value, "");
      prefix.value = "draft-prefix";
      const postsBeforeTestConnection = configPosts.length;
      fireEvent(testConnBtn, "click");
      await settleUntil(
        () => !testConnBtn.disabled && document.getElementById("drawer-feedback").textContent.includes("Private repository verified"),
        { message: "test-connection feedback did not render (canPush: true)" },
      );
      assert.equal(drawer.classList.contains("hidden"), false, "test connection must keep settings drawer open");
      assert.equal(
        document.getElementById("drawer-feedback").textContent,
        "Private repository verified: alice/private-usage [main, read/write token]",
      );
      assert.deepEqual(testConnPosts.at(-1), {
        repo: "alice/private-usage",
        branch: "main",
        prefix: "draft-prefix",
      });
      fireEvent(generalTab, "click");
      assertSelectedTab(generalTab);
      assert.match(feedback.textContent, /read\/write token/);
      fireEvent(repoTab, "click");
      assertSelectedTab(repoTab);

      testConnResponse = {
        ok: true,
        repo: "alice/private-usage",
        branch: "main",
        branchExists: true,
        canPush: false,
      };
      fireEvent(testConnBtn, "click");
      await settleUntil(
        () => !testConnBtn.disabled && document.getElementById("drawer-feedback").textContent.includes("read-only"),
        { message: "test-connection feedback did not render (canPush: false)" },
      );
      assert.equal(
        document.getElementById("drawer-feedback").textContent,
        "Private repository verified: alice/private-usage [main, read-only token]",
      );

      testConnResponse = {
        ok: true,
        repo: "alice/private-usage",
        branch: "main",
        branchExists: true,
        canPush: null,
      };
      fireEvent(testConnBtn, "click");
      await settleUntil(
        () => !testConnBtn.disabled && !document.getElementById("drawer-feedback").textContent.includes("read-only"),
        { message: "test-connection feedback did not omit unknown permission (canPush: null)" },
      );
      assert.equal(
        document.getElementById("drawer-feedback").textContent,
        "Private repository verified: alice/private-usage [main]",
      );
      assert.equal(configPosts.length, postsBeforeTestConnection);

      // A failed reload exposes only the error and retries the read on reopen.
      fireEvent(document.getElementById("overview-btn"), "click");
      configGetError = "Offline config unavailable";
      settingsBtn.focus();
      fireEvent(settingsBtn, "click");
      await settleUntil(
        () => form.classList.contains("settings-load-error") && feedback.textContent.includes("Offline config unavailable"),
        { message: "settings load error was not handled" },
      );
      assert.equal(drawer.classList.contains("hidden"), false);
      assert.equal(form.hasAttribute("inert"), false);
      assert.equal(document.activeElement, settingsBtn);
      assert.equal(saveBtn.disabled, false);

      fireEvent(document.getElementById("overview-btn"), "click");
      configGetError = null;
      fireEvent(settingsBtn, "click");
      await settleUntil(() => !form.hasAttribute("inert") && deviceId.value === "1111111111111111", {
        message: "settings reload did not retry after a load failure",
      });
      assert.equal(form.classList.contains("settings-load-error"), false);
      assertSelectedTab(generalTab);
      assert.deepEqual(navTracker.replaceTargets, [], "non-401 HTTP/network errors must never reload");
      assert.equal(navTracker.getReloadCalls(), 0, "non-401 HTTP/network errors must never reload");
    } finally {
      restoreGlobals();
    }
  });

  it("triggers a single bounded reload on concurrent boot 401s and falls back to reload()", async () => {
    const html = await fs.readFile(path.join(uiDir, "index.html"), "utf8");
    const realDateNow = Date.now;
    Date.now = () => 1_700_000_000_000;
    try {
      for (const allowReplace of [true, false]) {
        const document = createDom(html);
        const window = createWindow(document);
        window.location.search = "?theme=dark&lang=zh&tokens=eyJhIjoiMSJ9&bg=%23112233";
        const navTracker = trackLocationNavigation(window, { allowReplace });
        let apiCalls = 0;

        const fetchImpl = async () => {
          apiCalls += 1;
          return errorResponse(401, { error: "Unauthorized", code: "SESSION_EXPIRED" });
        };

        const restoreGlobals = installGlobals(document, window, fetchImpl);
        try {
          await withFreshAppImport((entryUrl) => import(entryUrl));
          // Intentional zh assertion verifying the localized reloading banner.
          await settleUntil(
            () => document.getElementById("banners").textContent.includes("插件服务已重启，正在重新加载面板...")
              && apiCalls >= 3
              && document.getElementById("refresh-btn").disabled === false,
            { message: "boot 401 reloading state did not settle" },
          );

          if (allowReplace) {
            assert.equal(navTracker.replaceTargets.length, 1, "concurrent 401s must reload once");
            assert.equal(navTracker.getReloadCalls(), 0);
            const target = navTracker.replaceTargets[0];
            assert.equal(target.startsWith("/?"), true);
            const params = new URLSearchParams(target.slice(1));
            assert.equal(params.get("theme"), "dark");
            assert.equal(params.get("lang"), "zh");
            assert.equal(params.get("tokens"), "eyJhIjoiMSJ9");
            assert.equal(params.get("bg"), "#112233");
            assert.equal(params.get("_reauth"), "1700000000000");
          } else {
            assert.equal(navTracker.getReloadCalls(), 1, "unavailable location.replace must fall back to reload()");
          }
        } finally {
          restoreGlobals();
        }
      }
    } finally {
      Date.now = realDateNow;
    }
  });

  it("triggers bounded reload on Sync now 401 and stops reload loops within _reauth cooldown", async () => {
    const html = await fs.readFile(path.join(uiDir, "index.html"), "utf8");
    const realDateNow = Date.now;
    Date.now = () => 1_700_000_050_000;
    try {
      // 1) Sync now on 401 triggers one bounded reload and deduplicates pending clicks.
      {
        const document = createDom(html);
        const window = createWindow(document);
        window.location.search = "?theme=light&lang=en";
        const navTracker = trackLocationNavigation(window);
        let expired = false;
        let refreshCount = 0;

        const fetchImpl = async (input) => {
          const url = String(input);
          if (expired) {
            return errorResponse(401, { error: "Unauthorized", code: "SESSION_EXPIRED" });
          }
          if (url.startsWith("./api/config")) {
            return response(defaultStoredConfig());
          }
          if (url.startsWith("./api/summary")) {
            return response(makeSummary("7d"));
          }
          if (url.startsWith("./api/refresh")) {
            refreshCount += 1;
            return response({
              summary: makeSummary("7d"),
              local: { ok: true },
              push: { ok: true, skipped: true },
              pull: { ok: true, skipped: true },
            });
          }
          throw new Error(`unexpected fetch: ${url}`);
        };

        const restoreGlobals = installGlobals(document, window, fetchImpl);
        try {
          await withFreshAppImport((entryUrl) => import(entryUrl));
          await settleUntil(
            () => refreshCount > 0 && document.getElementById("refresh-btn").disabled === false,
            { message: "initial dashboard did not settle before Sync now 401 test" },
          );

          expired = true;
          const refreshBtn = document.getElementById("refresh-btn");
          fireEvent(refreshBtn, "click");
          await settleUntil(
            () => navTracker.replaceTargets.length === 1 && refreshBtn.disabled === false,
            { message: "Sync now 401 did not trigger reload" },
          );
          assert.equal(navTracker.replaceTargets[0], "/?theme=light&lang=en&_reauth=1700000050000");

          fireEvent(refreshBtn, "click");
          await settleUntil(() => refreshBtn.disabled === false, { message: "second Sync now did not settle" });
          assert.equal(navTracker.replaceTargets.length, 1, "pending session reload must not fire twice");
        } finally {
          restoreGlobals();
        }
      }

      // 2) Recent _reauth prevents infinite reloads and displays localized sessionExpired.
      for (const [lang, expectedMsg] of [
        ["en", "Session expired after plugin restart. Reload the page to reconnect."],
        // Intentional zh assertion verifying the localized exhausted-cooldown message.
        ["zh", "插件会话已过期，请刷新页面重新连接。"],
      ]) {
        const document = createDom(html);
        const window = createWindow(document);
        window.location.search = `?_reauth=1700000045000&lang=${lang}`;
        const navTracker = trackLocationNavigation(window);
        let calls = 0;

        const fetchImpl = async () => {
          calls += 1;
          return errorResponse(401, { error: "Unauthorized", code: "SESSION_EXPIRED" });
        };

        const restoreGlobals = installGlobals(document, window, fetchImpl);
        try {
          await withFreshAppImport((entryUrl) => import(entryUrl));
          await settleUntil(
            () => document.getElementById("banners").textContent.includes(expectedMsg)
              && calls >= 3
              && document.getElementById("refresh-btn").disabled === false,
            { message: `exhausted _reauth banner did not render for ${lang}` },
          );
          assert.deepEqual(navTracker.replaceTargets, []);
          assert.equal(navTracker.getReloadCalls(), 0);
          fireEvent(document.getElementById("settings-btn"), "click");
          await settleUntil(
            () => document.getElementById("drawer-feedback").textContent === expectedMsg
              && !document.getElementById("settings-form").hasAttribute("inert"),
            { message: `exhausted _reauth settings feedback did not render for ${lang}` },
          );
          assert.deepEqual(navTracker.replaceTargets, []);
          assert.equal(navTracker.getReloadCalls(), 0);
        } finally {
          restoreGlobals();
        }
      }
    } finally {
      Date.now = realDateNow;
    }
  });

  it("never reloads on Settings 401 writes, preserves modal and inputs, and shows sessionExpiredWrite", async () => {
    const html = await fs.readFile(path.join(uiDir, "index.html"), "utf8");
    const document = createDom(html);
    const window = createWindow(document);
    const navTracker = trackLocationNavigation(window);
    let expireWrites = false;
    let bootRefreshed = false;

    const fetchImpl = async (input, init = {}) => {
      const url = String(input);
      const method = init.method || "GET";
      if (url.startsWith("./api/config")) {
        if (method === "POST" && expireWrites) {
          return errorResponse(401, { error: "Unauthorized", code: "SESSION_EXPIRED" });
        }
        return response(defaultStoredConfig());
      }
      if (url.startsWith("./api/summary")) {
        return response(makeSummary("7d"));
      }
      if (url.startsWith("./api/refresh")) {
        bootRefreshed = true;
        return response({
          summary: makeSummary("7d"),
          local: { ok: true },
          push: { ok: true, skipped: true },
          pull: { ok: true, skipped: true },
        });
      }
      if (url.startsWith("./api/test-connection")) {
        if (expireWrites) {
          return errorResponse(401, { error: "Unauthorized", code: "SESSION_EXPIRED" });
        }
        return response({ ok: true, repo: "alice/private-usage", branch: "main", branchExists: true });
      }
      throw new Error(`unexpected fetch: ${url}`);
    };

    const restoreGlobals = installGlobals(document, window, fetchImpl);
    try {
      await withFreshAppImport((entryUrl) => import(entryUrl));
      await settleUntil(
        () => bootRefreshed && document.getElementById("refresh-btn").disabled === false,
        { message: "dashboard did not finish boot before Settings 401 test" },
      );

      const settingsBtn = document.getElementById("settings-btn");
      const drawer = document.getElementById("settings-drawer");
      const feedback = document.getElementById("drawer-feedback");
      const deviceName = document.getElementById("cfg-device-name");
      const repo = document.getElementById("cfg-repo");
      const branch = document.getElementById("cfg-branch");
      const prefix = document.getElementById("cfg-prefix");
      const tokenInput = document.getElementById("cfg-token");
      const language = document.getElementById("cfg-lang");
      const testConnBtn = document.getElementById("test-conn-btn");
      const saveBtn = document.getElementById("save-cfg-btn");

      fireEvent(settingsBtn, "click");
      await settleUntil(() => document.getElementById("cfg-device-id").value === "1111111111111111", {
        message: "settings drawer did not open",
      });

      deviceName.value = "Unsaved Node";
      repo.value = "alice/unsaved-repo";
      branch.value = "work";
      prefix.value = "custom-devices";
      tokenInput.value = "unsaved_pat_value";

      expireWrites = true;

      // 1) POST ./api/test-connection 401 keeps modal open & inputs intact.
      fireEvent(document.getElementById("settings-tab-repo"), "click");
      fireEvent(testConnBtn, "click");
      await settleUntil(
        () => !testConnBtn.disabled && feedback.textContent.includes("Reload the page before saving again"),
        { message: "test-connection 401 feedback did not render" },
      );
      assert.equal(drawer.classList.contains("hidden"), false);
      assert.equal(feedback.textContent, "Session expired after plugin restart. Reload the page before saving again.");
      assert.equal(deviceName.value, "Unsaved Node");
      assert.equal(repo.value, "alice/unsaved-repo");
      assert.equal(branch.value, "work");
      assert.equal(prefix.value, "custom-devices");
      assert.equal(tokenInput.value, "unsaved_pat_value");
      assert.deepEqual(navTracker.replaceTargets, []);
      assert.equal(navTracker.getReloadCalls(), 0);

      // 2) POST ./api/config (Save and sync) 401 keeps modal open & inputs intact.
      fireEvent(saveBtn, "click");
      await settleUntil(
        () => !saveBtn.disabled && feedback.classList.contains("err"),
        { message: "save settings 401 did not settle" },
      );
      assert.equal(drawer.classList.contains("hidden"), false);
      assert.equal(feedback.textContent, "Session expired after plugin restart. Reload the page before saving again.");
      assert.equal(deviceName.value, "Unsaved Node");
      assert.equal(repo.value, "alice/unsaved-repo");
      assert.equal(branch.value, "work");
      assert.equal(prefix.value, "custom-devices");
      assert.equal(tokenInput.value, "unsaved_pat_value");
      assert.deepEqual(navTracker.replaceTargets, []);
      assert.equal(navTracker.getReloadCalls(), 0);

      // 3) #cfg-lang change 401 keeps modal open & inputs intact, showing localized warning.
      language.value = "zh";
      fireEvent(language, "change");
      // Intentional zh assertion verifying localized sessionExpiredWrite feedback.
      await settleUntil(
        () => feedback.textContent === "插件服务已重启导致会话过期，请刷新页面后重新保存。",
        { message: "language change 401 feedback did not render" },
      );
      assert.equal(drawer.classList.contains("hidden"), false);
      assert.equal(deviceName.value, "Unsaved Node");
      assert.equal(repo.value, "alice/unsaved-repo");
      assert.equal(branch.value, "work");
      assert.equal(prefix.value, "custom-devices");
      assert.equal(tokenInput.value, "unsaved_pat_value");
      assert.deepEqual(navTracker.replaceTargets, []);
      assert.equal(navTracker.getReloadCalls(), 0);
    } finally {
      restoreGlobals();
    }
  });

  it("boots with non-blocking pullIfStale, handles range switches mid-pull, gates visibility resume, and renders sync status/banners", async () => {
    const html = await fs.readFile(path.join(uiDir, "index.html"), "utf8");
    const document = createDom(html);
    const window = createWindow(document);

    const localIso = new Date(2026, 10, 28, 8, 30).toISOString();
    const pullIso = new Date(2026, 10, 28, 8, 35).toISOString();
    const pushIso = new Date(2026, 10, 28, 8, 40).toISOString();

    let remotePulled = false;
    let syncState = {
      pushEnabled: true,
      repoConfigured: true,
      autoSyncIntervalMin: 3,
      lastLocalSyncAt: localIso,
      lastPushAt: pushIso,
      lastPushError: "GitHub 403 Forbidden",
      lastPullAt: pullIso,
      lastPullAttemptAt: pullIso,
      lastPullError: "GitHub 401 Bad credentials",
    };
    const storedConfig = {
      repo: "alice/private-usage",
      branch: "main",
      prefix: "devices",
      deviceId: "1111111111111111",
      deviceName: "Local",
      lang: "en",
      pushEnabled: true,
      filterForwarded: true,
      autoSyncIntervalMin: 3,
      pushIntervalSec: 300,
      tokenConfigured: true,
      tokenSource: "file",
      tokenHint: "gith...1234",
    };

    const refreshCalls = [];
    const summaryCalls = [];
    let stalePullGate = null;
    let manualRefreshGate = null;
    let nowMs = 1_000_000;
    const realDateNow = Date.now;
    Date.now = () => nowMs;

    const buildSummaryFor = (range) => {
      const base = makeSummary(range);
      const devices = remotePulled
        ? base.devices
        : [makeDevice("1111111111111111", "Local", true, 3000)];
      return {
        ...base,
        devices,
        sync: { ...syncState },
      };
    };

    const fetchImpl = async (input, init = {}) => {
      const url = String(input);
      if (url.startsWith("./api/config")) {
        return response(storedConfig);
      }
      if (url.startsWith("./api/summary")) {
        const range = new URLSearchParams(url.split("?")[1] || "").get("range") || "7d";
        summaryCalls.push(range);
        return response(buildSummaryFor(range));
      }
      if (url.startsWith("./api/refresh")) {
        const body = init.body ? JSON.parse(init.body) : {};
        refreshCalls.push(body);
        if (body.pullIfStale && stalePullGate) {
          await stalePullGate.promise;
          remotePulled = true;
        }
        if (body.push !== false && body.pull !== false && manualRefreshGate) {
          await manualRefreshGate.promise;
        }
        return response({
          summary: buildSummaryFor(body.range || "7d"),
          local: { ok: true },
          push: { ok: true, skipped: body.push === false },
          pull: { ok: true, skipped: !body.pull && !body.pullIfStale },
        });
      }
      throw new Error(`unexpected offline fetch: ${url}`);
    };

    const restoreGlobals = installGlobals(document, window, fetchImpl);
    const rangeButtons = () => document.getElementById("range-group").children;
    const deviceTabs = () => document.getElementById("device-tabs").children;
    const bars = () => {
      const node = findByClass(document.getElementById("trend-container"), "bars");
      return node ? node.children : [];
    };

    try {
      await withFreshAppImport(async (moduleUrl) => {
        stalePullGate = Promise.withResolvers();
        await import(moduleUrl);

      // Boot sends local ingest first, then non-blocking pullIfStale while #refresh-btn stays enabled.
      await settleUntil(() => refreshCalls.length === 2, {
        message: "configured boot did not kick off local ingest + pullIfStale",
      });
      assert.deepEqual(refreshCalls[0], { range: "7d", device: "all", push: false, pull: false });
      assert.deepEqual(refreshCalls[1], {
        range: "7d",
        device: "all",
        push: false,
        pull: false,
        pullIfStale: true,
        ingest: false,
      });
      assert.equal(document.getElementById("refresh-btn").disabled, false);

      // Footer shows separated Local/Pulled/Pushed timestamps and banners surface pull + push errors without remote devices.
      const footerText = document.getElementById("sync-footer").textContent;
      assert.match(footerText, /Relay: alice\/private-usage \(main\)/);
      assert.match(footerText, /Local: 2026-11-28 08:30 · Pulled: 2026-11-28 08:35 · Pushed: 2026-11-28 08:40/);
      const bannersText = document.getElementById("banners").textContent;
      assert.match(bannersText, /Remote pull failed: GitHub 401 Bad credentials/);
      assert.match(bannersText, /Publish failed: GitHub 403 Forbidden/);

      // Switch to Today while boot pullIfStale is still in flight; range click must not call /api/refresh.
      const summaryCallsBeforeSwitch = summaryCalls.length;
      fireEvent(rangeButtons()[0], "click");
      await settleUntil(() => bars().length === 24 && summaryCalls.length === summaryCallsBeforeSwitch + 1, {
        message: "Today range switch did not complete while pullIfStale was pending",
      });
      assert.equal(refreshCalls.length, 2, "range clicks must never trigger /api/refresh");
      assert.equal(deviceTabs().length, 2, "only All + Local before remote pull completes");

      // Overlapping visibilitychange while backgroundPulling is true is ignored.
      fireEvent(document, "visibilitychange");
      await settleUntil(() => true);
      assert.equal(refreshCalls.length, 2);

      // Resolving boot pullIfStale must NOT overwrite Today with 7d, and MUST reload Today summary so Remote appears.
      const summaryCallsBeforeResolve = summaryCalls.length;
      const gateToResolve = stalePullGate;
      stalePullGate = null;
      gateToResolve.resolve();
      await settleUntil(
        () => summaryCalls.length === summaryCallsBeforeResolve + 1 && deviceTabs().length === 3,
        { message: "active Today selection did not reload newly pulled remote device" },
      );
      assert.equal(bars().length, 24, "active Today chart must stay selected");
      assert.equal(summaryCalls.at(-1), "today");

      // Visibility hidden -> ignored; visible -> triggers resume refresh; immediate repeat -> blocked by 15s cooldown.
      document.visibilityState = "hidden";
      fireEvent(document, "visibilitychange");
      await settleUntil(() => true);
      assert.equal(refreshCalls.length, 2);

      document.visibilityState = "visible";
      nowMs += 20_000;
      fireEvent(document, "visibilitychange");
      await settleUntil(() => refreshCalls.length === 3, {
        message: "visibilitychange did not trigger resume refresh",
      });
      assert.deepEqual(refreshCalls[2], {
        range: "today",
        device: "all",
        push: false,
        pull: false,
        pullIfStale: true,
      });

      nowMs += 5_000;
      fireEvent(document, "visibilitychange");
      await settleUntil(() => true);
      assert.equal(refreshCalls.length, 3, "resume cooldown must suppress repeat visibilitychange within 15s");

      // Settings open suppresses resume even after cooldown expires.
      nowMs += 20_000;
      fireEvent(document.getElementById("settings-btn"), "click");
      await settleUntil(() => !document.getElementById("settings-drawer").classList.contains("hidden"));
      fireEvent(document, "visibilitychange");
      await settleUntil(() => true);
      assert.equal(refreshCalls.length, 3, "open settings drawer must suppress resume refresh");
      fireEvent(document.getElementById("overview-btn"), "click");

      // Active loading suppresses resume, then after loading finishes, resume runs once cooldown has passed.
      manualRefreshGate = Promise.withResolvers();
      fireEvent(document.getElementById("refresh-btn"), "click");
      await settleUntil(() => refreshCalls.length === 4 && document.getElementById("refresh-btn").disabled === true);
      fireEvent(document, "visibilitychange");
      await settleUntil(() => true);
      assert.equal(refreshCalls.length, 4, "active foreground refresh must suppress resume refresh");
      manualRefreshGate.resolve();
      await settleUntil(() => document.getElementById("refresh-btn").disabled === false);

      // Deduplicated pull error + viewer mode (pushEnabled: false) hides Pushed timestamp and push banner.
      syncState = {
        ...syncState,
        pushEnabled: false,
        lastPullError: "GitHub timeout",
      };
      const baseSummary = makeSummary("today");
      baseSummary.devices = [
        baseSummary.devices[0],
        { ...baseSummary.devices[1], status: "stale", lastError: "GitHub timeout" },
      ];
      baseSummary.sync = { ...syncState };
      const origFetch = globalThis.fetch;
      globalThis.fetch = async (input, init) => {
        if (String(input).startsWith("./api/refresh")) {
          const body = init.body ? JSON.parse(init.body) : {};
          refreshCalls.push(body);
          return response({ summary: baseSummary, local: { ok: true }, push: { ok: true, skipped: true }, pull: { ok: true, skipped: false } });
        }
        return origFetch(input, init);
      };
      fireEvent(document, "visibilitychange");
      await settleUntil(() => refreshCalls.length === 5);
      await settleUntil(() => !document.getElementById("sync-footer").textContent.includes("Pushed:"));
      assert.equal(
        document.getElementById("sync-footer").textContent.includes("Pushed:"),
        false,
        "viewer mode footer must omit Pushed timestamp",
      );
      const dedupBanners = document.getElementById("banners").textContent;
      assert.match(dedupBanners, /Showing cached snapshot for Remote.*GitHub timeout/);
      assert.equal(dedupBanners.includes("Remote pull failed:"), false);
      assert.equal(dedupBanners.includes("Publish failed:"), false);

      // Non-fatal background refresh failure retains existing chart cleanly.
      nowMs += 20_000;
      globalThis.fetch = async (input) => {
        if (String(input).startsWith("./api/refresh")) {
          throw new Error("background server unreachable");
        }
        return origFetch(input);
      };
      fireEvent(document, "visibilitychange");
      await settleUntil(() => true);
      assert.equal(bars().length, 24);
      });
    } finally {
      Date.now = realDateNow;
      restoreGlobals();
    }
  });

  it("skips boot pullIfStale when autoSyncIntervalMin is 0 (Manual)", async () => {
    const html = await fs.readFile(path.join(uiDir, "index.html"), "utf8");
    const document = createDom(html);
    const window = createWindow(document);
    const storedConfig = {
      repo: "alice/private-usage",
      branch: "",
      prefix: "devices",
      deviceId: "1111111111111111",
      deviceName: "Local",
      lang: "en",
      pushEnabled: true,
      filterForwarded: true,
      autoSyncIntervalMin: 0,
      pushIntervalSec: 300,
      tokenConfigured: true,
      tokenSource: "file",
      tokenHint: "gith...1234",
    };
    const refreshCalls = [];
    const fetchImpl = async (input, init = {}) => {
      const url = String(input);
      if (url.startsWith("./api/config")) {
        return response(storedConfig);
      }
      if (url.startsWith("./api/summary")) {
        const s = makeSummary("7d");
        return response({ ...s, sync: { ...s.sync, repoConfigured: true, autoSyncIntervalMin: 0 } });
      }
      if (url.startsWith("./api/refresh")) {
        const body = init.body ? JSON.parse(init.body) : {};
        refreshCalls.push(body);
        const s = makeSummary("7d");
        return response({
          summary: { ...s, sync: { ...s.sync, repoConfigured: true, autoSyncIntervalMin: 0 } },
          local: { ok: true },
          push: { ok: true, skipped: true },
          pull: { ok: true, skipped: true },
        });
      }
      throw new Error(`unexpected offline fetch: ${url}`);
    };
    const restoreGlobals = installGlobals(document, window, fetchImpl);
    try {
      await withFreshAppImport(async (moduleUrl) => {
        await import(moduleUrl);
        await settleUntil(
          () => refreshCalls.length === 1 && document.getElementById("refresh-btn").disabled === false,
          { message: "manual-mode boot did not settle" },
        );
        await settleUntil(() => true);
        assert.equal(refreshCalls.length, 1, "Manual mode must skip boot pullIfStale");
        assert.deepEqual(refreshCalls[0], { range: "7d", device: "all", push: false, pull: false });
      });
    } finally {
      restoreGlobals();
    }
  });

  it("keeps cached and local data intact when the boot remote-only phase is a no-op", async () => {
    const html = await fs.readFile(path.join(uiDir, "index.html"), "utf8");
    const document = createDom(html);
    const window = createWindow(document);
    const storedConfig = {
      repo: "alice/private-usage",
      branch: "main",
      prefix: "devices",
      deviceId: "1111111111111111",
      deviceName: "Local",
      lang: "en",
      pushEnabled: true,
      filterForwarded: true,
      autoSyncIntervalMin: 3,
      pushIntervalSec: 300,
      tokenConfigured: true,
      tokenSource: "file",
      tokenHint: "gith...1234",
    };
    const localSummary = makeSummary("7d");
    localSummary.devices = [makeDevice("1111111111111111", "Local", true, 3000)];
    localSummary.sync = { ...localSummary.sync, repoConfigured: true, autoSyncIntervalMin: 3 };
    const summaryCalls = [];
    const refreshCalls = [];
    const fetchImpl = async (input, init = {}) => {
      const url = String(input);
      if (url.startsWith("./api/config")) {
        return response(storedConfig);
      }
      if (url.startsWith("./api/summary")) {
        summaryCalls.push(new URLSearchParams(url.split("?")[1] || "").get("range") || "7d");
        return response(localSummary);
      }
      if (url.startsWith("./api/refresh")) {
        const body = init.body ? JSON.parse(init.body) : {};
        refreshCalls.push(body);
        if (body.ingest === false) {
          return response({
            summary: null,
            local: { ok: true },
            push: { ok: true, skipped: true },
            pull: { ok: true, skipped: true, reason: "fresh" },
          });
        }
        return response({
          summary: localSummary,
          local: { ok: true },
          push: { ok: true, skipped: true },
          pull: { ok: true, skipped: true },
        });
      }
      throw new Error(`unexpected offline fetch: ${url}`);
    };
    const restoreGlobals = installGlobals(document, window, fetchImpl);
    const bars = () => {
      const node = findByClass(document.getElementById("trend-container"), "bars");
      return node ? node.children : [];
    };
    const deviceTabs = () => document.getElementById("device-tabs").children;
    try {
      await withFreshAppImport(async (moduleUrl) => {
        await import(moduleUrl);
        await settleUntil(
          () => refreshCalls.length === 2 && document.getElementById("refresh-btn").disabled === false,
          { message: "configured boot did not settle" },
        );
        assert.equal(summaryCalls.length, 1, "boot must render one cached summary");
        assert.equal(refreshCalls[0].ingest, undefined);
        assert.equal(refreshCalls[1].ingest, false);
        assert.equal(bars().length, 7, "local rows must stay rendered after the no-op remote phase");
        assert.equal(deviceTabs().length, 2, "no-op remote phase must not add or drop device tabs");
        assert.match(document.getElementById("device-tabs").textContent, /Local/);
        assert.doesNotMatch(document.getElementById("device-tabs").textContent, /Remote/);
        await settleUntil(() => true);
        assert.equal(summaryCalls.length, 1, "no-op remote phase must not reload the summary");
        assert.equal(bars().length, 7);
      });
    } finally {
      restoreGlobals();
    }
  });

  it("renders Settings Logging controls, live disabled rotation, view/clear logs, and session 401 safety", async () => {
    const html = await fs.readFile(path.join(uiDir, "index.html"), "utf8");
    const document = createDom(html);
    const window = createWindow(document);
    const navTracker = trackLocationNavigation(window);
    const storedConfig = {
      repo: "",
      branch: "",
      prefix: "devices",
      deviceId: "1111111111111111",
      deviceName: "Local",
      lang: "en",
      pushEnabled: true,
      filterForwarded: true,
      autoSyncIntervalMin: 3,
      pushIntervalSec: 300,
      tokenConfigured: false,
      tokenSource: "none",
      tokenHint: "",
      logLevel: "off",
      effectiveLogLevel: "off",
      logLevelSource: "config",
      logLevelEnvWarning: null,
      logDisabledReason: null,
      logMaxSizeMb: 2,
      logMaxFiles: 3,
      logFilePath: "/tmp/magpie-data/logs/plugin.jsonl",
    };
    let expireLogs = false;
    let bootDone = false;
    let refreshCount = 0;
    let deferRetention = false;
    let holdNextLogsRead = false;
    let resolveHeldLogs = null;
    let holdNextConfigSave = false;
    let resolveHeldSave = null;

    const fetchImpl = async (input, init = {}) => {
      const url = String(input);
      if (url.startsWith("./api/config")) {
        if (init.method === "POST" && holdNextConfigSave) {
          holdNextConfigSave = false;
          return new Promise((resolve) => {
            resolveHeldSave = resolve;
          });
        }
        if (init.method === "POST" && deferRetention) {
          return response({ ...storedConfig, retentionApplied: false, retentionDeferredReason: "LOCK_TIMEOUT" });
        }
        return response(storedConfig);
      }
      if (url.startsWith("./api/summary")) {
        return response(makeSummary("7d"));
      }
      if (url.startsWith("./api/refresh")) {
        bootDone = true;
        refreshCount += 1;
        return response({ summary: makeSummary("7d"), local: { ok: true }, push: { ok: true, skipped: true }, pull: { ok: true, skipped: true } });
      }
      if (url.startsWith("./api/logs/clear")) {
        if (expireLogs) {
          return errorResponse(401, { error: "Session expired after restart.", code: "SESSION_EXPIRED" });
        }
        return response({ ok: true, removed: 1 });
      }
      if (url.startsWith("./api/logs")) {
        if (expireLogs) {
          return errorResponse(401, { error: "Session expired after restart.", code: "SESSION_EXPIRED" });
        }
        if (holdNextLogsRead) {
          holdNextLogsRead = false;
          return new Promise((resolve) => {
            resolveHeldLogs = resolve;
          });
        }
        return response({
          ok: true,
          entries: [
            { ts: "2026-12-06T00:00:00.000Z", level: "info", component: "server", event: "server.ready", msg: "Local plugin HTTP server listening.", meta: { port: 18792 } },
          ],
        });
      }
      throw new Error(`unexpected fetch: ${url}`);
    };

    const restoreGlobals = installGlobals(document, window, fetchImpl);
    try {
      await withFreshAppImport(async (moduleUrl) => {
        await import(moduleUrl);
        await settleUntil(() => bootDone && document.getElementById("refresh-btn").disabled === false, {
          message: "boot did not complete for logging UI test",
        });

        fireEvent(document.getElementById("settings-btn"), "click");
        const logLevelEl = document.getElementById("cfg-log-level");
        const logMaxSizeEl = document.getElementById("cfg-log-max-size");
        const logMaxFilesEl = document.getElementById("cfg-log-max-files");
        const logFileEl = document.getElementById("cfg-log-file");
        const viewLogsBtn = document.getElementById("view-logs-btn");
        const clearLogsBtn = document.getElementById("clear-logs-btn");
        const previewEl = document.getElementById("log-preview");
        const feedbackEl = document.getElementById("drawer-feedback");

        await settleUntil(() => !document.getElementById("settings-form").hasAttribute("inert"), {
          message: "settings drawer did not load config",
        });

        // Default off disables rotation selects without erasing their values; changing to debug enables them live.
        assert.equal(logLevelEl.value, "off");
        assert.equal(logMaxSizeEl.disabled, true);
        assert.equal(logMaxFilesEl.disabled, true);
        assert.equal(logFileEl.value, "/tmp/magpie-data/logs/plugin.jsonl");
        assert.equal(previewEl.classList.contains("hidden"), true);

        logLevelEl.value = "debug";
        fireEvent(logLevelEl, "change");
        assert.equal(logMaxSizeEl.disabled, false);
        assert.equal(logMaxFilesEl.disabled, false);

        // View & clear logs render safe textContent and keep Settings open.
        fireEvent(viewLogsBtn, "click");
        await settleUntil(() => !viewLogsBtn.disabled && !previewEl.classList.contains("hidden"), {
          message: "log preview did not render",
        });
        assert.ok(previewEl.textContent.includes("server.ready"));
        assert.ok(previewEl.textContent.includes("port=18792"));

        fireEvent(clearLogsBtn, "click");
        await settleUntil(() => !clearLogsBtn.disabled && feedbackEl.textContent.includes("Logs cleared."), {
          message: "clear logs feedback did not render",
        });
        assert.equal(previewEl.textContent, "No log entries yet.");

        // A View held open before Clear must not repopulate stale data after Clear succeeds.
        holdNextLogsRead = true;
        fireEvent(viewLogsBtn, "click");
        await settleUntil(() => resolveHeldLogs !== null, {
          message: "held View request was not started",
        });
        fireEvent(clearLogsBtn, "click");
        await settleUntil(() => !clearLogsBtn.disabled && feedbackEl.textContent.includes("Logs cleared."), {
          message: "clear logs did not finish during held View",
        });
        resolveHeldLogs(response({
          ok: true,
          entries: [
            { ts: "2026-12-06T00:00:00.000Z", level: "info", component: "server", event: "server.ready", msg: "stale", meta: { port: 18792 } },
          ],
        }));
        resolveHeldLogs = null;
        await settleUntil(() => !viewLogsBtn.disabled && viewLogsBtn.textContent === "View recent logs", {
          message: "held View request did not settle",
        });
        assert.equal(previewEl.textContent, "No log entries yet.");

        // Deferred retention is surfaced and keeps Settings open.
        deferRetention = true;
        fireEvent(document.getElementById("save-cfg-btn"), "click");
        await settleUntil(() => feedbackEl.textContent.includes("LOCK_TIMEOUT"), {
          message: "deferred retention feedback did not render",
        });
        assert.ok(feedbackEl.textContent.includes("log retention was deferred"));
        assert.equal(document.getElementById("settings-drawer").classList.contains("hidden"), false);

        // A save that resolves after the drawer closed and reopened must not leak feedback or close the new session.
        const saveBtn = document.getElementById("save-cfg-btn");
        holdNextConfigSave = true;
        fireEvent(saveBtn, "click");
        await settleUntil(() => resolveHeldSave !== null, {
          message: "held save request did not start",
        });
        fireEvent(document.getElementById("overview-btn"), "click");
        assert.equal(document.getElementById("settings-drawer").classList.contains("hidden"), true);
        fireEvent(document.getElementById("settings-btn"), "click");
        await settleUntil(() => !document.getElementById("settings-form").hasAttribute("inert"), {
          message: "settings drawer did not reopen",
        });
        assert.equal(saveBtn.disabled, true, "reopening must not allow a concurrent save");
        const refreshesBeforeHeldSave = refreshCount;
        resolveHeldSave(response(storedConfig));
        resolveHeldSave = null;
        await settleUntil(() => refreshCount === refreshesBeforeHeldSave + 1 && !saveBtn.disabled, {
          message: "stale save did not reach its refresh",
        });
        assert.equal(feedbackEl.textContent, "");
        assert.equal(document.getElementById("settings-drawer").classList.contains("hidden"), false);

        // 401 SESSION_EXPIRED on View/Clear logs preserves drawer & never reloads.
        expireLogs = true;
        fireEvent(viewLogsBtn, "click");
        await settleUntil(() => !viewLogsBtn.disabled && feedbackEl.textContent.includes("Failed to load logs"), {
          message: "view logs 401 feedback did not render",
        });
        fireEvent(clearLogsBtn, "click");
        await settleUntil(() => !clearLogsBtn.disabled && feedbackEl.textContent.includes("Failed to clear logs"), {
          message: "clear logs 401 feedback did not render",
        });
        assert.deepEqual(navTracker.replaceTargets, []);
        assert.equal(navTracker.getReloadCalls(), 0);
      });
    } finally {
      restoreGlobals();
    }
  });

  it("exposes exact token counts via title tooltips on compact KPI, chart, device, and breakdown values", async () => {
    const html = await fs.readFile(path.join(uiDir, "index.html"), "utf8");
    const document = createDom(html);
    const window = createWindow(document, { search: "?lang=en" });

    const summary = makeSummary("today");
    summary.range = "7d";
    summary.totals = {
      calls: 91,
      errors: 1,
      excludedForwarded: 0,
      input: 5_871_234,
      output: 626_312,
      cacheRead: 82_542_577,
      cacheWrite: 12_345,
      cost: 1.23,
      totalTokens: 89_052_468,
      cacheHitRatio: 0.934,
    };
    summary.comparison = {
      startDay: "2026-03-01", endDay: "2026-03-07", endHour: null,
      current: { totalTokens: 150, input: 20, output: 10, cacheHitRatio: 0.85, cost: 1 },
      previous: { totalTokens: 100, input: 0, output: 20, cacheHitRatio: 0.8, cost: 1 },
    };
    summary.devices[0].totals = {
      calls: 50,
      errors: 0,
      excludedForwarded: 0,
      input: 1_234_567,
      output: 234_567,
      cacheRead: 3_456_789,
      cacheWrite: 0,
      cost: 0.5,
      totalTokens: 4_925_923,
      cacheHitRatio: 0.7,
    };
    summary.topAgents[0] = {
      name: "claude",
      calls: 30,
      input: 987_654,
      output: 54_321,
      cacheRead: 2_345_678,
      cacheWrite: 0,
      totalTokens: 3_387_653,
      cost: 0.42,
    };
    summary.trend.points[0].totalTokens = 14_479_651;
    summary.trend.points[0].models = [
      { name: "gpt-5", totalTokens: 10_123_456, calls: 12, cost: 0.2 },
      { name: "claude", totalTokens: 4_356_195, calls: 5, cost: 0.1 },
    ];
    summary.trend.dailyOnly = {
      day: TODAY,
      totalTokens: 2_468_135,
      calls: 4,
      cost: 0.08,
    };

    const fetchImpl = async (url, init = {}) => {
      const href = String(url);
      if (href.startsWith("./api/config")) {
        return response(defaultStoredConfig());
      }
      if (href.startsWith("./api/refresh") || href.startsWith("./api/summary")) {
        return response(init.method === "POST" ? { summary } : summary);
      }
      throw new Error(`unexpected fetch: ${href}`);
    };
    const restoreGlobals = installGlobals(document, window, fetchImpl);

    try {
      await withFreshAppImport(async (appUrl) => {
        await import(appUrl);
        await settleUntil(() => findAllByClass(document.getElementById("kpi-strip"), "kpi").length === 4, {
          message: "KPI strip did not render",
        });

        const kpis = findAllByClass(document.getElementById("kpi-strip"), "kpi");
        assert.deepEqual(kpis.map((tile) => tile.children[0].textContent), ["89.05M", "91", "93.4%", "$1.23"]);
        assert.equal(kpis[0].children[0].title, "89,052,468");
        assert.equal(findAllByClass(document.getElementById("kpi-strip"), "kpi-change").length, 0);
        assert.equal(document.getElementById("analysis-label").textContent, "Details");
        const toggle = document.getElementById("analysis-btn");
        fireEvent(toggle, "click");
        assert.ok(document.getElementById("overview-page").classList.contains("hidden"));
        assert.ok(!document.getElementById("analysis-page").classList.contains("hidden"));
        assert.equal(findAllByClass(document.getElementById("analysis-content"), "token-mix").length, 0);
        const changes = findAllByClass(document.getElementById("analysis-content"), "kpi-change");
        assert.deepEqual(changes.map((node) => node.textContent), ["+50%", "—", "+5 pp", "0%", "—", "−50%", "—", "—"]);
        assert.match(changes[4].title, /Zero baseline/);
        assert.equal(toggle.getAttribute("aria-current"), "page");
        fireEvent(toggle, "click");
        assert.equal(toggle.getAttribute("aria-current"), "page");
        fireEvent(document.getElementById("settings-btn"), "click");
        assert.equal(document.getElementById("settings-btn").getAttribute("aria-current"), "page");
        assert.ok(document.getElementById("usage-pages").classList.contains("hidden"));
        fireEvent(document.getElementById("overview-btn"), "click");
        assert.equal(document.getElementById("overview-btn").getAttribute("aria-current"), "page");
        assert.ok(document.getElementById("analysis-page").classList.contains("hidden"));
        assert.equal(document.getElementById("kpi-strip").children[0], kpis[0]);

        // Trend chart: model ranking, active bucket readout, and daily-only note
        const rankLabels = findAllByClass(document.getElementById("trend-container"), "trend-rank-label");
        const topRankStrong = rankLabels[0].children.find((node) => node.tagName === "STRONG");
        assert.equal(topRankStrong.textContent, "10.13M");
        assert.equal(topRankStrong.title, "10,125,572");

        const bars = findAllByClass(document.getElementById("trend-container"), "bar");
        fireEvent(bars[0], "mouseenter");
        const readout = findByClass(document.getElementById("trend-container"), "model-trend-readout");
        assert.ok(readout.textContent.includes("14.48M tokens"));
        assert.ok(readout.title.includes("14,479,651 tokens"));
        assert.ok(readout.title.includes("gpt-5 10,123,456"));
        assert.ok(readout.title.includes("claude 4,356,195"));

        const dailyNote = findByClass(document.getElementById("trend-container"), "trend-note");
        assert.ok(dailyNote.textContent.includes("2.47M tokens"));
        assert.ok(dailyNote.title.includes("2,468,135 tokens"));

        // Devices list
        const deviceNums = findAllByClass(document.getElementById("devices-list"), "num");
        assert.equal(deviceNums[0].children[0].textContent, "4.93M");
        assert.equal(deviceNums[0].children[0].title, "4,925,923");
        assert.equal(deviceNums[0].children[1].title, "1,234,567 in · 234,567 out · 3,456,789 cached");
        assert.deepEqual(
          deviceNums[0].children[1].children.filter((node) => node.tagName === "SPAN").map((node) => node.title),
          ["1,234,567", "234,567", "3,456,789"],
        );

        // Breakdown list
        const breakdownNums = findAllByClass(document.getElementById("breakdown-list"), "num");
        assert.equal(breakdownNums[0].children[0].textContent, "3.39M");
        assert.equal(breakdownNums[0].children[0].title, "3,387,653");
        assert.equal(breakdownNums[0].children[1].title, "987,654 in · 54,321 out · 2,345,678 cached");
        assert.deepEqual(
          breakdownNums[0].children[1].children.filter((node) => node.tagName === "SPAN").map((node) => node.title),
          ["987,654", "54,321", "2,345,678"],
        );
      });
    } finally {
      restoreGlobals();
    }
  });

  it("renders activity analysis hourly/calendar views, metric switches, keyboard navigation, and coverage notes", async () => {
    const html = await fs.readFile(path.join(uiDir, "index.html"), "utf8");
    const document = createDom(html);
    const window = createWindow(document, { search: "?lang=en" });
    const matrix = Array.from({ length: 7 }, () => Array.from({ length: 24 }, () => ({ calls: 0, totalTokens: 0, cost: 0 })));
    matrix[0][14] = { calls: 4, totalTokens: 12000, cost: 0.42 };
    matrix[2][9] = { calls: 9, totalTokens: 3000, cost: 0.95 };

    const activitySummary = {
      ...makeSummary("7d"),
      activity: {
        weekStartsOn: "monday",
        timeZone: "UTC",
        availability: "ok",
        hourly: {
          availability: "partial",
          matrix,
          coveredWeekdays: [true, true, true, true, true, true, true],
          dailyOnly: { calls: 2, totalTokens: 1500, cost: 0.05 },
        },
        calendar: {
          availability: "ok",
          startDay: "2026-11-22",
          endDay: "2026-11-28",
          truncated: false,
          days: [
            { day: "2026-11-22", weekday: 6, calls: 0, totalTokens: 0, cost: 0, hasHourly: false, hasDailyOnly: false, missing: false },
            { day: "2026-11-23", weekday: 0, calls: 4, totalTokens: 12000, cost: 0.42, hasHourly: true, hasDailyOnly: false, missing: false },
            { day: "2026-11-24", weekday: 1, calls: 0, totalTokens: 0, cost: 0, hasHourly: false, hasDailyOnly: false, missing: false },
            { day: "2026-11-25", weekday: 2, calls: 9, totalTokens: 3000, cost: 0.95, hasHourly: true, hasDailyOnly: false, missing: false },
            { day: "2026-11-26", weekday: 3, calls: 2, totalTokens: 1500, cost: 0.05, hasHourly: false, hasDailyOnly: true, missing: false },
            { day: "2026-11-27", weekday: 4, calls: 0, totalTokens: 0, cost: 0, hasHourly: false, hasDailyOnly: false, missing: false },
            { day: "2026-11-28", weekday: 5, calls: 0, totalTokens: 0, cost: 0, hasHourly: false, hasDailyOnly: false, missing: false },
          ],
        },
        stats: { activeDays: 3, totalDays: 7, avgCallsPerActiveDay: 5 },
      },
    };

    const fetchImpl = async (input) => {
      const url = String(input);
      if (url.startsWith("./api/config")) return response(makeConfig());
      if (url.startsWith("./api/summary")) return response(activitySummary);
      if (url.startsWith("./api/refresh")) {
        return response({ summary: activitySummary, local: { ok: true }, push: { ok: true, skipped: true }, pull: { ok: true, skipped: true } });
      }
      throw new Error(`unexpected fetch: ${url}`);
    };
    const restoreGlobals = installGlobals(document, window, fetchImpl);
    try {
      await withFreshAppImport(async (moduleUrl) => {
        await import(moduleUrl);
        await settleUntil(() => document.getElementById("activity-stats").children.length === 4, {
          message: "activity stats did not render",
        });

        fireEvent(document.getElementById("analysis-btn"), "click");
        assert.equal(document.getElementById("activity-heading-text").textContent, "Usage distribution");
        const statsItems = document.getElementById("activity-stats").children;
        assert.equal(statsItems[0].children[1].textContent, "14:00–15:00");
        assert.equal(statsItems[1].children[1].textContent, "3 days");
        assert.equal(statsItems[2].children[1].textContent, "5 calls");
        assert.ok(statsItems[3].children[1].textContent.includes("tokens"));
        assert.ok(statsItems[3].children[1].textContent.includes("2026-11-23"));

        // Daily-only note is displayed in hourly view
        assert.ok(document.getElementById("activity-footer").textContent.includes("Daily-only history excluded from hourly view"));

        // Hourly view has 24 summary bars + 7 * 24 = 168 heatmap cells in one 24-column keyboard grid
        const barButtons = findAllByClass(document.getElementById("activity-grid-wrap"), "activity-hour-bar-slot");
        assert.equal(barButtons.length, 24);
        assert.equal(barButtons[14].dataset.peak, "true");
        assert.equal(barButtons[0].tabIndex, 0);
        fireEvent(barButtons[0], "keydown", { key: "ArrowRight" });
        assert.equal(barButtons[1].tabIndex, 0);
        assert.ok(document.getElementById("activity-readout").textContent.includes("01:00–02:00"));
        const hourlyCells = findAllByClass(document.getElementById("activity-grid-wrap"), "heat-cell")
          .filter((n) => n.tagName === "BUTTON");
        assert.equal(hourlyCells.length, 168);
        fireEvent(barButtons[1], "keydown", { key: "ArrowDown" });
        assert.equal(hourlyCells[1].tabIndex, 0);

        // Switching metric to Calls updates peak hour to 09:00–10:00 and peak day to 2026-11-25
        const metricButtons = document.getElementById("activity-metric").children;
        fireEvent(metricButtons[1], "click");
        assert.equal(document.getElementById("activity-stats").children[0].children[1].textContent, "09:00–10:00");
        assert.ok(document.getElementById("activity-stats").children[3].children[1].textContent.includes("2026-11-25"));

        // Switching to Calendar view renders 7 real day buttons and shows daily-only coverage on 2026-11-26
        const viewButtons = document.getElementById("activity-view").children;
        fireEvent(viewButtons[1], "click");
        const calButtons = findAllByClass(document.getElementById("activity-grid-wrap"), "heat-cell")
          .filter((n) => n.tagName === "BUTTON");
        assert.equal(calButtons.length, 7);
        const dailyOnlyBtn = calButtons.find((b) => b.dataset.day === "2026-11-26");
        fireEvent(dailyOnlyBtn, "mouseenter");
        assert.ok(document.getElementById("activity-readout").textContent.includes("Includes daily-only history"));

        const calendar = activitySummary.activity.calendar;
        calendar.startDay = "2026-09-27";
        calendar.days.unshift(...Array.from({ length: 56 }, (_, i) => ({
          ...calendar.days[0],
          day: new Date(Date.UTC(2026, 8, 27 + i)).toISOString().slice(0, 10),
          weekday: (i + 6) % 7,
        })));
        fireEvent(document.getElementById("activity-view").children[0], "click");
        fireEvent(document.getElementById("activity-view").children[1], "click");
        const grid = document.getElementById("activity-grid-wrap");
        assert.equal(findAllByClass(grid, "activity-cal-scroll").length, 1);
        assert.equal(findAllByClass(grid, "cal-day-val").length, 63);
        const latest = findAllByClass(grid, "cal-day-num").at(-1);
        assert.equal(latest.textContent, "28");
        assert.ok(document.getElementById("activity-readout").textContent.includes("2026-11-28"));
      });
    } finally {
      restoreGlobals();
    }
  });

  it("renders KPI icons, token composition variants, change directions, and zh pp hit-rate units", async () => {
    const html = await fs.readFile(path.join(uiDir, "index.html"), "utf8");
    const document = createDom(html);
    const window = createWindow(document, { search: "?lang=en" });
    const buildSummary = (range, currentTotals, previousTotals) => ({
      ...makeSummary(range),
      totals: currentTotals,
      comparison: range === "all"
        ? null
        : {
            startDay: "2026-03-01",
            endDay: "2026-03-07",
            endHour: null,
            current: currentTotals,
            previous: previousTotals,
          },
    });
    const fullCurrent = {
      calls: 40,
      errors: 0,
      excludedForwarded: 0,
      input: 2000,
      output: 1000,
      cacheRead: 6000,
      cacheWrite: 1000,
      totalTokens: 10000,
      cacheHitRatio: 6000 / 9000,
      cost: 1.5,
    };
    const fullPrevious = {
      calls: 40,
      errors: 0,
      excludedForwarded: 0,
      input: 1000,
      output: 2000,
      cacheRead: 5000,
      cacheWrite: 0,
      totalTokens: 8000,
      cacheHitRatio: 5000 / 6000,
      cost: 2.0,
    };
    const emptyCurrent = {
      calls: 0,
      errors: 0,
      excludedForwarded: 0,
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cacheHitRatio: 0,
      cost: 0,
    };
    let currentConfig = defaultStoredConfig({ lang: "en" });
    const fetchImpl = async (url, init = {}) => {
      const href = String(url);
      if (href.startsWith("./api/config")) {
        if (init.method === "POST") {
          currentConfig = { ...currentConfig, ...JSON.parse(init.body) };
        }
        return response(currentConfig);
      }
      if (href.startsWith("./api/refresh")) {
        const body = JSON.parse(init.body || "{}");
        return response({ summary: buildSummary(body.range || "7d", fullCurrent, fullPrevious) });
      }
      if (href.startsWith("./api/summary")) {
        const params = new URL(href, "http://127.0.0.1").searchParams;
        const range = params.get("range") || "7d";
        if (range === "30d") {
          return response(buildSummary("30d", fullCurrent, null));
        }
        if (range === "today") {
          return response(buildSummary("today", emptyCurrent, fullPrevious));
        }
        return response(buildSummary(range, fullCurrent, fullPrevious));
      }
      throw new Error(`unexpected fetch: ${href}`);
    };
    const restoreGlobals = installGlobals(document, window, fetchImpl);

    try {
      await withFreshAppImport(async (appUrl) => {
        await import(appUrl);
        await settleUntil(() => findAllByClass(document.getElementById("kpi-strip"), "kpi").length === 4, {
          message: "KPI strip did not render",
        });

        // KPI strip: 4 tiles with .kpi-label SVG icons and exact token title.
        const kpis = findAllByClass(document.getElementById("kpi-strip"), "kpi");
        assert.equal(kpis.length, 4);
        for (const tile of kpis) {
          const label = findByClass(tile, "kpi-label");
          assert.ok(label, "expected .kpi-label inside each KPI tile");
          assert.ok(label.children.some((node) => node.tagName.toLowerCase() === "svg"), "expected icon SVG in .kpi-label");
          assert.ok(label.textContent.length > 0, "expected caption text in .kpi-label");
        }
        assert.equal(kpis[0].children[0].title, "10,000");

        // Switch to Details for full two-period token mix and directional badges.
        fireEvent(document.getElementById("analysis-btn"), "click");
        const analysis = document.getElementById("analysis-content");
        let mixRows = findAllByClass(analysis, "mix-row");
        assert.equal(mixRows.length, 2);
        assert.equal(findAllByClass(analysis, "mix-part").length, 8);
        const tracks = findAllByClass(analysis, "mix-track");
        for (const track of tracks) {
          assert.equal(track.getAttribute("role"), "img");
          assert.match(track.getAttribute("aria-label"), /Input .*Output .*Cache read .*Cache write /);
        }
        assert.equal(mixRows[0].children.find((node) => node.tagName === "B").title, "10,000");
        assert.equal(mixRows[1].children.find((node) => node.tagName === "B").title, "8,000");
        const legend = findByClass(analysis, "mix-legend");
        assert.equal(legend.children[0].textContent, "Current share");
        const legendItems = findAllByClass(analysis, "mix-item");
        assert.deepEqual(
          legendItems.map((node) => node.textContent),
          ["Input20.0%", "Output10.0%", "Cache read60.0%", "Cache write10.0%"],
        );

        // Directional attributes on .kpi-change: up, down, flat, and absent on "—".
        const changes = findAllByClass(analysis, "kpi-change");
        assert.deepEqual(
          changes.map((node) => node.dataset.direction ?? null),
          ["up", "flat", "down", "down", "up", "down", "up", null],
        );
        assert.equal(changes[7].textContent, "—");

        // Missing previous period: render only Current track.
        fireEvent(document.getElementById("range-group").children[2], "click");
        await settleUntil(() => findAllByClass(analysis, "mix-row").length === 1, {
          message: "expected single mix row when previous period is missing",
        });
        assert.equal(findAllByClass(analysis, "mix-row")[0].children[0].textContent, "Current");

        // Range "all": render only Current track.
        fireEvent(document.getElementById("range-group").children[3], "click");
        await settleUntil(
          () => findAllByClass(analysis, "comparison").length === 1 && findAllByClass(analysis, "kpi-change").length === 0,
          { message: "expected all-time comparison table without deltas" },
        );
        assert.equal(findAllByClass(analysis, "mix-row").length, 1);

        // Empty current period: omit .token-mix while keeping the 8-row table.
        fireEvent(document.getElementById("range-group").children[0], "click");
        await settleUntil(
          () => findAllByClass(analysis, "comparison").length === 1 && findAllByClass(analysis, "token-mix").length === 0,
          { message: "expected .token-mix to be omitted for empty current period" },
        );
        const tbody = findByClass(analysis, "comparison").children.find((node) => node.tagName === "TBODY");
        assert.equal(tbody.children.length, 8);

        // Settings renders 4 groups without redundant h3 headings, and switching to zh keeps pp units.
        fireEvent(document.getElementById("settings-btn"), "click");
        await settleUntil(() => !document.getElementById("settings-form").hasAttribute("inert"), {
          message: "settings form did not finish loading",
        });
        const settingsGroups = findAllByClass(document.getElementById("settings-form"), "settings-group");
        assert.equal(settingsGroups.length, 4);
        for (const group of settingsGroups) {
          assert.equal(group.children.some((node) => node.tagName.toUpperCase() === "H3"), false);
        }
        assert.equal(document.getElementById("group-device"), null);
        const langSelect = document.getElementById("cfg-lang");
        langSelect.value = "zh";
        fireEvent(langSelect, "change");
        // Intentional zh assertions verifying Settings tab labels and pp hit-rate unit.
        await settleUntil(() => document.getElementById("settings-tab-general").textContent === "常规", {
          message: "settings tabs did not localize to zh",
        });
        assert.equal(document.getElementById("settings-tab-repo").textContent, "同步仓库");
        fireEvent(document.getElementById("analysis-btn"), "click");
        fireEvent(document.getElementById("range-group").children[1], "click");
        await settleUntil(
          () => findAllByClass(analysis, "kpi-change").length === 8
            && findAllByClass(analysis, "kpi-change")[2].textContent.endsWith(" pp"),
          { message: "expected zh cache hit rate change to use pp unit" },
        );
        assert.equal(findAllByClass(analysis, "kpi-change")[2].textContent.includes("百分点"), false);
      });
    } finally {
      restoreGlobals();
    }
  });
});
