import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  accumulateLocalActivityRows,
  aggregateDevices,
  AggregatorError,
  buildDeviceManifest,
  buildHourlyTrendPoints,
  buildMonthlySnapshot,
  compareUsage,
  computeCacheHitRatio,
  computeMonthContentHash,
  computeMonthHoursHash,
  createEmptyActivityMatrix,
  createFeedRowNormalizer,
  formatLocalDateParts,
  formatLocalHourParts,
  getDateRangeBounds,
  isErrorRow,
  isoWeekday,
  isValidCalendarDay,
  isValidCalendarMonth,
  isValidUtcHourKey,
  normalizeFeedRow,
  toUtcHourKey,
} from "../src/aggregator.mjs";

describe("aggregator", () => {
  describe("dashboard comparisons", () => {
    function today(hours, timeZone = "UTC", extra = [], deviceFilter = "all") {
      const devices = [{ deviceId: "remote", months: [{ hours }] }, ...extra];
      const summary = (todayDay) => aggregateDevices({ devices, deviceFilter, range: "today", todayDay, timeZone });
      return compareUsage(summary("2026-03-03"), summary("2026-03-02"), 10);
    }

    it("does not establish a morning baseline from later calls or excluded forwards", () => {
      const hours = { "2026-03-03T08": { calls: 1 } };
      assert.equal(today({ ...hours, "2026-03-02T10": { calls: 1 } }).unavailable, true);
      assert.equal(today({ ...hours, "2026-03-02T08": { excludedForwarded: 1 } }).unavailable, true);
      const zero = today({ "2026-03-02T09": { calls: 1 } });
      assert.equal(zero.previous.totalTokens, 0);
      assert.equal(zero.previous.cacheHitRatio, null);
      assert.equal(zero.current.calls, 0);
    });

    it("rejects selected remote usage crossing either completed-hour boundary only", () => {
      const hours = { "2026-03-02T03": { calls: 1 }, "2026-03-03T03": { calls: 2 } };
      const zone = "Asia/Kolkata";
      // 04 UTC covers 09:30–10:30, and 18 UTC covers 23:30–00:30.
      for (const key of ["2026-03-02T04", "2026-03-03T04", "2026-03-01T18", "2026-03-02T18"]) {
        assert.equal(today({ ...hours, [key]: { calls: 1 } }, zone).unavailable, true, key);
      }
      const other = { deviceId: "other", months: [{ hours: { "2026-03-02T04": { calls: 1 } } }] };
      assert.equal(today(hours, zone, [other], "remote").current.calls, 2);
      assert.equal(today({ ...hours, "2026-03-03T04": { excludedForwarded: 1 } }, zone).previous.calls, 1);
      assert.equal(today({ ...hours, "2026-03-03T05": { calls: 1 } }, zone).current.calls, 2);
    });

    for (const [range, start, end, next] of [
      ["7d", "2026-03-18", "2026-03-24", "2026-03-25"],
      ["30d", "2026-01-31", "2026-03-01", "2026-03-02"],
    ]) {
      it("compares adjacent " + range + " windows within the selected device", () => {
        const days = {
          "2026-01-30": { calls: 99 }, [start]: { calls: 1, input: 10 },
          [end]: { calls: 2, input: 20 }, [next]: { calls: 4, input: 40 },
          "2026-03-31": { calls: 8, input: 80 }, "2026-04-01": { calls: 99 },
        };
        const devices = [
          { deviceId: "a", months: [{ days }] },
          { deviceId: "b", months: [{ days: { [next]: { calls: 100 } } }] },
        ];
        const compare = (deviceFilter) => {
          const summary = (todayDay) => aggregateDevices({ devices, deviceFilter, range, todayDay });
          return compareUsage(summary("2026-03-31"), summary(end), 0);
        };
        const result = compare("a");
        assert.equal(result.startDay, start);
        assert.equal(result.endDay, end);
        assert.equal(result.previous.calls, 3);
        assert.equal(result.current.calls, 12);
        assert.equal(result.previous.totalTokens, 30);
        assert.equal(result.current.totalTokens, 120);
        assert.equal(compare("all").unavailable, true);
        assert.equal(compare("b").unavailable, true);
      });
    }
  });

  it("reuses a feed normalizer across rows without sharing reporting zones between batches", () => {
    const normalizeUtc = createFeedRowNormalizer({ timeZone: "UTC" });
    const normalizeLosAngeles = createFeedRowNormalizer({ timeZone: "America/Los_Angeles" });
    const first = { id: "first", t: "2026-12-01T04:30:00Z" };
    const second = { id: "second", t: "2026-12-01T08:30:00Z" };

    assert.equal(normalizeLosAngeles(first).month, "2026-11");
    assert.equal(normalizeUtc(first).day, "2026-12-01");
    assert.equal(normalizeLosAngeles(second).day, "2026-12-01");
    assert.deepEqual(normalizeLosAngeles(second), normalizeFeedRow(second, { timeZone: "America/Los_Angeles" }));
  });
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
    assert.deepEqual(summary7d.trend.points[0].models, []);
    assert.deepEqual(summary7d.trend.points[3].models, [{ name: "gpt-5", totalTokens: 1150, calls: 1, cost: 0.25 }]);
    assert.deepEqual(
      summary7d.trend.points.at(-1).models.map(({ totalTokens }) => totalTokens),
      [1150],
    );
    assert.equal(summary7d.daily.at(-1).models, undefined);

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
    assert.deepEqual(filtered.trend.points.at(-1).models, []);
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
      rows: [{ ...baseRow, id: "other", t: "2026-10-15T00:00:00.000Z", day: "2026-10-15", month: "2026-10" }],
    });
    assert.equal(Object.keys(other.snapshot.days).length, 0);
    assert.equal(Object.keys(other.snapshot.hours).length, 0);

    const otherNoHours = buildMonthlySnapshot({
      deviceId: "aaaaaaaaaaaaaaaa",
      month: "2026-11",
      rows: [{ ...baseRow, id: "other_no_h", month: "2026-10" }],
      includeHours: false,
    });
    assert.equal(Object.keys(otherNoHours.snapshot.days).length, 0);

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
      assert.throws(() => formatLocalHourParts("2026-11-28T00:00:00Z", "UTC"), {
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

  it("buckets local rows into civil Today hours with gaps and a reconciling daily-only remainder", () => {
    const rows = [
      normalizeFeedRow({
        id: "hour_1a",
        provider: "openai",
        model: "gpt-5",
        t: "2026-11-28T01:10:00Z",
        in: 100,
        out: 50,
        cache_read: 20,
        cache_write: 10,
        cost: 0.05,
        status: 200,
      }, { timeZone: "UTC" }),
      normalizeFeedRow({
        id: "hour_1b",
        provider: "anthropic",
        model: "claude",
        t: "2026-11-28T01:50:00Z",
        in: 10,
        out: 5,
        cost: 0.01,
        status: 500,
      }, { timeZone: "UTC" }),
      normalizeFeedRow({
        id: "hour_forwarded",
        t: "2026-11-28T05:00:00Z",
        in: 999,
        out: 999,
        via: "another-node",
        status: 200,
      }, { timeZone: "UTC" }),
      normalizeFeedRow({
        id: "hour_23",
        t: "2026-11-28T23:30:00Z",
        in: 7,
        out: 3,
        cost: 0.001,
        status: 200,
      }, { timeZone: "UTC" }),
      // Authoritative feed day disagrees with the calculated local date.
      normalizeFeedRow({
        id: "hour_disagrees",
        t: "2026-11-29T00:30:00Z",
        day: "2026-11-28",
        in: 11,
        out: 2,
        cost: 0.002,
        status: 200,
      }, { timeZone: "UTC" }),
    ];
    const { snapshot } = buildMonthlySnapshot({
      deviceId: "aaaaaaaaaaaaaaaa",
      month: "2026-11",
      rows,
      updatedAt: "2026-11-28T23:59:00.000Z",
    });

    const points = buildHourlyTrendPoints(rows, { day: "2026-11-28", timeZone: "UTC" });
    assert.equal(points.length, 24);
    assert.equal(points[0].label, "00:00");
    assert.equal(points[1].calls, 2);
    assert.equal(points[1].errors, 1);
    assert.equal(points[1].input, 110);
    assert.equal(points[1].output, 55);
    assert.equal(points[1].cacheRead, 20);
    assert.equal(points[1].cacheWrite, 10);
    assert.equal(points[1].totalTokens, 195);
    assert.deepEqual(points[1].models, [
      { name: "gpt-5", totalTokens: 180, calls: 1, cost: 0.05 },
      { name: "claude", totalTokens: 15, calls: 1, cost: 0.01 },
    ]);
    assert.deepEqual(points[0].models, []);
    assert.deepEqual(points[5].models, []);
    assert.equal(points[1].cost, 0.06);
    assert.equal(points[2].totalTokens, 0, "a missing hour must remain a distinct zero slot");
    assert.equal(points[5].calls, 0, "forwarded rows are filtered from hourly buckets");
    assert.equal(points[23].calls, 1);

    const unfiltered = buildHourlyTrendPoints(rows, {
      day: "2026-11-28",
      timeZone: "UTC",
      filterForwarded: false,
    });
    assert.equal(unfiltered[5].calls, 1);

    // Authoritative feed day wins: the row stays on 11-28 and is never
    // silently re-attributed to its calculated local date.
    const nextDay = buildHourlyTrendPoints(rows, { day: "2026-11-29", timeZone: "UTC" });
    assert.equal(nextDay.reduce((sum, point) => sum + point.calls, 0), 0);

    const summary = aggregateDevices({
      devices: [{
        deviceId: "aaaaaaaaaaaaaaaa",
        displayName: "Local",
        isLocal: true,
        status: "ok",
        months: [snapshot],
        hourRows: rows,
      }],
      range: "today",
      todayDay: "2026-11-28",
      timeZone: "UTC",
    });

    assert.equal(summary.trend.bucket, "hour");
    assert.equal(summary.trend.availability, "ok");
    assert.equal(summary.trend.points.length, 24);
    assert.equal(summary.trend.dailyOnly.calls, 1);
    assert.equal(summary.trend.dailyOnly.totalTokens, 13);

    const hourlyTokens = summary.trend.points.reduce((sum, point) => sum + point.totalTokens, 0);
    assert.equal(hourlyTokens + summary.trend.dailyOnly.totalTokens, summary.totals.totalTokens);
    assert.equal(summary.trend.points.reduce((sum, point) => sum + point.calls, 0), 3);
    assert.equal(summary.trend.dailyOnly.calls, 1);
    assert.equal(summary.daily[0].calls, 4);
  });

  it("combines repeated DST hours and keeps fixed slots across spring-forward gaps", () => {
    const repeated = [
      normalizeFeedRow({
        id: "fall_a",
        provider: "openai",
        model: "gpt-5",
        t: "2026-11-01T05:30:00Z",
        in: 10,
        out: 1,
        status: 200,
      }, { timeZone: "America/New_York" }),
      normalizeFeedRow({
        id: "fall_b",
        provider: "relay",
        model: "gpt-5",
        t: "2026-11-01T06:30:00Z",
        in: 20,
        out: 2,
        status: 200,
      }, { timeZone: "America/New_York" }),
    ];
    assert.equal(formatLocalHourParts(repeated[0].t, "America/New_York").hour, 1);
    assert.equal(formatLocalHourParts(repeated[1].t, "America/New_York").hour, 1);

    const fallBack = buildHourlyTrendPoints(repeated, { day: "2026-11-01", timeZone: "America/New_York" });
    assert.equal(fallBack.length, 24);
    assert.equal(fallBack[1].calls, 2);
    assert.equal(fallBack[1].totalTokens, 33);
    assert.deepEqual(fallBack[1].models, [{ name: "gpt-5", totalTokens: 33, calls: 2, cost: 0 }]);

    const springRow = normalizeFeedRow({
      id: "spring_a",
      t: "2026-03-08T07:30:00Z",
      in: 5,
      out: 5,
      status: 200,
    }, { timeZone: "America/New_York" });
    assert.equal(formatLocalHourParts(springRow.t, "America/New_York").hour, 3);
    const springForward = buildHourlyTrendPoints([springRow], {
      day: "2026-03-08",
      timeZone: "America/New_York",
    });
    assert.equal(springForward.length, 24);
    assert.equal(springForward[2].totalTokens, 0, "the nonexistent 02:00 slot stays empty");
    assert.equal(springForward[3].totalTokens, 10);

    // Australia/Lord_Howe shifts by 30 minutes: 02:30-02:59 exists while
    // 02:00-02:29 does not. A fixed name-based hour slot must keep that use.
    const lordHoweRow = normalizeFeedRow({
      id: "lord_howe_2",
      t: "2026-10-03T15:45:00Z",
      in: 10,
      out: 0,
      status: 200,
    }, { timeZone: "Australia/Lord_Howe" });
    assert.equal(lordHoweRow.day, "2026-10-04");
    assert.equal(formatLocalHourParts(lordHoweRow.t, "Australia/Lord_Howe").hour, 2);
    const halfHourDst = buildHourlyTrendPoints([lordHoweRow], {
      day: "2026-10-04",
      timeZone: "Australia/Lord_Howe",
    });
    assert.equal(halfHourDst.length, 24);
    assert.equal(halfHourDst[2].calls, 1);
    assert.equal(halfHourDst[2].totalTokens, 10);

    assert.throws(() => formatLocalHourParts("not-a-timestamp", "UTC"), { code: "INVALID_TIMESTAMP" });
    assert.throws(() => buildHourlyTrendPoints([], { day: "2026-02-31" }), { code: "INVALID_DAY" });
  });

  it("handles a very large out-of-range hourly dataset without variadic stack limits", () => {
    const outOfRange = {
      id: "bulk",
      t: "2026-11-27T12:00:00Z",
      day: "2026-11-27",
      month: "2026-11",
      in: 1,
      out: 1,
      cacheRead: 0,
      cacheWrite: 0,
      cost: 0.001,
      status: 200,
      canceled: false,
      via: "",
    };
    const hourRows = Array.from({ length: 200_000 }, () => outOfRange);
    const device = {
      deviceId: "aaaaaaaaaaaaaaaa",
      displayName: "Local",
      isLocal: true,
      status: "ok",
      months: [],
      hourRows,
    };

    const today = aggregateDevices({
      devices: [device],
      range: "today",
      todayDay: "2026-11-28",
      timeZone: "UTC",
    });
    assert.equal(today.trend.points.length, 24);
    assert.equal(today.trend.points.every((point) => point.totalTokens === 0), true);
    assert.equal(today.totals.totalTokens, 0);

    const week = aggregateDevices({
      devices: [device],
      range: "7d",
      todayDay: "2026-11-28",
      timeZone: "UTC",
    });
    assert.equal(week.trend.points.length, 7);
    assert.equal(week.totals.totalTokens, 0);
  });

  it("seeds consecutive 7/30-day slots across month and year boundaries and keeps All sparse", () => {
    const { snapshot } = buildMonthlySnapshot({
      deviceId: "aaaaaaaaaaaaaaaa",
      month: "2026-12",
      rows: [
        normalizeFeedRow({
          id: "dec_31",
          t: "2026-12-31T10:00:00Z",
          in: 10,
          out: 5,
          cost: 0.01,
          status: 200,
        }, { timeZone: "UTC" }),
      ],
    });
    const { snapshot: janSnapshot } = buildMonthlySnapshot({
      deviceId: "aaaaaaaaaaaaaaaa",
      month: "2027-01",
      rows: [
        normalizeFeedRow({
          id: "jan_02",
          t: "2027-01-02T10:00:00Z",
          provider: "gateway/us",
          model: "vendor/model",
          in: 12,
          out: 6,
          cost: 0.01,
          status: 200,
        }, { timeZone: "UTC" }),
        normalizeFeedRow({
          id: "jan_02_relay",
          t: "2027-01-02T13:00:00Z",
          provider: "relay",
          model: "vendor/model",
          in: 8,
          out: 4,
          cost: 0.01,
          status: 200,
        }, { timeZone: "UTC" }),
      ],
    });

    const devices = [{
      deviceId: "aaaaaaaaaaaaaaaa",
      displayName: "Local",
      isLocal: true,
      status: "ok",
      months: [snapshot, janSnapshot],
      hourRows: [],
    }];

    const seven = aggregateDevices({ devices, range: "7d", todayDay: "2027-01-02", timeZone: "UTC" });
    assert.equal(seven.trend.points.length, 7);
    assert.deepEqual(
      seven.trend.points.map((point) => point.day),
      [
        "2026-12-27",
        "2026-12-28",
        "2026-12-29",
        "2026-12-30",
        "2026-12-31",
        "2027-01-01",
        "2027-01-02",
      ],
    );
    assert.equal(seven.trend.points[4].totalTokens, 15);
    assert.equal(seven.trend.points[5].totalTokens, 0);
    assert.equal(seven.trend.points[6].totalTokens, 30);
    assert.equal(seven.trend.points[0].label, "12-27");
    assert.equal(seven.trend.dailyOnly, null);

    const thirty = aggregateDevices({ devices, range: "30d", todayDay: "2027-01-02", timeZone: "UTC" });
    assert.equal(thirty.trend.points.length, 30);
    const expectedModels = [{ name: "vendor/model", totalTokens: 30, calls: 2, cost: 0.02 }];
    assert.deepEqual(seven.trend.points.at(-1).models, expectedModels);
    assert.deepEqual(thirty.trend.points.at(-1).models, expectedModels);
    assert.deepEqual(thirty.trend.points[0].models, []);
    assert.equal(thirty.trend.points[0].day, "2026-12-04");
    assert.equal(thirty.trend.points[29].day, "2027-01-02");

    const all = aggregateDevices({ devices, range: "all", todayDay: "2027-01-02", timeZone: "UTC" });
    assert.equal(all.trend.bucket, "day");
    assert.deepEqual(all.trend.points.map((point) => point.day), ["2026-12-31", "2027-01-02"]);
    assert.equal(all.trend.points[0].label, "12-31");
    assert.deepEqual(all.trend.points.at(-1).models, expectedModels);
  });

  it("separates verified, partial, unavailable, and truly empty chart selections", () => {
    const localSnapshot = buildMonthlySnapshot({
      deviceId: "1111111111111111",
      month: "2026-11",
      rows: [normalizeFeedRow({
        id: "local_today",
        t: "2026-11-28T09:00:00Z",
        in: 100,
        out: 50,
        cost: 0.05,
        status: 200,
      }, { timeZone: "UTC" })],
    }).snapshot;
    const remoteSnapshot = buildMonthlySnapshot({
      deviceId: "2222222222222222",
      month: "2026-11",
      rows: [normalizeFeedRow({
        id: "remote_today",
        t: "2026-11-28T12:00:00Z",
        in: 30,
        out: 20,
        cost: 0.02,
        status: 200,
      }, { timeZone: "UTC" })],
      includeHours: false,
    }).snapshot;

    const local = {
      deviceId: "1111111111111111",
      displayName: "Local",
      isLocal: true,
      status: "ok",
      months: [localSnapshot],
      hourRows: [normalizeFeedRow({
        id: "local_today",
        t: "2026-11-28T09:00:00Z",
        in: 100,
        out: 50,
        cost: 0.05,
        status: 200,
      }, { timeZone: "UTC" })],
    };
    const remote = {
      deviceId: "2222222222222222",
      displayName: "Remote",
      isLocal: false,
      status: "ok",
      months: [remoteSnapshot],
      verified: true,
    };
    const corruptRemote = {
      deviceId: "3333333333333333",
      displayName: "Corrupt",
      isLocal: false,
      status: "error",
      months: [],
      verified: false,
    };

    const combined = aggregateDevices({
      devices: [local, remote],
      range: "today",
      todayDay: "2026-11-28",
      timeZone: "UTC",
    });
    assert.equal(combined.trend.availability, "ok");
    assert.equal(combined.trend.points.length, 24);
    assert.equal(combined.trend.points[9].totalTokens, 150);
    assert.equal(combined.trend.dailyOnly.calls, 1);
    assert.equal(combined.trend.dailyOnly.totalTokens, 50);
    assert.deepEqual(combined.trend.sources, { verified: 2, stale: 0, unknown: 0 });

    const remoteOnly = aggregateDevices({
      devices: [local, remote],
      range: "today",
      deviceFilter: "2222222222222222",
      todayDay: "2026-11-28",
      timeZone: "UTC",
    });
    assert.equal(remoteOnly.trend.availability, "ok");
    assert.equal(remoteOnly.trend.points.length, 0);
    assert.equal(remoteOnly.trend.dailyOnly.totalTokens, 50);

    const partial = aggregateDevices({
      devices: [local, corruptRemote],
      range: "7d",
      todayDay: "2026-11-28",
      timeZone: "UTC",
    });
    assert.equal(partial.trend.availability, "partial");
    assert.equal(partial.trend.points.length, 7);
    assert.deepEqual(partial.trend.sources, { verified: 1, stale: 0, unknown: 1 });
    assert.equal(partial.totals.totalTokens, 150, "unverified sources never add fabricated values");

    const unavailable = aggregateDevices({
      devices: [corruptRemote],
      range: "today",
      todayDay: "2026-11-28",
      timeZone: "UTC",
    });
    assert.equal(unavailable.trend.availability, "unavailable");
    assert.equal(unavailable.trend.points.length, 0);
    assert.equal(unavailable.trend.dailyOnly, null);
    assert.equal(unavailable.totals.totalTokens, 0);

    const unavailableWeek = aggregateDevices({
      devices: [corruptRemote],
      range: "7d",
      todayDay: "2026-11-28",
      timeZone: "UTC",
    });
    assert.equal(unavailableWeek.trend.availability, "unavailable");
    assert.equal(unavailableWeek.trend.points.length, 0);

    const unavailableAll = aggregateDevices({
      devices: [corruptRemote],
      range: "all",
      todayDay: "2026-11-28",
      timeZone: "UTC",
    });
    assert.equal(unavailableAll.trend.points.length, 0);

    const verifiedEmpty = aggregateDevices({
      devices: [{
        deviceId: "4444444444444444",
        displayName: "Empty",
        isLocal: true,
        status: "empty",
        months: [],
        hourRows: [],
      }],
      range: "today",
      todayDay: "2026-11-28",
      timeZone: "UTC",
    });
    assert.equal(verifiedEmpty.trend.availability, "ok");
    assert.equal(verifiedEmpty.trend.points.length, 24);
    assert.equal(verifiedEmpty.trend.points.every((point) => point.totalTokens === 0), true);
    assert.equal(verifiedEmpty.trend.dailyOnly, null);

    const staleLocal = aggregateDevices({
      devices: [{ ...local, status: "stale" }],
      range: "today",
      todayDay: "2026-11-28",
      timeZone: "UTC",
    });
    assert.equal(staleLocal.trend.availability, "partial");
    assert.equal(staleLocal.trend.points[9].totalTokens, 150);

    const filteredOut = aggregateDevices({
      devices: [local],
      range: "today",
      deviceFilter: "9999999999999999",
      todayDay: "2026-11-28",
      timeZone: "UTC",
    });
    assert.equal(filteredOut.trend.availability, "unavailable");
    assert.equal(filteredOut.trend.points.length, 0);
  });

  it("builds additive UTC hourly snapshots and keeps computeMonthContentHash unchanged", () => {
    assert.equal(isValidUtcHourKey("2026-13-01T00"), false);
    assert.equal(isValidUtcHourKey("2026-12-16T17"), true);
    assert.equal(isValidUtcHourKey("2026-12-16T00"), true);
    assert.equal(isValidUtcHourKey("2026-12-16T23"), true);
    assert.equal(isValidUtcHourKey("2026-12-16T24"), false);
    assert.equal(isValidUtcHourKey("2026-02-31T12"), false);
    assert.equal(isValidUtcHourKey(2026121617), false);

    assert.equal(toUtcHourKey("2026-12-16T17:45:00Z"), "2026-12-16T17");
    assert.equal(toUtcHourKey(new Date("2026-12-16T17:45:00Z")), "2026-12-16T17");
    assert.equal(toUtcHourKey("2026-12-17T01:45:00+08:00"), "2026-12-16T17");
    assert.throws(() => toUtcHourKey(null), { code: "INVALID_TIMESTAMP" });
    assert.throws(() => toUtcHourKey(""), { code: "INVALID_TIMESTAMP" });
    assert.throws(() => toUtcHourKey("not-a-timestamp"), { code: "INVALID_TIMESTAMP" });

    const rows = [
      normalizeFeedRow({
        id: "h_1",
        t: "2026-12-16T17:10:00Z",
        agent: "claude",
        provider: "anthropic",
        model: "claude-sonnet-4",
        in: 100,
        out: 50,
        cache_read: 20,
        cache_write: 10,
        cost: 0.05,
        status: 200,
      }, { timeZone: "UTC" }),
      normalizeFeedRow({
        id: "h_fwd",
        t: "2026-12-16T18:10:00Z",
        agent: "claude",
        provider: "anthropic",
        model: "claude-sonnet-4",
        in: 999,
        out: 999,
        via: "peer",
        status: 200,
      }, { timeZone: "UTC" }),
    ];

    const withHours = buildMonthlySnapshot({
      deviceId: "aaaaaaaaaaaaaaaa",
      month: "2026-12",
      rows,
    });
    const withoutHours = buildMonthlySnapshot({
      deviceId: "aaaaaaaaaaaaaaaa",
      month: "2026-12",
      rows,
      includeHours: false,
    });

    assert.equal(withHours.sha256, withoutHours.sha256);
    assert.equal(computeMonthContentHash(withHours.snapshot), withoutHours.sha256);
    assert.equal(computeMonthHoursHash(withoutHours.snapshot), null);
    assert.equal(withoutHours.hoursSha256, undefined);
    assert.match(withHours.hoursSha256, /^[0-9a-f]{64}$/);
    assert.equal(Object.getPrototypeOf(withHours.snapshot.hours), null);
    assert.deepEqual(Object.keys(withHours.snapshot.hours), ["2026-12-16T17", "2026-12-16T18"]);
    assert.equal(withHours.snapshot.hours["2026-12-16T17"].calls, 1);
    assert.equal(withHours.snapshot.hours["2026-12-16T18"].calls, 0);
    assert.equal(withHours.snapshot.hours["2026-12-16T18"].excludedForwarded, 1);

    // UTC boundary month: hours-only snapshot (days: {}) still appears in manifest.
    const boundarySnap = buildMonthlySnapshot({
      deviceId: "aaaaaaaaaaaaaaaa",
      month: "2026-11",
      rows: [],
      hourRows: [
        normalizeFeedRow({
          id: "b_1",
          t: "2026-11-30T17:00:00Z",
          in: 40,
          out: 10,
          cost: 0.01,
          status: 200,
        }, { timeZone: "Asia/Shanghai" }),
      ],
    }).snapshot;
    assert.deepEqual(Object.keys(boundarySnap.days), []);
    assert.deepEqual(Object.keys(boundarySnap.hours), ["2026-11-30T17"]);

    const manifest = buildDeviceManifest({
      deviceId: "aaaaaaaaaaaaaaaa",
      snapshots: [boundarySnap, withHours.snapshot],
    });
    assert.equal(manifest.months["2026-11"].days, 0);
    assert.equal(manifest.months["2026-11"].calls, 1);
    assert.equal(manifest.months["2026-11"].hoursSha256, computeMonthHoursHash(boundarySnap));
    assert.equal(manifest.months["2026-12"].hoursSha256, withHours.hoursSha256);
    assert.deepEqual(manifest.coverage, { firstDay: "2026-12-16", lastDay: "2026-12-16" });
  });

  it("projects remote UTC hourly buckets across timezones, month boundaries, DST, and half-hour zones", () => {
    // UTC server pushes 2026-12-16T17:00Z, remote laptop pushes 2026-12-16T18:00Z.
    const serverSnap = buildMonthlySnapshot({
      deviceId: "1111111111111111",
      month: "2026-12",
      rows: [normalizeFeedRow({
        id: "srv_1",
        t: "2026-12-16T17:00:00Z",
        agent: "claude",
        provider: "anthropic",
        model: "claude-sonnet-4",
        in: 100,
        out: 20,
        cost: 0.02,
        status: 200,
      }, { timeZone: "UTC" })],
    }).snapshot;
    const laptopSnap = buildMonthlySnapshot({
      deviceId: "2222222222222222",
      month: "2026-12",
      rows: [normalizeFeedRow({
        id: "lap_1",
        t: "2026-12-16T18:00:00Z",
        agent: "codex",
        provider: "openai",
        model: "gpt-5",
        in: 200,
        out: 40,
        cost: 0.04,
        status: 200,
      }, { timeZone: "Asia/Shanghai" })],
    }).snapshot;

    const remoteDevices = [
      { deviceId: "1111111111111111", displayName: "UTC Server", isLocal: false, status: "ok", months: [serverSnap] },
      { deviceId: "2222222222222222", displayName: "Shanghai Laptop", isLocal: false, status: "ok", months: [laptopSnap] },
    ];

    // Viewed in Asia/Shanghai (+08:00): BOTH land on 2026-12-17 at 01:00 and 02:00.
    const shanghaiToday = aggregateDevices({
      devices: remoteDevices,
      range: "today",
      todayDay: "2026-12-17",
      timeZone: "Asia/Shanghai",
    });
    assert.equal(shanghaiToday.totals.totalTokens, 360);
    assert.equal(shanghaiToday.trend.availability, "ok");
    assert.equal(shanghaiToday.trend.points.length, 24);
    assert.equal(shanghaiToday.trend.dailyOnly, null);
    assert.equal(shanghaiToday.trend.points[1].totalTokens, 120);
    assert.deepEqual(shanghaiToday.trend.points[1].models, [{ name: "claude-sonnet-4", totalTokens: 120, calls: 1, cost: 0.02 }]);
    assert.equal(shanghaiToday.trend.points[2].totalTokens, 240);
    assert.deepEqual(shanghaiToday.trend.points[2].models, [{ name: "gpt-5", totalTokens: 240, calls: 1, cost: 0.04 }]);

    // Remote-only selection WITH hours renders a full 24-hour chart.
    const remoteOnlyToday = aggregateDevices({
      devices: remoteDevices,
      range: "today",
      deviceFilter: "1111111111111111",
      todayDay: "2026-12-17",
      timeZone: "Asia/Shanghai",
    });
    assert.equal(remoteOnlyToday.trend.points.length, 24);
    assert.equal(remoteOnlyToday.trend.points[1].totalTokens, 120);
    assert.equal(remoteOnlyToday.trend.dailyOnly, null);
    assert.equal(
      remoteOnlyToday.devices.find((d) => d.deviceId === "2222222222222222").totals.totalTokens,
      240,
    );

    // Viewed in UTC: BOTH land on 2026-12-16 at 17:00 and 18:00.
    const utcToday = aggregateDevices({
      devices: remoteDevices,
      range: "today",
      todayDay: "2026-12-16",
      timeZone: "UTC",
    });
    assert.equal(utcToday.totals.totalTokens, 360);
    assert.equal(utcToday.trend.points[17].totalTokens, 120);
    assert.equal(utcToday.trend.points[18].totalTokens, 240);
    assert.equal(utcToday.trend.dailyOnly, null);

    // Month boundary: 2026-11-30T17:00:00Z stored in 2026-11.json hours, viewed in Asia/Shanghai -> 2026-12-01 01:00.
    const boundaryNov = buildMonthlySnapshot({
      deviceId: "3333333333333333",
      month: "2026-11",
      rows: [],
      hourRows: [normalizeFeedRow({
        id: "bnd_1",
        t: "2026-11-30T17:00:00Z",
        provider: "openai",
        model: "gpt-5",
        in: 80,
        out: 20,
        cost: 0.01,
        status: 200,
      }, { timeZone: "Asia/Shanghai" })],
    }).snapshot;
    const boundaryToday = aggregateDevices({
      devices: [{ deviceId: "3333333333333333", isLocal: false, months: [boundaryNov] }],
      range: "today",
      todayDay: "2026-12-01",
      timeZone: "Asia/Shanghai",
    });
    assert.equal(boundaryToday.totals.totalTokens, 100);
    assert.equal(boundaryToday.trend.points[1].totalTokens, 100);
    assert.deepEqual(boundaryToday.devices[0].coverage, { firstDay: "2026-12-01", lastDay: "2026-12-01" });

    const boundaryWeek = aggregateDevices({
      devices: [{ deviceId: "3333333333333333", isLocal: false, months: [boundaryNov] }],
      range: "7d",
      todayDay: "2026-12-01",
      timeZone: "Asia/Shanghai",
    });
    assert.equal(boundaryWeek.trend.points[6].day, "2026-12-01");
    assert.equal(boundaryWeek.trend.points[6].totalTokens, 100);

    // DST fall-back, spring-forward, and half-hour zone (Australia/Lord_Howe).
    const nyFallBack = buildMonthlySnapshot({
      deviceId: "4444444444444444",
      month: "2026-11",
      rows: [
        normalizeFeedRow({ id: "ny_f1", t: "2026-11-01T05:15:00Z", in: 10, out: 1, status: 200 }, { timeZone: "UTC" }),
        normalizeFeedRow({ id: "ny_f2", t: "2026-11-01T06:15:00Z", in: 20, out: 2, status: 200 }, { timeZone: "UTC" }),
      ],
    }).snapshot;
    const nyFallSummary = aggregateDevices({
      devices: [{ deviceId: "4444444444444444", isLocal: false, months: [nyFallBack] }],
      range: "today",
      todayDay: "2026-11-01",
      timeZone: "America/New_York",
    });
    assert.equal(nyFallSummary.trend.points[1].calls, 2);
    assert.equal(nyFallSummary.trend.points[1].totalTokens, 33);

    const nySpring = buildMonthlySnapshot({
      deviceId: "4444444444444444",
      month: "2026-03",
      rows: [
        normalizeFeedRow({ id: "ny_s1", t: "2026-03-08T06:30:00Z", in: 5, out: 5, status: 200 }, { timeZone: "UTC" }),
        normalizeFeedRow({ id: "ny_s2", t: "2026-03-08T07:30:00Z", in: 8, out: 2, status: 200 }, { timeZone: "UTC" }),
      ],
    }).snapshot;
    const nySpringSummary = aggregateDevices({
      devices: [{ deviceId: "4444444444444444", isLocal: false, months: [nySpring] }],
      range: "today",
      todayDay: "2026-03-08",
      timeZone: "America/New_York",
    });
    assert.equal(nySpringSummary.trend.points[1].totalTokens, 10);
    assert.equal(nySpringSummary.trend.points[2].totalTokens, 0);
    assert.equal(nySpringSummary.trend.points[3].totalTokens, 10);

    const lhSnap = buildMonthlySnapshot({
      deviceId: "5555555555555555",
      month: "2026-10",
      rows: [
        normalizeFeedRow({ id: "lh_1", t: "2026-10-03T13:15:00Z", in: 10, out: 5, status: 200 }, { timeZone: "UTC" }),
        normalizeFeedRow({ id: "lh_2", t: "2026-10-03T14:15:00Z", in: 20, out: 5, status: 200 }, { timeZone: "UTC" }),
      ],
    }).snapshot;
    const lhSummary = aggregateDevices({
      devices: [{ deviceId: "5555555555555555", isLocal: false, months: [lhSnap] }],
      range: "today",
      todayDay: "2026-10-04",
      timeZone: "Australia/Lord_Howe",
    });
    assert.equal(lhSummary.trend.points[0].totalTokens, 25);
    assert.equal(lhSummary.devices[0].coverage.firstDay, "2026-10-03");
    assert.equal(lhSummary.devices[0].coverage.lastDay, "2026-10-04");

    // Sparse/malformed remote hours entries are skipped safely without crashing.
    const sparseRemote = aggregateDevices({
      devices: [{
        deviceId: "6666666666666666",
        isLocal: false,
        months: [{
          month: "2026-12",
          days: {},
          hours: {
            "bad-hour": { calls: 99 },
            "2026-12-17T00": null,
            "2026-12-17T01": { calls: 0, excludedForwarded: 2 },
            "2026-12-17T02": { calls: 1, input: 10, output: 5 },
          },
        }],
      }],
      range: "today",
      todayDay: "2026-12-17",
      timeZone: "UTC",
    });
    assert.equal(sparseRemote.totals.calls, 1);
    assert.equal(sparseRemote.totals.excludedForwarded, 2);
    assert.equal(sparseRemote.trend.points[2].totalTokens, 15);

    // Exercise leap-year calendar validation, cross-month single-pass forwarding,
    // and bounded timezone projection cache eviction across >16 zones.
    assert.equal(isValidCalendarDay("2024-02-29"), true);
    assert.equal(isValidCalendarDay("2026-02-29"), false);
    assert.equal(isValidCalendarDay("2026-00-10"), false);
    const crossSinglePass = buildMonthlySnapshot({
      deviceId: "7777777777777777",
      month: "2026-12",
      rows: [
        normalizeFeedRow({
          id: "c_day_only_fwd",
          t: "2026-11-30T17:00:00Z",
          via: "peer",
          status: 200,
        }, { timeZone: "Asia/Shanghai" }),
        normalizeFeedRow({
          id: "c_hour_only_fwd",
          t: "2026-12-31T20:00:00Z",
          via: "peer",
          status: 200,
        }, { timeZone: "Asia/Shanghai" }),
        normalizeFeedRow({
          id: "c_hour_only_ok",
          t: "2026-12-31T21:00:00Z",
          in: 12,
          out: 8,
          status: 200,
        }, { timeZone: "Asia/Shanghai" }),
      ],
    }).snapshot;
    assert.equal(crossSinglePass.days["2026-12-01"].excludedForwarded, 1);
    assert.equal(crossSinglePass.hours["2026-12-31T20"].excludedForwarded, 1);
    assert.equal(crossSinglePass.hours["2026-12-31T21"].input, 12);

    const zones = [
      "America/New_York", "America/Chicago", "America/Denver", "America/Los_Angeles",
      "Europe/London", "Europe/Paris", "Europe/Berlin", "Europe/Moscow",
      "Asia/Dubai", "Asia/Kolkata", "Asia/Bangkok", "Asia/Tokyo",
      "Asia/Seoul", "Australia/Sydney", "Pacific/Auckland", "America/Sao_Paulo",
      "Africa/Johannesburg",
    ];
    for (const tz of zones) {
      const res = aggregateDevices({
        devices: [{ deviceId: "1111111111111111", isLocal: false, months: [serverSnap] }],
        range: "today",
        todayDay: "2026-12-16",
        timeZone: tz,
      });
      assert.equal(res.trend.points.length, 24);
    }

    // Exercise per-zone hour-projection cache eviction (>4096 distinct UTC hour keys).
    const manyHours = Object.create(null);
    for (let i = 0; i < 4100; i += 1) {
      const dt = new Date(Date.UTC(2026, 0, 1, i));
      const key = dt.toISOString().slice(0, 13);
      manyHours[key] = { calls: 1, input: 1, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };
    }
    const manyRes = aggregateDevices({
      devices: [{ deviceId: "8888888888888888", isLocal: false, months: [{ month: "2026-01", days: {}, hours: manyHours }] }],
      range: "all",
      todayDay: "2026-12-31",
      timeZone: "Asia/Shanghai",
    });
    assert.equal(manyRes.totals.calls, 4100);
  });

  describe("activity analysis", () => {
    it("computes ISO weekdays and accumulates local rows without spreading day-disagreeing rows into hours", () => {
      // 2026-11-23 is Monday (0), 2026-11-29 is Sunday (6).
      assert.equal(isoWeekday("2026-11-23"), 0);
      assert.equal(isoWeekday("2026-11-29"), 6);

      const rows = [
        null,
        { id: "fwd", t: "2026-11-23T14:15:00Z", day: "2026-11-23", in: 100, out: 50, cost: 0.1, via: "peer" },
        { id: "early", t: "2026-11-20T10:00:00Z", day: "2026-11-20", in: 10, out: 5, cost: 0.01, via: "" },
        { id: "late", t: "2026-11-30T10:00:00Z", day: "2026-11-30", in: 10, out: 5, cost: 0.01, via: "" },
        { id: "ok", t: "2026-11-23T14:30:00Z", day: "2026-11-23", in: 100, out: 40, cacheRead: 10, cacheWrite: 5, cost: 0.05, via: "" },
        // Authoritative day disagrees with UTC timestamp date -> routed to dailyOnly, never spread.
        { id: "mismatch", t: "2026-11-24T01:00:00Z", day: "2026-11-23", in: 20, out: 10, cost: 0.02, via: "" },
        { id: "zeros", t: "2026-11-24T09:00:00Z", day: "2026-11-24", via: "" },
      ];
      const acc = accumulateLocalActivityRows(rows, {
        bounds: { startDay: "2026-11-23", endDay: "2026-11-29" },
        timeZone: "UTC",
        filterForwarded: true,
      });
      assert.equal(acc.matrix[0][14].calls, 1);
      assert.equal(acc.matrix[0][14].totalTokens, 155);
      assert.equal(acc.matrix[0][14].cost, 0.05);
      assert.equal(acc.matrix[1][9].calls, 1);
      assert.equal(acc.matrix[1][9].totalTokens, 0);
      assert.equal(acc.dailyOnly.calls, 1);
      assert.equal(acc.dailyOnly.totalTokens, 30);
      assert.equal(acc.hourlyDays.has("2026-11-23"), true);
      assert.equal(acc.dailyOnlyDays.has("2026-11-23"), true);

      // Default options path
      const emptyAcc = accumulateLocalActivityRows([]);
      assert.equal(emptyAcc.matrix.length, 7);
      assert.equal(emptyAcc.matrix[0].length, 24);
    });

    it("mixes hourly and legacy daily-only history without spreading daily totals into hourly cells", () => {
      const localRows = [
        normalizeFeedRow({
          id: "loc_1",
          t: "2026-11-25T14:10:00Z",
          in: 200,
          out: 100,
          cost: 0.1,
          status: 200,
        }, { timeZone: "UTC" }),
      ];
      const localSnap = buildMonthlySnapshot({
        deviceId: "1111111111111111",
        month: "2026-11",
        rows: localRows,
        includeHours: false,
      }).snapshot;
      const remoteHourlySnap = buildMonthlySnapshot({
        deviceId: "2222222222222222",
        month: "2026-11",
        rows: [normalizeFeedRow({
          id: "rem_h",
          t: "2026-11-26T08:00:00Z",
          in: 300,
          out: 50,
          cost: 0.2,
          status: 200,
        }, { timeZone: "UTC" })],
        includeHours: true,
      }).snapshot;
      const legacyRemoteSnap = buildMonthlySnapshot({
        deviceId: "3333333333333333",
        month: "2026-11",
        rows: [normalizeFeedRow({
          id: "rem_d",
          t: "2026-11-27T11:00:00Z",
          in: 500,
          out: 100,
          cost: 0.3,
          status: 200,
        }, { timeZone: "UTC" })],
        includeHours: false,
      }).snapshot;

      const devices = [
        {
          deviceId: "1111111111111111",
          displayName: "Local",
          isLocal: true,
          status: "ok",
          months: [localSnap],
          hourRows: localRows,
        },
        {
          deviceId: "2222222222222222",
          displayName: "RemoteHourly",
          isLocal: false,
          status: "ok",
          months: [remoteHourlySnap],
        },
        {
          deviceId: "3333333333333333",
          displayName: "LegacyRemote",
          isLocal: false,
          status: "ok",
          months: [legacyRemoteSnap],
        },
      ];

      const mixed = aggregateDevices({
        devices,
        range: "7d",
        todayDay: "2026-11-28",
        timeZone: "UTC",
        includeActivity: true,
      });
      assert.equal(mixed.activity.weekStartsOn, "monday");
      assert.equal(mixed.activity.availability, "ok");
      assert.equal(mixed.activity.hourly.availability, "partial");
      // 2026-11-25 is Wednesday (2), hour 14
      assert.equal(mixed.activity.hourly.matrix[2][14].totalTokens, 300);
      // 2026-11-26 is Thursday (3), hour 8
      assert.equal(mixed.activity.hourly.matrix[3][8].totalTokens, 350);
      // 2026-11-27 (Friday=4) legacy daily-only MUST NOT appear in hourly matrix
      assert.equal(mixed.activity.hourly.matrix[4][11].calls, 0);
      assert.equal(mixed.activity.hourly.dailyOnly.calls, 1);
      assert.equal(mixed.activity.hourly.dailyOnly.totalTokens, 600);
      // Legacy daily-only DOES appear in calendar with hasDailyOnly=true
      const fri = mixed.activity.calendar.days.find((d) => d.day === "2026-11-27");
      assert.equal(fri.calls, 1);
      assert.equal(fri.totalTokens, 600);
      assert.equal(fri.hasDailyOnly, true);
      assert.equal(fri.hasHourly, false);
      assert.equal(fri.missing, false);
      assert.equal(mixed.activity.stats.activeDays, 3);
      assert.equal(mixed.activity.stats.avgCallsPerActiveDay, 1);

      // Selecting only the legacy remote device marks hourly unavailable while keeping calendar
      const legacyOnly = aggregateDevices({
        devices,
        range: "7d",
        deviceFilter: "3333333333333333",
        todayDay: "2026-11-28",
        timeZone: "UTC",
        includeActivity: true,
      });
      assert.equal(legacyOnly.activity.availability, "ok");
      assert.equal(legacyOnly.activity.hourly.availability, "unavailable");
      assert.equal(legacyOnly.activity.calendar.days.find((d) => d.day === "2026-11-27").totalTokens, 600);

      // Today range covers only 1 weekday (2026-11-28 is Saturday=5)
      const todayRes = aggregateDevices({
        devices: [devices[0]],
        range: "today",
        todayDay: "2026-11-28",
        timeZone: "UTC",
        includeActivity: true,
      });
      assert.equal(todayRes.activity.hourly.availability, "ok");
      assert.deepEqual(todayRes.activity.hourly.coveredWeekdays, [false, false, false, false, false, true, false]);
      assert.equal(todayRes.activity.stats.activeDays, 0);
      assert.equal(todayRes.activity.stats.avgCallsPerActiveDay, null);
    });

    it("supports pre-aggregated local activityHourly, unavailable selections, and all-range truncation", () => {
      const preMatrix = createEmptyActivityMatrix();
      preMatrix[0][10] = { calls: 2, totalTokens: 500, cost: 0.25 };
      const localWithPre = {
        deviceId: "1111111111111111",
        isLocal: true,
        status: "ok",
        months: [{
          month: "2025-01",
          days: { "2025-01-01": { calls: 1, input: 10, output: 5, cacheRead: 0, cacheWrite: 0, cost: 0.01 } },
        }, {
          month: "2026-12",
          days: { "2026-12-30": { calls: 2, input: 400, output: 100, cacheRead: 0, cacheWrite: 0, cost: 0.25 } },
        }],
        activityHourly: {
          matrix: preMatrix,
          dailyOnly: { calls: 0, totalTokens: 0, cost: 0 },
          hourlyDays: new Set(["2026-12-30"]),
          dailyOnlyDays: new Set(),
        },
      };
      const allTruncated = aggregateDevices({
        devices: [localWithPre],
        range: "all",
        todayDay: "2026-12-25",
        timeZone: "UTC",
        includeActivity: true,
      });
      assert.equal(allTruncated.activity.calendar.truncated, true);
      assert.equal(allTruncated.activity.calendar.days.length, 371);
      assert.equal(allTruncated.activity.calendar.endDay, "2026-12-30");
      assert.equal(allTruncated.activity.stats.activeDays, 2);
      assert.equal(allTruncated.activity.hourly.matrix[0][10].totalTokens, 500);

      // Empty all-range
      const emptyAll = aggregateDevices({
        devices: [{ deviceId: "1111111111111111", isLocal: true, status: "empty", months: [], hourRows: [] }],
        range: "all",
        todayDay: "2026-12-25",
        timeZone: "UTC",
        includeActivity: true,
      });
      assert.equal(emptyAll.activity.calendar.startDay, null);
      assert.equal(emptyAll.activity.calendar.days.length, 0);

      // Unavailable selection marks calendar days as missing
      const unavailable = aggregateDevices({
        devices: [{ deviceId: "1111111111111111", isLocal: true, status: "error", verified: false, months: [] }],
        range: "7d",
        todayDay: "2026-11-28",
        timeZone: "UTC",
        includeActivity: true,
      });
      assert.equal(unavailable.activity.availability, "unavailable");
      assert.equal(unavailable.activity.hourly.availability, "unavailable");
      assert.equal(unavailable.activity.calendar.days.every((d) => d.missing === true), true);
    });
  });
});
