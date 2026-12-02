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
        name: "mystery-provider",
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
    let repoConfigured = false;
    let configPostError = null;
    let refreshError = null;
    let refreshPayloadOverride = null;
    const configPosts = [];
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
      sync: { ...summary.sync, repoConfigured },
    });

    const fetchImpl = async (input, init = {}) => {
      const url = String(input);
      if (url.startsWith("./api/config")) {
        if ((init.method || "GET") === "POST") {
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
          repoConfigured = Boolean(body.repo);
          return response({
            repo: body.repo || "",
            branch: body.branch || "",
            prefix: body.prefix || "devices",
            deviceId: "1111111111111111",
            deviceName: body.deviceName || "Local",
            lang: body.lang || "en",
            pushEnabled: body.pushEnabled !== false,
            filterForwarded: body.filterForwarded !== false,
            pushIntervalSec: body.pushIntervalSec || 300,
            tokenConfigured: Boolean(body.githubToken),
            tokenSource: body.githubToken ? "file" : "none",
            tokenHint: body.githubToken ? "ghp_...1234" : "",
          });
        }
        return response({
          repo: repoConfigured ? "alice/private-usage" : "",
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
        return response(withRepoConfigured(summaries[range] || summaries["7d"]));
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
        return response(testConnResponse);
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

      // Known agent, model, and provider rows show the bundled logo; unknown
      // names keep the generic glyph fallback.
      const breakdownTabs = () => document.getElementById("breakdown-tabs").children;
      const agentRows = document.getElementById("breakdown-list").children;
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
      const backdrop = document.getElementById("drawer-backdrop");
      const feedback = document.getElementById("drawer-feedback");
      const settingsBtn = document.getElementById("settings-btn");

      // Open Settings from the not-configured banner button.
      const bannerBtn = findByClass(document.getElementById("banners"), "banner-action");
      assert.ok(bannerBtn, "expected Configure button in not-configured banner");
      bannerBtn.focus();
      fireEvent(bannerBtn, "click");
      await settleUntil(
        () => document.getElementById("cfg-device-id").value === "1111111111111111",
        { message: "settings drawer did not populate" },
      );
      assert.equal(drawer.classList.contains("hidden"), false);

      // 1) POST /api/config failure keeps Settings open and displays the error.
      configPostError = "Invalid repository format";
      document.getElementById("cfg-repo").value = "bad-repo";
      fireEvent(saveBtn, "click");
      await settleUntil(
        () => !saveBtn.disabled && feedback.textContent.includes("Invalid repository format"),
        { message: "config error feedback did not render" },
      );
      assert.equal(drawer.classList.contains("hidden"), false, "drawer must stay open when config save fails");
      assert.equal(backdrop.classList.contains("hidden"), false);
      assert.ok(feedback.classList.contains("err"));

      // 2) Post-save /api/refresh HTTP error keeps Settings open and displays the error.
      configPostError = null;
      refreshError = "Gateway unreachable";
      document.getElementById("cfg-repo").value = "alice/private-usage";
      document.getElementById("cfg-device-name").value = "dev-service";
      fireEvent(saveBtn, "click");
      await settleUntil(
        () => !saveBtn.disabled && feedback.textContent.includes("Gateway unreachable"),
        { message: "refresh error feedback did not render" },
      );
      assert.equal(drawer.classList.contains("hidden"), false, "drawer must stay open when refresh fails");
      assert.equal(backdrop.classList.contains("hidden"), false);
      assert.ok(feedback.classList.contains("err"));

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
      assert.equal(backdrop.classList.contains("hidden"), false);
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
      assert.equal(backdrop.classList.contains("hidden"), false);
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
      assert.equal(backdrop.classList.contains("hidden"), true, "settings backdrop should auto-close after save & sync");
      assert.equal(document.activeElement, settingsBtn, "focus must fall back to settings button when opener is detached");

      // 6) Reopen via #settings-btn and save via Enter key in input.
      settingsBtn.focus();
      fireEvent(settingsBtn, "click");
      await settleUntil(() => !drawer.classList.contains("hidden"), {
        message: "settings drawer did not reopen for Enter-key test",
      });
      document.getElementById("cfg-device-name").value = "dev-service-2";
      const postsBeforeEnter = configPosts.length;
      const enterEvent = fireEvent(document.getElementById("settings-form"), "keydown", {
        key: "Enter",
        target: document.getElementById("cfg-device-name"),
      });
      assert.equal(enterEvent.defaultPrevented, true);
      await settleUntil(() => configPosts.length === postsBeforeEnter + 1 && !saveBtn.disabled, {
        message: "Enter key in settings input did not persist config",
      });
      assert.equal(configPosts.at(-1).deviceName, "dev-service-2");
      assert.equal(drawer.classList.contains("hidden"), true, "settings drawer should auto-close after Enter save");
      assert.equal(backdrop.classList.contains("hidden"), true);
      assert.equal(document.activeElement, settingsBtn, "focus should return to settings button after Enter save");

      // Test connection must read top-level canPush from /api/test-connection
      // (true -> read/write, false -> read-only, null -> omitted) and keep the
      // Settings drawer open.
      fireEvent(settingsBtn, "click");
      await settleUntil(() => !drawer.classList.contains("hidden"), {
        message: "settings drawer did not reopen for test-connection test",
      });
      const testConnBtn = document.getElementById("test-conn-btn");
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
    } finally {
      restoreGlobals();
    }
  });
});
