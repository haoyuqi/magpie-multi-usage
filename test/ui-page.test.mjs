import assert from "node:assert/strict";
import fs from "node:fs/promises";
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
    }));
  } else {
    const count = range === "7d" ? 7 : 30;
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
    topAgents: [],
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
    ],
    sync: {
      pushEnabled: false,
      repoConfigured: false,
      lastLocalSyncAt: null,
      lastPushAt: null,
      lastPushError: null,
      lastPullAt: null,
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
  it("renders Today's 24 hourly bars with 12 even-hour labels, keyboard detail, 7/30-day positions, and selection recovery", async () => {
    const html = await fs.readFile(path.join(uiDir, "index.html"), "utf8");
    const document = createDom(html);
    const window = createWindow(document);
    const summaries = {
      today: makeSummary("today"),
      "7d": makeSummary("7d"),
      "30d": makeSummary("30d"),
      all: makeSummary("30d"),
    };
    let failSummary = false;
    const refreshCalls = [];

    const fetchImpl = async (input, init = {}) => {
      const url = String(input);
      if (url.startsWith("./api/config")) {
        return response({
          repo: "",
          branch: "",
          prefix: "devices",
          deviceId: "1111111111111111",
          deviceName: "Local",
          lang: "en",
          pushEnabled: false,
          filterForwarded: true,
          pushIntervalSec: 300,
          tokenConfigured: false,
          tokenSource: "none",
          tokenHint: "",
        });
      }
      if (url.startsWith("./api/summary")) {
        if (failSummary) {
          throw new Error("offline summary failure");
        }
        const range = new URLSearchParams(url.split("?")[1] || "").get("range") || "7d";
        return response(summaries[range] || summaries["7d"]);
      }
      if (url.startsWith("./api/refresh")) {
        refreshCalls.push(init);
        const body = init.body ? JSON.parse(init.body) : {};
        return response({
          summary: summaries[body.range] || summaries["7d"],
          local: { ok: true },
          push: { ok: true, skipped: true },
          pull: { ok: true, skipped: true },
        });
      }
      throw new Error(`unexpected offline fetch: ${url}`);
    };

    const restoreGlobals = installGlobals(document, window, fetchImpl);
    const moduleUrl = `${pathToFileURL(path.join(uiDir, "app.js")).href}?page-test=${Date.now()}`;

    const trendContainer = () => document.getElementById("trend-container");
    const readout = () => document.getElementById("trend-readout");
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

      // Today: 24 bars, 12 even-hour labels, no 23:00 axis label.
      clickRange(0);
      await settleUntil(() => bars().length === 24, { message: "Today chart did not render" });
      assert.equal(bars().length, 24);
      assert.equal(labels().length, 24);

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
      assert.match(readout().textContent, /2026-11-28 01:00/);
      assert.match(readout().textContent, /101 tokens/);
      fireEvent(oddBar, "mouseleave");
      assert.match(readout().textContent, /Hover a bar/);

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
      assert.match(readout().textContent, /2026-11-28 01:00/);
      assert.match(bars()[1].getAttribute("aria-label"), /101 tokens/);
      bars()[1].blur();
      assert.equal(document.activeElement, null);
      assert.match(readout().textContent, /Hover a bar/);

      // 7d and 30d navigation retain every daily position.
      clickRange(1);
      await settleUntil(() => bars().length === 7, { message: "7d chart did not render" });
      assert.equal(labels().length, 7);
      assert.equal(shownLabels().length, 7);
      assert.match(bars()[0].getAttribute("aria-label"), /2026-11-22/);
      assert.match(bars()[6].getAttribute("aria-label"), /2026-11-28/);

      clickRange(2);
      await settleUntil(() => bars().length === 30, { message: "30d chart did not render" });
      assert.equal(labels().length, 30);
      assert.equal(shownLabels().length, 6, "30d keeps the reviewed sparse date ticks");
      assert.match(bars()[0].getAttribute("aria-label"), /2026-10-30/);
      assert.match(bars()[29].getAttribute("aria-label"), /2026-11-28/);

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

      // Known model and provider rows show the bundled vendor logo; an
      // unknown model name keeps the generic glyph fallback.
      const breakdownTabs = () => document.getElementById("breakdown-tabs").children;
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
      assert.equal(findByClass(providerRows[0], "vendor-logo").src, "./icons/openrouter.svg");
    } finally {
      restoreGlobals();
    }
  });
});
