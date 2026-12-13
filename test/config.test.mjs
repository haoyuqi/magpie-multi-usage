import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";
import { buildDeviceManifest } from "../src/aggregator.mjs";
import { PLUGIN_VERSION } from "../src/http-server.mjs";
import {
  acknowledgeLegacyFallback,
  assertIsolatedDataDir,
  clearGitHubToken,
  commitFallbackStorageMarker,
  ConfigError,
  DATA_DIR_ENV,
  DEFAULT_CONFIG,
  DEFAULT_GITHUB_API_BASE_URL,
  getConfigPaths,
  getPublicConfigView,
  GITHUB_API_BASE_ENV,
  GITHUB_TOKEN_ENV,
  loadConfig,
  loadGitHubToken,
  LOG_FILE_ENV,
  LOG_LEVEL_ENV,
  MAGPIE_CONFIG_DIR_ENV,
  maskToken,
  normalizeBranch,
  normalizeDeviceName,
  normalizeLang,
  normalizeLogLevel,
  normalizeLogMaxFiles,
  normalizeLogMaxSizeMb,
  normalizePort,
  normalizePrefix,
  normalizePushIntervalSec,
  normalizeRepo,
  readStorageReadyMarker,
  resolveDataDir,
  resolveEffectiveDataDir,
  resolveGitHubApiBaseUrl,
  resolveMagpieConfigDir,
  resolvePluginDataDir,
  sanitizeConfig,
  saveConfig,
  saveGitHubToken,
  updateConfigAndToken,
  validateGitHubToken,
} from "../src/config.mjs";
import { makeTempDir } from "./helpers/temp-dir.mjs";

async function withTempDir(fn) {
  const dir = await makeTempDir("magpie-multi-usage-cfg-");
  try {
    return await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

describe("package manifest and config", () => {
  it("uses the package version for the service and device manifests", async () => {
    const { version } = JSON.parse(await fs.readFile(new URL("../package.json", import.meta.url), "utf8"));
    const deviceId = "aaaaaaaaaaaaaaaa";
    assert.equal(PLUGIN_VERSION, version);
    assert.equal(buildDeviceManifest({ deviceId }).pluginVersion, version);
    assert.equal(buildDeviceManifest({ deviceId, pluginVersion: "custom" }).pluginVersion, "custom");
  });

  it("declares zero runtime dependencies and zero secret keys in package.json", async () => {
    const pkgPath = path.resolve(import.meta.dirname, "..", "package.json");
    const pkg = JSON.parse(await fs.readFile(pkgPath, "utf8"));

    assert.equal(pkg.type, "module");
    assert.equal(pkg.dependencies, undefined);
    assert.deepEqual(pkg.magpie.permissions, []);
    assert.equal(pkg.magpie.hooks, "./hooks.mjs");

    const optionKeys = Object.keys(pkg.magpie.options);
    for (const forbidden of ["token", "githubToken", "pat", "password", "passphrase", "secret"]) {
      assert.equal(optionKeys.includes(forbidden), false, `Forbidden option key: ${forbidden}`);
    }
  });

  it("adds a three-minute automatic sync default to legacy files and validates every interval choice", async () => {
    await withTempDir(async (dir) => {
      const { configFile } = getConfigPaths(dir);
      await fs.writeFile(configFile, JSON.stringify({ pushIntervalSec: 720, deviceName: "Workstation" }));

      const legacy = await loadConfig(dir);
      assert.equal(legacy.autoSyncIntervalMin, 3);
      assert.equal(legacy.pushIntervalSec, 720);

      for (const [value, expected] of [[0, 0], ["3", 3], [15, 15], [30, 30], [60, 60]]) {
        const saved = await saveConfig(dir, { autoSyncIntervalMin: value });
        assert.equal(saved.autoSyncIntervalMin, expected);
        assert.equal(saved.pushIntervalSec, 720);
        assert.equal(saved.deviceName, "Workstation");
        assert.equal((await getPublicConfigView(dir, { env: {} })).autoSyncIntervalMin, expected);
      }

      for (const invalid of [-1, 5, 65, 3.5, false, null, "", [], "manual"]) {
        await assert.rejects(saveConfig(dir, { autoSyncIntervalMin: invalid }), { code: "INVALID_AUTO_SYNC_INTERVAL" });
      }
      assert.equal((await loadConfig(dir)).autoSyncIntervalMin, 60);
      assert.equal(sanitizeConfig({ autoSyncIntervalMin: 15 }).autoSyncIntervalMin, 15);
    });
  });

  it("resolves isolated dataDir outside ~/.config/magpie with consistent precedence", () => {
    const fakeHome = "/tmp/fake-home";
    assert.equal(
      resolveDataDir({
        optionDataDir: "/tmp/opt-dir",
        env: { MAGPIE_MULTI_USAGE_DATA_DIR: "/tmp/env-dir" },
        homeDir: fakeHome,
      }),
      path.resolve("/tmp/env-dir"),
    );

    assert.equal(
      resolveDataDir({
        optionDataDir: "/tmp/opt-dir",
        env: {},
        homeDir: fakeHome,
      }),
      path.resolve("/tmp/opt-dir"),
    );

    assert.equal(
      resolveDataDir({
        env: { XDG_DATA_HOME: "/tmp/xdg-data" },
        homeDir: fakeHome,
        platform: "linux",
      }),
      path.resolve("/tmp/xdg-data/magpie-multi-usage"),
    );

    const defaultPosix = resolveDataDir({ env: {}, homeDir: fakeHome, platform: "linux" });
    assert.equal(defaultPosix, path.resolve("/tmp/fake-home/.local/share/magpie-multi-usage"));
    assert.equal(defaultPosix.includes(".config/magpie"), false);
  });

  it("validates config fields, drops secret keys, and rejects invalid tokens deterministically", async () => {
    await withTempDir(async (dir) => {
      assert.throws(() => sanitizeConfig({ repo: "https://github.com/a/b" }), (err) => {
        assert.ok(err instanceof ConfigError);
        assert.equal(err.code, "INVALID_REPO");
        return true;
      });
      assert.throws(() => sanitizeConfig({ prefix: "devices/../secrets" }), (err) => {
        assert.ok(err instanceof ConfigError);
        assert.equal(err.code, "INVALID_PREFIX");
        return true;
      });
      assert.throws(() => sanitizeConfig({ branch: "main..bad" }), (err) => {
        assert.ok(err instanceof ConfigError);
        assert.equal(err.code, "INVALID_BRANCH");
        return true;
      });
      assert.throws(() => sanitizeConfig({ pushIntervalSec: 5 }), (err) => {
        assert.ok(err instanceof ConfigError);
        assert.equal(err.code, "INVALID_PUSH_INTERVAL");
        return true;
      });
      assert.throws(() => sanitizeConfig({ lang: "fr" }), (err) => {
        assert.ok(err instanceof ConfigError);
        assert.equal(err.code, "INVALID_LANG");
        return true;
      });
      assert.equal(sanitizeConfig({ lang: "zh" }).lang, "zh");
      assert.equal(sanitizeConfig({}).lang, "auto");

      // Repeated control-character checks must never suffer from stateful /g regex lastIndex.
      for (let i = 0; i < 4; i += 1) {
        assert.throws(() => validateGitHubToken("bad\u0007token"), (err) => {
          assert.ok(err instanceof ConfigError);
          assert.equal(err.code, "INVALID_TOKEN");
          return true;
        });
      }

      const saved = await saveConfig(dir, {
        repo: "haoyuqi/private-usage-stats",
        prefix: "/custom/devices/",
        deviceName: "workstation\u0000",
        pushEnabled: false,
        githubToken: "ghp_should_never_be_in_config",
        pat: "secret_should_never_be_in_config",
      });

      assert.equal(saved.repo, "haoyuqi/private-usage-stats");
      assert.equal(saved.prefix, "custom/devices");
      assert.equal(saved.deviceName, "workstation");
      assert.equal(saved.pushEnabled, false);
      assert.equal("githubToken" in saved, false);
      assert.equal("pat" in saved, false);

      const rawText = await fs.readFile(getConfigPaths(dir).configFile, "utf8");
      assert.equal(rawText.includes("ghp_should_never_be_in_config"), false);
      assert.equal(rawText.includes("secret_should_never_be_in_config"), false);
    });
  });

  it("refuses to silently overwrite a corrupted config.json", async () => {
    await withTempDir(async (dir) => {
      const { configFile } = getConfigPaths(dir);
      await fs.writeFile(configFile, "{corrupt", "utf8");

      await assert.rejects(() => loadConfig(dir), (err) => {
        assert.ok(err instanceof ConfigError);
        assert.equal(err.code, "CONFIG_READ_ERROR");
        return true;
      });
    });
  });

  it("enforces 0600 credentials.json permissions and never echoes raw token in public view", async () => {
    await withTempDir(async (dir) => {
      const empty = await loadGitHubToken(dir, { env: {} });
      assert.deepEqual(empty, { token: "", source: "none" });

      const rawToken = "github_pat_11ABCDEF0123456789_XYZ9";
      const result = await saveGitHubToken(dir, rawToken);
      assert.equal(result.tokenConfigured, true);
      assert.equal(result.tokenHint, "gith...XYZ9");
      assert.equal(maskToken("short"), "***");

      const { credentialsFile } = getConfigPaths(dir);
      if (process.platform !== "win32") {
        const stat = await fs.stat(credentialsFile);
        assert.equal(stat.mode & 0o777, 0o600);
      }

      const fromFile = await loadGitHubToken(dir, { env: {} });
      assert.deepEqual(fromFile, { token: rawToken, source: "file" });

      if (process.platform !== "win32") {
        await fs.chmod(credentialsFile, 0o644);
        await assert.rejects(() => loadGitHubToken(dir, { env: {} }), (err) => {
          assert.ok(err instanceof ConfigError);
          assert.equal(err.code, "CREDENTIALS_INSECURE_PERMISSIONS");
          return true;
        });
        await fs.chmod(credentialsFile, 0o600);
      }

      const envToken = "github_pat_ENV_OVERRIDE_9876";
      const fromEnv = await loadGitHubToken(dir, { env: { [GITHUB_TOKEN_ENV]: envToken } });
      assert.deepEqual(fromEnv, { token: envToken, source: "env" });

      const publicView = await getPublicConfigView(dir, {
        deviceId: "a1b2c3d4e5f60708",
        env: {},
      });
      assert.equal(publicView.port, DEFAULT_CONFIG.port);
      assert.equal(publicView.tokenConfigured, true);
      assert.equal(publicView.tokenSource, "file");
      assert.equal(publicView.tokenHint, "gith...XYZ9");
      assert.equal(JSON.stringify(publicView).includes(rawToken), false);

      const cleared = await clearGitHubToken(dir);
      assert.deepEqual(cleared, { removed: true });
      const clearedAgain = await clearGitHubToken(dir);
      assert.deepEqual(clearedAgain, { removed: false });
      const afterClear = await loadGitHubToken(dir, { env: {} });
      assert.deepEqual(afterClear, { token: "", source: "none" });

      await fs.writeFile(credentialsFile, "{bad", { encoding: "utf8", mode: 0o600 });
      await assert.rejects(() => loadGitHubToken(dir, { env: {} }), (err) => {
        assert.ok(err instanceof ConfigError);
        assert.equal(err.code, "CREDENTIALS_READ_ERROR");
        return true;
      });
    });
  });

  it("resolves the read-only Magpie config directory with explicit, XDG, and home fallbacks", () => {
    assert.equal(
      resolveMagpieConfigDir({ env: { [MAGPIE_CONFIG_DIR_ENV]: "  /tmp/explicit-magpie  " }, homeDir: "/tmp/home" }),
      path.resolve("/tmp/explicit-magpie"),
    );
    assert.equal(
      resolveMagpieConfigDir({ env: { [MAGPIE_CONFIG_DIR_ENV]: "" , XDG_CONFIG_HOME: "  /tmp/xdg-config " }, homeDir: "/tmp/home" }),
      path.resolve("/tmp/xdg-config", "magpie"),
    );
    assert.equal(
      resolveMagpieConfigDir({ env: { [MAGPIE_CONFIG_DIR_ENV]: 42, XDG_CONFIG_HOME: 42 }, homeDir: "/tmp/home" }),
      path.resolve("/tmp/home", ".config", "magpie"),
    );
    assert.equal(
      resolveMagpieConfigDir({ env: {}, homeDir: "/tmp/home" }),
      path.resolve("/tmp/home", ".config", "magpie"),
    );
  });

  it("resolves the Windows data directory from LOCALAPPDATA or the home fallback", () => {
    assert.equal(
      resolveDataDir({
        env: { LOCALAPPDATA: "  C:/Users/Dev/AppData/Local " },
        homeDir: "C:/Users/Dev",
        platform: "win32",
      }),
      path.resolve("C:/Users/Dev/AppData/Local", "magpie-multi-usage"),
    );
    assert.equal(
      resolveDataDir({ env: { LOCALAPPDATA: "" }, homeDir: "C:/Users/Dev", platform: "win32" }),
      path.resolve("C:/Users/Dev", "AppData", "Local", "magpie-multi-usage"),
    );
    assert.equal(
      resolveDataDir({ env: { LOCALAPPDATA: 42 }, homeDir: "C:/Users/Dev", platform: "win32" }),
      path.resolve("C:/Users/Dev", "AppData", "Local", "magpie-multi-usage"),
    );
  });

  it("normalizes repository, branch, prefix, device name, language, port, and interval values", () => {
    assert.equal(normalizeRepo(undefined), "");
    assert.equal(normalizeRepo(null), "");
    assert.equal(normalizeRepo("   "), "");
    assert.equal(normalizeRepo("  owner/repo  "), "owner/repo");
    assert.throws(() => normalizeRepo(42), { code: "INVALID_REPO" });
    assert.throws(() => normalizeRepo("./repo"), { code: "INVALID_REPO" });
    assert.throws(() => normalizeRepo("owner/../repo"), { code: "INVALID_REPO" });
    assert.throws(() => normalizeRepo("owner"), { code: "INVALID_REPO" });

    assert.equal(normalizeBranch(undefined), "");
    assert.equal(normalizeBranch(null), "");
    assert.equal(normalizeBranch("   "), "");
    assert.equal(normalizeBranch("  feature/cov-support  "), "feature/cov-support");
    assert.throws(() => normalizeBranch(42), { code: "INVALID_BRANCH" });
    assert.throws(() => normalizeBranch("/main"), { code: "INVALID_BRANCH" });
    assert.throws(() => normalizeBranch("main/"), { code: "INVALID_BRANCH" });
    assert.throws(() => normalizeBranch("-main"), { code: "INVALID_BRANCH" });
    assert.throws(() => normalizeBranch("a..b"), { code: "INVALID_BRANCH" });
    assert.throws(() => normalizeBranch("a//b"), { code: "INVALID_BRANCH" });
    assert.throws(() => normalizeBranch("main.lock"), { code: "INVALID_BRANCH" });

    assert.equal(normalizePrefix(null), DEFAULT_CONFIG.prefix);
    assert.equal(normalizePrefix("   "), DEFAULT_CONFIG.prefix);
    assert.equal(normalizePrefix("///"), DEFAULT_CONFIG.prefix);
    assert.equal(normalizePrefix("  /custom/devices/  "), "custom/devices");
    assert.throws(() => normalizePrefix(42), { code: "INVALID_PREFIX" });
    assert.throws(() => normalizePrefix("devices\\windows"), { code: "INVALID_PREFIX" });
    assert.throws(() => normalizePrefix("devices//nested"), { code: "INVALID_PREFIX" });
    assert.throws(() => normalizePrefix("devices/./nested"), { code: "INVALID_PREFIX" });

    assert.equal(normalizeDeviceName(null), "");
    assert.equal(normalizeDeviceName("  Workstation\u0007  "), "Workstation");
    assert.throws(() => normalizeDeviceName(42), { code: "INVALID_DEVICE_NAME" });

    assert.equal(normalizeLang(null), DEFAULT_CONFIG.lang);
    assert.equal(normalizeLang(""), DEFAULT_CONFIG.lang);
    assert.equal(normalizeLang(undefined, "zh"), "zh");
    assert.equal(normalizeLang(" EN "), "en");
    assert.throws(() => normalizeLang(42), { code: "INVALID_LANG" });

    assert.equal(normalizePort(null), DEFAULT_CONFIG.port);
    assert.equal(normalizePort(""), DEFAULT_CONFIG.port);
    assert.equal(normalizePort(undefined, 3000), 3000);
    assert.equal(normalizePort("8080"), 8080);
    assert.throws(() => normalizePort(1023), { code: "INVALID_PORT" });
    assert.throws(() => normalizePort(70000), { code: "INVALID_PORT" });
    assert.throws(() => normalizePort("not-a-port"), { code: "INVALID_PORT" });
    assert.throws(() => normalizePort(1.5), { code: "INVALID_PORT" });

    assert.equal(normalizePushIntervalSec(undefined), DEFAULT_CONFIG.pushIntervalSec);
    assert.equal(normalizePushIntervalSec(""), DEFAULT_CONFIG.pushIntervalSec);
    assert.equal(normalizePushIntervalSec("120"), 120);
    assert.throws(() => normalizePushIntervalSec(29), { code: "INVALID_PUSH_INTERVAL" });
    assert.throws(() => normalizePushIntervalSec("later"), { code: "INVALID_PUSH_INTERVAL" });
  });

  it("rejects non-object configuration and non-boolean flags, keeping defaults for null language", () => {
    for (const invalid of [null, [], "config", 42]) {
      assert.throws(() => sanitizeConfig(invalid), { code: "INVALID_CONFIG" });
    }
    assert.throws(() => sanitizeConfig({ pushEnabled: "yes" }), { code: "INVALID_BOOLEAN" });
    assert.throws(() => sanitizeConfig({ filterForwarded: 1 }), { code: "INVALID_BOOLEAN" });

    const withNullLang = sanitizeConfig({}, { ...DEFAULT_CONFIG, lang: null });
    assert.equal(withNullLang.lang, DEFAULT_CONFIG.lang);
  });

  it("validates tokens and masks non-string values without leaking secrets", async () => {
    assert.throws(() => validateGitHubToken(""), { code: "INVALID_TOKEN" });
    assert.throws(() => validateGitHubToken("   "), { code: "INVALID_TOKEN" });
    assert.throws(() => validateGitHubToken(null), { code: "INVALID_TOKEN" });
    assert.throws(() => validateGitHubToken(42), { code: "INVALID_TOKEN" });
    assert.throws(() => validateGitHubToken("token with spaces"), { code: "INVALID_TOKEN" });
    assert.equal(validateGitHubToken("  github_pat_value  "), "github_pat_value");

    assert.equal(maskToken(null), "");
    assert.equal(maskToken(42), "");
    assert.equal(maskToken("   "), "");
    assert.equal(maskToken("12345678"), "***");
    assert.equal(maskToken("abcdefghij"), "abcd...ghij");
  });

  it("rejects malformed credentials files and treats absent tokens as unconfigured", async () => {
    await withTempDir(async (dir) => {
      const { credentialsFile } = getConfigPaths(dir);
      await fs.mkdir(dir, { recursive: true });

      for (const body of ["null", "[]", '"token"']) {
        await fs.writeFile(credentialsFile, body, { encoding: "utf8", mode: 0o600 });
        await fs.chmod(credentialsFile, 0o600);
        await assert.rejects(() => loadGitHubToken(dir, { env: {} }), (err) => {
          assert.ok(err instanceof ConfigError);
          assert.equal(err.code, "CREDENTIALS_INVALID");
          return true;
        });
      }

      await fs.writeFile(
        credentialsFile,
        JSON.stringify({ githubToken: 42 }),
        { encoding: "utf8", mode: 0o600 },
      );
      await fs.chmod(credentialsFile, 0o600);
      await assert.rejects(() => loadGitHubToken(dir, { env: {} }), (err) => {
        assert.ok(err instanceof ConfigError);
        assert.equal(err.code, "CREDENTIALS_INVALID");
        return true;
      });

      await fs.writeFile(
        credentialsFile,
        JSON.stringify({ githubToken: "   ", updatedAt: "2026-11-28T00:00:00.000Z" }),
        { encoding: "utf8", mode: 0o600 },
      );
      await fs.chmod(credentialsFile, 0o600);
      assert.deepEqual(await loadGitHubToken(dir, { env: {} }), { token: "", source: "none" });

      await fs.writeFile(
        credentialsFile,
        JSON.stringify({ updatedAt: "2026-11-28T00:00:00.000Z" }),
        { encoding: "utf8", mode: 0o600 },
      );
      await fs.chmod(credentialsFile, 0o600);
      assert.deepEqual(await loadGitHubToken(dir, { env: {} }), { token: "", source: "none" });
    });
  });

  it("propagates unlink failures other than ENOENT when clearing credentials", async () => {
    await withTempDir(async (dir) => {
      const { credentialsFile } = getConfigPaths(dir);
      await fs.mkdir(credentialsFile, { recursive: true });
      await fs.writeFile(path.join(credentialsFile, "child"), "x", "utf8");

      await assert.rejects(() => clearGitHubToken(dir), (err) => {
        assert.ok(err instanceof Error);
        assert.notEqual(err.code, "ENOENT");
        return true;
      });
    });
  });

  it("round-trips a persisted config and validates an explicit port", async () => {
    await withTempDir(async (dir) => {
      assert.equal(sanitizeConfig({ port: "9000" }).port, 9000);
      assert.throws(() => sanitizeConfig({ port: 80 }), { code: "INVALID_PORT" });

      await saveConfig(dir, { repo: "owner/private-usage", port: 18900 });
      const loaded = await loadConfig(dir);
      assert.equal(loaded.repo, "owner/private-usage");
      assert.equal(loaded.port, 18900);
      assert.equal(loaded.lang, DEFAULT_CONFIG.lang);

      const withDefaults = await loadConfig(dir, { defaults: { deviceName: "Defaults Node", lang: "zh" } });
      assert.equal(withDefaults.deviceName, "");
      assert.equal(withDefaults.lang, DEFAULT_CONFIG.lang);

      // Defaults only fill fields that are absent from the persisted config.
      const defaultsDir = path.join(dir, "defaults-only");
      await fs.mkdir(defaultsDir, { recursive: true });
      await fs.writeFile(
        path.join(defaultsDir, "config.json"),
        JSON.stringify({ repo: "owner/from-disk" }),
        { encoding: "utf8", mode: 0o600 },
      );
      const filled = await loadConfig(defaultsDir, {
        defaults: { deviceName: "Defaults Node", lang: "zh" },
      });
      assert.equal(filled.repo, "owner/from-disk");
      assert.equal(filled.deviceName, "Defaults Node");
      assert.equal(filled.lang, "zh");
    });
  });

  it("rejects a credential path with a non-directory parent on every platform", async () => {
    await withTempDir(async (dir) => {
      const asFile = path.join(dir, "data-dir-is-a-file");
      await fs.writeFile(asFile, "not a directory", "utf8");

      await assert.rejects(() => loadGitHubToken(asFile, { env: {} }), (err) => {
        assert.ok(err instanceof ConfigError);
        assert.equal(err.code, "CREDENTIALS_READ_ERROR");
        return true;
      });
    });
  });
});

describe("resolveGitHubApiBaseUrl", () => {
  it("prefers the explicit argument over the env var and the default", () => {
    const env = { [GITHUB_API_BASE_ENV]: "http://env.example" };
    assert.equal(
      resolveGitHubApiBaseUrl(env, "  http://explicit.example  "),
      "http://explicit.example",
    );
  });

  it("resolves the env override as an absolute http or https URL", () => {
    assert.equal(resolveGitHubApiBaseUrl({ [GITHUB_API_BASE_ENV]: "http://127.0.0.1:8089" }), "http://127.0.0.1:8089/");
    assert.equal(
      resolveGitHubApiBaseUrl({ [GITHUB_API_BASE_ENV]: "https://ghe.example.com/api/v3" }),
      "https://ghe.example.com/api/v3",
    );
  });

  it("falls back to the public GitHub default when unset, empty, or non-string", () => {
    assert.equal(resolveGitHubApiBaseUrl({}), DEFAULT_GITHUB_API_BASE_URL);
    assert.equal(resolveGitHubApiBaseUrl({ [GITHUB_API_BASE_ENV]: "" }), DEFAULT_GITHUB_API_BASE_URL);
    assert.equal(resolveGitHubApiBaseUrl({ [GITHUB_API_BASE_ENV]: "   " }), DEFAULT_GITHUB_API_BASE_URL);
    assert.equal(resolveGitHubApiBaseUrl({ [GITHUB_API_BASE_ENV]: 42 }), DEFAULT_GITHUB_API_BASE_URL);
    assert.equal(resolveGitHubApiBaseUrl(undefined), DEFAULT_GITHUB_API_BASE_URL);
  });

  it("rejects an unparseable override with GITHUB_API_BASE_INVALID without echoing the raw value", () => {
    // A mistyped base can embed a credential; the error must name the
    // variable but never echo the raw value.
    const leaky = "https://github_pat_leaky_sentinel_9999@@@not a url";
    assert.throws(() => resolveGitHubApiBaseUrl({ [GITHUB_API_BASE_ENV]: leaky }), (err) => {
      assert.ok(err instanceof ConfigError);
      assert.equal(err.code, "GITHUB_API_BASE_INVALID");
      assert.ok(err.message.includes(GITHUB_API_BASE_ENV));
      assert.equal(err.message.includes("github_pat_leaky_sentinel_9999"), false);
      return true;
    });
  });

  it("rejects non-http(s) protocols with GITHUB_API_BASE_INVALID", () => {
    assert.throws(() => resolveGitHubApiBaseUrl({ [GITHUB_API_BASE_ENV]: "ftp://example.com" }), (err) => {
      assert.ok(err instanceof ConfigError);
      assert.equal(err.code, "GITHUB_API_BASE_INVALID");
      return true;
    });
  });

  it("rejects userinfo, query strings, and fragments with GITHUB_API_BASE_INVALID", () => {
    for (const value of [
      "https://user:password@ghe.example.com/api/v3",
      "https://ghe.example.com/api/v3?token=x",
      "https://ghe.example.com/api/v3?token",
      "https://ghe.example.com/api/v3?",
      "https://ghe.example.com/api/v3#section",
      "https://ghe.example.com/api/v3#",
    ]) {
      assert.throws(() => resolveGitHubApiBaseUrl({ [GITHUB_API_BASE_ENV]: value }), (err) => {
        assert.ok(err instanceof ConfigError);
        assert.equal(err.code, "GITHUB_API_BASE_INVALID");
        return true;
      }, `expected rejection for ${value}`);
    }
  });
});

describe("assertIsolatedDataDir and updateConfigAndToken", () => {
  it("protects host, effective environment, XDG and home roots together", async () => {
    await withTempDir(async (tempDir) => {
      const dir = await fs.realpath(tempDir);
      const homeDir = path.join(dir, "home");
      const host = path.join(dir, "host");
      const explicit = path.join(dir, "configured");
      const xdg = path.join(dir, "xdg");
      const env = { [MAGPIE_CONFIG_DIR_ENV]: explicit, XDG_CONFIG_HOME: xdg };
      const options = { magpieConfigDir: host, homeDir, env };
      for (const root of [host, explicit, path.join(xdg, "magpie"), path.join(homeDir, ".config", "magpie")]) {
        await assert.rejects(assertIsolatedDataDir(path.join(root, "plugin"), options), {
          code: "DATA_DIR_INSIDE_MAGPIE",
        });
        await assert.rejects(fs.lstat(root), { code: "ENOENT" });
      }

      const dataDir = path.join(dir, "data");
      for (const storageDir of ["local-months", "remote-cache"]) {
        const nestedHost = path.join(dataDir, storageDir, "host");
        await assert.rejects(assertIsolatedDataDir(dataDir, {
          ...options,
          knownHostDirs: [nestedHost],
        }), { code: "DATA_DIR_INSIDE_MAGPIE" });
      }
      for (const separateHost of [path.join(dataDir, "host"), path.join(dir, "sibling-host")]) {
        const validated = await assertIsolatedDataDir(dataDir, { ...options, knownHostDirs: [separateHost] });
        assert.equal(validated, dataDir);
      }
      await assert.rejects(fs.lstat(dataDir), { code: "ENOENT" });
    });
  });

  it("canonicalizes the OS data base and preserves explicit data directory spelling for validation", async () => {
    await withTempDir(async (tempDir) => {
      const dir = await fs.realpath(tempDir);
      const base = path.join(dir, "data-base");
      const alias = path.join(dir, "alias");
      await fs.mkdir(base, { mode: 0o700 });
      await fs.symlink(base, alias, process.platform === "win32" ? "junction" : "dir");
      const env = { XDG_DATA_HOME: alias };
      const implicit = await resolvePluginDataDir({ env, platform: "linux" });
      assert.equal(implicit, path.join(base, "magpie-multi-usage"));
      assert.equal(await assertIsolatedDataDir(implicit, { env, homeDir: dir }), implicit);

      const explicit = path.join(alias, "plugin");
      assert.equal(await resolvePluginDataDir({ optionDataDir: explicit, env, platform: "linux" }), explicit);
      assert.equal(await resolvePluginDataDir({ optionDataDir: base, env: { [DATA_DIR_ENV]: explicit } }), explicit);
      await assert.rejects(assertIsolatedDataDir(explicit, { env, homeDir: dir }), { code: "INSECURE_PATH" });
    });
  });

  it("rejects data directories inside effective or default Magpie config dirs and symlinks to them", async () => {
    await withTempDir(async (dir) => {
      const homeDir = path.join(dir, "home");
      const defaultMagpie = path.join(homeDir, ".config", "magpie");
      const overrideMagpie = path.join(dir, "override-magpie");
      await fs.mkdir(defaultMagpie, { recursive: true, mode: 0o700 });
      await fs.mkdir(overrideMagpie, { recursive: true, mode: 0o700 });

      const cleanDataDir = path.join(dir, "plugin-data");
      const resolvedClean = await assertIsolatedDataDir(cleanDataDir, {
        homeDir,
        env: {},
        ensureDir: false,
      });
      assert.equal(resolvedClean, path.resolve(cleanDataDir));
      await assert.rejects(() => fs.stat(cleanDataDir), { code: "ENOENT" });

      await assert.rejects(
        () => assertIsolatedDataDir(path.join(overrideMagpie, "nested"), {
          homeDir,
          magpieConfigDir: overrideMagpie,
          env: {},
        }),
        { code: "DATA_DIR_INSIDE_MAGPIE" },
      );

      await assert.rejects(
        () => assertIsolatedDataDir(path.join(defaultMagpie, "sub"), {
          homeDir,
          magpieConfigDir: overrideMagpie,
          env: { [MAGPIE_CONFIG_DIR_ENV]: overrideMagpie },
        }),
        { code: "DATA_DIR_INSIDE_MAGPIE" },
      );

      if (process.platform !== "win32") {
        const symDataDir = path.join(dir, "sym-data");
        await fs.symlink(defaultMagpie, symDataDir);
        await assert.rejects(
          () => assertIsolatedDataDir(symDataDir, { homeDir, env: {} }),
          { code: "INSECURE_PATH" },
        );
      }
    });
  });

  it("serializes config+token writes and rolls back credentials on config save failure", async () => {
    await withTempDir(async (dir) => {
      const dataDir = path.join(dir, "data");
      await saveConfig(dataDir, { repo: "owner/initial", pushIntervalSec: 300 });
      const prevToken = "github_pat_prev_token_1111";
      await saveGitHubToken(dataDir, prevToken);

      await assert.rejects(
        () => updateConfigAndToken(dataDir, {
          patch: { repo: "owner/updated" },
          githubToken: "github_pat_new_token_2222",
          saveConfigImpl: async () => {
            throw new Error("simulated disk failure");
          },
        }),
        (err) => {
          assert.ok(err instanceof ConfigError);
          assert.equal(err.code, "CONFIG_PARTIAL_WRITE");
          assert.equal(err.rolledBack, true);
          return true;
        },
      );

      assert.equal((await loadGitHubToken(dataDir, { env: {} })).token, prevToken);
      assert.equal((await loadConfig(dataDir)).repo, "owner/initial");

      await clearGitHubToken(dataDir);
      await assert.rejects(
        () => updateConfigAndToken(dataDir, {
          patch: { repo: "owner/updated" },
          githubToken: "github_pat_fresh_token_3333",
          saveConfigImpl: async () => {
            throw new Error("simulated disk failure");
          },
        }),
        (err) => err instanceof ConfigError && err.code === "CONFIG_PARTIAL_WRITE" && err.rolledBack === true,
      );
      assert.equal((await loadGitHubToken(dataDir, { env: {} })).token, "");

      const cleared = await updateConfigAndToken(dataDir, { clearToken: true });
      assert.equal(cleared.tokenRemoved, false);

      // Non-ENOENT credential read failure inside updateConfigAndToken must propagate.
      await fs.mkdir(getConfigPaths(dataDir).credentialsFile, { recursive: true, mode: 0o700 });
      await assert.rejects(
        () => updateConfigAndToken(dataDir, { patch: { repo: "owner/other" }, githubToken: "fixture_token" }),
        (err) => ["EISDIR", "EPERM", "INSECURE_PATH"].includes(err.code),
      );
    });
  });

  it("refuses an aliased rollback snapshot and skips credential reads for config-only updates", async () => {
    await withTempDir(async (tempDir) => {
      const dir = await fs.realpath(tempDir);
      const dataDir = path.join(dir, "plugin");
      const unrelatedFile = path.join(dir, "fixture.txt");
      await saveConfig(dataDir, { repo: "owner/initial" });
      await fs.writeFile(unrelatedFile, "unrelated fixture content\n", { mode: 0o600 });
      await fs.link(unrelatedFile, getConfigPaths(dataDir).credentialsFile);

      await assert.rejects(updateConfigAndToken(dataDir, {
        patch: { repo: "owner/refused" },
        githubToken: "fixture_new_token",
      }), { code: "INSECURE_PATH" });
      assert.equal((await loadConfig(dataDir)).repo, "owner/initial");
      assert.equal(await fs.readFile(unrelatedFile, "utf8"), "unrelated fixture content\n");
      assert.equal((await fs.lstat(unrelatedFile)).nlink, 2);

      const saved = await updateConfigAndToken(dataDir, { patch: { repo: "owner/config-only" } });
      assert.equal(saved.config.repo, "owner/config-only");
      assert.equal((await fs.lstat(unrelatedFile)).nlink, 2);
    });
  });

  it("defaults logging off with 2 MiB x 3 retention, validates log fields, and runs afterSave under .config.lock", async () => {
    await withTempDir(async (dir) => {
      assert.equal(DEFAULT_CONFIG.logLevel, "off");
      assert.equal(DEFAULT_CONFIG.logMaxSizeMb, 2);
      assert.equal(DEFAULT_CONFIG.logMaxFiles, 3);
      assert.equal(LOG_LEVEL_ENV, "MAGPIE_MULTI_USAGE_LOG_LEVEL");
      assert.equal(LOG_FILE_ENV, "MAGPIE_MULTI_USAGE_LOG_FILE");

      const dataDir = path.join(dir, "log-cfg-data");
      const paths = getConfigPaths(dataDir);
      assert.equal(paths.logsDir, path.join(path.resolve(dataDir), "logs"));
      assert.equal(paths.defaultLogFile, path.join(path.resolve(dataDir), "logs", "plugin.jsonl"));

      const defaults = await loadConfig(dataDir);
      assert.equal(defaults.logLevel, "off");
      assert.equal(defaults.logMaxSizeMb, 2);
      assert.equal(defaults.logMaxFiles, 3);

      for (const [lvl, expected] of [["OFF", "off"], ["error", "error"], ["WARN", "warn"], ["info", "info"], [" debug ", "debug"]]) {
        assert.equal(normalizeLogLevel(lvl), expected);
      }
      for (const badLvl of ["", "trace", 123, null, false]) {
        assert.throws(() => normalizeLogLevel(badLvl), { code: "INVALID_LOG_LEVEL" });
      }
      for (const [mb, expected] of [[1, 1], ["2", 2], [5, 5], ["10", 10]]) {
        assert.equal(normalizeLogMaxSizeMb(mb), expected);
      }
      for (const badMb of [0, 3, 2.5, false, null, "", "large"]) {
        assert.throws(() => normalizeLogMaxSizeMb(badMb), { code: "INVALID_LOG_MAX_SIZE_MB" });
      }
      for (const [cnt, expected] of [[1, 1], ["3", 3], [5, 5], ["10", 10]]) {
        assert.equal(normalizeLogMaxFiles(cnt), expected);
      }
      for (const badCnt of [0, 2, 4, 20, false, null, ""]) {
        assert.throws(() => normalizeLogMaxFiles(badCnt), { code: "INVALID_LOG_MAX_FILES" });
      }

      let afterSaveObserved = null;
      const updated = await updateConfigAndToken(dataDir, {
        patch: { logLevel: "info", logMaxSizeMb: "5", logMaxFiles: "10" },
        afterSave: async (saved) => {
          afterSaveObserved = saved;
          return { retentionApplied: true };
        },
      });
      assert.equal(afterSaveObserved.logLevel, "info");
      assert.equal(updated.config.logMaxSizeMb, 5);
      assert.equal(updated.config.logMaxFiles, 10);
      assert.deepEqual(updated.afterSaveResult, { retentionApplied: true });
    });
  });

  it("resolves trusted fallback data directories on macOS and Linux, stays sticky, and keeps explicit overrides strict", async () => {
    if (process.platform === "win32") {
      return;
    }
    await withTempDir(async (baseDir) => {
      const homeDir = path.join(baseDir, "home");
      const libDir = path.join(homeDir, "Library");
      const appSupport = path.join(libDir, "Application Support");
      const localShare = path.join(homeDir, ".local", "share");
      const legacyDir = path.join(localShare, "magpie-multi-usage");
      await fs.mkdir(appSupport, { recursive: true, mode: 0o700 });
      await fs.mkdir(legacyDir, { recursive: true, mode: 0o700 });

      const makeRejectingVerifier = (rejectedPrefix, reason, mode) => async (targetPath) => {
        if (targetPath === rejectedPrefix || targetPath.startsWith(`${rejectedPrefix}${path.sep}`)) {
          const err = new Error(`Unsafe or symlinked path rejected: ${rejectedPrefix}`);
          err.code = "INSECURE_PATH";
          err.reason = reason;
          err.failedPath = rejectedPrefix;
          err.mode = mode;
          throw err;
        }
        return { canonicalPath: targetPath, deepestExisting: targetPath, exists: true };
      };

      const rejectWorldShare = makeRejectingVerifier(localShare, "WORLD_WRITABLE_ANCESTOR", "0777");
      const macRes = await resolveEffectiveDataDir({
        env: {},
        homeDir,
        platform: "darwin",
        verifyAncestorsImpl: rejectWorldShare,
      });
      assert.equal(macRes.source, "fallback");
      assert.equal(macRes.fallbackUsed, true);
      assert.equal(macRes.dataDir, path.join(appSupport, "magpie-multi-usage"));
      assert.equal(macRes.legacyUnimported?.path, legacyDir);
      assert.equal(macRes.legacyUnimported?.reason, "WORLD_WRITABLE_ANCESTOR");
      assert.equal(macRes.legacyUnimported?.mode, "0777");
      assert.equal(macRes.legacyUnimported?.acknowledged, false);

      const committed = await commitFallbackStorageMarker(macRes.dataDir, {
        legacyUnimported: macRes.legacyUnimported,
        env: {},
        homeDir,
        platform: "darwin",
      });
      assert.equal(committed.version, 1);
      assert.deepEqual(await commitFallbackStorageMarker(macRes.dataDir, { env: {}, homeDir, platform: "darwin" }), committed);

      // Even after ~/.local/share becomes trusted again, committed fallback stays sticky
      const stickyRes = await resolveEffectiveDataDir({ env: {}, homeDir, platform: "darwin" });
      assert.equal(stickyRes.dataDir, macRes.dataDir);
      assert.equal(stickyRes.legacyUnimported?.acknowledged, false);

      assert.equal(await acknowledgeLegacyFallback(macRes.dataDir), true);
      assert.equal(await acknowledgeLegacyFallback(macRes.dataDir), false);
      const ackedMarker = await readStorageReadyMarker(macRes.dataDir);
      assert.equal(ackedMarker.legacyAcknowledged, true);
      const ackedRes = await resolveEffectiveDataDir({ env: {}, homeDir, platform: "darwin" });
      assert.equal(ackedRes.legacyUnimported?.acknowledged, true);

      // Linux: 0775 ~/.local/share (umask 0002) -> falls back to ~/.magpie-multi-usage
      const rejectGroupShare = makeRejectingVerifier(localShare, "GROUP_WRITABLE_ANCESTOR", "0775");
      const linuxRes = await resolveEffectiveDataDir({
        env: {},
        homeDir,
        platform: "linux",
        verifyAncestorsImpl: rejectGroupShare,
      });
      assert.equal(linuxRes.source, "fallback");
      assert.equal(linuxRes.fallbackUsed, true);
      assert.equal(linuxRes.dataDir, path.join(homeDir, ".magpie-multi-usage"));
      assert.equal(linuxRes.legacyUnimported?.reason, "GROUP_WRITABLE_ANCESTOR");
      assert.equal(linuxRes.legacyUnimported?.mode, "0775");

      // Explicit XDG_DATA_HOME and explicit optionDataDir never fall back
      await assert.rejects(
        () => resolveEffectiveDataDir({
          env: { XDG_DATA_HOME: localShare },
          homeDir,
          platform: "linux",
          verifyAncestorsImpl: rejectGroupShare,
        }),
        (err) => err.code === "INSECURE_PATH" && err.reason === "GROUP_WRITABLE_ANCESTOR",
      );
      await assert.rejects(
        () => resolveEffectiveDataDir({
          optionDataDir: legacyDir,
          env: {},
          homeDir,
          platform: "linux",
          verifyAncestorsImpl: rejectGroupShare,
        }),
        { code: "INSECURE_PATH" },
      );
      const explicitOk = await resolveEffectiveDataDir({
        optionDataDir: path.join(baseDir, "explicit-ok"),
        env: {},
        homeDir,
        platform: "linux",
      });
      assert.equal(explicitOk.source, "explicit");
      assert.equal(explicitOk.fallbackUsed, false);

      const envExplicitOk = await resolveEffectiveDataDir({
        env: { [DATA_DIR_ENV]: path.join(baseDir, "env-explicit-ok") },
        homeDir,
        platform: "linux",
      });
      assert.equal(envExplicitOk.source, "explicit");
      assert.equal(envExplicitOk.fallbackUsed, false);

      // Healthy existing ~/.local/share/magpie-multi-usage is preserved on macOS when no fallback is committed
      const home2 = path.join(baseDir, "home2");
      const healthyLegacy = path.join(home2, ".local", "share", "magpie-multi-usage");
      await fs.mkdir(healthyLegacy, { recursive: true, mode: 0o700 });
      await fs.writeFile(path.join(healthyLegacy, "config.json"), "{}", { mode: 0o600 });
      await fs.mkdir(path.join(home2, "Library", "Application Support"), { recursive: true, mode: 0o700 });
      const preservedMac = await resolveEffectiveDataDir({ env: {}, homeDir: home2, platform: "darwin" });
      assert.equal(preservedMac.dataDir, healthyLegacy);
      assert.equal(preservedMac.fallbackUsed, false);
      assert.equal(preservedMac.legacyUnimported, null);

      // All candidates untrusted (homeDir itself rejected) fails closed
      const rejectHome = makeRejectingVerifier(homeDir, "WORLD_WRITABLE_ANCESTOR", "0777");
      await assert.rejects(
        () => resolveEffectiveDataDir({
          env: {},
          homeDir,
          platform: "linux",
          verifyAncestorsImpl: rejectHome,
        }),
        (err) => err.code === "INSECURE_PATH" && err.reason === "WORLD_WRITABLE_ANCESTOR",
      );

      // Windows path remains direct
      const winRes = await resolveEffectiveDataDir({
        env: { LOCALAPPDATA: path.join(baseDir, "win-app") },
        homeDir,
        platform: "win32",
      });
      assert.equal(winRes.source, "default");
      assert.equal(winRes.fallbackUsed, false);

      // Valid explicit XDG_DATA_HOME uses xdg scope directly
      const xdgBase = path.join(baseDir, "xdg-ok");
      await fs.mkdir(xdgBase, { mode: 0o700 });
      const xdgOk = await resolveEffectiveDataDir({
        env: { XDG_DATA_HOME: xdgBase },
        homeDir,
        platform: "linux",
      });
      assert.equal(xdgOk.source, "xdg");
      assert.equal(xdgOk.dataDir, path.join(xdgBase, "magpie-multi-usage"));

      // Fresh macOS install (no legacy dir) commits fallback marker cleanly without legacyUnimported
      const freshHome = path.join(baseDir, "fresh-mac");
      await fs.mkdir(path.join(freshHome, "Library", "Application Support"), { recursive: true, mode: 0o700 });
      const freshMac = await resolveEffectiveDataDir({ env: {}, homeDir: freshHome, platform: "darwin" });
      assert.equal(freshMac.fallbackUsed, true);
      assert.equal(freshMac.legacyUnimported, null);
      const freshMarker = await commitFallbackStorageMarker(freshMac.dataDir, { env: {}, homeDir: freshHome, platform: "darwin" });
      assert.equal(freshMarker.legacyUnimported, undefined);
      assert.equal(await acknowledgeLegacyFallback(freshMac.dataDir), false);
      assert.equal((await readStorageReadyMarker(freshMac.dataDir)).version, 1);
      assert.equal(await readStorageReadyMarker(path.join(baseDir, "missing-dir")), null);
      const defaultCommit = await commitFallbackStorageMarker(freshMac.dataDir);
      assert.equal(defaultCommit.version, 1);
    });
  });
});
