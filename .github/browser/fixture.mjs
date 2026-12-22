import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { once } from "node:events";
import { createRequire } from "node:module";
import { startHttpServer, TOKEN_HEADER } from "../../src/http-server.mjs";
import { createSyncEngine } from "../../src/sync-engine.mjs";
import { startFakeRelay, E2E_RELAY_REPO, E2E_RELAY_TOKEN } from "../../test/e2e/fake-relay.mjs";
import { makeTempDir } from "../../test/helpers/temp-dir.mjs";

const require = createRequire(path.resolve(process.env.E2E_BROWSER_DEPS, "package.json"));
const { test: base, expect } = require("@playwright/test");
export { expect };

const now = Date.parse("2026-11-28T15:00:00Z");
const device = { id: "1111111111111111", name: "Studio" };

export const test = base.extend({
  dashboard: async ({}, use) => {
    const root = await makeTempDir("dashboard-browser-");
    const rows = Array.from({ length: 64 }, (_, i) => ({
      id: "row-" + i, seq: i + 1, t: new Date(now - (63 - i) * 86400000 - 3600000).toISOString(),
      agent: "codex", provider: "openai", model: "sample-model", status: 200,
      in: 100 + i, out: 20, cache_read: 300, cache_write: 5, cost: 0.02,
    }));
    const gateway = http.createServer((req, res) => {
      const cursor = new URL(req.url, "http://localhost").searchParams.get("cursor");
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ rows: cursor === "start" ? rows : [], deleted: [], has_more: false, next_cursor: "end" }));
    });
    let relay, server;
    try {
      gateway.listen(0, "127.0.0.1");
      await once(gateway, "listening");
      relay = await startFakeRelay({ port: 0 });
      const magpieConfigDir = path.join(root, "fixture");
      await fs.mkdir(magpieConfigDir);
      await fs.writeFile(path.join(magpieConfigDir, "usage-computer.json"), JSON.stringify(device));
      const options = { dataDir: path.join(root, "data"), magpieConfigDir, env: {} };
      const engine = createSyncEngine({
        ...options, now: () => now, timeZone: "UTC",
        apiBaseUrl: "http://127.0.0.1:" + relay.server.address().port,
        gatewayBaseUrl: "http://127.0.0.1:" + gateway.address().port,
      });
      server = await startHttpServer({ ...options, engine, port: 0 });
      const origin = "http://127.0.0.1:" + server.port;
      async function api(endpoint, body) {
        const response = await fetch(origin + endpoint, {
          method: body ? "POST" : "GET",
          headers: { Origin: "null", [TOKEN_HEADER]: server.token, "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });
        return { status: response.status, json: await response.json() };
      }
      const saved = await api("/api/config", {
        repo: E2E_RELAY_REPO, githubToken: E2E_RELAY_TOKEN, deviceName: device.name, pushIntervalSec: 30,
      });
      assert.equal(saved.status, 200);
      const synced = await engine.refresh({ push: true, pull: true });
      assert.equal(synced.push.ok, true);
      await use({ origin, pagePort: server.port, api, device });
    } finally {
      // Chromium can leave speculative sockets open after the last assertion.
      const closing = server?.close();
      server?.server.closeAllConnections();
      await closing;
      await relay?.close();
      if (gateway.listening) await new Promise(resolve => gateway.close(resolve));
      await fs.rm(root, { recursive: true, force: true });
    }
  },
  ui: async ({ dashboard, page }, use) => {
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    const { origin } = dashboard;
    await page.route("**/*", async route => {
      const url = new URL(route.request().url());
      if (url.origin !== origin) return route.abort();
      if (url.pathname === "/host") {
        return route.fulfill({
          contentType: "text/html",
          body: '<style>body{margin:0}iframe{display:block;width:100%;height:100vh;border:0}</style>' +
            '<iframe title="Usage" sandbox="allow-scripts" src="/"></iframe>',
        });
      }
      // A pinned Latin font makes Linux screenshots independent of the host font set.
      if (url.pathname === "/app.css") {
        const response = await route.fetch();
        return route.fulfill({ response, body: await response.text() + `
          @font-face { font-family: Fixture; src: url(/inter.woff2); font-weight: 100 900; }
          :root { --font: Fixture; --code: Fixture; }
        ` });
      }
      if (url.pathname === "/inter.woff2") {
        return route.fulfill({
          path: require.resolve("@fontsource-variable/inter/files/inter-latin-wght-normal.woff2"),
          headers: { "Access-Control-Allow-Origin": "*" }, contentType: "font/woff2",
        });
      }
      return route.continue();
    });
    await page.goto(origin + "/host");
    await use(page.frameLocator("iframe"));
    expect(errors).toEqual([]);
  },
});
