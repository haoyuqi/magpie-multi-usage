import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import plugin, { startPluginServer, stopPluginServerForTests } from "../index.mjs";
import { getConfigPaths } from "../src/config.mjs";
import { startHttpServer, TOKEN_HEADER } from "../src/http-server.mjs";
import { createSyncEngine, resetSharedSyncEngines } from "../src/sync-engine.mjs";

async function withTempDir(fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "magpie-multi-usage-http-"));
  try {
    return await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

function rawHttpRequest({ port, method = "GET", requestPath = "/", headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        method,
        path: requestPath,
        headers,
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          resolve({
            status: res.statusCode,
            headers: res.headers,
            text: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    req.on("error", reject);
    if (body !== null) {
      req.write(body);
    }
    req.end();
  });
}

describe("http-server, launcher, and plugin lifecycle", () => {
  it("enforces Host, Origin, navigation, and token auth guards and never leaks PATs", async () => {
    await withTempDir(async (dir) => {
      const dataDir = path.join(dir, "data");
      const magpieDir = path.join(dir, "magpie");
      await fs.mkdir(magpieDir, { recursive: true });
      await fs.writeFile(
        path.join(magpieDir, "usage-computer.json"),
        JSON.stringify({ id: "a1b2c3d4e5f60708", name: "Test Node" }),
        "utf8",
      );

      const engine = createSyncEngine({
        dataDir,
        magpieConfigDir: magpieDir,
        env: {},
        fetchImpl: async () => {
          throw new Error("Unexpected network fetch in security test");
        },
      });

      const handle = await startHttpServer({
        port: 0,
        dataDir,
        magpieConfigDir: magpieDir,
        env: {},
        engine,
      });

      try {
        assert.equal(handle.listening, true);
        const port = handle.port;
        const loopbackHost = `127.0.0.1:${port}`;

        // 1. Anonymous health check succeeds with no secrets.
        const health = await rawHttpRequest({
          port,
          requestPath: "/api/health",
          headers: { Host: loopbackHost },
        });
        assert.equal(health.status, 200);
        const healthBody = JSON.parse(health.text);
        assert.equal(healthBody.ok, true);
        assert.equal(health.text.includes(handle.token), false);

        // 2. Non-loopback Host and cross-origin Origin are rejected with 403.
        const badHost = await rawHttpRequest({
          port,
          requestPath: "/api/health",
          headers: { Host: `evil.example.com:${port}` },
        });
        assert.equal(badHost.status, 403);

        const badOrigin = await rawHttpRequest({
          port,
          requestPath: "/api/health",
          headers: { Host: loopbackHost, Origin: "https://evil.example.com" },
        });
        assert.equal(badOrigin.status, 403);

        // 3. Unauthenticated /api/* endpoints return 401.
        for (const [method, reqPath] of [
          ["GET", "/api/summary"],
          ["GET", "/api/config"],
          ["POST", "/api/config"],
          ["POST", "/api/refresh"],
          ["POST", "/api/test-connection"],
        ]) {
          const unauth = await rawHttpRequest({
            port,
            method,
            requestPath: reqPath,
            headers: { Host: loopbackHost },
          });
          assert.equal(unauth.status, 401, `${method} ${reqPath} must require token`);
        }

        // 4. Token-bearing GET / rejects non-navigate fetches and allows navigate + plain-HTTP LAN nav.
        const nonNav = await rawHttpRequest({
          port,
          requestPath: "/",
          headers: { Host: loopbackHost, "Sec-Fetch-Mode": "cors" },
        });
        assert.equal(nonNav.status, 403);

        const nav = await rawHttpRequest({
          port,
          requestPath: "/",
          headers: { Host: loopbackHost, "Sec-Fetch-Mode": "navigate" },
        });
        assert.equal(nav.status, 200);
        assert.equal(nav.text.includes(handle.token), true);
        assert.equal(nav.headers["set-cookie"], undefined);
        assert.equal(nav.headers["access-control-allow-origin"], undefined);
        assert.match(String(nav.headers["content-security-policy"]), /nonce-/);

        const lanNav = await rawHttpRequest({
          port,
          requestPath: "/",
          headers: { Host: loopbackHost, Accept: "text/html,application/xhtml+xml" },
        });
        assert.equal(lanNav.status, 200);

        // 5. Authenticated config save/read preserves PAT on empty update, clears on clearToken, never echoes raw PAT.
        const rawPat = "github_pat_HTTP_SECURITY_SECRET_9876";
        const authHeaders = {
          Host: loopbackHost,
          [TOKEN_HEADER]: handle.token,
          "Content-Type": "application/json",
        };

        const postCfg = await rawHttpRequest({
          port,
          method: "POST",
          requestPath: "/api/config",
          headers: authHeaders,
          body: JSON.stringify({
            deviceName: "Workstation",
            repo: "owner/private-usage",
            githubToken: rawPat,
          }),
        });
        assert.equal(postCfg.status, 200);
        assert.equal(postCfg.text.includes(rawPat), false);
        const cfg1 = JSON.parse(postCfg.text);
        assert.equal(cfg1.tokenConfigured, true);
        assert.equal(cfg1.tokenHint, "gith...9876");

        // Empty githubToken keeps existing token intact.
        const postKeep = await rawHttpRequest({
          port,
          method: "POST",
          requestPath: "/api/config",
          headers: authHeaders,
          body: JSON.stringify({
            deviceName: "Workstation Renamed",
            githubToken: "",
          }),
        });
        assert.equal(postKeep.status, 200);
        const cfg2 = JSON.parse(postKeep.text);
        assert.equal(cfg2.deviceName, "Workstation Renamed");
        assert.equal(cfg2.tokenConfigured, true);

        // clearToken removes credentials.json.
        const postClear = await rawHttpRequest({
          port,
          method: "POST",
          requestPath: "/api/config",
          headers: authHeaders,
          body: JSON.stringify({ clearToken: true }),
        });
        assert.equal(postClear.status, 200);
        const cfg3 = JSON.parse(postClear.text);
        assert.equal(cfg3.tokenConfigured, false);
        assert.equal(cfg3.tokenHint, "");

        // 6. Summary validates range parameter.
        const badRange = await rawHttpRequest({
          port,
          requestPath: "/api/summary?range=999d",
          headers: { Host: loopbackHost, [TOKEN_HEADER]: handle.token },
        });
        assert.equal(badRange.status, 400);

        const okSummary = await rawHttpRequest({
          port,
          requestPath: "/api/summary?range=7d",
          headers: { Host: loopbackHost, [TOKEN_HEADER]: handle.token },
        });
        assert.equal(okSummary.status, 200);
        const summary = JSON.parse(okSummary.text);
        assert.equal(summary.devices[0].deviceId, "a1b2c3d4e5f60708");
      } finally {
        await handle.close();
      }
    });
  });

  it("recovers from EADDRINUSE during rolling restarts without blocking startup", async () => {
    await withTempDir(async (dir) => {
      const blocker = http.createServer((_req, res) => res.end("old"));
      await new Promise((resolve) => blocker.listen(0, "127.0.0.1", resolve));
      const occupiedPort = blocker.address().port;

      const handle = await startHttpServer({
        port: occupiedPort,
        dataDir: path.join(dir, "data"),
        magpieConfigDir: path.join(dir, "magpie"),
        env: {},
        bgInitialDelayMs: 25,
        bgMaxDelayMs: 50,
      });

      try {
        assert.equal(handle.listening, false);

        await new Promise((resolve) => blocker.close(resolve));
        const boundPort = await handle.ready;
        assert.equal(boundPort, occupiedPort);
        assert.equal(handle.listening, true);

        const health = await rawHttpRequest({
          port: occupiedPort,
          requestPath: "/api/health",
          headers: { Host: `127.0.0.1:${occupiedPort}` },
        });
        assert.equal(health.status, 200);
      } finally {
        await handle.close();
        if (blocker.listening) {
          await new Promise((resolve) => blocker.close(resolve));
        }
      }
    });
  });

  it("enforces sandbox invariants on page/ launcher and isolates dataDir in index.mjs", async () => {
    const repoRoot = path.resolve(import.meta.dirname, "..");
    const html = await fs.readFile(path.join(repoRoot, "page", "index.html"), "utf8");
    const bootJs = await fs.readFile(path.join(repoRoot, "page", "boot.js"), "utf8");

    assert.equal(html.includes('<script src="_magpie/bridge.js"></script>'), true);
    assert.equal(html.includes('<script src="boot.js"></script>'), true);
    const scriptTags = html.match(/<script\b[^>]*>[\s\S]*?<\/script>/gi) || [];
    for (const tag of scriptTags) {
      assert.match(tag, /src="/, "Launcher HTML must not contain inline scripts");
    }

    for (const forbidden of ["fetch(", "XMLHttpRequest", "WebSocket", "localStorage", "document.cookie"]) {
      assert.equal(bootJs.includes(forbidden), false, `boot.js must not use ${forbidden}`);
    }
    assert.equal(bootJs.includes("location.replace"), true);

    await withTempDir(async (dir) => {
      resetSharedSyncEngines();
      try {
        assert.equal(plugin.id, "magpie-multi-usage");
        const handle = await startPluginServer({ directory: dir }, { port: 0 });
        assert.equal(handle.listening, true);
        assert.equal(getConfigPaths(dir).root, path.resolve(dir));
      } finally {
        await stopPluginServerForTests();
        resetSharedSyncEngines();
      }
    });
  });
});
