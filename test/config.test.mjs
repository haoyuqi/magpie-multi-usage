import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  clearGitHubToken,
  ConfigError,
  DEFAULT_CONFIG,
  getConfigPaths,
  getPublicConfigView,
  GITHUB_TOKEN_ENV,
  loadConfig,
  loadGitHubToken,
  maskToken,
  resolveDataDir,
  sanitizeConfig,
  saveConfig,
  saveGitHubToken,
  validateGitHubToken,
} from "../src/config.mjs";

async function withTempDir(fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "magpie-multi-usage-cfg-"));
  try {
    return await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

describe("package manifest and config", () => {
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

      await clearGitHubToken(dir);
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
});
