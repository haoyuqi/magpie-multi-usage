import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { describe, it } from "node:test";
import { buildDeviceManifest, buildMonthlySnapshot, normalizeFeedRow } from "../src/aggregator.mjs";
import { startHttpServer, TOKEN_HEADER } from "../src/http-server.mjs";
import { createSyncEngine } from "../src/sync-engine.mjs";
import { createFakeGitHubServer } from "./helpers/fake-github.mjs";
import { makeTempDir } from "./helpers/temp-dir.mjs";

async function withTempDir(fn) {
  const dir = await makeTempDir("magpie-multi-usage-e2e-");
  try {
    return await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

function httpCall({ port, method = "GET", reqPath = "/", headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, method, path: reqPath, headers }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => {
        resolve({
          status: res.statusCode,
          headers: res.headers,
          text: Buffer.concat(chunks).toString("utf8"),
        });
      });
    });
    req.on("error", reject);
    if (body !== null) {
      req.write(body);
    }
    req.end();
  });
}

describe("end-to-end HTTP + sync + relay flow", () => {
  it("completes full setup, public-repo refusal, atomic single-commit publish, idempotency, and fault isolation over HTTP", async () => {
    await withTempDir(async (dir) => {
      const dataDir = path.join(dir, "plugin-data");
      const magpieDir = path.join(dir, "magpie");
      await fs.mkdir(magpieDir, { recursive: true });
      await fs.writeFile(
        path.join(magpieDir, "usage-computer.json"),
        JSON.stringify({ id: "1111111111111111", name: "Workstation" }),
        "utf8",
      );

      const secretPat = "github_pat_E2E_PRIVATE_TOKEN_4321";
      const fakeGitHub = createFakeGitHubServer({
        expectedToken: secretPat,
        repos: {
          "owner/public-repo": { id: 1, private: false },
          "owner/private-stats": { id: 2, private: true },
        },
      });

      // Seed a 128-bit fallback device alongside the 64-bit local Magpie device.
      const devBId = "22222222222222222222222222222222";
      const devBRow = normalizeFeedRow({
        id: "rem_b_1",
        t: "2026-11-28T01:00:00Z",
        agent: "codex",
        provider: "openai",
        model: "gpt-5",
        in: 600,
        out: 150,
        cache_read: 250,
        cache_write: 0,
        cost: 0.08,
        status: 200,
      }, { timeZone: "UTC" });
      const devBSnap = buildMonthlySnapshot({
        deviceId: devBId,
        month: "2026-11",
        rows: [devBRow],
        updatedAt: "2026-11-28T01:05:00.000Z",
      }).snapshot;
      const devBManifest = buildDeviceManifest({
        deviceId: devBId,
        displayName: "Headless Node",
        updatedAt: "2026-11-28T01:05:00.000Z",
        snapshots: [devBSnap],
      });
      fakeGitHub.seedFile("owner/private-stats", `devices/${devBId}/2026-11.json`, devBSnap);
      fakeGitHub.seedFile("owner/private-stats", `devices/${devBId}/manifest.json`, devBManifest);

      const fakeMagpie = http.createServer((req, res) => {
        const url = new URL(req.url, "http://127.0.0.1");
        res.setHeader("Content-Type", "application/json");
        const cursor = url.searchParams.get("cursor");
        res.end(JSON.stringify({
          rows: cursor === "start"
            ? [
                {
                  id: "loc_1",
                  seq: 1,
                  t: "2026-11-28T02:00:00Z",
                  agent: "claude",
                  provider: "anthropic",
                  model: "claude-sonnet-4",
                  in: 1000,
                  out: 300,
                  cache_read: 2000,
                  cache_write: 100,
                  cost: 0.22,
                  status: 200,
                  via: "",
                },
                {
                  id: "loc_forwarded",
                  seq: 2,
                  t: "2026-11-28T02:10:00Z",
                  agent: "claude",
                  provider: "anthropic",
                  model: "claude-sonnet-4",
                  in: 5000,
                  out: 5000,
                  cache_read: 0,
                  cache_write: 0,
                  cost: 5.0,
                  status: 200,
                  via: "upstream-node",
                },
              ]
            : [],
          deleted: [],
          next_cursor: "c_done",
          has_more: false,
        }));
      });

      await new Promise((resolve) => fakeMagpie.listen(0, "127.0.0.1", resolve));
      const gatewayBaseUrl = `http://127.0.0.1:${fakeMagpie.address().port}`;
      const apiBaseUrl = await fakeGitHub.listen();

      const engine = createSyncEngine({
        dataDir,
        magpieConfigDir: magpieDir,
        gatewayBaseUrl,
        apiBaseUrl,
        timeZone: "UTC",
        now: () => Date.parse("2026-11-28T03:00:00Z"),
        env: {},
      });
      const server = await startHttpServer({
        port: 0,
        dataDir,
        magpieConfigDir: magpieDir,
        env: {},
        engine,
      });

      try {
        const port = server.port;
        const host = `127.0.0.1:${port}`;

        // 1. Navigate to /, extract token, verify sandbox Origin: null CORS on JS modules & OPTIONS preflight.
        const pageRes = await httpCall({
          port,
          reqPath: "/",
          headers: { Host: host, "Sec-Fetch-Mode": "navigate" },
        });
        assert.equal(pageRes.status, 200);
        const tokenMatch = pageRes.text.match(/window\.__MULTI_USAGE_TOKEN__="([0-9a-f]+)"/);
        assert.ok(tokenMatch, "Bootstrap token must be injected into HTML");
        const token = tokenMatch[1];

        const preflight = await httpCall({
          port,
          method: "OPTIONS",
          reqPath: "/api/refresh",
          headers: { Host: host, Origin: "null" },
        });
        assert.equal(preflight.status, 204);
        assert.equal(preflight.headers["access-control-allow-origin"], "null");

        const servedAssets = new Map();
        for (const asset of ["/app.css", "/app.js", "/view-model.mjs"]) {
          const assetRes = await httpCall({ port, reqPath: asset, headers: { Host: host, Origin: "null" } });
          assert.equal(assetRes.status, 200, `${asset} should return 200`);
          servedAssets.set(asset, assetRes.text);
        }
        assert.match(
          servedAssets.get("/app.css"),
          /\.pill-btn-primary:hover:not\(:disabled\)\s*\{[^}]*background:\s*var\(--accent\)/,
          "served CSS must keep the primary action accent-colored on hover",
        );

        const authHeaders = {
          Host: host,
          Origin: "null",
          [TOKEN_HEADER]: token,
          "Content-Type": "application/json",
        };

        // 2. Public repository must be refused on test-connection.
        const pubTest = await httpCall({
          port,
          method: "POST",
          reqPath: "/api/test-connection",
          headers: authHeaders,
          body: JSON.stringify({ repo: "owner/public-repo", githubToken: secretPat }),
        });
        assert.equal(pubTest.status, 400);
        assert.equal(JSON.parse(pubTest.text).code, "PUBLIC_REPO_REFUSED");
        assert.equal(pubTest.text.includes(secretPat), false);

        // 3. Save private repository + PAT via /api/config.
        const saveRes = await httpCall({
          port,
          method: "POST",
          reqPath: "/api/config",
          headers: authHeaders,
          body: JSON.stringify({
            deviceName: "Workstation",
            repo: "owner/private-stats",
            githubToken: secretPat,
            pushEnabled: true,
            filterForwarded: true,
          }),
        });
        assert.equal(saveRes.status, 200);
        assert.equal(saveRes.text.includes(secretPat), false);

        // 3b. The non-mutating connection probe accepts the initialized private branch.
        const connOk = await httpCall({
          port,
          method: "POST",
          reqPath: "/api/test-connection",
          headers: authHeaders,
          body: JSON.stringify({
            repo: "owner/private-stats",
            branch: "main",
            prefix: "devices",
            githubToken: secretPat,
          }),
        });
        assert.equal(connOk.status, 200);
        const connBody = JSON.parse(connOk.text);
        assert.equal(connBody.ok, true);
        assert.equal(connBody.branch, "main");
        assert.equal(connOk.text.includes(secretPat), false);

        // 4. First refresh publishes local usage atomically and pulls Device B.
        const ref1 = await httpCall({
          port,
          method: "POST",
          reqPath: "/api/refresh",
          headers: authHeaders,
          body: JSON.stringify({ range: "7d", device: "all" }),
        });
        assert.equal(ref1.status, 200);
        const body1 = JSON.parse(ref1.text);
        assert.equal(body1.push.pushed, true);
        assert.equal(body1.summary.totals.calls, 2);
        assert.equal(body1.summary.totals.excludedForwarded, 1);
        assert.equal(body1.summary.totals.totalTokens, 3400 + 1000);
        assert.equal(body1.summary.totals.cost, 0.3);

        // 5. Second refresh is idempotent (0 new PATCHes, identical totals).
        const patchesBefore = fakeGitHub.operations.filter((o) => o.method === "PATCH").length;
        const ref2 = await httpCall({
          port,
          method: "POST",
          reqPath: "/api/refresh",
          headers: authHeaders,
          body: JSON.stringify({ range: "7d", device: "all" }),
        });
        assert.equal(ref2.status, 200);
        const body2 = JSON.parse(ref2.text);
        assert.equal(body2.push.pushed, false);
        assert.equal(fakeGitHub.operations.filter((o) => o.method === "PATCH").length, patchesBefore);
        assert.equal(body2.summary.totals.totalTokens, body1.summary.totals.totalTokens);

        // 6. Remote failure on Device B after a branch update preserves cached totals and marks Device B stale.
        fakeGitHub.seedFile("owner/private-stats", `devices/${devBId}/manifest.json`, {
          ...devBManifest,
          revision: 2,
        });
        fakeGitHub.repoStates.get("owner/private-stats").brokenPaths.set(
          `devices/${devBId}/manifest.json`,
          "error",
        );
        const ref3 = await httpCall({
          port,
          method: "POST",
          reqPath: "/api/refresh",
          headers: authHeaders,
          body: JSON.stringify({ range: "7d", device: "all" }),
        });
        assert.equal(ref3.status, 200);
        const body3 = JSON.parse(ref3.text);
        const devB = body3.summary.devices.find((d) => d.deviceId === devBId);
        assert.equal(devB.status, "stale");
        assert.equal(devB.totals.totalTokens, 1000);
        assert.equal(body3.summary.totals.totalTokens, 4400);

        // 7. Verify magpieConfigDir remained completely untouched (only original fixture file).
        assert.deepEqual(await fs.readdir(magpieDir), ["usage-computer.json"]);
      } finally {
        await server.close();
        await fakeGitHub.close();
        await new Promise((resolve) => fakeMagpie.close(resolve));
      }
    });
  });

  it("serves local usage out of the box with no relay configured and zero remote traffic", async () => {
    await withTempDir(async (dir) => {
      const dataDir = path.join(dir, "plugin-data");
      const magpieDir = path.join(dir, "magpie");
      await fs.mkdir(magpieDir, { recursive: true });
      await fs.writeFile(
        path.join(magpieDir, "usage-computer.json"),
        JSON.stringify({ id: "3333333333333333", name: "Laptop" }),
        "utf8",
      );

      let gatewayHits = 0;
      const fakeMagpie = http.createServer((req, res) => {
        const url = new URL(req.url, "http://127.0.0.1");
        res.setHeader("Content-Type", "application/json");
        gatewayHits += 1;
        const cursor = url.searchParams.get("cursor");
        res.end(JSON.stringify({
          rows: cursor === "start"
            ? [
                {
                  id: "loc_boot_1",
                  seq: 1,
                  t: "2026-11-28T02:00:00Z",
                  agent: "opencode",
                  provider: "magpie",
                  model: "glm-4.7",
                  in: 1000,
                  out: 300,
                  cache_read: 2000,
                  cache_write: 100,
                  cost: 0.22,
                  status: 200,
                  via: "",
                },
              ]
            : [],
          deleted: [],
          next_cursor: "c_done",
          has_more: false,
        }));
      });
      await new Promise((resolve) => fakeMagpie.listen(0, "127.0.0.1", resolve));

      // Guard server: if the plugin contacts any GitHub endpoint while unconfigured, this fails loudly.
      const guard = createFakeGitHubServer({ expectedToken: "github_pat_NEVER_USED", repos: {} });
      const apiBaseUrl = await guard.listen();

      const engine = createSyncEngine({
        dataDir,
        magpieConfigDir: magpieDir,
        gatewayBaseUrl: `http://127.0.0.1:${fakeMagpie.address().port}`,
        apiBaseUrl,
        timeZone: "UTC",
        now: () => Date.parse("2026-11-28T03:00:00Z"),
        env: {},
      });
      const server = await startHttpServer({ port: 0, dataDir, magpieConfigDir: magpieDir, env: {}, engine });

      try {
        const host = `127.0.0.1:${server.port}`;
        const pageRes = await httpCall({
          port: server.port,
          reqPath: "/",
          headers: { Host: host, "Sec-Fetch-Mode": "navigate" },
        });
        assert.equal(pageRes.status, 200);
        const token = pageRes.text.match(/window\.__MULTI_USAGE_TOKEN__="([0-9a-f]+)"/)[1];
        const authHeaders = {
          Host: host,
          Origin: "null",
          [TOKEN_HEADER]: token,
          "Content-Type": "application/json",
        };

        // 1. Boot auto-ingest: exactly what app.js syncLocalOnBoot() sends (no push, no pull).
        const boot = await httpCall({
          port: server.port,
          method: "POST",
          reqPath: "/api/refresh",
          headers: authHeaders,
          body: JSON.stringify({ range: "7d", device: "all", push: false, pull: false }),
        });
        assert.equal(boot.status, 200);
        const bootBody = JSON.parse(boot.text);
        assert.equal(bootBody.local.ok, true);
        assert.equal(bootBody.push.skipped, true);
        assert.equal(bootBody.pull.skipped, true);
        assert.equal(bootBody.summary.totals.calls, 1);
        assert.equal(bootBody.summary.totals.totalTokens, 3400);
        assert.equal(bootBody.summary.totals.excludedForwarded, 0);

        // 2. A default full refresh also stays fully offline while no repo/token is configured.
        const refresh = await httpCall({
          port: server.port,
          method: "POST",
          reqPath: "/api/refresh",
          headers: authHeaders,
          body: JSON.stringify({ range: "7d", device: "all" }),
        });
        assert.equal(refresh.status, 200);
        const refreshBody = JSON.parse(refresh.text);
        assert.equal(refreshBody.push.reason, "not_configured");
        assert.equal(refreshBody.pull.reason, "not_configured");
        assert.equal(refreshBody.summary.totals.calls, 1);

        // 2b. Boot's stale remote phase is remote-only: it must not ingest again,
        // and a no-op pull returns no summary for the UI to re-render.
        const gatewayHitsBeforeRemoteOnly = gatewayHits;
        const remoteOnly = await httpCall({
          port: server.port,
          method: "POST",
          reqPath: "/api/refresh",
          headers: authHeaders,
          body: JSON.stringify({ range: "7d", device: "all", push: false, pull: false, pullIfStale: true, ingest: false }),
        });
        assert.equal(remoteOnly.status, 200);
        const remoteOnlyBody = JSON.parse(remoteOnly.text);
        assert.equal(remoteOnlyBody.local.ok, true);
        assert.equal(remoteOnlyBody.push.skipped, true);
        assert.equal(remoteOnlyBody.pull.skipped, true);
        assert.equal(remoteOnlyBody.pull.reason, "not_configured");
        assert.equal(remoteOnlyBody.summary, null);
        assert.equal(gatewayHits, gatewayHitsBeforeRemoteOnly, "remote-only boot phase must not re-ingest");

        // 3. Local-only summary reflects ingested usage with the local device healthy.
        const summary = await httpCall({
          port: server.port,
          reqPath: "/api/summary?range=7d&device=all",
          headers: authHeaders,
        });
        assert.equal(summary.status, 200);
        const summaryBody = JSON.parse(summary.text);
        const local = summaryBody.devices.find((d) => d.deviceId === "3333333333333333");
        assert.ok(local, "local device must appear in the zero-config summary");
        assert.equal(local.status, "ok");
        assert.equal(local.totals.totalTokens, 3400);

        assert.ok(gatewayHits >= 1, "local gateway feed must have been ingested");
        assert.equal(guard.operations.length, 0, "no GitHub API traffic may occur while unconfigured");
        assert.deepEqual(await fs.readdir(magpieDir), ["usage-computer.json"]);
      } finally {
        await server.close();
        await guard.close();
        await new Promise((resolve) => fakeMagpie.close(resolve));
      }
    });
  });

  it("persists and validates the language selection across /api/config round-trips", async () => {
    await withTempDir(async (dir) => {
      const dataDir = path.join(dir, "plugin-data");
      const magpieDir = path.join(dir, "magpie");
      await fs.mkdir(magpieDir, { recursive: true });

      const engine = createSyncEngine({ dataDir, magpieConfigDir: magpieDir, timeZone: "UTC", env: {} });
      const server = await startHttpServer({ port: 0, dataDir, magpieConfigDir: magpieDir, env: {}, engine });

      try {
        const host = `127.0.0.1:${server.port}`;
        const pageRes = await httpCall({
          port: server.port,
          reqPath: "/",
          headers: { Host: host, "Sec-Fetch-Mode": "navigate" },
        });
        assert.equal(pageRes.status, 200);
        const token = pageRes.text.match(/window\.__MULTI_USAGE_TOKEN__="([0-9a-f]+)"/)[1];
        const authHeaders = {
          Host: host,
          Origin: "null",
          [TOKEN_HEADER]: token,
          "Content-Type": "application/json",
        };

        // 1. Default view is "auto" before any selection.
        const initial = JSON.parse(
          (await httpCall({ port: server.port, reqPath: "/api/config", headers: authHeaders })).text,
        );
        assert.equal(initial.lang, "auto");
        assert.equal(initial.tokenConfigured, false);

        // 2. zh selection persists to config.json and echoes back without leaking token fields.
        // Intentional CJK fixture: device names set via the UI must round-trip
        // non-ASCII data through config.json, so this deliberately uses CJK text.
        const saveZh = await httpCall({
          port: server.port,
          method: "POST",
          reqPath: "/api/config",
          headers: authHeaders,
          body: JSON.stringify({ lang: "zh", deviceName: "本地工作站" }),
        });
        assert.equal(saveZh.status, 200);
        const savedView = JSON.parse(saveZh.text);
        assert.equal(savedView.lang, "zh");
        assert.equal(savedView.deviceName, "本地工作站");
        assert.equal(Object.hasOwn(savedView, "githubToken"), false);

        const diskCfg = JSON.parse(await fs.readFile(path.join(dataDir, "config.json"), "utf8"));
        assert.equal(diskCfg.lang, "zh");
        assert.equal(diskCfg.deviceName, "本地工作站");
        assert.equal(Object.hasOwn(diskCfg, "githubToken"), false);

        // 3. A partial update without lang keeps the previous selection.
        const partial = await httpCall({
          port: server.port,
          method: "POST",
          reqPath: "/api/config",
          headers: authHeaders,
          body: JSON.stringify({ deviceName: "Workstation" }),
        });
        assert.equal(partial.status, 200);
        assert.equal(JSON.parse(partial.text).lang, "zh");

        // 4. Mixed-case input normalizes to lowercase auto.
        const autoSave = await httpCall({
          port: server.port,
          method: "POST",
          reqPath: "/api/config",
          headers: authHeaders,
          body: JSON.stringify({ lang: "AUTO" }),
        });
        assert.equal(autoSave.status, 200);
        assert.equal(JSON.parse(autoSave.text).lang, "auto");

        // 5. Unsupported languages are rejected upfront without mutating stored config.
        const bad = await httpCall({
          port: server.port,
          method: "POST",
          reqPath: "/api/config",
          headers: authHeaders,
          body: JSON.stringify({ lang: "fr" }),
        });
        assert.equal(bad.status, 400);
        assert.equal(JSON.parse(bad.text).code, "INVALID_LANG");
        const afterBad = JSON.parse(
          (await httpCall({ port: server.port, reqPath: "/api/config", headers: authHeaders })).text,
        );
        assert.equal(afterBad.lang, "auto");

        assert.deepEqual(await fs.readdir(magpieDir), []);
      } finally {
        await server.close();
      }
    });
  });

  it("pulls once via POST /api/refresh pullIfStale, skips while fresh, and honors manual mode", async () => {
    await withTempDir(async (dir) => {
      const dataDir = path.join(dir, "plugin-data");
      const magpieDir = path.join(dir, "magpie");
      await fs.mkdir(magpieDir, { recursive: true });
      await fs.writeFile(
        path.join(magpieDir, "usage-computer.json"),
        JSON.stringify({ id: "1111111111111111", name: "Viewer" }),
        "utf8",
      );

      const secretPat = "github_pat_E2E_STALE_PULL_4321";
      const fakeGitHub = createFakeGitHubServer({
        expectedToken: secretPat,
        repos: { "owner/private-stats": { id: 9, private: true } },
      });
      const devBId = "22222222222222222222222222222222";
      const devBRow = normalizeFeedRow({
        id: "rem_stale_1",
        t: "2026-11-28T01:00:00Z",
        agent: "codex",
        provider: "openai",
        model: "gpt-5",
        in: 400,
        out: 100,
        cache_read: 0,
        cache_write: 0,
        cost: 0.04,
        status: 200,
      }, { timeZone: "UTC" });
      const devBSnap = buildMonthlySnapshot({
        deviceId: devBId,
        month: "2026-11",
        rows: [devBRow],
        updatedAt: "2026-11-28T01:05:00.000Z",
      }).snapshot;
      const devBManifest = buildDeviceManifest({
        deviceId: devBId,
        displayName: "Remote Node",
        updatedAt: "2026-11-28T01:05:00.000Z",
        snapshots: [devBSnap],
      });
      fakeGitHub.seedFile("owner/private-stats", `devices/${devBId}/2026-11.json`, devBSnap);
      fakeGitHub.seedFile("owner/private-stats", `devices/${devBId}/manifest.json`, devBManifest);

      const fakeMagpie = http.createServer((_req, res) => {
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ rows: [], deleted: [], next_cursor: "c_done", has_more: false }));
      });
      await new Promise((resolve) => fakeMagpie.listen(0, "127.0.0.1", resolve));
      const gatewayBaseUrl = `http://127.0.0.1:${fakeMagpie.address().port}`;
      const apiBaseUrl = await fakeGitHub.listen();

      const engine = createSyncEngine({
        dataDir,
        magpieConfigDir: magpieDir,
        gatewayBaseUrl,
        apiBaseUrl,
        timeZone: "UTC",
        now: () => Date.parse("2026-11-28T03:00:00Z"),
        env: {},
      });
      const server = await startHttpServer({ port: 0, dataDir, magpieConfigDir: magpieDir, env: {}, engine });

      try {
        const host = `127.0.0.1:${server.port}`;
        const pageRes = await httpCall({
          port: server.port,
          reqPath: "/",
          headers: { Host: host, "Sec-Fetch-Mode": "navigate" },
        });
        assert.equal(pageRes.status, 200);
        const token = pageRes.text.match(/window\.__MULTI_USAGE_TOKEN__="([0-9a-f]+)"/)[1];
        const authHeaders = {
          Host: host,
          Origin: "null",
          [TOKEN_HEADER]: token,
          "Content-Type": "application/json",
        };

        const cfgRes = await httpCall({
          port: server.port,
          method: "POST",
          reqPath: "/api/config",
          headers: authHeaders,
          body: JSON.stringify({
            repo: "owner/private-stats",
            githubToken: secretPat,
            pushEnabled: false,
            autoSyncIntervalMin: 3,
          }),
        });
        assert.equal(cfgRes.status, 200);

        const pull1 = JSON.parse((await httpCall({
          port: server.port,
          method: "POST",
          reqPath: "/api/refresh",
          headers: authHeaders,
          body: JSON.stringify({ range: "7d", device: "all", push: false, pull: false, pullIfStale: true, ingest: false }),
        })).text);
        assert.equal(pull1.pull.ok, true);
        assert.equal(pull1.pull.skipped, false);
        assert.ok(pull1.summary);
        assert.equal(pull1.summary.totals.totalTokens, 500);
        assert.equal(pull1.summary.sync.autoSyncIntervalMin, 3);
        assert.equal(pull1.summary.sync.lastPullAt, "2026-11-28T03:00:00.000Z");

        const opsAfterPull1 = fakeGitHub.operations.length;
        assert.ok(opsAfterPull1 > 0);

        const pull2 = JSON.parse((await httpCall({
          port: server.port,
          method: "POST",
          reqPath: "/api/refresh",
          headers: authHeaders,
          body: JSON.stringify({ range: "7d", device: "all", push: false, pull: false, pullIfStale: true, ingest: false }),
        })).text);
        assert.equal(pull2.pull.ok, true);
        assert.equal(pull2.pull.skipped, true);
        assert.equal(pull2.pull.reason, "fresh");
        assert.equal(pull2.summary, null);
        assert.equal(fakeGitHub.operations.length, opsAfterPull1);

        await httpCall({
          port: server.port,
          method: "POST",
          reqPath: "/api/config",
          headers: authHeaders,
          body: JSON.stringify({ autoSyncIntervalMin: 0 }),
        });

        const pull3 = JSON.parse((await httpCall({
          port: server.port,
          method: "POST",
          reqPath: "/api/refresh",
          headers: authHeaders,
          body: JSON.stringify({ range: "7d", device: "all", push: false, pull: false, pullIfStale: true, ingest: false }),
        })).text);
        assert.equal(pull3.pull.ok, true);
        assert.equal(pull3.pull.skipped, true);
        assert.equal(pull3.pull.reason, "manual_sync");
        assert.equal(pull3.summary, null);
        assert.equal(fakeGitHub.operations.length, opsAfterPull1);
      } finally {
        await server.close();
        await fakeGitHub.close();
        await new Promise((resolve) => fakeMagpie.close(resolve));
      }
    });
  });
});

describe("fake GitHub relay helper", () => {
  it("rejects bad credentials, unknown repos, unknown refs, and unsupported routes", async () => {
    const fake = createFakeGitHubServer({
      expectedToken: "helper-token",
      repos: {
        "owner/private": { id: 7 },
        "owner/uninitialized": { id: 8, branchExists: false },
      },
    });
    const base = await fake.listen();
    const auth = { authorization: "Bearer helper-token" };
    try {
      // Default repo metadata is private and seeded lazily.
      const created = fake.ensureRepo("owner/lazy");
      assert.equal(created.private, true);
      assert.throws(() => fake.seedFile("owner/unknown", "devices/a.json", {}), /Unknown fake repo/);

      const plain = fake.seedFile("owner/private", "notes/plain.txt", "plain text");
      assert.equal(typeof plain.sha, "string");

      let res = await fetch(`${base}/repos/owner/private`);
      assert.equal(res.status, 401);
      assert.equal((await res.json()).message, "Bad credentials");

      res = await fetch(`${base}/not-a-repository`, { headers: auth });
      assert.equal(res.status, 404);

      res = await fetch(`${base}/repos/owner/missing`, { headers: auth });
      assert.equal(res.status, 404);

      res = await fetch(`${base}/repos/owner/private/git/commits/deadbeef`, { headers: auth });
      assert.equal(res.status, 404);
      assert.equal((await res.json()).message, "Commit not found");

      res = await fetch(`${base}/repos/owner/uninitialized/git/ref/heads/main`, { headers: auth });
      assert.equal(res.status, 404);
      assert.equal((await res.json()).message, "Reference not found");

      res = await fetch(`${base}/repos/owner/private/git/ref/heads/release`, { headers: auth });
      assert.equal(res.status, 404);

      // A repo sub-resource that matches no handler falls through to 404.
      res = await fetch(`${base}/repos/owner/private/git/ref/tags/v1`, { headers: auth });
      assert.equal(res.status, 404);
      assert.equal((await res.json()).message, "Not Found");
    } finally {
      await fake.close();
    }
  });

  it("supports plain blobs, tree deletions, parentless commits, and CAS ref updates", async () => {
    const fake = createFakeGitHubServer({
      expectedToken: "helper-token",
      repos: { "owner/private": { id: 7 } },
    });
    const base = await fake.listen();
    const auth = { authorization: "Bearer helper-token", "content-type": "application/json" };
    try {
      let res = await fetch(`${base}/repos/owner/private/git/blobs`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ content: "hello blob", encoding: "utf-8" }),
      });
      assert.equal(res.status, 201);
      const blob = await res.json();

      // Missing base_tree and tree array fall back to the current file map.
      res = await fetch(`${base}/repos/owner/private/git/trees`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({}),
      });
      assert.equal(res.status, 201);

      res = await fetch(`${base}/repos/owner/private/git/trees`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({
          base_tree: "does-not-exist",
          tree: [
            { path: "devices/a.json", sha: blob.sha },
            { path: "devices/old.json", sha: null },
            { path: "devices/unknown.json", sha: "deadbeef" },
          ],
        }),
      });
      assert.equal(res.status, 201);
      const tree = await res.json();

      res = await fetch(`${base}/repos/owner/private/git/commits`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ tree: tree.sha, message: "helper commit" }),
      });
      assert.equal(res.status, 201);
      const commit = await res.json();

      res = await fetch(`${base}/repos/owner/private/git/refs/heads/main`, {
        method: "PATCH",
        headers: auth,
        body: JSON.stringify({ sha: "does-not-exist", force: false }),
      });
      assert.equal(res.status, 422);
      assert.equal((await res.json()).message, "Invalid commit SHA");

      res = await fetch(`${base}/repos/owner/private/git/refs/heads/main`, {
        method: "PATCH",
        headers: auth,
        body: JSON.stringify({ sha: commit.sha, force: false }),
      });
      assert.equal(res.status, 200);

      res = await fetch(`${base}/repos/owner/private/contents/devices/a.json`, { headers: auth });
      assert.equal(res.status, 200);
      const contents = await res.json();
      assert.equal(Buffer.from(contents.content, "base64").toString("utf8"), "hello blob");
    } finally {
      await fake.close();
    }
  });
});
