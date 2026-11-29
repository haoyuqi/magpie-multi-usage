import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  aggregateDevices,
  AggregatorError,
  buildDeviceManifest,
  buildMonthlySnapshot,
  computeCacheHitRatio,
  computeMonthContentHash,
  formatLocalDateParts,
  getDateRangeBounds,
  isErrorRow,
  isValidCalendarDay,
  isValidCalendarMonth,
  normalizeFeedRow,
} from "../src/aggregator.mjs";

describe("aggregator", () => {
  it("normalizes rows, separates cache tokens from input, filters via calls, and computes stable content hashes", () => {
    const rows = [
      normalizeFeedRow({
        id: "u_1",
        t: "2026-11-27T10:00:00Z",
        agent: "claude",
        provider: "anthropic",
        model: "claude-sonnet-4",
        in: 1000,
        out: 200,
        cache_read: 4000,
        cache_write: 500,
        cost: 0.1,
        status: 200,
        via: "",
      }, { timeZone: "UTC" }),
      normalizeFeedRow({
        id: "u_2",
        t: "2026-11-27T11:00:00Z",
        agent: "claude",
        provider: "anthropic",
        model: "claude-sonnet-4",
        in: 500,
        out: 100,
        cache_read: 0,
        cache_write: 0,
        cost: 0.2,
        status: 500,
        canceled: false,
        via: "",
      }, { timeZone: "UTC" }),
      normalizeFeedRow({
        id: "u_3",
        t: "2026-11-27T12:00:00Z",
        agent: "claude",
        provider: "anthropic",
        model: "claude-sonnet-4",
        in: 9999,
        out: 9999,
        cache_read: 0,
        cache_write: 0,
        cost: 9.99,
        status: 200,
        via: "remote-magpie-node",
      }, { timeZone: "UTC" }),
      normalizeFeedRow({
        id: "u_4",
        t: "2026-11-27T13:00:00Z",
        agent: "codex",
        provider: "openai",
        model: "gpt-5",
        in: 100,
        out: 0,
        cache_read: 0,
        cache_write: 0,
        cost: 0,
        status: 499,
        canceled: true,
        via: "",
      }, { timeZone: "UTC" }),
    ];

    assert.equal(isErrorRow(rows[0]), false);
    assert.equal(isErrorRow(rows[1]), true);
    assert.equal(isErrorRow(rows[3]), false);

    const built1 = buildMonthlySnapshot({
      deviceId: "aaaaaaaaaaaaaaaa",
      month: "2026-11",
      rows,
      revision: 1,
      updatedAt: "2026-11-27T14:00:00.000Z",
      filterForwarded: true,
    });

    const built2 = buildMonthlySnapshot({
      deviceId: "aaaaaaaaaaaaaaaa",
      month: "2026-11",
      rows,
      revision: 99,
      updatedAt: "2026-11-28T00:00:00.000Z",
      filterForwarded: true,
    });

    assert.equal(built1.sha256, built2.sha256);
    assert.equal(computeMonthContentHash(built1.snapshot), built1.sha256);

    const day = built1.snapshot.days["2026-11-27"];
    assert.equal(day.calls, 3);
    assert.equal(day.errors, 1);
    assert.equal(day.excludedForwarded, 1);
    assert.equal(day.input, 1600);
    assert.equal(day.output, 300);
    assert.equal(day.cacheRead, 4000);
    assert.equal(day.cacheWrite, 500);
    assert.equal(day.cost, 0.3);

    // Matches Magpie Totals.HitRate(): cacheRead / (input + cacheRead + cacheWrite).
    assert.equal(computeCacheHitRatio({ input: 1000, cacheRead: 3000, cacheWrite: 1000 }), 0.6);

    const unfiltered = buildMonthlySnapshot({
      deviceId: "aaaaaaaaaaaaaaaa",
      month: "2026-11",
      rows,
      filterForwarded: false,
    });
    assert.equal(unfiltered.snapshot.days["2026-11-27"].calls, 4);
    assert.equal(unfiltered.snapshot.days["2026-11-27"].excludedForwarded, 0);
  });

  it("rejects impossible calendar dates, inconsistent day/month pairs, and safely handles __proto__ labels", () => {
    assert.equal(isValidCalendarDay("2026-02-28"), true);
    assert.equal(isValidCalendarDay("2026-02-31"), false);
    assert.equal(isValidCalendarDay("2026-13-01"), false);

    assert.throws(
      () => normalizeFeedRow({ id: "bad_day", t: "2026-02-28T00:00:00Z", day: "2026-02-31" }),
      (err) => err instanceof AggregatorError && err.code === "INVALID_ROW",
    );
    assert.throws(
      () => normalizeFeedRow({ id: "mismatch", t: "2026-10-01T00:00:00Z", day: "2026-10-01", month: "2026-11" }),
      (err) => err instanceof AggregatorError && err.code === "INVALID_ROW",
    );

    const protoRow = normalizeFeedRow({
      id: "p_1",
      t: "2026-11-28T00:00:00Z",
      agent: "__proto__",
      provider: "__proto__",
      model: "__proto__",
      in: 100,
      out: 50,
      cache_read: 0,
      cache_write: 0,
      cost: 0.01,
      status: 200,
    }, { timeZone: "UTC" });

    const { snapshot } = buildMonthlySnapshot({
      deviceId: "aaaaaaaaaaaaaaaa",
      month: "2026-11",
      rows: [protoRow],
    });
    const summary = aggregateDevices({
      devices: [{ deviceId: "aaaaaaaaaaaaaaaa", displayName: "Local", isLocal: true, status: "ok", months: [snapshot] }],
      range: "all",
      todayDay: "2026-11-28",
    });

    assert.equal(summary.totals.totalTokens, 150);
    assert.equal(summary.topAgents.length, 1);
    assert.equal(summary.topAgents[0].name, "__proto__");
    assert.equal(summary.topAgents[0].totalTokens, 150);
    assert.equal(summary.topProviders[0].name, "__proto__");
  });

  it("builds device manifests with accurate coverage and aggregates multiple devices across ranges", () => {
    const devAMonth = buildMonthlySnapshot({
      deviceId: "1111111111111111",
      month: "2026-11",
      rows: [
        normalizeFeedRow({
          id: "a_old",
          t: "2026-11-10T10:00:00Z",
          agent: "claude",
          provider: "anthropic",
          model: "claude-sonnet-4",
          in: 1000,
          out: 500,
          cache_read: 500,
          cache_write: 100,
          cost: 0.5,
          status: 200,
        }, { timeZone: "UTC" }),
        normalizeFeedRow({
          id: "a_today",
          t: "2026-11-28T02:00:00Z",
          agent: "claude",
          provider: "anthropic",
          model: "claude-sonnet-4",
          in: 200,
          out: 100,
          cache_read: 800,
          cache_write: 50,
          cost: 0.15,
          status: 200,
        }, { timeZone: "UTC" }),
      ],
    }).snapshot;

    const devBMonth = buildMonthlySnapshot({
      deviceId: "2222222222222222",
      month: "2026-11",
      rows: [
        normalizeFeedRow({
          id: "b_recent",
          t: "2026-11-25T05:00:00Z",
          agent: "codex",
          provider: "openai",
          model: "gpt-5",
          in: 300,
          out: 150,
          cache_read: 700,
          cache_write: 0,
          cost: 0.25,
          status: 200,
        }, { timeZone: "UTC" }),
      ],
    }).snapshot;

    const manifestA = buildDeviceManifest({
      deviceId: "1111111111111111",
      displayName: "Workstation",
      snapshots: [devAMonth],
    });
    assert.deepEqual(manifestA.coverage, { firstDay: "2026-11-10", lastDay: "2026-11-28" });
    assert.equal(manifestA.months["2026-11"].days, 2);
    assert.equal(manifestA.months["2026-11"].calls, 2);

    const devices = [
      {
        deviceId: "1111111111111111",
        displayName: "Workstation",
        isLocal: true,
        status: "ok",
        lastSyncedAt: "2026-11-28T02:05:00Z",
        months: [devAMonth],
      },
      {
        deviceId: "2222222222222222",
        displayName: "Linux Server",
        isLocal: false,
        status: "stale",
        lastSyncedAt: "2026-11-25T06:00:00Z",
        lastError: "GitHub timeout",
        months: [devBMonth],
      },
    ];

    const summary7d = aggregateDevices({ devices, range: "7d", todayDay: "2026-11-28" });
    assert.equal(summary7d.totals.calls, 2);
    assert.equal(summary7d.totals.input, 500);
    assert.equal(summary7d.totals.output, 250);
    assert.equal(summary7d.totals.cacheRead, 1500);
    assert.equal(summary7d.totals.cacheWrite, 50);
    assert.equal(
      summary7d.totals.totalTokens,
      summary7d.totals.input + summary7d.totals.output + summary7d.totals.cacheRead + summary7d.totals.cacheWrite,
    );
    assert.equal(summary7d.totals.cost, 0.4);

    const sumDeviceTokens = summary7d.devices.reduce((acc, d) => acc + d.totals.totalTokens, 0);
    assert.equal(summary7d.totals.totalTokens, sumDeviceTokens);
    assert.equal(summary7d.devices[1].status, "stale");
    assert.equal(summary7d.devices[1].lastError, "GitHub timeout");

    const summaryToday = aggregateDevices({ devices, range: "today", todayDay: "2026-11-28" });
    assert.equal(summaryToday.totals.calls, 1);
    assert.equal(summaryToday.totals.totalTokens, 1150);

    const summaryAll = aggregateDevices({ devices, range: "all", todayDay: "2026-11-28" });
    assert.equal(summaryAll.totals.calls, 3);

    const filtered = aggregateDevices({
      devices,
      range: "7d",
      deviceFilter: "2222222222222222",
      todayDay: "2026-11-28",
    });
    assert.equal(filtered.totals.calls, 1);
    assert.equal(filtered.totals.totalTokens, 1150);
    assert.equal(filtered.topAgents[0].name, "codex");
  });

  it("rejects malformed feed rows, invalid metrics, statuses, and timestamps", () => {
    assert.equal(isValidCalendarDay(20261128), false);
    assert.equal(isValidCalendarDay("2026-1-01"), false);
    assert.equal(isValidCalendarDay("2026-11-28"), true);
    assert.equal(isValidCalendarMonth(202611), false);
    assert.equal(isValidCalendarMonth("2026-13"), false);
    assert.equal(isValidCalendarMonth("2026-00"), false);
    assert.equal(isValidCalendarMonth("2026-11"), true);

    assert.throws(() => formatLocalDateParts("not-a-timestamp"), (err) => {
      assert.ok(err instanceof AggregatorError);
      assert.equal(err.code, "INVALID_TIMESTAMP");
      return true;
    });

    for (const invalid of [null, "row", 42, []]) {
      assert.throws(() => normalizeFeedRow(invalid), (err) => {
        assert.ok(err instanceof AggregatorError);
        assert.equal(err.code, "INVALID_ROW");
        return true;
      });
    }

    // Missing or non-string ids.
    assert.throws(() => normalizeFeedRow({ t: "2026-11-28T00:00:00Z" }), { code: "INVALID_ROW" });
    assert.throws(() => normalizeFeedRow({ id: 42, t: "2026-11-28T00:00:00Z" }), { code: "INVALID_ROW" });
    assert.throws(() => normalizeFeedRow({ id: "   ", t: "2026-11-28T00:00:00Z" }), { code: "INVALID_ROW" });

    // Missing timestamp aliases.
    assert.throws(() => normalizeFeedRow({ id: "no_time" }), { code: "INVALID_ROW" });

    // Negative and non-finite metrics.
    assert.throws(
      () => normalizeFeedRow({ id: "neg_in", t: "2026-11-28T00:00:00Z", in: -1 }),
      { code: "INVALID_METRIC" },
    );
    assert.throws(
      () => normalizeFeedRow({ id: "nan_out", t: "2026-11-28T00:00:00Z", out: "not-a-number" }),
      { code: "INVALID_METRIC" },
    );

    // Invalid statuses.
    for (const status of [-1, 1.5, "not-a-number"]) {
      assert.throws(
        () => normalizeFeedRow({ id: "bad_status", t: "2026-11-28T00:00:00Z", status }),
        { code: "INVALID_ROW" },
      );
    }
  });

  it("fills optional feed fields from aliases and defaults without keeping non-approved data", () => {
    const minimal = normalizeFeedRow({ id: "minimal", t: "2026-11-28T00:00:00Z" });
    assert.deepEqual(
      {
        input: minimal.in,
        output: minimal.out,
        cacheRead: minimal.cacheRead,
        cacheWrite: minimal.cacheWrite,
        cost: minimal.cost,
        status: minimal.status,
        agent: minimal.agent,
        provider: minimal.provider,
        model: minimal.model,
        via: minimal.via,
        canceled: minimal.canceled,
      },
      {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        cost: 0,
        status: 200,
        agent: "unknown",
        provider: "unknown",
        model: "unknown",
        via: "",
        canceled: false,
      },
    );
    assert.equal("seq" in minimal, false);
    assert.equal("prompt" in minimal, false);

    const nullStatus = normalizeFeedRow({ id: "null_status", t: "2026-11-28T00:00:00Z", status: null });
    assert.equal(nullStatus.status, 200);

    // Time alias forms and verbose metric aliases.
    const aliased = normalizeFeedRow({
      id: "aliased",
      time: "2026-11-28T00:00:00Z",
      input: 10,
      output: 5,
      cacheRead: 1,
      cacheWrite: 2,
      status: 200,
      agent: "   ",
      provider: 42,
      model: null,
    }, { timeZone: "UTC" });
    assert.deepEqual(
      [aliased.in, aliased.out, aliased.cacheRead, aliased.cacheWrite],
      [10, 5, 1, 2],
    );
    assert.equal(aliased.agent, "unknown");
    assert.equal(aliased.provider, "unknown");
    assert.equal(aliased.model, "unknown");

    const timestampAlias = normalizeFeedRow({
      id: "timestamp_alias",
      timestamp: "2026-11-28T00:00:00Z",
      in: "",
      out: null,
      cache_read: "",
      cache_write: 0,
    }, { timeZone: "UTC" });
    assert.equal(timestampAlias.day, "2026-11-28");
    assert.equal(timestampAlias.in, 0);
    assert.equal(timestampAlias.out, 0);

    const seqRow = normalizeFeedRow({ id: "seq_row", t: "2026-11-28T00:00:00Z", seq: 7 });
    assert.equal(seqRow.seq, 7);

    const withMonth = normalizeFeedRow({
      id: "with_month",
      t: "2026-11-28T00:00:00Z",
      day: "2026-11-28",
      month: "2026-11",
    }, { timeZone: "UTC" });
    assert.equal(withMonth.month, "2026-11");

    const dateObject = formatLocalDateParts(new Date("2026-11-28T00:00:00Z"), "UTC");
    assert.equal(dateObject.day, "2026-11-28");
  });

  it("formats model keys defensively and aggregates sparse or malformed day data", () => {
    const baseRow = {
      t: "2026-11-28T00:00:00.000Z",
      day: "2026-11-28",
      month: "2026-11",
      in: 10,
      out: 5,
      cacheRead: 1,
      cacheWrite: 0,
      cost: 0.5,
      status: 200,
      canceled: false,
      via: "",
    };
    const rows = [
      { ...baseRow, id: "r1", agent: "", provider: "anthropic", model: "" },
      { ...baseRow, id: "r2", agent: "claude", provider: "", model: "gpt-5" },
      { ...baseRow, id: "r3", agent: "claude", provider: "anthropic", model: "anthropic/claude-sonnet" },
      { ...baseRow, id: "r4", agent: "claude", provider: "", model: "" },
      { ...baseRow, id: "r5", agent: "claude", provider: 42, model: 42 },
      { ...baseRow, id: "r6", agent: "claude", provider: null, model: "openai/gpt-5" },
    ];
    const { snapshot } = buildMonthlySnapshot({ deviceId: "aaaaaaaaaaaaaaaa", month: "2026-11", rows });
    const day = snapshot.days["2026-11-28"];
    assert.deepEqual(Object.keys(day.byModel).sort(), [
      "anthropic/claude-sonnet",
      "anthropic/unknown",
      "gpt-5",
      "openai/gpt-5",
      "unknown",
    ]);
    assert.equal(day.byAgent["unknown"].calls, 1);
    assert.equal(day.byProvider["unknown"].calls, 3);

    const modelSummary = aggregateDevices({
      devices: [{ deviceId: "aaaaaaaaaaaaaaaa", months: [snapshot] }],
      range: "all",
      todayDay: "2026-11-28",
    });
    assert.equal(modelSummary.topModels.length, 5);
    assert.deepEqual(
      modelSummary.topModels.map((m) => m.name),
      ["unknown", "anthropic/claude-sonnet", "anthropic/unknown", "gpt-5", "openai/gpt-5"],
    );

    // Rows from other months are skipped entirely.
    const other = buildMonthlySnapshot({
      deviceId: "aaaaaaaaaaaaaaaa",
      month: "2026-11",
      rows: [{ ...baseRow, id: "other", month: "2026-10" }],
    });
    assert.equal(Object.keys(other.snapshot.days).length, 0);

    const sparseDevices = [
      { deviceId: "no-months" },
      { deviceId: "no-days", months: [{ month: "2026-11" }] },
      {
        deviceId: "malformed-days",
        months: [{
          month: "2026-11",
          days: {
            "not-a-day": { calls: 99 },
            "2026-11-28": null,
            "2026-11-27": { calls: 2, errors: 1, byModel: "not-a-map" },
            "2026-11-26": { byModel: { emptyBucket: {} }, byAgent: { badBucket: null } },
          },
        }],
      },
    ];
    const sparse = aggregateDevices({ devices: sparseDevices, range: "all", todayDay: "2026-11-28" });
    assert.equal(sparse.totals.calls, 2);
    assert.equal(sparse.totals.errors, 1);
    const sparseNoMonths = sparse.devices.find((d) => d.deviceId === "no-months");
    assert.equal(sparseNoMonths.coverage.firstDay, null);
    assert.equal(sparseNoMonths.totals.totalTokens, 0);
    assert.equal(sparseNoMonths.status, "empty");

    const futureOnly = aggregateDevices({
      devices: [{ deviceId: "future", months: [{ month: "2026-11", days: { "2026-11-29": { calls: 4 } } }] }],
      range: "today",
      todayDay: "2026-11-28",
    });
    assert.equal(futureOnly.totals.calls, 0);
    assert.equal(futureOnly.devices[0].status, "ok");
  });

  it("validates snapshot, manifest, and range inputs and sorts device summaries", () => {
    // Devices without any identifier fall back to safe placeholder names.
    const anonymous = aggregateDevices({
      devices: [{ displayName: "   ", months: [] }, { displayName: 42, deviceId: 42, months: [] }],
      range: "all",
      todayDay: "2026-11-28",
    });
    assert.deepEqual(
      anonymous.devices.map((d) => ({ deviceId: d.deviceId, displayName: d.displayName })),
      [
        { deviceId: "42", displayName: "42" },
        { deviceId: "", displayName: "unknown" },
      ],
    );

    assert.throws(() => buildMonthlySnapshot({ month: "2026-11" }), { code: "INVALID_DEVICE_ID" });
    assert.throws(() => buildMonthlySnapshot({ deviceId: 42, month: "2026-11" }), { code: "INVALID_DEVICE_ID" });
    assert.throws(
      () => buildMonthlySnapshot({ deviceId: "aaaaaaaaaaaaaaaa", month: "2026-13" }),
      { code: "INVALID_MONTH" },
    );

    assert.throws(() => buildDeviceManifest({}), { code: "INVALID_DEVICE_ID" });
    assert.throws(() => buildDeviceManifest({ deviceId: 42 }), { code: "INVALID_DEVICE_ID" });

    const emptyManifest = buildDeviceManifest({
      deviceId: "aaaaaaaaaaaaaaaa",
      displayName: "   ",
      snapshots: [{ month: "2026-11", days: {} }, { month: "2026-10" }],
    });
    assert.equal(emptyManifest.displayName, "aaaaaaaaaaaaaaaa");
    assert.deepEqual(emptyManifest.coverage, { firstDay: null, lastDay: null });

    const zeroCalls = buildDeviceManifest({
      deviceId: "bbbbbbbbbbbbbbbb",
      displayName: 42,
      snapshots: [{ month: "2026-11", days: { "2026-11-28": {} } }],
    });
    assert.equal(zeroCalls.displayName, "bbbbbbbbbbbbbbbb");
    assert.equal(zeroCalls.months["2026-11"].calls, 0);

    const sorted = aggregateDevices({
      devices: [
        // Remote first so the comparator sees a local device on the right.
        { deviceId: "remote-z", displayName: "Zulu", isLocal: false, months: [] },
        {
          deviceId: "local",
          displayName: "Local",
          isLocal: true,
          months: [{
            month: "2026-11",
            days: { "2026-11-28": { calls: 1, input: 1, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 } },
          }],
        },
        // Equal totals and equal cost across non-local devices forces the name tiebreak.
        {
          deviceId: "remote-a",
          displayName: "Alpha",
          months: [{
            month: "2026-11",
            days: { "2026-11-28": { calls: 1, input: 10, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 } },
          }],
        },
        {
          deviceId: "remote-b",
          displayName: "Beta",
          months: [{
            month: "2026-11",
            days: { "2026-11-28": { calls: 1, input: 10, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 } },
          }],
        },
      ],
      range: "all",
      todayDay: "2026-11-28",
    });
    assert.deepEqual(sorted.devices.map((d) => d.displayName), ["Local", "Alpha", "Beta", "Zulu"]);
    assert.equal(sorted.devices[0].status, "ok");
    assert.equal(sorted.devices[1].status, "ok");
  });

  it("rejects unformattable timestamps when the runtime cannot produce calendar parts", () => {
    const RealDateTimeFormat = Intl.DateTimeFormat;
    // Failpoint: a formatter that omits year/month/day parts must be rejected
    // instead of producing an invalid ledger key.
    Intl.DateTimeFormat = class {
      formatToParts() {
        return [];
      }
    };
    try {
      assert.throws(() => formatLocalDateParts("2026-11-28T00:00:00Z", "UTC"), {
        code: "INVALID_TIMESTAMP",
      });
    } finally {
      Intl.DateTimeFormat = RealDateTimeFormat;
    }
  });

  it("resolves dashboard range bounds and rejects invalid days and ranges", () => {
    assert.deepEqual(getDateRangeBounds("all", "not-a-day"), { startDay: null, endDay: null });
    assert.deepEqual(getDateRangeBounds("today", "2026-11-28"), {
      startDay: "2026-11-28",
      endDay: "2026-11-28",
    });
    assert.deepEqual(getDateRangeBounds("7d", "2026-11-28"), {
      startDay: "2026-11-22",
      endDay: "2026-11-28",
    });
    assert.deepEqual(getDateRangeBounds("30d", "2026-11-28"), {
      startDay: "2026-10-30",
      endDay: "2026-11-28",
    });
    assert.throws(() => getDateRangeBounds("7d", "2026-02-31"), { code: "INVALID_DAY" });
    assert.throws(() => getDateRangeBounds("90d", "2026-11-28"), { code: "INVALID_RANGE" });

    // Failpoint: a broken calendar implementation makes the second date check
    // inside shiftCalendarDay fail, exercising its defensive INVALID_DAY guard.
    const RealDate = Date;
    let utcCalls = 0;
    class FlakyUtcDate extends RealDate {
      static UTC(...args) {
        utcCalls += 1;
        return utcCalls === 2 ? Number.NaN : RealDate.UTC(...args);
      }
    }
    globalThis.Date = FlakyUtcDate;
    try {
      assert.throws(() => getDateRangeBounds("7d", "2026-11-28"), { code: "INVALID_DAY" });
    } finally {
      globalThis.Date = RealDate;
    }
  });
});
