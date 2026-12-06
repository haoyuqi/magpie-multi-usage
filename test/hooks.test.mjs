import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import * as hooks from "../hooks.mjs";
import { startPluginServer } from "../index.mjs";
import { saveConfig } from "../src/config.mjs";
import { createLogger } from "../src/logger.mjs";
import { getSharedSyncEngine, resetSharedSyncEngines } from "../src/sync-engine.mjs";

describe("hooks", () => {
  it("protects the Bun host working directory during hook-only background pushes", async () => {
    const dir = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), "magpie-multi-usage-hooks-"));
    const previousCwd = process.cwd();
    try {
      const host = path.join(dir, "host");
      const requestCwd = path.join(dir, "request");
      await fs.mkdir(host, { mode: 0o700 });
      process.chdir(host);
      for (const [dataDir, expected] of [
        [path.join(host, "plugin"), "unexpected_error"],
        [path.join(requestCwd, "plugin"), "push_disabled"],
      ]) {
        const engine = getSharedSyncEngine({ dataDir, defaults: { pushEnabled: false } });
        const push = Promise.withResolvers();
        const schedule = engine.scheduleDebouncedPush;
        engine.scheduleDebouncedPush = () => push.resolve(schedule());

        await hooks.onResponse({}, { cwd: requestCwd, options: { dataDir } });
        assert.equal((await push.promise).reason, expected);
      }
      assert.deepEqual(await fs.readdir(host), []);
      await assert.rejects(fs.lstat(requestCwd), { code: "ENOENT" });
    } finally {
      process.chdir(previousCwd);
      resetSharedSyncEngines();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("applies a host directory observed after creating the shared engine to later background pushes", async () => {
    const dir = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), "magpie-multi-usage-hooks-"));
    try {
      resetSharedSyncEngines();
      const dataDir = path.join(dir, "host", "plugin");
      const engine = getSharedSyncEngine({ dataDir, defaults: { pushEnabled: false } });
      const push = Promise.withResolvers();
      const schedule = engine.scheduleDebouncedPush;
      engine.scheduleDebouncedPush = () => push.resolve(schedule());

      assert.equal(await hooks.onResponse({}, { options: { dataDir } }), undefined);
      assert.equal((await push.promise).reason, "push_disabled");
      await assert.rejects(startPluginServer({ directory: path.join(dir, "host") }, { dataDir, port: 0 }), {
        code: "DATA_DIR_INSIDE_MAGPIE",
      });
      assert.equal((await schedule()).reason, "unexpected_error");
      assert.deepEqual(await fs.readdir(dir), []);
    } finally {
      resetSharedSyncEngines();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("satisfies Magpie Bun host loader contract with strict no-op onRequest and async onResponse", () => {
    assert.equal(typeof hooks.onRequest, "function");
    assert.equal(typeof hooks.onResponse, "function");
    assert.deepEqual(Object.keys(hooks).sort(), ["onRequest", "onResponse"]);

    const sampleBody = { model: "claude-sonnet-4", messages: [{ role: "user", content: "hello" }] };
    const snapshot = JSON.stringify(sampleBody);
    const result = hooks.onRequest(sampleBody, { options: {} });
    assert.equal(result, undefined);
    assert.equal(JSON.stringify(sampleBody), snapshot);
  });

  it("never throws or blocks when invoked standalone without an HTTP server", async () => {
    const dir = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), "magpie-multi-usage-hooks-"));
    try {
      resetSharedSyncEngines();
      const result = await hooks.onResponse(
        { status: 200, model: "claude-sonnet-4" },
        { options: { dataDir: dir, pushEnabled: false } },
      );
      assert.equal(result, undefined);
    } finally {
      resetSharedSyncEngines();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("swallows host option access failures so a response hook can never throw", async () => {
    resetSharedSyncEngines();
    try {
      const hostileOptions = Object.defineProperty({}, "dataDir", {
        enumerable: true,
        get() {
          throw new Error("host option getter failed");
        },
      });
      const result = await hooks.onResponse({ status: 200 }, { options: hostileOptions });
      assert.equal(result, undefined);
    } finally {
      resetSharedSyncEngines();
    }
  });

  it("tolerates a missing context and a missing options object", async () => {
    resetSharedSyncEngines();
    const dir = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), "magpie-multi-usage-hooks-"));
    try {
      const previousDataDir = process.env.MAGPIE_MULTI_USAGE_DATA_DIR;
      process.env.MAGPIE_MULTI_USAGE_DATA_DIR = dir;
      try {
        assert.equal(await hooks.onResponse({ status: 200 }), undefined);
        assert.equal(await hooks.onResponse({ status: 200 }, {}), undefined);
        assert.equal(await hooks.onResponse(), undefined);
      } finally {
        if (previousDataDir === undefined) {
          delete process.env.MAGPIE_MULTI_USAGE_DATA_DIR;
        } else {
          process.env.MAGPIE_MULTI_USAGE_DATA_DIR = previousDataDir;
        }
      }
    } finally {
      resetSharedSyncEngines();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("performs zero logger config reads or log file I/O even when an active engine logger is attached", async () => {
    const dir = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), "magpie-multi-usage-hooks-"));
    try {
      resetSharedSyncEngines();
      await saveConfig(dir, { logLevel: "debug", pushEnabled: false });
      const sharedEngine = getSharedSyncEngine({ dataDir: dir });
      const attachedLogger = createLogger({ dataDir: dir, magpieConfigDir: path.join(dir, "magpie") });
      sharedEngine.setLogger(attachedLogger);

      await hooks.onResponse({ status: 200 }, { options: { dataDir: dir, pushEnabled: false } });
      await attachedLogger.flush();
      assert.equal(attachedLogger.getStats().writtenCount, 0);
      await assert.rejects(() => fs.stat(path.join(dir, "logs")), { code: "ENOENT" });
    } finally {
      resetSharedSyncEngines();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
