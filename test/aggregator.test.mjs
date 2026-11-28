import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  aggregateDevices,
  AggregatorError,
  buildDeviceManifest,
  buildMonthlySnapshot,
  computeCacheHitRatio,
  computeMonthContentHash,
  isErrorRow,
  isValidCalendarDay,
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
});
