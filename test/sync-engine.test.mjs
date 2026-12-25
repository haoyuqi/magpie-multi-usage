import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { describe, it } from "node:test";
import { buildDeviceManifest, buildMonthlySnapshot, compareUsage, normalizeFeedRow } from "../src/aggregator.mjs";
import { GITHUB_API_BASE_ENV, getConfigPaths, saveConfig, saveGitHubToken } from "../src/config.mjs";
import { GitHubStoreError } from "../src/github-store.mjs";
import {
  buildConfigScopeKey,
  createSyncEngine,
  extractIngestCounts,
  getAutoPullDecision,
  getSharedSyncEngine,
  parseIsoTimestampMs,
  resetSharedSyncEngines,
  resolvePinnedPublishIdentity,
} from "../src/sync-engine.mjs";
import { createFakeGitHubServer } from "./helpers/fake-github.mjs";
import { makeTempDir } from "./helpers/temp-dir.mjs";

async function withTempDir(fn) {
  const dir = await makeTempDir("magpie-multi-usage-sync-");
  try {
    return await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

function seedRemoteDevice(fakeGitHub, repo, { deviceId, displayName, rows, revision = 1, includeHours = true }) {
  const byMonth = new Map();
  for (const row of rows) {
    const normalized = normalizeFeedRow(row, { timeZone: "UTC" });
    if (!byMonth.has(normalized.month)) {
      byMonth.set(normalized.month, []);
    }
    byMonth.get(normalized.month).push(normalized);
  }
  const snapshots = [];
  for (const [month, monthRows] of byMonth.entries()) {
    const { snapshot } = buildMonthlySnapshot({
      deviceId,
      month,
      rows: monthRows,
      revision,
      updatedAt: "2026-11-28T00:00:00.000Z",
      includeHours,
    });
    snapshots.push(snapshot);
    fakeGitHub.seedFile(repo, `devices/${deviceId}/${month}.json`, snapshot);
  }
  const manifest = buildDeviceManifest({
    deviceId,
    displayName,
    revision,
    updatedAt: "2026-11-28T00:00:00.000Z",
    snapshots,
  });
  fakeGitHub.seedFile(repo, `devices/${deviceId}/manifest.json`, manifest);
}

describe("sync-engine", () => {
  it("compares completed hours across months and keeps the current hour in the headline", async () => {
    await withTempDir(async (dataDir) => {
      const rows = ["01-31T08", "01-31T12", "02-01T07", "02-01T10"].map((stamp, i) => ({
        id: "row-" + i, t: "2026-" + stamp + ":00:00Z", input: i * 10, output: 5, seq: i + 1,
      }));
      const gateway = http.createServer((req, res) => {
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ rows, deleted: [], next_cursor: "end", has_more: false }));
      });
      await new Promise((resolve) => gateway.listen(0, "127.0.0.1", resolve));
      try {
        const engine = createSyncEngine({
          dataDir, magpieConfigDir: path.join(dataDir, "magpie"),
          gatewayBaseUrl: "http://127.0.0.1:" + gateway.address().port,
          timeZone: "UTC", now: () => Date.parse("2026-02-01T10:15:00Z"),
        });
        const { summary } = await engine.refresh({ range: "today", push: false, pull: false, compare: true });
        assert.equal(summary.totals.input, 50);
        assert.equal(summary.comparison.current.input, 20);
        assert.equal(summary.comparison.previous.totalTokens, 5);
        assert.equal(summary.comparison.previous.cacheHitRatio, null);
        assert.equal(summary.comparison.endHour, 10);
        assert.equal(summary.comparison.startDay, "2026-01-31");
        const week = await engine.getSummary({ range: "7d", compare: true });
        assert.equal(week.comparison.unavailable, true);
        assert.equal(week.comparison.endDay, "2026-01-25");
        assert.equal((await engine.getSummary({ range: "all", compare: true })).comparison, undefined);
        assert.equal((await engine.getSummary({ range: "today" })).comparison, undefined);
      } finally {
        await new Promise((resolve) => gateway.close(resolve));
      }
    });
  });

  it("suppresses incomplete comparisons and uses calendar totals for multi-day windows", () => {
    const totals = { input: 10, output: 20, cacheRead: 30, cacheWrite: 10, cost: 0.3 };
    const previous = { devices: [], daily: [{}], trend: { availability: "ok" }, totals, bounds: {} };
    const current = { ...previous, range: "30d" };
    assert.equal(compareUsage(current, previous, 0).previous.totalTokens, 70);
    assert.equal(compareUsage(current, previous, 0).endHour, null);
    const recent = {
      ...previous, bounds: { startDay: "2026-01-01" }, deviceFilter: "all",
      devices: [{ deviceId: "new", coverage: { firstDay: "2026-01-12" } }],
    };
    assert.ok(compareUsage(current, recent, 10).unavailable);
    assert.ok(compareUsage(current, { ...recent, deviceFilter: "other" }, 10).previous);
    current.range = "today";
    assert.ok(compareUsage(current, previous, 0).unavailable);
    for (const trend of [{ availability: "partial" }, { availability: "ok", dailyOnly: totals }]) {
      assert.ok(compareUsage({ ...current, trend }, previous, 10).unavailable);
      assert.ok(compareUsage(current, { ...previous, trend }, 10).unavailable);
    }
  });

  it("serializes independent pulls before listing so an older pull cannot prune a restored device", async () => {
    await withTempDir(async (dataDir) => {
      const peer = "2222222222222222";
      const target = { repo: "owner/relay", repoId: 1, branch: "main", prefix: "devices" };
      const firstListed = Promise.withResolvers();
      const releaseFirst = Promise.withResolvers();
      const secondReady = Promise.withResolvers();
      const order = [];
      const makeEngine = (older) => createSyncEngine({
        dataDir,
        magpieConfigDir: path.join(dataDir, "magpie"),
        env: { MAGPIE_MULTI_USAGE_GITHUB_TOKEN: "fixture_token" },
        storeFactory: () => ({
          async listAuthoritativeDeviceIds() {
            order.push(older ? "older" : "newer");
            if (older) {
              firstListed.resolve();
              await releaseFirst.promise;
            }
            return { target, authoritative: true, deviceIds: older ? [] : [peer] };
          },
          async fetchDeviceManifest() {
            return { status: "ok", manifest: buildDeviceManifest({ deviceId: peer }), etag: '"fixture"' };
          },
        }),
      });
      await saveConfig(dataDir, { repo: target.repo });
      const older = makeEngine(true);
      const newer = makeEngine(false);
      const first = older.pullRemote();
      await firstListed.promise;
      const originalLink = fs.link;
      fs.link = async (source, destination) => {
        if (destination === getConfigPaths(dataDir).pullLockFile) {
          secondReady.resolve();
        }
        return originalLink(source, destination);
      };
      const second = newer.pullRemote();
      try {
        await Promise.race([secondReady.promise, second]);
        assert.deepEqual(order, ["older"]);
      } finally {
        fs.link = originalLink;
        releaseFirst.resolve();
        await Promise.all([first, second]);
      }
      assert.deepEqual(order, ["older", "newer"]);
      const { remoteDevices } = await newer.inspectState();
      assert.equal(remoteDevices.find(({ deviceId }) => deviceId === peer)?.verified, true);
    });
  });

  it("pins pull reads to the listed commit and preserves last-good when no commit is pinnable", async () => {
    await withTempDir(async (dir) => {
      const dataDir = path.join(dir, "plugin-data");
      const magpieDir = path.join(dir, "magpie");
      await fs.mkdir(magpieDir, { recursive: true });
      await seedRelayConfig(dataDir);

      const peer = "aaaaaaaaaaaaaaaa";
      const snapshot = buildMonthlySnapshot({
        deviceId: peer,
        month: "2026-10",
        rows: [normalizeFeedRow({
          id: "p1",
          t: "2026-10-20T10:00:00Z",
          agent: "claude",
          provider: "anthropic",
          model: "claude-sonnet-4",
          in: 40,
          out: 20,
          cost: 0.005,
          status: 200,
        }, { timeZone: "UTC" })],
        updatedAt: "2026-11-28T00:00:00.000Z",
      }).snapshot;
      const manifest = buildDeviceManifest({
        deviceId: peer,
        displayName: "Pinned peer",
        snapshots: [snapshot],
        updatedAt: "2026-11-28T00:00:00.000Z",
      });
      const commitSha = "a".repeat(40);
      let listing = { authoritative: true, emptyRepo: false, deviceIds: [] };
      const calls = [];

      const engine = createSyncEngine({
        dataDir,
        magpieConfigDir: magpieDir,
        env: {},
        now: () => Date.parse("2026-12-06T00:00:00Z"),
        storeFactory: createStubStoreFactory((target) => ({
          listAuthoritativeDeviceIds: async () => ({ ...listing, target }),
          fetchDeviceManifest: async (deviceId, options) => {
            calls.push({ kind: "manifest", deviceId, options });
            return { status: "ok", manifest, etag: '"pinned"' };
          },
          fetchDeviceMonth: async (deviceId, month, options) => {
            calls.push({ kind: "month", deviceId, month, options });
            return { status: "ok", snapshot };
          },
        })),
      });

      const firstPull = await engine.pullRemote();
      assert.equal(firstPull.ok, true);
      const unpinnedState = JSON.parse(await fs.readFile(path.join(dataDir, "state.json"), "utf8"));
      assert.equal(Object.values(unpinnedState.remoteTargets)[0].authoritative, undefined);

      listing = { ...listing, headCommitSha: commitSha, deviceIds: [peer] };
      const pinnedPull = await engine.pullRemote();
      assert.equal(pinnedPull.ok, true);
      const manifestCall = calls.find((call) => call.kind === "manifest");
      const monthCall = calls.find((call) => call.kind === "month");
      assert.equal(manifestCall.options.ref, commitSha);
      assert.equal(manifestCall.options.verified.repo, "owner/stub-repo");
      assert.equal(monthCall.options.ref, commitSha);
      assert.equal(monthCall.options.verified.repo, "owner/stub-repo");
      assert.equal(monthCall.options.expectedSha256, manifest.months["2026-10"].sha256);

      // An authoritative-shaped listing without a usable commit SHA must not
      // prune previously verified devices.
      listing = { authoritative: true, emptyRepo: false, headCommitSha: undefined, deviceIds: [] };
      const unpinnedPull = await engine.pullRemote();
      assert.equal(unpinnedPull.ok, true);
      assert.deepEqual(unpinnedPull.prunedDevices, []);
      const retainedSummary = await engine.getSummary({ range: "all" });
      assert.equal(retainedSummary.devices.some((device) => device.deviceId === peer), true);

      // A branch name is not a commit SHA; reads fall back to the branch ref.
      calls.length = 0;
      listing = { authoritative: false, emptyRepo: false, headCommitSha: "work", deviceIds: [peer] };
      const branchPull = await engine.pullRemote();
      assert.equal(branchPull.ok, true);
      const branchManifestCall = calls.find((call) => call.kind === "manifest");
      assert.equal(branchManifestCall.options.ref, undefined);
      assert.deepEqual(branchPull.prunedDevices, []);
    });
  });

  it("preserves scheduled publishing after dashboard pulls and refreshes a newly selected relay", async () => {
    await withTempDir(async (dataDir) => {
      let clock = Date.parse("2026-11-28T00:00:00Z");
      const pulls = [];
      const publishChecks = [];
      const engine = createSyncEngine({
        dataDir,
        magpieConfigDir: path.join(dataDir, "magpie"),
        env: { MAGPIE_MULTI_USAGE_GITHUB_TOKEN: "fixture_token" },
        gatewayBaseUrl: "http://127.0.0.1:3425",
        now: () => clock,
        fetchImpl: async () => Response.json({ rows: [], deleted: [], next_cursor: "empty", has_more: false }),
        storeFactory: ({ repo, prefix }) => ({
          async listDeviceIds() {
            pulls.push(repo);
            return { target: { repo, repoId: repo, branch: "main", prefix }, deviceIds: [] };
          },
          async verifyPrivateRepo() {
            publishChecks.push(repo);
            throw new Error("Fixture upload failure");
          },
        }),
      });
      const refresh = () => engine.refresh({ push: false, pull: false, pullIfStale: true });
      await saveConfig(dataDir, { repo: "owner/first", pushIntervalSec: 180 });
      await engine.runScheduledSync();
      for (let cycle = 0; cycle < 3; cycle += 1) {
        clock += 180_000;
        assert.equal((await refresh()).pull.skipped, false);
        await engine.runScheduledSync();
      }
      assert.deepEqual(pulls, Array(3).fill("owner/first"));
      assert.deepEqual(publishChecks, Array(3).fill("owner/first"));
      await saveConfig(dataDir, { repo: "owner/second" });
      assert.equal((await refresh()).pull.skipped, false);
      assert.equal((await refresh()).pull.reason, "fresh");
      assert.equal(pulls.at(-1), "owner/second");
      const automatic = engine.pullRemote({ automatic: true, ifStale: true });
      const explicit = engine.pullRemote();
      assert.equal((await automatic).reason, "fresh");
      assert.equal((await explicit).skipped, false);
      assert.deepEqual(pulls.slice(3), ["owner/second", "owner/second"]);
    });
  });

  it("keeps the periodic pull cadence under gateway traffic and serializes explicit sync after it", async () => {
    await withTempDir(async (dir) => {
      const dataDir = path.join(dir, "plugin-data");
      const magpieConfigDir = path.join(dir, "magpie");
      const baseTime = Date.parse("2026-11-28T00:00:00Z");
      const originalRepo = "owner/original";
      const replacementRepo = "owner/replacement";
      const originalPullStarted = Promise.withResolvers();
      const scheduledPushStarted = Promise.withResolvers();
      const releaseOriginalPull = Promise.withResolvers();
      const pushes = [];
      const pulls = [];
      let minute = 0;
      const engine = createSyncEngine({
        dataDir,
        magpieConfigDir,
        env: { MAGPIE_MULTI_USAGE_GITHUB_TOKEN: "fixture_token" },
        gatewayBaseUrl: "http://127.0.0.1:3425",
        now: () => baseTime + minute * 60_000,
        fetchImpl: async () => Response.json({ rows: [], deleted: [], next_cursor: "empty", has_more: false }),
        storeFactory({ repo, prefix }) {
          return {
            async verifyPrivateRepo() {
              pushes.push(repo);
              if (minute === 15 && repo === originalRepo) {
                scheduledPushStarted.resolve();
              }
              throw new Error("Fixture upload failure");
            },
            async listDeviceIds() {
              pulls.push(repo);
              if (repo === originalRepo) {
                originalPullStarted.resolve();
                await releaseOriginalPull.promise;
                return { target: null, deviceIds: [] };
              }
              return { target: { repo, repoId: 2, branch: "main", prefix }, deviceIds: [] };
            },
          };
        },
      });

      await engine.runScheduledSync();
      await saveConfig(dataDir, { repo: originalRepo, autoSyncIntervalMin: 15 });
      for (minute of [0, 5, 10]) {
        await engine.scheduleDebouncedPush();
        await engine.runScheduledSync();
      }
      assert.deepEqual(pushes, [originalRepo, originalRepo, originalRepo]);
      assert.deepEqual(pulls, []);

      minute = 15;
      const scheduled = engine.runScheduledSync();
      assert.equal(engine.runScheduledSync(), scheduled, "a slow scheduled tick should share its promise");
      try {
        await Promise.all([originalPullStarted.promise, scheduledPushStarted.promise]);
        assert.deepEqual(pushes, [originalRepo, originalRepo, originalRepo, originalRepo]);
        assert.deepEqual(pulls, [originalRepo]);

        const rejectedPull = assert.rejects(engine.pullRemote(), TypeError);
        await saveConfig(dataDir, { repo: replacementRepo, autoSyncIntervalMin: 0 });
        const explicit = engine.refresh({ range: "7d" });
        await Promise.resolve();
        assert.equal(engine.scheduleDebouncedPush(), null);
        assert.equal(engine.runScheduledSync(), null);
        assert.deepEqual(pulls, [originalRepo], "explicit refresh waits for the old relay pull");

        releaseOriginalPull.resolve();
        await scheduled;
        await rejectedPull;
        const refreshed = await explicit;
        assert.equal(refreshed.local.ok, true);
        assert.equal(refreshed.push.error, "Fixture upload failure");
        assert.equal(refreshed.pull.ok, true);
        assert.equal(pushes.at(-1), replacementRepo);
        assert.deepEqual(pulls, [originalRepo, replacementRepo]);
      } finally {
        releaseOriginalPull.resolve();
        await scheduled;
      }

      minute = 45;
      await engine.runScheduledSync();
      assert.equal((await engine.scheduleDebouncedPush()).reason, "manual_sync");
      assert.equal((await engine.pullRemote({ automatic: true })).reason, "manual_sync");
      assert.deepEqual(pulls, [originalRepo, replacementRepo]);
      assert.equal(pushes.length, 5);

      await saveConfig(dataDir, { autoSyncIntervalMin: 3, pushEnabled: false });
      minute = 48;
      await engine.runScheduledSync();
      assert.deepEqual(pulls, [originalRepo, replacementRepo, replacementRepo]);
      assert.equal(pushes.length, 5, "a viewer can pull on schedule without uploading");
      await fs.writeFile(getConfigPaths(dataDir).configFile, "{bad json");
      await assert.doesNotReject(engine.runScheduledSync());
      assert.equal(pulls.length, 3, "a bad config preserves the last relay state");
    });
  });

  it("enforces pushIntervalSec cooldown on scheduled pushes while keeping scheduled pulls on cadence", async () => {
    await withTempDir(async (dir) => {
      const repo = "owner/relay";
      const inFlight = Promise.withResolvers();
      const scheduledPull = Promise.withResolvers();
      let minute = 0;
      let attempts = 0;
      const engine = createSyncEngine({
        dataDir: dir,
        magpieConfigDir: path.join(dir, "magpie"),
        env: { MAGPIE_MULTI_USAGE_GITHUB_TOKEN: "fixture_token" },
        gatewayBaseUrl: "http://127.0.0.1:3425",
        now: () => Date.parse("2026-11-28T00:00:00Z") + minute * 60_000,
        fetchImpl: async () => Response.json({ rows: [], deleted: [], next_cursor: "empty", has_more: false }),
        storeFactory() {
          return {
            async verifyPrivateRepo() {
              attempts += 1;
              throw new Error("Fixture upload failure");
            },
            async listDeviceIds() {
              scheduledPull.resolve();
              return { target: { repo, repoId: 1, branch: "main", prefix: "devices" }, deviceIds: [] };
            },
          };
        },
      });
      await saveConfig(dir, { repo });
      await engine.runScheduledSync();
      await engine.scheduleDebouncedPush();

      const { configFile } = getConfigPaths(dir);
      const realRead = fs.readFile;
      let holdHook = true;
      fs.readFile = async (file, ...args) => {
        if (file === configFile && holdHook) {
          holdHook = false;
          await inFlight.promise;
        }
        return realRead(file, ...args);
      };
      minute = 3;
      const hook = engine.scheduleDebouncedPush();
      const cycle = engine.runScheduledSync();
      try {
        await scheduledPull.promise;
        inFlight.resolve();
        assert.equal((await hook).reason, "debounced");
        await cycle;
        assert.equal(attempts, 1, "the periodic upload respects pushIntervalSec cooldown");
      } finally {
        inFlight.resolve();
        await Promise.allSettled([hook, cycle]);
        fs.readFile = realRead;
      }

      minute = 6;
      await engine.runScheduledSync();
      assert.equal(attempts, 2, "the periodic upload runs once pushIntervalSec has elapsed");
    });
  });

  it("keeps a pull due if a push-only refresh queues while the scheduler checks the deadline", async () => {
    await withTempDir(async (dir) => {
      const repo = "owner/relay";
      let refresh;
      let queuePushOnly = false;
      let minute = 0;
      let pulls = 0;
      const engine = createSyncEngine({
        dataDir: dir,
        magpieConfigDir: path.join(dir, "magpie"),
        env: { MAGPIE_MULTI_USAGE_GITHUB_TOKEN: "fixture_token" },
        gatewayBaseUrl: "http://127.0.0.1:3425",
        now() {
          if (queuePushOnly) {
            queuePushOnly = false;
            refresh = engine.refresh({ pull: false });
          }
          return Date.parse("2026-11-28T00:00:00Z") + minute * 60_000;
        },
        fetchImpl: async () => Response.json({ rows: [], deleted: [], next_cursor: "empty", has_more: false }),
        storeFactory() {
          return {
            async listDeviceIds() {
              pulls += 1;
              return { target: { repo, repoId: 1, branch: "main", prefix: "devices" }, deviceIds: [] };
            },
          };
        },
      });
      await saveConfig(dir, { repo, pushEnabled: false });
      await engine.runScheduledSync();

      minute = 3;
      queuePushOnly = true;
      await engine.runScheduledSync();
      assert.ok(refresh, "checking the deadline queued the explicit refresh");
      await refresh;
      assert.equal(pulls, 0);
      await engine.runScheduledSync();
      assert.equal(pulls, 1, "the next available tick pulls at the original deadline");
    });
  });

  it("is idempotent, stages multi-month remote pulls atomically, self-heals on 304 corruption, and isolates targets", async () => {
    await withTempDir(async (dir) => {
      const dataDir = path.join(dir, "plugin-data");
      const magpieDir = path.join(dir, "magpie");
      await fs.mkdir(magpieDir, { recursive: true });
      await fs.writeFile(
        path.join(magpieDir, "usage-computer.json"),
        JSON.stringify({ id: "1111111111111111", name: "Local Workstation" }),
        "utf8",
      );

      await saveConfig(dataDir, {
        repo: "owner/repo-one",
        pushEnabled: true,
        pushIntervalSec: 300,
      });
      await saveGitHubToken(dataDir, "github_pat_sync_engine_test_1234");

      let localRows = [
        {
          id: "loc_1",
          t: "2026-11-28T01:00:00Z",
          agent: "claude",
          provider: "anthropic",
          model: "claude-sonnet-4",
          in: 1000,
          out: 200,
          cache_read: 500,
          cache_write: 100,
          cost: 0.1,
          status: 200,
        },
      ];

      const magpieServer = http.createServer((req, res) => {
        const url = new URL(req.url, "http://127.0.0.1");
        res.setHeader("Content-Type", "application/json");
        const cursor = url.searchParams.get("cursor");
        res.end(JSON.stringify({
          rows: cursor === "start" ? localRows : [],
          deleted: [],
          next_cursor: `c_${localRows.length}`,
          has_more: false,
        }));
      });

      const fakeGitHub = createFakeGitHubServer({
        repos: {
          "owner/repo-one": { id: 101, private: true },
          "owner/repo-two": { id: 202, private: true },
        },
      });

      // Seed Device B with Oct + Nov generation 1, and Device C with Nov generation 1.
      seedRemoteDevice(fakeGitHub, "owner/repo-one", {
        deviceId: "2222222222222222",
        displayName: "Device B",
        revision: 1,
        rows: [
          {
            id: "b_oct_1",
            t: "2026-10-15T01:00:00Z",
            agent: "codex",
            provider: "openai",
            model: "gpt-5",
            in: 200,
            out: 50,
            cache_read: 0,
            cache_write: 0,
            cost: 0.02,
            status: 200,
          },
          {
            id: "b_nov_1",
            t: "2026-11-28T01:30:00Z",
            agent: "codex",
            provider: "openai",
            model: "gpt-5",
            in: 400,
            out: 100,
            cache_read: 0,
            cache_write: 0,
            cost: 0.05,
            status: 200,
          },
        ],
      });
      seedRemoteDevice(fakeGitHub, "owner/repo-one", {
        deviceId: "3333333333333333",
        displayName: "Device C",
        revision: 1,
        rows: [
          {
            id: "c_1",
            t: "2026-11-28T02:00:00Z",
            agent: "claude",
            provider: "anthropic",
            model: "claude-sonnet-4",
            in: 300,
            out: 50,
            cache_read: 0,
            cache_write: 0,
            cost: 0.04,
            status: 200,
          },
        ],
      });

      await new Promise((resolve) => magpieServer.listen(0, "127.0.0.1", resolve));
      const gatewayBaseUrl = `http://127.0.0.1:${magpieServer.address().port}`;
      const apiBaseUrl = await fakeGitHub.listen();

      try {
        let clock = Date.parse("2026-11-28T03:00:00Z");
        const engine = createSyncEngine({
          dataDir,
          magpieConfigDir: magpieDir,
          gatewayBaseUrl,
          apiBaseUrl,
          timeZone: "UTC",
          now: () => clock,
          env: {},
        });

        // 1. Initial refresh publishes local atomically (1 PATCH) and pulls Device B + C.
        const first = await engine.refresh({ range: "all", todayDay: "2026-11-28" });
        assert.equal(first.push.ok, true);
        assert.equal(first.push.pushed, true);
        assert.equal(first.pull.ok, true);
        assert.equal(first.summary.totals.totalTokens, 1800 + 750 + 350);

        const patchCountAfterFirst = fakeGitHub.operations.filter((o) => o.method === "PATCH").length;
        assert.equal(patchCountAfterFirst, 1);

        // 2. Second refresh is idempotent (0 PATCHes, identical totals).
        const second = await engine.refresh({ range: "all", todayDay: "2026-11-28" });
        assert.equal(second.push.pushed, false);
        assert.equal(second.push.reason, "up_to_date");
        assert.equal(fakeGitHub.operations.filter((o) => o.method === "PATCH").length, patchCountAfterFirst);
        assert.equal(second.summary.totals.totalTokens, first.summary.totals.totalTokens);

        // 3. Failpoint: Device B updates BOTH Oct (+1000) and Nov (+1000), but Nov fails hash verification!
        // Staged atomic cache commit must keep BOTH Oct AND Nov at generation 1 (750 tokens, NOT mixed 1750)!
        seedRemoteDevice(fakeGitHub, "owner/repo-one", {
          deviceId: "2222222222222222",
          displayName: "Device B",
          revision: 2,
          rows: [
            {
              id: "b_oct_1",
              t: "2026-10-15T01:00:00Z",
              agent: "codex",
              provider: "openai",
              model: "gpt-5",
              in: 1200,
              out: 50,
              cache_read: 0,
              cache_write: 0,
              cost: 0.12,
              status: 200,
            },
            {
              id: "b_nov_1",
              t: "2026-11-28T01:30:00Z",
              agent: "codex",
              provider: "openai",
              model: "gpt-5",
              in: 1400,
              out: 100,
              cache_read: 0,
              cache_write: 0,
              cost: 0.15,
              status: 200,
            },
          ],
        });
        fakeGitHub.repoStates.get("owner/repo-one").brokenPaths.set("devices/2222222222222222/2026-11.json", "bad-hash");

        clock += 60_000;
        const third = await engine.refresh({ range: "all", todayDay: "2026-11-28" });
        assert.equal(third.pull.ok, false);
        const devB = third.summary.devices.find((d) => d.deviceId === "2222222222222222");
        assert.equal(devB.status, "stale");
        assert.equal(devB.totals.totalTokens, 750, "Committed generation must never mix new Oct with old Nov");

        // 4. Repair remote Nov, sync cleanly, then corrupt local cached month on disk and verify 304 self-heal.
        fakeGitHub.repoStates.get("owner/repo-one").brokenPaths.clear();
        const fourth = await engine.refresh({ range: "all", todayDay: "2026-11-28" });
        assert.equal(fourth.pull.ok, true);
        assert.equal(
          fourth.summary.devices.find((d) => d.deviceId === "2222222222222222").totals.totalTokens,
          2750,
        );

        // Corrupt Device C's committed month file on disk; next pull must drop ETag and re-download cleanly.
        const remoteRoot = getConfigPaths(dataDir).remoteCacheDir;
        const targetDirs = await fs.readdir(remoteRoot);
        const devCDir = path.join(remoteRoot, targetDirs[0], "3333333333333333");
        const pointer = JSON.parse(await fs.readFile(path.join(devCDir, "current.json"), "utf8"));
        await fs.unlink(path.join(devCDir, "generations", pointer.generation, "2026-11.json"));

        const fifth = await engine.refresh({ range: "all", todayDay: "2026-11-28" });
        assert.equal(fifth.pull.ok, true);
        assert.equal(
          fifth.summary.devices.find((d) => d.deviceId === "3333333333333333").totals.totalTokens,
          350,
        );

        // 5. Switch repo to owner/repo-two: cached devices from repo-one must NOT bleed into repo-two!
        await saveConfig(dataDir, { repo: "owner/repo-two" });
        const switchedSummary = await engine.getSummary({ range: "all", todayDay: "2026-11-28" });
        assert.deepEqual(switchedSummary.devices.map((d) => d.deviceId), ["1111111111111111"]);
      } finally {
        await fakeGitHub.close();
        await new Promise((resolve) => magpieServer.close(resolve));
      }
    });
  });

  it("buckets Today by local hour and keeps remote-only daily totals separate", async () => {
    await withTempDir(async (dir) => {
      const dataDir = path.join(dir, "plugin-data");
      const magpieDir = path.join(dir, "magpie");
      await fs.mkdir(magpieDir, { recursive: true });
      await saveConfig(dataDir, {
        repo: "owner/hourly",
        pushEnabled: false,
        pushIntervalSec: 300,
      });
      await saveGitHubToken(dataDir, "github_pat_hourly_test_1234");

      const localRows = [
        normalizeFeedRow({
          id: "local_hour_1",
          t: "2026-11-28T01:10:00Z",
          agent: "claude",
          provider: "anthropic",
          model: "claude-sonnet-4",
          in: 100,
          out: 50,
          cache_read: 0,
          cache_write: 0,
          cost: 0.05,
          status: 200,
        }, { timeZone: "UTC" }),
        normalizeFeedRow({
          id: "local_hour_3",
          t: "2026-11-28T03:20:00Z",
          agent: "claude",
          provider: "anthropic",
          model: "claude-sonnet-4",
          in: 10,
          out: 5,
          cache_read: 0,
          cache_write: 0,
          cost: 0.01,
          status: 200,
        }, { timeZone: "UTC" }),
        normalizeFeedRow({
          id: "local_day_disagrees",
          t: "2026-11-29T00:30:00Z",
          day: "2026-11-28",
          agent: "claude",
          provider: "anthropic",
          model: "claude-sonnet-4",
          in: 7,
          out: 3,
          cache_read: 0,
          cache_write: 0,
          cost: 0.002,
          status: 200,
        }, { timeZone: "UTC" }),
      ];
      const rowsMap = Object.create(null);
      for (const row of localRows) {
        rowsMap[row.id] = row;
      }
      const localMonthsDir = getConfigPaths(dataDir).localMonthsDir;
      await fs.mkdir(localMonthsDir, { recursive: true });
      await fs.writeFile(
        path.join(localMonthsDir, "2026-11.json"),
        JSON.stringify({ schemaVersion: 1, month: "2026-11", rows: rowsMap }),
        "utf8",
      );

      const fakeGitHub = createFakeGitHubServer({
        repos: { "owner/hourly": { id: 404, private: true } },
      });
      seedRemoteDevice(fakeGitHub, "owner/hourly", {
        deviceId: "2222222222222222",
        displayName: "Remote Node",
        revision: 1,
        includeHours: false,
        rows: [
          {
            id: "remote_today",
            t: "2026-11-28T12:00:00Z",
            agent: "codex",
            provider: "openai",
            model: "gpt-5",
            in: 30,
            out: 20,
            cache_read: 0,
            cache_write: 0,
            cost: 0.02,
            status: 200,
          },
        ],
      });
      const apiBaseUrl = await fakeGitHub.listen();

      try {
        const engine = createSyncEngine({
          dataDir,
          magpieConfigDir: magpieDir,
          apiBaseUrl,
          timeZone: "UTC",
          now: () => Date.parse("2026-11-28T13:00:00Z"),
          env: {},
        });
        const pulled = await engine.pullRemote();
        assert.equal(pulled.ok, true);

        const summary = await engine.getSummary({ range: "today", todayDay: "2026-11-28" });
        const localDevice = summary.devices.find((device) => device.isLocal);
        assert.equal(localDevice.status, "ok");
        assert.equal(summary.reportingTimeZone, "UTC");
        assert.equal(summary.todayDay, "2026-11-28");
        assert.equal(summary.trend.bucket, "hour");
        assert.equal(summary.trend.availability, "ok");
        assert.equal(summary.trend.points.length, 24);
        assert.equal(summary.trend.points[1].totalTokens, 150);
        assert.equal(summary.trend.points[3].totalTokens, 15);
        assert.equal(summary.trend.points[12].totalTokens, 0, "remote daily data must not invent hours");
        assert.equal(summary.trend.dailyOnly.calls, 2);
        assert.equal(summary.trend.dailyOnly.totalTokens, 60);

        const hourlyTokens = summary.trend.points.reduce((sum, point) => sum + point.totalTokens, 0);
        assert.equal(hourlyTokens + summary.trend.dailyOnly.totalTokens, summary.totals.totalTokens);

        const week = await engine.getSummary({ range: "7d", todayDay: "2026-11-28" });
        assert.equal(week.trend.bucket, "day");
        assert.equal(week.trend.points.length, 7);
        assert.equal(week.trend.points[6].day, "2026-11-28");
        assert.equal(week.trend.points[6].totalTokens, summary.totals.totalTokens);

        const remoteOnly = await engine.getSummary({
          range: "today",
          deviceFilter: "2222222222222222",
          todayDay: "2026-11-28",
        });
        assert.equal(remoteOnly.trend.availability, "ok");
        assert.equal(remoteOnly.trend.points.length, 0);
        assert.equal(remoteOnly.trend.dailyOnly.totalTokens, 50);
        assert.equal(remoteOnly.totals.totalTokens, 50);
      } finally {
        await fakeGitHub.close();
      }
    });
  });

  it("performs strictly GET requests in read-only viewer mode and honors debounce cooldown", async () => {
    await withTempDir(async (dir) => {
      const dataDir = path.join(dir, "plugin-data");
      const magpieDir = path.join(dir, "magpie");
      await fs.mkdir(magpieDir, { recursive: true });
      await fs.writeFile(
        path.join(magpieDir, "usage-computer.json"),
        JSON.stringify({ id: "4444444444444444", name: "Viewer" }),
        "utf8",
      );

      await saveConfig(dataDir, {
        repo: "owner/private-usage",
        pushEnabled: false,
        pushIntervalSec: 300,
      });
      await saveGitHubToken(dataDir, "github_pat_viewer_only_5678");

      const magpieServer = http.createServer((_req, res) => {
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ rows: [], deleted: [], next_cursor: "c_0", has_more: false }));
      });
      const fakeGitHub = createFakeGitHubServer({
        repos: { "owner/private-usage": { id: 303, private: true } },
      });
      seedRemoteDevice(fakeGitHub, "owner/private-usage", {
        deviceId: "5555555555555555",
        displayName: "Remote Node",
        rows: [
          {
            id: "r_1",
            t: "2026-11-28T01:00:00Z",
            agent: "codex",
            provider: "openai",
            model: "gpt-5",
            in: 100,
            out: 50,
            cache_read: 0,
            cache_write: 0,
            cost: 0.01,
            status: 200,
          },
        ],
      });

      await new Promise((resolve) => magpieServer.listen(0, "127.0.0.1", resolve));
      const gatewayBaseUrl = `http://127.0.0.1:${magpieServer.address().port}`;
      const apiBaseUrl = await fakeGitHub.listen();

      try {
        let clock = Date.parse("2026-11-28T03:00:00Z");
        const engine = createSyncEngine({
          dataDir,
          magpieConfigDir: magpieDir,
          gatewayBaseUrl,
          apiBaseUrl,
          timeZone: "UTC",
          now: () => clock,
          env: {},
        });

        const res = await engine.refresh({ range: "today", todayDay: "2026-11-28" });
        assert.equal(res.push.skipped, true);
        assert.equal(res.push.reason, "push_disabled");
        assert.equal(fakeGitHub.operations.some((o) => o.method !== "GET"), false);
        assert.equal(res.summary.totals.totalTokens, 150);

        await saveConfig(dataDir, { pushEnabled: true });
        const push1 = await engine.scheduleDebouncedPush();
        assert.equal(push1.ok, true);

        const push2 = await engine.scheduleDebouncedPush();
        assert.equal(push2.skipped, true);
        assert.equal(push2.reason, "debounced");

        clock += 301_000;
        const push3 = await engine.scheduleDebouncedPush();
        assert.equal(push3.skipped, false);
      } finally {
        await fakeGitHub.close();
        await new Promise((resolve) => magpieServer.close(resolve));
      }
    });
  });

  it("fails closed on unreadable state and falls back to the Magpie gateway settings port", async () => {
    await withTempDir(async (dir) => {
      const dataDir = path.join(dir, "plugin-data");
      const magpieDir = path.join(dir, "magpie");
      await fs.mkdir(magpieDir, { recursive: true });
      await seedRelayConfig(dataDir);

      const engine = createSyncEngine({
        dataDir,
        magpieConfigDir: magpieDir,
        gatewayBaseUrl: "http://127.0.0.1:1",
        now: () => Date.parse("2026-11-28T03:00:00Z"),
        env: {},
      });
      const paths = getConfigPaths(dataDir);
      await fs.writeFile(paths.stateFile, "{corrupt", "utf8");
      await assert.rejects(() => engine.getSummary(), /Failed to read plugin state/);

      await fs.writeFile(paths.stateFile, "[]", "utf8");
      await assert.rejects(() => engine.getSummary(), /must be a JSON object/);

      // No explicit gatewayBaseUrl: resolve the port from the read-only settings.json.
      const gatewayHits = [];
      const gateway = http.createServer((req, res) => {
        gatewayHits.push(req.url);
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ rows: [], deleted: [], next_cursor: "c_done", has_more: false }));
      });
      await new Promise((resolve) => gateway.listen(0, "127.0.0.1", resolve));
      try {
        await fs.writeFile(path.join(magpieDir, "settings.json"), JSON.stringify({ port: gateway.address().port }), "utf8");
        const fallbackEngine = createSyncEngine({
          dataDir: path.join(dir, "settings-data"),
          magpieConfigDir: magpieDir,
          now: () => Date.parse("2026-11-28T03:00:00Z"),
          env: {},
        });
        const [first, second] = await Promise.all([fallbackEngine.ingestLocal(), fallbackEngine.ingestLocal()]);
        assert.equal(first.ok, true);
        assert.equal(second, first, "concurrent ingests must share the single-flight promise");
        assert.ok(gatewayHits.length > 0);
      } finally {
        await new Promise((resolve) => gateway.close(resolve));
      }

      // Unreachable gateway: no local data means "error", existing data means "stale".
      const failing = createSyncEngine({
        dataDir: path.join(dir, "empty-data"),
        magpieConfigDir: magpieDir,
        gatewayBaseUrl: "http://127.0.0.1:1",
        now: () => Date.parse("2026-11-28T03:00:00Z"),
        env: {},
      });
      const emptyFailure = await failing.ingestLocal();
      assert.equal(emptyFailure.ok, false);
      const emptySummary = await failing.getSummary({ range: "today", todayDay: "2026-11-28" });
      assert.equal(emptySummary.devices[0].status, "error");
      assert.equal(emptySummary.trend.availability, "unavailable");
      assert.equal(emptySummary.trend.points.length, 0);
      assert.equal(emptySummary.trend.dailyOnly, null);

      const staleRow = normalizeFeedRow({
        id: "stale_retained",
        t: "2026-11-28T04:00:00Z",
        agent: "claude",
        provider: "anthropic",
        model: "claude-sonnet-4",
        in: 42,
        out: 8,
        cache_read: 0,
        cache_write: 0,
        cost: 0.004,
        status: 200,
      }, { timeZone: "UTC" });
      await fs.mkdir(getConfigPaths(path.join(dir, "stale-data")).localMonthsDir, { recursive: true });
      await fs.writeFile(
        path.join(getConfigPaths(path.join(dir, "stale-data")).localMonthsDir, "2026-11.json"),
        JSON.stringify({ schemaVersion: 1, month: "2026-11", rows: { [staleRow.id]: staleRow } }),
        "utf8",
      );
      const stale = createSyncEngine({
        dataDir: path.join(dir, "stale-data"),
        magpieConfigDir: magpieDir,
        gatewayBaseUrl: "http://127.0.0.1:1",
        timeZone: "UTC",
        now: () => Date.parse("2026-11-28T03:00:00Z"),
        env: {},
      });
      const staleFailure = await stale.ingestLocal();
      assert.equal(staleFailure.ok, false);
      const staleSummary = await stale.getSummary({ range: "today", todayDay: "2026-11-28" });
      assert.equal(staleSummary.devices[0].status, "stale");
      assert.equal(staleSummary.trend.availability, "partial");
      assert.equal(staleSummary.trend.points[4].totalTokens, 50);
      assert.equal(staleSummary.totals.totalTokens, 50);
    });
  });

  it("records redacted push verification and publish failures in state", async () => {
    await withTempDir(async (dir) => {
      const dataDir = path.join(dir, "plugin-data");
      const magpieDir = path.join(dir, "magpie");
      await fs.mkdir(magpieDir, { recursive: true });
      const token = "github_pat_redactme1234567890";
      await seedRelayConfig(dataDir, token);
      const paths = getConfigPaths(dataDir);

      const verifyFailure = createSyncEngine({
        dataDir,
        magpieConfigDir: magpieDir,
        env: {},
        storeFactory: createStubStoreFactory({
          verifyPrivateRepo: async () => {
            const error = new Error(`public repo refused for ${token}`);
            error.code = "PUBLIC_REPO_REFUSED";
            throw error;
          },
        }),
      });
      const verified = await verifyFailure.pushLocal({ force: true, skipIngest: true });
      assert.equal(verified.ok, false);
      assert.equal(verified.code, "PUBLIC_REPO_REFUSED");
      assert.equal(verified.error.includes(token), false);
      let state = JSON.parse(await fs.readFile(paths.stateFile, "utf8"));
      assert.ok(state.lastPushError.includes("[REDACTED]"));
      assert.ok(state.lastPushAttemptAt);

      const publishFailure = createSyncEngine({
        dataDir,
        magpieConfigDir: magpieDir,
        env: {},
        storeFactory: createStubStoreFactory({
          publishDevice: async () => {
            const error = new Error(`conflict while writing ${token}`);
            error.code = "GITHUB_CONFLICT";
            throw error;
          },
        }),
      });
      const published = await publishFailure.pushLocal({ force: true, skipIngest: true });
      assert.equal(published.ok, false);
      assert.equal(published.code, "GITHUB_CONFLICT");
      assert.equal(published.error.includes(token), false);
      state = JSON.parse(await fs.readFile(paths.stateFile, "utf8"));
      assert.equal(state.lastPushError.includes(token), false);
    });
  });

  it("rejects invalid remote device ids and treats non-ok month fetches as device failures", async () => {
    await withTempDir(async (dir) => {
      const dataDir = path.join(dir, "plugin-data");
      const magpieDir = path.join(dir, "magpie");
      await fs.mkdir(magpieDir, { recursive: true });
      await seedRelayConfig(dataDir);

      const brokenSnapshot = buildMonthlySnapshot({
        deviceId: "bbbbbbbbbbbbbbbb",
        month: "2026-10",
        rows: [normalizeFeedRow({
          id: "broken_1",
          t: "2026-10-20T10:00:00Z",
          agent: "claude",
          provider: "anthropic",
          model: "claude-sonnet-4",
          in: 10,
          out: 5,
          cache_read: 0,
          cache_write: 0,
          cost: 0.001,
          status: 200,
        }, { timeZone: "UTC" })],
        revision: 1,
        updatedAt: "2026-11-28T00:00:00.000Z",
      }).snapshot;
      const manifest = buildDeviceManifest({
        deviceId: "bbbbbbbbbbbbbbbb",
        displayName: "Broken",
        revision: 1,
        snapshots: [brokenSnapshot],
      });
      const engine = createSyncEngine({
        dataDir,
        magpieConfigDir: magpieDir,
        env: {},
        storeFactory: createStubStoreFactory((target) => ({
          listDeviceIds: async () => ({
            deviceIds: ["NOT-A-DEVICE", "aaaaaaaaaaaaaaaa", "bbbbbbbbbbbbbbbb"],
            target,
          }),
          fetchDeviceManifest: async (deviceId) => (
            deviceId === "aaaaaaaaaaaaaaaa"
              ? { status: "missing" }
              : { status: "ok", manifest, etag: '"bbb"' }
          ),
          fetchDeviceMonth: async () => ({ status: "not_modified" }),
        })),
      });

      const result = await engine.pullRemote();
      assert.equal(result.ok, false);
      assert.equal(result.devices["NOT-A-DEVICE"].error, "Invalid remote device ID.");
      assert.equal(result.devices["aaaaaaaaaaaaaaaa"].status, "empty");
      assert.equal(result.devices["bbbbbbbbbbbbbbbb"].ok, false);
      assert.match(result.devices["bbbbbbbbbbbbbbbb"].error, /Unexpected response fetching/);

      const state = JSON.parse(await fs.readFile(getConfigPaths(dataDir).stateFile, "utf8"));
      assert.equal(state.lastPullError, "One or more remote devices failed to refresh.");
    });
  });

  it("isolates worker rejections so one device cannot reject the whole pull", async () => {
    await withTempDir(async (dir) => {
      const dataDir = path.join(dir, "plugin-data");
      const magpieDir = path.join(dir, "magpie");
      await fs.mkdir(magpieDir, { recursive: true });
      await seedRelayConfig(dataDir);

      let calls = 0;
      const engine = createSyncEngine({
        dataDir,
        magpieConfigDir: magpieDir,
        env: {},
        now: () => {
          calls += 1;
          // First call happens inside the per-device worker while building the
          // attempt timestamp; an invalid date must reject only that worker.
          return calls === 1 ? Number.NaN : Date.parse("2026-11-28T03:00:00Z");
        },
        storeFactory: createStubStoreFactory((target) => ({
          listDeviceIds: async () => ({ deviceIds: ["aaaaaaaaaaaaaaaa"], target }),
        })),
      });

      const result = await engine.pullRemote();
      assert.equal(result.ok, true);
      assert.deepEqual(result.devices, {});
    });
  });

  it("recovers from 304 self-healing, missing manifests, and every corrupt cache shape", async () => {
    await withTempDir(async (dir) => {
      const dataDir = path.join(dir, "plugin-data");
      const magpieDir = path.join(dir, "magpie");
      await fs.mkdir(magpieDir, { recursive: true });
      await seedRelayConfig(dataDir);

      const snapshotV1 = buildMonthlySnapshot({
        deviceId: "aaaaaaaaaaaaaaaa",
        month: "2026-10",
        rows: [normalizeFeedRow({
          id: "remote_a_1",
          t: "2026-10-20T10:00:00Z",
          agent: "claude",
          provider: "anthropic",
          model: "claude-sonnet-4",
          in: 100,
          out: 50,
          cache_read: 0,
          cache_write: 0,
          cost: 0.01,
          status: 200,
        }, { timeZone: "UTC" })],
        revision: 1,
        updatedAt: "2026-11-28T00:00:00.000Z",
      }).snapshot;
      const snapshotV2 = buildMonthlySnapshot({
        deviceId: "aaaaaaaaaaaaaaaa",
        month: "2026-10",
        rows: [normalizeFeedRow({
          id: "remote_a_1",
          t: "2026-10-20T10:00:00Z",
          agent: "claude",
          provider: "anthropic",
          model: "claude-sonnet-4",
          in: 200,
          out: 100,
          cache_read: 0,
          cache_write: 0,
          cost: 0.02,
          status: 200,
        }, { timeZone: "UTC" })],
        revision: 2,
        updatedAt: "2026-11-28T00:00:00.000Z",
      }).snapshot;
      const manifestV1 = buildDeviceManifest({ deviceId: "aaaaaaaaaaaaaaaa", displayName: "Remote A", revision: 1, snapshots: [snapshotV1] });
      const manifestV2 = buildDeviceManifest({ deviceId: "aaaaaaaaaaaaaaaa", displayName: "Remote A", revision: 2, snapshots: [snapshotV2] });

      let manifestMode = "v1";
      let monthMode = "v1";
      const engine = createSyncEngine({
        dataDir,
        magpieConfigDir: magpieDir,
        env: {},
        now: () => Date.parse("2026-11-28T03:00:00Z"),
        storeFactory: createStubStoreFactory((target) => ({
          listDeviceIds: async () => ({ deviceIds: ["aaaaaaaaaaaaaaaa"], target }),
          fetchDeviceManifest: async () => {
            if (manifestMode === "missing") {
              return { status: "missing" };
            }
            if (manifestMode === "not_modified") {
              return { status: "not_modified", etag: '"v1"' };
            }
            return { status: "ok", manifest: manifestMode === "v2" ? manifestV2 : manifestV1, etag: `"${manifestMode}"` };
          },
          fetchDeviceMonth: async () => {
            if (monthMode === "not_modified") {
              return { status: "not_modified", etag: '"month"' };
            }
            if (monthMode === "explode") {
              throw new Error("cached snapshot should have been reused");
            }
            return { status: "ok", snapshot: monthMode === "v2" ? snapshotV2 : snapshotV1 };
          },
        })),
      });

      const initial = await engine.pullRemote();
      assert.equal(initial.ok, true);
      assert.deepEqual(initial.devices["aaaaaaaaaaaaaaaa"].downloadedMonths, ["2026-10"]);

      manifestMode = "not_modified";
      const unchanged = await engine.pullRemote();
      assert.equal(unchanged.devices["aaaaaaaaaaaaaaaa"].notModified, true);

      // Same manifest hash but no 304: the committed month must be reused without refetching.
      manifestMode = "v1";
      monthMode = "explode";
      const reused = await engine.pullRemote();
      assert.deepEqual(reused.devices["aaaaaaaaaaaaaaaa"].downloadedMonths, []);
      assert.equal(reused.devices["aaaaaaaaaaaaaaaa"].status, "ok");

      manifestMode = "v2";
      monthMode = "not_modified";
      const brokenMonth = await engine.pullRemote();
      assert.equal(brokenMonth.ok, false);
      assert.equal(brokenMonth.devices["aaaaaaaaaaaaaaaa"].status, "stale");

      manifestMode = "missing";
      monthMode = "v1";
      const missingManifest = await engine.pullRemote();
      assert.equal(missingManifest.devices["aaaaaaaaaaaaaaaa"].ok, true);
      assert.equal(missingManifest.devices["aaaaaaaaaaaaaaaa"].status, "stale");

      const remoteRoot = getConfigPaths(dataDir).remoteCacheDir;
      const [targetKey] = await fs.readdir(remoteRoot);
      const deviceDir = path.join(remoteRoot, targetKey, "aaaaaaaaaaaaaaaa");
      const pointerPath = path.join(deviceDir, "current.json");
      const generationsDir = path.join(deviceDir, "generations");
      const statePath = getConfigPaths(dataDir).stateFile;

      // An untrusted remote generation directory leaves the last committed pointer intact.
      const originalPointer = await fs.readFile(pointerPath, "utf8");
      const savedGenerations = path.join(deviceDir, "saved-generations");
      const unrelatedDir = path.join(await fs.realpath(dir), "unrelated");
      await fs.mkdir(unrelatedDir, { mode: 0o700 });
      await fs.rename(generationsDir, savedGenerations);
      await fs.symlink(unrelatedDir, generationsDir, process.platform === "win32" ? "junction" : "dir");
      const siblingId = "bbbbbbbbbbbbbbbb";
      const siblingDir = path.join(remoteRoot, targetKey, siblingId);
      const siblingGeneration = path.join(siblingDir, "generations", "g_sibling");
      await fs.mkdir(siblingGeneration, { recursive: true });
      await fs.writeFile(path.join(siblingDir, "current.json"), JSON.stringify({ generation: "g_sibling" }));
      await fs.writeFile(path.join(siblingGeneration, "manifest.json"), JSON.stringify({
        schemaVersion: 1,
        deviceId: siblingId,
        displayName: "Healthy sibling",
        months: {},
      }));
      try {
        const refused = await engine.pullRemote();
        assert.equal(refused.ok, false);
        assert.equal(refused.devices["aaaaaaaaaaaaaaaa"].status, "stale");
        assert.equal(await fs.readFile(pointerPath, "utf8"), originalPointer);
        assert.deepEqual(await fs.readdir(unrelatedDir), []);
        const { remoteDevices } = await engine.inspectState({ todayDay: "2026-11-28" });
        assert.equal(remoteDevices.find(({ deviceId }) => deviceId === "aaaaaaaaaaaaaaaa").status, "error");
        assert.equal(remoteDevices.find(({ deviceId }) => deviceId === siblingId).verified, true);
      } finally {
        await fs.unlink(generationsDir);
        await fs.rename(savedGenerations, generationsDir);
        await fs.rm(siblingDir, { recursive: true });
      }

      const statusOf = async () => {
        const summary = await engine.getSummary({ todayDay: "2026-11-28" });
        return summary.devices.find((device) => device.deviceId === "aaaaaaaaaaaaaaaa");
      };
      let device;

      // Metadata without a status but a committed generation reports the cache status.
      const metaState = JSON.parse(await fs.readFile(statePath, "utf8"));
      metaState.remoteTargets[targetKey].devices = { aaaaaaaaaaaaaaaa: { displayName: "Meta Only" } };
      await fs.writeFile(statePath, JSON.stringify(metaState), "utf8");
      device = await statusOf();
      assert.equal(device.status, "ok");
      assert.equal(device.displayName, "Remote A");

      // Valid cache with no cached ETag: the request must drop If-None-Match and reuse months.
      manifestMode = "v1";
      monthMode = "explode";
      const noMetaPull = await engine.pullRemote();
      assert.deepEqual(noMetaPull.devices["aaaaaaaaaaaaaaaa"].downloadedMonths, []);

      // Corrupt pointer JSON while the last pull left the device healthy: the
      // committed generation is no longer verifiable, so it must not stay "ok".
      await fs.writeFile(pointerPath, "{corrupt", "utf8");
      device = await statusOf();
      assert.equal(device.status, "error");
      assert.equal(device.lastError, "Cached generation pointer is unreadable.");

      const corruptAllSummary = await engine.getSummary({ todayDay: "2026-11-28" });
      assert.equal(corruptAllSummary.trend.availability, "partial");
      assert.equal(corruptAllSummary.trend.sources.unknown, 1);
      const corruptRemoteOnly = await engine.getSummary({
        range: "today",
        deviceFilter: "aaaaaaaaaaaaaaaa",
        todayDay: "2026-11-28",
      });
      assert.equal(corruptRemoteOnly.trend.availability, "unavailable");
      assert.equal(corruptRemoteOnly.trend.points.length, 0);
      assert.equal(corruptRemoteOnly.totals.totalTokens, 0);

      // Missing pointer while a directory still exists: metadata-less device is "empty".
      await fs.unlink(pointerPath);
      const state = JSON.parse(await fs.readFile(statePath, "utf8"));
      state.remoteTargets[targetKey].devices = {};
      await fs.writeFile(statePath, JSON.stringify(state), "utf8");
      device = await statusOf();
      assert.equal(device.status, "empty");
      assert.equal(device.displayName, "aaaaaaaaaaaaaaaa");

      // Invalid generation id.
      await fs.writeFile(pointerPath, JSON.stringify({ generation: "!" }), "utf8");
      device = await statusOf();
      assert.equal(device.status, "error");

      // Pointer without any generation field exercises the empty-string fallback.
      await fs.writeFile(pointerPath, JSON.stringify({}), "utf8");
      device = await statusOf();
      assert.equal(device.status, "error");
      assert.equal(device.lastError, "Cached generation pointer is unreadable.");

      // Valid pointer but a non-object manifest.
      await fs.writeFile(pointerPath, JSON.stringify({ generation: "g_fake1" }), "utf8");
      await fs.mkdir(path.join(generationsDir, "g_fake1"), { recursive: true });
      await fs.writeFile(path.join(generationsDir, "g_fake1", "manifest.json"), "5", "utf8");
      device = await statusOf();
      assert.equal(device.lastError, "Cached manifest has an invalid structure.");

      // Invalid month key in the cached manifest.
      await fs.writeFile(
        path.join(generationsDir, "g_fake1", "manifest.json"),
        JSON.stringify({ schemaVersion: 1, deviceId: "aaaaaaaaaaaaaaaa", months: { "2026-13": { sha256: "a".repeat(64) } } }),
        "utf8",
      );
      device = await statusOf();
      assert.match(device.lastError, /invalid month/);

      // Month file present but fails integrity verification.
      await fs.writeFile(
        path.join(generationsDir, "g_fake1", "manifest.json"),
        JSON.stringify({ schemaVersion: 1, deviceId: "aaaaaaaaaaaaaaaa", months: { "2026-10": { sha256: "0".repeat(64) } } }),
        "utf8",
      );
      await fs.writeFile(path.join(generationsDir, "g_fake1", "2026-10.json"), JSON.stringify(snapshotV1), "utf8");
      device = await statusOf();
      assert.match(device.lastError, /integrity verification/);

      // Pointer to a generation whose manifest file does not exist.
      await fs.writeFile(pointerPath, JSON.stringify({ generation: "g_missing1" }), "utf8");
      device = await statusOf();
      assert.equal(device.lastError, "Cached manifest is missing or unreadable.");

      // A committed generation without a timestamp and without cached metadata
      // reports a null lastSyncedAt.
      const nullSyncDir = path.join(remoteRoot, targetKey, "dddddddddddddddd");
      await fs.mkdir(path.join(nullSyncDir, "generations", "g_null1"), { recursive: true });
      await fs.writeFile(path.join(nullSyncDir, "current.json"), JSON.stringify({ generation: "g_null1" }), "utf8");
      await fs.writeFile(
        path.join(nullSyncDir, "generations", "g_null1", "manifest.json"),
        JSON.stringify({ schemaVersion: 1, deviceId: "dddddddddddddddd", months: {} }),
        "utf8",
      );
      const nullSyncSummary = await engine.getSummary({ todayDay: "2026-11-28" });
      const nullSync = nullSyncSummary.devices.find((entry) => entry.deviceId === "dddddddddddddddd");
      assert.ok(nullSync);
      assert.equal(nullSync.lastSyncedAt, null);

      // A target cache path that is a file is a hard readdir failure, not an empty cache.
      await fs.rm(path.join(remoteRoot, targetKey), { recursive: true, force: true });
      await fs.writeFile(path.join(remoteRoot, targetKey), "not a directory", "utf8");
      await assert.rejects(() => engine.getSummary({ todayDay: "2026-11-28" }), { code: "INSECURE_PATH" });
    });
  });

  it("marks previously synced devices stale when the remote listing fails", async () => {
    await withTempDir(async (dir) => {
      const dataDir = path.join(dir, "plugin-data");
      const magpieDir = path.join(dir, "magpie");
      await fs.mkdir(magpieDir, { recursive: true });
      await seedRelayConfig(dataDir);

      const snapshot = buildMonthlySnapshot({
        deviceId: "aaaaaaaaaaaaaaaa",
        month: "2026-10",
        rows: [normalizeFeedRow({
          id: "list_a_1",
          t: "2026-10-20T10:00:00Z",
          agent: "claude",
          provider: "anthropic",
          model: "claude-sonnet-4",
          in: 10,
          out: 5,
          cache_read: 0,
          cache_write: 0,
          cost: 0.001,
          status: 200,
        }, { timeZone: "UTC" })],
        revision: 1,
        updatedAt: "2026-11-28T00:00:00.000Z",
      }).snapshot;
      const manifest = buildDeviceManifest({ deviceId: "aaaaaaaaaaaaaaaa", displayName: "Listed", revision: 1, snapshots: [snapshot] });

      let failList = false;
      const engine = createSyncEngine({
        dataDir,
        magpieConfigDir: magpieDir,
        env: {},
        now: () => Date.parse("2026-11-28T03:00:00Z"),
        storeFactory: createStubStoreFactory((target) => ({
          listDeviceIds: async () => {
            if (failList) {
              const error = new Error("listing failed");
              error.code = "REMOTE_LIST_FAILED";
              throw error;
            }
            return { deviceIds: ["aaaaaaaaaaaaaaaa"], target };
          },
          fetchDeviceManifest: async () => ({ status: "ok", manifest, etag: '"listed"' }),
          fetchDeviceMonth: async () => ({ status: "ok", snapshot }),
        })),
      });

      const initial = await engine.pullRemote();
      assert.equal(initial.ok, true);
      assert.equal(initial.devices["aaaaaaaaaaaaaaaa"].status, "ok");

      failList = true;
      const failed = await engine.pullRemote();
      assert.equal(failed.ok, false);
      assert.equal(failed.code, "REMOTE_LIST_FAILED");
      assert.equal(failed.devices["aaaaaaaaaaaaaaaa"].status, "stale");

      const state = JSON.parse(await fs.readFile(getConfigPaths(dataDir).stateFile, "utf8"));
      assert.equal(state.lastPullError, "listing failed");
    });
  });

  it("returns null for an in-flight debounced push and never throws on unexpected failures", async () => {
    await withTempDir(async (dir) => {
      const dataDir = path.join(dir, "plugin-data");
      const magpieDir = path.join(dir, "magpie");
      await fs.mkdir(magpieDir, { recursive: true });
      await seedRelayConfig(dataDir);

      const engine = createSyncEngine({
        dataDir,
        magpieConfigDir: magpieDir,
        env: {},
        storeFactory: createStubStoreFactory(),
      });

      const inFlight = engine.pushLocal({ force: true, skipIngest: true });
      assert.equal(engine.scheduleDebouncedPush(), null);
      const pushed = await inFlight;
      assert.equal(pushed.ok, true);

      // Corruption that escapes the push guards must be swallowed by the hook path.
      await fs.writeFile(getConfigPaths(dataDir).configFile, "{corrupt", "utf8");
      const guarded = await engine.scheduleDebouncedPush();
      assert.deepEqual(guarded, { ok: false, skipped: false, reason: "unexpected_error" });
    });
  });
  it("reads missing state as empty and rejects corrupted state before pushing", async () => {    await withTempDir(async (dir) => {
      const dataDir = path.join(dir, "plugin-data");
      const magpieDir = path.join(dir, "magpie");
      await fs.mkdir(magpieDir, { recursive: true });
      await fs.writeFile(
        path.join(magpieDir, "usage-computer.json"),
        JSON.stringify({ id: "9999999999999999", name: "State Probe" }),
        "utf8",
      );
      await seedRelayConfig(dataDir);

      const engine = createSyncEngine({
        dataDir,
        magpieConfigDir: magpieDir,
        env: {},
        storeFactory: createStubStoreFactory(),
      });
      const paths = getConfigPaths(dataDir);

      // No state.json yet: device identity comes from Magpie so nothing is written
      // before the strict state read, which must treat absence as empty.
      const missing = await engine.pushLocal({ force: true, skipIngest: true });
      assert.equal(missing.ok, true);

      await fs.writeFile(paths.stateFile, "{corrupt", "utf8");
      await assert.rejects(
        () => engine.pushLocal({ force: true, skipIngest: true }),
        /Failed to read plugin state .*PARSE_ERROR/,
      );

      await fs.writeFile(paths.stateFile, "[]", "utf8");
      await assert.rejects(
        () => engine.pushLocal({ force: true, skipIngest: true }),
        /must be a JSON object/,
      );
    });
  });

  it("falls back through push, target, and listing error branches", async () => {
    await withTempDir(async (dir) => {
      const dataDir = path.join(dir, "plugin-data");
      const magpieDir = path.join(dir, "magpie");
      await fs.mkdir(magpieDir, { recursive: true });
      await seedRelayConfig(dataDir);

      const emptyTarget = createStubStoreFactory((target) => ({
        verifyPrivateRepo: async () => ({ ...target, repoId: "", repo: "", branch: "", prefix: "" }),
        publishDevice: async () => {
          throw "plain publish failure";
        },
      }));
      const pushEngine = createSyncEngine({
        dataDir,
        magpieConfigDir: magpieDir,
        env: {},
        storeFactory: emptyTarget,
      });
      const pushed = await pushEngine.pushLocal({ force: true, skipIngest: true });
      assert.equal(pushed.ok, false);
      assert.equal(pushed.code, "PUSH_FAILED");
      assert.equal(pushed.error, "plain publish failure");

      const verifyPlain = createSyncEngine({
        dataDir,
        magpieConfigDir: magpieDir,
        env: {},
        storeFactory: createStubStoreFactory({
          verifyPrivateRepo: async () => {
            throw "plain verify failure";
          },
        }),
      });
      const verified = await verifyPlain.pushLocal({ force: true, skipIngest: true });
      assert.equal(verified.ok, false);
      assert.equal(verified.code, "PUSH_FAILED");
      assert.equal(verified.error, "plain verify failure");

      const nullFailure = createSyncEngine({
        dataDir,
        magpieConfigDir: magpieDir,
        env: {},
        storeFactory: createStubStoreFactory({
          verifyPrivateRepo: async () => {
            throw null;
          },
        }),
      });
      const nullVerified = await nullFailure.pushLocal({ force: true, skipIngest: true });
      assert.equal(nullVerified.ok, false);
      assert.equal(nullVerified.error, "Unknown error");

      // Push with ingestion enabled surfaces the local ingest failure shape.
      const ingestFailure = createSyncEngine({
        dataDir,
        magpieConfigDir: magpieDir,
        gatewayBaseUrl: "http://127.0.0.1:1",
        env: {},
        storeFactory: createStubStoreFactory(),
      });
      const ingestPush = await ingestFailure.pushLocal({ force: true });
      assert.equal(ingestPush.ok, false);
      assert.equal(ingestPush.reason, "local_ingest_failed");

      const refreshed = await ingestFailure.refresh({ push: true, pull: false });
      assert.equal(refreshed.push.ok, false);
      assert.equal(refreshed.push.reason, "local_ingest_failed");
      assert.equal(refreshed.pull.skipped, true);

      // Listing failure with no known target must not invent remote target state.
      const listFailure = createSyncEngine({
        dataDir,
        magpieConfigDir: magpieDir,
        env: {},
        storeFactory: createStubStoreFactory((target) => ({
          listDeviceIds: async () => {
            throw "listing unavailable";
          },
        })),
      });
      const failedPull = await listFailure.pullRemote();
      assert.equal(failedPull.ok, false);
      assert.equal(failedPull.code, "REMOTE_LIST_FAILED");
      assert.deepEqual(failedPull.devices, {});
      const failedState = JSON.parse(await fs.readFile(getConfigPaths(dataDir).stateFile, "utf8"));
      assert.equal(failedState.remoteTargets, undefined);
    });
  });

  it("handles remote devices without cached generations, display names, or months", async () => {
    await withTempDir(async (dir) => {
      const dataDir = path.join(dir, "plugin-data");
      const magpieDir = path.join(dir, "magpie");
      await fs.mkdir(magpieDir, { recursive: true });
      await fs.writeFile(
        path.join(magpieDir, "usage-computer.json"),
        JSON.stringify({ id: "9999999999999999", name: "Self Node" }),
        "utf8",
      );
      await seedRelayConfig(dataDir);

      let failList = false;
      let notModified = false;
      const engine = createSyncEngine({
        dataDir,
        magpieConfigDir: magpieDir,
        env: {},
        storeFactory: createStubStoreFactory((target) => ({
          listDeviceIds: async () => {
            if (failList) {
              throw "listing broke";
            }
            return {
              deviceIds: [
                "9999999999999999",
                "aaaaaaaaaaaaaaaa",
                "bbbbbbbbbbbbbbbb",
                "cccccccccccccccc",
                "dddddddddddddddd",
                "eeeeeeeeeeeeeeee",
              ],
              target: { ...target, repoId: "", repo: "owner/stub-repo", branch: "", prefix: "" },
            };
          },
          fetchDeviceManifest: async (deviceId) => {
            if (notModified && deviceId === "aaaaaaaaaaaaaaaa") {
              return { status: "not_modified" };
            }
            if (deviceId === "aaaaaaaaaaaaaaaa") {
              return {
                status: "ok",
                manifest: { schemaVersion: 1, deviceId, updatedAt: "2026-11-02T00:00:00.000Z", months: {} },
              };
            }
            if (deviceId === "bbbbbbbbbbbbbbbb") {
              return { status: "ok", manifest: { schemaVersion: 1, deviceId } };
            }
            if (deviceId === "cccccccccccccccc") {
              return { status: "not_modified" };
            }
            if (deviceId === "eeeeeeeeeeeeeeee") {
              throw new Error("manifest fetch exploded");
            }
            return { status: "missing" };
          },
          fetchDeviceMonth: async () => {
            throw new Error("month fetch must not run without manifest months");
          },
        })),
      });

      const first = await engine.pullRemote();
      assert.equal(first.ok, false, "an unfetchable cached generation is a device failure");
      assert.equal(first.devices["9999999999999999"], undefined, "self device must be filtered out");
      assert.deepEqual(first.devices["aaaaaaaaaaaaaaaa"].downloadedMonths, []);
      assert.equal(first.devices["bbbbbbbbbbbbbbbb"].status, "ok");
      assert.equal(first.devices["cccccccccccccccc"].ok, false);
      assert.equal(first.devices["dddddddddddddddd"].status, "empty");
      assert.equal(first.devices["eeeeeeeeeeeeeeee"].ok, false);

      // A follow-up pull reuses the metadata display name when the manifest omits it.
      const repeat = await engine.pullRemote();
      assert.equal(repeat.devices["aaaaaaaaaaaaaaaa"].status, "ok");

      // Drop cached metadata, then accept a 304: the display name falls back to the id.
      const dropStatePath = getConfigPaths(dataDir).stateFile;
      const dropState = JSON.parse(await fs.readFile(dropStatePath, "utf8"));
      delete dropState.remoteTargets;
      await fs.writeFile(dropStatePath, JSON.stringify(dropState), "utf8");
      notModified = true;
      const bareNotModified = await engine.pullRemote();
      assert.equal(bareNotModified.devices["aaaaaaaaaaaaaaaa"].notModified, true);
      assert.equal(bareNotModified.devices["aaaaaaaaaaaaaaaa"].status, "ok");

      // A second 304 now reuses the cached metadata display name.
      const namedNotModified = await engine.pullRemote();
      assert.equal(namedNotModified.devices["aaaaaaaaaaaaaaaa"].notModified, true);
      assert.equal(namedNotModified.devices["aaaaaaaaaaaaaaaa"].status, "ok");

      // A cached manifest without a display name falls back to the device id.
      const summary = await engine.getSummary({ todayDay: "2026-11-28" });
      const aaaa = summary.devices.find((device) => device.deviceId === "aaaaaaaaaaaaaaaa");
      assert.equal(aaaa.displayName, "aaaaaaaaaaaaaaaa");
      assert.equal(aaaa.status, "ok");

      // A listing failure after a successful pull marks devices with and without a
      // sync timestamp as "stale" and "error" respectively.
      const statePath = getConfigPaths(dataDir).stateFile;
      const readState = async () => JSON.parse(await fs.readFile(statePath, "utf8"));
      const writeState = async (value) => fs.writeFile(statePath, JSON.stringify(value), "utf8");

      failList = true;
      const failed = await engine.pullRemote();
      assert.equal(failed.devices["aaaaaaaaaaaaaaaa"].status, "stale");
      assert.equal(failed.devices["dddddddddddddddd"].status, "error");

      // Known target with an empty remote-targets map.
      let state = await readState();
      state.remoteTargets = {};
      await writeState(state);
      const emptyTargets = await engine.pullRemote();
      assert.deepEqual(emptyTargets.devices, {});

      // Known scope target with a remote-targets map that lacks this target entry.
      state = await readState();
      state.remoteTargets = {};
      await writeState(state);
      const orphaned = await engine.getSummary({ todayDay: "2026-11-28" });
      assert.equal(
        orphaned.devices.find((device) => device.deviceId === "aaaaaaaaaaaaaaaa").displayName,
        "aaaaaaaaaaaaaaaa",
      );

      // Known target with no remote-targets map at all.
      state = await readState();
      delete state.remoteTargets;
      await writeState(state);
      const noMetaFailure = await engine.pullRemote();
      assert.deepEqual(noMetaFailure.devices, {});
      assert.equal(noMetaFailure.ok, false);

      const targetKey = Object.values(state.scopeTargetMap)[0];

      // Metadata-less summary: the cache directory still supplies candidates.
      const metaLess = await engine.getSummary({ todayDay: "2026-11-28" });
      const metaLessDevice = metaLess.devices.find((device) => device.deviceId === "aaaaaaaaaaaaaaaa");
      assert.equal(metaLessDevice.status, "empty");
      assert.equal(metaLessDevice.displayName, "aaaaaaaaaaaaaaaa");
      assert.equal(metaLessDevice.lastSyncedAt, "2026-11-02T00:00:00.000Z");
      const metaLessBbbb = metaLess.devices.find((device) => device.deviceId === "bbbbbbbbbbbbbbbb");
      assert.ok(metaLessBbbb, "the month-less committed generation must still be listed");
      assert.equal(metaLessBbbb.lastSyncedAt, null);

      // Cached metadata without a sync timestamp keeps its display name.
      state = await readState();
      state.remoteTargets = { [targetKey]: { devices: { aaaaaaaaaaaaaaaa: { displayName: "Meta Name" } } } };
      await writeState(state);
      const named = await engine.getSummary({ todayDay: "2026-11-28" });
      const namedDevice = named.devices.find((device) => device.deviceId === "aaaaaaaaaaaaaaaa");
      assert.equal(namedDevice.displayName, "Meta Name");
      assert.equal(namedDevice.lastSyncedAt, "2026-11-02T00:00:00.000Z");

      // Cached metadata with a sync timestamp wins over the manifest timestamp.
      state = await readState();
      state.remoteTargets[targetKey].devices.aaaaaaaaaaaaaaaa = {
        displayName: "Meta Name",
        lastSyncedAt: "2026-11-05T00:00:00.000Z",
      };
      await writeState(state);
      const synced = await engine.getSummary({ todayDay: "2026-11-28" });
      assert.equal(
        synced.devices.find((device) => device.deviceId === "aaaaaaaaaaaaaaaa").lastSyncedAt,
        "2026-11-05T00:00:00.000Z",
      );

      // Removing the scope mapping hides all remote devices from summaries.
      state = await readState();
      delete state.scopeTargetMap;
      await writeState(state);
      const noTarget = await engine.getSummary({ todayDay: "2026-11-28" });
      assert.deepEqual(noTarget.devices.map((device) => device.deviceId), ["9999999999999999"]);
    });
  });

  it("resolves connection overrides and reports store construction failures", async () => {
    await withTempDir(async (dir) => {
      const dataDir = path.join(dir, "plugin-data");
      const magpieDir = path.join(dir, "magpie");
      await fs.mkdir(magpieDir, { recursive: true });
      await seedRelayConfig(dataDir, "ghp_stored_token");

      const engine = createSyncEngine({
        dataDir,
        magpieConfigDir: magpieDir,
        env: {},
        storeFactory: (options) => ({
          testConnection: async () => ({
            ok: true,
            repo: options.repo,
            branch: options.branch,
            prefix: options.prefix,
            token: options.token,
          }),
        }),
      });

      const explicit = await engine.testConnection({
        repo: "owner/explicit",
        branch: "dev",
        prefix: "custom",
        token: "ghp_override_token",
      });
      assert.equal(explicit.repo, "owner/explicit");
      assert.equal(explicit.branch, "dev");
      assert.equal(explicit.prefix, "custom");
      assert.equal(explicit.token, "ghp_override_token");

      const defaults = await engine.testConnection({});
      assert.equal(defaults.repo, "owner/stub-repo");
      assert.equal(defaults.prefix, "devices");
      assert.equal(defaults.token, "ghp_stored_token");

      const blankToken = await engine.testConnection({ token: "   " });
      assert.equal(blankToken.token, "ghp_stored_token");

      const broken = createSyncEngine({
        dataDir,
        magpieConfigDir: magpieDir,
        env: {},
        storeFactory: () => {
          throw new Error("store construction failed");
        },
      });
      const failed = await broken.testConnection({ token: "ghp_override_token" });
      assert.equal(failed.ok, false);
      assert.equal(failed.code, "CONNECTION_FAILED");
      assert.equal(failed.error, "store construction failed");

      const coded = createSyncEngine({
        dataDir,
        magpieConfigDir: magpieDir,
        env: {},
        storeFactory: () => {
          const error = new Error("coded failure");
          error.code = "CUSTOM_CODE";
          throw error;
        },
      });
      const codedResult = await coded.testConnection({});
      assert.equal(codedResult.code, "CUSTOM_CODE");
      assert.equal(codedResult.error, "coded failure");
    });
  });

  it("ignores pruning failures and failed staging cleanup", async () => {
    await withTempDir(async (dir) => {
      const dataDir = path.join(dir, "plugin-data");
      const magpieDir = path.join(dir, "magpie");
      await fs.mkdir(magpieDir, { recursive: true });
      await seedRelayConfig(dataDir);

      const snapshot = buildMonthlySnapshot({
        deviceId: "aaaaaaaaaaaaaaaa",
        month: "2026-10",
        rows: [normalizeFeedRow({
          id: "prune_1",
          t: "2026-10-20T10:00:00Z",
          agent: "claude",
          provider: "anthropic",
          model: "claude-sonnet-4",
          in: 10,
          out: 5,
          cache_read: 0,
          cache_write: 0,
          cost: 0.001,
          status: 200,
        }, { timeZone: "UTC" })],
        revision: 1,
        updatedAt: "2026-11-28T00:00:00.000Z",
      }).snapshot;
      const manifest = buildDeviceManifest({ deviceId: "aaaaaaaaaaaaaaaa", displayName: "Pruned", revision: 1, snapshots: [snapshot] });
      const remoteRoot = getConfigPaths(dataDir).remoteCacheDir;
      let readOnlyDir = null;

      const engine = createSyncEngine({
        dataDir,
        magpieConfigDir: magpieDir,
        env: {},
        now: () => Date.parse("2026-11-28T03:00:00Z"),
        storeFactory: createStubStoreFactory((target) => ({
          listDeviceIds: async () => ({ deviceIds: ["aaaaaaaaaaaaaaaa"], target }),
          fetchDeviceManifest: async () => ({ status: "ok", manifest, etag: '"prune"' }),
          fetchDeviceMonth: async () => {
            const [targetKey] = await fs.readdir(remoteRoot);
            const generationsDir = path.join(remoteRoot, targetKey, "aaaaaaaaaaaaaaaa", "generations");
            readOnlyDir = path.join(generationsDir, "g_old1");
            await fs.mkdir(readOnlyDir, { recursive: true });
            await fs.writeFile(path.join(readOnlyDir, "old.json"), "{}", "utf8");
            await fs.chmod(readOnlyDir, 0o500);
            return { status: "ok", snapshot };
          },
        })),
      });

      try {
        const pulled = await engine.pullRemote();
        assert.equal(pulled.ok, true);
        assert.equal(pulled.devices["aaaaaaaaaaaaaaaa"].status, "ok");
      } finally {
        if (readOnlyDir) {
          await fs.chmod(readOnlyDir, 0o700).catch(() => {});
        }
      }

      // A staging directory that cannot be removed must not mask the pull failure.
      const dataDirTwo = path.join(dir, "plugin-data-two");
      await seedRelayConfig(dataDirTwo);
      const remoteRootTwo = getConfigPaths(dataDirTwo).remoteCacheDir;
      let lockedGenerations = null;

      const failing = createSyncEngine({
        dataDir: dataDirTwo,
        magpieConfigDir: magpieDir,
        env: {},
        now: () => Date.parse("2026-11-28T03:00:00Z"),
        storeFactory: createStubStoreFactory((target) => ({
          listDeviceIds: async () => ({ deviceIds: ["aaaaaaaaaaaaaaaa"], target }),
          fetchDeviceManifest: async () => ({ status: "ok", manifest, etag: '"broken"' }),
          fetchDeviceMonth: async () => {
            const [targetKey] = await fs.readdir(remoteRootTwo);
            lockedGenerations = path.join(remoteRootTwo, targetKey, "aaaaaaaaaaaaaaaa", "generations");
            for (const entry of await fs.readdir(lockedGenerations)) {
              const genDir = path.join(lockedGenerations, entry);
              await fs.writeFile(path.join(genDir, "blocker.json"), "{}", "utf8");
              await fs.chmod(genDir, 0o500);
            }
            await fs.chmod(lockedGenerations, 0o500);
            return { status: "ok", snapshot };
          },
        })),
      });

      try {
        const failed = await failing.pullRemote();
        if (process.platform === "win32") {
          // chmod-based failure injection is a no-op on Windows, so the pull
          // legitimately succeeds there; the POSIX-only cleanup-failure path
          // stays covered by the branch above on Linux/macOS runners.
          assert.equal(failed.ok, true);
          assert.equal(failed.devices["aaaaaaaaaaaaaaaa"].status, "ok");
        } else {
          assert.equal(failed.ok, false);
          assert.equal(failed.devices["aaaaaaaaaaaaaaaa"].status, "error");
        }
      } finally {
        if (lockedGenerations) {
          for (const entry of await fs.readdir(lockedGenerations).catch(() => [])) {
            await fs.chmod(path.join(lockedGenerations, entry), 0o700).catch(() => {});
          }
          await fs.chmod(lockedGenerations, 0o700).catch(() => {});
        }
      }
    });
  });

  it("shares and resets the process-wide sync engine by resolved data dir", async () => {
    await withTempDir(async (dir) => {
      const dataDir = path.join(dir, "plugin-data");
      resetSharedSyncEngines();
      try {
        const first = getSharedSyncEngine({ dataDir, magpieConfigDir: dir, env: {} });
        const second = getSharedSyncEngine({ dataDir, magpieConfigDir: dir, env: {} });
        assert.equal(first, second);

        resetSharedSyncEngines();
        const third = getSharedSyncEngine({ optionDataDir: dataDir, magpieConfigDir: dir, env: {}, homeDir: dir });
        assert.notEqual(third, first);
        assert.equal(third.dataDir, first.dataDir);
      } finally {
        resetSharedSyncEngines();
      }
    });
  });
});

describe("relay API base resolution (MAGPIE_MULTI_USAGE_GITHUB_API_BASE)", () => {
  it("passes the env override to the relay store with explicit-argument precedence", async () => {
    await withTempDir(async (dir) => {
      const dataDir = path.join(dir, "plugin-data");
      const configDir = path.join(dir, "magpie");
      await fs.mkdir(configDir, { recursive: true });
      await seedRelayConfig(dataDir);

      const captured = [];
      const recordingFactory = (options) => {
        captured.push(options.apiBaseUrl);
        return createStubStoreFactory()({ repo: options.repo, branch: options.branch, prefix: options.prefix });
      };

      const envEngine = createSyncEngine({
        dataDir,
        magpieConfigDir: configDir,
        env: { [GITHUB_API_BASE_ENV]: "http://127.0.0.1:8089" },
        storeFactory: recordingFactory,
      });
      await envEngine.pushLocal({ force: true, skipIngest: true });
      assert.deepEqual(captured, ["http://127.0.0.1:8089/"]);

      const explicitEngine = createSyncEngine({
        dataDir,
        magpieConfigDir: configDir,
        apiBaseUrl: "http://explicit.example",
        env: { [GITHUB_API_BASE_ENV]: "http://127.0.0.1:8089" },
        storeFactory: recordingFactory,
      });
      await explicitEngine.pushLocal({ force: true, skipIngest: true });
      assert.equal(captured[1], "http://explicit.example");

      const defaultEngine = createSyncEngine({
        dataDir,
        magpieConfigDir: configDir,
        env: {},
        storeFactory: recordingFactory,
      });
      await defaultEngine.pushLocal({ force: true, skipIngest: true });
      assert.equal(captured[2], "https://api.github.com");
    });
  });

  it("surfaces GITHUB_API_BASE_INVALID on push, pull, and test-connection without building a store", async () => {
    await withTempDir(async (dir) => {
      const dataDir = path.join(dir, "plugin-data");
      const configDir = path.join(dir, "magpie");
      await fs.mkdir(configDir, { recursive: true });
      await seedRelayConfig(dataDir);
      const paths = getConfigPaths(dataDir);

      let factoryCalls = 0;
      const engine = createSyncEngine({
        dataDir,
        magpieConfigDir: configDir,
        env: { [GITHUB_API_BASE_ENV]: "ftp://relay.example" },
        storeFactory: () => {
          factoryCalls += 1;
          return createStubStoreFactory()();
        },
      });

      const pushed = await engine.pushLocal({ force: true, skipIngest: true });
      assert.equal(pushed.ok, false);
      assert.equal(pushed.code, "GITHUB_API_BASE_INVALID");
      assert.ok(pushed.error.includes(GITHUB_API_BASE_ENV));
      let state = JSON.parse(await fs.readFile(paths.stateFile, "utf8"));
      assert.ok(state.lastPushError.includes(GITHUB_API_BASE_ENV));
      assert.ok(state.lastPushAttemptAt);

      const pulled = await engine.pullRemote();
      assert.equal(pulled.ok, false);
      assert.equal(pulled.code, "GITHUB_API_BASE_INVALID");
      state = JSON.parse(await fs.readFile(paths.stateFile, "utf8"));
      assert.ok(state.lastPullError.includes(GITHUB_API_BASE_ENV));
      assert.ok(state.lastPullAttemptAt);

      const tested = await engine.testConnection({});
      assert.equal(tested.ok, false);
      assert.equal(tested.code, "GITHUB_API_BASE_INVALID");
      state = JSON.parse(await fs.readFile(paths.stateFile, "utf8"));
      assert.ok(state.lastConnectionTestError.includes(GITHUB_API_BASE_ENV));
      assert.ok(state.lastConnectionTestAt);

      assert.equal(factoryCalls, 0);
    });
  });

  it("records scheduled relay validation failures through the normal push and pull paths", async () => {
    await withTempDir(async (dir) => {
      const now = Date.parse("2026-11-28T00:00:00Z");
      const env = { [GITHUB_API_BASE_ENV]: "ftp://relay.example" };
      let tick = now;
      await seedRelayConfig(dir);
      const engine = createSyncEngine({
        dataDir: dir,
        magpieConfigDir: path.join(dir, "magpie"),
        env,
        now: () => tick,
        storeFactory() {
          assert.fail("invalid relay configuration must fail before creating a store");
        },
      });
      const { stateFile } = getConfigPaths(dir);

      await engine.runScheduledSync();
      tick += 180_000;
      await engine.runScheduledSync();
      const invalidBase = JSON.parse(await fs.readFile(stateFile, "utf8"));
      assert.match(invalidBase.lastPushError, /MAGPIE_MULTI_USAGE_GITHUB_API_BASE/);
      assert.match(invalidBase.lastPullError, /MAGPIE_MULTI_USAGE_GITHUB_API_BASE/);

      env[GITHUB_API_BASE_ENV] = "http://127.0.0.1:8089";
      env.MAGPIE_MULTI_USAGE_GITHUB_TOKEN = "invalid token";
      tick += 180_000;
      await engine.runScheduledSync();
      const invalidToken = JSON.parse(await fs.readFile(stateFile, "utf8"));
      assert.match(invalidToken.lastPushError, /invalid whitespace/);
      assert.match(invalidToken.lastPullError, /invalid whitespace/);
      assert.equal(invalidToken.lastPushAttemptAt, new Date(tick).toISOString());
      assert.equal(invalidToken.lastPullAttemptAt, new Date(tick).toISOString());
    });
  });

  it("never leaks an API base that embeds a credential into results or state", async () => {
    await withTempDir(async (dir) => {
      const dataDir = path.join(dir, "plugin-data");
      const configDir = path.join(dir, "magpie");
      await fs.mkdir(configDir, { recursive: true });
      await seedRelayConfig(dataDir);
      const paths = getConfigPaths(dataDir);
      const leakyValue = "https://github_pat_leaky_sentinel_9999@@@invalid";

      const engine = createSyncEngine({
        dataDir,
        magpieConfigDir: configDir,
        env: { [GITHUB_API_BASE_ENV]: leakyValue },
        storeFactory: () => {
          throw new Error("store must not be constructed");
        },
      });

      const pushed = await engine.pushLocal({ force: true, skipIngest: true });
      assert.equal(pushed.code, "GITHUB_API_BASE_INVALID");
      assert.equal(pushed.error.includes("github_pat_leaky_sentinel_9999"), false);
      const stateText = await fs.readFile(paths.stateFile, "utf8");
      assert.equal(stateText.includes("github_pat_leaky_sentinel_9999"), false);
    });
  });

  it("keeps push and pull state per relay API base for the same repository id", async () => {
    await withTempDir(async (dir) => {
      const dataDir = path.join(dir, "plugin-data");
      const configDir = path.join(dir, "magpie");
      await fs.mkdir(configDir, { recursive: true });
      await fs.writeFile(
        path.join(configDir, "usage-computer.json"),
        JSON.stringify({ id: "1111111111111111", name: "Two Host Switch" }),
        "utf8",
      );
      await saveConfig(dataDir, {
        repo: "owner/same-id-repo",
        pushEnabled: true,
        pushIntervalSec: 300,
      });
      await saveGitHubToken(dataDir, "github_pat_two_host_token");

      const localRows = [
        {
          id: "switch_1",
          t: "2026-11-28T01:00:00Z",
          agent: "claude",
          provider: "anthropic",
          model: "claude-sonnet-4",
          in: 1000,
          out: 200,
          cache_read: 0,
          cache_write: 0,
          cost: 0.1,
          status: 200,
        },
      ];
      const magpieServer = http.createServer((req, res) => {
        const url = new URL(req.url, "http://127.0.0.1");
        res.setHeader("Content-Type", "application/json");
        const cursor = url.searchParams.get("cursor");
        res.end(JSON.stringify({
          rows: cursor === "start" ? localRows : [],
          deleted: [],
          next_cursor: "c_1",
          has_more: false,
        }));
      });
      await new Promise((resolve) => magpieServer.listen(0, "127.0.0.1", resolve));
      const gatewayBaseUrl = `http://127.0.0.1:${magpieServer.address().port}`;

      // Two installations expose the SAME repository id, branch, and prefix.
      const fakeA = createFakeGitHubServer({
        repos: { "owner/same-id-repo": { id: 424242, private: true, empty: true, defaultBranch: "main" } },
        expectedToken: "github_pat_two_host_token",
      });
      const fakeB = createFakeGitHubServer({
        repos: { "owner/same-id-repo": { id: 424242, private: true, empty: true, defaultBranch: "main" } },
        expectedToken: "github_pat_two_host_token",
      });
      const hostA = await fakeA.listen();
      const hostB = await fakeB.listen();

      try {
        const engineA = createSyncEngine({
          dataDir,
          magpieConfigDir: configDir,
          gatewayBaseUrl,
          apiBaseUrl: hostA,
          timeZone: "UTC",
          env: {},
        });
        const publishedA = await engineA.pushLocal({ force: true });
        assert.equal(publishedA.ok, true);
        assert.equal(publishedA.pushed, true);
        const patchesA = fakeA.operations.filter((o) => o.method === "PATCH").length;
        assert.ok(patchesA >= 1);

        // Remote device R exists only on host A; A's pull must cache it under
        // A's API-base-scoped target key and A's summary must aggregate it.
        seedRemoteDevice(fakeA, "owner/same-id-repo", {
          deviceId: "2222222222222222",
          displayName: "Remote R",
          revision: 1,
          rows: [
            {
              id: "r_nov_1",
              t: "2026-11-28T02:00:00Z",
              agent: "codex",
              provider: "openai",
              model: "gpt-5",
              in: 300,
              out: 50,
              cache_read: 0,
              cache_write: 0,
              cost: 0.03,
              status: 200,
            },
          ],
        });
        const pulledA = await engineA.pullRemote();
        assert.equal(pulledA.ok, true);
        assert.equal(pulledA.devices["2222222222222222"].status, "ok");
        const summaryA = await engineA.getSummary({ range: "all", todayDay: "2026-11-28" });
        // Local 1200 (1000+200) + Remote R 350 (300+50).
        assert.equal(summaryA.totals.totalTokens, 1550);

        // The second installation must publish its own first snapshot rather
        // than reporting up_to_date off the first host's pushed state.
        const engineB = createSyncEngine({
          dataDir,
          magpieConfigDir: configDir,
          gatewayBaseUrl,
          apiBaseUrl: hostB,
          timeZone: "UTC",
          env: {},
        });
        const publishedB = await engineB.pushLocal({ force: true });
        assert.equal(publishedB.ok, true);
        assert.equal(publishedB.pushed, true);
        assert.equal(publishedB.revision, 1);
        assert.ok(publishedB.writtenMonths.length > 0);
        const patchesB = fakeB.operations.filter((o) => o.method === "PATCH").length;
        assert.ok(patchesB >= 1);

        // B's pull and summary must stay scoped to B's own cache: device R,
        // cached under A's base-scoped target key, must never leak into B.
        const pulledB = await engineB.pullRemote();
        assert.equal(pulledB.ok, true);
        const summaryB = await engineB.getSummary({ range: "all", todayDay: "2026-11-28" });
        assert.equal(summaryB.totals.totalTokens, 1200);
      } finally {
        await fakeA.close();
        await fakeB.close();
        await new Promise((resolve) => magpieServer.close(resolve));
      }
    });
  });

  it("returns the typed resolver failure even when state cannot be recorded", async () => {
    await withTempDir(async (dir) => {
      const dataDir = path.join(dir, "plugin-data");
      const configDir = path.join(dir, "magpie");
      await fs.mkdir(configDir, { recursive: true });
      await seedRelayConfig(dataDir);
      const paths = getConfigPaths(dataDir);
      // Corrupt state: updateState must fail, but the typed result must survive.
      await fs.mkdir(path.dirname(paths.stateFile), { recursive: true });
      await fs.writeFile(paths.stateFile, "not json at all", "utf8");

      const engine = createSyncEngine({
        dataDir,
        magpieConfigDir: configDir,
        env: { [GITHUB_API_BASE_ENV]: "ftp://relay.example" },
        storeFactory: () => {
          throw new Error("store must not be constructed");
        },
      });

      const pushed = await engine.pushLocal({ force: true, skipIngest: true });
      assert.equal(pushed.ok, false);
      assert.equal(pushed.code, "GITHUB_API_BASE_INVALID");
      assert.ok(pushed.error.includes("relay state update failed"));
      // The corrupt state file stays preserved for diagnosis.
      assert.equal(await fs.readFile(paths.stateFile, "utf8"), "not json at all");

      // Pull without usage-computer.json resolves identity from (corrupt)
      // state; the typed relay failure must still win over STATE_READ_ERROR.
      const pulled = await engine.pullRemote();
      assert.equal(pulled.ok, false);
      assert.equal(pulled.code, "GITHUB_API_BASE_INVALID");
    });
  });

  it("records the typed failure on the headless debounced push path", async () => {
    await withTempDir(async (dir) => {
      const dataDir = path.join(dir, "plugin-data");
      const configDir = path.join(dir, "magpie");
      await fs.mkdir(configDir, { recursive: true });
      await seedRelayConfig(dataDir);
      const paths = getConfigPaths(dataDir);

      const engine = createSyncEngine({
        dataDir,
        magpieConfigDir: configDir,
        env: { [GITHUB_API_BASE_ENV]: "not a url" },
        storeFactory: () => {
          throw new Error("store must not be constructed");
        },
      });

      const scheduled = await engine.scheduleDebouncedPush();
      assert.equal(scheduled.ok, false);
      assert.equal(scheduled.code, "GITHUB_API_BASE_INVALID");
      const state = JSON.parse(await fs.readFile(paths.stateFile, "utf8"));
      assert.ok(state.lastPushError.includes(GITHUB_API_BASE_ENV));
      assert.ok(state.lastPushAttemptAt);
    });
  });

  it("evaluates pullIfStale decisions, respects failure cooldowns, advances scheduled baseline, and exposes sync metadata", async () => {
    assert.equal(parseIsoTimestampMs(null), 0);
    assert.equal(parseIsoTimestampMs("   "), 0);
    assert.equal(parseIsoTimestampMs("not-a-date"), 0);
    assert.equal(parseIsoTimestampMs("1970-01-01T00:00:00.000Z"), 0);
    assert.equal(parseIsoTimestampMs("2026-11-28T00:00:00.000Z"), Date.parse("2026-11-28T00:00:00.000Z"));

    assert.deepEqual(getAutoPullDecision(), { due: false, reason: "not_configured" });
    assert.deepEqual(
      getAutoPullDecision({ config: { repo: "owner/repo", autoSyncIntervalMin: 0 }, state: {}, nowMs: 1000 }),
      { due: false, reason: "manual_sync" },
    );
    assert.deepEqual(
      getAutoPullDecision({ config: { repo: "owner/repo", autoSyncIntervalMin: 3 }, state: {}, nowMs: 1000 }),
      { due: true, reason: "never_pulled" },
    );
    const t0 = Date.parse("2026-11-28T03:00:00.000Z");
    const scope = buildConfigScopeKey({ repo: "owner/repo" });
    const freshState = { pullActivityByScope: { [scope]: new Date(t0).toISOString() } };
    assert.deepEqual(
      getAutoPullDecision({
        config: { repo: "owner/repo", autoSyncIntervalMin: 3 },
        state: freshState,
        nowMs: t0 + 60_000,
      }),
      { due: false, reason: "fresh" },
    );
    assert.deepEqual(
      getAutoPullDecision({
        config: { repo: "owner/repo", autoSyncIntervalMin: 3 },
        state: freshState,
        nowMs: t0 + 179_999,
      }),
      { due: false, reason: "fresh" },
    );
    assert.deepEqual(
      getAutoPullDecision({
        config: { repo: "owner/repo", autoSyncIntervalMin: 3 },
        state: freshState,
        nowMs: t0 + 180_000,
      }),
      { due: true, reason: "stale" },
    );
    assert.deepEqual(
      getAutoPullDecision({
        config: { repo: "owner/repo", autoSyncIntervalMin: 3 },
        state: freshState,
        nowMs: t0 - 1_000,
      }),
      { due: true, reason: "stale" },
    );

    await withTempDir(async (dir) => {
      const dataDir = path.join(dir, "plugin-data");
      const magpieDir = path.join(dir, "magpie");
      await fs.mkdir(magpieDir, { recursive: true });
      await fs.writeFile(
        path.join(magpieDir, "usage-computer.json"),
        JSON.stringify({ id: "1111111111111111", name: "Local" }),
        "utf8",
      );

      let clock = Date.parse("2026-11-28T03:00:00.000Z");
      let listCalls = 0;
      let failList = false;

      const snapshot = buildMonthlySnapshot({
        deviceId: "2222222222222222",
        month: "2026-11",
        rows: [normalizeFeedRow({
          id: "r_1",
          t: "2026-11-28T02:00:00Z",
          agent: "codex",
          provider: "openai",
          model: "gpt-5",
          in: 120,
          out: 30,
          cache_read: 0,
          cache_write: 0,
          cost: 0.02,
          status: 200,
        }, { timeZone: "UTC" })],
        revision: 1,
        updatedAt: "2026-11-28T02:05:00.000Z",
      }).snapshot;
      const manifest = buildDeviceManifest({
        deviceId: "2222222222222222",
        displayName: "Remote",
        revision: 1,
        snapshots: [snapshot],
      });

      const engine = createSyncEngine({
        dataDir,
        magpieConfigDir: magpieDir,
        gatewayBaseUrl: "http://127.0.0.1:3425",
        env: {},
        now: () => clock,
        fetchImpl: async () => Response.json({ rows: [], deleted: [], next_cursor: "empty", has_more: false }),
        storeFactory: createStubStoreFactory((target) => ({
          listDeviceIds: async () => {
            listCalls += 1;
            if (failList) {
              const err = new Error("GitHub unavailable");
              err.code = "REMOTE_LIST_FAILED";
              throw err;
            }
            return { deviceIds: ["2222222222222222"], target };
          },
          fetchDeviceManifest: async () => ({ status: "ok", manifest, etag: '"r1"' }),
          fetchDeviceMonth: async () => ({ status: "ok", snapshot }),
        })),
      });

      // 1. Unconfigured repo skips pullIfStale without touching remote store.
      const unconfigured = await engine.refresh({ push: false, pull: false, pullIfStale: true, forcePush: false });
      assert.equal(unconfigured.pull.skipped, true);
      assert.equal(unconfigured.pull.reason, "not_configured");
      assert.equal(unconfigured.summary.sync.autoSyncIntervalMin, 3);
      assert.equal(unconfigured.summary.sync.lastPullAttemptAt, null);
      assert.equal(listCalls, 0);

      // 2. Manual mode (autoSyncIntervalMin: 0) skips pullIfStale without touching remote store.
      await saveConfig(dataDir, { repo: "owner/stub-repo", autoSyncIntervalMin: 0 });
      await saveGitHubToken(dataDir, "github_pat_pull_if_stale_1234");
      const manual = await engine.refresh({ push: false, pull: false, pullIfStale: true, forcePush: false });
      assert.equal(manual.pull.skipped, true);
      assert.equal(manual.pull.reason, "manual_sync");
      assert.equal(manual.summary.sync.autoSyncIntervalMin, 0);
      assert.equal(listCalls, 0);

      // 3. Enabled interval pulls once on never_pulled (even with default forcePush: true).
      await saveConfig(dataDir, { autoSyncIntervalMin: 3, pushEnabled: false });
      const firstPull = await engine.refresh({ push: false, pull: false, pullIfStale: true });
      assert.equal(firstPull.pull.ok, true);
      assert.equal(firstPull.pull.skipped, false);
      assert.equal(firstPull.summary.totals.totalTokens, 150);
      assert.equal(firstPull.summary.sync.autoSyncIntervalMin, 3);
      assert.equal(firstPull.summary.sync.lastPullAt, new Date(clock).toISOString());
      assert.equal(listCalls, 1);

      // 4. Right after pullIfStale, scheduled sync does not double-pull and immediate pullIfStale is fresh.
      clock += 60_000;
      await engine.runScheduledSync();
      const fresh = await engine.refresh({ push: false, pull: false, pullIfStale: true, forcePush: false });
      assert.equal(fresh.pull.skipped, true);
      assert.equal(fresh.pull.reason, "fresh");
      assert.equal(listCalls, 1);

      // 5. After the interval elapses, pullIfStale triggers again; on failure, lastPullAttemptAt enforces cooldown.
      clock += 120_000;
      failList = true;
      const failed = await engine.refresh({ push: false, pull: false, pullIfStale: true, forcePush: false });
      assert.equal(failed.pull.ok, false);
      assert.equal(failed.pull.skipped, false);
      assert.equal(failed.summary.sync.lastPullAttemptAt, new Date(clock).toISOString());
      assert.equal(failed.summary.sync.lastPullError, "GitHub unavailable");
      assert.equal(listCalls, 2);

      // Within cooldown after failure, pullIfStale skips as fresh with zero extra remote calls.
      clock += 30_000;
      const cooledDown = await engine.refresh({ push: false, pull: false, pullIfStale: true, forcePush: false });
      assert.equal(cooledDown.pull.skipped, true);
      assert.equal(cooledDown.pull.reason, "fresh");
      assert.equal(listCalls, 2);
    });
  });

  it("supports remote-only refresh without a duplicate ingest or no-op summary rebuild", async () => {
    await withTempDir(async (dir) => {
      const dataDir = path.join(dir, "plugin-data");
      const magpieDir = path.join(dir, "magpie");
      await fs.mkdir(magpieDir, { recursive: true });
      await fs.writeFile(
        path.join(magpieDir, "usage-computer.json"),
        JSON.stringify({ id: "1111111111111111", name: "Local" }),
        "utf8",
      );

      let clock = Date.parse("2026-11-28T03:00:00.000Z");
      let ingestCalls = 0;
      let listCalls = 0;
      let failList = false;
      const engine = createSyncEngine({
        dataDir,
        magpieConfigDir: magpieDir,
        gatewayBaseUrl: "http://127.0.0.1:3425",
        env: {},
        now: () => clock,
        fetchImpl: async () => {
          ingestCalls += 1;
          return Response.json({ rows: [], deleted: [], next_cursor: "empty", has_more: false });
        },
        storeFactory: createStubStoreFactory((target) => ({
          listAuthoritativeDeviceIds: async () => {
            listCalls += 1;
            if (failList) {
              const err = new Error("GitHub unavailable");
              err.code = "REMOTE_LIST_FAILED";
              throw err;
            }
            return { target, authoritative: true, deviceIds: [] };
          },
        })),
      });
      await saveConfig(dataDir, { repo: "owner/stub-repo", autoSyncIntervalMin: 3, pushEnabled: false });
      await saveGitHubToken(dataDir, "github_pat_remote_only_1234");

      // Boot's local refresh ingests once and builds the first summary.
      const local = await engine.refresh({ push: false, pull: false, forcePush: false });
      assert.equal(local.local.ok, true);
      assert.ok(local.summary);
      assert.equal(ingestCalls, 1);

      // A due remote-only pull reuses that ingest and still rebuilds the summary.
      const due = await engine.refresh({ ingest: false, push: false, pull: false, pullIfStale: true, forcePush: false });
      assert.equal(due.pull.ok, true);
      assert.equal(due.pull.skipped, false);
      assert.ok(due.summary);
      assert.equal(ingestCalls, 1);
      assert.equal(listCalls, 1);

      // A fresh remote-only pull changes nothing, so it neither ingests nor rebuilds.
      const fresh = await engine.refresh({ ingest: false, push: false, pull: false, pullIfStale: true, forcePush: false });
      assert.equal(fresh.pull.skipped, true);
      assert.equal(fresh.pull.reason, "fresh");
      assert.equal(fresh.summary, null);
      assert.equal(ingestCalls, 1);
      assert.equal(listCalls, 1);

      // No pull at all also changes nothing.
      const idle = await engine.refresh({ ingest: false, push: false, pull: false, forcePush: false });
      assert.equal(idle.summary, null);
      assert.equal(ingestCalls, 1);

      // A remote-only refresh never publishes stale local data.
      const skippedPush = await engine.refresh({ ingest: false, push: true, pull: false, forcePush: false });
      assert.equal(skippedPush.push.skipped, true);
      assert.equal(skippedPush.push.reason, "ingest_skipped");
      assert.equal(skippedPush.summary, null);
      assert.equal(ingestCalls, 1);

      // A failed remote pull is not a no-op: its summary surfaces the failure.
      clock += 200_000;
      failList = true;
      const failed = await engine.refresh({ ingest: false, push: false, pull: false, pullIfStale: true, forcePush: false });
      assert.equal(failed.pull.ok, false);
      assert.equal(failed.pull.skipped, false);
      assert.equal(failed.summary.sync.lastPullError, "GitHub unavailable");
      assert.equal(ingestCalls, 1);
    });
  });

  it("keeps ranged summaries equivalent to full ledger aggregation and preserves device coverage", async () => {
    await withTempDir(async (dataDir) => {
      const magpieConfigDir = path.join(dataDir, "magpie");
      const { localMonthsDir } = getConfigPaths(dataDir);
      await fs.mkdir(magpieConfigDir);
      await fs.mkdir(localMonthsDir);
      await fs.writeFile(path.join(magpieConfigDir, "usage-computer.json"), JSON.stringify({ id: "1111111111111111" }));
      for (const [month, days] of [
        ["2026-09", ["30"]],
        ["2026-11", ["07", "08", "30"]],
        ["2026-12", ["01", "02", "06", "07"]],
      ]) {
        const rows = Object.fromEntries(days.map((day) => [day, normalizeFeedRow({
          id: day,
          t: `${month}-${day}T08:00:00Z`,
          model: `model-${day}`,
          in: 10,
          via: day === "01" ? "forwarded" : "",
        }, { timeZone: "UTC" })]));
        await fs.writeFile(path.join(localMonthsDir, `${month}.json`), JSON.stringify({ rows }), { mode: 0o600 });
      }
      const engine = createSyncEngine({ dataDir, magpieConfigDir, timeZone: "UTC" });
      for (const range of ["today", "7d", "30d", "all"]) {
        const options = { range, todayDay: "2026-12-06" };
        const summary = await engine.getSummary(options);
        const inspected = await engine.inspectState(options);
        assert.deepEqual(summary, inspected.summary);
        assert.equal(inspected.localSnapshots[0].days["2026-09-30"].calls, 1);
        assert.deepEqual(summary.devices[0].coverage, {
          firstDay: "2026-09-30",
          lastDay: "2026-12-07",
        });
      }
      const historicalMonth = path.join(localMonthsDir, "2026-09.json");
      const ledger = JSON.parse(await fs.readFile(historicalMonth, "utf8"));
      ledger.rows["30"].cost = { toString: null, valueOf: null };
      await fs.writeFile(historicalMonth, JSON.stringify(ledger));
      const options = { range: "7d", todayDay: "2026-12-06" };
      await assert.rejects(() => engine.inspectState(options), TypeError);
      await assert.rejects(() => engine.getSummary(options), TypeError);
    });
  });

  it("supports read-only inspectState() and non-mutating testConnection({ recordState: false })", async () => {
    await withTempDir(async (dir) => {
      const dataDir = path.join(dir, "plugin-data");
      const magpieConfigDir = path.join(dir, "magpie-config");
      await fs.mkdir(magpieConfigDir, { recursive: true });

      const engine = createSyncEngine({
        dataDir,
        magpieConfigDir,
        now: () => Date.parse("2026-12-06T00:00:00Z"),
        timeZone: "UTC",
        storeFactory: () => ({
          testConnection: async () => {
            throw new Error("connection boom");
          },
        }),
      });

      const uninit = await engine.inspectState({ persistFallback: false });
      assert.equal(uninit.identity.deviceId, null);
      assert.equal(uninit.summary.devices[0].deviceId, null);
      assert.equal(uninit.summary.devices[0].status, "empty");
      await assert.rejects(() => fs.stat(dataDir), { code: "ENOENT" });

      const testResult = await engine.testConnection({ recordState: false });
      assert.equal(testResult.ok, false);
      assert.equal(testResult.error, "connection boom");
      await assert.rejects(() => fs.stat(dataDir), { code: "ENOENT" });

      // Invalid relay base falls back inside inspectState(), and recordState=true tolerates unrecorded state failure.
      await saveConfig(dataDir, { repo: "owner/invalid-base" });
      await fs.writeFile(getConfigPaths(dataDir).stateFile, "{corrupt-json", { mode: 0o600 });
      const badBaseEngine = createSyncEngine({
        dataDir,
        magpieConfigDir,
        env: { [GITHUB_API_BASE_ENV]: "ftp://invalid-base" },
        storeFactory: () => ({
          testConnection: async () => {
            throw new Error("connection failed");
          },
        }),
      });
      await assert.rejects(
        () => badBaseEngine.inspectState({ persistFallback: false }),
        { code: "STATE_READ_ERROR" },
      );
      await fs.rm(getConfigPaths(dataDir).stateFile, { force: true });
      const cleanEngine = createSyncEngine({
        dataDir,
        magpieConfigDir,
        env: {},
      });
      const expectedScopeKey = (await cleanEngine.inspectState({ persistFallback: false })).scopeKey;
      const inspectedInvalidBase = await badBaseEngine.inspectState({ persistFallback: false });
      assert.equal(inspectedInvalidBase.scopeKey, expectedScopeKey);

      await fs.rm(getConfigPaths(dataDir).stateFile, { force: true });
      await fs.mkdir(getConfigPaths(dataDir).stateFile, { recursive: true, mode: 0o700 });
      const stateWriteFail = await badBaseEngine.testConnection({ recordState: true });
      assert.equal(stateWriteFail.ok, false);
      assert.equal(stateWriteFail.code, "GITHUB_API_BASE_INVALID");
    });
  });

  it("pins publishing identity per target after usage-computer.json appears and prunes deleted remote cache entries authoritatively", async () => {
    await withTempDir(async (dir) => {
      const localDataDir = path.join(dir, "local-data");
      const localMagpieDir = path.join(dir, "local-magpie");
      const viewerDataDir = path.join(dir, "viewer-data");
      const viewerMagpieDir = path.join(dir, "viewer-magpie");
      await fs.mkdir(localMagpieDir, { recursive: true, mode: 0o700 });
      await fs.mkdir(viewerMagpieDir, { recursive: true, mode: 0o700 });

      const peerA = "aaaaaaaaaaaaaaaa";
      const peerB = "bbbbbbbbbbbbbbbb";
      const newMagpieId = "9999999999999999";
      await fs.writeFile(
        path.join(viewerMagpieDir, "usage-computer.json"),
        JSON.stringify({ id: "cccccccccccccccc", name: "Viewer Box" }),
        { mode: 0o600 },
      );

      assert.deepEqual(
        resolvePinnedPublishIdentity({ deviceId: null, source: "uninitialized" }, null),
        { deviceId: null, source: "uninitialized", pinned: false, resolvedDeviceId: null, resolvedSource: "uninitialized" },
      );

      const fakeGitHub = createFakeGitHubServer({
        repos: {
          "owner/relay": { private: true, empty: true, defaultBranch: "main" },
        },
        expectedToken: "github_pat_pin_prune_token_123",
      });
      const apiBaseUrl = await fakeGitHub.listen();
      try {
        // 1. Publish initially with fallback identity (no usage-computer.json yet), alongside two peer devices.
        const rowNov = normalizeFeedRow({
          id: "u1", seq: 1, t: "2026-11-28T10:00:00Z", agent: "claude", provider: "anthropic", model: "claude-sonnet", input: 100, output: 50, total_tokens: 150, cost_usd: 0.01,
        }, { timeZone: "UTC" });
        const feedRows = [{
          id: rowNov.id,
          seq: 1,
          t: "2026-11-28T10:00:00Z",
          agent: "claude",
          provider: "anthropic",
          model: "claude-sonnet",
          input: 100,
          output: 50,
          total_tokens: 150,
          cost_usd: 0.01,
        }];

        await saveConfig(localDataDir, { repo: "owner/relay", branch: "main", pushEnabled: true, deviceName: "Server A" });
        await saveGitHubToken(localDataDir, "github_pat_pin_prune_token_123");
        const gateway = http.createServer((req, res) => {
          const url = new URL(req.url, "http://127.0.0.1");
          const cursor = url.searchParams.get("cursor") || "start";
          const offset = cursor === "start" ? 0 : Number(cursor.replace(/^c_/, "")) || 0;
          res.setHeader("Content-Type", "application/json");
          res.end(JSON.stringify({
            rows: feedRows.slice(offset),
            deleted: [],
            next_cursor: `c_${feedRows.length}`,
            has_more: false,
          }));
        });
        await new Promise((resolve) => gateway.listen(0, "127.0.0.1", resolve));
        const gatewayUrl = `http://127.0.0.1:${gateway.address().port}`;
        try {
          const localEngine = createSyncEngine({
            dataDir: localDataDir,
            magpieConfigDir: localMagpieDir,
            apiBaseUrl,
            gatewayBaseUrl: gatewayUrl,
            timeZone: "UTC",
            now: () => Date.parse("2026-12-06T00:00:00Z"),
          });

          const firstPush = await localEngine.pushLocal({ force: true });
          assert.equal(firstPush.pushed, true);
          assert.equal(firstPush.pinned, false);
          const originalId = firstPush.deviceId;
          assert.match(originalId, /^[0-9a-f]{32}$/);

          // Now Magpie creates usage-computer.json with a brand-new ID: publisher MUST remain pinned to originalId.
          await fs.writeFile(
            path.join(localMagpieDir, "usage-computer.json"),
            JSON.stringify({ id: newMagpieId, name: "New Magpie Name" }),
            { mode: 0o600 },
          );
          const upToDatePinned = await localEngine.pushLocal({ force: true });
          assert.equal(upToDatePinned.pushed, false);
          assert.equal(upToDatePinned.reason, "up_to_date");
          assert.equal(upToDatePinned.deviceId, originalId);
          assert.equal(upToDatePinned.pinned, true);

          // Add another usage row so a real second commit runs: still publishes ONLY to originalId.
          feedRows.push({
            id: "u2",
            seq: 2,
            t: "2026-12-01T10:00:00Z",
            agent: "claude",
            provider: "anthropic",
            model: "claude-sonnet",
            input: 200,
            output: 80,
            total_tokens: 280,
            cost_usd: 0.02,
          });
          const secondPush = await localEngine.pushLocal({ force: true });
          assert.equal(secondPush.pushed, true);
          assert.equal(secondPush.revision, 2);
          assert.equal(secondPush.deviceId, originalId);
          assert.equal(secondPush.pinned, true);

          const repoFiles = fakeGitHub.repoStates.get("owner/relay").files;
          assert.equal(Array.from(repoFiles.keys()).some((p) => p.includes(newMagpieId)), false);
          assert.equal(repoFiles.has(`devices/${originalId}/manifest.json`), true);

          const inspectedPinned = await localEngine.inspectState({ persistFallback: false });
          assert.equal(inspectedPinned.identity.deviceId, originalId);
          assert.equal(inspectedPinned.identity.pinned, true);
          assert.equal(inspectedPinned.identity.resolvedDeviceId, newMagpieId);

          const pullSelfCheck = await localEngine.pullRemote();
          assert.equal(pullSelfCheck.devices[originalId], undefined);
        } finally {
          await new Promise((resolve) => gateway.close(resolve));
        }

        // 2. Seed peerA and peerB on GitHub and pull onto viewer, then delete peerB on GitHub.
        seedRemoteDevice(fakeGitHub, "owner/relay", {
          deviceId: peerA,
          displayName: "Peer Alpha",
          rows: [{ id: "pa1", seq: 1, t: "2026-12-01T08:00:00Z", agent: "codex", provider: "openai", model: "gpt-5", input: 50, output: 10, total_tokens: 60, cost_usd: 0.01 }],
        });
        seedRemoteDevice(fakeGitHub, "owner/relay", {
          deviceId: peerB,
          displayName: "Peer Beta (duplicate)",
          rows: [{ id: "pb1", seq: 1, t: "2026-12-01T09:00:00Z", agent: "codex", provider: "openai", model: "gpt-5", input: 50, output: 10, total_tokens: 60, cost_usd: 0.01 }],
        });
        // Seed commits/tree in fakeGitHub so listAuthoritativeDeviceIds sees seeded files.
        const relayState = fakeGitHub.repoStates.get("owner/relay");
        relayState.branchExists = true;
        relayState.empty = false;
        const seededTreeSha = `tree-${Date.now()}`;
        relayState.trees.set(seededTreeSha, new Map(relayState.files));
        relayState.commits.set(relayState.headSha, { sha: relayState.headSha, tree: { sha: seededTreeSha }, parents: [] });
        relayState.baseTreeSha = seededTreeSha;

        await saveConfig(viewerDataDir, { repo: "owner/relay", branch: "main", pushEnabled: false });
        await saveGitHubToken(viewerDataDir, "github_pat_pin_prune_token_123");
        const viewerEngine = createSyncEngine({
          dataDir: viewerDataDir,
          magpieConfigDir: viewerMagpieDir,
          apiBaseUrl,
          gatewayBaseUrl: "http://127.0.0.1:1",
          timeZone: "UTC",
          now: () => Date.parse("2026-12-06T00:00:00Z"),
        });

        const firstPull = await viewerEngine.pullRemote();
        assert.equal(firstPull.ok, true);
        assert.ok(firstPull.devices[peerA]);
        assert.ok(firstPull.devices[peerB]);

        // Delete peerB on GitHub; viewer pullRemote() must prune it from state & disk.
        fakeGitHub.deletePrefix("owner/relay", `devices/${peerB}`);
        const prunedPull = await viewerEngine.pullRemote();
        assert.equal(prunedPull.ok, true);
        assert.deepEqual(prunedPull.prunedDevices, [peerB]);

        const viewerSummary = await viewerEngine.getSummary({ range: "all" });
        assert.equal(viewerSummary.devices.some((d) => d.deviceId === peerB), false);
        assert.equal(viewerSummary.devices.some((d) => d.deviceId === peerA), true);

        const viewerState = JSON.parse(await fs.readFile(getConfigPaths(viewerDataDir).stateFile, "utf8"));
        const targetKey = Object.values(viewerState.scopeTargetMap)[0];
        const targetCacheDir = path.join(getConfigPaths(viewerDataDir).remoteCacheDir, targetKey);
        await assert.rejects(() => fs.lstat(path.join(targetCacheDir, peerB)), { code: "ENOENT" });

        // Zombie-resurrection guard: a leftover dir under remote-cache/<targetKey>/ must not reappear when authoritative === true.
        await fs.mkdir(path.join(targetCacheDir, peerB, "generations", "g1"), { recursive: true });
        const afterZombieSummary = await viewerEngine.getSummary({ range: "all" });
        assert.equal(afterZombieSummary.devices.some((d) => d.deviceId === peerB), false);
        await fs.rm(path.join(targetCacheDir, peerB), { recursive: true, force: true });

        // Fail-closed / truncated fallback: when Git tree is truncated, pullRemote falls back to listDeviceIds (authoritative=false) without pruning peerA.
        relayState.truncateTrees = true;
        const truncatedPull = await viewerEngine.pullRemote();
        assert.equal(truncatedPull.ok, true);
        assert.deepEqual(truncatedPull.prunedDevices, []);
        assert.ok((await viewerEngine.getSummary({ range: "all" })).devices.some((d) => d.deviceId === peerA));
        relayState.truncateTrees = false;

        // Partial failure + best-effort removeDirSafe error handling:
        // peerC has a directory link on disk while removed remotely, and peerA returns a corrupt manifest.
        const peerC = "dddddddddddddddd";
        seedRemoteDevice(fakeGitHub, "owner/relay", { deviceId: peerC, displayName: "Peer C", rows: [] });
        relayState.trees.set("tree-c", new Map(relayState.files));
        relayState.commits.set(relayState.headSha, { sha: relayState.headSha, tree: { sha: "tree-c" }, parents: [] });
        relayState.baseTreeSha = "tree-c";
        await viewerEngine.pullRemote();

        await fs.rm(path.join(targetCacheDir, peerC), { recursive: true, force: true });
        await fs.symlink(dir, path.join(targetCacheDir, peerC), "junction");
        fakeGitHub.deletePrefix("owner/relay", `devices/${peerC}`);
        relayState.brokenPaths.set(`devices/${peerA}/manifest.json`, "corrupt");

        const partialPull = await viewerEngine.pullRemote();
        assert.equal(partialPull.ok, false);
        assert.deepEqual(partialPull.prunedDevices, [peerC]);
        assert.equal(partialPull.devices[peerA].status, "stale");
        const finalSummary = await viewerEngine.getSummary({ range: "all" });
        assert.equal(finalSummary.devices.some((d) => d.deviceId === peerC), false);
        assert.equal(finalSummary.devices.some((d) => d.deviceId === peerA), true);
      } finally {
        await fakeGitHub.close();
      }
    });
  });

  it("emits structured logger events for ingest, push, pull, identity switch, and scheduled ticks while skipping silentLog", async () => {
    await withTempDir(async (dir) => {
      const dataDir = path.join(dir, "data");
      const magpieDir = path.join(dir, "magpie");
      await fs.mkdir(dataDir, { recursive: true, mode: 0o700 });
      await fs.mkdir(magpieDir, { recursive: true, mode: 0o700 });
      await saveConfig(dataDir, { repo: "owner/log-repo", branch: "main", pushEnabled: true, autoSyncIntervalMin: 3 });
      await saveGitHubToken(dataDir, "github_pat_sync_log_token_123");

      const events = [];
      const mockLogger = {
        log: (level, event, meta) => events.push({ level, event, meta }),
        debug: (event, meta) => events.push({ level: "debug", event, meta }),
        info: (event, meta) => events.push({ level: "info", event, meta }),
        warn: (event, meta) => events.push({ level: "warn", event, meta }),
        error: (event, meta) => events.push({ level: "error", event, meta }),
      };

      const gateway = http.createServer((_req, res) => {
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ rows: [], deleted: [], next_cursor: "c1", has_more: false }));
      });
      await new Promise((resolve) => gateway.listen(0, "127.0.0.1", resolve));
      const gwUrl = `http://127.0.0.1:${gateway.address().port}`;
      let nowMs = Date.parse("2026-12-06T00:00:00Z");

      try {
        const engine = createSyncEngine({
          dataDir,
          magpieConfigDir: magpieDir,
          apiBaseUrl: "https://github.example.invalid",
          gatewayBaseUrl: gwUrl,
          now: () => nowMs,
          logger: null,
          storeFactory: createStubStoreFactory({
            listAuthoritativeDeviceIds: async () => ({
              authoritative: true,
              emptyRepo: false,
              deviceIds: ["eeeeeeeeeeeeeeee"],
              target: { repo: "owner/log-repo", repoId: 1, private: true, branch: "main", prefix: "devices" },
            }),
            fetchDeviceManifest: async () => {
              throw new Error("device unreachable");
            },
          }),
        });
        engine.setLogger(mockLogger);

        const silentPush = await engine.scheduleDebouncedPush();
        assert.equal(silentPush.ok, true);
        assert.equal(events.length, 0);

        await fs.writeFile(
          path.join(magpieDir, "usage-computer.json"),
          JSON.stringify({ id: "ffffffffffffffff", name: "Switched" }),
          { mode: 0o600 },
        );
        nowMs += 400_000;
        await engine.pushLocal({ force: true });
        await engine.pullRemote();
        await engine.runScheduledSync();
        nowMs += 200_000;
        await engine.runScheduledSync();

        assert.equal(events.some((e) => e.event === "ingest.completed"), true);
        assert.equal(events.some((e) => e.event === "identity.switched"), true);
        assert.equal(events.some((e) => e.event === "push.completed" && e.level === "info"), true);
        assert.equal(events.some((e) => e.event === "pull.device_failed"), true);
        assert.equal(events.some((e) => e.event === "pull.completed"), true);
        assert.equal(events.some((e) => e.event === "scheduled.tick"), true);
      } finally {
        await new Promise((resolve) => gateway.close(resolve));
      }
    });
  });

  it("logs accurate ingest.completed counts at info/debug and attaches httpStatus and stage on push/pull failures", async () => {
    assert.deepEqual(extractIngestCounts({ rowsIngested: 3, rowsDeleted: 1 }), { added: 3, deleted: 1 });
    assert.deepEqual(extractIngestCounts({ added: 2, deleted: 4 }), { added: 2, deleted: 4 });
    assert.deepEqual(extractIngestCounts({}), { added: 0, deleted: 0 });
    assert.deepEqual(extractIngestCounts(null), { added: 0, deleted: 0 });

    await withTempDir(async (dir) => {
      const dataDir = path.join(dir, "data");
      const magpieDir = path.join(dir, "magpie");
      await fs.mkdir(dataDir, { recursive: true, mode: 0o700 });
      await fs.mkdir(magpieDir, { recursive: true, mode: 0o700 });
      await saveConfig(dataDir, { repo: "owner/diag-repo", branch: "main", pushEnabled: true });
      await saveGitHubToken(dataDir, "github_pat_diag_token_123");

      const events = [];
      const mockLogger = {
        log: (level, event, meta) => events.push({ level, event, meta }),
        debug: (event, meta) => events.push({ level: "debug", event, meta }),
        info: (event, meta) => events.push({ level: "info", event, meta }),
        warn: (event, meta) => events.push({ level: "warn", event, meta }),
        error: (event, meta) => events.push({ level: "error", event, meta }),
      };

      let feedStep = 0;
      const gateway = http.createServer((_req, res) => {
        res.setHeader("Content-Type", "application/json");
        feedStep += 1;
        if (feedStep === 1) {
          res.end(JSON.stringify({
            rows: [
              { id: "row-1", t: "2026-12-06T01:00:00Z", agent: "claude", provider: "anthropic", model: "claude-sonnet-4", in: 10, out: 5, cost: 0.01, status: 200 },
              { id: "row-2", t: "2026-12-06T02:00:00Z", agent: "claude", provider: "anthropic", model: "claude-sonnet-4", in: 20, out: 8, cost: 0.02, status: 200 },
            ],
            deleted: [],
            next_cursor: "c1",
            has_more: false,
          }));
          return;
        }
        if (feedStep === 2) {
          res.end(JSON.stringify({
            rows: [],
            deleted: [{ id: "row-1" }],
            next_cursor: "c2",
            has_more: false,
          }));
          return;
        }
        res.end(JSON.stringify({ rows: [], deleted: [], next_cursor: "c2", has_more: false }));
      });
      await new Promise((resolve) => gateway.listen(0, "127.0.0.1", resolve));
      const gwUrl = `http://127.0.0.1:${gateway.address().port}`;

      let storeMode = "push_conflict";
      try {
        const engine = createSyncEngine({
          dataDir,
          magpieConfigDir: magpieDir,
          apiBaseUrl: "https://github.example.invalid",
          gatewayBaseUrl: gwUrl,
          logger: mockLogger,
          storeFactory: createStubStoreFactory({
            verifyPrivateRepo: async () => {
              if (storeMode === "verify_forbidden") {
                throw new GitHubStoreError("GITHUB_FORBIDDEN", "forbidden", { status: 403, stage: "verify_repo" });
              }
              return { repo: "owner/diag-repo", repoId: "1", private: true, branch: "main", prefix: "devices", canPush: true };
            },
            publishDevice: async () => {
              throw new GitHubStoreError("GITHUB_CONFLICT", "conflict", { status: 409, stage: "update_ref" });
            },
            listAuthoritativeDeviceIds: async () => {
              if (storeMode === "pull_list_err") {
                throw new GitHubStoreError("GITHUB_HTTP_ERROR", "bad gateway", { status: 502, stage: "get_tree" });
              }
              return {
                authoritative: true,
                emptyRepo: false,
                deviceIds: ["dddddddddddddddd"],
                target: { repo: "owner/diag-repo", repoId: "1", private: true, branch: "main", prefix: "devices" },
              };
            },
            fetchDeviceManifest: async () => {
              throw new GitHubStoreError("GITHUB_FORBIDDEN", "denied", { status: 403, stage: "fetch_manifest" });
            },
          }),
        });

        await engine.ingestLocal();
        await engine.ingestLocal();
        await engine.ingestLocal();

        const ingestEvents = events.filter((e) => e.event === "ingest.completed");
        assert.equal(ingestEvents.length, 3);
        assert.equal(ingestEvents[0].level, "info");
        assert.equal(ingestEvents[0].meta.added, 2);
        assert.equal(ingestEvents[0].meta.deleted, 0);
        assert.equal(ingestEvents[1].level, "info");
        assert.equal(ingestEvents[1].meta.added, 0);
        assert.equal(ingestEvents[1].meta.deleted, 1);
        assert.equal(ingestEvents[2].level, "debug");
        assert.equal(ingestEvents[2].meta.added, 0);
        assert.equal(ingestEvents[2].meta.deleted, 0);

        events.length = 0;
        const pushConflict = await engine.pushLocal({ force: true, skipIngest: true });
        assert.equal(pushConflict.ok, false);
        const pushEvt1 = events.find((e) => e.event === "push.failed");
        assert.equal(pushEvt1.meta.code, "GITHUB_CONFLICT");
        assert.equal(pushEvt1.meta.httpStatus, 409);
        assert.equal(pushEvt1.meta.stage, "update_ref");

        events.length = 0;
        storeMode = "verify_forbidden";
        await engine.pushLocal({ force: true, skipIngest: true });
        const pushEvt2 = events.find((e) => e.event === "push.failed");
        assert.equal(pushEvt2.meta.code, "GITHUB_FORBIDDEN");
        assert.equal(pushEvt2.meta.httpStatus, 403);
        assert.equal(pushEvt2.meta.stage, "verify_repo");

        events.length = 0;
        storeMode = "pull_list_err";
        const pullListErr = await engine.pullRemote();
        assert.equal(pullListErr.ok, false);
        const pullEvt = events.find((e) => e.event === "pull.failed");
        assert.equal(pullEvt.meta.code, "GITHUB_HTTP_ERROR");
        assert.equal(pullEvt.meta.httpStatus, 502);
        assert.equal(pullEvt.meta.stage, "get_tree");

        events.length = 0;
        storeMode = "pull_device_err";
        const pullDeviceErr = await engine.pullRemote();
        assert.equal(pullDeviceErr.ok, false);
        const devEvt = events.find((e) => e.event === "pull.device_failed");
        assert.equal(devEvt.meta.deviceId, "dddddddddddddddd");
        assert.equal(devEvt.meta.code, "GITHUB_FORBIDDEN");
        assert.equal(devEvt.meta.httpStatus, 403);
        assert.equal(devEvt.meta.stage, "fetch_manifest");

        // Error without HTTP status/stage omits httpStatus and stage cleanly
        events.length = 0;
        const badBaseEngine = createSyncEngine({
          dataDir,
          magpieConfigDir: magpieDir,
          env: { [GITHUB_API_BASE_ENV]: "http://user:pass@github.invalid" },
          gatewayBaseUrl: gwUrl,
          logger: mockLogger,
        });
        await badBaseEngine.pushLocal({ force: true, skipIngest: true });
        await badBaseEngine.pullRemote();
        const noMetaPush = events.find((e) => e.event === "push.failed");
        const noMetaPull = events.find((e) => e.event === "pull.failed");
        assert.equal(noMetaPush.meta.code, "GITHUB_API_BASE_INVALID");
        assert.equal(noMetaPull.meta.code, "GITHUB_API_BASE_INVALID");
        assert.equal("httpStatus" in noMetaPush.meta, false);
        assert.equal("stage" in noMetaPush.meta, false);
        assert.equal("httpStatus" in noMetaPull.meta, false);
        assert.equal("stage" in noMetaPull.meta, false);
      } finally {
        await new Promise((resolve) => gateway.close(resolve));
      }
    });
  });

  it("short-circuits unchanged authoritative pulls, self-heals corrupt cache, and validates targetKey", async () => {
    await withTempDir(async (dir) => {
      const dataDir = path.join(dir, "data");
      const magpieDir = path.join(dir, "magpie");
      await fs.mkdir(dataDir, { recursive: true, mode: 0o700 });
      await fs.mkdir(magpieDir, { recursive: true, mode: 0o700 });
      await fs.writeFile(
        path.join(magpieDir, "usage-computer.json"),
        JSON.stringify({ id: "1111111111111111", name: "Local" }),
        { mode: 0o600 },
      );
      await saveConfig(dataDir, { repo: "owner/short-pull", pushEnabled: false });
      await saveGitHubToken(dataDir, "github_pat_short_pull_token_123");

      const fakeGitHub = createFakeGitHubServer({
        repos: { "owner/short-pull": { id: 501, private: true } },
      });
      const peerB = "2222222222222222";
      seedRemoteDevice(fakeGitHub, "owner/short-pull", {
        deviceId: peerB,
        displayName: "Peer B",
        revision: 1,
        rows: [
          {
            id: "pb_1",
            t: "2026-11-28T01:00:00Z",
            agent: "codex",
            provider: "openai",
            model: "gpt-5",
            in: 200,
            out: 50,
            cache_read: 0,
            cache_write: 0,
            cost: 0.02,
            status: 200,
          },
        ],
      });
      const apiBaseUrl = await fakeGitHub.listen();
      try {
        let clock = Date.parse("2026-12-06T00:00:00Z");
        const engine = createSyncEngine({
          dataDir,
          magpieConfigDir: magpieDir,
          apiBaseUrl,
          timeZone: "UTC",
          now: () => clock,
        });

        // 1. Cold pull walks tree and stores lastHeadCommitSha + refEtag.
        const cold = await engine.pullRemote();
        assert.equal(cold.ok, true);
        assert.equal(Boolean(cold.unchanged), false);

        const stateFile = getConfigPaths(dataDir).stateFile;
        const stateAfterCold = JSON.parse(await fs.readFile(stateFile, "utf8"));
        const targetKey = Object.values(stateAfterCold.scopeTargetMap)[0];
        const savedTarget = stateAfterCold.remoteTargets[targetKey];
        assert.ok(savedTarget.lastHeadCommitSha);
        assert.ok(savedTarget.refEtag);

        // 2. Warm unchanged pull short-circuits after verifyPrivateRepo + git/ref 304.
        fakeGitHub.operations.length = 0;
        clock += 60_000;
        const warm = await engine.pullRemote();
        assert.equal(warm.ok, true);
        assert.equal(warm.skipped, false);
        assert.equal(warm.unchanged, true);
        assert.deepEqual(warm.prunedDevices, []);
        assert.equal(warm.devices[peerB].ok, true);
        assert.equal(warm.devices[peerB].status, "ok");
        assert.equal(warm.devices[peerB].notModified, true);
        assert.deepEqual(
          fakeGitHub.operations.map((op) => op.path),
          [
            "/repos/owner/short-pull",
            "/repos/owner/short-pull/git/ref/heads/main",
          ],
        );

        // 3. Missing/corrupt local generation forces full pull and self-heals instead of short-circuiting.
        const peerDir = path.join(getConfigPaths(dataDir).remoteCacheDir, targetKey, peerB);
        const ptr = JSON.parse(await fs.readFile(path.join(peerDir, "current.json"), "utf8"));
        await fs.unlink(path.join(peerDir, "generations", ptr.generation, "2026-11.json"));

        fakeGitHub.operations.length = 0;
        clock += 60_000;
        const healed = await engine.pullRemote();
        assert.equal(healed.ok, true);
        assert.equal(Boolean(healed.unchanged), false);
        assert.deepEqual(healed.devices[peerB].downloadedMonths, ["2026-11"]);
        assert.ok(fakeGitHub.operations.some((op) => op.path.endsWith("/2026-11.json")));

        // 4. Changing repoId invalidates knownTargetKey even if a store replies unchanged: true.
        fakeGitHub.repoStates.get("owner/short-pull").id = 999999;
        clock += 60_000;
        const newTargetPull = await engine.pullRemote();
        assert.equal(newTargetPull.ok, true);
        assert.equal(Boolean(newTargetPull.unchanged), false);
        const stateAfterNewTarget = JSON.parse(await fs.readFile(stateFile, "utf8"));
        assert.notEqual(Object.values(stateAfterNewTarget.scopeTargetMap)[0], targetKey);

        // 5. Defensive non-short-circuit guards: non-object devices, self ID in devices, non-ok status, unsafe cache dir.
        const activeTargetKey = Object.values(stateAfterNewTarget.scopeTargetMap)[0];
        const saveTarget = async (mutator) => {
          const cur = JSON.parse(await fs.readFile(stateFile, "utf8"));
          mutator(cur.remoteTargets[activeTargetKey]);
          await fs.writeFile(stateFile, JSON.stringify(cur), { mode: 0o600 });
        };

        await saveTarget((t) => { t.devices = null; });
        assert.equal(Boolean((await engine.pullRemote()).unchanged), false);

        await saveTarget((t) => { t.devices["1111111111111111"] = { status: "ok" }; });
        assert.equal(Boolean((await engine.pullRemote()).unchanged), false);

        await saveTarget((t) => { t.devices[peerB].status = "stale"; });
        assert.equal(Boolean((await engine.pullRemote()).unchanged), false);

        // Symlinked device cache dir triggers verifyTrustedAncestors throw in canShortCircuitRemotePull.
        const activePeerDir = path.join(getConfigPaths(dataDir).remoteCacheDir, activeTargetKey, peerB);
        const movedPeerDir = path.join(dir, "moved-peer-cache");
        await fs.rename(activePeerDir, movedPeerDir);
        await fs.symlink(movedPeerDir, activePeerDir, process.platform === "win32" ? "junction" : "dir");
        try {
          const unsafeRes = await engine.pullRemote();
          assert.equal(unsafeRes.ok, false);
          assert.equal(unsafeRes.devices[peerB].status, "stale");
        } finally {
          await fs.unlink(activePeerDir);
          await fs.rename(movedPeerDir, activePeerDir);
        }
      } finally {
        await fakeGitHub.close();
      }
    });
  });

  it("logs automatic unchanged pulls at debug and changed/manual/pruned/failed pulls at info with updatedDevices", async () => {
    await withTempDir(async (dir) => {
      const dataDir = path.join(dir, "data");
      const magpieDir = path.join(dir, "magpie");
      await fs.mkdir(dataDir, { recursive: true, mode: 0o700 });
      await fs.mkdir(magpieDir, { recursive: true, mode: 0o700 });
      await fs.writeFile(
        path.join(magpieDir, "usage-computer.json"),
        JSON.stringify({ id: "1111111111111111", name: "Local" }),
        { mode: 0o600 },
      );
      await saveConfig(dataDir, { repo: "owner/log-pull", pushEnabled: false, autoSyncIntervalMin: 3 });
      await saveGitHubToken(dataDir, "github_pat_log_pull_token_123");

      const fakeGitHub = createFakeGitHubServer({
        repos: { "owner/log-pull": { id: 601, private: true } },
      });
      const peerB = "2222222222222222";
      seedRemoteDevice(fakeGitHub, "owner/log-pull", {
        deviceId: peerB,
        displayName: "Peer B",
        revision: 1,
        rows: [
          {
            id: "lp_1",
            t: "2026-11-28T01:00:00Z",
            agent: "codex",
            provider: "openai",
            model: "gpt-5",
            in: 100,
            out: 20,
            cache_read: 0,
            cache_write: 0,
            cost: 0.01,
            status: 200,
          },
        ],
      });
      const apiBaseUrl = await fakeGitHub.listen();

      const events = [];
      const mockLogger = {
        log: (level, event, meta) => events.push({ level, event, meta }),
        debug: (event, meta) => events.push({ level: "debug", event, meta }),
        info: (event, meta) => events.push({ level: "info", event, meta }),
        warn: (event, meta) => events.push({ level: "warn", event, meta }),
        error: (event, meta) => events.push({ level: "error", event, meta }),
      };

      try {
        let clock = Date.parse("2026-12-06T00:00:00Z");
        const engine = createSyncEngine({
          dataDir,
          magpieConfigDir: magpieDir,
          apiBaseUrl,
          timeZone: "UTC",
          now: () => clock,
          logger: mockLogger,
        });

        // 1. Automatic initial pull downloads 1 device -> info with updatedDevices: 1.
        await engine.pullRemote({ automatic: true });
        assert.deepEqual(events.at(-1), {
          level: "info",
          event: "pull.completed",
          meta: {
            automatic: true,
            devicesOk: 1,
            devicesFailed: 0,
            updatedDevices: 1,
            durationMs: events.at(-1).meta.durationMs,
          },
        });

        // 2. Automatic unchanged pull (HEAD short-circuit) -> debug with updatedDevices: 0.
        await engine.pullRemote({ automatic: true });
        assert.deepEqual(events.at(-1), {
          level: "debug",
          event: "pull.completed",
          meta: {
            automatic: true,
            devicesOk: 1,
            devicesFailed: 0,
            updatedDevices: 0,
            durationMs: events.at(-1).meta.durationMs,
          },
        });

        // 3. Manual unchanged pull -> info with updatedDevices: 0.
        await engine.pullRemote({ automatic: false });
        assert.equal(events.at(-1).level, "info");
        assert.equal(events.at(-1).meta.automatic, false);
        assert.equal(events.at(-1).meta.updatedDevices, 0);

        // 4. Automatic pull with new data -> info with updatedDevices: 1.
        seedRemoteDevice(fakeGitHub, "owner/log-pull", {
          deviceId: peerB,
          displayName: "Peer B",
          revision: 2,
          rows: [
            {
              id: "lp_2",
              t: "2026-11-28T02:00:00Z",
              agent: "codex",
              provider: "openai",
              model: "gpt-5",
              in: 200,
              out: 40,
              cache_read: 0,
              cache_write: 0,
              cost: 0.02,
              status: 200,
            },
          ],
        });
        await engine.pullRemote({ automatic: true });
        assert.equal(events.at(-1).level, "info");
        assert.equal(events.at(-1).meta.updatedDevices, 1);

        // 5. Automatic pull that prunes a deleted device -> info even though updatedDevices === 0.
        fakeGitHub.deletePrefix("owner/log-pull", `devices/${peerB}`);
        await engine.pullRemote({ automatic: true });
        assert.equal(events.at(-1).level, "info");
        assert.equal(events.at(-1).meta.updatedDevices, 0);
        assert.equal(events.at(-1).meta.devicesOk, 0);
      } finally {
        await fakeGitHub.close();
      }

      // 6. Stub store returning 200 OK manifests without 304: unchanged manifest logs at debug,
      // while displayName/revision change logs at info with updatedDevices: 1.
      const stubDataDir = path.join(dir, "stub-data");
      await saveConfig(stubDataDir, { repo: "owner/stub-log", pushEnabled: false });
      await saveGitHubToken(stubDataDir, "github_pat_stub_log_123");
      const stubEvents = [];
      let manifestRev = 1;
      let manifestName = "Node 1";
      const stubEngine = createSyncEngine({
        dataDir: stubDataDir,
        magpieConfigDir: magpieDir,
        logger: {
          log: (level, event, meta) => stubEvents.push({ level, event, meta }),
          debug: (event, meta) => stubEvents.push({ level: "debug", event, meta }),
          info: (event, meta) => stubEvents.push({ level: "info", event, meta }),
          warn: (event, meta) => stubEvents.push({ level: "warn", event, meta }),
          error: (event, meta) => stubEvents.push({ level: "error", event, meta }),
        },
        storeFactory: createStubStoreFactory((target) => ({
          listDeviceIds: async () => ({ deviceIds: [peerB], target }),
          fetchDeviceManifest: async () => ({
            status: "ok",
            manifest: {
              schemaVersion: 1,
              deviceId: peerB,
              displayName: manifestName,
              revision: manifestRev,
              months: {},
            },
            etag: null,
          }),
        })),
      });

      await stubEngine.pullRemote({ automatic: true });
      assert.equal(stubEvents.at(-1).level, "info");
      assert.equal(stubEvents.at(-1).meta.updatedDevices, 1);

      await stubEngine.pullRemote({ automatic: true });
      assert.equal(stubEvents.at(-1).level, "debug");
      assert.equal(stubEvents.at(-1).meta.updatedDevices, 0);

      manifestName = "Node 1 Renamed";
      await stubEngine.pullRemote({ automatic: true });
      assert.equal(stubEvents.at(-1).level, "info");
      assert.equal(stubEvents.at(-1).meta.updatedDevices, 1);

      manifestRev = 2;
      await stubEngine.pullRemote({ automatic: true });
      assert.equal(stubEvents.at(-1).level, "info");
      assert.equal(stubEvents.at(-1).meta.updatedDevices, 1);

      // Automatic pull with a device failure also logs at info.
      const failEvents = [];
      const failEngine = createSyncEngine({
        dataDir: stubDataDir,
        magpieConfigDir: magpieDir,
        logger: {
          log: (level, event, meta) => failEvents.push({ level, event, meta }),
          debug: (event, meta) => failEvents.push({ level: "debug", event, meta }),
          info: (event, meta) => failEvents.push({ level: "info", event, meta }),
          warn: (event, meta) => failEvents.push({ level: "warn", event, meta }),
          error: (event, meta) => failEvents.push({ level: "error", event, meta }),
        },
        storeFactory: createStubStoreFactory((target) => ({
          listDeviceIds: async () => ({ deviceIds: [peerB], target }),
          fetchDeviceManifest: async () => {
            throw new Error("boom");
          },
        })),
      });
      await failEngine.pullRemote({ automatic: true });
      const pullCompletedFail = failEvents.find((e) => e.event === "pull.completed");
      assert.equal(pullCompletedFail.level, "info");
      assert.equal(pullCompletedFail.meta.devicesFailed, 1);
      assert.equal(pullCompletedFail.meta.updatedDevices, 0);
    });
  });

  it("stamps pullActivityByScope with pull start time so slow pulls fire at 180s instead of drifting to 210s", async () => {
    await withTempDir(async (dir) => {
      const dataDir = path.join(dir, "data");
      const magpieDir = path.join(dir, "magpie");
      await fs.mkdir(dataDir, { recursive: true, mode: 0o700 });
      await fs.mkdir(magpieDir, { recursive: true, mode: 0o700 });
      await saveConfig(dataDir, { repo: "owner/drift-repo", autoSyncIntervalMin: 3, pushEnabled: false });
      await saveGitHubToken(dataDir, "github_pat_drift_token_123");

      const t0 = Date.parse("2026-12-06T00:00:00.000Z");
      let clock = t0;
      let listCalls = 0;
      let shouldFail = false;

      const engine = createSyncEngine({
        dataDir,
        magpieConfigDir: magpieDir,
        now: () => clock,
        storeFactory: createStubStoreFactory((target) => ({
          listAuthoritativeDeviceIds: async () => {
            listCalls += 1;
            // Simulate a ~2 second GitHub API round-trip.
            clock += 2_000;
            if (shouldFail) {
              throw new Error("Transient listing failure");
            }
            return {
              authoritative: true,
              emptyRepo: false,
              headCommitSha: "e".repeat(40),
              deviceIds: [],
              target,
            };
          },
        })),
      });

      // Initialize scheduled baseline at t0.
      await engine.runScheduledSync();
      assert.equal(listCalls, 0);

      // Tick at t0 + 180s: pull #1 starts at t0 + 180s and finishes at t0 + 182s.
      clock = t0 + 180_000;
      await engine.runScheduledSync();
      assert.equal(listCalls, 1);

      const stateFile = getConfigPaths(dataDir).stateFile;
      const scope = buildConfigScopeKey({ repo: "owner/drift-repo" });
      const stateAfterPull1 = JSON.parse(await fs.readFile(stateFile, "utf8"));
      assert.equal(stateAfterPull1.pullActivityByScope[scope], new Date(t0 + 180_000).toISOString());
      assert.equal(stateAfterPull1.lastPullAt, new Date(t0 + 182_000).toISOString());

      // Tick at t0 + 360s (180s after pull #1 started, only 178s after pull #1 finished):
      // pull #2 MUST fire on the 180s tick rather than skipping until 210s!
      clock = t0 + 360_000;
      shouldFail = true;
      await engine.runScheduledSync();
      assert.equal(listCalls, 2);

      // Even on failure after 2s, pullActivityByScope records pull #2 start time (360s).
      const stateAfterFail = JSON.parse(await fs.readFile(stateFile, "utf8"));
      assert.equal(stateAfterFail.pullActivityByScope[scope], new Date(t0 + 360_000).toISOString());
      assert.equal(stateAfterFail.lastPullAttemptAt, new Date(t0 + 362_000).toISOString());

      // Tick at t0 + 540s (180s after pull #2 started) fires pull #3.
      shouldFail = false;
      clock = t0 + 540_000;
      await engine.runScheduledSync();
      assert.equal(listCalls, 3);
    });
  });

  it("bypasses HEAD short-circuit when local selfDeviceId changes and guards unexpected unchanged responses", async () => {
    await withTempDir(async (dir) => {
      const dataDir = path.join(dir, "data");
      const magpieDir = path.join(dir, "magpie");
      await fs.mkdir(dataDir, { recursive: true, mode: 0o700 });
      await fs.mkdir(magpieDir, { recursive: true, mode: 0o700 });
      const idA = "aaaa1111aaaa1111";
      const idB = "bbbb2222bbbb2222";
      const idC = "cccc3333cccc3333";
      await fs.writeFile(
        path.join(magpieDir, "usage-computer.json"),
        JSON.stringify({ id: idA, name: "Node A" }),
        { mode: 0o600 },
      );
      await saveConfig(dataDir, { repo: "owner/id-switch", pushEnabled: false });
      await saveGitHubToken(dataDir, "github_pat_id_switch_token_123");

      const fakeGitHub = createFakeGitHubServer({
        repos: { "owner/id-switch": { id: 707, private: true } },
      });
      seedRemoteDevice(fakeGitHub, "owner/id-switch", {
        deviceId: idA,
        displayName: "Remote A",
        revision: 1,
        rows: [
          {
            id: "a_1",
            t: "2026-11-28T01:00:00Z",
            agent: "codex",
            provider: "openai",
            model: "gpt-5",
            in: 100,
            out: 25,
            cache_read: 0,
            cache_write: 0,
            cost: 0.01,
            status: 200,
          },
        ],
      });
      seedRemoteDevice(fakeGitHub, "owner/id-switch", {
        deviceId: idB,
        displayName: "Remote B",
        revision: 1,
        rows: [
          {
            id: "b_1",
            t: "2026-11-28T02:00:00Z",
            agent: "codex",
            provider: "openai",
            model: "gpt-5",
            in: 200,
            out: 50,
            cache_read: 0,
            cache_write: 0,
            cost: 0.02,
            status: 200,
          },
        ],
      });
      const apiBaseUrl = await fakeGitHub.listen();

      try {
        const engine = createSyncEngine({
          dataDir,
          magpieConfigDir: magpieDir,
          apiBaseUrl,
          timeZone: "UTC",
          now: () => Date.parse("2026-12-06T00:00:00Z"),
        });

        // Pull 1 runs as idA: idA is excluded from remoteTargets[targetKey].devices, idB is cached.
        const pull1 = await engine.pullRemote();
        assert.equal(pull1.ok, true);
        assert.equal(pull1.devices[idA], undefined);
        assert.equal(pull1.devices[idB].status, "ok");

        // Switch unpinned local identity to idC while remote HEAD stays unchanged.
        await fs.writeFile(
          path.join(magpieDir, "usage-computer.json"),
          JSON.stringify({ id: idC, name: "Node C" }),
          { mode: 0o600 },
        );

        // Pull 2 MUST NOT short-circuit because selfDeviceId changed from idA to idC; it must pull idA!
        const pull2 = await engine.pullRemote();
        assert.equal(pull2.ok, true);
        assert.equal(Boolean(pull2.unchanged), false);
        assert.equal(pull2.devices[idA]?.status, "ok");
        assert.equal(pull2.devices[idB]?.status, "ok");

        const summary = await engine.getSummary({ range: "all", todayDay: "2026-11-28" });
        assert.equal(summary.devices.some((d) => d.deviceId === idA), true);
        assert.equal(summary.devices.some((d) => d.deviceId === idB), true);

        // Pull 3 with idC unchanged now safely short-circuits.
        const pull3 = await engine.pullRemote();
        assert.equal(pull3.ok, true);
        assert.equal(pull3.unchanged, true);
      } finally {
        await fakeGitHub.close();
      }

      // Defensive guard: a custom store returning unchanged: true when shortCircuitReady === false
      // must fall back to full authoritative listing without touching knownTargetRecord.devices.
      const guardDir = path.join(dir, "guard-data");
      await saveConfig(guardDir, { repo: "owner/guard-unchanged", pushEnabled: false });
      await saveGitHubToken(guardDir, "github_pat_guard_token_123");
      let calls = 0;
      const guardEngine = createSyncEngine({
        dataDir: guardDir,
        magpieConfigDir: magpieDir,
        storeFactory: createStubStoreFactory((target) => ({
          listAuthoritativeDeviceIds: async ({ verified } = {}) => {
            calls += 1;
            if (!verified) {
              return {
                authoritative: true,
                unchanged: true,
                emptyRepo: false,
                headCommitSha: "f".repeat(40),
                deviceIds: null,
                target,
              };
            }
            return {
              authoritative: true,
              unchanged: false,
              emptyRepo: false,
              headCommitSha: "f".repeat(40),
              deviceIds: [],
              target,
            };
          },
        })),
      });
      const guarded = await guardEngine.pullRemote();
      assert.equal(guarded.ok, true);
      assert.equal(Boolean(guarded.unchanged), false);
      assert.equal(calls, 2);
    });
  });
});

async function seedRelayConfig(dataDir, token = "github_pat_stub_token_1234") {
  await saveConfig(dataDir, {
    repo: "owner/stub-repo",
    branch: "work",
    pushEnabled: true,
    pushIntervalSec: 300,
  });
  await saveGitHubToken(dataDir, token);
}

function createStubStoreFactory(overrides = {}) {
  return ({ repo, branch, prefix }) => {
    const target = {
      repo,
      repoId: "repo-id-1",
      private: true,
      branch: branch || "main",
      prefix: prefix || "devices",
      canPush: true,
    };
    const resolved = typeof overrides === "function" ? overrides(target) : overrides;
    return {
      verifyPrivateRepo: async () => target,
      publishDevice: async () => ({ commitSha: "commit-sha", publishedMonths: [] }),
      listDeviceIds: async () => ({ deviceIds: [], target }),
      fetchDeviceManifest: async () => ({ status: "missing" }),
      fetchDeviceMonth: async () => {
        throw new Error("unexpected month fetch");
      },
      testConnection: async () => ({ ok: true, target }),
      ...resolved,
    };
  };
}

describe("legacy fallback auto-publish guard", () => {
  it("pauses automatic publishing until legacy fallback is acknowledged and resumes after explicit push", async () => {
    await withTempDir(async (dir) => {
      const dataDir = path.join(dir, "fallback-data");
      const magpieDir = path.join(dir, "magpie");
      await fs.mkdir(dataDir, { recursive: true, mode: 0o700 });
      await fs.mkdir(magpieDir, { recursive: true, mode: 0o700 });
      await saveConfig(dataDir, {
        repo: "owner/stub-repo",
        branch: "work",
        pushEnabled: true,
        pushIntervalSec: 300,
      });
      await saveGitHubToken(dataDir, "github_pat_stub_token");
      await fs.writeFile(
        path.join(dataDir, ".storage-ready"),
        JSON.stringify({
          version: 1,
          committedAt: "2026-12-07T00:00:00Z",
          legacyUnimported: {
            path: path.join(dir, "legacy"),
            code: "INSECURE_PATH",
            reason: "WORLD_WRITABLE_ANCESTOR",
            failedPath: dir,
            mode: "0777",
            acknowledged: false,
          },
          legacyAcknowledged: false,
        }),
        { mode: 0o600 },
      );

      let publishCalls = 0;
      const engine = createSyncEngine({
        dataDir,
        magpieConfigDir: magpieDir,
        gatewayBaseUrl: "http://127.0.0.1:1",
        storeFactory: createStubStoreFactory({
          publishDevice: async () => {
            publishCalls += 1;
            return { commitSha: "sha-1", publishedMonths: [] };
          },
        }),
      });

      const before = await engine.inspectState({ persistFallback: false });
      assert.equal(before.summary.sync.legacyUnimported?.reason, "WORLD_WRITABLE_ANCESTOR");
      assert.equal(before.summary.sync.legacyUnimported?.acknowledged, false);

      const autoSkipped = await engine.pushLocal({ automatic: true, skipIngest: true });
      assert.equal(autoSkipped.skipped, true);
      assert.equal(autoSkipped.reason, "legacy_fallback_unacknowledged");
      assert.equal(publishCalls, 0);

      // Explicit force push acknowledges fallback storage and proceeds
      await engine.pushLocal({ force: true, skipIngest: true });
      const after = await engine.inspectState({ persistFallback: false });
      assert.equal(after.summary.sync.legacyUnimported, null);

      const autoAfterAck = await engine.pushLocal({ automatic: true, skipIngest: true });
      assert.notEqual(autoAfterAck.reason, "legacy_fallback_unacknowledged");
    });
  });

  it("updates lastPushAttemptAt and lastPullAttemptAt on successful syncs after an earlier failure", async () => {
    await withTempDir(async (dir) => {
      const dataDir = path.join(dir, "plugin-data");
      const magpieDir = path.join(dir, "magpie");
      await fs.mkdir(magpieDir, { recursive: true, mode: 0o700 });
      await fs.writeFile(
        path.join(magpieDir, "usage-computer.json"),
        JSON.stringify({ id: "1111111111111111", name: "Local" }),
        { mode: 0o600 },
      );
      await saveConfig(dataDir, {
        repo: "owner/stub-repo",
        branch: "main",
        prefix: "devices",
        pushEnabled: true,
        pushIntervalSec: 30,
      });
      await saveGitHubToken(dataDir, "github_pat_attempt_ts_test");

      const target = { repo: "owner/stub-repo", repoId: 101, branch: "main", prefix: "devices" };
      let clock = Date.parse("2026-12-01T00:00:00.000Z");
      let shouldFailPush = true;
      let shouldFailPull = true;

      const engine = createSyncEngine({
        dataDir,
        magpieConfigDir: magpieDir,
        now: () => clock,
        storeFactory: createStubStoreFactory({
          verifyPrivateRepo: async () => target,
          publishDevice: async () => {
            if (shouldFailPush) {
              throw new Error("Transient push error");
            }
            return { commitSha: "b".repeat(40), publishedMonths: [] };
          },
          listAuthoritativeDeviceIds: async () => {
            if (shouldFailPull) {
              throw new Error("Transient pull error");
            }
            return { target, authoritative: true, headCommitSha: "a".repeat(40), deviceIds: [] };
          },
        }),
      });

      const failedPush = await engine.pushLocal({ force: true, skipIngest: true });
      assert.equal(failedPush.ok, false);
      const failedPull = await engine.pullRemote();
      assert.equal(failedPull.ok, false);

      const failIso = new Date(clock).toISOString();
      const paths = getConfigPaths(dataDir);
      let state = JSON.parse(await fs.readFile(paths.stateFile, "utf8"));
      assert.equal(state.lastPushAttemptAt, failIso);
      assert.equal(state.lastPullAttemptAt, failIso);
      assert.equal(state.lastPushAt, undefined);
      assert.equal(state.lastPullAt, undefined);

      clock += 86_400_000;
      shouldFailPush = false;
      shouldFailPull = false;

      const okPush = await engine.pushLocal({ force: true, skipIngest: true });
      assert.equal(okPush.ok, true);
      assert.equal(okPush.pushed, true);
      const okPull = await engine.pullRemote();
      assert.equal(okPull.ok, true);

      const successIso = new Date(clock).toISOString();
      state = JSON.parse(await fs.readFile(paths.stateFile, "utf8"));
      assert.equal(state.lastPushAt, successIso);
      assert.equal(state.lastPushAttemptAt, successIso);
      assert.equal(state.lastPushError, null);
      assert.equal(state.lastPullAt, successIso);
      assert.equal(state.lastPullAttemptAt, successIso);
      assert.equal(state.lastPullError, null);

      const inspected = await engine.inspectState({ persistFallback: false });
      assert.equal(inspected.summary.sync.lastPushAt, successIso);
      assert.equal(inspected.summary.sync.lastPushAttemptAt, successIso);
      assert.equal(inspected.summary.sync.lastPullAt, successIso);
      assert.equal(inspected.summary.sync.lastPullAttemptAt, successIso);
    });
  });

  it("enforces pushIntervalSec on scheduled pushes, honors legacy fallback on schedule, and skips GitHub calls when up_to_date", async () => {
    await withTempDir(async (dir) => {
      const dataDir = path.join(dir, "plugin-data");
      const magpieDir = path.join(dir, "magpie");
      await fs.mkdir(magpieDir, { recursive: true });
      await fs.writeFile(
        path.join(magpieDir, "usage-computer.json"),
        JSON.stringify({ id: "1111111111111111", name: "Cooldown Node" }),
        { mode: 0o600 },
      );
      await saveConfig(dataDir, {
        repo: "owner/cooldown-repo",
        branch: "main",
        pushEnabled: true,
        autoSyncIntervalMin: 3,
        pushIntervalSec: 300,
      });
      await saveGitHubToken(dataDir, "github_pat_cooldown_123456");

      let seq = 0;
      const feedRows = [
        {
          id: "row_1",
          seq: ++seq,
          t: "2026-11-28T01:00:00Z",
          agent: "claude",
          provider: "anthropic",
          model: "claude-sonnet-4",
          in: 100,
          out: 20,
          cache_read: 0,
          cache_write: 0,
          cost: 0.01,
          status: 200,
        },
      ];
      const magpieServer = http.createServer((req, res) => {
        const url = new URL(req.url, "http://127.0.0.1");
        const cursor = url.searchParams.get("cursor") || "start";
        const offset = cursor === "start" ? 0 : Number(cursor.replace(/^c_/, "")) || 0;
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({
          rows: feedRows.slice(offset),
          deleted: [],
          next_cursor: `c_${feedRows.length}`,
          has_more: false,
        }));
      });
      await new Promise((resolve) => magpieServer.listen(0, "127.0.0.1", resolve));
      const gatewayBaseUrl = `http://127.0.0.1:${magpieServer.address().port}`;

      const fakeGitHub = createFakeGitHubServer({
        expectedToken: "github_pat_cooldown_123456",
        repos: { "owner/cooldown-repo": { id: 777, private: true } },
      });
      const apiBaseUrl = await fakeGitHub.listen();

      try {
        let clock = Date.parse("2026-11-28T03:00:00Z");
        const engine = createSyncEngine({
          dataDir,
          magpieConfigDir: magpieDir,
          gatewayBaseUrl,
          apiBaseUrl,
          timeZone: "UTC",
          now: () => clock,
          env: {},
        });

        // Seed initial scheduled baseline and perform first scheduled publish at +3m.
        await engine.runScheduledSync();
        clock += 180_000;
        await engine.runScheduledSync();
        assert.equal(fakeGitHub.operations.filter((op) => op.method === "PATCH").length, 1);

        // Add new usage row and advance 3m (180s < pushIntervalSec 300s): scheduled push must debounce.
        feedRows.push({
          id: "row_2",
          seq: ++seq,
          t: "2026-11-28T03:04:00Z",
          agent: "claude",
          provider: "anthropic",
          model: "claude-sonnet-4",
          in: 200,
          out: 40,
          cache_read: 0,
          cache_write: 0,
          cost: 0.02,
          status: 200,
        });
        clock += 180_000;
        await engine.runScheduledSync();
        assert.equal(
          fakeGitHub.operations.filter((op) => op.method === "PATCH").length,
          1,
          "scheduled push at 180s must respect pushIntervalSec=300s",
        );

        // Explicit force push still bypasses pushIntervalSec immediately.
        const forced = await engine.pushLocal({ force: true });
        assert.equal(forced.pushed, true);
        assert.equal(fakeGitHub.operations.filter((op) => op.method === "PATCH").length, 2);

        // Advance past pushIntervalSec (301s) with NO new local rows: up_to_date makes ZERO GitHub HTTP calls.
        clock += 301_000;
        const opsBeforeIdle = fakeGitHub.operations.length;
        const idle = await engine.scheduleDebouncedPush();
        assert.equal(idle.ok, true);
        assert.equal(idle.pushed, false);
        assert.equal(idle.reason, "up_to_date");
        assert.equal(
          fakeGitHub.operations.length,
          opsBeforeIdle,
          "idle up_to_date push must make zero GitHub API calls",
        );

        // Because the idle check at +301s did not push, a real request 10s later must NOT be debounced.
        feedRows.push({
          id: "row_3",
          seq: ++seq,
          t: "2026-11-28T03:11:10Z",
          agent: "claude",
          provider: "anthropic",
          model: "claude-sonnet-4",
          in: 50,
          out: 10,
          cache_read: 0,
          cache_write: 0,
          cost: 0.005,
          status: 200,
        });
        clock += 10_000;
        const afterIdle = await engine.scheduleDebouncedPush();
        assert.equal(afterIdle.pushed, true);
        assert.equal(fakeGitHub.operations.filter((op) => op.method === "PATCH").length, 3);

        // Idle check with an invalid relay API base must still surface GITHUB_API_BASE_INVALID.
        const badBaseEngine = createSyncEngine({
          dataDir,
          magpieConfigDir: magpieDir,
          gatewayBaseUrl,
          env: { [GITHUB_API_BASE_ENV]: "ftp://invalid-relay.example" },
          timeZone: "UTC",
          now: () => clock,
        });
        const badBasePush = await badBaseEngine.pushLocal({ force: true });
        assert.equal(badBasePush.ok, false);
        assert.equal(badBasePush.code, "GITHUB_API_BASE_INVALID");

        // Scheduled push also respects unacknowledged legacy fallback storage.
        await fs.writeFile(
          path.join(dataDir, ".storage-ready"),
          JSON.stringify({
            version: 1,
            committedAt: "2026-11-28T03:00:00Z",
            legacyUnimported: { path: path.join(dir, "legacy"), code: "INSECURE_PATH" },
            legacyAcknowledged: false,
          }),
          { mode: 0o600 },
        );
        feedRows.push({
          id: "row_4",
          seq: ++seq,
          t: "2026-11-28T03:17:00Z",
          agent: "claude",
          provider: "anthropic",
          model: "claude-sonnet-4",
          in: 60,
          out: 12,
          cache_read: 0,
          cache_write: 0,
          cost: 0.006,
          status: 200,
        });
        clock += 360_000;
        await engine.runScheduledSync();
        assert.equal(
          fakeGitHub.operations.filter((op) => op.method === "PATCH").length,
          3,
          "scheduled push must pause while legacy fallback is unacknowledged",
        );
      } finally {
        await fakeGitHub.close();
        await new Promise((resolve) => magpieServer.close(resolve));
      }
    });
  });

  it("does not advance lastScheduledPushMs when a scheduled tick is debounced so cooldown expiry pushes immediately", async () => {
    await withTempDir(async (dir) => {
      const dataDir = path.join(dir, "plugin-data");
      const magpieDir = path.join(dir, "magpie");
      await fs.mkdir(magpieDir, { recursive: true });
      await fs.writeFile(
        path.join(magpieDir, "usage-computer.json"),
        JSON.stringify({ id: "1111111111111111", name: "Starve Guard" }),
        { mode: 0o600 },
      );
      await saveConfig(dataDir, {
        repo: "owner/starve-guard",
        branch: "main",
        pushEnabled: true,
        autoSyncIntervalMin: 3,
        pushIntervalSec: 300,
      });
      await saveGitHubToken(dataDir, "github_pat_starve_guard_123");

      let seq = 0;
      const feedRows = [
        {
          id: "row_1",
          seq: ++seq,
          t: "2026-11-28T03:00:00Z",
          agent: "claude",
          provider: "anthropic",
          model: "claude-sonnet-4",
          in: 100,
          out: 20,
          cache_read: 0,
          cache_write: 0,
          cost: 0.01,
          status: 200,
        },
      ];
      const magpieServer = http.createServer((req, res) => {
        const url = new URL(req.url, "http://127.0.0.1");
        const cursor = url.searchParams.get("cursor") || "start";
        const offset = cursor === "start" ? 0 : Number(cursor.replace(/^c_/, "")) || 0;
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({
          rows: feedRows.slice(offset),
          deleted: [],
          next_cursor: `c_${feedRows.length}`,
          has_more: false,
        }));
      });
      await new Promise((resolve) => magpieServer.listen(0, "127.0.0.1", resolve));
      const gatewayBaseUrl = `http://127.0.0.1:${magpieServer.address().port}`;

      const fakeGitHub = createFakeGitHubServer({
        expectedToken: "github_pat_starve_guard_123",
        repos: { "owner/starve-guard": { id: 888, private: true } },
      });
      const apiBaseUrl = await fakeGitHub.listen();

      try {
        let clock = Date.parse("2026-11-28T03:00:00Z");
        const engine = createSyncEngine({
          dataDir,
          magpieConfigDir: magpieDir,
          gatewayBaseUrl,
          apiBaseUrl,
          timeZone: "UTC",
          now: () => clock,
          env: {},
        });

        // t = 0s: baseline scheduled tick + hook push starts 300s cooldown.
        await engine.runScheduledSync();
        const initialPush = await engine.scheduleDebouncedPush();
        assert.equal(initialPush.pushed, true);
        assert.equal(fakeGitHub.operations.filter((op) => op.method === "PATCH").length, 1);

        // New usage arrives; t = 180s scheduled tick is debounced by pushIntervalSec = 300s.
        feedRows.push({
          id: "row_2",
          seq: ++seq,
          t: "2026-11-28T03:02:00Z",
          agent: "claude",
          provider: "anthropic",
          model: "claude-sonnet-4",
          in: 200,
          out: 40,
          cache_read: 0,
          cache_write: 0,
          cost: 0.02,
          status: 200,
        });
        clock += 180_000;
        await engine.runScheduledSync();
        assert.equal(fakeGitHub.operations.filter((op) => op.method === "PATCH").length, 1);

        // t = 300s: cooldown just expired; scheduled tick must publish immediately without waiting until t = 360s.
        clock += 120_000;
        await engine.runScheduledSync();
        assert.equal(
          fakeGitHub.operations.filter((op) => op.method === "PATCH").length,
          2,
          "scheduled push must run as soon as pushIntervalSec expires at t=300s",
        );
      } finally {
        await fakeGitHub.close();
        await new Promise((resolve) => magpieServer.close(resolve));
      }
    });
  });
});

describe("UTC hourly cross-month publishing, upgrade backfill, and timezone aggregation", () => {
  it("builds cross-month UTC snapshots without mutating local-months and auto-backfills historical months on upgrade", async () => {
    await withTempDir(async (dir) => {
      const dataDir = path.join(dir, "plugin-data");
      const magpieDir = path.join(dir, "magpie");
      await fs.mkdir(magpieDir, { recursive: true });
      await fs.writeFile(
        path.join(magpieDir, "usage-computer.json"),
        JSON.stringify({ id: "1111111111111111", name: "Shanghai Laptop" }),
        "utf8",
      );
      await saveConfig(dataDir, {
        repo: "owner/utc-sync",
        pushEnabled: true,
        pushIntervalSec: 300,
      });
      await saveGitHubToken(dataDir, "github_pat_utc_sync_1234");

      // Row at 2026-11-30T17:00:00Z on Asia/Shanghai (+08:00) lives in local-months/2026-12.json,
      // while a historical October row lives in local-months/2026-10.json.
      const rowOct = normalizeFeedRow({
        id: "hist_oct",
        t: "2026-10-15T10:00:00Z",
        agent: "claude",
        provider: "anthropic",
        model: "claude-sonnet-4",
        in: 100,
        out: 20,
        cost: 0.02,
        status: 200,
      }, { timeZone: "Asia/Shanghai" });
      const rowDecBoundary = normalizeFeedRow({
        id: "dec_boundary",
        t: "2026-11-30T17:00:00Z",
        agent: "codex",
        provider: "openai",
        model: "gpt-5",
        in: 200,
        out: 40,
        cost: 0.04,
        status: 200,
      }, { timeZone: "Asia/Shanghai" });
      assert.equal(rowDecBoundary.day, "2026-12-01");
      assert.equal(rowDecBoundary.month, "2026-12");

      const paths = getConfigPaths(dataDir);
      await fs.mkdir(paths.localMonthsDir, { recursive: true });
      const octLedgerText = JSON.stringify({ schemaVersion: 1, month: "2026-10", rows: { [rowOct.id]: rowOct } });
      const decLedgerText = JSON.stringify({ schemaVersion: 1, month: "2026-12", rows: { [rowDecBoundary.id]: rowDecBoundary } });
      await fs.writeFile(path.join(paths.localMonthsDir, "2026-10.json"), octLedgerText, "utf8");
      await fs.writeFile(path.join(paths.localMonthsDir, "2026-12.json"), decLedgerText, "utf8");

      const fakeGitHub = createFakeGitHubServer({
        repos: { "owner/utc-sync": { id: 777, private: true } },
      });
      const apiBaseUrl = await fakeGitHub.listen();
      try {
        const engine = createSyncEngine({
          dataDir,
          magpieConfigDir: magpieDir,
          apiBaseUrl,
          timeZone: "Asia/Shanghai",
          now: () => Date.parse("2026-12-01T02:00:00Z"),
          env: {},
        });

        // Simulate pre-upgrade state where 2026-10 was pushed without monthHoursHashes (0.5.7 state).
        const { sha256: octSha } = buildMonthlySnapshot({
          deviceId: "1111111111111111",
          month: "2026-10",
          rows: [rowOct],
          includeHours: false,
        });
        const { sha256: decSha } = buildMonthlySnapshot({
          deviceId: "1111111111111111",
          month: "2026-12",
          rows: [rowDecBoundary],
          includeHours: false,
        });
        const targetScopeRes = await engine.pushLocal({ force: true, skipIngest: true });
        assert.equal(targetScopeRes.ok, true);
        assert.equal(targetScopeRes.pushed, true);
        assert.deepEqual(targetScopeRes.writtenMonths, ["2026-10", "2026-11", "2026-12"]);

        // Local ledger files on disk must remain untouched!
        assert.equal(await fs.readFile(path.join(paths.localMonthsDir, "2026-10.json"), "utf8"), octLedgerText);
        assert.equal(await fs.readFile(path.join(paths.localMonthsDir, "2026-12.json"), "utf8"), decLedgerText);

        // Read-only inspectState() and getSummary({ range: "all" }) omit `hours` on local snapshots.
        const inspected = await engine.inspectState({ range: "all", persistFallback: false });
        assert.equal(inspected.localSnapshots.length, 2);
        assert.equal(inspected.localSnapshots.every((s) => s.hours === undefined), true);
        const allSummary = await engine.getSummary({ range: "all", todayDay: "2026-12-01" });
        assert.equal(allSummary.totals.totalTokens, 360);

        // Verify pushed manifest & cross-month snapshots on relay.
        const stateAfterFirst = JSON.parse(await fs.readFile(paths.stateFile, "utf8"));
        const [targetKey, pushedTarget] = Object.entries(stateAfterFirst.pushedTargets)[0];
        assert.equal(pushedTarget.months["2026-10"], octSha);
        assert.equal(pushedTarget.months["2026-12"], decSha);
        assert.match(pushedTarget.monthHoursHashes["2026-10"], /^[0-9a-f]{64}$/);
        assert.match(pushedTarget.monthHoursHashes["2026-11"], /^[0-9a-f]{64}$/);
        assert.match(pushedTarget.monthHoursHashes["2026-12"], /^[0-9a-f]{64}$/);

        const files = fakeGitHub.repoStates.get("owner/utc-sync").files;
        const novSnap = JSON.parse(files.get("devices/1111111111111111/2026-11.json").text);
        const decSnap = JSON.parse(files.get("devices/1111111111111111/2026-12.json").text);
        assert.deepEqual(Object.keys(novSnap.days), []);
        assert.deepEqual(Object.keys(novSnap.hours), ["2026-11-30T17"]);
        assert.deepEqual(Object.keys(decSnap.days), ["2026-12-01"]);
        assert.deepEqual(Object.keys(decSnap.hours), []);

        // Second push is immediately up_to_date.
        const secondPush = await engine.pushLocal({ force: true, skipIngest: true });
        assert.equal(secondPush.pushed, false);
        assert.equal(secondPush.reason, "up_to_date");

        // Now explicitly simulate upgrading from 0.5.7 state: wipe monthHoursHashes from pushedTargets
        // and strip hours on remote, then push -> must auto-backfill all months in 1 atomic commit!
        const patchesBeforeBackfill = fakeGitHub.operations.filter((op) => op.method === "PATCH").length;
        delete stateAfterFirst.pushedTargets[targetKey].monthHoursHashes;
        await fs.writeFile(paths.stateFile, JSON.stringify(stateAfterFirst, null, 2), "utf8");
        const backfillPush = await engine.pushLocal({ force: true, skipIngest: true });
        assert.equal(backfillPush.ok, true);
        assert.equal(backfillPush.pushed, true);
        assert.deepEqual(backfillPush.writtenMonths, ["2026-10", "2026-11", "2026-12"]);
        assert.equal(fakeGitHub.operations.filter((op) => op.method === "PATCH").length, patchesBeforeBackfill + 1);
      } finally {
        await fakeGitHub.close();
      }
    });
  });

  it("re-downloads cached months when remote gains hoursSha256, self-heals tampered cached hours, and renders remote Today hourly bars", async () => {
    await withTempDir(async (dir) => {
      const dataDir = path.join(dir, "plugin-data");
      const magpieDir = path.join(dir, "magpie");
      await fs.mkdir(magpieDir, { recursive: true });
      await saveConfig(dataDir, {
        repo: "owner/remote-hours",
        pushEnabled: false,
      });
      await saveGitHubToken(dataDir, "github_pat_remote_hours_1234");

      const fakeGitHub = createFakeGitHubServer({
        repos: { "owner/remote-hours": { id: 888, private: true } },
      });

      const remoteRows = [
        {
          id: "r_utc_17",
          t: "2026-12-16T17:15:00Z",
          agent: "claude",
          provider: "anthropic",
          model: "claude-sonnet-4",
          in: 100,
          out: 50,
          cost: 0.02,
          status: 200,
        },
        {
          id: "r_utc_18",
          t: "2026-12-16T18:30:00Z",
          agent: "codex",
          provider: "openai",
          model: "gpt-5",
          in: 200,
          out: 40,
          cost: 0.04,
          status: 200,
        },
      ];
      // 1. Remote starts as legacy v1 (without hours).
      seedRemoteDevice(fakeGitHub, "owner/remote-hours", {
        deviceId: "2222222222222222",
        displayName: "UTC Server",
        revision: 1,
        includeHours: false,
        rows: remoteRows,
      });
      const apiBaseUrl = await fakeGitHub.listen();
      try {
        const engine = createSyncEngine({
          dataDir,
          magpieConfigDir: magpieDir,
          apiBaseUrl,
          timeZone: "Asia/Shanghai",
          now: () => Date.parse("2026-12-17T03:00:00Z"),
          env: {},
        });

        const firstPull = await engine.pullRemote();
        assert.equal(firstPull.ok, true);
        assert.deepEqual(firstPull.devices["2222222222222222"].downloadedMonths, ["2026-12"]);

        // 2. Remote upgrades and publishes hours (days sha256 unchanged, hoursSha256 added).
        seedRemoteDevice(fakeGitHub, "owner/remote-hours", {
          deviceId: "2222222222222222",
          displayName: "UTC Server",
          revision: 2,
          includeHours: true,
          rows: remoteRows,
        });
        const upgradePull = await engine.pullRemote();
        assert.equal(upgradePull.ok, true);
        assert.deepEqual(
          upgradePull.devices["2222222222222222"].downloadedMonths,
          ["2026-12"],
          "cached legacy month must be re-downloaded once manifest adds hoursSha256",
        );

        const state = JSON.parse(await fs.readFile(getConfigPaths(dataDir).stateFile, "utf8"));
        const remoteMeta = Object.values(state.remoteTargets)[0].devices["2222222222222222"];
        assert.match(remoteMeta.monthHoursHashes["2026-12"], /^[0-9a-f]{64}$/);

        // Remote-only selection under Today in Asia/Shanghai renders 24 hourly bars (01:00 and 02:00).
        const remoteOnlyToday = await engine.getSummary({
          range: "today",
          deviceFilter: "2222222222222222",
          todayDay: "2026-12-17",
        });
        assert.equal(remoteOnlyToday.totals.totalTokens, 390);
        assert.equal(remoteOnlyToday.trend.bucket, "hour");
        assert.equal(remoteOnlyToday.trend.availability, "ok");
        assert.equal(remoteOnlyToday.trend.points.length, 24);
        assert.equal(remoteOnlyToday.trend.dailyOnly, null);
        assert.equal(remoteOnlyToday.trend.points[1].totalTokens, 150);
        assert.equal(remoteOnlyToday.trend.points[2].totalTokens, 240);

        // 3. Tamper with committed cache hours on disk -> next pull detects corruption and self-heals!
        const remoteRoot = getConfigPaths(dataDir).remoteCacheDir;
        const targetDirs = await fs.readdir(remoteRoot);
        const devDir = path.join(remoteRoot, targetDirs[0], "2222222222222222");
        const pointer = JSON.parse(await fs.readFile(path.join(devDir, "current.json"), "utf8"));
        const cachedMonthFile = path.join(devDir, "generations", pointer.generation, "2026-12.json");
        const cachedJson = JSON.parse(await fs.readFile(cachedMonthFile, "utf8"));
        cachedJson.hours["2026-12-16T17"].input = 999999;
        await fs.writeFile(cachedMonthFile, JSON.stringify(cachedJson), "utf8");

        const healPull = await engine.pullRemote();
        assert.equal(healPull.ok, true);
        assert.equal(healPull.devices["2222222222222222"].notModified, false);
        assert.deepEqual(healPull.devices["2222222222222222"].downloadedMonths, ["2026-12"]);
        const healedSummary = await engine.getSummary({
          range: "today",
          deviceFilter: "2222222222222222",
          todayDay: "2026-12-17",
        });
        assert.equal(healedSummary.totals.totalTokens, 390);

        // A legacy publisher drops hourly coverage without changing the daily digest.
        seedRemoteDevice(fakeGitHub, "owner/remote-hours", {
          deviceId: "2222222222222222",
          displayName: "UTC Server",
          revision: 3,
          includeHours: false,
          rows: remoteRows,
        });
        assert.equal((await engine.pullRemote()).ok, true);
        const legacyToday = await engine.getSummary({
          range: "today",
          deviceFilter: "2222222222222222",
          todayDay: "2026-12-17",
        });
        assert.equal(legacyToday.totals.totalTokens, 0);

        // Opt-in activity aggregation includes local hourly buckets without spreading legacy remote days.
        const defaultSummary = await engine.getSummary({ range: "7d", todayDay: "2026-12-17" });
        assert.equal(defaultSummary.activity, undefined);

        const withActivity = await engine.getSummary({ range: "7d", todayDay: "2026-12-17", activity: true });
        assert.equal(withActivity.activity.weekStartsOn, "monday");
        assert.equal(withActivity.activity.availability, "ok");
        assert.equal(withActivity.activity.hourly.availability, "partial");
        assert.ok(withActivity.activity.hourly.dailyOnly);

        const refreshedActivity = await engine.refresh({
          ingest: false,
          push: false,
          pull: false,
          range: "7d",
          todayDay: "2026-12-17",
          activity: true,
        });
        assert.equal(refreshedActivity.summary, null);
        const refreshedWithIngest = await engine.refresh({
          ingest: true,
          push: false,
          pull: false,
          range: "all",
          todayDay: "2026-12-17",
          activity: true,
        });
        assert.equal(refreshedWithIngest.summary.activity.weekStartsOn, "monday");
      } finally {
        await fakeGitHub.close();
      }
    });
  });
});
