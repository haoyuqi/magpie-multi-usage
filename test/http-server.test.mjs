import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import plugin, { startPluginServer, stopPluginServerForTests } from "../index.mjs";
import { loadConfig } from "../src/config.mjs";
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
  it("enforces Host, Origin, sandbox CORS/OPTIONS, navigation, token auth, and atomic config validation", async () => {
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
        assert.equal(JSON.parse(health.text).ok, true);
        assert.equal(health.text.includes(handle.token), false);

        // 2. Sandbox opaque (Origin: null) OPTIONS preflight & JS modules succeed with scoped CORS.
        const preflight = await rawHttpRequest({
          port,
          method: "OPTIONS",
          requestPath: "/api/summary",
          headers: { Host: loopbackHost, Origin: "null" },
        });
        assert.equal(preflight.status, 204);
        assert.equal(preflight.headers["access-control-allow-origin"], "null");
        assert.match(String(preflight.headers["access-control-allow-headers"]), /X-Multi-Usage-Token/);

        for (const jsAsset of ["/app.js", "/view-model.mjs"]) {
          const modRes = await rawHttpRequest({
            port,
            requestPath: jsAsset,
            headers: { Host: loopbackHost, Origin: "null" },
          });
          assert.equal(modRes.status, 200);
          assert.equal(modRes.headers["access-control-allow-origin"], "null");
        }

        // 3. Non-loopback Host and cross-origin Origin are rejected with 403.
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

        // 4. Unauthenticated /api/* endpoints return 401.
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
            headers: { Host: loopbackHost, Origin: "null" },
          });
          assert.equal(unauth.status, 401, `${method} ${reqPath} must require token`);
        }

        // 5. Token-bearing GET / rejects non-navigate fetches and never sends ACAO or Set-Cookie.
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

        // 6. Authenticated POST /api/config validates token before writing config (no half-saved state).
        const rawPat = "github_pat_HTTP_SECURITY_SECRET_9876";
        const authHeaders = {
          Host: loopbackHost,
          Origin: "null",
          [TOKEN_HEADER]: handle.token,
          "Content-Type": "application/json",
        };

        const badSave = await rawHttpRequest({
          port,
          method: "POST",
          requestPath: "/api/config",
          headers: authHeaders,
          body: JSON.stringify({
            repo: "owner/should-not-persist",
            githubToken: "bad\ntoken",
          }),
        });
        assert.equal(badSave.status, 400);
        assert.equal((await loadConfig(dataDir)).repo, "");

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

        const postKeep = await rawHttpRequest({
          port,
          method: "POST",
          requestPath: "/api/config",
          headers: authHeaders,
          body: JSON.stringify({ deviceName: "Workstation Renamed", githubToken: "" }),
        });
        assert.equal(postKeep.status, 200);
        assert.equal(JSON.parse(postKeep.text).tokenConfigured, true);

        const postClear = await rawHttpRequest({
          port,
          method: "POST",
          requestPath: "/api/config",
          headers: authHeaders,
          body: JSON.stringify({ clearToken: true }),
        });
        assert.equal(postClear.status, 200);
        assert.equal(JSON.parse(postClear.text).tokenConfigured, false);

        // 7. Summary validates range parameter.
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
        assert.equal(JSON.parse(okSummary.text).devices[0].deviceId, "a1b2c3d4e5f60708");
      } finally {
        await handle.close();
      }
    });
  });

  it("recovers from EADDRINUSE and settles ready cleanly when closed during backoff", async () => {
    await withTempDir(async (dir) => {
      const blocker = http.createServer((_req, res) => res.end("old"));
      await new Promise((resolve) => blocker.listen(0, "127.0.0.1", resolve));
      const occupiedPort = blocker.address().port;

      const handle1 = await startHttpServer({
        port: occupiedPort,
        dataDir: path.join(dir, "data1"),
        magpieConfigDir: path.join(dir, "magpie"),
        env: {},
        bgInitialDelayMs: 25,
        bgMaxDelayMs: 50,
      });

      // Closing while backing off must resolve ready to null cleanly (never hang or reject).
      await handle1.close();
      assert.equal(await handle1.ready, null);

      const handle2 = await startHttpServer({
        port: occupiedPort,
        dataDir: path.join(dir, "data2"),
        magpieConfigDir: path.join(dir, "magpie"),
        env: {},
        bgInitialDelayMs: 25,
        bgMaxDelayMs: 50,
      });

      const keepAlive = setTimeout(() => {}, 5000);
      try {
        assert.equal(handle2.listening, false);
        await new Promise((resolve) => blocker.close(resolve));
        assert.equal(await handle2.ready, occupiedPort);
        assert.equal(handle2.listening, true);
      } finally {
        clearTimeout(keepAlive);
        await handle2.close();
        if (blocker.listening) {
          await new Promise((resolve) => blocker.close(resolve));
        }
      }
    });
  });

  it("enforces sandbox invariants on page/ and never writes inside Magpie input.directory", async () => {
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
      const magpieSettingsDir = path.join(dir, "fake-magpie-settings");
      const pluginDataDir = path.join(dir, "isolated-plugin-data");
      await fs.mkdir(magpieSettingsDir, { recursive: true });
      resetSharedSyncEngines();
      try {
        assert.equal(plugin.id, "magpie-multi-usage");
        const handle = await startPluginServer(
          { directory: magpieSettingsDir },
          { port: 0, dataDir: pluginDataDir },
        );
        assert.equal(handle.listening, true);

        const cfgRes = await rawHttpRequest({
          port: handle.port,
          requestPath: "/api/config",
          headers: { Host: `127.0.0.1:${handle.port}`, [TOKEN_HEADER]: handle.token },
        });
        assert.equal(cfgRes.status, 200);

        // Magpie's settings directory (input.directory) must remain 100% untouched!
        assert.deepEqual(await fs.readdir(magpieSettingsDir), []);
        const pluginEntries = await fs.readdir(pluginDataDir);
        assert.equal(pluginEntries.includes("state.json"), true);
      } finally {
        await stopPluginServerForTests();
        resetSharedSyncEngines();
      }
    });
  });
});
