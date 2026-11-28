import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { buildDeviceManifest, buildMonthlySnapshot, normalizeFeedRow } from "../src/aggregator.mjs";
import { saveConfig, saveGitHubToken } from "../src/config.mjs";
import { createSyncEngine } from "../src/sync-engine.mjs";

async function withTempDir(fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "magpie-multi-usage-sync-"));
  try {
    return await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

function createFakeEcosystem() {
  const githubFiles = new Map();
  const githubOps = [];
  const brokenPaths = new Map();
  let localRows = [];

  function sha1(text) {
    return crypto.createHash("sha1").update(text, "utf8").digest("hex");
  }

  function seedRemoteDevice({ deviceId, displayName, rows, revision = 1 }) {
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
      const text = `${JSON.stringify(snapshot, null, 2)}\n`;
      const sha = sha1(text);
      githubFiles.set(`devices/${deviceId}/${month}.json`, { text, sha, etag: `"e-${sha.slice(0, 10)}"` });
    }
    const manifest = buildDeviceManifest({
      deviceId,
      displayName,
      revision,
      updatedAt: "2026-11-28T00:00:00.000Z",
      snapshots,
    });
    const mText = `${JSON.stringify(manifest, null, 2)}\n`;
    const mSha = sha1(mText);
    githubFiles.set(`devices/${deviceId}/manifest.json`, { text: mText, sha: mSha, etag: `"e-${mSha.slice(0, 10)}"` });
  }

  const magpieServer = http.createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    res.setHeader("Content-Type", "application/json");
    if (url.pathname === "/v1/magpie/usage/requests") {
      const cursor = url.searchParams.get("cursor");
      const rowsToSend = cursor === "start" ? localRows : [];
      res.end(JSON.stringify({
        rows: rowsToSend,
        deleted: [],
        next_cursor: `c_${localRows.length}`,
        has_more: false,
      }));
      return;
    }
    res.statusCode = 404;
    res.end("{}");
  });

  const githubServer = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    let rawBody = "";
    for await (const chunk of req) {
      rawBody += chunk;
    }
    githubOps.push({ method: req.method, path: url.pathname });
    res.setHeader("Content-Type", "application/json");

    if (req.method === "GET" && url.pathname === "/repos/owner/private-usage") {
      res.end(JSON.stringify({
        full_name: "owner/private-usage",
        private: true,
        default_branch: "main",
        permissions: { pull: true, push: true },
      }));
      return;
    }

    const prefix = "/repos/owner/private-usage/contents/";
    if (url.pathname.startsWith(prefix)) {
      const repoPath = decodeURIComponent(url.pathname.slice(prefix.length));

      if (brokenPaths.has(repoPath)) {
        const mode = brokenPaths.get(repoPath);
        if (mode === "corrupt") {
          res.end(JSON.stringify({
            type: "file",
            path: repoPath,
            sha: "deadbeef",
            content: Buffer.from("{broken json", "utf8").toString("base64"),
          }));
          return;
        }
        res.statusCode = 500;
        res.end(JSON.stringify({ message: "Simulated GitHub error" }));
        return;
      }

      if (req.method === "GET") {
        if (githubFiles.has(repoPath)) {
          const entry = githubFiles.get(repoPath);
          if (req.headers["if-none-match"] && req.headers["if-none-match"] === entry.etag) {
            res.statusCode = 304;
            res.end();
            return;
          }
          res.setHeader("ETag", entry.etag);
          res.end(JSON.stringify({
            type: "file",
            path: repoPath,
            sha: entry.sha,
            content: Buffer.from(entry.text, "utf8").toString("base64"),
          }));
          return;
        }

        const dirPrefix = `${repoPath}/`;
        const dirs = new Set();
        for (const key of githubFiles.keys()) {
          if (key.startsWith(dirPrefix)) {
            dirs.add(key.slice(dirPrefix.length).split("/")[0]);
          }
        }
        if (dirs.size > 0) {
          res.end(JSON.stringify(Array.from(dirs).sort().map((name) => ({ type: "dir", name }))));
          return;
        }
        res.statusCode = 404;
        res.end(JSON.stringify({ message: "Not Found" }));
        return;
      }

      if (req.method === "PUT") {
        const body = JSON.parse(rawBody);
        const text = Buffer.from(body.content, "base64").toString("utf8");
        const sha = sha1(text);
        githubFiles.set(repoPath, { text, sha, etag: `"e-${sha.slice(0, 10)}"` });
        res.end(JSON.stringify({ content: { path: repoPath, sha } }));
        return;
      }
    }

    res.statusCode = 404;
    res.end(JSON.stringify({ message: "Not Found" }));
  });

  return {
    githubFiles,
    githubOps,
    brokenPaths,
    setLocalRows(rows) {
      localRows = rows;
    },
    seedRemoteDevice,
    async start() {
      await new Promise((resolve) => magpieServer.listen(0, "127.0.0.1", resolve));
      await new Promise((resolve) => githubServer.listen(0, "127.0.0.1", resolve));
      return {
        gatewayBaseUrl: `http://127.0.0.1:${magpieServer.address().port}`,
        apiBaseUrl: `http://127.0.0.1:${githubServer.address().port}`,
      };
    },
    async stop() {
      await new Promise((resolve) => magpieServer.close(resolve));
      await new Promise((resolve) => githubServer.close(resolve));
    },
  };
}

describe("sync-engine", () => {
  it("is idempotent on double refresh, isolates single-device failures, and preserves last-good cache", async () => {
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
        repo: "owner/private-usage",
        pushEnabled: true,
        pushIntervalSec: 300,
      });
      await saveGitHubToken(dataDir, "github_pat_sync_engine_test_1234");

      const eco = createFakeEcosystem();
      eco.setLocalRows([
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
      ]);
      eco.seedRemoteDevice({
        deviceId: "2222222222222222",
        displayName: "Device B",
        rows: [
          {
            id: "b_1",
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
      eco.seedRemoteDevice({
        deviceId: "3333333333333333",
        displayName: "Device C",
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

      const { gatewayBaseUrl, apiBaseUrl } = await eco.start();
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

        const first = await engine.refresh({ range: "today", todayDay: "2026-11-28" });
        assert.equal(first.push.ok, true);
        assert.equal(first.push.pushed, true);
        assert.deepEqual(first.push.writtenMonths, ["2026-11"]);
        assert.equal(first.pull.ok, true);
        assert.equal(first.summary.totals.totalTokens, 1800 + 500 + 350);

        const putCountAfterFirst = eco.githubOps.filter((o) => o.method === "PUT").length;
        assert.equal(putCountAfterFirst, 2);

        const second = await engine.refresh({ range: "today", todayDay: "2026-11-28" });
        assert.equal(second.push.pushed, false);
        assert.equal(second.push.reason, "up_to_date");
        assert.equal(eco.githubOps.filter((o) => o.method === "PUT").length, putCountAfterFirst);
        assert.equal(second.summary.totals.totalTokens, first.summary.totals.totalTokens);

        // Now corrupt Device B on remote and update Device C on remote.
        eco.brokenPaths.set("devices/2222222222222222/manifest.json", "corrupt");
        eco.seedRemoteDevice({
          deviceId: "3333333333333333",
          displayName: "Device C",
          revision: 2,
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
            {
              id: "c_2",
              t: "2026-11-28T02:30:00Z",
              agent: "claude",
              provider: "anthropic",
              model: "claude-sonnet-4",
              in: 200,
              out: 100,
              cache_read: 0,
              cache_write: 0,
              cost: 0.03,
              status: 200,
            },
          ],
        });

        clock += 60_000;
        const third = await engine.refresh({ range: "today", todayDay: "2026-11-28" });
        assert.equal(third.pull.ok, false);
        const deviceB = third.summary.devices.find((d) => d.deviceId === "2222222222222222");
        const deviceC = third.summary.devices.find((d) => d.deviceId === "3333333333333333");

        assert.equal(deviceB.status, "stale");
        assert.ok(deviceB.lastError);
        assert.equal(deviceB.totals.totalTokens, 500);
        assert.equal(deviceC.status, "ok");
        assert.equal(deviceC.totals.totalTokens, 650);
        assert.equal(third.summary.totals.totalTokens, 1800 + 500 + 650);
      } finally {
        await eco.stop();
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

      const eco = createFakeEcosystem();
      eco.seedRemoteDevice({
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

      const { gatewayBaseUrl, apiBaseUrl } = await eco.start();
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
        assert.equal(eco.githubOps.some((o) => o.method === "PUT"), false);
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
        await eco.stop();
      }
    });
  });
});
