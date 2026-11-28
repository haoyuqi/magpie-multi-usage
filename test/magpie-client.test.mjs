import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { getConfigPaths } from "../src/config.mjs";
import {
  listLocalMonths,
  loadLocalMonthRows,
  MagpieClientError,
  resolveDeviceIdentity,
  resolveGatewayBaseUrl,
  syncLocalLedger,
} from "../src/magpie-client.mjs";

async function withTempDir(fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "magpie-multi-usage-client-"));
  try {
    return await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

async function withFakeServer(handler, fn) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const baseUrl = `http://127.0.0.1:${address.port}`;
  try {
    return await fn(baseUrl);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

describe("magpie-client", () => {
  it("resolves loopback gateway URL from MAGPIE_ADDR, settings.json, or default port", async () => {
    await withTempDir(async (dir) => {
      const magpieDir = path.join(dir, "magpie");
      await fs.mkdir(magpieDir, { recursive: true });

      assert.equal(
        await resolveGatewayBaseUrl({ env: { MAGPIE_ADDR: "0.0.0.0:4567" }, magpieConfigDir: magpieDir }),
        "http://127.0.0.1:4567",
      );
      assert.equal(
        await resolveGatewayBaseUrl({ env: { MAGPIE_ADDR: "http://[::]:4568" }, magpieConfigDir: magpieDir }),
        "http://127.0.0.1:4568",
      );
      await assert.rejects(
        () => resolveGatewayBaseUrl({ env: { MAGPIE_ADDR: "http://example.com:3425" }, magpieConfigDir: magpieDir }),
        (err) => err instanceof MagpieClientError && err.code === "NON_LOOPBACK_GATEWAY",
      );

      assert.equal(
        await resolveGatewayBaseUrl({ env: {}, magpieConfigDir: magpieDir }),
        "http://127.0.0.1:3425",
      );

      await fs.writeFile(path.join(magpieDir, "settings.json"), JSON.stringify({ port: 4123 }), "utf8");
      assert.equal(
        await resolveGatewayBaseUrl({ env: {}, magpieConfigDir: magpieDir }),
        "http://127.0.0.1:4123",
      );

      await fs.writeFile(path.join(magpieDir, "settings.json"), "{corrupt", "utf8");
      await assert.rejects(
        () => resolveGatewayBaseUrl({ env: {}, magpieConfigDir: magpieDir }),
        (err) => err instanceof MagpieClientError && err.code === "MAGPIE_SETTINGS_READ_ERROR",
      );
    });
  });

  it("reads usage-computer.json read-only and falls back to persisted ID under dataDir", async () => {
    await withTempDir(async (dir) => {
      const magpieDir = path.join(dir, "magpie");
      const dataDir = path.join(dir, "plugin-data");
      await fs.mkdir(magpieDir, { recursive: true });

      const fallback1 = await resolveDeviceIdentity({
        dataDir,
        magpieConfigDir: magpieDir,
        hostname: "workstation.local",
      });
      assert.equal(fallback1.source, "fallback");
      assert.match(fallback1.deviceId, /^[0-9a-f]{16}$/);
      assert.equal(fallback1.displayName, "workstation");
      assert.deepEqual(await fs.readdir(magpieDir), []);

      const fallback2 = await resolveDeviceIdentity({
        dataDir,
        magpieConfigDir: magpieDir,
        hostname: "other-host",
      });
      assert.equal(fallback2.deviceId, fallback1.deviceId);

      await fs.writeFile(
        path.join(magpieDir, "usage-computer.json"),
        JSON.stringify({ id: "a1b2c3d4e5f60708", name: "Magpie Node" }),
        "utf8",
      );
      const fromMagpie = await resolveDeviceIdentity({
        dataDir,
        magpieConfigDir: magpieDir,
        hostname: "ignored-host",
      });
      assert.equal(fromMagpie.source, "magpie");
      assert.equal(fromMagpie.deviceId, "a1b2c3d4e5f60708");
      assert.equal(fromMagpie.displayName, "Magpie Node");

      const overridden = await resolveDeviceIdentity({
        dataDir,
        magpieConfigDir: magpieDir,
        deviceNameOverride: "Custom Label",
      });
      assert.equal(overridden.displayName, "Custom Label");
    });
  });

  it("syncs paginated feed in seq order, rebuilds lost row index, applies tombstones, and rebuilds on 410", async () => {
    await withTempDir(async (dir) => {
      const dataDir = path.join(dir, "plugin-data");
      const requests = [];
      let phase = 1;

      await withFakeServer((req, res) => {
        const url = new URL(req.url, "http://127.0.0.1");
        requests.push({ path: url.pathname, computer: url.searchParams.get("computer"), cursor: url.searchParams.get("cursor") });
        res.setHeader("Content-Type", "application/json");

        if (phase === 1) {
          if (url.searchParams.get("cursor") === "start") {
            res.end(JSON.stringify({
              rows: [
                {
                  id: "u_1",
                  seq: 1,
                  t: "2026-10-31T10:00:00Z",
                  agent: "claude",
                  provider: "anthropic",
                  model: "claude-sonnet-4",
                  in: 100,
                  out: 50,
                  cache_read: 200,
                  cache_write: 10,
                  cost: 0.01,
                  status: 200,
                  prompt: "SECRET_PROMPT_DO_NOT_STORE",
                  email: "user@example.com",
                },
              ],
              deleted: [],
              next_cursor: "c_1",
              has_more: true,
            }));
            return;
          }
          // u_2 deleted at seq 2, re-inserted at seq 3 -> seq ordering must keep u_2.
          res.end(JSON.stringify({
            rows: [
              {
                id: "u_2",
                seq: 3,
                t: "2026-11-01T12:00:00Z",
                agent: "codex",
                provider: "openai",
                model: "gpt-5",
                in: 300,
                out: 120,
                cache_read: 0,
                cache_write: 0,
                cost: 0.02,
                status: 200,
              },
            ],
            deleted: [{ id: "u_2", seq: 2 }],
            next_cursor: "c_2",
            has_more: false,
          }));
          return;
        }

        if (phase === 2) {
          res.end(JSON.stringify({
            rows: [],
            deleted: [{ id: "u_1", seq: 99 }],
            next_cursor: "c_3",
            has_more: false,
          }));
          return;
        }

        if (phase === 3) {
          if (url.searchParams.get("cursor") === "c_3") {
            res.statusCode = 410;
            res.end(JSON.stringify({ error: { code: "cursor_expired" } }));
            return;
          }
          res.end(JSON.stringify({
            rows: [
              {
                id: "u_3",
                seq: 100,
                t: "2026-11-02T08:00:00Z",
                agent: "claude",
                provider: "anthropic",
                model: "claude-sonnet-4",
                in: 500,
                out: 250,
                cache_read: 1000,
                cache_write: 50,
                cost: 0.05,
                status: 200,
              },
            ],
            deleted: [],
            next_cursor: "c_rebuilt",
            has_more: false,
          }));
        }
      }, async (baseUrl) => {
        const first = await syncLocalLedger({ dataDir, baseUrl, timeZone: "UTC" });
        assert.equal(first.resetRequired, false);
        assert.equal(first.rowsIngested, 2);
        assert.equal(first.pagesFetched, 2);
        assert.deepEqual(first.dirtyMonths, ["2026-10", "2026-11"]);
        assert.equal(requests[0].computer, "this");
        assert.deepEqual((await loadLocalMonthRows(dataDir, "2026-11")).map((r) => r.id), ["u_2"]);

        const octRaw = await fs.readFile(path.join(getConfigPaths(dataDir).localMonthsDir, "2026-10.json"), "utf8");
        assert.equal(octRaw.includes("SECRET_PROMPT_DO_NOT_STORE"), false);
        assert.equal(octRaw.includes("user@example.com"), false);

        // Simulate missing local-row-index.json; sync must rebuild index so tombstone still deletes u_1.
        await fs.unlink(getConfigPaths(dataDir).localRowIndexFile);
        phase = 2;
        const second = await syncLocalLedger({ dataDir, baseUrl, timeZone: "UTC" });
        assert.equal(second.rowsDeleted, 1);
        assert.deepEqual(await listLocalMonths(dataDir), ["2026-11"]);

        phase = 3;
        const third = await syncLocalLedger({ dataDir, baseUrl, timeZone: "UTC" });
        assert.equal(third.resetRequired, true);
        assert.equal(third.nextCursor, "c_rebuilt");
        const novRows = await loadLocalMonthRows(dataDir, "2026-11");
        assert.deepEqual(novRows.map((r) => r.id), ["u_3"]);
      });
    });
  });

  it("rejects HTTP redirects off loopback and throws on stalled cursor", async () => {
    await withTempDir(async (dir) => {
      await withFakeServer((_req, res) => {
        res.statusCode = 302;
        res.setHeader("Location", "https://evil.example.com/feed");
        res.end();
      }, async (baseUrl) => {
        await assert.rejects(
          () => syncLocalLedger({ dataDir: dir, baseUrl, timeZone: "UTC" }),
          (err) => err instanceof MagpieClientError && err.code === "MAGPIE_FEED_NETWORK_ERROR",
        );
      });

      await withFakeServer((_req, res) => {
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({
          rows: [],
          deleted: [],
          next_cursor: "start",
          has_more: true,
        }));
      }, async (baseUrl) => {
        await assert.rejects(
          () => syncLocalLedger({ dataDir: dir, baseUrl, timeZone: "UTC" }),
          (err) => err instanceof MagpieClientError && err.code === "MAGPIE_FEED_CURSOR_STALLED",
        );
      });
    });
  });
});
