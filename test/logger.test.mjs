import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";
import { promisify } from "node:util";
import { withFileLock } from "../src/atomic-fs.mjs";
import { getConfigPaths, LOG_FILE_ENV, LOG_LEVEL_ENV, saveConfig } from "../src/config.mjs";
import {
  ALLOWED_ERROR_CODES,
  clearLogFiles,
  createLogger,
  encodeBoundedLogLine,
  enforceLogRetention,
  EVENT_SCHEMAS,
  mapMethodForLog,
  mapRouteForLog,
  NOOP_LOGGER,
  parseAndValidateLogEntry,
  readLogEntries,
  redactLogText,
  redactLogValue,
  resolveEffectiveLogConfig,
  resolveValidatedLogTarget,
} from "../src/logger.mjs";
import { makeTempDir } from "./helpers/temp-dir.mjs";

const execFileAsync = promisify(execFile);

async function withTempDir(fn) {
  const dir = await makeTempDir("magpie-multi-usage-log-");
  try {
    return await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

describe("structured logger module", () => {
  it("rejects protected or reserved log directories before creating them", async () => {
    await withTempDir(async (tempDir) => {
      const dir = await fs.realpath(tempDir);
      const dataDir = path.join(dir, "plugin");
      const host = path.join(dir, "host");
      const configured = path.join(dir, "configured");
      const protectedDataDir = await resolveValidatedLogTarget({
        dataDir: path.join(host, "plugin"),
        magpieConfigDir: host,
        env: {},
        homeDir: dir,
        ensureDir: true,
      });
      assert.equal(protectedDataDir.code, "INSECURE_LOG_TARGET");
      for (const logDir of [path.join(host, "missing"), path.join(configured, "missing"), path.join(dataDir, "remote-cache", "missing")]) {
        const target = await resolveValidatedLogTarget({
          dataDir,
          magpieConfigDir: host,
          homeDir: dir,
          env: { MAGPIE_CONFIG_DIR: configured, [LOG_FILE_ENV]: path.join(logDir, "output.jsonl") },
          ensureDir: true,
        });
        assert.equal(target.code, "INSECURE_LOG_TARGET");
        assert.deepEqual(await fs.readdir(dir), []);
      }
    });
  });

  it("fails closed when the data root fails validation before processing a log entry", async () => {
    await withTempDir(async (tempDir) => {
      const dir = await fs.realpath(tempDir);
      const dataDir = path.join(dir, "plugin");
      const logger = createLogger({
        dataDir,
        env: { [LOG_LEVEL_ENV]: "info" },
        homeDir: dir,
        verifyStorage: async () => { throw new Error("Unsafe data directory fixture"); },
      });
      assert.equal((await logger.reloadConfig()).logDisabledReason, "INSECURE_LOG_TARGET");
      logger.info("server.ready", { port: 18792 });
      await logger.flush();
      assert.equal(logger.getStats().writtenCount, 0);
      assert.deepEqual(await fs.readdir(dir), []);
    });
  });

  it("leaves unclaimed custom files and all numbered archives untouched", async () => {
    await withTempDir(async (tempDir) => {
      const dir = await fs.realpath(tempDir);
      const dataDir = path.join(dir, "plugin");
      const logFilePath = path.join(dir, "output.jsonl");
      const env = { [LOG_FILE_ENV]: logFilePath, [LOG_LEVEL_ENV]: "info" };
      const options = { dataDir, env, homeDir: dir };
      assert.deepEqual((await readLogEntries(options)).entries, []);
      for (const name of ["output.jsonl", "output.jsonl.12"]) {
        const existing = path.join(dir, name);
        await fs.writeFile(existing, "unrelated fixture content\n", { mode: 0o600 });
        assert.equal((await resolveValidatedLogTarget({ ...options, ensureDir: true })).code, "LOG_TARGET_OWNER_CONFLICT");
        assert.equal((await readLogEntries(options)).logDisabledReason, "LOG_TARGET_OWNER_CONFLICT");
        assert.equal((await enforceLogRetention(options)).retentionDeferredReason, "LOG_TARGET_OWNER_CONFLICT");
        await assert.rejects(clearLogFiles(options), { code: "LOG_TARGET_OWNER_CONFLICT" });
        const logger = createLogger(options);
        logger.info("server.ready", { port: 18792 });
        await logger.flush();
        assert.equal(logger.getStats().writtenCount, 0);
        assert.deepEqual(await fs.readdir(dir), [name]);
        assert.equal(await fs.readFile(existing, "utf8"), "unrelated fixture content\n");
        await fs.unlink(existing);
      }

      const logger = createLogger(options);
      logger.info("server.ready", { port: 18792 });
      await logger.flush();
      assert.equal((await readLogEntries(options)).entries.length, 1);
      assert.equal((await clearLogFiles(options)).removed, 1);
    });
  });

  it("rechecks custom ownership after acquiring the log lock", async () => {
    await withTempDir(async (tempDir) => {
      const dir = await fs.realpath(tempDir);
      const logFilePath = path.join(dir, "output.jsonl");
      const options = {
        dataDir: path.join(dir, "plugin"),
        homeDir: dir,
        env: { [LOG_FILE_ENV]: logFilePath },
        maxSizeMb: 1,
        maxFiles: 1,
      };
      let retention;
      await withFileLock(`${logFilePath}.lock`, async () => {
        retention = enforceLogRetention(options);
        await new Promise((resolve) => setTimeout(resolve, 40));
        await fs.writeFile(`${logFilePath}.12`, "arrived during claim\n", { mode: 0o600 });
      });
      assert.equal((await retention).retentionDeferredReason, "LOG_TARGET_OWNER_CONFLICT");
      assert.deepEqual(await fs.readdir(dir), ["output.jsonl.12"]);
    });
  });

  it("uses the filesystem's case rules for existing active logs and archives", async () => {
    await withTempDir(async (tempDir) => {
      const dir = await fs.realpath(tempDir);
      const dataDir = path.join(dir, "plugin");
      const logFilePath = path.join(dir, "output.jsonl");
      const env = { [LOG_FILE_ENV]: logFilePath };
      for (const suffix of ["", ".12"]) {
        const existing = path.join(dir, `OUTPUT.JSONL${suffix}`);
        await fs.writeFile(existing, "case fixture\n", { mode: 0o600 });
        const aliasesRequestedPath = await fs.lstat(`${logFilePath}${suffix}`).then(() => true, (error) => {
          assert.equal(error.code, "ENOENT");
          return false;
        });
        const target = await resolveValidatedLogTarget({ dataDir, env, homeDir: dir, ensureDir: true });
        assert.equal(target.code, aliasesRequestedPath ? "LOG_TARGET_OWNER_CONFLICT" : null);
        assert.deepEqual(await fs.readdir(dir), [path.basename(existing)]);
        await fs.unlink(existing);
      }
    });
  });

  it("protects host roots registered while a log retention operation waits for its lock", async () => {
    await withTempDir(async (tempDir) => {
      const dir = await fs.realpath(tempDir);
      const host = path.join(dir, "host");
      await fs.mkdir(host, { mode: 0o700 });
      const logFilePath = path.join(host, "output.jsonl");
      const hostDirs = new Set();
      const options = {
        dataDir: path.join(dir, "plugin"),
        getKnownHostDirs: () => hostDirs,
        homeDir: dir,
        env: { [LOG_FILE_ENV]: logFilePath },
        maxSizeMb: 1,
        maxFiles: 1,
      };
      assert.equal((await resolveValidatedLogTarget(options)).ok, true);
      let retention;
      await withFileLock(`${logFilePath}.lock`, async () => {
        retention = enforceLogRetention(options);
        await new Promise((resolve) => setTimeout(resolve, 40));
        hostDirs.add(host);
      });
      assert.equal((await retention).retentionDeferredReason, "INSECURE_LOG_TARGET");
      assert.deepEqual(await fs.readdir(host), []);
    });
  });

  it("validates log targets read-only, enforces reserved namespace and uniform owner binding", async () => {
    await withTempDir(async (dir) => {
      const homeDir = path.join(dir, "home");
      const defaultMagpie = path.join(homeDir, ".config", "magpie");
      const overrideMagpie = path.join(dir, "custom-magpie");
      const dataA = path.join(dir, "data-a");
      const dataB = path.join(dir, "data-b");
      await Promise.all([
        fs.mkdir(defaultMagpie, { recursive: true, mode: 0o700 }),
        fs.mkdir(overrideMagpie, { recursive: true, mode: 0o700 }),
        fs.mkdir(dataA, { recursive: true, mode: 0o700 }),
        fs.mkdir(dataB, { recursive: true, mode: 0o700 }),
      ]);

      // Read-only default resolution must not create logs/ directory.
      const defTarget = await resolveValidatedLogTarget({
        dataDir: dataA,
        magpieConfigDir: overrideMagpie,
        env: {},
        homeDir,
        ensureDir: false,
      });
      assert.equal(defTarget.ok, true);
      assert.equal(defTarget.exists, false);
      assert.equal(defTarget.logFilePath, path.join(await fs.realpath(dataA), "logs", "plugin.jsonl"));
      await assert.rejects(() => fs.stat(path.join(dataA, "logs")), { code: "ENOENT" });

      // Invalid override shapes and reserved suffixes are rejected without echoing values.
      for (const badPath of [
        "relative/path.jsonl",
        "/tmp/with\ncontrol.jsonl",
        "/",
        path.join(dir, "custom.1"),
        path.join(dir, "custom.owner"),
        path.join(dir, "custom.lock"),
        path.join(dir, "custom.reclaim"),
        path.join(dir, "custom.reclaim.abc"),
        path.join(dir, "custom.tmp.1"),
      ]) {
        const res = await resolveValidatedLogTarget({
          dataDir: dataA,
          magpieConfigDir: overrideMagpie,
          env: { [LOG_FILE_ENV]: badPath },
          homeDir,
        });
        assert.equal(res.ok, false, badPath);
        assert.equal(res.code, "INVALID_LOG_FILE_ENV", badPath);
      }

      // Targets inside effective OR default ~/.config/magpie or colliding with plugin storage fail closed.
      for (const unsafeTarget of [
        path.join(defaultMagpie, "leak.jsonl"),
        path.join(overrideMagpie, "leak.jsonl"),
        path.join(dataA, "config.json"),
        path.join(dataA, "local-months", "x.jsonl"),
      ]) {
        const res = await resolveValidatedLogTarget({
          dataDir: dataA,
          magpieConfigDir: overrideMagpie,
          env: { [LOG_FILE_ENV]: unsafeTarget },
          homeDir,
        });
        assert.equal(res.ok, false, unsafeTarget);
        assert.equal(res.code, "INSECURE_LOG_TARGET", unsafeTarget);
      }

      // Override claiming dataA's default target vs dataA default claiming override's target (both orders!).
      await saveConfig(dataA, { logLevel: "info" });
      const loggerA = createLogger({ dataDir: dataA, magpieConfigDir: overrideMagpie, env: {}, homeDir });
      loggerA.info("server.ready", { port: 18792 });
      await loggerA.flush();

      const conflictOverride = await resolveValidatedLogTarget({
        dataDir: dataB,
        magpieConfigDir: overrideMagpie,
        env: { [LOG_FILE_ENV]: defTarget.logFilePath },
        homeDir,
      });
      assert.equal(conflictOverride.ok, false);
      assert.equal(conflictOverride.code, "LOG_TARGET_OWNER_CONFLICT");

      // Reverse order: dataC claims shared override first, then dataD attempts default/override on same path.
      const dataC = path.join(dir, "data-c");
      await fs.mkdir(dataC, { recursive: true, mode: 0o700 });
      const dataCLocalLog = getConfigPaths(dataC).defaultLogFile;
      await saveConfig(dataB, { logLevel: "info" });
      const loggerBFirst = createLogger({
        dataDir: dataB,
        magpieConfigDir: overrideMagpie,
        env: { [LOG_FILE_ENV]: dataCLocalLog },
        homeDir,
      });
      loggerBFirst.info("server.ready", { port: 18793 });
      await loggerBFirst.flush();

      const conflictDefault = await resolveValidatedLogTarget({
        dataDir: dataC,
        magpieConfigDir: overrideMagpie,
        env: {},
        homeDir,
      });
      assert.equal(conflictDefault.ok, false);
      assert.equal(conflictDefault.code, "LOG_TARGET_OWNER_CONFLICT");

      // Corrupt or untrusted .owner also fails closed.
      await fs.writeFile(`${defTarget.logFilePath}.owner`, "{bad", { mode: 0o600 });
      const badOwner = await resolveValidatedLogTarget({ dataDir: dataA, magpieConfigDir: overrideMagpie, env: {}, homeDir });
      assert.equal(badOwner.ok, false);
      assert.equal(badOwner.code, "LOG_TARGET_OWNER_CONFLICT");

      await fs.writeFile(`${defTarget.logFilePath}.owner`, JSON.stringify({ ownerDataDir: 123 }), { mode: 0o600 });
      const badOwnerType = await resolveValidatedLogTarget({ dataDir: dataA, magpieConfigDir: overrideMagpie, env: {}, homeDir });
      assert.equal(badOwnerType.ok, false);
      assert.equal(badOwnerType.code, "LOG_TARGET_OWNER_CONFLICT");

      if (process.platform !== "win32") {
        await fs.chmod(`${defTarget.logFilePath}.owner`, 0o000);
        try {
          const unreadableOwner = await resolveValidatedLogTarget({ dataDir: dataA, magpieConfigDir: overrideMagpie, env: {}, homeDir });
          assert.equal(unreadableOwner.ok, false);
          assert.equal(unreadableOwner.code, "LOG_TARGET_OWNER_CONFLICT");
        } finally {
          await fs.chmod(`${defTarget.logFilePath}.owner`, 0o600);
        }

        await fs.chmod(`${defTarget.logFilePath}.owner`, 0o644);
        const wideOwner = await resolveValidatedLogTarget({ dataDir: dataA, magpieConfigDir: overrideMagpie, env: {}, homeDir });
        assert.equal(wideOwner.ok, false);
        assert.equal(wideOwner.code, "INSECURE_LOG_TARGET");

        const badDir = path.join(dir, "world-dir");
        await fs.mkdir(badDir, { recursive: true, mode: 0o755 });
        await fs.chmod(badDir, 0o755);
        const wideDir = await resolveValidatedLogTarget({
          dataDir: dataA,
          magpieConfigDir: overrideMagpie,
          env: { [LOG_FILE_ENV]: path.join(badDir, "x.jsonl") },
          homeDir,
        });
        assert.equal(wideDir.ok, false);
        assert.equal(wideDir.code, "INSECURE_LOG_TARGET");

        const symData = path.join(dir, "sym-data");
        await fs.symlink(dataB, symData);
        const symDataTarget = await resolveValidatedLogTarget({ dataDir: symData, magpieConfigDir: overrideMagpie, env: {}, homeDir });
        assert.equal(symDataTarget.ok, false);
        assert.equal(symDataTarget.code, "INSECURE_LOG_TARGET");

        const symLogDir = path.join(dir, "sym-log-dir");
        await fs.symlink(badDir, symLogDir);
        const symLogTarget = await resolveValidatedLogTarget({
          dataDir: dataB,
          magpieConfigDir: overrideMagpie,
          env: { [LOG_FILE_ENV]: path.join(symLogDir, "x.jsonl") },
          homeDir,
        });
        assert.equal(symLogTarget.ok, false);
        assert.equal(symLogTarget.code, "INSECURE_LOG_TARGET");
      }

      await fs.writeFile(
        `${defTarget.logFilePath}.owner`,
        `${JSON.stringify({ ownerDataDir: await fs.realpath(dataA) })}\n`,
        { mode: 0o600 },
      );
      if (process.platform !== "win32") {
        await fs.chmod(`${defTarget.logFilePath}.owner`, 0o600);
      }
      const winTarget = await resolveValidatedLogTarget({
        dataDir: dataA,
        magpieConfigDir: overrideMagpie,
        env: {},
        homeDir,
        platform: "win32",
      });
      assert.equal(winTarget.ok, true);
      assert.equal(winTarget.exists, true);
    });
  });

  it("rejects POSIX FIFOs and refuses to truncate hardlinked files (no O_TRUNC)", async () => {
    if (process.platform === "win32") {
      return;
    }
    await withTempDir(async (dir) => {
      const homeDir = path.join(dir, "home");
      const magpieDir = path.join(homeDir, ".config", "magpie");
      await fs.mkdir(magpieDir, { recursive: true, mode: 0o700 });

      // 1) FIFOs at active, .1, .owner, and .lock fail closed without blocking.
      for (const [idx, kind] of ["active", "archive", "owner", "lock"].entries()) {
        const dDir = path.join(dir, `fifo-${idx}-${kind}`);
        const paths = getConfigPaths(dDir);
        await fs.mkdir(paths.logsDir, { recursive: true, mode: 0o700 });
        await saveConfig(dDir, { logLevel: "info" });
        const targetNode = kind === "active"
          ? paths.defaultLogFile
          : kind === "archive"
            ? `${paths.defaultLogFile}.1`
            : kind === "owner"
              ? `${paths.defaultLogFile}.owner`
              : `${paths.defaultLogFile}.lock`;
        await execFileAsync("mkfifo", [targetNode]);

        if (kind === "archive") {
          await assert.rejects(
            () => readLogEntries({ dataDir: dDir, magpieConfigDir: magpieDir, env: {}, homeDir }),
            { code: "INSECURE_PATH" },
          );
        } else {
          const check = await resolveValidatedLogTarget({ dataDir: dDir, magpieConfigDir: magpieDir, env: {}, homeDir });
          assert.equal(check.ok, false, kind);
          assert.equal(check.code, "INSECURE_LOG_TARGET", kind);
        }
      }

      // 2) No-O_TRUNC proof: hardlinked active log file must never be truncated by retention or clear.
      const hlDataDir = path.join(dir, "hardlink-data");
      const hlPaths = getConfigPaths(hlDataDir);
      await fs.mkdir(hlPaths.logsDir, { recursive: true, mode: 0o700 });
      await saveConfig(hlDataDir, { logLevel: "info", logMaxSizeMb: 1, logMaxFiles: 1 });
      const innocentFile = path.join(dir, "innocent.txt");
      await fs.writeFile(innocentFile, "x".repeat(1024 * 1024 + 128), { mode: 0o600 });
      await fs.link(innocentFile, hlPaths.defaultLogFile);

      const ret = await enforceLogRetention({ dataDir: hlDataDir, magpieConfigDir: magpieDir, env: {}, homeDir, maxSizeMb: 1, maxFiles: 1 });
      assert.equal(ret.retentionApplied, false);
      assert.equal(ret.retentionDeferredReason, "INSECURE_LOG_TARGET");
      await assert.rejects(() => clearLogFiles({ dataDir: hlDataDir, magpieConfigDir: magpieDir, env: {}, homeDir }), { code: "INSECURE_PATH" });
      assert.equal((await fs.stat(innocentFile)).size, 1024 * 1024 + 128);
    });
  });

  it("redacts all credential shapes, bounds line UTF-8 size, and enforces strict read reconstruction", () => {
    const token = "secret-bearer-token-9999";
    assert.equal(
      redactLogText(
        `auth=Authorization: Bearer ${token}; github_pat_abcdef123456 https://alice:pw123@example.com/x`,
        [token],
      ),
      "auth=Authorization: [REDACTED]; [REDACTED_TOKEN] https://[REDACTED]@example.com/x",
    );
    assert.equal(
      redactLogText("Basic YWRtaW46c2VjcmV0"),
      "[REDACTED_AUTH]",
    );

    const cyclic = { ok: 1, nested: { githubToken: "ghp_secret123", arr: ["ghp_abc123456"] } };
    cyclic.self = cyclic;
    const redacted = redactLogValue(cyclic, ["secret"]);
    assert.equal(redacted.self, "[Circular]");
    assert.equal(Object.hasOwn(redacted.nested, "githubToken"), false);
    assert.deepEqual(redacted.nested.arr, ["[REDACTED_TOKEN]"]);

    assert.equal(mapRouteForLog("/api/health"), "api.health");
    assert.equal(mapRouteForLog("/api/summary"), "api.summary");
    assert.equal(mapRouteForLog("/api/refresh"), "api.refresh");
    assert.equal(mapRouteForLog("/api/config"), "api.config");
    assert.equal(mapRouteForLog("/api/test-connection"), "api.test");
    assert.equal(mapRouteForLog("/api/logs"), "api.logs");
    assert.equal(mapRouteForLog("/api/logs/clear"), "api.logs");
    assert.equal(mapRouteForLog("/"), "ui.root");
    assert.equal(mapRouteForLog("/icons/openai.svg"), "ui.icon");
    assert.equal(mapRouteForLog("/other"), "unknown");
    assert.equal(redactLogText(null), "");
    assert.equal(mapMethodForLog("post"), "POST");
    assert.equal(mapMethodForLog("TRACE"), "OTHER");
    assert.equal(mapMethodForLog(""), "OTHER");

    const boundedNoMeta = encodeBoundedLogLine({
      ts: "2026-12-06T00:00:00.000Z",
      level: "info",
      pid: 123,
      component: "server",
      event: "server.ready",
      msg: "x".repeat(60),
    }, 140);
    assert.ok(Buffer.byteLength(boundedNoMeta, "utf8") <= 140);
    assert.equal(JSON.parse(boundedNoMeta).truncated, true);

    const boundedMetaTrimmed = encodeBoundedLogLine({
      ts: "2026-12-06T00:00:00.000Z",
      level: "info",
      pid: 123,
      component: "sync",
      event: "push.completed",
      msg: "x",
      meta: { pushed: true, reason: "manual_sync", writtenMonths: 1, revision: 2, durationMs: 3 },
    }, 185);
    assert.ok(Buffer.byteLength(boundedMetaTrimmed, "utf8") <= 185);
    const parsedMetaTrimmed = JSON.parse(boundedMetaTrimmed);
    assert.equal(parsedMetaTrimmed.truncated, true);
    assert.equal(parsedMetaTrimmed.msg, "x");

    const bounded = encodeBoundedLogLine({
      ts: "2026-12-06T00:00:00.000Z",
      level: "info",
      pid: 123,
      component: "server",
      event: "server.ready",
      msg: `Prefix ${"😀".repeat(80)}`,
      meta: { port: 18792 },
    }, 180);
    assert.ok(Buffer.byteLength(bounded, "utf8") <= 180);
    const parsedBounded = JSON.parse(bounded);
    assert.equal(parsedBounded.truncated, true);
    assert.equal(parsedBounded.msg.includes("\uFFFD"), false);

    // Tampered on-disk msg is discarded; unknown events, bad ts/pid/component/level/meta are rejected.
    const validLine = JSON.stringify({
      ts: "2026-12-06T00:00:00.000Z",
      level: "error",
      pid: 42,
      component: "sync",
      event: "push.failed",
      msg: "FORGED MESSAGE",
      meta: { code: "UNKNOWN_CUSTOM_CODE", durationMs: 12, extraField: "drop" },
    });
    const reconstructed = parseAndValidateLogEntry(validLine);
    assert.equal(reconstructed.msg, EVENT_SCHEMAS["push.failed"].msg);
    assert.deepEqual(reconstructed.meta, { code: "UNKNOWN_ERROR", durationMs: 12 });

    const validTruncated = parseAndValidateLogEntry(JSON.stringify({
      ts: "2026-12-06T00:00:00.000Z",
      level: "debug",
      pid: 42,
      component: "identity",
      event: "identity.resolved",
      msg: "x",
      truncated: true,
      meta: { source: "magpie", deviceId: "invalid_id" },
    }));
    assert.equal(validTruncated.truncated, true);
    assert.deepEqual(validTruncated.meta, { source: "magpie", deviceId: "invalid_id" });

    // pull.completed accepts both info and debug levels, optional updatedDevices on legacy lines,
    // and rejects negative updatedDevices when present.
    const legacyPullLine = parseAndValidateLogEntry(JSON.stringify({
      ts: "2026-12-06T00:00:00.000Z",
      level: "info",
      pid: 42,
      component: "sync",
      event: "pull.completed",
      msg: "old",
      meta: { automatic: true, devicesOk: 2, devicesFailed: 0, durationMs: 120 },
    }));
    assert.equal(legacyPullLine.level, "info");
    assert.deepEqual(legacyPullLine.meta, { automatic: true, devicesOk: 2, devicesFailed: 0, durationMs: 120 });

    const debugPullLine = parseAndValidateLogEntry(JSON.stringify({
      ts: "2026-12-06T00:00:00.000Z",
      level: "debug",
      pid: 42,
      component: "sync",
      event: "pull.completed",
      msg: "new",
      meta: { automatic: true, devicesOk: 2, devicesFailed: 0, updatedDevices: 0, durationMs: 15 },
    }));
    assert.equal(debugPullLine.level, "debug");
    assert.deepEqual(debugPullLine.meta, {
      automatic: true,
      devicesOk: 2,
      devicesFailed: 0,
      updatedDevices: 0,
      durationMs: 15,
    });

    assert.equal(parseAndValidateLogEntry(JSON.stringify({
      ts: "2026-12-06T00:00:00.000Z",
      level: "debug",
      pid: 42,
      component: "sync",
      event: "pull.completed",
      msg: "bad",
      meta: { automatic: true, devicesOk: 2, devicesFailed: 0, updatedDevices: -1, durationMs: 15 },
    })), null);

    for (const badLine of [
      "",
      "{not-json",
      "[]",
      JSON.stringify({ ts: "2026-12-06T00:00:00.000Z", level: "info", pid: 1, component: "server", event: "server.ready", msg: "x" }),
      JSON.stringify({ ts: "2026-12-06T00:00:00.000Z", level: "info", pid: 1, component: "server", event: "unknown.evt", msg: "x", meta: {} }),
      JSON.stringify({ ts: "not-iso", level: "info", pid: 1, component: "server", event: "server.ready", msg: "x", meta: { port: 1 } }),
      JSON.stringify({ ts: "2026-12-06T00:00:00.000Z", level: "info", pid: 0, component: "server", event: "server.ready", msg: "x", meta: { port: 1 } }),
      JSON.stringify({ ts: "2026-12-06T00:00:00.000Z", level: "info", pid: 1, component: "wrong", event: "server.ready", msg: "x", meta: { port: 1 } }),
      JSON.stringify({ ts: "2026-12-06T00:00:00.000Z", level: "debug", pid: 1, component: "server", event: "server.ready", msg: "x", meta: { port: 1 } }),
      JSON.stringify({ ts: "2026-12-06T00:00:00.000Z", level: "info", pid: 1, component: "server", event: "server.ready", msg: "x", meta: {} }),
      JSON.stringify({ ts: "2026-12-06T00:00:00.000Z", level: "info", pid: 1, component: "server", event: "server.ready", msg: "x", meta: { port: -1 } }),
      JSON.stringify({ ts: "2026-12-06T00:00:00.000Z", level: "info", pid: 1, component: "server", event: "server.ready", msg: "x", meta: { port: "bad" } }),
      JSON.stringify({ ts: "2026-12-06T00:00:00.000Z", level: "info", pid: 1, component: "sync", event: "push.completed", msg: "x", meta: { pushed: 1, reason: "fresh", writtenMonths: 0, revision: 0, durationMs: 0 } }),
      JSON.stringify({ ts: "2026-12-06T00:00:00.000Z", level: "debug", pid: 1, component: "identity", event: "identity.resolved", msg: "x", meta: { source: "invalid-src", deviceId: "aaaaaaaaaaaaaaaa" } }),
      JSON.stringify({ ts: "2026-12-06T00:00:00.000Z", level: "info", pid: 1, component: "server", event: "server.ready", msg: "x", meta: "bad" }),
      JSON.stringify({ ts: "2026-12-06T00:00:00.000Z", level: "warn", pid: 1, component: "identity", event: "identity.switched", msg: "x", meta: { previousDeviceId: "bad!", nextDeviceId: "aaaaaaaaaaaaaaaa" } }),
    ]) {
      assert.equal(parseAndValidateLogEntry(badLine), null, badLine);
    }
  });

  it("writes, rotates, prunes lowered limits, reads bounded tails, clears under corrupt config, and enforces queue bounds", async () => {
    await withTempDir(async (dir) => {
      const homeDir = path.join(dir, "home");
      const magpieDir = path.join(homeDir, ".config", "magpie");
      const dataDir = path.join(dir, "data");
      await fs.mkdir(magpieDir, { recursive: true, mode: 0o700 });
      await fs.mkdir(dataDir, { recursive: true, mode: 0o700 });

      // Default off writes zero files or directories; cover all NOOP_LOGGER methods.
      NOOP_LOGGER.log("info", "server.ready", { port: 1 });
      NOOP_LOGGER.debug("server.starting", { port: 1 });
      NOOP_LOGGER.info("server.ready", { port: 1 });
      NOOP_LOGGER.warn("http.session_expired", { route: "api.config", method: "GET" });
      NOOP_LOGGER.error("push.failed", { code: "UNKNOWN_ERROR", durationMs: 0 });
      await NOOP_LOGGER.reloadConfig();
      await NOOP_LOGGER.flush();
      assert.deepEqual(NOOP_LOGGER.getStats(), { queued: 0, droppedCount: 0, writtenCount: 0 });

      let clockMs = Date.parse("2026-12-06T01:00:00.000Z");
      const logger = createLogger({
        dataDir,
        magpieConfigDir: magpieDir,
        env: {},
        homeDir,
        now: () => clockMs,
        extraSecrets: ["super-secret-val"],
      });
      logger.info("server.ready", { port: 18792 });
      await logger.flush();
      assert.equal(logger.getStats().writtenCount, 0);
      await assert.rejects(() => fs.stat(getConfigPaths(dataDir).logsDir), { code: "ENOENT" });

      // Resolve effective config env precedence + invalid env warning without echoing value.
      const envOk = await resolveEffectiveLogConfig({
        dataDir,
        magpieConfigDir: magpieDir,
        env: { [LOG_LEVEL_ENV]: "DEBUG" },
        homeDir,
      });
      assert.equal(envOk.effectiveLogLevel, "debug");
      assert.equal(envOk.logLevelSource, "env");
      const envBad = await resolveEffectiveLogConfig({
        dataDir,
        magpieConfigDir: magpieDir,
        env: { [LOG_LEVEL_ENV]: "trace_secret" },
        homeDir,
      });
      assert.equal(envBad.effectiveLogLevel, "off");
      assert.equal(envBad.logLevelSource, "config");
      assert.equal(envBad.logLevelEnvWarning, "INVALID_LOG_LEVEL_ENV");

      // Enable debug logging, ignore unknown events, coerce non-strict values, and write across all severities.
      await saveConfig(dataDir, { logLevel: "debug", logMaxSizeMb: 1, logMaxFiles: 3 });
      clockMs += 3000;
      logger.log("info", "unknown.ignored.event", {});
      logger.debug("server.starting", { port: "18792" });
      logger.info("server.ready", { port: -5 });
      logger.info("server.ready", "non-object-meta");
      logger.debug("identity.resolved", { source: "bad-source", deviceId: "bad" });
      logger.info("push.completed", { pushed: 1, reason: "fresh", writtenMonths: 0, revision: 0, durationMs: 0 });
      logger.warn("http.session_expired", { route: "api.config", method: "GET" });
      logger.error("push.failed", { code: "GITHUB_AUTH_ERROR", durationMs: 25 });
      await logger.flush();
      assert.equal(logger.getStats().writtenCount, 7);

      // Advancing clock past poll throttle without modifying config.json hits mtime short-circuit.
      clockMs += 3000;
      logger.info("server.closed", { port: 18792 });
      await logger.flush();
      assert.equal(logger.getStats().writtenCount, 8);

      // Authoritative .log.lock re-check skips writing if config changed to off within throttle window.
      await saveConfig(dataDir, { logLevel: "off", logMaxSizeMb: 1, logMaxFiles: 3 });
      logger.info("server.closed", { port: 18792 });
      await logger.flush();
      assert.equal(logger.getStats().writtenCount, 8);
      await saveConfig(dataDir, { logLevel: "debug", logMaxSizeMb: 1, logMaxFiles: 3 });
      await logger.reloadConfig();

      // Corrupt config.json skips mutations cleanly inside .log.lock while retaining last-good visibility.
      const configPath = getConfigPaths(dataDir).configFile;
      const savedConfigText = await fs.readFile(configPath, "utf8");
      await fs.writeFile(configPath, "{corrupt", { mode: 0o600 });
      clockMs += 3000;
      logger.info("server.closed", { port: 18792 });
      await logger.flush();
      assert.equal(logger.getStats().droppedCount, 1);

      // Clear MUST succeed even while config.json is unreadable!
      const clearedCorrupt = await clearLogFiles({ dataDir, magpieConfigDir: magpieDir, env: {}, homeDir });
      assert.equal(clearedCorrupt.ok, true);
      assert.equal(clearedCorrupt.removed, 1);

      await fs.writeFile(configPath, savedConfigText, { mode: 0o600 });
      await logger.reloadConfig();

      // Seed active log near 1 MiB (<= 1 MiB) and archives to test rotation + lowered-limit pruning.
      const logPaths = getConfigPaths(dataDir);
      const validSeedLine = `${JSON.stringify({
        ts: "2026-12-06T00:00:00.000Z",
        level: "info",
        pid: process.pid,
        component: "server",
        event: "server.ready",
        msg: "x",
        meta: { port: 18792 },
      })}\n`;
      const nearLimitCount = Math.floor((1024 * 1024 - 16) / validSeedLine.length);
      const nearLimitChunk = validSeedLine.repeat(nearLimitCount);
      const bigChunk = validSeedLine.repeat(Math.ceil((1024 * 1024 + 256) / validSeedLine.length));
      await fs.writeFile(logPaths.defaultLogFile, nearLimitChunk, { mode: 0o600 });
      await fs.writeFile(`${logPaths.defaultLogFile}.1`, validSeedLine, { mode: 0o600 });
      await fs.writeFile(`${logPaths.defaultLogFile}.2`, bigChunk, { mode: 0o600 });
      await fs.writeFile(`${logPaths.defaultLogFile}.3`, validSeedLine, { mode: 0o600 });

      // Next append shifts .1 -> .2 (dropping oversized .2/.3 first), rotates active -> .1, writes fresh active.
      logger.info("server.ready", { port: 18792 });
      await logger.flush();
      await assert.rejects(() => fs.stat(`${logPaths.defaultLogFile}.3`), { code: "ENOENT" });
      assert.ok((await fs.stat(`${logPaths.defaultLogFile}.1`)).size > 1024);

      // Cover read/enforce/clear defensive branches (invalid target & absent logDir)
      const invRead = await readLogEntries({
        dataDir,
        magpieConfigDir: magpieDir,
        env: { [LOG_FILE_ENV]: "bad-rel.jsonl" },
        homeDir,
      });
      assert.equal(invRead.logDisabledReason, "INVALID_LOG_FILE_ENV");
      const invRet = await enforceLogRetention({
        dataDir,
        magpieConfigDir: magpieDir,
        env: { [LOG_FILE_ENV]: "bad-rel.jsonl" },
        homeDir,
        maxSizeMb: 2,
        maxFiles: 3,
      });
      assert.equal(invRet.retentionDeferredReason, "INVALID_LOG_FILE_ENV");
      const absentDir = path.join(dir, "absent-clear-data");
      await fs.mkdir(absentDir, { recursive: true, mode: 0o700 });
      const absentClear = await clearLogFiles({ dataDir: absentDir, magpieConfigDir: magpieDir, env: {}, homeDir });
      assert.equal(absentClear.removed, 0);
      const absentRead = await readLogEntries({ dataDir: absentDir, magpieConfigDir: magpieDir, env: {}, homeDir });
      assert.deepEqual(absentRead.entries, []);

      // Append blank + invalid lines and read back across active + archives (and zero-byte / scan-cap cases).
      await fs.appendFile(logPaths.defaultLogFile, "\n   \ncorrupt-tail-line\n", "utf8");
      const readAll = await readLogEntries({ dataDir, magpieConfigDir: magpieDir, env: {}, homeDir, limit: 10 });
      assert.equal(readAll.ok, true);
      assert.equal(readAll.skippedInvalid, 1);
      assert.equal(readAll.entries.length, 10);
      assert.equal(readAll.truncated, true);

      // Exact 512 KiB active file with blank lines + existing .1 archive triggers remainingScan <= 0 truncation guard.
      await fs.writeFile(`${logPaths.defaultLogFile}.1`, validSeedLine, { mode: 0o600 });
      await fs.writeFile(logPaths.defaultLogFile, `${validSeedLine}${" ".repeat(512 * 1024 - 1 - validSeedLine.length)}\n`, { mode: 0o600 });
      const scanCapRes = await readLogEntries({ dataDir, magpieConfigDir: magpieDir, env: {}, homeDir, limit: 500 });
      assert.equal(scanCapRes.truncated, true);
      assert.equal(scanCapRes.entries.length, 1);

      // clearLogFiles unlinks archives and truncates active; reading 0-byte active file returns empty.
      const clearWithArchive = await clearLogFiles({ dataDir, magpieConfigDir: magpieDir, env: {}, homeDir });
      assert.equal(clearWithArchive.removed, 3);
      const readZero = await readLogEntries({ dataDir, magpieConfigDir: magpieDir, env: {}, homeDir, limit: "bad" });
      assert.deepEqual(readZero.entries, []);

      await fs.writeFile(logPaths.defaultLogFile, nearLimitChunk, { mode: 0o600 });
      await fs.writeFile(`${logPaths.defaultLogFile}.1`, validSeedLine, { mode: 0o600 });

      // enforceLogRetention omitting maxSizeMb/maxFiles reads saved config defaults cleanly.
      const defaultRet = await enforceLogRetention({ dataDir, magpieConfigDir: magpieDir, env: {}, homeDir });
      assert.equal(defaultRet.retentionApplied, true);

      // Level filter + tail scan cap.
      const readWarn = await readLogEntries({ dataDir, magpieConfigDir: magpieDir, env: {}, homeDir, level: "warn" });
      assert.equal(readWarn.entries.every((e) => e.level === "warn" || e.level === "error"), true);

      // Lower limits via enforceLogRetention (to 1 MiB x 1 file -> prunes .1/.2 and truncates oversized active).
      await fs.writeFile(logPaths.defaultLogFile, bigChunk, { mode: 0o600 });
      const ret = await enforceLogRetention({
        dataDir,
        magpieConfigDir: magpieDir,
        env: {},
        homeDir,
        maxSizeMb: 1,
        maxFiles: 1,
      });
      assert.equal(ret.retentionApplied, true);
      assert.equal((await fs.stat(logPaths.defaultLogFile)).size, 0);
      await assert.rejects(() => fs.stat(`${logPaths.defaultLogFile}.1`), { code: "ENOENT" });

      // LOCK_TIMEOUT deferral when .log.lock is held by live pid.
      await fs.writeFile(`${logPaths.defaultLogFile}.lock`, JSON.stringify({ pid: process.pid, nonce: "live-hold", acquiredAt: Date.now() }), { mode: 0o600 });
      const lockedRet = await enforceLogRetention({
        dataDir,
        magpieConfigDir: magpieDir,
        env: {},
        homeDir,
        maxSizeMb: 1,
        maxFiles: 1,
      });
      assert.equal(lockedRet.retentionApplied, false);
      assert.equal(lockedRet.retentionDeferredReason, "LOCK_TIMEOUT");
      await fs.unlink(`${logPaths.defaultLogFile}.lock`);

      // Rotation with sparse archive indices (logMaxFiles === 5, only .1 present -> skips missing .2/.3).
      await saveConfig(dataDir, { logLevel: "info", logMaxSizeMb: 1, logMaxFiles: 5 });
      await fs.writeFile(logPaths.defaultLogFile, nearLimitChunk, { mode: 0o600 });
      await fs.writeFile(`${logPaths.defaultLogFile}.1`, validSeedLine, { mode: 0o600 });
      await logger.reloadConfig();
      logger.info("server.ready", { port: 18792 });
      await logger.flush();
      assert.ok((await fs.stat(`${logPaths.defaultLogFile}.2`)).size > 0);
      await fs.unlink(`${logPaths.defaultLogFile}.1`);
      await fs.unlink(`${logPaths.defaultLogFile}.2`);

      // Rotation when logMaxFiles === 1 (active <= 1 MiB + nextLine > 1 MiB) truncates in place without creating .1.
      await saveConfig(dataDir, { logLevel: "info", logMaxSizeMb: 1, logMaxFiles: 1 });
      await fs.writeFile(logPaths.defaultLogFile, nearLimitChunk, { mode: 0o600 });
      await logger.reloadConfig();
      logger.info("server.closed", { port: 18792 });
      await logger.flush();
      assert.ok((await fs.stat(logPaths.defaultLogFile)).size < 1024);
      await assert.rejects(() => fs.stat(`${logPaths.defaultLogFile}.1`), { code: "ENOENT" });

      if (process.platform !== "win32") {
        // Queue error on read-only 0o400 active file increments droppedCount cleanly.
        const beforeRoDropped = logger.getStats().droppedCount;
        await fs.chmod(logPaths.defaultLogFile, 0o400);
        try {
          logger.info("server.ready", { port: 18792 });
          await logger.flush();
          assert.equal(logger.getStats().droppedCount, beforeRoDropped + 1);
        } finally {
          await fs.chmod(logPaths.defaultLogFile, 0o600);
        }

        // Target turning unsafe within cached pre-filter throttle disables logger via INSECURE_LOG_TARGET.
        await logger.reloadConfig();
        await fs.chmod(logPaths.logsDir, 0o755);
        try {
          logger.info("server.ready", { port: 18792 });
          await logger.flush();
          assert.equal(logger.getStats().logDisabledReason, "INSECURE_LOG_TARGET");
        } finally {
          await fs.chmod(logPaths.logsDir, 0o700);
        }
        // With config.json mtime unchanged, the cached target failure retries after the poll throttle.
        const writtenBeforeTargetRecovery = logger.getStats().writtenCount;
        clockMs += 3000;
        logger.info("server.ready", { port: 18792 });
        await logger.flush();
        assert.equal(logger.getStats().logDisabledReason, null);
        assert.ok(logger.getStats().writtenCount > writtenBeforeTargetRecovery);
      }

      // Contended .owner mismatch occurring while enforceLogRetention waits on .log.lock is detected inside lock.
      const ownerRaceDir = path.join(dir, "owner-race-data");
      const ownerRacePaths = getConfigPaths(ownerRaceDir);
      await fs.mkdir(ownerRacePaths.logsDir, { recursive: true, mode: 0o700 });
      await saveConfig(ownerRaceDir, { logLevel: "info", logMaxSizeMb: 1, logMaxFiles: 1 });
      const lockFile = `${ownerRacePaths.defaultLogFile}.lock`;
      let ownerRaceRetPromise;
      await withFileLock(lockFile, async () => {
        ownerRaceRetPromise = enforceLogRetention({
          dataDir: ownerRaceDir,
          magpieConfigDir: magpieDir,
          env: {},
          homeDir,
          maxSizeMb: 1,
          maxFiles: 1,
        });
        await new Promise((r) => setTimeout(r, 40));
        await fs.writeFile(
          `${ownerRacePaths.defaultLogFile}.owner`,
          `${JSON.stringify({ ownerDataDir: dataDir })}\n`,
          { mode: 0o600 },
        );
      });
      const ownerRaceRet = await ownerRaceRetPromise;
      assert.equal(ownerRaceRet.retentionApplied, false);
      assert.equal(ownerRaceRet.retentionDeferredReason, "LOG_TARGET_OWNER_CONFLICT");

      // Queue overflow above MAX_LOG_QUEUE drops excess cleanly without throwing.
      const beforeDropped = logger.getStats().droppedCount;
      for (let i = 0; i < 140; i += 1) {
        logger.info("server.ready", { port: 18792 });
      }
      assert.ok(logger.getStats().droppedCount > beforeDropped);
      await logger.flush();
    });
  });

  it("retries log reads across rotation, appends, and truncation without duplicate or omitted entries", async () => {
    await withTempDir(async (dir) => {
      const homeDir = path.join(dir, "home");
      const magpieDir = path.join(homeDir, ".config", "magpie");
      const dataDir = path.join(dir, "data");
      await fs.mkdir(magpieDir, { recursive: true, mode: 0o700 });
      await fs.mkdir(dataDir, { recursive: true, mode: 0o700 });
      const logPaths = getConfigPaths(dataDir);
      await fs.mkdir(logPaths.logsDir, { recursive: true, mode: 0o700 });
      const lineFor = (port) => `${JSON.stringify({
        ts: "2026-12-06T00:00:00.000Z",
        level: "info",
        pid: process.pid,
        component: "server",
        event: "server.ready",
        msg: "x",
        meta: { port },
      })}\n`;
      const options = { dataDir, magpieConfigDir: magpieDir, env: {}, homeDir };

      // Rotation between reading the active file and its archive retries to one consistent snapshot.
      await fs.writeFile(logPaths.defaultLogFile, lineFor(1) + lineFor(2), { mode: 0o600 });
      await fs.writeFile(`${logPaths.defaultLogFile}.1`, lineFor(3), { mode: 0o600 });
      let rotated = false;
      const rotatedRead = await readLogEntries({
        ...options,
        afterFileRead: async ({ filePath, attempt }) => {
          if (rotated || attempt !== 1 || filePath !== logPaths.defaultLogFile) {
            return;
          }
          rotated = true;
          await fs.rename(`${logPaths.defaultLogFile}.1`, `${logPaths.defaultLogFile}.2`);
          await fs.rename(logPaths.defaultLogFile, `${logPaths.defaultLogFile}.1`);
          await fs.writeFile(logPaths.defaultLogFile, lineFor(4), { mode: 0o600 });
        },
      });
      assert.equal(rotated, true);
      assert.equal(rotatedRead.unstable, undefined);
      assert.deepEqual(
        rotatedRead.entries.map((entry) => entry.meta.port).sort((a, b) => a - b),
        [1, 2, 3, 4],
      );

      // A same-inode append during the read is stable and is picked up by the next read.
      await fs.writeFile(logPaths.defaultLogFile, lineFor(5), { mode: 0o600 });
      for (const name of [".1", ".2"]) {
        await fs.unlink(`${logPaths.defaultLogFile}${name}`).catch(() => {});
      }
      const appendedRead = await readLogEntries({
        ...options,
        afterFileRead: async ({ filePath, attempt }) => {
          if (attempt === 1 && filePath === logPaths.defaultLogFile) {
            await fs.appendFile(logPaths.defaultLogFile, lineFor(6), "utf8");
          }
        },
      });
      assert.equal(appendedRead.unstable, undefined);
      assert.deepEqual(appendedRead.entries.map((entry) => entry.meta.port), [5]);

      // An in-place shrink/truncate is unstable; the bounded retry returns the empty post-truncate snapshot.
      await fs.writeFile(logPaths.defaultLogFile, lineFor(7) + lineFor(8), { mode: 0o600 });
      const shrunkRead = await readLogEntries({
        ...options,
        afterFileRead: async ({ filePath, attempt }) => {
          if (attempt === 1 && filePath === logPaths.defaultLogFile) {
            await fs.writeFile(logPaths.defaultLogFile, "", { mode: 0o600 });
          }
        },
      });
      assert.equal(shrunkRead.unstable, undefined);
      assert.deepEqual(shrunkRead.entries, []);

      // Continuous rotation exhausts the retry budget and reports an explicit unstable empty read.
      await fs.writeFile(logPaths.defaultLogFile, lineFor(9), { mode: 0o600 });
      let rotationAttempts = 0;
      const exhaustedRead = await readLogEntries({
        ...options,
        afterFileRead: async ({ filePath }) => {
          if (filePath !== logPaths.defaultLogFile) {
            return;
          }
          rotationAttempts += 1;
          await fs.rename(logPaths.defaultLogFile, `${logPaths.defaultLogFile}.1`);
          await fs.writeFile(logPaths.defaultLogFile, lineFor(10 + rotationAttempts), { mode: 0o600 });
        },
      });
      assert.equal(rotationAttempts, 3);
      assert.equal(exhaustedRead.unstable, true);
      assert.deepEqual(exhaustedRead.entries, []);
      assert.equal(exhaustedRead.truncated, true);

      // An archive pruned between candidate enumeration and its read retries cleanly.
      await fs.rm(`${logPaths.defaultLogFile}.1`, { force: true });
      await fs.writeFile(logPaths.defaultLogFile, lineFor(20), { mode: 0o600 });
      await fs.writeFile(`${logPaths.defaultLogFile}.1`, lineFor(21), { mode: 0o600 });
      const prunedRead = await readLogEntries({
        ...options,
        afterFileRead: async ({ filePath, attempt }) => {
          if (attempt === 1 && filePath === logPaths.defaultLogFile) {
            await fs.unlink(`${logPaths.defaultLogFile}.1`);
          }
        },
      });
      assert.equal(prunedRead.unstable, undefined);
      assert.deepEqual(prunedRead.entries.map((entry) => entry.meta.port), [20]);

      // An active file that appears after enumeration invalidates the snapshot and retries.
      await fs.rm(logPaths.defaultLogFile, { force: true });
      await fs.writeFile(`${logPaths.defaultLogFile}.1`, lineFor(30), { mode: 0o600 });
      const appearedRead = await readLogEntries({
        ...options,
        afterFileRead: async ({ filePath, attempt }) => {
          if (attempt === 1 && filePath === `${logPaths.defaultLogFile}.1`) {
            await fs.writeFile(logPaths.defaultLogFile, lineFor(31), { mode: 0o600 });
          }
        },
      });
      assert.equal(appearedRead.unstable, undefined);
      assert.deepEqual(appearedRead.entries.map((entry) => entry.meta.port).sort((a, b) => a - b), [30, 31]);

      // An archive changed or removed after it was read invalidates the snapshot and retries.
      await fs.writeFile(logPaths.defaultLogFile, lineFor(40), { mode: 0o600 });
      await fs.writeFile(`${logPaths.defaultLogFile}.1`, lineFor(41), { mode: 0o600 });
      const archiveChangedRead = await readLogEntries({
        ...options,
        afterFileRead: async ({ filePath, attempt }) => {
          if (attempt === 1 && filePath === `${logPaths.defaultLogFile}.1`) {
            await fs.appendFile(`${logPaths.defaultLogFile}.1`, lineFor(42), "utf8");
          }
        },
      });
      assert.equal(archiveChangedRead.unstable, undefined);
      assert.deepEqual(
        archiveChangedRead.entries.map((entry) => entry.meta.port).sort((a, b) => a - b),
        [40, 41, 42],
      );
    });
  });

  it("supports optional httpStatus and allowlisted stage on failure logs with backward-compatible reads", async () => {
    for (const code of [
      "GITHUB_CONFLICT",
      "GITHUB_FORBIDDEN",
      "GITHUB_UNSUPPORTED_SCHEMA",
      "GITHUB_DEVICE_MISMATCH",
      "GITHUB_MONTH_MISMATCH",
      "GITHUB_HASH_MISMATCH",
      "GITHUB_REPO_NOT_CONFIGURED",
      "GITHUB_TOKEN_MISSING",
      "MISSING_FETCH",
      "INVALID_DEVICE_ID",
      "PATH_OUT_OF_SCOPE",
      "INVALID_MONTH",
      "GITHUB_INVALID_PREFIX_TARGET",
    ]) {
      assert.equal(ALLOWED_ERROR_CODES.has(code), true, `Expected ALLOWED_ERROR_CODES to include ${code}`);
    }

    // Parse entries WITH httpStatus and stage on push.failed, pull.failed, pull.device_failed
    const withDiag = parseAndValidateLogEntry(JSON.stringify({
      ts: "2026-12-06T00:00:00.000Z",
      level: "error",
      pid: 42,
      component: "sync",
      event: "push.failed",
      msg: "forged",
      meta: { code: "GITHUB_CONFLICT", durationMs: 15, httpStatus: 409, stage: "update_ref" },
    }));
    assert.deepEqual(withDiag.meta, {
      code: "GITHUB_CONFLICT",
      durationMs: 15,
      httpStatus: 409,
      stage: "update_ref",
    });

    const pullDiag = parseAndValidateLogEntry(JSON.stringify({
      ts: "2026-12-06T00:00:00.000Z",
      level: "error",
      pid: 42,
      component: "sync",
      event: "pull.failed",
      msg: "x",
      meta: { code: "GITHUB_FORBIDDEN", durationMs: 33, httpStatus: 403, stage: "get_tree" },
    }));
    assert.deepEqual(pullDiag.meta, {
      code: "GITHUB_FORBIDDEN",
      durationMs: 33,
      httpStatus: 403,
      stage: "get_tree",
    });

    const devDiag = parseAndValidateLogEntry(JSON.stringify({
      ts: "2026-12-06T00:00:00.000Z",
      level: "warn",
      pid: 42,
      component: "sync",
      event: "pull.device_failed",
      msg: "x",
      meta: { deviceId: "aaaaaaaaaaaaaaaa", code: "GITHUB_HTTP_ERROR", httpStatus: 502, stage: "fetch_month" },
    }));
    assert.deepEqual(devDiag.meta, {
      deviceId: "aaaaaaaaaaaaaaaa",
      code: "GITHUB_HTTP_ERROR",
      httpStatus: 502,
      stage: "fetch_month",
    });

    // Backward-compatible reads when httpStatus/stage are absent or explicitly null
    const legacyPull = parseAndValidateLogEntry(JSON.stringify({
      ts: "2026-12-06T00:00:00.000Z",
      level: "error",
      pid: 42,
      component: "sync",
      event: "pull.failed",
      msg: "x",
      meta: { code: "GITHUB_TIMEOUT", durationMs: 10 },
    }));
    assert.deepEqual(legacyPull.meta, { code: "GITHUB_TIMEOUT", durationMs: 10 });

    const nullOpt = parseAndValidateLogEntry(JSON.stringify({
      ts: "2026-12-06T00:00:00.000Z",
      level: "error",
      pid: 42,
      component: "sync",
      event: "push.failed",
      msg: "x",
      meta: { code: "GITHUB_TIMEOUT", durationMs: 10, httpStatus: null, stage: null },
    }));
    assert.deepEqual(nullOpt.meta, { code: "GITHUB_TIMEOUT", durationMs: 10 });

    // Allowlist rejection on disk for unknown stage or invalid httpStatus
    for (const badDiag of [
      { code: "GITHUB_HTTP_ERROR", durationMs: 1, stage: "evil_unknown_stage" },
      { code: "GITHUB_HTTP_ERROR", durationMs: 1, stage: 123 },
      { code: "GITHUB_HTTP_ERROR", durationMs: 1, httpStatus: 99 },
      { code: "GITHUB_HTTP_ERROR", durationMs: 1, httpStatus: 600 },
      { code: "GITHUB_HTTP_ERROR", durationMs: 1, httpStatus: -1 },
      { code: "GITHUB_HTTP_ERROR", durationMs: 1, httpStatus: "500" },
    ]) {
      assert.equal(
        parseAndValidateLogEntry(JSON.stringify({
          ts: "2026-12-06T00:00:00.000Z",
          level: "error",
          pid: 42,
          component: "sync",
          event: "push.failed",
          msg: "x",
          meta: badDiag,
        })),
        null,
      );
    }

    await withTempDir(async (dir) => {
      const homeDir = path.join(dir, "home");
      const magpieDir = path.join(homeDir, ".config", "magpie");
      const dataDir = path.join(dir, "data");
      await fs.mkdir(magpieDir, { recursive: true, mode: 0o700 });
      await fs.mkdir(dataDir, { recursive: true, mode: 0o700 });
      await saveConfig(dataDir, { logLevel: "error", logMaxSizeMb: 1, logMaxFiles: 3 });

      const logger = createLogger({ dataDir, magpieConfigDir: magpieDir, env: {}, homeDir });
      // Valid optional fields preserved
      logger.error("push.failed", { code: "GITHUB_CONFLICT", durationMs: 11, httpStatus: 409, stage: "update_ref" });
      // Unknown stage sanitized/redacted; non-HTTP status omitted; null omitted
      logger.error("pull.failed", { code: "GITHUB_HTTP_ERROR", durationMs: 22, httpStatus: 0, stage: "https://user:secret@evil/stage" });
      logger.error("push.failed", { code: "GITHUB_TIMEOUT", durationMs: 33, httpStatus: 999, stage: null });
      await logger.flush();

      // Mix in an older on-disk line lacking httpStatus and stage
      const logFile = getConfigPaths(dataDir).defaultLogFile;
      await fs.appendFile(logFile, `${JSON.stringify({
        ts: "2026-12-06T00:00:00.000Z",
        level: "error",
        pid: 99,
        component: "sync",
        event: "pull.failed",
        msg: "old",
        meta: { code: "REMOTE_LIST_FAILED", durationMs: 44 },
      })}\n`);

      const read = await readLogEntries({ dataDir, magpieConfigDir: magpieDir, env: {}, homeDir });
      assert.equal(read.entries.length, 4);
      assert.deepEqual(read.entries[0].meta, {
        code: "GITHUB_CONFLICT",
        durationMs: 11,
        httpStatus: 409,
        stage: "update_ref",
      });
      assert.deepEqual(read.entries[1].meta, {
        code: "GITHUB_HTTP_ERROR",
        durationMs: 22,
        stage: "unknown",
      });
      assert.deepEqual(read.entries[2].meta, {
        code: "GITHUB_TIMEOUT",
        durationMs: 33,
      });
      assert.deepEqual(read.entries[3].meta, {
        code: "REMOTE_LIST_FAILED",
        durationMs: 44,
      });
    });
  });
});
