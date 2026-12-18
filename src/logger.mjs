import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  createExclusiveWithPayload,
  openVerifiedFileHandle,
  verifyTrustedAncestors,
  withFileLock,
} from "./atomic-fs.mjs";
import {
  collectMagpieConfigRoots,
  getConfigPaths,
  isContainedInDir,
  loadConfig,
  LOG_FILE_ENV,
  LOG_LEVEL_ENV,
  normalizeLogLevel,
} from "./config.mjs";

export const LOG_LEVEL_WEIGHT = Object.freeze({
  off: -1,
  error: 0,
  warn: 1,
  info: 2,
  debug: 3,
});

export const MAX_LOG_LINE_BYTES = 4096;
export const MAX_LOG_QUEUE = 128;
export const MAX_LOG_SCAN_BYTES = 512 * 1024;
export const MAX_LOG_RESPONSE_BYTES = 256 * 1024;
export const DEFAULT_LOG_READ_LIMIT = 200;
export const MAX_LOG_READ_LIMIT = 500;
const LOG_READ_MAX_ATTEMPTS = 3;
export const LOG_LOCK_TIMEOUT_MS = 500;
export const LOG_LOCK_STALE_MS = 10_000;
export const CONFIG_POLL_THROTTLE_MS = 2000;

const MIB_BYTES = 1024 * 1024;
const CONTROL_CHARS_TEST_PATTERN = /[\u0000-\u001f\u007f]/;
const DEVICE_ID_LOG_PATTERN = /^[0-9a-f]{8,64}$/;
const ISO_UTC_TIMESTAMP_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;
const RESERVED_LOG_BASENAME_PATTERN = /(?:\.\d+|\.owner|\.lock|\.reclaim(?:\.[^/\\]+)?|\.tmp(?:\.[^/\\]+)?)$/i;

const GITHUB_PAT_REGEX = /\b(?:gh[pousr]_[A-Za-z0-9_]{6,}|github_pat_[A-Za-z0-9_]{6,})\b/g;
const AUTH_HEADER_REGEX = /(authorization|proxy-authorization|x-multi-usage-token)\s*[:=]\s*[^\r\n;]+/gi;
const AUTH_SCHEME_REGEX = /\b(?:bearer|basic|token)\s+[A-Za-z0-9._~+/=-]{4,}/gi;
const URL_USERINFO_REGEX = /https?:\/\/[^/\s:@]+:[^/\s@]*@/gi;

const SENSITIVE_META_KEYS = new Set([
  "githubtoken",
  "token",
  "secret",
  "password",
  "passphrase",
  "authorization",
  "proxy-authorization",
  "cookie",
  "set-cookie",
  "prompt",
  "response",
  "messages",
  "headers",
  "body",
  "x-multi-usage-token",
]);

const RESERVED_PLUGIN_ENTRIES = Object.freeze([
  "config.json",
  "credentials.json",
  "state.json",
  ".config.lock",
  ".sync.lock",
  ".pull.lock",
  ".push.lock",
  "local-row-index.json",
  "local-months",
  "remote-cache",
]);

export const ALLOWED_ERROR_CODES = new Set([
  "INVALID_CONFIG",
  "INVALID_PORT",
  "INVALID_REPO",
  "INVALID_BRANCH",
  "INVALID_PREFIX",
  "INVALID_DEVICE_NAME",
  "INVALID_LANG",
  "INVALID_PUSH_INTERVAL",
  "INVALID_AUTO_SYNC_INTERVAL",
  "INVALID_BOOLEAN",
  "INVALID_TOKEN",
  "INVALID_LOG_LEVEL",
  "INVALID_LOG_MAX_SIZE_MB",
  "INVALID_LOG_MAX_FILES",
  "CONFIG_READ_ERROR",
  "CREDENTIALS_READ_ERROR",
  "CREDENTIALS_INVALID",
  "CREDENTIALS_INSECURE_PERMISSIONS",
  "GITHUB_API_BASE_INVALID",
  "DATA_DIR_INSIDE_MAGPIE",
  "IO_ERROR",
  "PARSE_ERROR",
  "STATE_READ_ERROR",
  "STATE_INVALID",
  "CONFIG_PARTIAL_WRITE",
  "RETENTION_ENFORCE_FAILED",
  "LOCK_TIMEOUT",
  "STUCK_LOCK",
  "GITHUB_AUTH_ERROR",
  "GITHUB_REPO_NOT_FOUND",
  "GITHUB_READ_ONLY_TOKEN",
  "PUBLIC_REPO_REFUSED",
  "GITHUB_REPO_IDENTITY_CHANGED",
  "GITHUB_TIMEOUT",
  "GITHUB_NETWORK_ERROR",
  "GITHUB_HTTP_ERROR",
  "GITHUB_CONFLICT",
  "GITHUB_FORBIDDEN",
  "GITHUB_INVALID_PAYLOAD",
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
  "GITHUB_TREE_TRUNCATED",
  "BRANCH_NOT_FOUND",
  "REMOTE_LIST_FAILED",
  "REMOTE_PULL_FAILED",
  "PUSH_FAILED",
  "CONNECTION_FAILED",
  "LOCAL_INGEST_FAILED",
  "GATEWAY_UNREACHABLE",
  "GATEWAY_ERROR",
  "IDENTITY_MISMATCH",
  "IDENTITY_ERROR",
  "SESSION_EXPIRED",
  "BIND_FAILED",
  "EADDRINUSE",
  "EACCES",
  "INVALID_LOG_FILE_ENV",
  "INSECURE_LOG_TARGET",
  "LOG_TARGET_OWNER_CONFLICT",
  "INSECURE_PATH",
  "UNKNOWN_ERROR",
]);

const ROUTE_VALUES = new Set([
  "api.health",
  "api.summary",
  "api.refresh",
  "api.config",
  "api.test",
  "api.logs",
  "ui.root",
  "ui.icon",
  "unknown",
]);

const METHOD_VALUES = new Set(["GET", "POST", "OPTIONS", "HEAD", "OTHER"]);

const REASON_VALUES = new Set([
  "SESSION_EXPIRED",
  "FORBIDDEN_HOST",
  "FORBIDDEN_ORIGIN",
  "NON_LOOPBACK",
  "NAV_REQUIRED",
  "not_configured",
  "manual_sync",
  "fresh",
  "push_disabled",
  "push_locked",
  "up_to_date",
  "debounced",
  "local_ingest_failed",
  "synced",
]);

const TOKEN_ACTION_VALUES = new Set(["kept", "saved", "cleared"]);
const LOG_LEVEL_VALUES = new Set(["off", "error", "warn", "info", "debug"]);
const IDENTITY_SOURCE_VALUES = new Set(["magpie", "fallback", "pinned", "uninitialized"]);
const CLI_COMMAND_VALUES = new Set(["sync", "summary", "config", "devices", "unknown"]);
const STAGE_VALUES = new Set([
  "verify_repo",
  "init_repo",
  "get_ref",
  "get_commit",
  "get_tree",
  "create_blob",
  "create_tree",
  "create_commit",
  "update_ref",
  "list_devices",
  "fetch_manifest",
  "fetch_month",
  "fetch_blob",
  "validate",
  "unknown",
]);

export const EVENT_SCHEMAS = Object.freeze({
  "server.starting": Object.freeze({
    component: "server",
    level: "debug",
    msg: "Local plugin HTTP server starting.",
    meta: { port: "int" },
  }),
  "server.ready": Object.freeze({
    component: "server",
    level: "info",
    msg: "Local plugin HTTP server listening.",
    meta: { port: "int" },
  }),
  "server.bind_retry": Object.freeze({
    component: "server",
    level: "warn",
    msg: "Retrying local port bind after address-in-use.",
    meta: { port: "int", attempt: "int", delayMs: "int" },
  }),
  "server.bind_failed": Object.freeze({
    component: "server",
    level: "error",
    msg: "Local plugin HTTP server failed to bind.",
    meta: { port: "int", code: "code" },
  }),
  "server.closed": Object.freeze({
    component: "server",
    level: "info",
    msg: "Local plugin HTTP server stopped.",
    meta: { port: "int" },
  }),
  "http.session_expired": Object.freeze({
    component: "http",
    level: "warn",
    msg: "Rejected API request with expired or invalid session token.",
    meta: { route: "route", method: "method" },
  }),
  "http.guard_rejected": Object.freeze({
    component: "http",
    level: "warn",
    msg: "Rejected HTTP request due to security guard.",
    meta: { reason: "reason", route: "route" },
  }),
  "http.config_saved": Object.freeze({
    component: "http",
    level: "info",
    msg: "Updated plugin configuration.",
    meta: { tokenAction: "tokenAction", logLevel: "logLevel" },
  }),
  "http.config_partial_write": Object.freeze({
    component: "http",
    level: "error",
    msg: "Configuration save partially failed after updating credentials.",
    meta: { code: "code", rolledBack: "bool" },
  }),
  "identity.resolved": Object.freeze({
    component: "identity",
    level: "debug",
    msg: "Resolved persistent device identity.",
    meta: { source: "source", deviceId: "deviceId" },
  }),
  "identity.switched": Object.freeze({
    component: "identity",
    level: "warn",
    msg: "Active Magpie device identity differs from persisted target identity.",
    meta: { previousDeviceId: "deviceId", nextDeviceId: "deviceId" },
  }),
  "ingest.completed": Object.freeze({
    component: "ingest",
    levels: Object.freeze(["info", "debug"]),
    msg: "Completed local usage ingestion.",
    meta: { added: "int", deleted: "int", durationMs: "int" },
  }),
  "ingest.failed": Object.freeze({
    component: "ingest",
    level: "error",
    msg: "Local usage ingestion failed.",
    meta: { code: "code" },
  }),
  "push.completed": Object.freeze({
    component: "sync",
    levels: Object.freeze(["info", "debug"]),
    msg: "Completed remote publish cycle.",
    meta: { pushed: "bool", reason: "reason", writtenMonths: "int", revision: "int", durationMs: "int" },
  }),
  "push.failed": Object.freeze({
    component: "sync",
    level: "error",
    msg: "Remote publish cycle failed.",
    meta: { code: "code", durationMs: "int", httpStatus: "int", stage: "stage" },
    optionalMeta: Object.freeze(["httpStatus", "stage"]),
  }),
  "pull.completed": Object.freeze({
    component: "sync",
    levels: Object.freeze(["info", "debug"]),
    msg: "Completed remote pull cycle.",
    meta: { automatic: "bool", devicesOk: "int", devicesFailed: "int", updatedDevices: "int", durationMs: "int" },
    optionalReadMeta: Object.freeze(["updatedDevices"]),
  }),
  "pull.device_failed": Object.freeze({
    component: "sync",
    level: "warn",
    msg: "Remote pull failed for a peer device.",
    meta: { deviceId: "deviceId", code: "code", httpStatus: "int", stage: "stage" },
    optionalMeta: Object.freeze(["httpStatus", "stage"]),
  }),
  "pull.failed": Object.freeze({
    component: "sync",
    level: "error",
    msg: "Remote pull cycle failed.",
    meta: { code: "code", durationMs: "int", httpStatus: "int", stage: "stage" },
    optionalMeta: Object.freeze(["httpStatus", "stage"]),
  }),
  "scheduled.tick": Object.freeze({
    component: "sync",
    level: "debug",
    msg: "Evaluated periodic background sync timer.",
    meta: { intervalMin: "int", due: "bool" },
  }),
  "cli.command": Object.freeze({
    component: "cli",
    level: "debug",
    msg: "Completed mutating CLI command.",
    meta: { command: "command", exitCode: "int", durationMs: "int" },
  }),
});

export const NOOP_LOGGER = Object.freeze({
  log: () => {},
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
  reloadConfig: async () => {},
  flush: async () => {},
  getStats: () => ({ queued: 0, droppedCount: 0, writtenCount: 0 }),
});

/**
 * Redact explicit secrets, PATs, authorization headers, and URL userinfo
 * from arbitrary log strings.
 */
export function redactLogText(input, extraSecrets = []) {
  let out = String(input ?? "");
  for (const secret of extraSecrets) {
    if (typeof secret === "string" && secret.trim()) {
      out = out.split(secret).join("[REDACTED]");
    }
  }
  return out
    .replace(AUTH_HEADER_REGEX, "$1: [REDACTED]")
    .replace(AUTH_SCHEME_REGEX, "[REDACTED_AUTH]")
    .replace(GITHUB_PAT_REGEX, "[REDACTED_TOKEN]")
    .replace(URL_USERINFO_REGEX, "https://[REDACTED]@");
}

/**
 * Recursively redact sensitive keys and credential patterns from log values.
 */
export function redactLogValue(value, extraSecrets = [], seen = new WeakSet()) {
  if (typeof value === "string") {
    return redactLogText(value, extraSecrets);
  }
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (seen.has(value)) {
    return "[Circular]";
  }
  seen.add(value);
  if (Array.isArray(value)) {
    return value.map((item) => redactLogValue(item, extraSecrets, seen));
  }
  const out = {};
  for (const [key, item] of Object.entries(value)) {
    if (SENSITIVE_META_KEYS.has(key.toLowerCase())) {
      continue;
    }
    out[key] = redactLogValue(item, extraSecrets, seen);
  }
  return out;
}

export function mapRouteForLog(pathname) {
  if (pathname === "/api/health") return "api.health";
  if (pathname === "/api/summary") return "api.summary";
  if (pathname === "/api/refresh") return "api.refresh";
  if (pathname === "/api/config") return "api.config";
  if (pathname === "/api/test-connection") return "api.test";
  if (pathname === "/api/logs" || pathname === "/api/logs/clear") return "api.logs";
  if (pathname === "/" || pathname === "/index.html") return "ui.root";
  if (pathname?.startsWith("/icons/")) return "ui.icon";
  return "unknown";
}

export function mapMethodForLog(method) {
  const upper = String(method || "").toUpperCase();
  return METHOD_VALUES.has(upper) ? upper : "OTHER";
}

function sanitizeCodeForLog(value) {
  if (typeof value === "string" && ALLOWED_ERROR_CODES.has(value)) {
    return value;
  }
  return "UNKNOWN_ERROR";
}

function coerceTypedMetaValue(type, raw, { strict = false, extraSecrets = [] } = {}) {
  switch (type) {
    case "int": {
      if (Number.isInteger(raw) && raw >= 0) {
        return raw;
      }
      if (strict) {
        return null;
      }
      const n = Number(raw);
      return Number.isFinite(n) && n >= 0 ? Math.trunc(n) : 0;
    }
    case "bool":
      if (typeof raw === "boolean") {
        return raw;
      }
      return strict ? null : Boolean(raw);
    case "route":
      return typeof raw === "string" && ROUTE_VALUES.has(raw) ? raw : (strict ? null : "unknown");
    case "method":
      return typeof raw === "string" && METHOD_VALUES.has(raw) ? raw : (strict ? null : "OTHER");
    case "reason":
      return typeof raw === "string" && REASON_VALUES.has(raw) ? raw : (strict ? null : "not_configured");
    case "tokenAction":
      return typeof raw === "string" && TOKEN_ACTION_VALUES.has(raw) ? raw : (strict ? null : "kept");
    case "logLevel":
      return typeof raw === "string" && LOG_LEVEL_VALUES.has(raw) ? raw : (strict ? null : "off");
    case "source":
      return typeof raw === "string" && IDENTITY_SOURCE_VALUES.has(raw) ? raw : (strict ? null : "uninitialized");
    case "command":
      return typeof raw === "string" && CLI_COMMAND_VALUES.has(raw) ? raw : (strict ? null : "unknown");
    case "stage":
      return typeof raw === "string" && STAGE_VALUES.has(raw) ? raw : (strict ? null : "unknown");
    case "code":
      return sanitizeCodeForLog(redactLogText(raw, extraSecrets));
    case "deviceId": {
      const normalized = typeof raw === "string" ? raw.trim().toLowerCase() : "";
      if (DEVICE_ID_LOG_PATTERN.test(normalized)) {
        return normalized;
      }
      return strict && normalized !== "invalid_id" ? null : "invalid_id";
    }
  }
}

function buildSanitizedMeta(schema, rawMeta, extraSecrets = []) {
  const cleaned = redactLogValue(rawMeta && typeof rawMeta === "object" ? rawMeta : {}, extraSecrets);
  const optional = schema.optionalMeta;
  const out = {};
  for (const [key, type] of Object.entries(schema.meta)) {
    const raw = cleaned[key];
    if (optional?.includes(key)) {
      if (raw === undefined || raw === null) {
        continue;
      }
      if (key === "httpStatus" && (!Number.isInteger(raw) || raw < 100 || raw > 599)) {
        continue;
      }
    }
    out[key] = coerceTypedMetaValue(type, raw, { strict: false, extraSecrets });
  }
  return out;
}

/**
 * Parse and strictly reconstruct a single on-disk JSONL log entry.
 * Discards on-disk `msg`, validates `ts`/`pid`/`event`/`component`/`level`,
 * and strips any unapproved meta fields or error codes.
 */
export function parseAndValidateLogEntry(rawLine, extraSecrets = []) {
  if (typeof rawLine !== "string" || !rawLine.trim()) {
    return null;
  }
  let parsed;
  try {
    parsed = JSON.parse(rawLine);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return null;
  }

  const schema = typeof parsed.event === "string" && Object.hasOwn(EVENT_SCHEMAS, parsed.event)
    ? EVENT_SCHEMAS[parsed.event]
    : null;
  if (!schema) {
    return null;
  }

  if (
    typeof parsed.ts !== "string"
    || !ISO_UTC_TIMESTAMP_PATTERN.test(parsed.ts)
    || Number.isNaN(Date.parse(parsed.ts))
  ) {
    return null;
  }
  if (!Number.isInteger(parsed.pid) || parsed.pid <= 0) {
    return null;
  }
  if (parsed.component !== schema.component) {
    return null;
  }
  const levelValid = schema.levels
    ? schema.levels.includes(parsed.level)
    : parsed.level === schema.level;
  if (!levelValid) {
    return null;
  }
  if (parsed.meta !== undefined && (parsed.meta === null || typeof parsed.meta !== "object" || Array.isArray(parsed.meta))) {
    return null;
  }

  const rawMeta = redactLogValue(parsed.meta || {}, extraSecrets);
  const optional = schema.optionalMeta;
  const meta = {};
  for (const [key, type] of Object.entries(schema.meta)) {
    const isOptional = Boolean(optional?.includes(key));
    const isReadOptional = Boolean(schema.optionalReadMeta?.includes(key));
    if (!Object.hasOwn(rawMeta, key) || (isOptional && rawMeta[key] === null)) {
      if (isOptional || (!Object.hasOwn(rawMeta, key) && isReadOptional)) {
        continue;
      }
      return null;
    }
    const coerced = coerceTypedMetaValue(type, rawMeta[key], { strict: true, extraSecrets });
    if (coerced === null || (key === "httpStatus" && (coerced < 100 || coerced > 599))) {
      return null;
    }
    meta[key] = coerced;
  }

  return {
    ts: parsed.ts,
    level: parsed.level,
    pid: parsed.pid,
    component: schema.component,
    event: parsed.event,
    msg: schema.msg,
    meta,
    ...(parsed.truncated === true ? { truncated: true } : {}),
  };
}

function truncateUtf8ByCodepoints(str, maxBytes) {
  let out = "";
  let used = 0;
  for (const ch of str) {
    const size = Buffer.byteLength(ch, "utf8");
    if (used + size > maxBytes) {
      break;
    }
    out += ch;
    used += size;
  }
  return out;
}

export function encodeBoundedLogLine(entry, maxBytes = MAX_LOG_LINE_BYTES) {
  const serialize = (obj) => `${JSON.stringify(obj)}\n`;
  let candidate = entry;
  let line = serialize(candidate);
  if (Buffer.byteLength(line, "utf8") <= maxBytes) {
    return line;
  }

  const keys = Object.keys(candidate.meta || {});
  const trimmedMeta = { ...(candidate.meta || {}) };
  while (keys.length > 0 && Buffer.byteLength(line, "utf8") > maxBytes) {
    delete trimmedMeta[keys.pop()];
    candidate = { ...candidate, meta: trimmedMeta, truncated: true };
    line = serialize(candidate);
  }
  if (Buffer.byteLength(line, "utf8") <= maxBytes) {
    return line;
  }

  const minimal = {
    ts: candidate.ts,
    level: candidate.level,
    pid: candidate.pid,
    component: candidate.component,
    event: candidate.event,
    msg: "",
    meta: {},
    truncated: true,
  };
  const overhead = Buffer.byteLength(serialize(minimal), "utf8");
  minimal.msg = truncateUtf8ByCodepoints(candidate.msg, Math.max(0, maxBytes - overhead));
  return serialize(minimal);
}

async function safeCloseHandle(handle) {
  try {
    await handle.close();
  } catch {
    // Ignore secondary close errors during cleanup.
  }
}

function hasPrivateDirPermissions(st, selfUid) {
  return st.uid === selfUid && (st.mode & 0o077) === 0;
}

async function createPrivateDirHierarchy(targetDir, platform) {
  await fs.mkdir(targetDir, { recursive: true, mode: 0o700 });
  return verifyTrustedAncestors(targetDir, { platform, requirePrivateLeaf: true });
}

async function verifyExistingFileOrMissing(filePath) {
  try {
    const st = await fs.lstat(filePath);
    if (st.isSymbolicLink() || !st.isFile()) {
      const err = new Error(`Unsafe log file node: ${filePath}`);
      err.code = "INSECURE_PATH";
      throw err;
    }
    return st;
  } catch (err) {
    if (err?.code === "ENOENT") {
      return null;
    }
    throw err;
  }
}

async function readAndVerifyOwnerFile(ownerFile, expectedDataDir, platform) {
  let raw;
  try {
    raw = await (async () => {
      const { handle } = await openVerifiedFileHandle(ownerFile, {
        platform,
        requirePrivateMode: true,
        mode: "r",
      });
      try {
        return await handle.readFile("utf8");
      } finally {
        await safeCloseHandle(handle);
      }
    })();
  } catch (err) {
    if (err?.code === "ENOENT") {
      return { exists: false };
    }
    if (err?.code === "INSECURE_PATH") {
      return { exists: true, ok: false, code: "INSECURE_LOG_TARGET" };
    }
    return { exists: true, ok: false, code: "LOG_TARGET_OWNER_CONFLICT" };
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { exists: true, ok: false, code: "LOG_TARGET_OWNER_CONFLICT" };
  }
  if (!parsed || typeof parsed !== "object" || typeof parsed.ownerDataDir !== "string") {
    return { exists: true, ok: false, code: "LOG_TARGET_OWNER_CONFLICT" };
  }
  if (parsed.ownerDataDir !== expectedDataDir) {
    return { exists: true, ok: false, code: "LOG_TARGET_OWNER_CONFLICT" };
  }
  return { exists: true, ok: true };
}

async function listCandidateArchiveSuffixes(logDir, logFilePath) {
  const prefix = `${path.basename(logFilePath).toLowerCase()}.`;
  const suffixes = new Set();
  for (const name of await fs.readdir(logDir)) {
    const foldedName = name.toLowerCase();
    if (foldedName.startsWith(prefix)) {
      const suffix = foldedName.slice(prefix.length);
      if (/^[1-9]\d*$/.test(suffix)) {
        suffixes.add(suffix);
      }
    }
  }
  return suffixes;
}

async function assertUnclaimedLogIsEmpty(logDir, logFilePath) {
  const suffixes = await listCandidateArchiveSuffixes(logDir, logFilePath);
  // Look up the spelling we would use. The volume decides whether case variants alias it.
  const logPaths = [logFilePath, ...Array.from(suffixes, (suffix) => `${logFilePath}.${suffix}`)];
  for (const candidate of logPaths) {
    try {
      await fs.lstat(candidate);
    } catch (error) {
      if (error?.code === "ENOENT") {
        continue;
      }
      throw error;
    }
    const error = new Error("Custom log files need a matching owner marker.");
    error.code = "LOG_TARGET_OWNER_CONFLICT";
    throw error;
  }
}

/**
 * Validate and resolve the plugin log target without creating directories or
 * mutating disk state unless `ensureDir: true` is explicitly passed.
 */
export async function resolveValidatedLogTarget({
  dataDir,
  magpieConfigDir,
  getKnownHostDirs,
  env = process.env,
  homeDir = os.homedir(),
  platform = process.platform,
  ensureDir: shouldCreateDir = false,
} = {}) {
  const rawOverride = env?.[LOG_FILE_ENV];
  const hasOverride = typeof rawOverride === "string" && rawOverride.trim() !== "";
  if (hasOverride) {
    const trimmed = rawOverride.trim();
    if (CONTROL_CHARS_TEST_PATTERN.test(trimmed) || !path.isAbsolute(trimmed)) {
      return {
        ok: false,
        code: "INVALID_LOG_FILE_ENV",
        isOverride: true,
        logFilePath: null,
        exists: false,
      };
    }
    const baseName = path.basename(trimmed);
    if (!baseName || RESERVED_LOG_BASENAME_PATTERN.test(baseName)) {
      return {
        ok: false,
        code: "INVALID_LOG_FILE_ENV",
        isOverride: true,
        logFilePath: null,
        exists: false,
      };
    }
  }

  const resolvedDataInput = path.resolve(dataDir);
  let trustedDataDir;
  try {
    trustedDataDir = await verifyTrustedAncestors(resolvedDataInput, { platform });
  } catch {
    return {
      ok: false,
      code: "INSECURE_LOG_TARGET",
      isOverride: hasOverride,
      logFilePath: null,
      exists: false,
    };
  }

  const canonicalDataDir = trustedDataDir.canonicalPath;
  const rawTarget = hasOverride
    ? path.resolve(rawOverride.trim())
    : getConfigPaths(canonicalDataDir).defaultLogFile;
  const targetDir = path.dirname(rawTarget);
  const baseName = path.basename(rawTarget);

  let trustedDir;
  try {
    trustedDir = await verifyTrustedAncestors(targetDir, { platform });
    if (trustedDir.exists && platform !== "win32") {
      const dirStat = await fs.lstat(trustedDir.canonicalPath);
      if (!hasPrivateDirPermissions(dirStat, process.getuid())) {
        return {
          ok: false,
          code: "INSECURE_LOG_TARGET",
          isOverride: hasOverride,
          logFilePath: null,
          exists: true,
        };
      }
    }
  } catch {
    return {
      ok: false,
      code: "INSECURE_LOG_TARGET",
      isOverride: hasOverride,
      logFilePath: null,
      exists: false,
    };
  }

  const canonicalLogDir = trustedDir.canonicalPath;
  const canonicalLogFile = path.join(canonicalLogDir, baseName);

  // Reserved family must stay strictly outside all Magpie config roots and
  // must not collide with any plugin storage file.
  const reservedPaths = [
    canonicalLogDir,
    canonicalLogFile,
    `${canonicalLogFile}.owner`,
    `${canonicalLogFile}.lock`,
  ];
  for (let i = 1; i <= 9; i += 1) {
    reservedPaths.push(`${canonicalLogFile}.${i}`);
  }
  async function verifyIsolation() {
    const magpieRoots = await collectMagpieConfigRoots({
      magpieConfigDir,
      knownHostDirs: getKnownHostDirs?.(),
      env,
      homeDir,
    });
    const paths = [canonicalDataDir, ...reservedPaths];
    if (magpieRoots.some((root) => paths.some((candidate) => isContainedInDir(candidate, root, platform)))) {
      const error = new Error("Log target overlaps a Magpie configuration directory.");
      error.code = "INSECURE_LOG_TARGET";
      throw error;
    }
  }
  try {
    await verifyIsolation();
  } catch {
    return {
      ok: false,
      code: "INSECURE_LOG_TARGET",
      isOverride: hasOverride,
      logFilePath: null,
      exists: false,
    };
  }
  const collisionTargets = new Set(RESERVED_PLUGIN_ENTRIES.map((name) => path.join(canonicalDataDir, name)));
  for (const candidate of reservedPaths) {
    if (collisionTargets.has(candidate) || RESERVED_PLUGIN_ENTRIES.some((entry) => isContainedInDir(candidate, path.join(canonicalDataDir, entry), platform))) {
      return {
        ok: false,
        code: "INSECURE_LOG_TARGET",
        isOverride: hasOverride,
        logFilePath: null,
        exists: false,
      };
    }
  }

  if (shouldCreateDir && !trustedDir.exists) {
    try {
      trustedDir = await createPrivateDirHierarchy(canonicalLogDir, platform);
    } catch {
      return {
        ok: false,
        code: "INSECURE_LOG_TARGET",
        isOverride: hasOverride,
        logFilePath: null,
        exists: false,
      };
    }
  }

  if (trustedDir.exists) {
    try {
      await verifyExistingFileOrMissing(canonicalLogFile);
      await verifyExistingFileOrMissing(`${canonicalLogFile}.lock`);
    } catch {
      return {
        ok: false,
        code: "INSECURE_LOG_TARGET",
        isOverride: hasOverride,
        logFilePath: null,
        exists: true,
      };
    }
  }

  const ownerFile = `${canonicalLogFile}.owner`;
  let claimed = false;
  if (trustedDir.exists) {
    const ownerCheck = await readAndVerifyOwnerFile(ownerFile, canonicalDataDir, platform);
    let ownerFailure = null;
    if (ownerCheck.exists) {
      claimed = ownerCheck.ok;
      ownerFailure = ownerCheck.code;
    } else if (hasOverride) {
      try {
        await assertUnclaimedLogIsEmpty(canonicalLogDir, canonicalLogFile);
      } catch (error) {
        ownerFailure = error.code === "LOG_TARGET_OWNER_CONFLICT" ? error.code : "INSECURE_LOG_TARGET";
      }
    }
    if (ownerFailure) {
      return {
        ok: false,
        code: ownerFailure,
        isOverride: hasOverride,
        logFilePath: null,
        exists: true,
      };
    }
  }

  return {
    ok: true,
    code: null,
    isOverride: hasOverride,
    canonicalDataDir,
    logDir: canonicalLogDir,
    exists: trustedDir.exists,
    claimed,
    logFilePath: canonicalLogFile,
    ownerFile,
    lockFile: `${canonicalLogFile}.lock`,
    verifyIsolation,
  };
}

/**
 * Resolve effective runtime/API log configuration without writing files.
 */
export async function resolveEffectiveLogConfig({
  dataDir,
  magpieConfigDir,
  getKnownHostDirs,
  defaults = {},
  env = process.env,
  homeDir = os.homedir(),
  platform = process.platform,
} = {}) {
  const config = await loadConfig(dataDir, { defaults });
  const target = await resolveValidatedLogTarget({
    dataDir,
    magpieConfigDir,
    getKnownHostDirs,
    env,
    homeDir,
    platform,
    ensureDir: false,
  });

  let rawEnvLevel = typeof env?.[LOG_LEVEL_ENV] === "string" ? env[LOG_LEVEL_ENV].trim() : "";
  let logLevelEnvWarning = null;
  let effectiveLogLevel = config.logLevel;
  let logLevelSource = "config";

  if (rawEnvLevel) {
    try {
      effectiveLogLevel = normalizeLogLevel(rawEnvLevel);
      logLevelSource = "env";
    } catch {
      logLevelEnvWarning = "INVALID_LOG_LEVEL_ENV";
    }
  }

  let logDisabledReason = null;
  if (!target.ok) {
    effectiveLogLevel = "off";
    logDisabledReason = target.code;
  }

  return {
    logLevel: config.logLevel,
    effectiveLogLevel,
    logLevelSource,
    logLevelEnvWarning,
    logDisabledReason,
    logMaxSizeMb: config.logMaxSizeMb,
    logMaxFiles: config.logMaxFiles,
    logFilePath: target.ok ? target.logFilePath : null,
    target,
  };
}

async function ensureAndVerifyLogOwner(target, platform) {
  await target.verifyIsolation();
  const existing = await readAndVerifyOwnerFile(target.ownerFile, target.canonicalDataDir, platform);
  if (existing.exists) {
    if (!existing.ok) {
      const err = new Error("Log target owner verification failed.");
      err.code = existing.code;
      throw err;
    }
    return;
  }

  if (target.isOverride) {
    await assertUnclaimedLogIsEmpty(target.logDir, target.logFilePath);
  }

  const payload = `${JSON.stringify({ ownerDataDir: target.canonicalDataDir })}\n`;
  await createExclusiveWithPayload(target.ownerFile, payload, 0o600, { platform });
}

async function safeTruncateVerifiedFile(filePath, platform) {
  let opened;
  try {
    opened = await openVerifiedFileHandle(filePath, {
      platform,
      requirePrivateMode: true,
      mode: "r+",
    });
  } catch (err) {
    if (err?.code === "ENOENT") {
      return false;
    }
    throw err;
  }
  try {
    await opened.handle.truncate(0);
    return true;
  } finally {
    await safeCloseHandle(opened.handle);
  }
}

async function safeUnlinkVerifiedArchive(archivePath, logDir, platform) {
  await verifyTrustedAncestors(logDir, { platform, requirePrivateLeaf: true });
  const opened = await openVerifiedFileHandle(archivePath, {
    platform,
    requirePrivateMode: true,
    mode: "r",
  });
  await safeCloseHandle(opened.handle);
  await fs.unlink(archivePath);
}

async function listVerifiedArchiveIndices(target, platform) {
  const indices = [];
  for (const suffix of await listCandidateArchiveSuffixes(target.logDir, target.logFilePath)) {
    const idx = Number(suffix);
    const fullPath = `${target.logFilePath}.${suffix}`;
    try {
      const opened = await openVerifiedFileHandle(fullPath, { platform, requirePrivateMode: true, mode: "r" });
      const size = opened.stat.size;
      await safeCloseHandle(opened.handle);
      indices.push({ idx, fullPath, size, dev: opened.stat.dev, ino: opened.stat.ino });
    } catch (err) {
      if (err?.code === "INSECURE_PATH") {
        throw err;
      }
    }
  }
  indices.sort((a, b) => a.idx - b.idx);
  return indices;
}

async function enforceRetentionLocked(target, { maxSizeMb, maxFiles, platform }) {
  const maxBytes = maxSizeMb * MIB_BYTES;
  let removed = 0;

  const archives = await listVerifiedArchiveIndices(target, platform);
  const remainingArchiveIndices = new Set();
  for (const arch of archives) {
    if (arch.idx >= maxFiles || arch.size > maxBytes) {
      await safeUnlinkVerifiedArchive(arch.fullPath, target.logDir, platform);
      removed += 1;
    } else {
      remainingArchiveIndices.add(arch.idx);
    }
  }

  let activeSize = 0;
  try {
    const opened = await openVerifiedFileHandle(target.logFilePath, { platform, requirePrivateMode: true, mode: "r" });
    activeSize = opened.stat.size;
    await safeCloseHandle(opened.handle);
  } catch (err) {
    if (err?.code !== "ENOENT") {
      throw err;
    }
  }

  if (activeSize > maxBytes) {
    await verifyTrustedAncestors(target.logDir, { platform, requirePrivateLeaf: true });
    await safeTruncateVerifiedFile(target.logFilePath, platform);
    activeSize = 0;
    removed += 1;
  }

  return { removed, activeSize, remainingArchiveIndices };
}

async function withVerifiedLogLock(target, fn) {
  await target.verifyIsolation();
  await verifyExistingFileOrMissing(target.lockFile);
  return withFileLock(target.lockFile, fn, {
    timeoutMs: LOG_LOCK_TIMEOUT_MS,
    staleMs: LOG_LOCK_STALE_MS,
  });
}

/**
 * Enforce saved retention limits on the calling process's own log target.
 * Preserves config.json on failure and reports target-scoped status.
 */
export async function enforceLogRetention({
  dataDir,
  magpieConfigDir,
  getKnownHostDirs,
  defaults = {},
  env = process.env,
  homeDir = os.homedir(),
  platform = process.platform,
  maxSizeMb,
  maxFiles,
} = {}) {
  const target = await resolveValidatedLogTarget({
    dataDir,
    magpieConfigDir,
    getKnownHostDirs,
    env,
    homeDir,
    platform,
    ensureDir: false,
  });

  if (!target.ok) {
    return {
      retentionTargetPath: null,
      retentionApplied: false,
      retentionDeferredReason: target.code,
    };
  }

  if (!target.exists) {
    return {
      retentionTargetPath: target.logFilePath,
      retentionApplied: true,
      retentionDeferredReason: null,
    };
  }

  const effectiveSizeMb = maxSizeMb ?? (await loadConfig(dataDir, { defaults })).logMaxSizeMb;
  const effectiveFiles = maxFiles ?? (await loadConfig(dataDir, { defaults })).logMaxFiles;

  try {
    await withVerifiedLogLock(target, async () => {
      await verifyTrustedAncestors(target.logDir, { platform, requirePrivateLeaf: true });
      await ensureAndVerifyLogOwner(target, platform);
      await enforceRetentionLocked(target, {
        maxSizeMb: effectiveSizeMb,
        maxFiles: effectiveFiles,
        platform,
      });
    });
    return {
      retentionTargetPath: target.logFilePath,
      retentionApplied: true,
      retentionDeferredReason: null,
    };
  } catch (err) {
    const reason = err?.code === "LOCK_TIMEOUT"
      ? "LOCK_TIMEOUT"
      : err?.code === "LOG_TARGET_OWNER_CONFLICT"
        ? "LOG_TARGET_OWNER_CONFLICT"
        : err?.code === "INSECURE_LOG_TARGET" || err?.code === "INSECURE_PATH"
          ? "INSECURE_LOG_TARGET"
          : "RETENTION_ENFORCE_FAILED";
    return {
      retentionTargetPath: target.logFilePath,
      retentionApplied: false,
      retentionDeferredReason: reason,
    };
  }
}

async function rotateBeforeAppendLocked(target, { nextLineBytes, maxSizeMb, maxFiles, platform }) {
  const maxBytes = maxSizeMb * MIB_BYTES;
  const { activeSize, remainingArchiveIndices } = await enforceRetentionLocked(target, {
    maxSizeMb,
    maxFiles,
    platform,
  });

  if (activeSize === 0 || activeSize + nextLineBytes <= maxBytes) {
    return;
  }

  await verifyTrustedAncestors(target.logDir, { platform, requirePrivateLeaf: true });
  if (maxFiles === 1) {
    await safeTruncateVerifiedFile(target.logFilePath, platform);
    return;
  }

  for (let i = maxFiles - 2; i >= 1; i -= 1) {
    if (!remainingArchiveIndices.has(i)) {
      continue;
    }
    const src = `${target.logFilePath}.${i}`;
    const dst = `${target.logFilePath}.${i + 1}`;
    await fs.rename(src, dst);
  }
  await fs.rename(target.logFilePath, `${target.logFilePath}.1`);
}

async function appendLineToTargetLocked(target, line, { maxSizeMb, maxFiles, platform, rotate }) {
  await ensureAndVerifyLogOwner(target, platform);
  const nextLineBytes = Buffer.byteLength(line, "utf8");
  if (rotate) {
    await rotateBeforeAppendLocked(target, { nextLineBytes, maxSizeMb, maxFiles, platform });
  }

  let opened;
  try {
    opened = await openVerifiedFileHandle(target.logFilePath, { platform, requirePrivateMode: true, mode: "a" });
  } catch (err) {
    if (err?.code !== "ENOENT") {
      throw err;
    }
    await createExclusiveWithPayload(target.logFilePath, line, 0o600, { platform });
    return true;
  }

  try {
    if (!rotate && opened.stat.size + nextLineBytes > maxSizeMb * MIB_BYTES) {
      return false;
    }
    await opened.handle.writeFile(line, "utf8");
    return true;
  } finally {
    await safeCloseHandle(opened.handle);
  }
}

async function readTailSlice(filePath, maxBytes, platform) {
  const opened = await openVerifiedFileHandle(filePath, { platform, requirePrivateMode: true, mode: "r" });
  try {
    const fileSize = opened.stat.size;
    const identity = { dev: opened.stat.dev, ino: opened.stat.ino, size: fileSize };
    if (fileSize === 0 || maxBytes <= 0) {
      return { lines: [], bytesRead: 0, partialHead: false, identity };
    }
    const readLen = Math.min(fileSize, maxBytes);
    const startOffset = fileSize - readLen;
    const buf = Buffer.allocUnsafe(readLen);
    let total = 0;
    while (total < readLen) {
      const { bytesRead } = await opened.handle.read(buf, total, readLen - total, startOffset + total);
      if (bytesRead === 0) {
        break;
      }
      total += bytesRead;
    }
    const rawText = buf.subarray(0, total).toString("utf8");
    const split = rawText.split("\n");
    if (startOffset > 0 && split.length > 0) {
      split.shift();
    }
    if (split.length > 0 && split[split.length - 1] === "") {
      split.pop();
    }
    return {
      lines: split,
      bytesRead: total,
      partialHead: startOffset > 0,
      identity,
    };
  } finally {
    await safeCloseHandle(opened.handle);
  }
}

/**
 * Read, filter, reconstruct, and bound log entries read-only across active +
 * rotated archive files without mutating disk or creating missing logDirs.
 */
export async function readLogEntries(options = {}) {
  let result;
  for (let attempt = 1; attempt <= LOG_READ_MAX_ATTEMPTS; attempt += 1) {
    result = await readLogEntriesOnce({ ...options, attempt });
    if (!result.unstable) {
      break;
    }
  }
  return result;
}

async function readLogEntriesOnce({
  dataDir,
  magpieConfigDir,
  getKnownHostDirs,
  env = process.env,
  homeDir = os.homedir(),
  platform = process.platform,
  limit = DEFAULT_LOG_READ_LIMIT,
  level = null,
  extraSecrets = [],
  attempt = 1,
  afterFileRead = null,
} = {}) {
  const clampedLimit = Number.isInteger(limit)
    ? Math.min(MAX_LOG_READ_LIMIT, Math.max(1, limit))
    : DEFAULT_LOG_READ_LIMIT;
  const maxWeight = level && Object.hasOwn(LOG_LEVEL_WEIGHT, level) && level !== "off"
    ? LOG_LEVEL_WEIGHT[level]
    : LOG_LEVEL_WEIGHT.debug;

  const target = await resolveValidatedLogTarget({
    dataDir,
    magpieConfigDir,
    getKnownHostDirs,
    env,
    homeDir,
    platform,
    ensureDir: false,
  });

  if (!target.ok) {
    return {
      ok: true,
      entries: [],
      truncated: false,
      skippedInvalid: 0,
      logFilePath: null,
      logDisabledReason: target.code,
    };
  }

  if (!target.exists || (target.isOverride && !target.claimed)) {
    return {
      ok: true,
      entries: [],
      truncated: false,
      skippedInvalid: 0,
      logFilePath: target.logFilePath,
      logDisabledReason: null,
    };
  }

  const candidateFiles = [];
  const candidateMeta = new Map();
  const activeStat = await verifyExistingFileOrMissing(target.logFilePath);
  if (activeStat) {
    candidateFiles.push(target.logFilePath);
    candidateMeta.set(target.logFilePath, {
      dev: activeStat.dev,
      ino: activeStat.ino,
      size: activeStat.size,
      isActive: true,
    });
  }
  const archives = await listVerifiedArchiveIndices(target, platform);
  for (const arch of archives) {
    candidateFiles.push(arch.fullPath);
    candidateMeta.set(arch.fullPath, {
      dev: arch.dev,
      ino: arch.ino,
      size: arch.size,
      isActive: false,
    });
  }

  let remainingScan = MAX_LOG_SCAN_BYTES;
  let responseBytes = 2; // "[]"
  let skippedInvalid = 0;
  let truncated = false;
  const collectedReversed = [];
  const readIdentities = new Map();

  for (const filePath of candidateFiles) {
    if (remainingScan <= 0) {
      truncated = true;
      break;
    }
    let slice;
    try {
      slice = await readTailSlice(filePath, remainingScan, platform);
    } catch (err) {
      if (err?.code === "ENOENT") {
        return unstableReadResult(target.logFilePath);
      }
      throw err;
    }
    if (typeof afterFileRead === "function") {
      await afterFileRead({ filePath, attempt, slice });
    }
    const expected = candidateMeta.get(filePath);
    const opened = slice.identity;
    const identityChanged = !opened
      || !expected
      || opened.dev !== expected.dev
      || opened.ino !== expected.ino
      || (expected.isActive ? opened.size < expected.size : opened.size !== expected.size);
    if (identityChanged) {
      return unstableReadResult(target.logFilePath);
    }
    readIdentities.set(filePath, {
      dev: opened.dev,
      ino: opened.ino,
      size: opened.size,
      isActive: expected.isActive,
    });

    remainingScan -= slice.bytesRead;
    if (slice.partialHead) {
      truncated = true;
    }

    for (let i = slice.lines.length - 1; i >= 0; i -= 1) {
      const rawLine = slice.lines[i];
      if (!rawLine.trim()) {
        continue;
      }
      const entry = parseAndValidateLogEntry(rawLine, extraSecrets);
      if (!entry) {
        skippedInvalid += 1;
        continue;
      }
      if (LOG_LEVEL_WEIGHT[entry.level] > maxWeight) {
        continue;
      }
      const entryBytes = Buffer.byteLength(JSON.stringify(entry), "utf8") + (collectedReversed.length > 0 ? 1 : 0);
      if (collectedReversed.length >= clampedLimit || responseBytes + entryBytes > MAX_LOG_RESPONSE_BYTES) {
        truncated = true;
        break;
      }
      collectedReversed.push(entry);
      responseBytes += entryBytes;
    }
    if (truncated) {
      break;
    }
  }

  if (await logReadSnapshotChanged(target, candidateMeta.has(target.logFilePath), readIdentities)) {
    return unstableReadResult(target.logFilePath);
  }

  collectedReversed.reverse();
  return {
    ok: true,
    entries: collectedReversed,
    truncated,
    skippedInvalid,
    logFilePath: target.logFilePath,
    logDisabledReason: null,
  };
}

function unstableReadResult(logFilePath) {
  return {
    ok: true,
    entries: [],
    truncated: true,
    skippedInvalid: 0,
    logFilePath,
    logDisabledReason: null,
    unstable: true,
  };
}

async function logReadSnapshotChanged(target, hadActiveFile, readIdentities) {
  const activeStat = await verifyExistingFileOrMissing(target.logFilePath);
  if (!hadActiveFile && activeStat) {
    return true;
  }
  for (const [filePath, expected] of readIdentities) {
    if (filePath === target.logFilePath) {
      const current = activeStat;
      if (!current
        || current.dev !== expected.dev
        || current.ino !== expected.ino
        || current.size < expected.size) {
        return true;
      }
      continue;
    }
    let current;
    try {
      current = await verifyExistingFileOrMissing(filePath);
    } catch {
      return true;
    }
    if (!current
      || current.dev !== expected.dev
      || current.ino !== expected.ino
      || current.size !== expected.size) {
      return true;
    }
  }
  return false;
}

/**
 * Clear active and archive log files under `.log.lock` using target & owner
 * verification ONLY (never requires readable config.json).
 */
export async function clearLogFiles({
  dataDir,
  magpieConfigDir,
  getKnownHostDirs,
  env = process.env,
  homeDir = os.homedir(),
  platform = process.platform,
} = {}) {
  const target = await resolveValidatedLogTarget({
    dataDir,
    magpieConfigDir,
    getKnownHostDirs,
    env,
    homeDir,
    platform,
    ensureDir: false,
  });
  if (!target.ok) {
    const err = new Error(`Cannot clear logs: ${target.code}`);
    err.code = target.code;
    throw err;
  }
  if (!target.exists) {
    return { ok: true, removed: 0, logFilePath: target.logFilePath };
  }

  let removed = 0;
  await withVerifiedLogLock(target, async () => {
    await verifyTrustedAncestors(target.logDir, { platform, requirePrivateLeaf: true });
    await ensureAndVerifyLogOwner(target, platform);

    if (await safeTruncateVerifiedFile(target.logFilePath, platform)) {
      removed += 1;
    }
    const archives = await listVerifiedArchiveIndices(target, platform);
    for (const arch of archives) {
      await safeUnlinkVerifiedArchive(arch.fullPath, target.logDir, platform);
      removed += 1;
    }
  });

  return { ok: true, removed, logFilePath: target.logFilePath };
}

/**
 * Create a bounded, async, lock-serialized JSONL structured logger.
 */
export function createLogger({
  dataDir,
  magpieConfigDir,
  getKnownHostDirs,
  defaults = {},
  env = process.env,
  homeDir = os.homedir(),
  platform = process.platform,
  extraSecrets = [],
  now = () => Date.now(),
  rotate = true,
  verifyStorage,
} = {}) {
  const resolvedDataDir = path.resolve(dataDir);
  const paths = getConfigPaths(resolvedDataDir);

  let cachedEffective = {
    logLevel: "off",
    effectiveLogLevel: "off",
    logMaxSizeMb: 2,
    logMaxFiles: 3,
    logDisabledReason: null,
    logFilePath: paths.defaultLogFile,
  };
  let lastConfigStatMs = 0;
  let lastConfigMtimeMs = null;

  const queue = [];
  let draining = null;
  let droppedCount = 0;
  let writtenCount = 0;

  async function refreshPreFilterConfig(force = false) {
    try {
      await verifyStorage?.();
    } catch {
      return { ...cachedEffective, effectiveLogLevel: "off", logDisabledReason: "INSECURE_LOG_TARGET", logFilePath: null };
    }
    const nowMs = now();
    if (!force && lastConfigStatMs > 0 && nowMs - lastConfigStatMs < CONFIG_POLL_THROTTLE_MS) {
      return cachedEffective;
    }
    lastConfigStatMs = nowMs;

    let mtime = null;
    try {
      const st = await fs.lstat(paths.configFile);
      mtime = st.mtimeMs;
    } catch (err) {
      if (err?.code !== "ENOENT") {
        return cachedEffective;
      }
    }

    if (!force && lastConfigMtimeMs !== null && mtime === lastConfigMtimeMs && !cachedEffective.logDisabledReason) {
      return cachedEffective;
    }

    try {
      const next = await resolveEffectiveLogConfig({
        dataDir: resolvedDataDir,
        magpieConfigDir,
        getKnownHostDirs,
        defaults,
        env,
        homeDir,
        platform,
      });
      cachedEffective = next;
      lastConfigMtimeMs = mtime;
    } catch {
      // Preserve last-good in-memory logger state on unreadable config.json.
    }
    return cachedEffective;
  }

  async function processSingleItem(item) {
    const schema = EVENT_SCHEMAS[item.event];
    const requestedWeight = LOG_LEVEL_WEIGHT[item.level];

    const pre = await refreshPreFilterConfig(false);
    if (pre.logDisabledReason || LOG_LEVEL_WEIGHT[pre.effectiveLogLevel] < requestedWeight) {
      return;
    }

    const target = await resolveValidatedLogTarget({
      dataDir: resolvedDataDir,
      magpieConfigDir,
      getKnownHostDirs,
      env,
      homeDir,
      platform,
      ensureDir: true,
    });
    if (!target.ok) {
      cachedEffective = { ...cachedEffective, effectiveLogLevel: "off", logDisabledReason: target.code, logFilePath: null };
      droppedCount += 1;
      return;
    }

    await withVerifiedLogLock(target, async () => {
      let authConfig;
      try {
        authConfig = await resolveEffectiveLogConfig({
          dataDir: resolvedDataDir,
          magpieConfigDir,
          getKnownHostDirs,
          defaults,
          env,
          homeDir,
          platform,
        });
      } catch {
        // Fail closed inside .log.lock: never write or mutate archives using stale in-memory limits.
        droppedCount += 1;
        return;
      }

      cachedEffective = authConfig;
      if (authConfig.logDisabledReason || LOG_LEVEL_WEIGHT[authConfig.effectiveLogLevel] < requestedWeight) {
        return;
      }

      const record = {
        ts: item.ts,
        level: item.level,
        pid: process.pid,
        component: schema.component,
        event: item.event,
        msg: schema.msg,
        meta: buildSanitizedMeta(schema, item.meta, extraSecrets),
      };
      const encoded = encodeBoundedLogLine(record);
      const written = await appendLineToTargetLocked(target, encoded, {
        maxSizeMb: authConfig.logMaxSizeMb,
        maxFiles: authConfig.logMaxFiles,
        platform,
        rotate,
      });
      if (written) {
        writtenCount += 1;
      } else {
        droppedCount += 1;
      }
    });
  }

  async function drainQueue() {
    while (queue.length > 0) {
      const next = queue.shift();
      try {
        await processSingleItem(next);
      } catch {
        droppedCount += 1;
      }
    }
  }

  function scheduleDrain() {
    if (!draining) {
      draining = drainQueue().finally(() => {
        draining = null;
      });
    }
    return draining;
  }

  function log(level, event, meta = {}) {
    const schema = typeof event === "string" && Object.hasOwn(EVENT_SCHEMAS, event)
      ? EVENT_SCHEMAS[event]
      : null;
    if (!schema) {
      return;
    }
    const resolvedLevel = schema.levels
      ? (schema.levels.includes(level) ? level : schema.levels[0])
      : schema.level;

    if (queue.length >= MAX_LOG_QUEUE) {
      droppedCount += 1;
      return;
    }

    queue.push({
      ts: new Date(now()).toISOString(),
      level: resolvedLevel,
      event,
      meta,
    });
    void scheduleDrain();
  }

  return {
    log,
    debug: (event, meta) => log("debug", event, meta),
    info: (event, meta) => log("info", event, meta),
    warn: (event, meta) => log("warn", event, meta),
    error: (event, meta) => log("error", event, meta),
    reloadConfig: () => refreshPreFilterConfig(true),
    flush: async () => {
      if (draining) {
        await draining;
      }
    },
    getStats: () => ({
      queued: queue.length,
      droppedCount,
      writtenCount,
      effectiveLogLevel: cachedEffective.effectiveLogLevel,
      logDisabledReason: cachedEffective.logDisabledReason,
    }),
  };
}
