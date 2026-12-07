import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import plugin, { startPluginServer, stopPluginServerForTests } from "../index.mjs";
import { DATA_DIR_ENV, MAGPIE_CONFIG_DIR_ENV } from "../src/config.mjs";
import { DEFAULT_PORT } from "../src/http-server.mjs";
import { makeTempDir } from "./helpers/temp-dir.mjs";

const originalListen = http.Server.prototype.listen;

function throwBindError(code) {
  const error = new Error(`simulated ${code}`);
  error.code = code;
  throw error;
}

async function withTempDir(fn) {
  const dir = await makeTempDir("magpie-multi-usage-index-");
  try {
    return await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

function flushMicrotasks() {
  return new Promise((resolve) => setImmediate(resolve));
}

describe("index.mjs plugin entrypoint", () => {
  afterEach(async () => {
    http.Server.prototype.listen = originalListen;
    await stopPluginServerForTests();
  });

  it("falls back to DEFAULT_PORT for every invalid option shape and clears the singleton when closed during backoff", async () => {
    await withTempDir(async (dir) => {
      const attempts = [];
      http.Server.prototype.listen = function patchedListen(port) {
        attempts.push(port);
        throwBindError("EADDRINUSE");
      };

      let previousHandle = null;
      for (const options of [{ port: 70000, dataDir: dir }, { port: -1, dataDir: dir }, { port: "abc", dataDir: dir }, null]) {
        const handle = await startPluginServer({}, options);
        assert.equal(handle.listening, false);
        // Reusing an active singleton must return the exact same handle promise.
        assert.equal(await startPluginServer({}, options), handle);
        // Closing directly (not via the test helper) resolves ready(null) while
        // the module still holds this handle, which must clear the singleton.
        await handle.close();
        await flushMicrotasks();
        previousHandle = handle;
      }

      assert.deepEqual(attempts, [DEFAULT_PORT, DEFAULT_PORT, DEFAULT_PORT, DEFAULT_PORT]);
      assert.equal(attempts.includes(70000), false);

      http.Server.prototype.listen = originalListen;
      const second = await startPluginServer({}, { port: 0, dataDir: dir });
      assert.notEqual(second, previousHandle);
      assert.ok(second.port > 0);
      assert.equal(second.listening, true);
    });
  });

  it("rejects terminal background bind failures without leaving a dead singleton handle", async () => {
    await withTempDir(async (dir) => {
      let call = 0;
      http.Server.prototype.listen = function patchedListen() {
        call += 1;
        throwBindError(call === 1 ? "EADDRINUSE" : "EACCES");
      };

      const handle = await startPluginServer({ directory: path.join(dir, "magpie") }, { port: 0, dataDir: dir });
      const keepAlive = setInterval(() => {}, 25);
      try {
        await assert.rejects(() => handle.ready, (error) => error.code === "EACCES");
      } finally {
        clearInterval(keepAlive);
      }
      await flushMicrotasks();

      http.Server.prototype.listen = originalListen;
      const fresh = await startPluginServer({}, { port: 0, dataDir: dir });
      assert.notEqual(fresh, handle);
      assert.ok(fresh.port > 0);
    });
  });

  it("rethrows startup failures from option resolution, then allows a clean retry", async () => {
    await withTempDir(async (dir) => {
      const hostileOptions = Object.defineProperty({ port: 0 }, "dataDir", {
        enumerable: true,
        get() {
          throw new Error("host option getter failed");
        },
      });
      await assert.rejects(
        () => startPluginServer({}, hostileOptions),
        /host option getter failed/,
      );

      const handle = await startPluginServer({}, { port: 0, dataDir: dir });
      assert.ok(handle.port > 0);
      assert.equal(handle.listening, true);
    });
  });

  it("contains an initial bind failure in the Magpie server entrypoint and allows a clean retry", async () => {
    await withTempDir(async (dir) => {
      const input = { directory: path.join(dir, "magpie") };
      const options = { port: 0, dataDir: path.join(dir, "data") };
      let failedAttempts = 0;
      http.Server.prototype.listen = function patchedListen() {
        failedAttempts += 1;
        throwBindError("EACCES");
      };
      assert.deepEqual(await plugin.server(input, options), {});
      await flushMicrotasks();
      assert.equal(failedAttempts, 1);

      http.Server.prototype.listen = originalListen;
      assert.deepEqual(await plugin.server(input, options), {});
      const handle = await startPluginServer(input, options);
      assert.equal(await handle.ready, handle.port);
      assert.ok(handle.port > 0);
      assert.equal(handle.server.address().address, "127.0.0.1");
      await stopPluginServerForTests();
      assert.equal(handle.server.listening, false);
      await assert.rejects(fs.stat(input.directory), { code: "ENOENT" });
    });
  });

  it("serves the Magpie server() entrypoint, reuses an active singleton, and never crashes on startup failures", async () => {
    await withTempDir(async (dir) => {
      const hostileOptions = Object.defineProperty({}, "port", {
        enumerable: true,
        get() {
          throw new Error("host option getter failed");
        },
      });
      assert.deepEqual(await plugin.server({}, hostileOptions), {});
      await flushMicrotasks();

      const result = await plugin.server({}, { port: 0, dataDir: dir, timeZone: "UTC" });
      assert.deepEqual(result, {});
      // A second invocation while the singleton is live must not rebind or throw.
      assert.deepEqual(await plugin.server({}, { port: 0, dataDir: dir }), {});
    });
  });

  it("exports plugin metadata and binds only loopback when started", async () => {
    await withTempDir(async (dir) => {
      assert.equal(plugin.id, "magpie-multi-usage");
      assert.equal(typeof plugin.server, "function");

      const handle = await startPluginServer({ directory: path.join(dir, "magpie") }, { port: 0, dataDir: dir });
      try {
        assert.equal(handle.server.address().address, "127.0.0.1");
        assert.ok(handle.token.length > 0);
      } finally {
        // Stopping through the test helper clears activeHandle before ready
        // settles, which exercises the activeHandle mismatch guard.
        await stopPluginServerForTests();
      }
    });
  });

  it("resolves the default data directory when no dataDir option is supplied", async () => {
    const handle = await startPluginServer({}, { port: 0 });
    try {
      assert.ok(handle.port > 0);
    } finally {
      await stopPluginServerForTests();
      // stopPluginServerForTests must be a safe no-op with no active handle.
      await stopPluginServerForTests();
    }
  });

  it("rejects unsafe data roots before starting the service and permits a safe retry", async (t) => {
    await withTempDir(async (tempDir) => {
      const dir = await fs.realpath(tempDir);
      const host = path.join(dir, "host");
      const configured = path.join(dir, "configured");
      const dataDir = path.join(dir, "plugin");
      const previousDataDir = process.env[DATA_DIR_ENV];
      const previousMagpieDir = process.env[MAGPIE_CONFIG_DIR_ENV];
      t.after(() => {
        if (previousDataDir === undefined) delete process.env[DATA_DIR_ENV];
        else process.env[DATA_DIR_ENV] = previousDataDir;
        if (previousMagpieDir === undefined) delete process.env[MAGPIE_CONFIG_DIR_ENV];
        else process.env[MAGPIE_CONFIG_DIR_ENV] = previousMagpieDir;
      });
      process.env[MAGPIE_CONFIG_DIR_ENV] = configured;
      delete process.env[DATA_DIR_ENV];

      await assert.rejects(startPluginServer({ directory: host }, { dataDir: host, port: 0 }), {
        code: "DATA_DIR_INSIDE_MAGPIE",
      });
      process.env[DATA_DIR_ENV] = path.join(configured, "selected-by-environment");
      await assert.rejects(startPluginServer({ directory: host }, { dataDir, port: 0 }), {
        code: "DATA_DIR_INSIDE_MAGPIE",
      });
      assert.deepEqual(await fs.readdir(dir), []);

      delete process.env[DATA_DIR_ENV];
      const live = await startPluginServer({ directory: host }, { dataDir, port: 0 });
      try {
        assert.ok(live.listening);
      } finally {
        await stopPluginServerForTests();
      }
    });
  });

  it("wires structured file logger on startPluginServer when logLevel is enabled", async () => {
    await withTempDir(async (dir) => {
      const magpieDir = path.join(dir, "magpie");
      await fs.mkdir(magpieDir, { recursive: true, mode: 0o700 });
      const handle = await startPluginServer({ directory: magpieDir }, { port: 0, dataDir: dir, logLevel: "info" });
      try {
        assert.ok(handle.port > 0);
      } finally {
        await stopPluginServerForTests();
      }
      const raw = await fs.readFile(path.join(dir, "logs", "plugin.jsonl"), "utf8");
      assert.ok(raw.includes("server.ready"));
      assert.ok(raw.includes("server.closed"));
    });
  });

  it("emits sanitized rate-limited stderr diagnostics on startup and bind failures, and commits fallback storage", async () => {
    if (process.platform === "win32") {
      return;
    }
    await withTempDir(async (dir) => {
      const captured = [];
      const origWrite = process.stderr.write;
      process.stderr.write = (chunk) => {
        captured.push(String(chunk));
        return true;
      };
      try {
        const realTarget = path.join(dir, "real-target");
        const symlinkParent = path.join(dir, "symlink-parent");
        await fs.mkdir(realTarget, { mode: 0o700 });
        await fs.symlink(realTarget, symlinkParent);
        const badData = path.join(symlinkParent, "data");
        await plugin.server({ directory: path.join(dir, "magpie") }, { port: 0, dataDir: badData });
        // Immediate duplicate failure is rate-limited
        await plugin.server({ directory: path.join(dir, "magpie") }, { port: 0, dataDir: badData });
        assert.equal(captured.length, 1);
        assert.match(captured[0], /\[magpie-multi-usage\] startup failed: code=INSECURE_PATH/);
        assert.match(captured[0], /reason=SYMLINK/);
        assert.match(captured[0], /hint=run 'magpie-multi-usage doctor'/);

        // Diagnostic writer errors and mode fields never crash plugin.server()
        const modeErr = Object.assign(new Error("bad"), { code: "INSECURE_PATH", reason: "WORLD_WRITABLE_ANCESTOR", mode: "0777" });
        const throwingOpts = Object.defineProperty({}, "port", { enumerable: true, get() { throw modeErr; } });
        process.stderr.write = () => { throw new Error("EPIPE"); };
        assert.deepEqual(await plugin.server({}, throwingOpts), {});
      } finally {
        process.stderr.write = origWrite;
      }

      // Test automatic fallback storage activation when default ~/.local/share is a symlink (untrusted ancestor)
      const fakeHome = path.join(dir, "fake-home");
      const realShare = path.join(dir, "real-share");
      const localDir = path.join(fakeHome, ".local");
      const localShare = path.join(localDir, "share");
      await fs.mkdir(localDir, { recursive: true, mode: 0o700 });
      await fs.mkdir(path.join(realShare, "magpie-multi-usage"), { recursive: true, mode: 0o700 });
      await fs.symlink(realShare, localShare);
      const prevHome = process.env.HOME;
      const prevXdg = process.env.XDG_DATA_HOME;
      const prevData = process.env[DATA_DIR_ENV];
      try {
        process.env.HOME = fakeHome;
        delete process.env.XDG_DATA_HOME;
        delete process.env[DATA_DIR_ENV];
        const handle = await startPluginServer({ directory: path.join(fakeHome, ".config", "magpie") }, { port: 0 });
        try {
          assert.equal(handle.listening, true);
          const expectedFallback = process.platform === "darwin"
            ? path.join(fakeHome, "Library", "Application Support", "magpie-multi-usage")
            : path.join(fakeHome, ".magpie-multi-usage");
          const marker = JSON.parse(await fs.readFile(path.join(expectedFallback, ".storage-ready"), "utf8"));
          assert.equal(marker.version, 1);
          assert.equal(marker.legacyUnimported?.reason, "SYMLINK");
          assert.equal(marker.legacyAcknowledged, false);
        } finally {
          await stopPluginServerForTests();
        }
      } finally {
        if (prevHome === undefined) delete process.env.HOME;
        else process.env.HOME = prevHome;
        if (prevXdg === undefined) delete process.env.XDG_DATA_HOME;
        else process.env.XDG_DATA_HOME = prevXdg;
        if (prevData === undefined) delete process.env[DATA_DIR_ENV];
        else process.env[DATA_DIR_ENV] = prevData;
      }
    });
  });
});

