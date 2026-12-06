import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { describe, it } from "node:test";
import { getConfigPaths } from "../src/config.mjs";
import {
  listLocalMonths,
  loadLocalMonthRows,
  MagpieClientError,
  pullLocalUsageFeed,
  resolveDeviceIdentity,
  resolveGatewayBaseUrl,
  syncLocalLedger,
} from "../src/magpie-client.mjs";
import { makeTempDir } from "./helpers/temp-dir.mjs";

async function withTempDir(fn) {
  const dir = await makeTempDir("magpie-multi-usage-client-");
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
  it("rejects an untrusted ledger directory before looking up rows or creating a lock", async () => {
    await withTempDir(async (tempDir) => {
      const dir = await fs.realpath(tempDir);
      const dataDir = path.join(dir, "plugin");
      const unrelated = path.join(dir, "unrelated");
      await fs.mkdir(dataDir, { mode: 0o700 });
      await fs.mkdir(unrelated, { mode: 0o700 });
      await fs.symlink(unrelated, getConfigPaths(dataDir).localMonthsDir, process.platform === "win32" ? "junction" : "dir");

      await assert.rejects(listLocalMonths(dataDir), { code: "INSECURE_PATH" });
      await assert.rejects(loadLocalMonthRows(dataDir, "2026-10"), { code: "LOCAL_LEDGER_READ_ERROR" });
      await assert.rejects(syncLocalLedger({
        dataDir,
        baseUrl: "http://127.0.0.1:3425",
        fetchImpl: () => assert.fail("Unsafe ledger must be rejected before the gateway request"),
      }), { code: "INSECURE_PATH" });
      assert.deepEqual(await fs.readdir(dataDir), ["local-months"]);
      assert.deepEqual(await fs.readdir(unrelated), []);
    });
  });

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
      assert.match(fallback1.deviceId, /^[0-9a-f]{32}$/);
      assert.equal(fallback1.displayName, "workstation");
      assert.deepEqual(await fs.readdir(magpieDir), []);

      const fallback2 = await resolveDeviceIdentity({
        dataDir,
        magpieConfigDir: magpieDir,
        hostname: "other-host",
      });
      assert.equal(fallback2.deviceId, fallback1.deviceId);

      const legacyDataDir = path.join(dir, "legacy-plugin-data");
      const legacyStatePath = getConfigPaths(legacyDataDir).stateFile;
      const legacyState = JSON.stringify({ fallbackDeviceId: "0123456789abcdef" });
      await fs.mkdir(legacyDataDir);
      await fs.writeFile(legacyStatePath, legacyState);
      const legacy = await resolveDeviceIdentity({
        dataDir: legacyDataDir,
        magpieConfigDir: magpieDir,
      });
      assert.equal(legacy.deviceId, "0123456789abcdef");
      assert.equal(await fs.readFile(legacyStatePath, "utf8"), legacyState);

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

      if (process.platform !== "win32") {
        const symDir = path.join(dir, "sym-magpie");
        await fs.mkdir(symDir, { recursive: true });
        await fs.symlink(path.join(magpieDir, "usage-computer.json"), path.join(symDir, "usage-computer.json"));
        await assert.rejects(
          () => resolveDeviceIdentity({ dataDir, magpieConfigDir: symDir, persistFallback: false }),
          { code: "INSECURE_PATH" },
        );
      }

      const emptyDir = path.join(dir, "read-only-data");
      const emptyMagpie = path.join(dir, "empty-magpie");
      await fs.mkdir(emptyMagpie, { recursive: true });
      const uninit = await resolveDeviceIdentity({
        dataDir: emptyDir,
        magpieConfigDir: emptyMagpie,
        persistFallback: false,
        hostname: "my-box.local",
      });
      assert.equal(uninit.deviceId, null);
      assert.equal(uninit.source, "uninitialized");
      assert.equal(uninit.displayName, "my-box");
      await assert.rejects(() => fs.stat(emptyDir), { code: "ENOENT" });

      await fs.mkdir(emptyDir, { recursive: true, mode: 0o700 });
      await fs.writeFile(
        getConfigPaths(emptyDir).stateFile,
        JSON.stringify({ fallbackDeviceId: "deadbeef12345678" }),
        { mode: 0o600 },
      );
      const reusedFallback = await resolveDeviceIdentity({
        dataDir: emptyDir,
        magpieConfigDir: emptyMagpie,
        persistFallback: false,
      });
      assert.equal(reusedFallback.deviceId, "deadbeef12345678");
      assert.equal(reusedFallback.source, "fallback");

      await fs.writeFile(getConfigPaths(emptyDir).stateFile, "{corrupt", { mode: 0o600 });
      await assert.rejects(
        () => resolveDeviceIdentity({
          dataDir: emptyDir,
          magpieConfigDir: emptyMagpie,
          persistFallback: false,
        }),
        { code: "STATE_READ_ERROR" },
      );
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

  it("rejects malformed, non-http, and non-loopback gateway addresses", async () => {
    await withTempDir(async (dir) => {
      const magpieDir = path.join(dir, "magpie");
      await fs.mkdir(magpieDir, { recursive: true });

      await assert.rejects(
        () => resolveGatewayBaseUrl({ env: { MAGPIE_ADDR: "http://" }, magpieConfigDir: magpieDir }),
        (err) => err instanceof MagpieClientError && err.code === "INVALID_GATEWAY_ADDR",
      );
      await assert.rejects(
        () => resolveGatewayBaseUrl({ env: { MAGPIE_ADDR: "ftp://127.0.0.1:3425" }, magpieConfigDir: magpieDir }),
        (err) => err instanceof MagpieClientError && err.code === "INVALID_GATEWAY_ADDR",
      );

      // Non-integer/out-of-range settings ports and non-object settings fall back to the default.
      for (const settings of [{ port: 0 }, { port: 70000 }, { port: "nope" }, null, 7]) {
        await fs.writeFile(path.join(magpieDir, "settings.json"), JSON.stringify(settings), "utf8");
        assert.equal(
          await resolveGatewayBaseUrl({ env: {}, magpieConfigDir: magpieDir }),
          "http://127.0.0.1:3425",
        );
      }
    });
  });

  it("treats unreadable or malformed plugin state as an explicit failure", async () => {
    await withTempDir(async (dir) => {
      const magpieDir = path.join(dir, "magpie");
      const dataDir = path.join(dir, "plugin-data");
      await fs.mkdir(magpieDir, { recursive: true });
      await fs.mkdir(dataDir, { recursive: true });
      const paths = getConfigPaths(dataDir);

      await fs.writeFile(paths.stateFile, "{corrupt", "utf8");
      await assert.rejects(
        () => resolveDeviceIdentity({ dataDir, magpieConfigDir: magpieDir, hostname: "host" }),
        (err) => err instanceof MagpieClientError && err.code === "STATE_READ_ERROR",
      );

      await fs.writeFile(paths.stateFile, "[]", "utf8");
      await assert.rejects(
        () => resolveDeviceIdentity({ dataDir, magpieConfigDir: magpieDir, hostname: "host" }),
        (err) => err instanceof MagpieClientError && err.code === "STATE_INVALID",
      );

      await assert.rejects(
        () => resolveDeviceIdentity({ magpieConfigDir: magpieDir }),
        (err) => err instanceof MagpieClientError && err.code === "MISSING_DATA_DIR",
      );
      await assert.rejects(
        () => syncLocalLedger({ baseUrl: "http://127.0.0.1:3425" }),
        (err) => err instanceof MagpieClientError && err.code === "MISSING_DATA_DIR",
      );
    });
  });

  it("validates feed arguments and maps bounded-response, timeout, and network failures", async () => {
    await assert.rejects(
      () => pullLocalUsageFeed({}),
      (err) => err instanceof MagpieClientError && err.code === "MISSING_GATEWAY_URL",
    );
    await assert.rejects(
      () => pullLocalUsageFeed({ baseUrl: "http://127.0.0.1:3425", fetchImpl: null }),
      (err) => err instanceof MagpieClientError && err.code === "MISSING_FETCH",
    );

    const responseWith = ({ status = 200, body = "", headers = {} } = {}) => ({
      ok: status >= 200 && status < 300,
      status,
      headers: { get: (name) => headers[name.toLowerCase()] ?? null },
      text: async () => body,
    });

    // Declared Content-Length over the 32 MiB cap fails before reading the body.
    await assert.rejects(
      () => pullLocalUsageFeed({
        baseUrl: "http://127.0.0.1:3425",
        fetchImpl: async () => responseWith({ headers: { "content-length": String(33 * 1024 * 1024) } }),
      }),
      (err) => err instanceof MagpieClientError && err.code === "MAGPIE_FEED_TOO_LARGE",
    );

    // An undeclared but oversized body is rejected after reading.
    await assert.rejects(
      () => pullLocalUsageFeed({
        baseUrl: "http://127.0.0.1:3425",
        fetchImpl: async () => responseWith({ body: " ".repeat(32 * 1024 * 1024 + 1) }),
      }),
      (err) => err instanceof MagpieClientError && err.code === "MAGPIE_FEED_TOO_LARGE",
    );

    await assert.rejects(
      () => pullLocalUsageFeed({
        baseUrl: "http://127.0.0.1:3425",
        fetchImpl: async () => {
          const error = new Error("aborted");
          error.name = "AbortError";
          throw error;
        },
      }),
      (err) => err instanceof MagpieClientError && err.code === "MAGPIE_FEED_TIMEOUT",
    );

    await assert.rejects(
      () => pullLocalUsageFeed({
        baseUrl: "http://127.0.0.1:3425",
        fetchImpl: async () => {
          throw new Error("connection refused");
        },
      }),
      (err) => err instanceof MagpieClientError && err.code === "MAGPIE_FEED_NETWORK_ERROR",
    );
  });

  it("honours page limits, cursor resets, and structured error bodies", async () => {
    // maxPages 0 with no reset returns partial progress instead of throwing.
    const idle = await pullLocalUsageFeed({
      baseUrl: "http://127.0.0.1:3425/",
      cursor: "c_old",
      maxPages: 0,
      fetchImpl: async () => {
        throw new Error("must not fetch");
      },
    });
    assert.deepEqual(idle, {
      events: [],
      nextCursor: "c_old",
      resetRequired: false,
      pagesFetched: 0,
      hasMore: true,
    });

    const responseWith = ({ status = 200, body = "" } = {}) => ({
      ok: status >= 200 && status < 300,
      status,
      headers: { get: () => null },
      text: async () => body,
    });
    const page = (payload) => responseWith({ body: JSON.stringify(payload) });

    // Reset on 410, then exceed maxPages while still requiring a reset.
    {
      const responses = [
        responseWith({ status: 410, body: "" }),
        page({ rows: [], deleted: [], next_cursor: "c_next", has_more: true }),
      ];
      await assert.rejects(
        () => pullLocalUsageFeed({
          baseUrl: "http://127.0.0.1:3425",
          cursor: "c_old",
          maxPages: 1,
          fetchImpl: async () => responses.shift(),
        }),
        (err) => err instanceof MagpieClientError && err.code === "FEED_PAGE_LIMIT_EXCEEDED",
      );
    }

    // 400 without an error code triggers a cursor reset, then returns the rebuilt cursor.
    {
      const responses = [
        responseWith({ status: 400, body: "" }),
        page({ rows: [], deleted: [], next_cursor: "c_fresh", has_more: false }),
      ];
      const result = await pullLocalUsageFeed({
        baseUrl: "http://127.0.0.1:3425",
        cursor: "c_stale",
        fetchImpl: async () => responses.shift(),
      });
      assert.equal(result.resetRequired, true);
      assert.equal(result.nextCursor, "c_fresh");
    }

    // 400 with an unknown code is a hard error, not a reset.
    {
      const fetchImpl = async () => responseWith({ status: 400, body: JSON.stringify({ code: "other_problem" }) });
      await assert.rejects(
        () => pullLocalUsageFeed({ baseUrl: "http://127.0.0.1:3425", cursor: "c_stale", fetchImpl }),
        (err) => err instanceof MagpieClientError
          && err.code === "MAGPIE_FEED_HTTP_ERROR"
          && err.message.includes("other_problem"),
      );
    }

    // Error body variants: nested code, flat code, string error, and non-JSON body.
    for (const [body, expected] of [
      [JSON.stringify({ code: "flat_code" }), "flat_code"],
      [JSON.stringify({ error: "string_error" }), "string_error"],
      [JSON.stringify({ error: { code: "nested_code" } }), "nested_code"],
      ["not json at all", ""],
      ["", ""],
    ]) {
      const fetchImpl = async () => responseWith({ status: 500, body });
      await assert.rejects(
        () => pullLocalUsageFeed({ baseUrl: "http://127.0.0.1:3425", fetchImpl }),
        (err) => err instanceof MagpieClientError
          && err.code === "MAGPIE_FEED_HTTP_ERROR"
          && (expected ? err.message.includes(`(${expected})`) : !err.message.includes("(")),
      );
    }
  });

  it("rejects invalid JSON and unexpected feed payload shapes", async () => {
    const fetchWith = (body) => async () => ({
      ok: true,
      status: 200,
      headers: { get: () => null },
      text: async () => body,
    });

    await assert.rejects(
      () => pullLocalUsageFeed({ baseUrl: "http://127.0.0.1:3425", fetchImpl: fetchWith("{not json") }),
      (err) => err instanceof MagpieClientError && err.code === "MAGPIE_FEED_PARSE_ERROR",
    );

    for (const payload of [
      null,
      [],
      { rows: "nope", deleted: [], next_cursor: "c", has_more: false },
      { rows: [], deleted: "nope", next_cursor: "c", has_more: false },
      { rows: [], deleted: [], next_cursor: 7, has_more: false },
      { rows: [], deleted: [], next_cursor: "c", has_more: "no" },
    ]) {
      await assert.rejects(
        () => pullLocalUsageFeed({ baseUrl: "http://127.0.0.1:3425", fetchImpl: fetchWith(JSON.stringify(payload)) }),
        (err) => err instanceof MagpieClientError && err.code === "MAGPIE_FEED_SCHEMA_ERROR",
      );
    }

    // Rows and tombstones without integer seq keep insertion order.
    const result = await pullLocalUsageFeed({
      baseUrl: "http://127.0.0.1:3425",
      fetchImpl: fetchWith(JSON.stringify({
        rows: [{ id: "a" }, { id: "b" }],
        deleted: [{ id: "c" }],
        next_cursor: "c_done",
        has_more: false,
      })),
    });
    assert.deepEqual(result.events.map((event) => event.type), ["upsert", "upsert", "delete"]);
    assert.deepEqual(result.events.map((event) => event.seq), [null, null, null]);
  });

  it("moves rows between months and rejects unreadable ledgers and row indexes", async () => {
    await withTempDir(async (dir) => {
      const dataDir = path.join(dir, "plugin-data");
      const paths = getConfigPaths(dataDir);
      let rows = [{
        id: "move_1",
        seq: 1,
        t: "2026-10-31T23:30:00Z",
        agent: "claude",
        provider: "anthropic",
        model: "claude-sonnet-4",
        in: 10,
        out: 5,
        cache_read: 0,
        cache_write: 0,
        cost: 0.001,
        status: 200,
      }];
      let cursor = "start";

      await withFakeServer((req, res) => {
        const url = new URL(req.url, "http://127.0.0.1");
        res.setHeader("Content-Type", "application/json");
        const requested = url.searchParams.get("cursor");
        rows = rows.map((row) => ({ ...row }));
        res.end(JSON.stringify({
          rows: requested === cursor ? rows : [],
          deleted: requested === cursor ? [{ id: "" }, { id: 7 }, {}, { id: "never_seen" }] : [],
          next_cursor: requested === cursor && cursor === "start" ? "c_one" : "c_two",
          has_more: false,
        }));
      }, async (baseUrl) => {
        const first = await syncLocalLedger({ dataDir, baseUrl, timeZone: "UTC" });
        assert.deepEqual(first.dirtyMonths, ["2026-10"]);

        // Same row id re-appears in November: the October ledger must be emptied and removed.
        rows = [{ ...rows[0], seq: 2, t: "2026-11-01T00:30:00Z" }];
        cursor = "c_one";
        const second = await syncLocalLedger({ dataDir, baseUrl, timeZone: "UTC" });
        assert.deepEqual(second.dirtyMonths, ["2026-10", "2026-11"]);
        assert.deepEqual(await listLocalMonths(dataDir), ["2026-11"]);
        assert.deepEqual((await loadLocalMonthRows(dataDir, "2026-11")).map((row) => row.id), ["move_1"]);

        await assert.rejects(
          () => loadLocalMonthRows(dataDir, "2026-13"),
          (err) => err instanceof MagpieClientError && err.code === "INVALID_MONTH_KEY",
        );

        const octFile = path.join(paths.localMonthsDir, "2026-10.json");
        await fs.writeFile(octFile, "{corrupt", "utf8");
        await assert.rejects(
          () => loadLocalMonthRows(dataDir, "2026-10"),
          (err) => err instanceof MagpieClientError && err.code === "LOCAL_LEDGER_READ_ERROR",
        );

        await fs.writeFile(octFile, JSON.stringify({ rows: [] }), "utf8");
        await assert.rejects(
          () => loadLocalMonthRows(dataDir, "2026-10"),
          (err) => err instanceof MagpieClientError && err.code === "LOCAL_LEDGER_INVALID",
        );

        // A corrupt row index must fail the sync instead of silently dropping tombstones.
        await fs.writeFile(paths.stateFile, JSON.stringify({ feedCursor: "c_two" }), "utf8");
        for (const [content, code] of [
          ["{corrupt", "ROW_INDEX_READ_ERROR"],
          ["[]", "ROW_INDEX_INVALID"],
          [JSON.stringify({ row_1: "2026-13" }), "ROW_INDEX_INVALID"],
        ]) {
          await fs.writeFile(paths.localRowIndexFile, content, "utf8");
          await assert.rejects(
            () => syncLocalLedger({ dataDir, baseUrl, timeZone: "UTC" }),
            (err) => err instanceof MagpieClientError && err.code === code,
          );
        }
      });

      // A local-months path that is a file (not a directory) is a hard read failure.
      await fs.rm(paths.localMonthsDir, { recursive: true, force: true });
      await fs.writeFile(paths.localMonthsDir, "not a directory", "utf8");
      await assert.rejects(() => listLocalMonths(dataDir), { code: "INSECURE_PATH" });
    });
  });

  it("covers gateway, identity, cursor, timeout, and missing-error-message fallbacks", async () => {
    await withTempDir(async (dir) => {
      const magpieDir = path.join(dir, "magpie");
      const dataDir = path.join(dir, "plugin-data");
      await fs.mkdir(magpieDir, { recursive: true });
      await fs.mkdir(dataDir, { recursive: true });

      // No explicit magpieConfigDir: resolve through MAGPIE_CONFIG_DIR and then HOME.
      assert.equal(
        await resolveGatewayBaseUrl({ env: { MAGPIE_CONFIG_DIR: magpieDir }, homeDir: dir }),
        "http://127.0.0.1:3425",
      );
      assert.equal(
        await resolveGatewayBaseUrl({ env: {}, homeDir: dir }),
        "http://127.0.0.1:3425",
      );

      // Non-string usage-computer id, non-string hostname, and empty hostname all
      // fall back to the persisted random device id.
      await fs.writeFile(
        path.join(magpieDir, "usage-computer.json"),
        JSON.stringify({ id: 123, name: "ignored" }),
        "utf8",
      );
      const identity = await resolveDeviceIdentity({
        dataDir,
        env: { MAGPIE_CONFIG_DIR: magpieDir },
        homeDir: dir,
        hostname: 42,
      });
      assert.equal(identity.source, "fallback");
      assert.equal(identity.displayName, identity.deviceId);

      const response = (payload) => ({
        ok: true,
        status: 200,
        headers: { get: () => null },
        text: async () => (typeof payload === "string" ? payload : JSON.stringify(payload)),
      });

      // Missing cursor defaults to "start" and a payload without `deleted` is accepted.
      const noCursor = await pullLocalUsageFeed({
        baseUrl: "http://127.0.0.1:3425",
        cursor: "",
        fetchImpl: async () => response({ rows: [], next_cursor: "c_x", has_more: false }),
      });
      assert.deepEqual(noCursor.events, []);
      assert.equal(noCursor.nextCursor, "c_x");

      // Non-string tombstone ids must be ignored without touching the row index.
      await assert.rejects(
        () => pullLocalUsageFeed({
          baseUrl: "http://127.0.0.1:3425",
          fetchImpl: async () => response({ rows: [], deleted: [{ id: 7 }, {}], next_cursor: "c", has_more: true }),
        }),
        (err) => err instanceof MagpieClientError && err.code === "MAGPIE_FEED_CURSOR_STALLED",
      );

      // A thrown non-Error value must still produce a readable network error.
      await assert.rejects(
        () => pullLocalUsageFeed({
          baseUrl: "http://127.0.0.1:3425",
          fetchImpl: async () => {
            throw "plain failure";
          },
        }),
        (err) => err instanceof MagpieClientError
          && err.code === "MAGPIE_FEED_NETWORK_ERROR"
          && err.message.includes("plain failure"),
      );

      // A real timeout must abort the in-flight request through the timer.
      await assert.rejects(
        () => pullLocalUsageFeed({
          baseUrl: "http://127.0.0.1:3425",
          timeoutMs: 5,
          fetchImpl: (_url, { signal }) => new Promise((_resolve, reject) => {
            signal.addEventListener("abort", () => {
              const error = new Error("aborted by timer");
              error.name = "AbortError";
              reject(error);
            });
          }),
        }),
        (err) => err instanceof MagpieClientError && err.code === "MAGPIE_FEED_TIMEOUT",
      );
    });
  });

  it("falls back to an empty month map when the in-memory ledger cache is corrupt", async () => {
    await withTempDir(async (dir) => {
      const dataDir = path.join(dir, "plugin-data");
      const fetchImpl = async () => ({
        ok: true,
        status: 200,
        headers: { get: () => null },
        text: async () => JSON.stringify({
          rows: [{
            id: "cache_probe",
            t: "2026-10-20T10:00:00Z",
            agent: "claude",
            provider: "anthropic",
            model: "claude-sonnet-4",
            in: 1,
            out: 1,
            cache_read: 0,
            cache_write: 0,
            cost: 0,
            status: 200,
          }],
          deleted: [],
          next_cursor: "c_done",
          has_more: false,
        }),
      });

      const originalGet = Map.prototype.get;
      let matches = 0;
      Map.prototype.get = function patchedMapGet(key) {
        if (key === "2026-10" && this.size === 1 && this.has("2026-10")) {
          matches += 1;
          if (matches === 2) {
            return undefined;
          }
        }
        return originalGet.call(this, key);
      };
      try {
        const result = await syncLocalLedger({
          dataDir,
          baseUrl: "http://127.0.0.1:3425",
          fetchImpl,
          timeZone: "UTC",
        });
        assert.equal(result.rowsIngested, 1);
        assert.equal(matches >= 2, true);
        assert.deepEqual(await listLocalMonths(dataDir), []);
      } finally {
        Map.prototype.get = originalGet;
      }
    });
  });

  it("surfaces non-ENOENT ledger cleanup failures during a 410 rebuild", async () => {
    await withTempDir(async (dir) => {
      const dataDir = path.join(dir, "plugin-data");
      const paths = getConfigPaths(dataDir);
      await fs.mkdir(paths.localMonthsDir, { recursive: true });
      // A directory named like a ledger cannot be unlinked as an empty month.
      await fs.mkdir(path.join(paths.localMonthsDir, "2026-10.json"));
      await fs.writeFile(paths.stateFile, JSON.stringify({ feedCursor: "c_old" }), "utf8");

      let call = 0;
      const fetchImpl = async () => {
        call += 1;
        if (call === 1) {
          return {
            ok: false,
            status: 410,
            headers: { get: () => null },
            text: async () => "",
          };
        }
        return {
          ok: true,
          status: 200,
          headers: { get: () => null },
          text: async () => JSON.stringify({ rows: [], next_cursor: "c_new", has_more: false }),
        };
      };

      await assert.rejects(
        () => syncLocalLedger({ dataDir, baseUrl: "http://127.0.0.1:3425", fetchImpl, timeZone: "UTC" }),
        (err) => err.code === "EISDIR" || err.code === "EPERM",
      );
    });
  });
});
