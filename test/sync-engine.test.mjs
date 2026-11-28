import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { buildDeviceManifest, buildMonthlySnapshot, normalizeFeedRow } from "../src/aggregator.mjs";
import { getConfigPaths, saveConfig, saveGitHubToken } from "../src/config.mjs";
import { createSyncEngine } from "../src/sync-engine.mjs";
import { createFakeGitHubServer } from "./helpers/fake-github.mjs";

async function withTempDir(fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "magpie-multi-usage-sync-"));
  try {
    return await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

function seedRemoteDevice(fakeGitHub, repo, { deviceId, displayName, rows, revision = 1 }) {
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
});
