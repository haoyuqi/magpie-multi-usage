import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { Readable } from "node:stream";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { buildDeviceManifest, buildMonthlySnapshot, normalizeFeedRow } from "../src/aggregator.mjs";
import {
  getConfigPaths,
  loadConfig,
  saveConfig,
  saveGitHubToken,
} from "../src/config.mjs";
import { CliError, findFollowDeltaStart, parseCliArgs, runCli, sanitizeCliOutput } from "../src/cli.mjs";
import { createFakeGitHubServer } from "./helpers/fake-github.mjs";
import { makeTempDir } from "./helpers/temp-dir.mjs";
import { buildConfigScopeKey } from "../src/sync-engine.mjs";

const execFileAsync = promisify(execFile);
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BIN_PATH = path.join(REPO_ROOT, "bin", "cli.mjs");

async function withTempDir(fn) {
  const dir = await makeTempDir("magpie-multi-usage-cli-");
  try {
    return await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

function createBufferStream({ isTTY = false } = {}) {
  let text = "";
  return {
    isTTY,
    write(chunk) {
      text += String(chunk);
      return true;
    },
    read() {
      return text;
    },
  };
}

async function runCaptured(argv, deps = {}) {
  const stdout = createBufferStream({ isTTY: Boolean(deps.isTTY) });
  const stderr = createBufferStream({ isTTY: Boolean(deps.isTTY) });
  const exitCode = await runCli(argv, {
    env: {},
    now: () => Date.parse("2026-12-06T00:00:00Z"),
    ...deps,
    stdout,
    stderr,
  });
  return {
    exitCode,
    stdout: stdout.read(),
    stderr: stderr.read(),
  };
}

async function seedStandardEnv(rootDir, { withToken = true, withMagpieId = "aaaaaaaaaaaaaaaa" } = {}) {
  const homeDir = path.join(rootDir, "home");
  const dataDir = path.join(rootDir, "data");
  const magpieDir = path.join(rootDir, "magpie");
  await fs.mkdir(homeDir, { recursive: true, mode: 0o700 });
  await fs.mkdir(dataDir, { recursive: true, mode: 0o700 });
  await fs.mkdir(magpieDir, { recursive: true, mode: 0o700 });

  if (withMagpieId) {
    await fs.writeFile(
      path.join(magpieDir, "usage-computer.json"),
      JSON.stringify({ id: withMagpieId, name: "CLI Workstation" }),
      { mode: 0o600 },
    );
  }
  await saveConfig(dataDir, {
    repo: "owner/usage-relay",
    branch: "main",
    prefix: "devices",
    pushEnabled: true,
    pushIntervalSec: 300,
    autoSyncIntervalMin: 3,
  });
  if (withToken) {
    await saveGitHubToken(dataDir, "github_pat_cli_test_secret_9876");
  }
  return { homeDir, dataDir, magpieDir };
}

describe("CLI utilities and argument parsing", () => {
  it("sanitizes explicit secrets, PATs, auth headers, and URL credentials without leaking", () => {
    assert.equal(sanitizeCliOutput(null), "");
    const raw = [
      "Authorization: Bearer super_secret_jwt_value",
      "Proxy-Authorization=Basic dXNlcjpwYXNz",
      "X-Multi-Usage-Token: local_session_tok",
      "ghp_abcdefghijklmnopqrstuvwxyz1234",
      "github_pat_11AAAAA_0123456789abcdef",
      "Bearer shorttok token=kvsecret999 token: colonsecret",
      "https://alice:hunter2@ghe.example.com/api/v3",
      "custom_secret_needle",
    ].join(" | ");
    const cleaned = sanitizeCliOutput(raw, ["", "  custom_secret_needle  ", null]);
    assert.equal(cleaned.includes("super_secret_jwt_value"), false);
    assert.equal(cleaned.includes("dXNlcjpwYXNz"), false);
    assert.equal(cleaned.includes("local_session_tok"), false);
    assert.equal(cleaned.includes("ghp_"), false);
    assert.equal(cleaned.includes("github_pat_"), false);
    assert.equal(cleaned.includes("shorttok"), false);
    assert.equal(cleaned.includes("kvsecret999"), false);
    assert.equal(cleaned.includes("colonsecret"), false);
    assert.equal(cleaned.includes("hunter2"), false);
    assert.equal(cleaned.includes("custom_secret_needle"), false);
  });

  it("parses valid commands and rejects unknown commands, options, and --version combos without echoing values", () => {
    const parsed = parseCliArgs(["--json", "summary", "30d", "--breakdown", "models"]);
    assert.equal(parsed.command, "summary");
    assert.deepEqual(parsed.positionals, ["30d"]);
    assert.equal(parsed.flags.json, true);
    assert.equal(parsed.flags.breakdown, "models");

    assert.throws(() => parseCliArgs(["--unknown-flag"]), (err) => (
      err instanceof CliError && err.exitCode === 2 && err.code === "INVALID_ARGUMENTS"
    ));
    assert.throws(() => parseCliArgs(["--version", "status"]), (err) => (
      err instanceof CliError && err.exitCode === 2 && err.code === "INVALID_ARGUMENTS"
    ));
    assert.throws(() => parseCliArgs(["ghp_secretUnknownCmd123"]), (err) => (
      err instanceof CliError
      && err.exitCode === 2
      && err.code === "UNKNOWN_COMMAND"
      && !err.message.includes("ghp_secretUnknownCmd123")
    ));
    assert.throws(() => parseCliArgs(["status", "--strict"]), (err) => (
      err instanceof CliError && err.exitCode === 2 && err.code === "INVALID_OPTION"
    ));
    assert.throws(() => parseCliArgs(["--strict"]), (err) => (
      err instanceof CliError && err.exitCode === 2 && err.code === "INVALID_OPTION"
    ));
  });

  it("anchors follow deltas across equal, truncated, and missing overlaps", () => {
    assert.equal(findFollowDeltaStart([], ["a"]), 0);
    assert.equal(findFollowDeltaStart(["a", "b"], ["a", "b", "c"]), 2);
    assert.equal(findFollowDeltaStart(["x", "a", "b"], ["a", "b", "c"]), 2);
    assert.equal(findFollowDeltaStart(["a", "b", "c"], ["x", "b", "c", "d"]), 3);
    assert.equal(findFollowDeltaStart(["a", "b"], ["c", "a", "b"]), 3);
    assert.equal(findFollowDeltaStart(["a", "b", "c"], ["z", "a", "b", "c", "x", "b"]), 4);
    assert.equal(findFollowDeltaStart(["a"], ["b"]), 0);
  });

  it("prints help and real package.json version cleanly across text and JSON modes", async () => {
    const helpTop = await runCaptured([]);
    assert.equal(helpTop.exitCode, 0);
    assert.ok(helpTop.stdout.includes("Commands:"));

    const helpSync = await runCaptured(["sync", "--help"]);
    assert.equal(helpSync.exitCode, 0);
    assert.ok(helpSync.stdout.includes("magpie-multi-usage sync"));

    const verText = await runCaptured(["--version"]);
    assert.equal(verText.exitCode, 0);
    assert.match(verText.stdout.trim(), /^magpie-multi-usage v\d+\.\d+\.\d+/);

    const verJson = await runCaptured(["-v", "--json"]);
    assert.equal(verJson.exitCode, 0);
    assert.equal(JSON.parse(verJson.stdout).ok, true);
    assert.ok(JSON.parse(verJson.stdout).version);
  });

  it("executes bin/cli.mjs as a standalone ESM CLI process", async () => {
    await withTempDir(async (dir) => {
      const { stdout, stderr } = await execFileAsync(process.execPath, [BIN_PATH, "--version"], {
        env: { ...process.env, HOME: dir },
      });
      assert.match(stdout.trim(), /^magpie-multi-usage v\d+\.\d+\.\d+/);
      assert.equal(stderr, "");
    });
  });

  it("refuses commands whose --data-dir sits inside Magpie config directory", async () => {
    await withTempDir(async (dir) => {
      const homeDir = path.join(dir, "home");
      const magpieDir = path.join(dir, "magpie");
      await fs.mkdir(homeDir, { recursive: true, mode: 0o700 });
      await fs.mkdir(magpieDir, { recursive: true, mode: 0o700 });

      const res = await runCaptured(
        ["--data-dir", path.join(magpieDir, "inside"), "--magpie-config-dir", magpieDir, "--json", "status"],
        { homeDir },
      );
      assert.equal(res.exitCode, 1);
      assert.equal(res.stderr, "");
      const payload = JSON.parse(res.stdout);
      assert.equal(payload.ok, false);
      assert.equal(payload.code, "DATA_DIR_INSIDE_MAGPIE");
    });
  });
});

describe("CLI subcommands: status and test", () => {
  it("keeps status read-only on uninitialized dirs and probes loopback health accurately", async () => {
    await withTempDir(async (dir) => {
      const homeDir = path.join(dir, "home");
      const dataDir = path.join(dir, "absent-data");
      const magpieDir = path.join(dir, "magpie");
      await fs.mkdir(homeDir, { recursive: true, mode: 0o700 });
      await fs.mkdir(magpieDir, { recursive: true, mode: 0o700 });

      const uninit = await runCaptured(
        ["--data-dir", dataDir, "--magpie-config-dir", magpieDir, "--json", "status"],
        {
          homeDir,
          fetchImpl: async () => {
            throw new Error("ECONNREFUSED");
          },
        },
      );
      assert.equal(uninit.exitCode, 0);
      await assert.rejects(() => fs.stat(dataDir), { code: "ENOENT" });
      const parsed = JSON.parse(uninit.stdout);
      assert.equal(parsed.identity.source, "uninitialized");
      assert.equal(parsed.identity.deviceId, null);
      assert.equal(parsed.service.running, false);
      assert.equal(parsed.service.error, "Service not reachable.");

      await assert.doesNotReject(() => fs.mkdir(dataDir, { recursive: true, mode: 0o700 }));
      await fs.writeFile(
        path.join(magpieDir, "usage-computer.json"),
        JSON.stringify({ id: "bbbbbbbbbbbbbbbb", name: "Host B" }),
        { mode: 0o600 },
      );
      await saveConfig(dataDir, { port: 19991, repo: "owner/r" });
      await saveGitHubToken(dataDir, "github_pat_status_check_123456");
      await fs.writeFile(
        getConfigPaths(dataDir).stateFile,
        JSON.stringify({ fallbackDeviceId: "cccccccccccccccc" }),
        { mode: 0o600 },
      );

      const healthServer = http.createServer((req, res) => {
        res.setHeader("Content-Type", "application/json");
        if (req.url === "/api/health") {
          res.end(JSON.stringify({ ok: true, version: "0.4.0" }));
          return;
        }
        res.statusCode = 404;
        res.end("{}");
      });
      await new Promise((resolve) => healthServer.listen(0, "127.0.0.1", resolve));
      const { port } = healthServer.address();
      try {
        await saveConfig(dataDir, { port });
        const healthyJson = await runCaptured(
          ["--data-dir", dataDir, "--magpie-config-dir", magpieDir, "--json", "status"],
          { homeDir },
        );
        assert.equal(healthyJson.exitCode, 0);
        assert.equal(JSON.parse(healthyJson.stdout).service.version, "0.4.0");

        const legacyVersionJson = await runCaptured(
          ["--data-dir", dataDir, "--magpie-config-dir", magpieDir, "--json", "status"],
          {
            homeDir,
            fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ ok: true, pluginVersion: "0.3.9" }) }),
          },
        );
        assert.equal(JSON.parse(legacyVersionJson.stdout).service.version, "0.3.9");

        const unversionedJson = await runCaptured(
          ["--data-dir", dataDir, "--magpie-config-dir", magpieDir, "--json", "status"],
          {
            homeDir,
            fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ ok: true }) }),
          },
        );
        assert.equal(JSON.parse(unversionedJson.stdout).service.version, null);

        const human = await runCaptured(
          ["--data-dir", dataDir, "--magpie-config-dir", magpieDir, "--no-color", "status"],
          { homeDir, isTTY: true },
        );
        assert.equal(human.exitCode, 0);
        assert.ok(human.stdout.includes("Identity split: YES"));
        assert.ok(human.stdout.includes(`running on port ${port} (v0.4.0)`));

        // Exercise status without --magpie-config-dir, without repo/token, and with pushedTargets split check.
        const defaultMagpie = path.join(homeDir, ".config", "magpie");
        await fs.mkdir(defaultMagpie, { recursive: true, mode: 0o700 });
        await saveConfig(dataDir, { repo: "" });
        await runCaptured(["--data-dir", dataDir, "config", "clear-token"], { homeDir });
        await fs.writeFile(
          getConfigPaths(dataDir).stateFile,
          JSON.stringify({}),
          { mode: 0o600 },
        );
        const noMismatch = await runCaptured(["--data-dir", dataDir, "status"], {
          homeDir,
          fetchImpl: async () => {
            throw new Error("offline");
          },
        });
        assert.equal(noMismatch.exitCode, 0);
        assert.ok(noMismatch.stdout.includes("Repository:     (not configured)"));
        assert.ok(noMismatch.stdout.includes("GitHub token:   not configured"));
        assert.ok(noMismatch.stdout.includes("Identity split: no"));

        // Status via MAGPIE_MULTI_USAGE_DATA_DIR (omitting --data-dir), 200 {ok:false}, pushedTargets split, pinned identity, and version override
        const pushedSplitStatus = await runCaptured(
          ["--json", "status"],
          {
            homeDir,
            env: { MAGPIE_MULTI_USAGE_DATA_DIR: dataDir },
            version: "0.4.0-test",
            createSyncEngineImpl: () => ({
              inspectState: async () => ({
                identity: { deviceId: "1111111111111111", source: "magpie" },
                activeTargetKey: "k1",
                state: { pushedTargets: { k1: { deviceId: "2222222222222222" } } },
                summary: { sync: {} },
              }),
            }),
            fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ ok: false }) }),
          },
        );
        const splitParsed = JSON.parse(pushedSplitStatus.stdout);
        assert.equal(splitParsed.identityMismatch, true);
        assert.equal(splitParsed.pushedDeviceId, "2222222222222222");
        assert.equal(splitParsed.service.error, "HTTP 200");

        const pinnedStatus = await runCaptured(
          ["--data-dir", dataDir, "--magpie-config-dir", magpieDir, "status"],
          {
            homeDir,
            createSyncEngineImpl: () => ({
              inspectState: async () => ({
                identity: {
                  deviceId: "cccccccccccccccc",
                  source: "pinned",
                  pinned: true,
                  resolvedDeviceId: "bbbbbbbbbbbbbbbb",
                  resolvedSource: "magpie",
                },
                activeTargetKey: "k1",
                state: { pushedTargets: { k1: { deviceId: "cccccccccccccccc" } } },
                summary: { sync: {} },
              }),
            }),
            fetchImpl: async () => {
              throw new Error("offline");
            },
          },
        );
        assert.equal(pinnedStatus.exitCode, 0);
        assert.ok(pinnedStatus.stdout.includes("(pinned, magpie=bbbbbbbbbbbbbbbb)"));
        assert.ok(pinnedStatus.stdout.includes("Identity split: YES"));

        const timeoutRes = await runCaptured(
          ["--data-dir", dataDir, "--magpie-config-dir", magpieDir, "--json", "status"],
          {
            homeDir,
            probeTimeoutMs: 5,
            fetchImpl: async (_url, { signal }) => new Promise((_, reject) => {
              signal.addEventListener("abort", () => {
                const err = new Error("aborted");
                err.name = "AbortError";
                reject(err);
              });
            }),
          },
        );
        assert.equal(JSON.parse(timeoutRes.stdout).service.error, "Timed out probing service health.");

        const http500Res = await runCaptured(
          ["--data-dir", dataDir, "--magpie-config-dir", magpieDir, "--json", "status"],
          {
            homeDir,
            fetchImpl: async () => ({ ok: false, status: 500, json: async () => ({ ok: false }) }),
          },
        );
        assert.equal(JSON.parse(http500Res.stdout).service.error, "HTTP 500");
      } finally {
        await new Promise((resolve) => healthServer.close(resolve));
      }

      const badPos = await runCaptured(
        ["--data-dir", dataDir, "--magpie-config-dir", magpieDir, "status", "extra"],
        { homeDir },
      );
      assert.equal(badPos.exitCode, 2);
    });
  });

  it("suppresses false-positive identityMismatch when aligned to Magpie ID and stale fallback is absent remotely", async () => {
    await withTempDir(async (dir) => {
      const envSetup = await seedStandardEnv(dir, { withMagpieId: "aaaaaaaaaaaaaaaa" });
      const base = ["--data-dir", envSetup.dataDir, "--magpie-config-dir", envSetup.magpieDir];
      const scopeKey = buildConfigScopeKey({ repo: "owner/usage-relay", branch: "main", prefix: "devices" });
      const paths = getConfigPaths(envSetup.dataDir);
      const staleFallbackId = "cccccccccccccccc";
      const otherPeerId = "dddddddddddddddd";

      // Case 1: Active target already aligned to Magpie ID and stale fallback is NOT in remoteTargets -> no mismatch
      await fs.writeFile(
        paths.stateFile,
        JSON.stringify({
          fallbackDeviceId: staleFallbackId,
          scopeTargetMap: { [scopeKey]: "target1" },
          pushedTargets: { target1: { deviceId: "aaaaaaaaaaaaaaaa", revision: 1 } },
          remoteTargets: { target1: { authoritative: true, devices: { [otherPeerId]: { status: "ok" } } } },
        }),
        { mode: 0o600 },
      );
      const alignedStatus = await runCaptured([...base, "--json", "status"], {
        homeDir: envSetup.homeDir,
        fetchImpl: async () => {
          throw new Error("offline");
        },
      });
      assert.equal(alignedStatus.exitCode, 0);
      assert.equal(JSON.parse(alignedStatus.stdout).identityMismatch, false);

      const alignedAudit = await runCaptured([...base, "--json", "devices", "audit", "--fail-on-findings"], {
        homeDir: envSetup.homeDir,
      });
      assert.equal(alignedAudit.exitCode, 0);
      assert.equal(JSON.parse(alignedAudit.stdout).findings.length, 0);

      const alignedDoctor = await runCaptured([...base, "--json", "doctor"], {
        homeDir: envSetup.homeDir,
        fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ ok: true }) }),
      });
      assert.equal(alignedDoctor.exitCode, 0);
      assert.equal(JSON.parse(alignedDoctor.stdout).checks.find((c) => c.name === "identity").code, "OK");

      // Case 2: Stale fallback IS still present in cached remoteTargets -> genuine split risk remains flagged
      await fs.writeFile(
        paths.stateFile,
        JSON.stringify({
          fallbackDeviceId: staleFallbackId,
          scopeTargetMap: { [scopeKey]: "target1" },
          pushedTargets: { target1: { deviceId: "aaaaaaaaaaaaaaaa", revision: 1 } },
          remoteTargets: { target1: { authoritative: true, devices: { [staleFallbackId]: { status: "ok" } } } },
        }),
        { mode: 0o600 },
      );
      const orphanCachedStatus = await runCaptured([...base, "--json", "status"], {
        homeDir: envSetup.homeDir,
        fetchImpl: async () => {
          throw new Error("offline");
        },
      });
      assert.equal(JSON.parse(orphanCachedStatus.stdout).identityMismatch, true);

      const orphanCachedAudit = await runCaptured([...base, "--json", "devices", "audit", "--fail-on-findings"], {
        homeDir: envSetup.homeDir,
      });
      assert.equal(orphanCachedAudit.exitCode, 3);
      assert.equal(JSON.parse(orphanCachedAudit.stdout).findings[0].kind, "identity_mismatch");

      const orphanCachedDoctor = await runCaptured([...base, "--json", "doctor"], {
        homeDir: envSetup.homeDir,
        fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ ok: true }) }),
      });
      assert.equal(JSON.parse(orphanCachedDoctor.stdout).checks.find((c) => c.name === "identity").code, "IDENTITY_MISMATCH");

      // Case 3: Cached remoteTargets is clean, but `devices audit --fetch` discovers stale fallback remotely
      await fs.writeFile(
        paths.stateFile,
        JSON.stringify({
          fallbackDeviceId: staleFallbackId,
          scopeTargetMap: { [scopeKey]: "target1" },
          pushedTargets: { target1: { deviceId: "aaaaaaaaaaaaaaaa", revision: 1 } },
          remoteTargets: { target1: { authoritative: true, devices: {} } },
        }),
        { mode: 0o600 },
      );
      const orphanFetchedAudit = await runCaptured([...base, "--json", "devices", "audit", "--fetch", "--fail-on-findings"], {
        homeDir: envSetup.homeDir,
        createStoreImpl: () => ({
          listAuthoritativeDeviceIds: async () => ({
            deviceIds: ["aaaaaaaaaaaaaaaa", staleFallbackId],
            target: { repo: "owner/usage-relay", branch: "main", prefix: "devices" },
          }),
          fetchDeviceManifest: async () => ({ status: "missing" }),
        }),
      });
      assert.equal(orphanFetchedAudit.exitCode, 3);
      assert.equal(JSON.parse(orphanFetchedAudit.stdout).findings[0].kind, "identity_mismatch");

      // Case 4: Unpushed target still reports mismatch when fallback differs from Magpie ID
      await fs.writeFile(
        paths.stateFile,
        JSON.stringify({
          fallbackDeviceId: staleFallbackId,
          scopeTargetMap: { [scopeKey]: "target1" },
          remoteTargets: { target1: { authoritative: true, devices: {} } },
        }),
        { mode: 0o600 },
      );
      const unpushedStatus = await runCaptured([...base, "--json", "status"], {
        homeDir: envSetup.homeDir,
        fetchImpl: async () => {
          throw new Error("offline");
        },
      });
      assert.equal(JSON.parse(unpushedStatus.stdout).identityMismatch, true);
    });
  });

  it("tests GitHub relay connectivity read-only without mutating state.json and enforces --require-write", async () => {
    await withTempDir(async (dir) => {
      const envSetup = await seedStandardEnv(dir, { withToken: false });
      const fakeGitHub = createFakeGitHubServer({
        repos: {
          "owner/usage-relay": { private: true, empty: true, canPush: true },
          "owner/readonly-relay": { private: true, branchExists: true, defaultBranch: "main", canPush: false },
        },
        expectedToken: "github_pat_stdin_only_8888",
      });
      const apiBase = await fakeGitHub.listen();
      try {
        const resWriteOk = await runCaptured(
          [
            "--data-dir", envSetup.dataDir,
            "--magpie-config-dir", envSetup.magpieDir,
            "--json",
            "test",
            "--repo", "owner/usage-relay",
            "--branch", "main",
            "--prefix", "devices",
            "--token-stdin",
            "--require-write",
          ],
          {
            homeDir: envSetup.homeDir,
            env: { MAGPIE_MULTI_USAGE_GITHUB_API_BASE: apiBase },
            stdin: Readable.from(["github_pat_stdin_only_8888\n"]),
            isStdinTTY: false,
          },
        );
        assert.equal(resWriteOk.exitCode, 0);
        assert.equal(JSON.parse(resWriteOk.stdout).canPush, true);
        await assert.rejects(() => fs.stat(getConfigPaths(envSetup.dataDir).stateFile), { code: "ENOENT" });

        const resWriteMissing = await runCaptured(
          [
            "--data-dir", envSetup.dataDir,
            "--magpie-config-dir", envSetup.magpieDir,
            "test",
            "--repo", "owner/readonly-relay",
            "--branch", "main",
            "--token-stdin",
            "--require-write",
          ],
          {
            homeDir: envSetup.homeDir,
            env: { MAGPIE_MULTI_USAGE_GITHUB_API_BASE: apiBase },
            stdin: Readable.from(["github_pat_stdin_only_8888\r\n"]),
            isStdinTTY: false,
          },
        );
        assert.equal(resWriteMissing.exitCode, 1);
        assert.equal(resWriteMissing.stdout, "");
        assert.ok(resWriteMissing.stderr.includes("--require-write"));

        const badCred = await runCaptured(
          [
            "--data-dir", envSetup.dataDir,
            "--magpie-config-dir", envSetup.magpieDir,
            "--json",
            "test",
            "--token-stdin",
          ],
          {
            homeDir: envSetup.homeDir,
            env: { MAGPIE_MULTI_USAGE_GITHUB_API_BASE: apiBase },
            stdin: Readable.from(["github_pat_wrong_secret_0000\n"]),
            isStdinTTY: false,
          },
        );
        assert.equal(badCred.exitCode, 1);
        assert.equal(badCred.stdout.includes("github_pat_wrong_secret_0000"), false);

        const humanFail = await runCaptured(
          ["--data-dir", envSetup.dataDir, "--magpie-config-dir", envSetup.magpieDir, "test", "--token-stdin"],
          {
            homeDir: envSetup.homeDir,
            env: { MAGPIE_MULTI_USAGE_GITHUB_API_BASE: apiBase },
            stdin: Readable.from(["github_pat_wrong_secret_0000\n"]),
            isStdinTTY: false,
          },
        );
        assert.equal(humanFail.exitCode, 1);
        assert.equal(humanFail.stderr.includes("github_pat_wrong_secret_0000"), false);

        const badPos = await runCaptured(
          ["--data-dir", envSetup.dataDir, "--magpie-config-dir", envSetup.magpieDir, "test", "extra"],
          { homeDir: envSetup.homeDir },
        );
        assert.equal(badPos.exitCode, 2);
      } finally {
        await fakeGitHub.close();
      }
    });
  });
});

describe("CLI subcommands: sync and summary", () => {
  it("validates sync flags, enforces mutually exclusive modes, and routes SyncEngine phases accurately", async () => {
    await withTempDir(async (dir) => {
      const envSetup = await seedStandardEnv(dir);
      const calls = [];
      let fakeResponses = {
        ingest: { ok: true, rowsIngested: 4 },
        push: { ok: true, pushed: true, revision: 2 },
        pull: { ok: true, updatedDevices: 1 },
        refresh: { local: { ok: true }, push: { ok: true }, pull: { ok: true }, summary: {} },
      };

      const makeStubEngine = () => ({
        async ingestLocal() {
          calls.push("ingestLocal");
          return fakeResponses.ingest;
        },
        async pushLocal(opts) {
          calls.push(["pushLocal", opts]);
          return fakeResponses.push;
        },
        async pullRemote(opts) {
          calls.push(["pullRemote", opts || {}]);
          return fakeResponses.pull;
        },
        async refresh(opts) {
          calls.push(["refresh", opts]);
          return fakeResponses.refresh;
        },
      });

      const base = ["--data-dir", envSetup.dataDir, "--magpie-config-dir", envSetup.magpieDir];
      for (const badArgs of [
        ["sync", "extra"],
        ["sync", "--local-only", "--push-only"],
        ["sync", "--local-only", "--if-stale"],
        ["sync", "--local-only", "--force"],
        ["sync", "--push-only", "--if-stale"],
        ["sync", "--pull-only", "--force"],
      ]) {
        const res = await runCaptured([...base, ...badArgs], { homeDir: envSetup.homeDir, createSyncEngineImpl: makeStubEngine });
        assert.equal(res.exitCode, 2, `expected exit 2 for ${badArgs.join(" ")}`);
      }

      const localOk = await runCaptured([...base, "sync", "--local-only"], { homeDir: envSetup.homeDir, createSyncEngineImpl: makeStubEngine });
      assert.equal(localOk.exitCode, 0);
      assert.ok(localOk.stdout.includes("+4 rows"));

      fakeResponses.ingest = { ok: true };
      const localBareOk = await runCaptured([...base, "sync", "--local-only"], { homeDir: envSetup.homeDir, createSyncEngineImpl: makeStubEngine });
      assert.equal(localBareOk.exitCode, 0);
      assert.ok(localBareOk.stdout.includes("+0 rows"));

      fakeResponses.ingest = { ok: false, code: "GW_DOWN", error: "gateway unavailable" };
      const localFail = await runCaptured([...base, "sync", "--local-only"], { homeDir: envSetup.homeDir, createSyncEngineImpl: makeStubEngine });
      assert.equal(localFail.exitCode, 1);
      assert.equal(localFail.stdout, "");
      assert.ok(localFail.stderr.includes("gateway unavailable"));

      fakeResponses.ingest = { ok: false };
      const localBareFail = await runCaptured([...base, "sync", "--local-only"], { homeDir: envSetup.homeDir, createSyncEngineImpl: makeStubEngine });
      assert.equal(localBareFail.exitCode, 1);

      const pushAborted = await runCaptured([...base, "--json", "sync", "--push-only"], { homeDir: envSetup.homeDir, createSyncEngineImpl: makeStubEngine });
      assert.equal(pushAborted.exitCode, 1);
      assert.equal(JSON.parse(pushAborted.stdout).code, "LOCAL_INGEST_FAILED");
      assert.equal(pushAborted.stderr, "");

      fakeResponses.ingest = { ok: true, rowsIngested: 0 };
      const pushOk = await runCaptured([...base, "sync", "--push-only", "--force"], { homeDir: envSetup.homeDir, createSyncEngineImpl: makeStubEngine });
      assert.equal(pushOk.exitCode, 0);
      assert.deepEqual(calls.pop(), ["pushLocal", { force: true, skipIngest: true }]);

      fakeResponses.push = { ok: true, pushed: false };
      const pushUpToDate = await runCaptured([...base, "sync", "--push-only"], { homeDir: envSetup.homeDir, createSyncEngineImpl: makeStubEngine });
      assert.equal(pushUpToDate.exitCode, 0);
      assert.ok(pushUpToDate.stdout.includes("up_to_date"));

      fakeResponses.push = { ok: false, error: "push denied" };
      const pushFail = await runCaptured([...base, "sync", "--push-only"], { homeDir: envSetup.homeDir, createSyncEngineImpl: makeStubEngine });
      assert.equal(pushFail.exitCode, 1);
      assert.ok(pushFail.stderr.includes("push denied"));

      // pull-only with corrupt state under --if-stale must fail closed
      const { stateFile } = getConfigPaths(envSetup.dataDir);
      await fs.rm(stateFile, { force: true });
      fakeResponses.pull = { ok: false };
      const pullAbsentFail = await runCaptured([...base, "sync", "--pull-only", "--if-stale"], {
        homeDir: envSetup.homeDir,
        createSyncEngineImpl: makeStubEngine,
      });
      assert.equal(pullAbsentFail.exitCode, 1);

      await fs.writeFile(stateFile, "{corrupt-state", { mode: 0o600 });
      const pullCorrupt = await runCaptured([...base, "--json", "sync", "--pull-only", "--if-stale"], {
        homeDir: envSetup.homeDir,
        createSyncEngineImpl: makeStubEngine,
      });
      assert.equal(pullCorrupt.exitCode, 1);
      assert.equal(JSON.parse(pullCorrupt.stdout).code, "PARSE_ERROR");

      // pull-only --if-stale skipped when fresh
      const freshTs = "2026-12-05T23:59:00Z";
      const scope = buildConfigScopeKey(await loadConfig(envSetup.dataDir));
      await fs.writeFile(stateFile, JSON.stringify({ pullActivityByScope: { [scope]: freshTs } }), { mode: 0o600 });
      calls.length = 0;
      const pullSkipped = await runCaptured([...base, "sync", "--pull-only", "--if-stale"], {
        homeDir: envSetup.homeDir,
        createSyncEngineImpl: makeStubEngine,
      });
      assert.equal(pullSkipped.exitCode, 0);
      assert.deepEqual(calls, []);
      assert.ok(pullSkipped.stdout.includes("Pull skipped"));

      // pull-only --if-stale due triggers automatic pull
      await fs.writeFile(stateFile, JSON.stringify({ lastPullAt: "2026-12-05T00:00:00Z" }), { mode: 0o600 });
      fakeResponses.pull = { ok: true, updatedDevices: 1 };
      const pullDue = await runCaptured([...base, "sync", "--pull-only", "--if-stale"], {
        homeDir: envSetup.homeDir,
        createSyncEngineImpl: makeStubEngine,
      });
      assert.equal(pullDue.exitCode, 0);
      assert.deepEqual(calls[0], ["pullRemote", { automatic: true, ifStale: true }]);

      fakeResponses.pull = { ok: true, skipped: true, reason: "fresh" };
      const pullRefreshedWhileWaiting = await runCaptured([...base, "sync", "--pull-only", "--if-stale"], {
        homeDir: envSetup.homeDir,
        createSyncEngineImpl: makeStubEngine,
      });
      assert.equal(pullRefreshedWhileWaiting.exitCode, 0);
      assert.match(pullRefreshedWhileWaiting.stdout, /Pull skipped \(fresh\)/);

      fakeResponses.pull = { ok: true, updatedDevices: 1 };
      const pullOk = await runCaptured([...base, "sync", "--pull-only"], {
        homeDir: envSetup.homeDir,
        createSyncEngineImpl: makeStubEngine,
      });
      assert.equal(pullOk.exitCode, 0);
      assert.ok(pullOk.stdout.includes("Pull complete."));

      fakeResponses.pull = { ok: false, error: "pull failed" };
      const pullErr = await runCaptured([...base, "sync", "--pull-only"], {
        homeDir: envSetup.homeDir,
        createSyncEngineImpl: makeStubEngine,
      });
      assert.equal(pullErr.exitCode, 1);
      assert.ok(pullErr.stderr.includes("pull failed"));

      fakeResponses.refresh = { local: { ok: true }, push: { ok: false }, pull: { ok: true }, summary: {} };
      const syncErr = await runCaptured([...base, "--json", "sync", "--if-stale", "--force"], {
        homeDir: envSetup.homeDir,
        createSyncEngineImpl: makeStubEngine,
      });
      assert.equal(syncErr.exitCode, 1);
      assert.equal(JSON.parse(syncErr.stdout).mode, "sync-if-stale");

      fakeResponses.refresh = { local: { ok: true }, push: { ok: true }, pull: { ok: true }, summary: {} };
      const syncOk = await runCaptured([...base, "sync"], {
        homeDir: envSetup.homeDir,
        createSyncEngineImpl: makeStubEngine,
      });
      assert.equal(syncOk.exitCode, 0);
      assert.ok(syncOk.stdout.includes("Sync completed successfully."));
    });
  });

  it("renders summary read-only by default, prints ANSI breakdowns on TTY, and fails closed on --local-sync ingest failure", async () => {
    await withTempDir(async (dir) => {
      const homeDir = path.join(dir, "home");
      const dataDir = path.join(dir, "ro-data");
      const magpieDir = path.join(dir, "magpie");
      await fs.mkdir(homeDir, { recursive: true, mode: 0o700 });
      await fs.mkdir(magpieDir, { recursive: true, mode: 0o700 });

      const base = ["--data-dir", dataDir, "--magpie-config-dir", magpieDir];
      for (const badArgs of [
        ["summary", "7d", "extra"],
        ["summary", "99d"],
        ["summary", "--breakdown", "invalid"],
      ]) {
        const bad = await runCaptured([...base, ...badArgs], { homeDir });
        assert.equal(bad.exitCode, 2);
      }

      const emptyRead = await runCaptured([...base, "--json", "summary", "today"], { homeDir });
      assert.equal(emptyRead.exitCode, 0);
      await assert.rejects(() => fs.stat(dataDir), { code: "ENOENT" });

      const defaultSummary = await runCaptured(
        [...base, "summary", "--breakdown", "agents"],
        {
          homeDir,
          createSyncEngineImpl: () => ({
            getSummary: async () => ({
              devices: [],
              totals: { calls: 0, errors: 0, totalTokens: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, cacheHitRatio: 0 },
              breakdowns: null,
              sync: {},
            }),
          }),
        },
      );
      assert.equal(defaultSummary.exitCode, 0);
      assert.ok(defaultSummary.stdout.includes("Usage Summary (7d)"));

      const sampleSummary = {
        devices: [{ deviceId: "dev1" }],
        totals: { calls: 3, errors: 0, totalTokens: 1500, input: 1000, output: 500, cacheRead: 0, cacheWrite: 0, cost: 0.25, cacheHitRatio: 0.5 },
        breakdowns: {
          models: [{ name: "claude-sonnet", totalTokens: 1500, calls: 3, cost: 0.25 }],
        },
        sync: {},
      };

      const ttySummary = await runCaptured(
        [...base, "summary", "all", "--breakdown", "models"],
        {
          homeDir,
          isTTY: true,
          createSyncEngineImpl: () => ({
            getSummary: async () => sampleSummary,
          }),
        },
      );
      assert.equal(ttySummary.exitCode, 0);
      assert.ok(ttySummary.stdout.includes("\u001b[1mUsage Summary (all)\u001b[0m"));
      assert.ok(ttySummary.stdout.includes("claude-sonnet"));

      // --local-sync failure serves error + lastGood in JSON, stderr in human mode
      const failJson = await runCaptured(
        [...base, "--json", "summary", "30d", "--local-sync"],
        {
          homeDir,
          createSyncEngineImpl: () => ({
            ingestLocal: async () => ({ ok: false, code: "GATEWAY_OFFLINE", error: "refused" }),
            getSummary: async () => sampleSummary,
          }),
        },
      );
      assert.equal(failJson.exitCode, 1);
      assert.equal(failJson.stderr, "");
      const parsedFail = JSON.parse(failJson.stdout);
      assert.equal(parsedFail.ok, false);
      assert.equal(parsedFail.summary.totals.calls, 3);

      const failHuman = await runCaptured(
        [...base, "summary", "7d", "--local-sync"],
        {
          homeDir,
          createSyncEngineImpl: () => ({
            ingestLocal: async () => ({ ok: false, error: "gw down" }),
            getSummary: async () => {
              throw new Error("no last good");
            },
          }),
        },
      );
      assert.equal(failHuman.exitCode, 1);
      assert.equal(failHuman.stdout, "");
      assert.ok(failHuman.stderr.includes("LOCAL_INGEST_FAILED"));

      const syncOk = await runCaptured(
        [...base, "--json", "summary", "7d", "--local-sync"],
        {
          homeDir,
          createSyncEngineImpl: () => ({
            ingestLocal: async () => ({ ok: true }),
            getSummary: async () => sampleSummary,
          }),
        },
      );
      assert.equal(syncOk.exitCode, 0);
    });
  });
});

describe("CLI subcommands: config, devices, and doctor", () => {
  it("sets only the requested override and preserves Magpie plugin defaults", async () => {
    await withTempDir(async (dir) => {
      const dataDir = path.join(dir, "data");
      const configFile = getConfigPaths(dataDir).configFile;
      const defaults = { repo: "owner/host-relay", pushEnabled: false, autoSyncIntervalMin: 0 };
      const base = ["--data-dir", dataDir, "--json", "config", "set"];

      const first = await runCaptured([...base, "logLevel", "info"], { homeDir: dir });
      assert.equal(first.exitCode, 0, first.stdout);
      assert.equal(JSON.parse(first.stdout).config.logLevel, "info");
      assert.deepEqual(JSON.parse(await fs.readFile(configFile, "utf8")), { logLevel: "info" });

      await fs.writeFile(configFile, JSON.stringify({ deviceName: "Existing", port: null, token: "dummy-value" }));
      const second = await runCaptured([...base, "logLevel", "INFO"], { homeDir: dir });
      assert.equal(second.exitCode, 0, second.stdout);
      assert.deepEqual(JSON.parse(await fs.readFile(configFile, "utf8")), {
        deviceName: "Existing",
        port: null,
        logLevel: "info",
      });
      const config = await loadConfig(dataDir, { defaults: { ...defaults, port: 8200 } });
      assert.equal(config.repo, defaults.repo);
      assert.equal(config.pushEnabled, defaults.pushEnabled);
      assert.equal(config.autoSyncIntervalMin, defaults.autoSyncIntervalMin);
      assert.equal(config.port, 8200);

      const explicit = await runCaptured([...base, "pushEnabled", "true"], { homeDir: dir });
      assert.equal(explicit.exitCode, 0, explicit.stdout);
      assert.equal((await loadConfig(dataDir, { defaults })).pushEnabled, true);
    });
  });

  it("leaves host log retention alone unless a retention limit is set explicitly", async () => {
    await withTempDir(async (dir) => {
      const { homeDir, dataDir, magpieDir } = await seedStandardEnv(dir, { withToken: false });
      const base = ["--data-dir", dataDir, "--magpie-config-dir", magpieDir, "--json", "config", "set"];
      const set = async (key, value) => {
        const result = await runCaptured([...base, key, value], { homeDir });
        assert.equal(result.exitCode, 0, result.stdout);
        return JSON.parse(result.stdout);
      };

      await set("logLevel", "debug");
      const logFile = getConfigPaths(dataDir).defaultLogFile;
      const archive = `${logFile}.4`;
      const nearHostLimit = Buffer.alloc(1024 * 1024 - 1, 97);
      const configFile = getConfigPaths(dataDir).configFile;
      await fs.writeFile(configFile, JSON.stringify({ logLevel: "debug" }), { mode: 0o600 });
      await fs.writeFile(logFile, nearHostLimit, { mode: 0o600 });
      assert.equal((await set("logLevel", "debug")).retentionApplied, undefined);
      assert.deepEqual(await fs.readFile(logFile), nearHostLimit);

      const activeContents = Buffer.alloc(3 * 1024 * 1024, 97);
      await fs.writeFile(logFile, activeContents, { mode: 0o600 });
      await fs.writeFile(archive, "existing archive\n", { mode: 0o600 });

      assert.equal((await set("logLevel", "debug")).retentionApplied, undefined);
      assert.deepEqual(await fs.readFile(logFile), activeContents);
      assert.equal(await fs.readFile(archive, "utf8"), "existing archive\n");

      assert.equal((await set("logMaxSizeMb", "1")).retentionApplied, true);
      assert.ok((await fs.stat(logFile)).size < 1024 * 1024);
      assert.equal(await fs.readFile(archive, "utf8"), "existing archive\n");

      await fs.writeFile(logFile, activeContents, { mode: 0o600 });
      assert.equal((await set("logMaxFiles", "3")).retentionApplied, true);
      await assert.rejects(() => fs.stat(archive), { code: "ENOENT" });
      assert.deepEqual(await fs.readFile(logFile), activeContents);
    });
  });

  it("manages config get/set and stdin-only token storage securely", async () => {
    await withTempDir(async (dir) => {
      const envSetup = await seedStandardEnv(dir, { withToken: false });
      const base = ["--data-dir", envSetup.dataDir, "--magpie-config-dir", envSetup.magpieDir];

      for (const badArgs of [
        ["config"],
        ["config", "unknown"],
        ["config", "get", "repo", "extra"],
        ["config", "get", "--stdin"],
        ["config", "get", "githubToken"],
        ["config", "set", "repo"],
        ["config", "set", "--stdin", "repo", "owner/a"],
        ["config", "set", "pushEnabled", "maybe"],
        ["config", "set", "port", "not-an-int"],
        ["config", "set", "githubToken", "ghp_bad"],
        ["config", "set-token"],
        ["config", "set-token", "--stdin", "raw_token_in_argv"],
        ["config", "clear-token", "extra"],
        ["config", "clear-token", "--stdin"],
      ]) {
        const res = await runCaptured([...base, ...badArgs], { homeDir: envSetup.homeDir });
        assert.equal(res.exitCode, 2, `expected exit 2 for ${badArgs.join(" ")}`);
      }

      // TTY stdin and >4096B stdin must exit 2
      const ttyErr = await runCaptured([...base, "config", "set-token", "--stdin"], {
        homeDir: envSetup.homeDir,
        stdin: Readable.from(["github_pat_tty_123456"]),
        isStdinTTY: true,
      });
      assert.equal(ttyErr.exitCode, 2);

      const largeErr = await runCaptured([...base, "config", "set-token", "--stdin"], {
        homeDir: envSetup.homeDir,
        stdin: Readable.from(["a".repeat(4097)]),
        isStdinTTY: false,
      });
      assert.equal(largeErr.exitCode, 2);

      const badTokErr = await runCaptured([...base, "config", "set-token", "--stdin"], {
        homeDir: envSetup.homeDir,
        stdin: Readable.from(["bad token spaces"]),
        isStdinTTY: false,
      });
      assert.equal(badTokErr.exitCode, 2);

      // Valid config mutations
      const setBool = await runCaptured([...base, "--json", "config", "set", "pushEnabled", "0"], { homeDir: envSetup.homeDir });
      assert.equal(JSON.parse(setBool.stdout).config.pushEnabled, false);
      const setBool1 = await runCaptured([...base, "config", "set", "pushEnabled", "1"], { homeDir: envSetup.homeDir });
      assert.equal(setBool1.exitCode, 0);
      const setBoolFalse = await runCaptured([...base, "config", "set", "pushEnabled", "false"], { homeDir: envSetup.homeDir });
      assert.equal(setBoolFalse.exitCode, 0);
      const setBoolTrue = await runCaptured([...base, "config", "set", "pushEnabled", "true"], { homeDir: envSetup.homeDir });
      assert.equal(setBoolTrue.exitCode, 0);
      const setInt = await runCaptured([...base, "--json", "config", "set", "autoSyncIntervalMin", "15"], { homeDir: envSetup.homeDir });
      assert.equal(JSON.parse(setInt.stdout).config.autoSyncIntervalMin, 15);
      const setStr = await runCaptured([...base, "config", "set", "deviceName", "CLI Node"], { homeDir: envSetup.homeDir });
      assert.equal(setStr.exitCode, 0);

      const palette = {
        light: ["#2563eb", "#D97706", "#059669", "#db2777"],
        dark: ["#60a5fa", "#fbbf24", "#34d399", "#f472b6"],
      };
      const setPalette = (value) => runCaptured(
        [...base, "--json", "config", "set", "modelPalette", value],
        { homeDir: envSetup.homeDir },
      );
      const savedPalette = await setPalette(JSON.stringify(palette));
      assert.equal(savedPalette.exitCode, 0);
      palette.light[1] = "#d97706";
      const invalidJson = await setPalette("{");
      assert.equal(invalidJson.exitCode, 2);
      assert.equal(JSON.parse(invalidJson.stdout).code, "INVALID_MODEL_PALETTE");
      for (const invalid of ["[]", '{"light":[]}', JSON.stringify({
        ...palette,
        dark: [null, "#fff", "#000000", "#123456"],
      }), JSON.stringify({ ...palette, dark: ["var(--fg)", "#ffffff", "#000000", "#123456"] })]) {
        const failed = await setPalette(invalid);
        assert.equal(failed.exitCode, 1);
        assert.equal(JSON.parse(failed.stdout).code, "INVALID_MODEL_PALETTE");
      }
      const getPalette = await runCaptured([...base, "config", "get", "modelPalette"], { homeDir: envSetup.homeDir });
      assert.equal(getPalette.stdout.trim(), `modelPalette=${JSON.stringify(palette)}`);
      const extendedPalette = {
        light: [...palette.light, "#0891b2", "#7c3aed", "#64748b"],
        dark: [...palette.dark, "#22d3ee", "#a78bfa", "#94a3b8"],
      };
      const mismatched = await setPalette(JSON.stringify({ ...extendedPalette, dark: palette.dark }));
      assert.equal(JSON.parse(mismatched.stdout).code, "INVALID_MODEL_PALETTE");
      const extended = await setPalette(JSON.stringify(extendedPalette));
      assert.equal(extended.exitCode, 0);
      assert.deepEqual(JSON.parse(extended.stdout).config.modelPalette, extendedPalette);
      const resetPalette = await setPalette("null");
      assert.equal(resetPalette.exitCode, 0);
      assert.equal(JSON.parse(resetPalette.stdout).config.modelPalette, null);

      const tokOk = await runCaptured([...base, "--json", "config", "set-token", "--stdin"], {
        homeDir: envSetup.homeDir,
        stdin: Readable.from([Buffer.from("github_pat_saved_via_stdin_7777\n", "utf8")]),
        isStdinTTY: false,
      });
      assert.equal(tokOk.exitCode, 0);
      assert.equal(tokOk.stdout.includes("github_pat_saved_via_stdin_7777"), false);
      assert.equal(JSON.parse(tokOk.stdout).tokenHint, "gith...7777");

      const getKey = await runCaptured([...base, "--json", "config", "get", "deviceName"], { homeDir: envSetup.homeDir });
      assert.equal(JSON.parse(getKey.stdout).value, "CLI Node");
      const getAll = await runCaptured([...base, "config", "get"], { homeDir: envSetup.homeDir });
      assert.equal(getAll.exitCode, 0);
      assert.ok(getAll.stdout.includes('"tokenHint": "gith...7777"'));

      const clear1 = await runCaptured([...base, "--json", "config", "clear-token"], { homeDir: envSetup.homeDir });
      assert.equal(JSON.parse(clear1.stdout).removed, true);
      const clear2 = await runCaptured([...base, "config", "clear-token"], { homeDir: envSetup.homeDir });
      assert.equal(clear2.exitCode, 0);
      assert.ok(clear2.stdout.includes("No stored GitHub token file existed."));

      // Read config get when deviceId is null (no magpie id, no fallback)
      const uninitCfgDir = path.join(dir, "uninit-cfg-data");
      const emptyMagpieDir = path.join(dir, "uninit-cfg-magpie");
      await fs.mkdir(emptyMagpieDir, { recursive: true, mode: 0o700 });
      const getUninit = await runCaptured(
        ["--data-dir", uninitCfgDir, "--magpie-config-dir", emptyMagpieDir, "--json", "config", "get"],
        { homeDir: envSetup.homeDir },
      );
      assert.equal(getUninit.exitCode, 0);
      assert.equal(JSON.parse(getUninit.stdout).config.deviceId, "");

      // Read config get deviceId returns the target-pinned ID without touching disk
      const pinnedCfgData = path.join(dir, "pinned-cfg-data");
      const pinnedCfgMagpie = path.join(dir, "pinned-cfg-magpie");
      await fs.mkdir(pinnedCfgData, { recursive: true, mode: 0o700 });
      await fs.mkdir(pinnedCfgMagpie, { recursive: true, mode: 0o700 });
      const cryptoMod = await import("node:crypto");
      const scopeKey = cryptoMod.createHash("sha256").update("owner/cli-pinned||devices").digest("hex").slice(0, 24);
      await saveConfig(pinnedCfgData, { repo: "owner/cli-pinned" });
      await fs.writeFile(
        path.join(pinnedCfgData, "state.json"),
        JSON.stringify({
          fallbackDeviceId: "aaaaaaaaaaaaaaaa",
          scopeTargetMap: { [scopeKey]: "target-cli" },
          pushedTargets: { "target-cli": { deviceId: "aaaaaaaaaaaaaaaa", revision: 1 } },
        }),
        { mode: 0o600 },
      );
      await fs.writeFile(
        path.join(pinnedCfgMagpie, "usage-computer.json"),
        JSON.stringify({ id: "bbbbbbbbbbbbbbbb", name: "Changed" }),
        { mode: 0o600 },
      );
      const getPinnedId = await runCaptured(
        ["--data-dir", pinnedCfgData, "--magpie-config-dir", pinnedCfgMagpie, "--json", "config", "get", "deviceId"],
        { homeDir: envSetup.homeDir },
      );
      assert.equal(getPinnedId.exitCode, 0);
      assert.equal(JSON.parse(getPinnedId.stdout).value, "aaaaaaaaaaaaaaaa");
    });
  });

  it("lists devices and audits identity mismatches, aggregate matches, local-ledger prefixes, and partial overlaps", async () => {
    await withTempDir(async (dir) => {
      const envSetup = await seedStandardEnv(dir, { withMagpieId: "1111111111111111" });
      const base = ["--data-dir", envSetup.dataDir, "--magpie-config-dir", envSetup.magpieDir];

      for (const badArgs of [
        ["devices"],
        ["devices", "unknown"],
        ["devices", "list", "--fetch"],
        ["devices", "list", "--fail-on-findings"],
      ]) {
        const res = await runCaptured([...base, ...badArgs], { homeDir: envSetup.homeDir });
        assert.equal(res.exitCode, 2);
      }

      // Empty device list text fallback & pushedTargets-only audit mismatch
      const emptyList = await runCaptured([...base, "devices", "list"], {
        homeDir: envSetup.homeDir,
        createSyncEngineImpl: () => ({
          inspectState: async () => ({
            identity: { deviceId: null, source: "uninitialized" },
            summary: { devices: [{ deviceId: null, displayName: "Uninitialized", isLocal: true, status: "empty", verified: true, lastSyncedAt: null, coverage: {}, totals: { calls: 0 } }] },
          }),
        }),
      });
      assert.ok(emptyList.stdout.includes("(uninitialized)"));

      const zeroDevicesList = await runCaptured([...base, "devices", "list"], {
        homeDir: envSetup.homeDir,
        createSyncEngineImpl: () => ({
          inspectState: async () => ({
            identity: { deviceId: null, source: "uninitialized" },
            summary: { devices: [] },
          }),
        }),
      });
      assert.ok(zeroDevicesList.stdout.includes("No devices found."));

      const cleanList = await runCaptured([...base, "devices", "list"], { homeDir: envSetup.homeDir });
      assert.equal(cleanList.exitCode, 0);
      const cleanAudit = await runCaptured([...base, "devices", "audit", "--fail-on-findings"], { homeDir: envSetup.homeDir });
      assert.equal(cleanAudit.exitCode, 0);
      assert.ok(cleanAudit.stdout.includes("Audit found zero"));

      // Build deterministic rows for local ledger + remote snapshots
      const paths = getConfigPaths(envSetup.dataDir);
      await fs.mkdir(paths.localMonthsDir, { recursive: true, mode: 0o700 });
      const r1 = normalizeFeedRow({
        id: "r1", seq: 1, t: "2026-12-01T10:00:00Z", agent: "claude", provider: "anthropic", model: "claude-sonnet", input: 100, output: 50, total_tokens: 150, cost_usd: 0.01,
      }, { timeZone: "UTC" });
      const r2 = normalizeFeedRow({
        id: "r2", seq: 2, t: "2026-12-01T11:00:00Z", agent: "claude", provider: "anthropic", model: "claude-sonnet", input: 200, output: 80, total_tokens: 280, cost_usd: 0.02,
      }, { timeZone: "UTC" });
      await fs.writeFile(
        path.join(paths.localMonthsDir, "2026-12.json"),
        JSON.stringify({ month: "2026-12", updatedAt: "2026-12-06T00:00:00Z", rows: { r1, r2 } }),
        { mode: 0o600 },
      );

      const oldFallbackId = "2222222222222222";
      const partialRemoteId = "3333333333333333";
      const fetchedCloneId = "4444444444444444";

      const fallbackDec = buildMonthlySnapshot({ deviceId: oldFallbackId, month: "2026-12", rows: [r1], filterForwarded: false }).snapshot;
      const equalDec = buildMonthlySnapshot({ deviceId: fetchedCloneId, month: "2026-12", rows: [r1, r2], filterForwarded: false }).snapshot;
      const partialRow = normalizeFeedRow({
        id: "p1", seq: 1, t: "2026-12-01T12:00:00Z", agent: "codex", provider: "openai", model: "gpt-5", input: 10, output: 5, total_tokens: 15, cost_usd: 0.001,
      }, { timeZone: "UTC" });
      const partialDec = buildMonthlySnapshot({ deviceId: partialRemoteId, month: "2026-12", rows: [partialRow], filterForwarded: false }).snapshot;

      const stubRemoteDevices = [
        { deviceId: oldFallbackId, displayName: "Fallback Old", isLocal: false, status: "ok", verified: true, months: [fallbackDec] },
        { deviceId: partialRemoteId, displayName: "Other Host", isLocal: false, status: "ok", verified: true, months: [partialDec] },
      ];
      const selfDec = buildMonthlySnapshot({ deviceId: "1111111111111111", month: "2026-12", rows: [r1, r2], filterForwarded: false }).snapshot;

      const stubEngine = () => ({
        inspectState: async () => ({
          config: { repo: "owner/usage-relay", branch: "main", prefix: "devices", filterForwarded: true },
          identity: { deviceId: "1111111111111111", displayName: "Main Box", source: "magpie" },
          state: { fallbackDeviceId: oldFallbackId, pushedTargets: { k1: { deviceId: oldFallbackId } } },
          activeTargetKey: "k1",
          localSnapshots: [selfDec],
          remoteDevices: stubRemoteDevices,
          summary: {
            devices: [
              { deviceId: "1111111111111111", displayName: "Main Box", isLocal: true, status: "ok", verified: true, lastSyncedAt: null, coverage: {}, totals: { calls: 2 } },
              ...stubRemoteDevices.map((d) => ({ ...d, lastSyncedAt: null, coverage: {}, totals: { calls: 1 } })),
            ],
          },
        }),
      });

      const listPop = await runCaptured([...base, "devices", "list"], { homeDir: envSetup.homeDir, createSyncEngineImpl: stubEngine });
      assert.equal(listPop.exitCode, 0);
      assert.ok(listPop.stdout.includes("Main Box"));

      const auditPinnedRef = "a".repeat(40);
      const auditCalls = [];
      const auditFetch = await runCaptured(
        [...base, "--json", "devices", "audit", "--fetch", "--fail-on-findings"],
        {
          homeDir: envSetup.homeDir,
          createSyncEngineImpl: stubEngine,
          createStoreImpl: () => ({
            listDeviceIds: async () => ({
              deviceIds: ["1111111111111111", oldFallbackId, "missing-manifest", fetchedCloneId],
              headCommitSha: auditPinnedRef,
              target: { repo: "owner/usage-relay", branch: "main", prefix: "devices" },
            }),
            fetchDeviceManifest: async (id, options) => {
              if (id === "missing-manifest") {
                auditCalls.push({ kind: "manifest", id, options, manifest: null });
                return { status: "missing" };
              }
              const manifest = buildDeviceManifest({
                deviceId: id,
                displayName: "",
                snapshots: [equalDec, { month: "2026-11", days: {} }],
              });
              if (id === fetchedCloneId) {
                manifest.months["2026-11"] = { sha256: "b".repeat(64) };
                manifest.months["2026-09"] = { sha256: 42 };
                manifest.months["2026-08"] = { sha256: "not-a-hash" };
              }
              auditCalls.push({ kind: "manifest", id, options, manifest });
              return { status: "ok", manifest };
            },
            fetchDeviceMonth: async (id, month, options) => {
              auditCalls.push({ kind: "month", id, month, options });
              return month === "2026-11"
                ? { status: "missing" }
                : { status: "ok", snapshot: equalDec };
            },
          }),
        },
      );
      assert.equal(auditFetch.exitCode, 3);
      const findings = JSON.parse(auditFetch.stdout).findings;
      const kinds = new Set(findings.map((f) => f.kind));
      assert.ok(kinds.has("identity_mismatch"));
      assert.ok(kinds.has("local_ledger_prefix_match"));
      assert.ok(kinds.has("aggregate_day_match"));
      assert.ok(kinds.has("partial_overlap"));

      const auditManifestCall = auditCalls.find((call) => call.kind === "manifest" && call.id === fetchedCloneId);
      const auditMonthCall = auditCalls.find((call) => call.kind === "month" && call.id === fetchedCloneId && call.month === "2026-12");
      const legacyMonthCall = auditCalls.find((call) => call.kind === "month" && call.id === fetchedCloneId && call.month === "2026-11");
      assert.equal(auditManifestCall.options.ref, auditPinnedRef);
      assert.equal(auditManifestCall.options.verified.branch, "main");
      assert.equal(auditMonthCall.options.ref, auditPinnedRef);
      assert.equal(auditMonthCall.options.verified.branch, "main");
      assert.equal(
        auditMonthCall.options.expectedSha256,
        auditManifestCall.manifest.months[auditMonthCall.month].sha256,
      );
      assert.equal(
        auditMonthCall.options.expectedHoursSha256,
        auditManifestCall.manifest.months[auditMonthCall.month].hoursSha256,
      );
      assert.equal(legacyMonthCall.options.expectedHoursSha256, "");

      // Pinned identity finding in devices audit + listAuthoritativeDeviceIds() & GITHUB_TREE_TRUNCATED fallback under --fetch
      const pinnedAudit = await runCaptured(
        [...base, "--json", "devices", "audit", "--fetch", "--fail-on-findings"],
        {
          homeDir: envSetup.homeDir,
          createSyncEngineImpl: () => ({
            inspectState: async () => ({
              config: { repo: "owner/usage-relay", branch: "main", prefix: "devices", filterForwarded: true },
              identity: {
                deviceId: "2222222222222222",
                displayName: "Pinned Box",
                source: "pinned",
                pinned: true,
                resolvedDeviceId: "1111111111111111",
                resolvedSource: "magpie",
              },
              state: { pushedTargets: { k1: { deviceId: "2222222222222222" } } },
              activeTargetKey: "k1",
              localSnapshots: [],
              remoteDevices: [],
              summary: { devices: [] },
            }),
          }),
          createStoreImpl: () => ({
            listAuthoritativeDeviceIds: async () => {
              const err = new Error("truncated");
              err.code = "GITHUB_TREE_TRUNCATED";
              throw err;
            },
            listDeviceIds: async () => ({
              deviceIds: ["2222222222222222"],
              target: { repo: "owner/usage-relay", branch: "main", prefix: "devices" },
            }),
          }),
        },
      );
      assert.equal(pinnedAudit.exitCode, 3);
      assert.equal(JSON.parse(pinnedAudit.stdout).findings[0].pinned, true);

      let authCalls = 0;
      const authAudit = await runCaptured(
        [...base, "--json", "devices", "audit", "--fetch"],
        {
          homeDir: envSetup.homeDir,
          createSyncEngineImpl: () => ({
            inspectState: async () => ({
              config: { repo: "owner/usage-relay", branch: "main", prefix: "devices", filterForwarded: true },
              identity: { deviceId: "1111111111111111", displayName: "Main Box", source: "magpie", pinned: false },
              state: {},
              activeTargetKey: null,
              localSnapshots: [],
              remoteDevices: [],
              summary: { devices: [] },
            }),
          }),
          createStoreImpl: () => ({
            listAuthoritativeDeviceIds: async () => {
              authCalls += 1;
              return { deviceIds: ["1111111111111111"], target: {} };
            },
            listDeviceIds: async () => {
              throw new Error("should not call listDeviceIds");
            },
          }),
        },
      );
      assert.equal(authAudit.exitCode, 0);
      assert.equal(authCalls, 1);

      await assert.doesNotReject(async () => {
        const nonTruncatedAudit = await runCaptured(
          [...base, "--json", "devices", "audit", "--fetch"],
          {
            homeDir: envSetup.homeDir,
            createSyncEngineImpl: () => ({
              inspectState: async () => ({
                config: { repo: "owner/usage-relay", branch: "main", prefix: "devices", filterForwarded: true },
                identity: { deviceId: "1111111111111111", displayName: "Main Box", source: "magpie" },
                state: {},
                activeTargetKey: null,
                localSnapshots: [],
                remoteDevices: [],
                summary: { devices: [] },
              }),
            }),
            createStoreImpl: () => ({
              listAuthoritativeDeviceIds: async () => {
                throw new Error("auth error");
              },
            }),
          },
        );
        assert.equal(nonTruncatedAudit.exitCode, 1);
      });

      // Sparse {} bucket & human output formatting with findings + pushedTargets mismatch without fallbackDeviceId
      const sparseMonth = { month: "2026-12", days: { "2026-12-03": {} } };
      const sparseMismatch = await runCaptured(
        [...base, "devices", "audit"],
        {
          homeDir: envSetup.homeDir,
          createSyncEngineImpl: () => ({
            inspectState: async () => ({
              config: { repo: "", branch: "main", prefix: "devices", filterForwarded: true },
              identity: { deviceId: "1111111111111111", displayName: "Main Box", source: "fallback" },
              state: { pushedTargets: { k1: { deviceId: "9999999999999999" } } },
              activeTargetKey: "k1",
              localSnapshots: [sparseMonth],
              remoteDevices: [{ deviceId: "8888888888888888", displayName: "Remote", months: [sparseMonth] }],
              summary: { devices: [] },
            }),
          }),
        },
      );
      assert.equal(sparseMismatch.exitCode, 0);
      assert.ok(sparseMismatch.stdout.includes("[identity_mismatch]"));
      assert.ok(sparseMismatch.stdout.includes("[aggregate_day_match] 2026-12-03"));

      // Exercise negative branches of checkLocalLedgerPrefixMatch and month/day skipping in devices audit.
      const extraOldId = "5555555555555555";
      const extraSelfDec = {
        ...selfDec,
        month: "2026-12",
        days: {
          ...selfDec.days,
          "bad-day": selfDec.days["2026-12-01"],
          "2026-12-02": selfDec.days["2026-12-01"],
        },
      };
      const oldOtherMonth = buildMonthlySnapshot({ deviceId: extraOldId, month: "2026-11", rows: [], filterForwarded: false }).snapshot;
      const mismatchedFallbackDec = buildMonthlySnapshot({
        deviceId: extraOldId,
        month: "2026-12",
        rows: [partialRow],
        filterForwarded: false,
      }).snapshot;

      const auditNegatives = await runCaptured(
        [...base, "devices", "audit"],
        {
          homeDir: envSetup.homeDir,
          createSyncEngineImpl: () => ({
            inspectState: async () => ({
              config: { repo: "", branch: "main", prefix: "devices", filterForwarded: true },
              identity: { deviceId: "1111111111111111", displayName: "Main Box", source: "magpie" },
              state: { fallbackDeviceId: extraOldId },
              activeTargetKey: null,
              localSnapshots: [extraSelfDec],
              remoteDevices: [{ deviceId: extraOldId, displayName: "Mismatch", months: [oldOtherMonth, mismatchedFallbackDec] }],
              summary: { devices: [] },
            }),
          }),
        },
      );
      assert.equal(auditNegatives.exitCode, 0);

      // Duplicate seq / missing seq / missing month file all classify cleanly as partial_overlap without throwing.
      await fs.writeFile(
        path.join(paths.localMonthsDir, "2026-12.json"),
        JSON.stringify({ month: "2026-12", updatedAt: "2026-12-06T00:00:00Z", rows: { r1: { ...r1, seq: 1 }, r2: { ...r2, seq: 1 } } }),
        { mode: 0o600 },
      );
      await runCaptured([...base, "devices", "audit"], {
        homeDir: envSetup.homeDir,
        createSyncEngineImpl: () => ({
          inspectState: async () => ({
            config: { repo: "", branch: "main", prefix: "devices", filterForwarded: true },
            identity: { deviceId: "1111111111111111", displayName: "Main Box", source: "magpie" },
            state: { fallbackDeviceId: extraOldId },
            activeTargetKey: null,
            localSnapshots: [selfDec],
            remoteDevices: [{ deviceId: extraOldId, displayName: "DupSeq", months: [mismatchedFallbackDec] }],
            summary: { devices: [] },
          }),
        }),
      });

      await fs.writeFile(
        path.join(paths.localMonthsDir, "2026-12.json"),
        JSON.stringify({ month: "2026-12", updatedAt: "2026-12-06T00:00:00Z", rows: { r1: { ...r1, seq: "bad" } } }),
        { mode: 0o600 },
      );
      await runCaptured([...base, "devices", "audit"], {
        homeDir: envSetup.homeDir,
        createSyncEngineImpl: () => ({
          inspectState: async () => ({
            config: { repo: "", branch: "main", prefix: "devices", filterForwarded: true },
            identity: { deviceId: "1111111111111111", displayName: "Main Box", source: "magpie" },
            state: { fallbackDeviceId: extraOldId },
            activeTargetKey: null,
            localSnapshots: [selfDec],
            remoteDevices: [{ deviceId: extraOldId, displayName: "BadSeq", months: [mismatchedFallbackDec] }],
            summary: { devices: [] },
          }),
        }),
      });

      await fs.unlink(path.join(paths.localMonthsDir, "2026-12.json"));
      const missingLedgerAudit = await runCaptured([...base, "--json", "devices", "audit"], {
        homeDir: envSetup.homeDir,
        createSyncEngineImpl: () => ({
          inspectState: async () => ({
            config: { repo: "", branch: "main", prefix: "devices", filterForwarded: true },
            identity: { deviceId: "1111111111111111", displayName: "Main Box", source: "magpie" },
            state: { fallbackDeviceId: extraOldId },
            activeTargetKey: null,
            localSnapshots: [selfDec],
            remoteDevices: [{ deviceId: extraOldId, displayName: "NoLedger", months: [mismatchedFallbackDec] }],
            summary: { devices: [] },
          }),
        }),
      });
      assert.equal(JSON.parse(missingLedgerAudit.stdout).findings.some((f) => f.kind === "partial_overlap"), true);

      // Reverse order (fallback before selfId), newDay mismatch vs local-months, uninitialized selfId, missing months, empty manifest
      await fs.writeFile(
        path.join(paths.localMonthsDir, "2026-12.json"),
        JSON.stringify({ month: "2026-12", updatedAt: "2026-12-06T00:00:00Z", rows: { r1, r2 } }),
        { mode: 0o600 },
      );
      await runCaptured(
        [...base, "--json", "devices", "audit", "--fetch"],
        {
          homeDir: envSetup.homeDir,
          createSyncEngineImpl: () => ({
            inspectState: async () => ({
              config: { repo: "owner/usage-relay", branch: "main", prefix: "devices", filterForwarded: true },
              identity: { deviceId: "1111111111111111", displayName: "Main Box", source: "magpie" },
              state: { fallbackDeviceId: oldFallbackId },
              activeTargetKey: null,
              localSnapshots: [],
              remoteDevices: [
                { deviceId: oldFallbackId, displayName: "Fallback First", months: [oldOtherMonth, fallbackDec] },
                { deviceId: "1111111111111111", displayName: "Self Second", months: [mismatchedFallbackDec] },
                { deviceId: "7777777777777777", displayName: "NoMonths" },
              ],
              summary: { devices: [] },
            }),
          }),
          createStoreImpl: () => ({
            listDeviceIds: async () => ({ deviceIds: ["fetch-empty-months"], target: {} }),
            fetchDeviceManifest: async () => ({ status: "ok", manifest: { displayName: "NoMonthsRemote" } }),
          }),
        },
      );

      await runCaptured(
        [...base, "devices", "audit"],
        {
          homeDir: envSetup.homeDir,
          createSyncEngineImpl: () => ({
            inspectState: async () => ({
              config: { repo: "", branch: "main", prefix: "devices", filterForwarded: true },
              identity: { deviceId: null, displayName: "Uninit", source: "uninitialized" },
              state: { pushedTargets: { k1: { deviceId: "9999" } } },
              activeTargetKey: "k1",
              localSnapshots: [],
              remoteDevices: [],
              summary: { devices: [] },
            }),
          }),
        },
      );
    });
  });

  it("matches local-ledger prefixes linearly while excluding forwarded rows", async () => {
    await withTempDir(async (dir) => {
      const envSetup = await seedStandardEnv(dir, { withMagpieId: "1111111111111111" });
      const base = ["--data-dir", envSetup.dataDir, "--magpie-config-dir", envSetup.magpieDir];
      const paths = getConfigPaths(envSetup.dataDir);
      await fs.mkdir(paths.localMonthsDir, { recursive: true, mode: 0o700 });

      const oldDeviceId = "2222222222222222";
      const month = "2026-12";
      const day = "2026-12-01";
      const dayStartMs = Date.parse(`${day}T00:00:00Z`);
      const rows = [];
      for (let index = 0; index < 900; index += 1) {
        rows.push(normalizeFeedRow({
          id: `linear_${index}`,
          seq: index + 1,
          t: new Date(dayStartMs + index * 30_000).toISOString(),
          agent: "claude",
          provider: "anthropic",
          model: "claude-sonnet",
          input: 10,
          output: 5,
          total_tokens: 15,
          cost_usd: 0.001,
          status: index % 11 === 0 ? 500 : 200,
          via: index % 3 === 0 ? "peer-node" : "",
        }, { timeZone: "UTC" }));
      }
      const rowsMap = Object.fromEntries(rows.map((row) => [row.id, row]));
      await fs.writeFile(
        path.join(paths.localMonthsDir, `${month}.json`),
        JSON.stringify({ month, updatedAt: "2026-12-06T00:00:00Z", rows: rowsMap }),
        { mode: 0o600 },
      );

      const forwardedRows = rows.filter((row) => row.via === "");
      const oldSnapshot = buildMonthlySnapshot({
        deviceId: oldDeviceId,
        month,
        rows: forwardedRows.slice(0, 250),
        updatedAt: "2026-12-06T00:00:00Z",
      }).snapshot;
      const newSnapshot = buildMonthlySnapshot({
        deviceId: "1111111111111111",
        month,
        rows,
        updatedAt: "2026-12-06T00:00:00Z",
      }).snapshot;

      const audit = await runCaptured([...base, "--json", "devices", "audit"], {
        homeDir: envSetup.homeDir,
        createSyncEngineImpl: () => ({
          inspectState: async () => ({
            config: { repo: "", branch: "main", prefix: "devices", filterForwarded: true },
            identity: { deviceId: "1111111111111111", displayName: "Main Box", source: "magpie" },
            state: { fallbackDeviceId: oldDeviceId },
            activeTargetKey: null,
            localSnapshots: [newSnapshot],
            remoteDevices: [{ deviceId: oldDeviceId, displayName: "Old", months: [oldSnapshot] }],
            summary: { devices: [] },
          }),
        }),
      });
      assert.equal(audit.exitCode, 0);
      const findings = JSON.parse(audit.stdout).findings.filter((finding) => finding.day === day);
      assert.equal(findings.length, 1);
      assert.equal(findings[0].kind, "local_ledger_prefix_match");

      // An older snapshot with more calls than the filtered local day cannot be
      // a prefix; the single-candidate check must fall through to partial_overlap.
      const overlongOldSnapshot = buildMonthlySnapshot({
        deviceId: oldDeviceId,
        month,
        rows: [...forwardedRows, ...forwardedRows.map((row, index) => ({ ...row, id: `dup_${index}` }))],
        updatedAt: "2026-12-06T00:00:00Z",
      }).snapshot;
      const overlongAudit = await runCaptured([...base, "--json", "devices", "audit"], {
        homeDir: envSetup.homeDir,
        createSyncEngineImpl: () => ({
          inspectState: async () => ({
            config: { repo: "", branch: "main", prefix: "devices", filterForwarded: true },
            identity: { deviceId: "1111111111111111", displayName: "Main Box", source: "magpie" },
            state: { fallbackDeviceId: oldDeviceId },
            activeTargetKey: null,
            localSnapshots: [newSnapshot],
            remoteDevices: [{ deviceId: oldDeviceId, displayName: "Old", months: [overlongOldSnapshot] }],
            summary: { devices: [] },
          }),
        }),
      });
      assert.equal(overlongAudit.exitCode, 0);
      const overlongFindings = JSON.parse(overlongAudit.stdout).findings.filter((finding) => finding.day === day);
      assert.equal(overlongFindings.length, 1);
      assert.equal(overlongFindings[0].kind, "partial_overlap");
    });
  });

  it("runs comprehensive read-only doctor checks across healthy, warn/--strict, win32, untrusted dataDir, and stuck lock states", async () => {
    await withTempDir(async (dir) => {
      const envSetup = await seedStandardEnv(dir);
      const base = ["--data-dir", envSetup.dataDir, "--magpie-config-dir", envSetup.magpieDir];

      const badPos = await runCaptured([...base, "doctor", "extra"], { homeDir: envSetup.homeDir });
      assert.equal(badPos.exitCode, 2);

      // Healthy doctor with --strict when service reachable + valid state.json + live fresh lock + valid local ledger
      const validPaths = getConfigPaths(envSetup.dataDir);
      await fs.writeFile(validPaths.stateFile, JSON.stringify({ lastLocalSyncAt: "2026-12-06T00:00:00Z" }), { mode: 0o600 });
      await fs.writeFile(
        path.join(envSetup.dataDir, ".config.lock"),
        JSON.stringify({ pid: process.pid, nonce: "livecfg", acquiredAt: "2026-12-05T23:59:50Z" }),
        { mode: 0o600 },
      );
      await fs.mkdir(validPaths.localMonthsDir, { recursive: true, mode: 0o700 });
      const validRow = normalizeFeedRow({
        id: "ok1", seq: 1, t: "2026-11-15T10:00:00Z", agent: "claude", provider: "anthropic", model: "claude-sonnet", input: 10, output: 5, total_tokens: 15, cost_usd: 0.001,
      }, { timeZone: "UTC" });
      await fs.writeFile(
        path.join(validPaths.localMonthsDir, "2026-11.json"),
        JSON.stringify({ month: "2026-11", updatedAt: "2026-11-30T00:00:00Z", rows: { ok1: validRow } }),
        { mode: 0o600 },
      );

      const healthyStrict = await runCaptured([...base, "--json", "doctor", "--strict"], {
        homeDir: envSetup.homeDir,
        fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ ok: true, pluginVersion: "0.4.0" }) }),
      });
      const windows = process.platform === "win32";
      assert.equal(healthyStrict.exitCode, windows ? 3 : 0);
      const healthyReport = JSON.parse(healthyStrict.stdout);
      assert.equal(healthyReport.summary.fail, 0);
      assert.deepEqual(healthyReport.checks.filter((c) => c.status === "warn").map((c) => c.code),
        windows ? ["WINDOWS_POSIX_GUARANTEES_UNAVAILABLE"] : []);
      await fs.unlink(path.join(envSetup.dataDir, ".config.lock"));

      // Warn-only branches: uninitialized identity, IDENTITY_MISMATCH, missing token, live lock EPERM
      await fs.rm(path.join(envSetup.magpieDir, "usage-computer.json"), { force: true });
      await fs.rm(validPaths.stateFile, { force: true });
      await fs.rm(validPaths.credentialsFile, { force: true });
      await fs.writeFile(
        path.join(envSetup.dataDir, ".sync.lock"),
        JSON.stringify({ pid: process.pid, nonce: "eperm1", acquiredAt: Date.now() }),
        { mode: 0o600 },
      );
      const warnsDoc = await runCaptured([...base, "--json", "doctor"], {
        homeDir: envSetup.homeDir,
        fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ ok: true }) }),
        killImpl: () => {
          const err = new Error("eperm");
          err.code = "EPERM";
          throw err;
        },
      });
      assert.equal(warnsDoc.exitCode, 0);
      const warnsByName = Object.fromEntries(JSON.parse(warnsDoc.stdout).checks.map((c) => [c.name, c]));
      assert.equal(warnsByName.credentials.code, "GITHUB_TOKEN_MISSING");
      assert.equal(warnsByName.identity.code, "IDENTITY_UNINITIALIZED");
      assert.equal(warnsByName.locks.status, "ok");
      await fs.unlink(path.join(envSetup.dataDir, ".sync.lock"));

      await fs.writeFile(
        path.join(envSetup.magpieDir, "usage-computer.json"),
        JSON.stringify({ id: "aaaaaaaaaaaaaaaa", name: "CLI Workstation" }),
        { mode: 0o600 },
      );
      await saveGitHubToken(envSetup.dataDir, "github_pat_cli_test_secret_9876");
      await fs.writeFile(
        validPaths.stateFile,
        JSON.stringify({ pushedTargets: { k1: { deviceId: "8888888888888888" } } }),
        { mode: 0o600 },
      );
      const pushedMismatchDoc = await runCaptured([...base, "--json", "doctor"], {
        homeDir: envSetup.homeDir,
        fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ ok: true }) }),
      });
      assert.equal(JSON.parse(pushedMismatchDoc.stdout).checks.find((c) => c.name === "identity").code, "IDENTITY_MISMATCH");

      await fs.writeFile(validPaths.stateFile, JSON.stringify({ fallbackDeviceId: "9999999999999999" }), { mode: 0o600 });
      const mismatchDoc = await runCaptured([...base, "--json", "doctor"], {
        homeDir: envSetup.homeDir,
        fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ ok: true }) }),
      });
      assert.equal(JSON.parse(mismatchDoc.stdout).checks.find((c) => c.name === "identity").code, "IDENTITY_MISMATCH");

      // Absent dataDir (locks ENOENT branch) and degraded/throwing remote_cache checks
      const missingDataDoctor = await runCaptured(
        ["--data-dir", path.join(dir, "never-created"), "--magpie-config-dir", envSetup.magpieDir, "--json", "doctor"],
        {
          homeDir: envSetup.homeDir,
          fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ ok: true }) }),
        },
      );
      assert.equal(
        JSON.parse(missingDataDoctor.stdout).checks.find((c) => c.name === "locks").status,
        "ok",
      );

      const degradedRemoteDoctor = await runCaptured([...base, "--json", "doctor"], {
        homeDir: envSetup.homeDir,
        fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ ok: true }) }),
        createSyncEngineImpl: () => ({
          inspectState: async () => ({
            remoteDevices: [
              { deviceId: "deadremote1", status: "error", verified: true },
              { deviceId: "unverified1", status: "ok", verified: false },
            ],
          }),
        }),
      });
      assert.equal(
        JSON.parse(degradedRemoteDoctor.stdout).checks.find((c) => c.name === "remote_cache").code,
        "REMOTE_CACHE_DEGRADED",
      );

      const remoteThrowDoctor = await runCaptured([...base, "--json", "doctor"], {
        homeDir: envSetup.homeDir,
        fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ ok: true }) }),
        createSyncEngineImpl: () => ({
          inspectState: async () => {
            throw new Error("remote cache read failure");
          },
        }),
      });
      assert.equal(
        JSON.parse(remoteThrowDoctor.stdout).checks.find((c) => c.name === "remote_cache").status,
        "fail",
      );

      const unreadableLocksDoctor = await runCaptured([...base, "--json", "doctor"], {
        homeDir: envSetup.homeDir,
        fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ ok: true }) }),
        readdirImpl: async () => {
          const err = new Error("eacces");
          err.code = "EACCES";
          throw err;
        },
      });
      assert.equal(
        JSON.parse(unreadableLocksDoctor.stdout).checks.find((c) => c.name === "locks").status,
        "fail",
      );

      // Unreachable service triggers warn: 0 normally, 3 under --strict
      const warnNormal = await runCaptured([...base, "doctor"], {
        homeDir: envSetup.homeDir,
        fetchImpl: async () => {
          throw new Error("offline");
        },
      });
      assert.equal(warnNormal.exitCode, 0);
      assert.ok(warnNormal.stdout.includes("[WARN] service_health"));

      const warnStrict = await runCaptured([...base, "--json", "doctor", "--strict"], {
        homeDir: envSetup.homeDir,
        fetchImpl: async () => {
          throw new Error("offline");
        },
      });
      assert.equal(warnStrict.exitCode, 3);

      // Windows warning check (without mutating FS checks unfairly)
      const winWarn = await runCaptured([...base, "--json", "doctor"], {
        homeDir: envSetup.homeDir,
        platform: "win32",
        fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ ok: true }) }),
      });
      const winTrust = JSON.parse(winWarn.stdout).checks.find((c) => c.name === "platform_trust");
      assert.equal(winTrust.status, "warn");
      assert.equal(winTrust.code, "WINDOWS_POSIX_GUARANTEES_UNAVAILABLE");

      // Untrusted dataDir (inside magpieConfigDir) skips dataDir-touching checks cleanly
      const unsafeDoctor = await runCaptured(
        ["--data-dir", path.join(envSetup.magpieDir, "sub"), "--magpie-config-dir", envSetup.magpieDir, "--json", "doctor"],
        {
          homeDir: envSetup.homeDir,
          fetchImpl: async () => {
            throw new Error("offline");
          },
        },
      );
      assert.equal(unsafeDoctor.exitCode, 3);
      const unsafeChecks = JSON.parse(unsafeDoctor.stdout).checks;
      assert.equal(unsafeChecks.some((c) => c.name === "platform_trust" && c.status === "fail"), true);
      assert.equal(unsafeChecks.some((c) => c.name === "config_integrity"), false);
      assert.equal(unsafeChecks.some((c) => c.name === "magpie_gateway"), true);

      // Populate stuck locks + corrupt files + insecure credentials to verify failure reporting
      const paths = getConfigPaths(envSetup.dataDir);
      await fs.writeFile(paths.configFile, "{corrupt", { mode: 0o600 });
      await fs.writeFile(paths.stateFile, "{corrupt", { mode: 0o600 });
      const identityFile = path.join(envSetup.magpieDir, "usage-computer.json");
      const configLock = path.join(envSetup.dataDir, ".config.lock");
      if (windows) {
        await fs.writeFile(paths.credentialsFile, "{corrupt");
        await fs.writeFile(identityFile, "{corrupt");
        await fs.writeFile(configLock, "{corrupt");
      } else {
        await fs.chmod(paths.credentialsFile, 0o644);
        await fs.rm(identityFile);
        await fs.symlink(path.join(envSetup.magpieDir, "missing.json"), identityFile);
        await fs.symlink(path.join(envSetup.dataDir, "missing-lock"), configLock);
      }
      await fs.mkdir(paths.localMonthsDir, { recursive: true, mode: 0o700 });
      await fs.writeFile(path.join(paths.localMonthsDir, "2026-12.json"), "{corrupt", { mode: 0o600 });
      await fs.writeFile(path.join(envSetup.dataDir, ".sync.lock"), JSON.stringify({ pid: 999999, nonce: "n1", acquiredAt: Date.now() }), { mode: 0o600 });
      await fs.writeFile(path.join(envSetup.dataDir, ".sync.lock.stale"), JSON.stringify({ pid: process.pid, nonce: "s1", acquiredAt: Date.now() - 120_000 }), { mode: 0o600 });
      await fs.writeFile(path.join(envSetup.dataDir, ".sync.lock.reclaim.abc"), "x", { mode: 0o600 });
      await fs.writeFile(path.join(envSetup.dataDir, ".config.lock.tmp.1.abc"), "x", { mode: 0o600 });

      const broken = await runCaptured([...base, "--json", "doctor"], {
        homeDir: envSetup.homeDir,
        env: { MAGPIE_ADDR: "ftp://invalid" },
        fetchImpl: async () => {
          throw new Error("offline");
        },
        killImpl: () => {
          const err = new Error("no proc");
          err.code = "ESRCH";
          throw err;
        },
      });
      assert.equal(broken.exitCode, 3);
      const byName = Object.fromEntries(JSON.parse(broken.stdout).checks.map((c) => [c.name, c]));
      assert.equal(byName.config_integrity.status, "fail");
      assert.equal(byName.state_integrity.status, "fail");
      assert.equal(byName.credentials.status, "fail");
      assert.equal(byName.identity.status, "fail");
      assert.equal(byName.magpie_gateway.status, "fail");
      assert.equal(byName.local_ledger.status, "fail");
      assert.equal(byName.remote_cache.code, "SKIPPED");
      assert.equal(byName.locks.status, "fail");
      assert.equal(byName.logging.code, "SKIPPED");
    });
  });

  it("manages log config keys, status/doctor logging checks, and the logs subcommand (text, raw, json, follow, clear)", async () => {
    await withTempDir(async (dir) => {
      const envSetup = await seedStandardEnv(dir, { withMagpieId: "1111111111111111" });
      const base = ["--data-dir", envSetup.dataDir, "--magpie-config-dir", envSetup.magpieDir];

      const st0 = await runCaptured([...base, "--json", "status"], {
        homeDir: envSetup.homeDir,
        fetchImpl: async () => {
          throw new Error("offline");
        },
      });
      assert.equal(st0.exitCode, 0);
      assert.equal(JSON.parse(st0.stdout).logging.logLevel, "off");
      await assert.rejects(() => fs.stat(getConfigPaths(envSetup.dataDir).logsDir), { code: "ENOENT" });

      const setLvl = await runCaptured([...base, "--json", "config", "set", "logLevel", "debug"], {
        homeDir: envSetup.homeDir,
      });
      assert.equal(setLvl.exitCode, 0);
      assert.equal(JSON.parse(setLvl.stdout).retentionApplied, undefined);

      const getLogLevel = await runCaptured([...base, "--json", "config", "get", "effectiveLogLevel"], {
        homeDir: envSetup.homeDir,
      });
      assert.equal(JSON.parse(getLogLevel.stdout).value, "debug");

      const logsJson = await runCaptured([...base, "--json", "logs", "--limit", "50", "--level", "debug"], {
        homeDir: envSetup.homeDir,
      });
      assert.equal(logsJson.exitCode, 0);
      const parsedLogs = JSON.parse(logsJson.stdout);
      assert.equal(parsedLogs.entries.some((e) => e.event === "cli.command" && e.meta.command === "config"), true);

      for (const badLogArgs of [
        ["logs", "extra-pos"],
        ["logs", "--clear", "--follow"],
        ["logs", "--limit", "0"],
        ["logs", "--level", "off"],
      ]) {
        const bad = await runCaptured([...base, ...badLogArgs], { homeDir: envSetup.homeDir });
        assert.equal(bad.exitCode, 2, badLogArgs.join(" "));
      }

      const logsRaw = await runCaptured([...base, "logs", "--raw", "--limit", "5"], {
        homeDir: envSetup.homeDir,
      });
      assert.equal(logsRaw.exitCode, 0);
      assert.ok(JSON.parse(logsRaw.stdout.trim().split("\n")[0]).event);

      const controller = new AbortController();
      let pollCount = 0;
      const followRes = await runCaptured([...base, "logs", "--follow", "--json"], {
        homeDir: envSetup.homeDir,
        followPollMs: 10,
        maxFollowTicks: 2,
        sleep: async () => {
          pollCount += 1;
          if (pollCount === 1) {
            await runCaptured([...base, "config", "set", "logMaxFiles", "5"], { homeDir: envSetup.homeDir });
          } else {
            controller.abort();
          }
        },
        signal: controller.signal,
      });
      assert.equal(followRes.exitCode, 0);
      assert.ok(followRes.stdout.includes("cli.command"));

      const docHealthy = await runCaptured([...base, "--json", "doctor"], {
        homeDir: envSetup.homeDir,
        fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ ok: true }) }),
      });
      assert.equal(JSON.parse(docHealthy.stdout).checks.find((c) => c.name === "logging").status, "ok");

      const docWarnEnv = await runCaptured([...base, "--json", "doctor", "--strict"], {
        homeDir: envSetup.homeDir,
        env: { MAGPIE_MULTI_USAGE_LOG_FILE: "rel.jsonl" },
        fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ ok: true }) }),
      });
      assert.equal(docWarnEnv.exitCode, 3);
      assert.equal(JSON.parse(docWarnEnv.stdout).checks.find((c) => c.name === "logging").code, "INVALID_LOG_FILE_ENV");

      // Owner conflict / insecure target fails doctor logging check; stuck log lock fails as STUCK_LOCK
      const docOwnerConflict = await runCaptured([...base, "--json", "doctor"], {
        homeDir: envSetup.homeDir,
        env: { MAGPIE_MULTI_USAGE_LOG_FILE: path.join(envSetup.magpieDir, "bad.jsonl") },
        fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ ok: true }) }),
      });
      assert.equal(docOwnerConflict.exitCode, 3);
      assert.equal(JSON.parse(docOwnerConflict.stdout).checks.find((c) => c.name === "logging").code, "INSECURE_LOG_TARGET");

      await fs.writeFile(`${getConfigPaths(envSetup.dataDir).defaultLogFile}.lock.tmp.1.z`, "x", { mode: 0o600 });
      const docStuckLock = await runCaptured([...base, "--json", "doctor"], {
        homeDir: envSetup.homeDir,
        fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ ok: true }) }),
      });
      assert.equal(docStuckLock.exitCode, 3);
      assert.equal(JSON.parse(docStuckLock.stdout).checks.find((c) => c.name === "logging").code, "STUCK_LOCK");
      await fs.unlink(`${getConfigPaths(envSetup.dataDir).defaultLogFile}.lock.tmp.1.z`);

      // follow without explicit AbortSignal + default sleep exercises signal cleanup & default sleepImpl
      const followNoSignal = await runCaptured([...base, "logs", "--follow"], {
        homeDir: envSetup.homeDir,
        followPollMs: 1,
        maxFollowTicks: 1,
      });
      assert.equal(followNoSignal.exitCode, 0);

      // Seed more entries than the requested --limit; the first wide poll must not replay history.
      const followLogFile = getConfigPaths(envSetup.dataDir).defaultLogFile;
      const seededLines = Array.from({ length: 300 }, (_, i) => `${JSON.stringify({
        ts: "2026-12-06T00:00:00.000Z",
        level: "info",
        pid: process.pid,
        component: "server",
        event: "server.ready",
        msg: "x",
        meta: { port: i + 1 },
      })}\n`).join("");
      await fs.appendFile(followLogFile, seededLines, "utf8");
      const narrowFollow = await runCaptured([...base, "logs", "--follow", "--json", "--limit", "5"], {
        homeDir: envSetup.homeDir,
        followPollMs: 1,
        maxFollowTicks: 1,
        sleep: async () => {},
      });
      assert.equal(narrowFollow.exitCode, 0);
      assert.equal(narrowFollow.stdout.trim().split("\n").length, 5);
      assert.equal(JSON.parse(narrowFollow.stdout.trim().split("\n").at(-1)).meta.port, 300);

      // Rotation between ticks keeps the anchor and emits only the new entry.
      const rotatedFollow = await runCaptured([...base, "logs", "--follow", "--json", "--limit", "5"], {
        homeDir: envSetup.homeDir,
        followPollMs: 1,
        maxFollowTicks: 1,
        sleep: async () => {
          await fs.rm(`${followLogFile}.1`, { force: true });
          await fs.rename(followLogFile, `${followLogFile}.1`);
          await fs.writeFile(followLogFile, `${JSON.stringify({
            ts: "2026-12-06T00:00:01.000Z",
            level: "info",
            pid: process.pid,
            component: "server",
            event: "server.ready",
            msg: "x",
            meta: { port: 4242 },
          })}\n`, { mode: 0o600 });
        },
      });
      assert.equal(rotatedFollow.exitCode, 0);
      const rotatedLines = rotatedFollow.stdout.trim().split("\n");
      assert.equal(rotatedLines.length, 6);
      assert.equal(JSON.parse(rotatedLines.at(-1)).meta.port, 4242);

      // Overlap mismatch in --follow when logs are cleared & rewritten between ticks
      let mismatchTick = 0;
      const followMismatch = await runCaptured([...base, "logs", "--follow", "--json"], {
        homeDir: envSetup.homeDir,
        followPollMs: 1,
        maxFollowTicks: 2,
        sleep: async () => {
          mismatchTick += 1;
          if (mismatchTick === 1) {
            await runCaptured([...base, "logs", "--clear"], { homeDir: envSetup.homeDir });
            await runCaptured([...base, "config", "set", "logMaxFiles", "5"], { homeDir: envSetup.homeDir });
          }
        },
      });
      assert.equal(followMismatch.exitCode, 0);
      assert.ok(followMismatch.stdout.includes("cli.command"));

      // Clear via CLI logs --clear and verify empty text / raw / disabled output
      const clearRes = await runCaptured([...base, "--json", "logs", "--clear"], {
        homeDir: envSetup.homeDir,
      });
      assert.equal(clearRes.exitCode, 0);
      assert.ok(JSON.parse(clearRes.stdout).removed >= 1);

      const emptyHuman = await runCaptured([...base, "logs"], { homeDir: envSetup.homeDir });
      assert.equal(emptyHuman.exitCode, 0);
      assert.ok(emptyHuman.stdout.includes("No log entries found."));

      const emptyRaw = await runCaptured([...base, "logs", "--raw"], { homeDir: envSetup.homeDir });
      assert.equal(emptyRaw.exitCode, 0);
      assert.equal(emptyRaw.stdout, "");

      const disabledHuman = await runCaptured([...base, "logs"], {
        homeDir: envSetup.homeDir,
        env: { MAGPIE_MULTI_USAGE_LOG_FILE: "rel.jsonl" },
      });
      assert.equal(disabledHuman.exitCode, 0);
      assert.ok(disabledHuman.stdout.includes("Logging disabled (INVALID_LOG_FILE_ENV)."));
    });
  });

  it("keeps the follow anchor across unstable polls and seeds after an unstable initial read", async () => {
    await withTempDir(async (dir) => {
      const envSetup = await seedStandardEnv(dir, { withMagpieId: "1111111111111111" });
      const base = ["--data-dir", envSetup.dataDir, "--magpie-config-dir", envSetup.magpieDir];
      const entry = (port) => ({
        ts: "2026-12-06T00:00:00.000Z",
        level: "info",
        pid: process.pid,
        component: "server",
        event: "server.ready",
        msg: "x",
        meta: { port },
      });
      const stable = (entries) => ({
        ok: true,
        entries,
        truncated: false,
        skippedInvalid: 0,
        logFilePath: getConfigPaths(envSetup.dataDir).defaultLogFile,
        logDisabledReason: null,
      });
      const unstable = {
        ok: true,
        entries: [],
        truncated: true,
        skippedInvalid: 0,
        logFilePath: getConfigPaths(envSetup.dataDir).defaultLogFile,
        logDisabledReason: null,
        unstable: true,
      };

      const unstableRead = await runCaptured([...base, "logs"], {
        readLogEntries: async () => unstable,
      });
      assert.match(unstableRead.stdout, /Log files changed during the read/);
      const unstableRaw = await runCaptured([...base, "logs", "--raw"], {
        readLogEntries: async () => unstable,
      });
      assert.equal(unstableRaw.stdout, "");

      // An unstable poll after a stable seed must not reset the anchor or replay history.
      const stableSeedReads = [stable([entry(1), entry(2), entry(3)]), unstable, stable([entry(1), entry(2), entry(3), entry(4)])];
      let stableSeedCall = 0;
      const stableSeedFollow = await runCaptured([...base, "logs", "--follow", "--json", "--limit", "2"], {
        homeDir: envSetup.homeDir,
        followPollMs: 1,
        maxFollowTicks: 2,
        sleep: async () => {},
        readLogEntries: async () => {
          const result = stableSeedReads[Math.min(stableSeedCall, stableSeedReads.length - 1)];
          stableSeedCall += 1;
          return result;
        },
      });
      assert.equal(stableSeedFollow.exitCode, 0);
      assert.equal(stableSeedCall, 3);
      const stableSeedPorts = stableSeedFollow.stdout.trim().split("\n").map((line) => JSON.parse(line).meta.port);
      assert.deepEqual(stableSeedPorts, [2, 3, 4]);

      // If the initial bounded seed stays unstable, the first stable poll becomes the seed.
      const unstableSeedReads = [unstable, stable([entry(1), entry(2), entry(3)]), stable([entry(1), entry(2), entry(3), entry(4)])];
      let unstableSeedCall = 0;
      const unstableSeedFollow = await runCaptured([...base, "logs", "--follow", "--json", "--limit", "2"], {
        homeDir: envSetup.homeDir,
        followPollMs: 1,
        maxFollowTicks: 2,
        sleep: async () => {},
        readLogEntries: async () => {
          const result = unstableSeedReads[Math.min(unstableSeedCall, unstableSeedReads.length - 1)];
          unstableSeedCall += 1;
          return result;
        },
      });
      assert.equal(unstableSeedFollow.exitCode, 0);
      assert.equal(unstableSeedCall, 3);
      const unstableSeedPorts = unstableSeedFollow.stdout.trim().split("\n").map((line) => JSON.parse(line).meta.port);
      assert.deepEqual(unstableSeedPorts, [2, 3, 4]);
    });
  });

  it("reports fallback storage and unimported legacy warnings in doctor and commits fallback on config set", async () => {
    if (process.platform === "win32") {
      return;
    }
    await withTempDir(async (dir) => {
      const homeDir = path.join(dir, "home");
      const magpieDir = path.join(homeDir, ".config", "magpie");
      const realShare = path.join(dir, "real-share");
      const localDir = path.join(homeDir, ".local");
      const localShare = path.join(localDir, "share");
      const legacyDir = path.join(localShare, "magpie-multi-usage");
      await fs.mkdir(magpieDir, { recursive: true, mode: 0o700 });
      await fs.writeFile(path.join(magpieDir, "settings.json"), JSON.stringify({ port: 3425 }), { mode: 0o600 });
      await fs.mkdir(localDir, { recursive: true, mode: 0o700 });
      await fs.mkdir(path.join(realShare, "magpie-multi-usage"), { recursive: true, mode: 0o700 });
      await fs.symlink(realShare, localShare);

      const doc = await runCaptured(["--magpie-config-dir", magpieDir, "--json", "doctor"], {
        homeDir,
        env: {},
        platform: "linux",
        fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ ok: true }) }),
      });
      assert.equal(doc.exitCode, 0);
      const report = JSON.parse(doc.stdout);
      const trustCheck = report.checks.find((c) => c.name === "platform_trust");
      const legacyCheck = report.checks.find((c) => c.name === "legacy_storage");
      assert.equal(trustCheck.status, "ok");
      assert.match(trustCheck.message, /Trusted fallback dataDir verified/);
      assert.equal(legacyCheck.status, "warn");
      assert.equal(legacyCheck.code, "SYMLINK");
      // doctor remains zero-write
      await assert.rejects(fs.lstat(path.join(homeDir, ".magpie-multi-usage")), { code: "ENOENT" });

      // Explicit untrusted --data-dir fails closed with structured reason
      const explicitFail = await runCaptured(["--data-dir", legacyDir, "--magpie-config-dir", magpieDir, "--json", "doctor"], {
        homeDir,
        env: {},
        platform: "linux",
        fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ ok: true }) }),
      });
      assert.equal(explicitFail.exitCode, 3);
      const failReport = JSON.parse(explicitFail.stdout);
      const failTrust = failReport.checks.find((c) => c.name === "platform_trust");
      assert.equal(failTrust.status, "fail");
      assert.equal(failTrust.reason, "SYMLINK");

      // config set commits .storage-ready and acknowledges legacy fallback
      const saved = await runCaptured(["--magpie-config-dir", magpieDir, "--json", "config", "set", "deviceName", "MyLinux"], {
        homeDir,
        env: {},
        platform: "linux",
      });
      assert.equal(saved.exitCode, 0);
      const marker = JSON.parse(await fs.readFile(path.join(homeDir, ".magpie-multi-usage", ".storage-ready"), "utf8"));
      assert.equal(marker.legacyAcknowledged, true);
    });
  });
});
