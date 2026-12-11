import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  ensureDir,
  openVerifiedRegularFile,
  readJsonVerified,
  verifyTrustedAncestors,
  withFileLock,
  writeJsonAtomic,
  writeTextAtomic,
} from "./atomic-fs.mjs";

export const PLUGIN_ID = "magpie-multi-usage";
export const GITHUB_TOKEN_ENV = "MAGPIE_MULTI_USAGE_GITHUB_TOKEN";
export const DATA_DIR_ENV = "MAGPIE_MULTI_USAGE_DATA_DIR";
export const MAGPIE_CONFIG_DIR_ENV = "MAGPIE_CONFIG_DIR";
export const GITHUB_API_BASE_ENV = "MAGPIE_MULTI_USAGE_GITHUB_API_BASE";
export const LOG_LEVEL_ENV = "MAGPIE_MULTI_USAGE_LOG_LEVEL";
export const LOG_FILE_ENV = "MAGPIE_MULTI_USAGE_LOG_FILE";
export const DEFAULT_GITHUB_API_BASE_URL = "https://api.github.com";

export const ALLOWED_LOG_LEVELS = Object.freeze(["off", "error", "warn", "info", "debug"]);
export const ALLOWED_LOG_MAX_SIZE_MB = Object.freeze([1, 2, 5, 10]);
export const ALLOWED_LOG_MAX_FILES = Object.freeze([1, 3, 5, 10]);

export const DEFAULT_CONFIG = Object.freeze({
  port: 18792,
  deviceName: "",
  lang: "auto",
  modelPalette: null,
  repo: "",
  branch: "",
  prefix: "devices",
  pushEnabled: true,
  pushIntervalSec: 300,
  autoSyncIntervalMin: 3,
  filterForwarded: true,
  logLevel: "off",
  logMaxSizeMb: 2,
  logMaxFiles: 3,
});

const ALLOWED_LANGS = new Set(["auto", "en", "zh"]);
const AUTO_SYNC_INTERVAL_MINUTES = [0, 3, 15, 30, 60];

const REPO_PATTERN = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;
const BRANCH_PATTERN = /^[A-Za-z0-9._/-]{1,128}$/;
const PREFIX_SEGMENT_PATTERN = /^[A-Za-z0-9._-]+$/;
const CONTROL_CHARS_STRIP_PATTERN = /[\u0000-\u001f\u007f]/g;
const CONTROL_CHARS_TEST_PATTERN = /[\u0000-\u001f\u007f]/;

export class ConfigError extends Error {
  constructor(code, message, options) {
    super(message, options);
    this.name = "ConfigError";
    this.code = code;
    if (options?.reason) {
      this.reason = options.reason;
    }
    if (options?.failedPath) {
      this.failedPath = options.failedPath;
    }
    if (options?.mode !== undefined) {
      this.mode = options.mode;
    }
  }
}

/**
 * Resolve the GitHub REST API base URL used by the relay store.
 *
 * Precedence: an explicitly injected `explicitApiBaseUrl` (internal callers and
 * tests) beats `MAGPIE_MULTI_USAGE_GITHUB_API_BASE`, which beats the public
 * GitHub default. The env override exists for GitHub Enterprise Server hosts
 * and offline test relays. A configured value must be an absolute http(s) URL
 * without userinfo, query, or fragment (enterprise path prefixes such as
 * /api/v3 are supported); anything else throws `GITHUB_API_BASE_INVALID`.
 * Error messages name the variable but never echo the raw value, because a
 * mistyped base can embed a credential.
 */
export function resolveGitHubApiBaseUrl(env, explicitApiBaseUrl) {
  const explicit = typeof explicitApiBaseUrl === "string" ? explicitApiBaseUrl.trim() : "";
  if (explicit) {
    return explicit;
  }
  const raw = typeof env?.[GITHUB_API_BASE_ENV] === "string" ? env[GITHUB_API_BASE_ENV].trim() : "";
  if (!raw) {
    return DEFAULT_GITHUB_API_BASE_URL;
  }
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw new ConfigError(
      "GITHUB_API_BASE_INVALID",
      `Invalid ${GITHUB_API_BASE_ENV}: expected an absolute http or https URL.`,
    );
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new ConfigError("GITHUB_API_BASE_INVALID", `${GITHUB_API_BASE_ENV} must use http or https.`);
  }
  if (parsed.username || parsed.password) {
    throw new ConfigError("GITHUB_API_BASE_INVALID", `${GITHUB_API_BASE_ENV} must not include userinfo.`);
  }
  // Bare delimiters normalize away in URL.search/hash but survive in href,
  // where they would swallow every appended /repos/... route.
  if (parsed.search || parsed.href.includes("?")) {
    throw new ConfigError("GITHUB_API_BASE_INVALID", `${GITHUB_API_BASE_ENV} must not include a query string.`);
  }
  if (parsed.hash || parsed.href.includes("#")) {
    throw new ConfigError("GITHUB_API_BASE_INVALID", `${GITHUB_API_BASE_ENV} must not include a fragment.`);
  }
  return parsed.href;
}

/**
 * Resolve Magpie's configuration directory (strictly read-only by this plugin).
 */
export function resolveMagpieConfigDir({ env = process.env, homeDir = os.homedir() } = {}) {
  const explicit = typeof env[MAGPIE_CONFIG_DIR_ENV] === "string"
    ? env[MAGPIE_CONFIG_DIR_ENV].trim()
    : "";
  if (explicit) {
    return path.resolve(explicit);
  }

  const xdg = typeof env.XDG_CONFIG_HOME === "string" ? env.XDG_CONFIG_HOME.trim() : "";
  if (xdg) {
    return path.resolve(xdg, "magpie");
  }

  return path.resolve(homeDir, ".config", "magpie");
}

/**
 * Deterministically resolve this plugin's dedicated data directory outside
 * ~/.config/magpie so index.mjs and hooks.mjs always share the exact same
 * storage without writing into Magpie's settings directory.
 *
 * Precedence:
 * 1. env.MAGPIE_MULTI_USAGE_DATA_DIR
 * 2. options.dataDir
 * 3. OS user data directory ($XDG_DATA_HOME/magpie-multi-usage,
 *    ~/.local/share/magpie-multi-usage, or %LOCALAPPDATA%\magpie-multi-usage)
 */
export function resolveDataDir({
  optionDataDir = "",
  env = process.env,
  homeDir = os.homedir(),
  platform = process.platform,
} = {}) {
  const envDir = typeof env[DATA_DIR_ENV] === "string" ? env[DATA_DIR_ENV].trim() : "";
  if (envDir) {
    return path.resolve(envDir);
  }

  if (typeof optionDataDir === "string" && optionDataDir.trim()) {
    return path.resolve(optionDataDir.trim());
  }

  if (platform === "win32") {
    const localAppData = typeof env.LOCALAPPDATA === "string" ? env.LOCALAPPDATA.trim() : "";
    if (localAppData) {
      return path.resolve(localAppData, PLUGIN_ID);
    }
    return path.resolve(homeDir, "AppData", "Local", PLUGIN_ID);
  }

  const xdgData = typeof env.XDG_DATA_HOME === "string" ? env.XDG_DATA_HOME.trim() : "";
  if (xdgData) {
    return path.resolve(xdgData, PLUGIN_ID);
  }

  return path.resolve(homeDir, ".local", "share", PLUGIN_ID);
}

export function getConfigPaths(dataDir) {
  const root = path.resolve(dataDir);
  return {
    root,
    configFile: path.join(root, "config.json"),
    credentialsFile: path.join(root, "credentials.json"),
    stateFile: path.join(root, "state.json"),
    storageReadyFile: path.join(root, ".storage-ready"),
    configLockFile: path.join(root, ".config.lock"),
    syncLockFile: path.join(root, ".sync.lock"),
    pullLockFile: path.join(root, ".pull.lock"),
    localMonthsDir: path.join(root, "local-months"),
    localRowIndexFile: path.join(root, "local-row-index.json"),
    remoteCacheDir: path.join(root, "remote-cache"),
    logsDir: path.join(root, "logs"),
    defaultLogFile: path.join(root, "logs", "plugin.jsonl"),
  };
}

/** Use the real OS data base, then verify the plugin directory itself. */
export async function resolvePluginDataDir({
  optionDataDir = "",
  env = process.env,
  homeDir = os.homedir(),
  platform = process.platform,
} = {}) {
  const resolved = resolveDataDir({ optionDataDir, env, homeDir, platform });
  const envDir = env[DATA_DIR_ENV];
  if ((typeof envDir === "string" && envDir.trim()) ||
      (typeof optionDataDir === "string" && optionDataDir.trim())) {
    return resolved;
  }
  return path.join(await canonicalizeDeepestPath(path.dirname(resolved)), PLUGIN_ID);
}

export async function canonicalizeDeepestPath(targetPath) {
  const resolved = path.resolve(targetPath);
  const pending = [];
  let current = resolved;
  while (true) {
    try {
      const real = await fs.realpath(current);
      return pending.length > 0 ? path.join(real, ...pending.reverse()) : real;
    } catch (err) {
      if (err?.code !== "ENOENT") {
        throw err;
      }
      const parent = path.dirname(current);
      if (parent === current) {
        return resolved;
      }
      pending.push(path.basename(current));
      current = parent;
    }
  }
}

export function isContainedInDir(candidate, parentDir, platform) {
  const a = platform === "win32" ? candidate.toLowerCase() : candidate;
  const b = platform === "win32" ? parentDir.toLowerCase() : parentDir;
  const prefix = b.endsWith(path.sep) ? b : `${b}${path.sep}`;
  return a === b || a.startsWith(prefix);
}

/**
 * Resolve both effective and default Magpie configuration directories so
 * isolation checks cannot be bypassed by overriding MAGPIE_CONFIG_DIR.
 */
export async function collectMagpieConfigRoots({
  magpieConfigDir,
  knownHostDirs = [],
  env = process.env,
  homeDir = os.homedir(),
} = {}) {
  const effectiveMagpie = resolveMagpieConfigDir({ env, homeDir });
  const defaultMagpieFromEnv = resolveMagpieConfigDir({
    env: { ...env, [MAGPIE_CONFIG_DIR_ENV]: "" },
    homeDir,
  });
  const defaultHomeMagpie = path.resolve(homeDir, ".config", "magpie");
  const roots = new Set([effectiveMagpie, defaultMagpieFromEnv, defaultHomeMagpie, ...knownHostDirs]);
  if (magpieConfigDir) {
    roots.add(path.resolve(magpieConfigDir));
  }
  return Promise.all(Array.from(roots, canonicalizeDeepestPath));
}

/**
 * Verify trusted ancestors and keep every plugin storage path separate from
 * the effective, default, and known host Magpie configuration directories.
 * Read-only when `ensureDir` is false.
 */
export async function assertIsolatedDataDir(
  dataDir,
  {
    magpieConfigDir,
    knownHostDirs,
    env = process.env,
    homeDir = os.homedir(),
    platform = process.platform,
    ensureDir: requirePrivateLeaf = false,
    verifyAncestorsImpl = verifyTrustedAncestors,
  } = {},
) {
  let trusted;
  try {
    trusted = await verifyAncestorsImpl(path.resolve(dataDir), {
      platform,
      requirePrivateLeaf,
    });
  } catch (err) {
    throw new ConfigError(err?.code || "INSECURE_PATH", err?.message || "Unsafe data directory path.", {
      cause: err,
      reason: err?.reason,
      failedPath: err?.failedPath,
      mode: err?.mode,
    });
  }

  const magpieDirs = await collectMagpieConfigRoots({ magpieConfigDir, knownHostDirs, env, homeDir });
  const { root, ...storagePaths } = getConfigPaths(trusted.canonicalPath);
  for (const magpieDir of magpieDirs) {
    if (isContainedInDir(root, magpieDir, platform) ||
        Object.values(storagePaths).some((entry) => isContainedInDir(magpieDir, entry, platform))) {
      throw new ConfigError(
        "DATA_DIR_INSIDE_MAGPIE",
        "Plugin data directory must remain outside Magpie's configuration directory.",
      );
    }
  }

  return trusted.canonicalPath;
}

async function probePathExists(targetPath) {
  try {
    await fs.lstat(targetPath);
    return true;
  } catch (err) {
    return err?.code !== "ENOENT";
  }
}

export async function readStorageReadyMarker(dataDir, { platform = process.platform } = {}) {
  const { storageReadyFile } = getConfigPaths(dataDir);
  const result = await readJsonVerified(storageReadyFile, { platform });
  return result.status === "ok" && result.value ? result.value : null;
}

async function hasCommittedStorage(dataDir, { platform = process.platform } = {}) {
  const paths = getConfigPaths(dataDir);
  const marker = await readStorageReadyMarker(dataDir, { platform });
  if (marker) {
    return { committed: true, marker };
  }
  const probes = await Promise.all([
    probePathExists(paths.configFile),
    probePathExists(paths.stateFile),
    probePathExists(paths.credentialsFile),
    probePathExists(paths.localMonthsDir),
  ]);
  return { committed: probes.some(Boolean), marker: null };
}

function buildLegacyUnimportedInfo(legacyDir, legacyError, acknowledged) {
  return {
    path: legacyDir,
    code: legacyError.code,
    reason: legacyError.reason,
    failedPath: legacyError.failedPath,
    ...(legacyError.mode ? { mode: legacyError.mode } : {}),
    acknowledged,
  };
}

/**
 * Unified read-only data directory resolver shared by index.mjs, hooks.mjs,
 * and src/cli.mjs.
 *
 * - Explicit overrides (MAGPIE_MULTI_USAGE_DATA_DIR / options.dataDir), Windows,
 *   and explicit XDG_DATA_HOME validate strictly without fallback.
 * - Default POSIX resolution preserves any already-committed trusted directory
 *   (preventing split-brain) and falls back to a trusted platform location
 *   (macOS ~/Library/Application Support/magpie-multi-usage, then
 *   ~/.magpie-multi-usage) when ~/.local/share fails ancestor verification.
 * - Never writes to disk or mutates parent permissions.
 */
export function resolveDefaultHomeDir(env = process.env, platform = process.platform) {
  if (platform !== "win32" && typeof env?.HOME === "string" && env.HOME.trim()) {
    return env.HOME.trim();
  }
  return os.homedir();
}

export async function resolveEffectiveDataDir({
  optionDataDir = "",
  env = process.env,
  homeDir = resolveDefaultHomeDir(env, process.platform),
  platform = process.platform,
  magpieConfigDir,
  knownHostDirs,
  verifyAncestorsImpl = verifyTrustedAncestors,
} = {}) {
  const isoOpts = { magpieConfigDir, knownHostDirs, env, homeDir, platform, ensureDir: false, verifyAncestorsImpl };
  const envDir = typeof env[DATA_DIR_ENV] === "string" ? env[DATA_DIR_ENV].trim() : "";
  const explicit = envDir || (typeof optionDataDir === "string" ? optionDataDir.trim() : "");
  if (explicit) {
    const canonical = await assertIsolatedDataDir(path.resolve(explicit), isoOpts);
    return {
      dataDir: canonical,
      source: "explicit",
      fallbackUsed: false,
      legacyUnimported: null,
    };
  }

  if (platform === "win32") {
    const raw = resolveDataDir({ env, homeDir, platform });
    const base = await canonicalizeDeepestPath(path.dirname(raw));
    const canonical = await assertIsolatedDataDir(path.join(base, PLUGIN_ID), isoOpts);
    return {
      dataDir: canonical,
      source: "default",
      fallbackUsed: false,
      legacyUnimported: null,
    };
  }

  const xdgData = typeof env.XDG_DATA_HOME === "string" ? env.XDG_DATA_HOME.trim() : "";
  if (xdgData) {
    const canonical = await assertIsolatedDataDir(path.resolve(xdgData, PLUGIN_ID), isoOpts);
    return {
      dataDir: canonical,
      source: "xdg",
      fallbackUsed: false,
      legacyUnimported: null,
    };
  }

  const baseHome = await canonicalizeDeepestPath(homeDir);
  const legacyDir = path.resolve(baseHome, ".local", "share", PLUGIN_ID);
  const homeFallbackDir = path.resolve(baseHome, `.${PLUGIN_ID}`);
  const macAppSupportDir = path.resolve(baseHome, "Library", "Application Support", PLUGIN_ID);
  const candidates = platform === "darwin"
    ? [macAppSupportDir, legacyDir, homeFallbackDir]
    : [legacyDir, homeFallbackDir];
  const stickyOrder = platform === "darwin"
    ? [macAppSupportDir, homeFallbackDir, legacyDir]
    : [homeFallbackDir, legacyDir];

  const probeResults = new Map();
  for (const candidate of candidates) {
    try {
      const canonical = await assertIsolatedDataDir(candidate, isoOpts);
      const storage = await hasCommittedStorage(canonical, { platform });
      probeResults.set(candidate, { path: candidate, canonical, error: null, ...storage });
    } catch (error) {
      probeResults.set(candidate, { path: candidate, canonical: null, error, committed: false, marker: null });
    }
  }

  let selected = null;
  for (const candidate of stickyOrder) {
    const entry = probeResults.get(candidate);
    if (entry.canonical && entry.committed) {
      selected = entry;
      break;
    }
  }
  if (!selected) {
    for (const candidate of candidates) {
      const entry = probeResults.get(candidate);
      if (entry.canonical) {
        selected = entry;
        break;
      }
    }
  }
  if (!selected) {
    throw probeResults.get(legacyDir).error;
  }

  const legacyEntry = probeResults.get(legacyDir);
  const fallbackUsed = selected.path !== legacyDir;
  let legacyUnimported = null;
  if (fallbackUsed) {
    const markerLegacy = selected.marker?.legacyUnimported;
    const acknowledged = Boolean(selected.marker?.legacyAcknowledged);
    if (markerLegacy) {
      legacyUnimported = { ...markerLegacy, acknowledged };
    } else if (legacyEntry.error && await probePathExists(legacyDir)) {
      legacyUnimported = buildLegacyUnimportedInfo(legacyDir, legacyEntry.error, acknowledged);
    }
  }

  return {
    dataDir: selected.canonical,
    source: fallbackUsed ? "fallback" : "default",
    fallbackUsed,
    legacyUnimported,
  };
}

/**
 * Commit the `.storage-ready` marker inside a newly activated trusted fallback
 * directory so all entrypoints stay sticky on it even if legacy parent
 * permissions change later.
 */
export async function commitFallbackStorageMarker(
  dataDir,
  {
    legacyUnimported = null,
    magpieConfigDir,
    knownHostDirs,
    env = process.env,
    platform = process.platform,
    homeDir = resolveDefaultHomeDir(env, platform),
  } = {},
) {
  const { root, storageReadyFile } = getConfigPaths(dataDir);
  await assertIsolatedDataDir(root, { magpieConfigDir, knownHostDirs, env, homeDir, platform, ensureDir: false });
  await ensureDir(root, 0o700);
  await assertIsolatedDataDir(root, { magpieConfigDir, knownHostDirs, env, homeDir, platform, ensureDir: true });
  return withConfigLock(root, async () => {
    const existing = await readStorageReadyMarker(root, { platform });
    if (existing) {
      return existing;
    }
    const payload = {
      version: 1,
      committedAt: new Date().toISOString(),
      ...(legacyUnimported ? { legacyUnimported, legacyAcknowledged: Boolean(legacyUnimported.acknowledged) } : {}),
    };
    await writeJsonAtomic(storageReadyFile, payload, { mode: 0o600 });
    return payload;
  });
}

/**
 * Record that the user has acknowledged fallback storage (e.g., after saving
 * settings or running an explicit manual sync), allowing automatic publishing
 * to resume.
 */
export async function acknowledgeLegacyFallback(dataDir, { platform = process.platform } = {}) {
  const { root, storageReadyFile } = getConfigPaths(dataDir);
  const existing = await readStorageReadyMarker(root, { platform });
  if (!existing?.legacyUnimported || existing.legacyAcknowledged) {
    return false;
  }
  await withConfigLock(root, async () => {
    const latest = await readStorageReadyMarker(root, { platform });
    await writeJsonAtomic(storageReadyFile, { ...latest, legacyAcknowledged: true }, { mode: 0o600 });
  });
  return true;
}

export function normalizeRepo(value) {
  if (value === undefined || value === null) {
    return "";
  }
  if (typeof value !== "string") {
    throw new ConfigError("INVALID_REPO", "Repository must be a string in owner/repo format.");
  }
  const trimmed = value.trim();
  if (!trimmed) {
    return "";
  }
  if (!REPO_PATTERN.test(trimmed) || trimmed.includes("..")) {
    throw new ConfigError("INVALID_REPO", "Repository must use owner/repo format without path traversal.");
  }
  const [owner, repo] = trimmed.split("/");
  if (owner === "." || owner === ".." || repo === "." || repo === "..") {
    throw new ConfigError("INVALID_REPO", "Repository must use valid owner and repo names.");
  }
  return trimmed;
}

export function normalizeBranch(value) {
  if (value === undefined || value === null) {
    return "";
  }
  if (typeof value !== "string") {
    throw new ConfigError("INVALID_BRANCH", "Branch name must be a string.");
  }
  const trimmed = value.trim();
  if (!trimmed) {
    return "";
  }
  if (
    !BRANCH_PATTERN.test(trimmed) ||
    trimmed.startsWith("/") ||
    trimmed.endsWith("/") ||
    trimmed.startsWith("-") ||
    trimmed.includes("..") ||
    trimmed.includes("//") ||
    trimmed.endsWith(".lock")
  ) {
    throw new ConfigError("INVALID_BRANCH", "Branch name contains invalid git ref characters.");
  }
  return trimmed;
}

export function normalizePrefix(value) {
  if (value === undefined || value === null) {
    return DEFAULT_CONFIG.prefix;
  }
  if (typeof value !== "string") {
    throw new ConfigError("INVALID_PREFIX", "Folder prefix must be a string.");
  }
  const trimmed = value.trim().replace(/^\/+|\/+$/g, "");
  if (!trimmed) {
    return DEFAULT_CONFIG.prefix;
  }
  if (trimmed.includes("\\")) {
    throw new ConfigError("INVALID_PREFIX", "Folder prefix must use forward slashes.");
  }
  const segments = trimmed.split("/");
  for (const segment of segments) {
    if (!segment || segment === "." || segment === ".." || !PREFIX_SEGMENT_PATTERN.test(segment)) {
      throw new ConfigError("INVALID_PREFIX", "Folder prefix contains invalid path segments.");
    }
  }
  return segments.join("/");
}

export function normalizeDeviceName(value) {
  if (value === undefined || value === null) {
    return "";
  }
  if (typeof value !== "string") {
    throw new ConfigError("INVALID_DEVICE_NAME", "Device name must be a string.");
  }
  return value.replace(CONTROL_CHARS_STRIP_PATTERN, "").trim().slice(0, 80);
}

export function normalizeLang(value, fallback = DEFAULT_CONFIG.lang) {
  if (value === undefined || value === null || value === "") {
    return fallback;
  }
  if (typeof value !== "string") {
    throw new ConfigError("INVALID_LANG", "Language must be auto, en, or zh.");
  }
  const normalized = value.trim().toLowerCase();
  if (!ALLOWED_LANGS.has(normalized)) {
    throw new ConfigError("INVALID_LANG", "Language must be auto, en, or zh.");
  }
  return normalized;
}

function normalizeModelPalette(value) {
  if (value === null) {
    return null;
  }
  const invalidPalette = () => new ConfigError(
    "INVALID_MODEL_PALETTE",
    "Model palette must be null or an object with four or seven #RRGGBB colors per theme. The light and dark arrays must have the same length.",
  );
  if (typeof value !== "object" || Array.isArray(value)) {
    throw invalidPalette();
  }
  const palette = {};
  for (const theme of ["light", "dark"]) {
    const colors = value[theme];
    if (!Array.isArray(colors) || ![4, 7].includes(colors.length)) {
      throw invalidPalette();
    }
    palette[theme] = Array.from(colors, (color) => {
      if (typeof color !== "string" || color.length !== 7 || !/^#[0-9a-f]{6}$/i.test(color)) {
        throw invalidPalette();
      }
      return color.toLowerCase();
    });
  }
  if (palette.light.length !== palette.dark.length) {
    throw invalidPalette();
  }
  return palette;
}

export function normalizePort(value, fallback = DEFAULT_CONFIG.port) {
  if (value === undefined || value === null || value === "") {
    return fallback;
  }
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1024 || parsed > 65535) {
    throw new ConfigError("INVALID_PORT", "Port must be an integer between 1024 and 65535.");
  }
  return parsed;
}

export function normalizePushIntervalSec(value, fallback = DEFAULT_CONFIG.pushIntervalSec) {
  if (value === undefined || value === null || value === "") {
    return fallback;
  }
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 30 || parsed > 86400) {
    throw new ConfigError("INVALID_PUSH_INTERVAL", "Push interval must be an integer between 30 and 86400 seconds.");
  }
  return parsed;
}

function normalizeAutoSyncIntervalMin(value) {
  const minutes = AUTO_SYNC_INTERVAL_MINUTES.find((interval) => value === interval || value === String(interval));
  if (minutes === undefined) {
    throw new ConfigError("INVALID_AUTO_SYNC_INTERVAL", "Automatic sync interval must be 0, 3, 15, 30, or 60 minutes.");
  }
  return minutes;
}

function normalizeBoolean(value, fieldName, fallback) {
  if (value === undefined || value === null) {
    return fallback;
  }
  if (typeof value !== "boolean") {
    throw new ConfigError("INVALID_BOOLEAN", `${fieldName} must be a boolean.`);
  }
  return value;
}

export function normalizeLogLevel(value) {
  if (typeof value !== "string") {
    throw new ConfigError("INVALID_LOG_LEVEL", "Log level must be off, error, warn, info, or debug.");
  }
  const normalized = value.trim().toLowerCase();
  if (!ALLOWED_LOG_LEVELS.includes(normalized)) {
    throw new ConfigError("INVALID_LOG_LEVEL", "Log level must be off, error, warn, info, or debug.");
  }
  return normalized;
}

export function normalizeLogMaxSizeMb(value) {
  const matched = ALLOWED_LOG_MAX_SIZE_MB.find((size) => value === size || value === String(size));
  if (matched === undefined) {
    throw new ConfigError("INVALID_LOG_MAX_SIZE_MB", "Log max size (MiB) must be 1, 2, 5, or 10.");
  }
  return matched;
}

export function normalizeLogMaxFiles(value) {
  const matched = ALLOWED_LOG_MAX_FILES.find((count) => value === count || value === String(count));
  if (matched === undefined) {
    throw new ConfigError("INVALID_LOG_MAX_FILES", "Log max files must be 1, 3, 5, or 10.");
  }
  return matched;
}

/**
 * Validate a GitHub PAT before persistence so malformed values fail upfront.
 */
export function validateGitHubToken(token) {
  if (typeof token !== "string" || !token.trim()) {
    throw new ConfigError("INVALID_TOKEN", "GitHub token must be a non-empty string.");
  }
  const trimmed = token.trim();
  if (CONTROL_CHARS_TEST_PATTERN.test(trimmed) || /\s/.test(trimmed)) {
    throw new ConfigError("INVALID_TOKEN", "GitHub token contains invalid whitespace or control characters.");
  }
  return trimmed;
}

/**
 * Normalize and allowlist configuration fields.
 * Unknown and secret-bearing fields (e.g., token, githubToken, pat) are dropped.
 */
export function sanitizeConfig(raw = {}, base = DEFAULT_CONFIG) {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new ConfigError("INVALID_CONFIG", "Configuration must be a plain object.");
  }
  return {
    port: raw.port !== undefined ? normalizePort(raw.port, base.port) : base.port,
    deviceName: raw.deviceName !== undefined ? normalizeDeviceName(raw.deviceName) : base.deviceName,
    lang: raw.lang !== undefined ? normalizeLang(raw.lang, base.lang) : (base.lang ?? DEFAULT_CONFIG.lang),
    modelPalette: raw.modelPalette !== undefined
      ? normalizeModelPalette(raw.modelPalette)
      : (base.modelPalette ?? null),
    repo: raw.repo !== undefined ? normalizeRepo(raw.repo) : base.repo,
    branch: raw.branch !== undefined ? normalizeBranch(raw.branch) : base.branch,
    prefix: raw.prefix !== undefined ? normalizePrefix(raw.prefix) : base.prefix,
    pushEnabled: normalizeBoolean(raw.pushEnabled, "pushEnabled", base.pushEnabled),
    pushIntervalSec: raw.pushIntervalSec !== undefined
      ? normalizePushIntervalSec(raw.pushIntervalSec, base.pushIntervalSec)
      : base.pushIntervalSec,
    autoSyncIntervalMin: raw.autoSyncIntervalMin !== undefined
      ? normalizeAutoSyncIntervalMin(raw.autoSyncIntervalMin)
      : base.autoSyncIntervalMin,
    filterForwarded: normalizeBoolean(raw.filterForwarded, "filterForwarded", base.filterForwarded),
    logLevel: raw.logLevel !== undefined ? normalizeLogLevel(raw.logLevel) : (base.logLevel ?? DEFAULT_CONFIG.logLevel),
    logMaxSizeMb: raw.logMaxSizeMb !== undefined
      ? normalizeLogMaxSizeMb(raw.logMaxSizeMb)
      : (base.logMaxSizeMb ?? DEFAULT_CONFIG.logMaxSizeMb),
    logMaxFiles: raw.logMaxFiles !== undefined
      ? normalizeLogMaxFiles(raw.logMaxFiles)
      : (base.logMaxFiles ?? DEFAULT_CONFIG.logMaxFiles),
  };
}

async function readConfigOverrides(configFile) {
  const result = await readJsonVerified(configFile);
  if (result.status === "missing") {
    return {};
  }
  if (result.status === "error") {
    throw new ConfigError(
      "CONFIG_READ_ERROR",
      `Failed to read plugin config at ${configFile}: ${result.code}`,
      { cause: result.error },
    );
  }

  return result.value;
}

/**
 * Load non-sensitive plugin configuration from <dataDir>/config.json.
 * Throws if config.json exists but cannot be read or parsed (never silently resets).
 */
export async function loadConfig(dataDir, { defaults = {} } = {}) {
  const base = sanitizeConfig(defaults, DEFAULT_CONFIG);
  const { configFile } = getConfigPaths(dataDir);
  return sanitizeConfig(await readConfigOverrides(configFile), base);
}

/**
 * Merge and persist non-sensitive configuration atomically to <dataDir>/config.json.
 */
export async function saveConfig(dataDir, patch, { defaults = {}, overridesOnly = false } = {}) {
  const base = sanitizeConfig(defaults, DEFAULT_CONFIG);
  const { root, configFile } = getConfigPaths(dataDir);
  const currentOverrides = await readConfigOverrides(configFile);
  const current = sanitizeConfig(currentOverrides, base);
  const next = sanitizeConfig(patch, current);
  let persisted = next;
  if (overridesOnly) {
    persisted = {};
    for (const key of Object.keys(next)) {
      if (Object.hasOwn(patch, key) && patch[key] !== undefined) {
        persisted[key] = next[key];
      } else if (Object.hasOwn(currentOverrides, key)) {
        // Preserve values such as port: null that inherit the host default.
        persisted[key] = currentOverrides[key];
      }
    }
  }
  await ensureDir(root, 0o700);
  await writeJsonAtomic(configFile, persisted, { mode: 0o600 });
  return next;
}

/**
 * Return a non-reversible masked hint for UI display.
 */
export function maskToken(token) {
  if (typeof token !== "string") {
    return "";
  }
  const trimmed = token.trim();
  if (!trimmed) {
    return "";
  }
  if (trimmed.length <= 8) {
    return "***";
  }
  return `${trimmed.slice(0, 4)}...${trimmed.slice(-4)}`;
}

/**
 * Load the GitHub PAT from environment variable or 0600 credentials.json.
 * Rejects group/world-accessible credential files on POSIX and throws on
 * unreadable/corrupt credentials.json rather than silently returning empty.
 */
export async function loadGitHubToken(dataDir, { env = process.env } = {}) {
  const envToken = typeof env[GITHUB_TOKEN_ENV] === "string" ? env[GITHUB_TOKEN_ENV].trim() : "";
  if (envToken) {
    return { token: validateGitHubToken(envToken), source: "env" };
  }

  const { credentialsFile } = getConfigPaths(dataDir);
  if (process.platform !== "win32") {
    try {
      const stat = await fs.lstat(credentialsFile);
      if ((stat.mode & 0o077) !== 0) {
        throw new ConfigError(
          "CREDENTIALS_INSECURE_PERMISSIONS",
          `Refusing to read ${credentialsFile} with mode ${(stat.mode & 0o777).toString(8)}; expected 0600.`,
        );
      }
    } catch (error) {
      if (error instanceof ConfigError) {
        throw error;
      }
      if (error && error.code !== "ENOENT") {
        throw new ConfigError("CREDENTIALS_READ_ERROR", `Failed to stat ${credentialsFile}.`, { cause: error });
      }
    }
  }

  const result = await readJsonVerified(credentialsFile);
  if (result.status === "missing") {
    return { token: "", source: "none" };
  }
  if (result.status === "error") {
    throw new ConfigError(
      "CREDENTIALS_READ_ERROR",
      `Failed to read credentials file at ${credentialsFile}: ${result.code}`,
      { cause: result.error },
    );
  }
  if (result.value === null || typeof result.value !== "object" || Array.isArray(result.value)) {
    throw new ConfigError("CREDENTIALS_INVALID", "Credentials file must contain a JSON object.");
  }

  const rawToken = result.value.githubToken;
  if (rawToken !== undefined && typeof rawToken !== "string") {
    throw new ConfigError("CREDENTIALS_INVALID", "Stored githubToken must be a string.");
  }
  const trimmed = typeof rawToken === "string" ? rawToken.trim() : "";
  return {
    token: trimmed ? validateGitHubToken(trimmed) : "",
    source: trimmed ? "file" : "none",
  };
}

/**
 * Persist the GitHub PAT strictly to <dataDir>/credentials.json with mode 0600.
 */
export async function saveGitHubToken(dataDir, token) {
  const trimmed = validateGitHubToken(token);

  const { root, credentialsFile } = getConfigPaths(dataDir);
  await ensureDir(root, 0o700);
  await writeJsonAtomic(
    credentialsFile,
    {
      githubToken: trimmed,
      updatedAt: new Date().toISOString(),
    },
    { mode: 0o600 },
  );
  return {
    tokenConfigured: true,
    tokenHint: maskToken(trimmed),
  };
}

/**
 * Remove <dataDir>/credentials.json if present.
 */
export async function clearGitHubToken(dataDir) {
  const { credentialsFile } = getConfigPaths(dataDir);
  try {
    await fs.unlink(credentialsFile);
    return { removed: true };
  } catch (error) {
    if (!error || error.code !== "ENOENT") {
      throw error;
    }
    return { removed: false };
  }
}

/**
 * Serialize config and token read-modify-write operations under <dataDir>/.config.lock.
 */
export async function withConfigLock(dataDir, fn, lockOptions = {}) {
  const { configLockFile } = getConfigPaths(dataDir);
  return withFileLock(configLockFile, fn, lockOptions);
}

/**
 * Atomically validate and update config.json and/or credentials.json under
 * .config.lock, rolling back credentials if config persistence subsequently fails.
 */
export async function updateConfigAndToken(
  dataDir,
  {
    patch = null,
    githubToken,
    clearToken = false,
    defaults = {},
    overridesOnly = false,
    saveConfigImpl = saveConfig,
    afterSave,
    lockOptions = {},
  } = {},
) {
  const hasNewToken = !clearToken && typeof githubToken === "string" && githubToken.trim() !== "";
  if (hasNewToken) {
    validateGitHubToken(githubToken);
  }

  return withConfigLock(dataDir, async () => {
    const current = await loadConfig(dataDir, { defaults });
    if (patch !== null && patch !== undefined) {
      sanitizeConfig(patch, current);
    }

    const { root, credentialsFile } = getConfigPaths(dataDir);
    let priorCredText = null;
    if ((clearToken || hasNewToken) && patch !== null && patch !== undefined) {
      await verifyTrustedAncestors(root);
      try {
        priorCredText = await openVerifiedRegularFile(credentialsFile, { requirePrivateMode: true });
      } catch (err) {
        if (err?.code !== "ENOENT") {
          throw err;
        }
      }
    }

    let credentialsMutated = false;
    let tokenRemoved = false;
    if (clearToken) {
      const clearRes = await clearGitHubToken(dataDir);
      tokenRemoved = clearRes.removed;
      credentialsMutated = tokenRemoved;
    } else if (hasNewToken) {
      await saveGitHubToken(dataDir, githubToken);
      credentialsMutated = true;
    }

    let config;
    try {
      config = patch !== null && patch !== undefined
        ? await saveConfigImpl(dataDir, patch, { defaults, overridesOnly })
        : current;
    } catch (err) {
      if (credentialsMutated) {
        let rolledBack = false;
        try {
          if (priorCredText !== null) {
            await writeTextAtomic(credentialsFile, priorCredText, { mode: 0o600 });
          } else {
            await clearGitHubToken(dataDir);
          }
          rolledBack = true;
        } catch {
          // Best-effort rollback only; surface partial-write status clearly below.
        }
        const partial = new ConfigError(
          "CONFIG_PARTIAL_WRITE",
          `Failed to save configuration after updating credentials: ${err?.message || "unknown error"}`,
          { cause: err },
        );
        partial.rolledBack = rolledBack;
        throw partial;
      }
      throw err;
    }

    const afterSaveResult = typeof afterSave === "function" ? await afterSave(config) : undefined;
    return { config, tokenRemoved, afterSaveResult };
  }, lockOptions);
}

/**
 * Build the safe, non-sensitive config payload exposed to GET /api/config.
 * Never includes the raw GitHub PAT.
 */
export async function getPublicConfigView(dataDir, { deviceId = "", defaults = {}, env = process.env } = {}) {
  const config = await loadConfig(dataDir, { defaults });
  const cred = await loadGitHubToken(dataDir, { env });
  return {
    ...config,
    deviceId,
    tokenConfigured: Boolean(cred.token),
    tokenSource: cred.source,
    tokenHint: maskToken(cred.token),
  };
}
