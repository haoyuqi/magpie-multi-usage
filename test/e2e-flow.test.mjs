import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { buildDeviceManifest, buildMonthlySnapshot, normalizeFeedRow } from "../src/aggregator.mjs";
import { startHttpServer, TOKEN_HEADER } from "../src/http-server.mjs";
import { createSyncEngine } from "../src/sync-engine.mjs";

async function withTempDir(fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "magpie-multi-usage-e2e-"));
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
  it("completes full setup, public-repo refusal, two-phase sync, idempotency, and fault isolation over HTTP", async () => {
    await withTempDir(async (dir) => {
      const dataDir = path.join(dir, "plugin-data");
      const magpieDir = path.join(dir, "magpie");
      await fs.mkdir(magpieDir, { recursive: true });
      await fs.writeFile(
        path.join(magpieDir, "usage-computer.json"),
        JSON.stringify({ id: "1111111111111111", name: "Workstation" }),
        "utf8",
      );

      const githubFiles = new Map();
      const githubOps = [];
      let failDeviceB = false;
      const sha1 = (s) => crypto.createHash("sha1").update(s, "utf8").digest("hex");

      // Seed remote Device B in fake private GitHub repository.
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
        deviceId: "2222222222222222",
        month: "2026-11",
        rows: [devBRow],
        updatedAt: "2026-11-28T01:05:00.000Z",
      }).snapshot;
      const devBManifest = buildDeviceManifest({
        deviceId: "2222222222222222",
        displayName: "Headless Node",
        updatedAt: "2026-11-28T01:05:00.000Z",
        snapshots: [devBSnap],
      });
      for (const [p, obj] of [
        ["devices/2222222222222222/2026-11.json", devBSnap],
        ["devices/2222222222222222/manifest.json", devBManifest],
      ]) {
        const text = `${JSON.stringify(obj, null, 2)}\n`;
        const sha = sha1(text);
        githubFiles.set(p, { text, sha, etag: `"e-${sha.slice(0, 8)}"` });
      }

      const fakeMagpie = http.createServer((req, res) => {
        const url = new URL(req.url, "http://127.0.0.1");
        res.setHeader("Content-Type", "application/json");
        const cursor = url.searchParams.get("cursor");
        res.end(JSON.stringify({
          rows: cursor === "start"
            ? [
                {
                  id: "loc_1",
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

      const fakeGitHub = http.createServer(async (req, res) => {
        const url = new URL(req.url, "http://127.0.0.1");
        let rawBody = "";
        for await (const chunk of req) {
          rawBody += chunk;
        }
        githubOps.push({ method: req.method, path: url.pathname });
        res.setHeader("Content-Type", "application/json");

        if (req.method === "GET" && url.pathname === "/repos/owner/public-repo") {
          res.end(JSON.stringify({ full_name: "owner/public-repo", private: false, default_branch: "main" }));
          return;
        }
        if (req.method === "GET" && url.pathname === "/repos/owner/private-stats") {
          res.end(JSON.stringify({
            full_name: "owner/private-stats",
            private: true,
            default_branch: "main",
            permissions: { pull: true, push: true },
          }));
          return;
        }
        if (req.method === "GET" && url.pathname === "/repos/owner/private-stats/branches/main") {
          res.end(JSON.stringify({ name: "main" }));
          return;
        }

        const prefix = "/repos/owner/private-stats/contents/";
        if (url.pathname.startsWith(prefix)) {
          const repoPath = decodeURIComponent(url.pathname.slice(prefix.length));
          if (failDeviceB && repoPath.startsWith("devices/2222222222222222/")) {
            res.statusCode = 500;
            res.end(JSON.stringify({ message: "Transient remote error" }));
            return;
          }
          if (req.method === "GET") {
            if (githubFiles.has(repoPath)) {
              const entry = githubFiles.get(repoPath);
              if (req.headers["if-none-match"] === entry.etag) {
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
            const parsed = JSON.parse(rawBody);
            const text = Buffer.from(parsed.content, "base64").toString("utf8");
            const sha = sha1(text);
            githubFiles.set(repoPath, { text, sha, etag: `"e-${sha.slice(0, 8)}"` });
            res.end(JSON.stringify({ content: { path: repoPath, sha } }));
            return;
          }
        }

        res.statusCode = 404;
        res.end(JSON.stringify({ message: "Not Found" }));
      });

      await new Promise((resolve) => fakeMagpie.listen(0, "127.0.0.1", resolve));
      await new Promise((resolve) => fakeGitHub.listen(0, "127.0.0.1", resolve));

      const gatewayBaseUrl = `http://127.0.0.1:${fakeMagpie.address().port}`;
      const apiBaseUrl = `http://127.0.0.1:${fakeGitHub.address().port}`;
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

        // 1. Navigate to / and extract injected token + verify static UI assets serve cleanly.
        const pageRes = await httpCall({
          port,
          reqPath: "/",
          headers: { Host: host, "Sec-Fetch-Mode": "navigate" },
        });
        assert.equal(pageRes.status, 200);
        const tokenMatch = pageRes.text.match(/window\.__MULTI_USAGE_TOKEN__="([0-9a-f]+)"/);
        assert.ok(tokenMatch, "Bootstrap token must be injected into HTML");
        const token = tokenMatch[1];

        for (const asset of ["/app.css", "/app.js", "/view-model.mjs"]) {
          const assetRes = await httpCall({ port, reqPath: asset, headers: { Host: host } });
          assert.equal(assetRes.status, 200, `${asset} should return 200`);
        }

        const authHeaders = {
          Host: host,
          [TOKEN_HEADER]: token,
          "Content-Type": "application/json",
        };
        const secretPat = "github_pat_E2E_PRIVATE_TOKEN_4321";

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

        // 4. First refresh publishes local usage and pulls Device B.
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

        // 5. Second refresh is idempotent (0 new PUTs, identical totals).
        const putsBefore = githubOps.filter((o) => o.method === "PUT").length;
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
        assert.equal(githubOps.filter((o) => o.method === "PUT").length, putsBefore);
        assert.equal(body2.summary.totals.totalTokens, body1.summary.totals.totalTokens);

        // 6. Remote failure on Device B preserves cached totals and marks Device B stale.
        failDeviceB = true;
        const ref3 = await httpCall({
          port,
          method: "POST",
          reqPath: "/api/refresh",
          headers: authHeaders,
          body: JSON.stringify({ range: "7d", device: "all" }),
        });
        assert.equal(ref3.status, 200);
        const body3 = JSON.parse(ref3.text);
        const devB = body3.summary.devices.find((d) => d.deviceId === "2222222222222222");
        assert.equal(devB.status, "stale");
        assert.equal(devB.totals.totalTokens, 1000);
        assert.equal(body3.summary.totals.totalTokens, 4400);

        // 7. Verify magpieConfigDir remained completely untouched (only our original fixture file).
        assert.deepEqual(await fs.readdir(magpieDir), ["usage-computer.json"]);
      } finally {
        await server.close();
        await new Promise((resolve) => fakeMagpie.close(resolve));
        await new Promise((resolve) => fakeGitHub.close(resolve));
      }
    });
  });
});
