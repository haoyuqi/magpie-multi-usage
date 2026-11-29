import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  applySummaryResult,
  beginSummaryRequest,
  failSummaryRequest,
  formatDayInTimeZone,
  isSummaryChartCurrent,
  summaryChartDay,
} from "../src/ui/dashboard-state.mjs";

function createState(overrides = {}) {
  return {
    range: "7d",
    device: "all",
    requestGen: 0,
    pendingSelection: null,
    summary: null,
    summarySelection: null,
    chartStale: false,
    requestError: null,
    deviceChoices: [],
    ...overrides,
  };
}

function makeSummary({
  endDay = "2026-11-28",
  zone = "UTC",
  devices = [],
  totals = { totalTokens: 10 },
} = {}) {
  return {
    bounds: { startDay: endDay, endDay },
    trend: { endDay },
    reportingTimeZone: zone,
    devices,
    totals,
  };
}

const DEVICE_A = { deviceId: "1111111111111111", displayName: "Local", status: "ok", isLocal: true };
const DEVICE_B = { deviceId: "2222222222222222", displayName: "Remote", status: "stale", isLocal: false };

describe("dashboard request lifecycle", () => {
  it("hides an incompatible chart as soon as a different selection starts loading", () => {
    const state = createState();
    const firstGen = ++state.requestGen;
    beginSummaryRequest(state, { range: "7d", device: "all", gen: firstGen });
    assert.equal(applySummaryResult(state, {
      gen: firstGen,
      range: "7d",
      device: "all",
      result: makeSummary({ devices: [DEVICE_A] }),
    }), true);
    assert.deepEqual(state.deviceChoices.map((device) => device.deviceId), [DEVICE_A.deviceId]);

    const nextGen = ++state.requestGen;
    state.range = "today";
    const pending = beginSummaryRequest(state, { range: "today", device: "all", gen: nextGen });
    assert.equal(pending.invalidated, true);
    assert.equal(state.summary, null);
    assert.equal(state.summarySelection, null);
    assert.equal(state.chartStale, false);
    assert.deepEqual(state.deviceChoices.map((device) => device.deviceId), [DEVICE_A.deviceId]);
  });

  it("keeps a compatible chart while an explicit same-selection refresh is loading", () => {
    const state = createState();
    const firstGen = ++state.requestGen;
    beginSummaryRequest(state, { range: "7d", device: "all", gen: firstGen });
    applySummaryResult(state, { gen: firstGen, range: "7d", device: "all", result: makeSummary() });

    const refreshGen = ++state.requestGen;
    const pending = beginSummaryRequest(state, { range: "7d", device: "all", gen: refreshGen });
    assert.equal(pending.invalidated, false);
    assert.ok(state.summary);
  });

  it("ignores late successes and late errors from superseded requests", () => {
    const state = createState();
    const firstGen = ++state.requestGen;
    beginSummaryRequest(state, { range: "7d", device: "all", gen: firstGen });
    applySummaryResult(state, { gen: firstGen, range: "7d", device: "all", result: makeSummary() });

    const staleGen = ++state.requestGen;
    state.range = "today";
    beginSummaryRequest(state, { range: "today", device: "all", gen: staleGen });
    const currentGen = ++state.requestGen;
    state.range = "7d";
    beginSummaryRequest(state, { range: "7d", device: "all", gen: currentGen });

    assert.equal(applySummaryResult(state, {
      gen: staleGen,
      range: "today",
      device: "all",
      result: makeSummary({ endDay: "2026-11-27" }),
    }), false);
    assert.equal(failSummaryRequest(state, {
      gen: staleGen,
      range: "today",
      device: "all",
      message: "late failure",
    }), "ignored");
    assert.equal(state.pendingSelection, "7d|all");
    assert.equal(state.requestError, null);
  });

  it("rejects a response captured for a stale scope even when the generation matches", () => {
    const state = createState();
    const gen = ++state.requestGen;
    beginSummaryRequest(state, { range: "7d", device: "all", gen });
    state.range = "30d";

    assert.equal(applySummaryResult(state, {
      gen,
      range: "7d",
      device: "all",
      result: makeSummary(),
    }), false);
    state.range = "7d";
    state.device = "2222222222222222";
    assert.equal(applySummaryResult(state, {
      gen,
      range: "7d",
      device: "all",
      result: makeSummary(),
    }), false);
    state.range = "7d";
    state.device = "all";
    state.pendingSelection = "today|all";
    assert.equal(applySummaryResult(state, {
      gen,
      range: "7d",
      device: "all",
      result: makeSummary(),
    }), false);
    assert.equal(failSummaryRequest(state, {
      gen,
      range: "7d",
      device: "all",
      message: "scope changed",
    }), "ignored");
    assert.equal(state.summary, null);
  });

  it("retains last-good only for the same selection and the same server chart day", () => {
    const state = createState();
    const firstGen = ++state.requestGen;
    state.range = "today";
    beginSummaryRequest(state, { range: "today", device: "all", gen: firstGen });
    applySummaryResult(state, {
      gen: firstGen,
      range: "today",
      device: "all",
      result: makeSummary({ endDay: "2026-11-28", zone: "UTC", devices: [DEVICE_A] }),
    });

    const retryGen = ++state.requestGen;
    beginSummaryRequest(state, { range: "today", device: "all", gen: retryGen });
    assert.equal(failSummaryRequest(state, {
      gen: retryGen,
      range: "today",
      device: "all",
      message: "network down",
      now: new Date("2026-11-28T23:59:00Z"),
    }), "retained");
    assert.equal(state.chartStale, true);
    assert.ok(state.summary);
    assert.equal(state.requestError, "network down");

    const nextDayGen = ++state.requestGen;
    beginSummaryRequest(state, { range: "today", device: "all", gen: nextDayGen });
    assert.equal(failSummaryRequest(state, {
      gen: nextDayGen,
      range: "today",
      device: "all",
      message: "still down",
      now: new Date("2026-11-29T00:01:00Z"),
    }), "unavailable");
    assert.equal(state.summary, null);
    assert.equal(state.chartStale, false);
    assert.deepEqual(state.deviceChoices.map((device) => device.deviceId), [DEVICE_A.deviceId]);
  });

  it("does not guess chart-day freshness without a server timezone", () => {
    const summary = makeSummary({ endDay: "2026-11-28", zone: null });
    assert.equal(isSummaryChartCurrent(summary, new Date("2026-11-28T12:00:00Z")), false);
    assert.equal(isSummaryChartCurrent({ ...summary, reportingTimeZone: "Not/AZone" }), false);
    assert.equal(isSummaryChartCurrent({ ...summary, reportingTimeZone: 42 }), false);
    assert.equal(isSummaryChartCurrent({ ...summary, reportingTimeZone: "   " }), false);
    assert.equal(isSummaryChartCurrent({ ...summary, reportingTimeZone: "UTC" }, new Date("2026-11-28T12:00:00Z")), true);

    const allSummary = { trend: { endDay: null }, bounds: { startDay: null, endDay: null } };
    assert.equal(summaryChartDay(allSummary), null);
    assert.equal(summaryChartDay({ bounds: { endDay: "2026-12-01" } }), "2026-12-01");
    assert.equal(summaryChartDay({ bounds: { endDay: "" } }), null);
    assert.equal(summaryChartDay({ trend: { endDay: "" }, bounds: { endDay: "2026-12-01" } }), "2026-12-01");
    assert.equal(summaryChartDay({ trend: { endDay: 42 }, bounds: { endDay: null } }), null);
    assert.equal(summaryChartDay(null), null);
    assert.equal(isSummaryChartCurrent(allSummary, new Date("2030-01-01T00:00:00Z")), true);
  });

  it("recovers device navigation after a failed selection and applies the next scoped result", () => {
    const state = createState();
    const firstGen = ++state.requestGen;
    beginSummaryRequest(state, { range: "7d", device: "all", gen: firstGen });
    applySummaryResult(state, {
      gen: firstGen,
      range: "7d",
      device: "all",
      result: makeSummary({ devices: [DEVICE_A, DEVICE_B] }),
    });
    assert.deepEqual(state.deviceChoices.map((device) => device.displayName), ["Local", "Remote"]);

    const failureGen = ++state.requestGen;
    state.range = "today";
    beginSummaryRequest(state, { range: "today", device: "all", gen: failureGen });
    assert.equal(failSummaryRequest(state, {
      gen: failureGen,
      range: "today",
      device: "all",
      message: "selection failed",
      now: new Date("2026-11-28T12:00:00Z"),
    }), "unavailable");
    assert.deepEqual(state.deviceChoices.map((device) => device.deviceId), [
      DEVICE_A.deviceId,
      DEVICE_B.deviceId,
    ]);

    state.range = "7d";
    state.device = DEVICE_B.deviceId;
    const recoveryGen = ++state.requestGen;
    const pending = beginSummaryRequest(state, { range: "7d", device: DEVICE_B.deviceId, gen: recoveryGen });
    assert.equal(pending.invalidated, false);
    assert.equal(applySummaryResult(state, {
      gen: recoveryGen,
      range: "7d",
      device: DEVICE_B.deviceId,
      result: makeSummary({ devices: [DEVICE_A, DEVICE_B] }),
    }), true);
    assert.equal(state.summarySelection, `7d|${DEVICE_B.deviceId}`);
    assert.equal(state.requestError, null);
    assert.equal(state.chartStale, false);
  });

  it("normalizes device choices and formats reporting-zone days safely", () => {
    assert.equal(formatDayInTimeZone(new Date("2026-11-28T23:30:00Z"), "UTC"), "2026-11-28");
    assert.equal(formatDayInTimeZone("2026-11-28T23:30:00Z", "UTC"), "2026-11-28");
    assert.equal(formatDayInTimeZone("2026-11-28T23:30:00Z", "Asia/Tokyo"), "2026-11-29");
    assert.equal(formatDayInTimeZone("not-a-date", "UTC"), null);
    assert.equal(formatDayInTimeZone("2026-11-28T00:00:00Z", "Not/AZone"), null);

    const state = createState();
    const gen = ++state.requestGen;
    beginSummaryRequest(state, { range: "7d", device: "all", gen });
    applySummaryResult(state, {
      gen,
      range: "7d",
      device: "all",
      result: makeSummary({
        devices: [
          { deviceId: "3333333333333333", status: "unexpected" },
          { deviceId: "4444444444444444", displayName: 42, status: 42 },
          { deviceId: "5555555555555555", displayName: "", status: "" },
          { deviceId: "", displayName: "ignored" },
          { deviceId: 42 },
          null,
          DEVICE_A,
        ],
      }),
    });
    assert.deepEqual(
      state.deviceChoices.map((device) => ({
        deviceId: device.deviceId,
        displayName: device.displayName,
        status: device.status,
      })),
      [
        { deviceId: "3333333333333333", displayName: "3333333333333333", status: "unexpected" },
        { deviceId: "4444444444444444", displayName: "4444444444444444", status: "empty" },
        { deviceId: "5555555555555555", displayName: "5555555555555555", status: "empty" },
        { deviceId: "1111111111111111", displayName: "Local", status: "ok" },
      ],
    );
    assert.equal(applySummaryResult(state, {
      gen,
      range: "7d",
      device: "all",
      result: null,
    }), false);

    const nextGen = ++state.requestGen;
    beginSummaryRequest(state, { range: "7d", device: "all", gen: nextGen });
    assert.equal(applySummaryResult(state, {
      gen: nextGen,
      range: "7d",
      device: "all",
      result: { ...makeSummary(), devices: undefined },
    }), true);
    assert.deepEqual(state.deviceChoices, []);
  });
});
