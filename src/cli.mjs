import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import {
  buildMonthlySnapshot,
  isValidCalendarDay,
  isValidCalendarMonth,
} from "./aggregator.mjs";
import {
  canonicalJson,
  openVerifiedRegularFile,
  readJsonVerified,
  verifyTrustedAncestors,
} from "./atomic-fs.mjs";
import {
  acknowledgeLegacyFallback,
  ALLOWED_LOG_MAX_SIZE_MB,
  commitFallbackStorageMarker,
  getPublicConfigView,
  loadConfig,
  loadGitHubToken,
  maskToken,
  resolveEffectiveDataDir,
  resolveGitHubApiBaseUrl,
  resolveMagpieConfigDir,
  updateConfigAndToken,
  validateGitHubToken,
} from "./config.mjs";
import { createGitHubRelayStore, isGitCommitSha } from "./github-store.mjs";
import {
  clearLogFiles,
  createLogger,
  DEFAULT_LOG_READ_LIMIT,
  enforceLogRetention,
  LOG_LEVEL_WEIGHT,
  MAX_LOG_READ_LIMIT,
  readLogEntries,
  resolveEffectiveLogConfig,
} from "./logger.mjs";
import {
  DEVICE_ID_PATTERN,
  listLocalMonths,
  loadLocalMonthRows,
  resolveDeviceIdentity,
  resolveGatewayBaseUrl,
} from "./magpie-client.mjs";
import {
  buildConfigScopeKey,
  createSyncEngine,
  getAutoPullDecision,
  resolveEffectiveDeviceIdentity,
  safeResolveRelayApiBaseUrl,
} from "./sync-engine.mjs";
import { formatLogPreviewLine } from "./ui/view-model.mjs";
import { PLUGIN_VERSION } from "./version.mjs";

const MAX_STDIN_TOKEN_BYTES = 4096;
const HEALTH_PROBE_TIMEOUT_MS = 1000;
const LOCK_STALE_DEFAULT_MS = 60_000;

const READ_PUBLIC_KEYS = new Set([
  "port",
  "deviceName",
  "lang",
  "modelPalette",
  "repo",
  "branch",
  "prefix",
  "pushEnabled",
  "pushIntervalSec",
  "autoSyncIntervalMin",
  "filterForwarded",
  "logLevel",
  "effectiveLogLevel",
  "logLevelSource",
  "logMaxSizeMb",
  "logMaxFiles",
  "logFilePath",
  "deviceId",
  "tokenConfigured",
  "tokenSource",
  "tokenHint",
]);
const BOOLEAN_SET_KEYS = new Set(["pushEnabled", "filterForwarded"]);
const INT_SET_KEYS = new Set(["port", "pushIntervalSec", "autoSyncIntervalMin", "logMaxSizeMb", "logMaxFiles"]);
const STRING_SET_KEYS = new Set(["deviceName", "lang", "repo", "branch", "prefix", "logLevel"]);
const SUMMARY_RANGES = new Set(["today", "7d", "30d", "all"]);
const SUMMARY_BREAKDOWNS = new Set(["agents", "models", "providers"]);

const ALL_OPTIONS = {
  json: { type: "boolean", default: false },
  "data-dir": { type: "string" },
  "magpie-config-dir": { type: "string" },
  "no-color": { type: "boolean", default: false },
  help: { type: "boolean", short: "h", default: false },
  version: { type: "boolean", short: "v", default: false },
  "local-only": { type: "boolean", default: false },
  "push-only": { type: "boolean", default: false },
  "pull-only": { type: "boolean", default: false },
  "if-stale": { type: "boolean", default: false },
  force: { type: "boolean", default: false },
  repo: { type: "string" },
  branch: { type: "string" },
  prefix: { type: "string" },
  "token-stdin": { type: "boolean", default: false },
  "require-write": { type: "boolean", default: false },
  device: { type: "string" },
  breakdown: { type: "string" },
  "local-sync": { type: "boolean", default: false },
  stdin: { type: "boolean", default: false },
  fetch: { type: "boolean", default: false },
  "fail-on-findings": { type: "boolean", default: false },
  strict: { type: "boolean", default: false },
  limit: { type: "string" },
  level: { type: "string" },
  follow: { type: "boolean", default: false },
  raw: { type: "boolean", default: false },
  clear: { type: "boolean", default: false },
};

const COMMAND_ALLOWED_FLAGS = {
  status: new Set([]),
  sync: new Set(["local-only", "push-only", "pull-only", "if-stale", "force"]),
  test: new Set(["repo", "branch", "prefix", "token-stdin", "require-write"]),
  summary: new Set(["device", "breakdown", "local-sync"]),
  config: new Set(["stdin"]),
  devices: new Set(["fetch", "fail-on-findings"]),
  doctor: new Set(["strict"]),
  logs: new Set(["limit", "level", "follow", "raw", "clear"]),
};

const GLOBAL_FLAGS = new Set(["json", "data-dir", "magpie-config-dir", "no-color", "help", "version"]);

export class CliError extends Error {
  constructor(exitCode, code, message, extra = undefined) {
    super(message);
    this.name = "CliError";
    this.exitCode = exitCode;
    this.code = code;
    this.extra = extra;
  }
}

/**
 * Redact known secrets, GitHub PATs, auth headers, and embedded URL credentials
 * from CLI error messages and terminal output.
 */
export function sanitizeCliOutput(text, secrets = []) {
  let out = typeof text === "string" ? text : String(text || "");
  for (const secret of secrets) {
    if (typeof secret === "string" && secret.trim()) {
      out = out.split(secret.trim()).join("[REDACTED]");
    }
  }
  out = out.replace(
    /(authorization|proxy-authorization|x-multi-usage-token)\s*[:=]\s*[^\r\n;]+/gi,
    "$1: [REDACTED]",
  );
  out = out.replace(/\b(?:gh[pousr]_[A-Za-z0-9_]{6,}|github_pat_[A-Za-z0-9_]{6,})\b/g, "[REDACTED_TOKEN]");
  out = out.replace(
    /\b(?:bearer|basic)\s+[A-Za-z0-9._~+/=-]{4,}|\btoken\s*[:=]\s*[A-Za-z0-9._~+/=-]{4,}/gi,
    "[REDACTED_AUTH]",
  );
  out = out.replace(/https?:\/\/[^/\s:@]+:[^/\s@]*@/gi, "https://[REDACTED]@");
  return out;
}

export function findFollowDeltaStart(seenKeys, nextKeys) {
  let overlap = Math.min(seenKeys.length, nextKeys.length);
  while (overlap > 0) {
    let match = true;
    for (let j = 0; j < overlap; j += 1) {
      if (seenKeys[seenKeys.length - overlap + j] !== nextKeys[j]) {
        match = false;
        break;
      }
    }
    if (match) {
      return overlap;
    }
    overlap -= 1;
  }
  if (seenKeys.length === 0) {
    return 0;
  }
  // If a truncated seed is an older slice of the wider poll window, anchor on
  // its last entry and emit only what follows it.
  const lastKey = seenKeys[seenKeys.length - 1];
  let bestAnchor = -1;
  let bestRun = 0;
  for (let i = 0; i < nextKeys.length; i += 1) {
    if (nextKeys[i] !== lastKey) {
      continue;
    }
    let run = 1;
    while (run <= i
      && run < seenKeys.length
      && seenKeys[seenKeys.length - 1 - run] === nextKeys[i - run]) {
      run += 1;
    }
    if (run >= bestRun) {
      bestRun = run;
      bestAnchor = i;
    }
  }
  return bestAnchor >= 0 ? bestAnchor + 1 : 0;
}

/**
 * Parse argv strictly without throwing raw user values in parser diagnostics.
 */
export function parseCliArgs(argv) {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      options: ALL_OPTIONS,
      strict: true,
      allowPositionals: true,
    });
  } catch {
    throw new CliError(2, "INVALID_ARGUMENTS", "Invalid CLI arguments or options. Run with --help to view usage.");
  }

  const { values, positionals } = parsed;
  const command = positionals[0] || "";
  const rest = positionals.slice(1);

  if (values.version && command) {
    throw new CliError(2, "INVALID_ARGUMENTS", "--version cannot be combined with a subcommand.");
  }

  if (command && !Object.prototype.hasOwnProperty.call(COMMAND_ALLOWED_FLAGS, command)) {
    throw new CliError(2, "UNKNOWN_COMMAND", "Unknown command. Run with --help to view usage.");
  }

  if (!values.help && command) {
    const allowedForCommand = COMMAND_ALLOWED_FLAGS[command];
    for (const key of Object.keys(values)) {
      if (GLOBAL_FLAGS.has(key) || values[key] === false || values[key] === undefined) {
        continue;
      }
      if (!allowedForCommand.has(key)) {
        throw new CliError(2, "INVALID_OPTION", `Option --${key} is not valid for command "${command}".`);
      }
    }
  } else if (!values.help && !values.version) {
    for (const key of Object.keys(values)) {
      if (!GLOBAL_FLAGS.has(key) && values[key] !== false && values[key] !== undefined) {
        throw new CliError(2, "INVALID_OPTION", `Option --${key} requires a subcommand.`);
      }
    }
  }

  return {
    command,
    positionals: rest,
    flags: values,
  };
}

function buildHelpText(command = "") {
  const byCommand = {
    status: "Usage: magpie-multi-usage status [global options]\n\nShow plugin configuration, device identity, sync state, and loopback daemon health (read-only).",
    sync: "Usage: magpie-multi-usage sync [--local-only | --push-only | --pull-only] [--if-stale] [--force]\n\nTrigger local ingestion, remote push, and/or remote pull.",
    test: "Usage: magpie-multi-usage test [--repo <owner/repo>] [--branch <name>] [--prefix <dir>] [--token-stdin] [--require-write]\n\nVerify private repository access and permissions without modifying state.json.",
    summary: "Usage: magpie-multi-usage summary [today|7d|30d|all] [--device <id|all>] [--breakdown agents|models|providers] [--local-sync]\n\nDisplay aggregated token usage across local and cached remote devices.",
    config: [
      "Usage:",
      "  magpie-multi-usage config get [key]",
      "  magpie-multi-usage config set <key> <value>",
      "  magpie-multi-usage config set-token --stdin",
      "  magpie-multi-usage config clear-token",
    ].join("\n"),
    devices: [
      "Usage:",
      "  magpie-multi-usage devices list",
      "  magpie-multi-usage devices audit [--fetch] [--fail-on-findings]",
    ].join("\n"),
    doctor: "Usage: magpie-multi-usage doctor [--strict]\n\nRun read-only offline and service diagnostics.",
    logs: "Usage: magpie-multi-usage logs [--limit <1-500>] [--level <error|warn|info|debug>] [--follow] [--raw] [--clear]\n\nRead, tail, or clear structured plugin logs.",
  };

  if (command && byCommand[command]) {
    return `${byCommand[command]}\n\nGlobal flags: --json, --data-dir <path>, --magpie-config-dir <path>, --no-color, -h/--help\n`;
  }

  return [
    "magpie-multi-usage — Headless CLI for Magpie Multi-Device Usage",
    "",
    "Usage:",
    "  magpie-multi-usage <command> [options]",
    "",
    "Commands:",
    "  status               Inspect config, identity, sync timestamps, and daemon health (read-only)",
    "  sync                 Run ingest, push, and/or pull phases",
    "  test                 Verify GitHub private repository relay access (read-only)",
    "  summary              Show aggregated usage summary (read-only unless --local-sync)",
    "  config               Manage config.json settings and 0600 credentials.json token",
    "  devices              List configured/cached devices and audit duplicate identities",
    "  doctor               Run non-mutating environment and storage health checks",
    "  logs                 Read, follow, or clear structured plugin logs",
    "",
    "Global options:",
    "  --json                     Emit machine-readable JSON on stdout",
    "  --data-dir <path>          Override plugin data directory",
    "  --magpie-config-dir <path> Override read-only Magpie config directory",
    "  --no-color                 Disable ANSI styling",
    "  -v, --version              Print version",
    "  -h, --help                 Show help",
    "",
  ].join("\n");
}

function resolveColorEnabled(flags, deps, env) {
  if (flags["no-color"] || env.NO_COLOR !== undefined) {
    return false;
  }
  return Boolean(deps.isTTY ?? deps.stdout?.isTTY);
}

function paint(text, ansiCode, useColor) {
  return useColor ? `\u001b[${ansiCode}m${text}\u001b[0m` : text;
}

function formatFailure(source, defaultCode, defaultMessage = "unknown error") {
  return {
    code: source?.code || defaultCode,
    message: source?.error || source?.message || defaultMessage,
  };
}

function pushFailCheck(checks, name, defaultCode, err, secrets) {
  const f = formatFailure(err, defaultCode);
  const details = [
    ...(err?.reason ? [`reason=${err.reason}`] : []),
    ...(err?.mode ? [`mode=${err.mode}`] : []),
  ];
  const suffix = details.length > 0 ? ` (${details.join(", ")})` : "";
  checks.push({
    name,
    status: "fail",
    code: f.code,
    ...(err?.reason ? { reason: err.reason } : {}),
    ...(err?.mode ? { mode: err.mode } : {}),
    message: sanitizeCliOutput(`${f.message}${suffix}`, secrets),
  });
}

async function readTokenFromStdin({ stdin, isStdinTTY }) {
  if (isStdinTTY) {
    throw new CliError(
      2,
      "STDIN_TTY_FORBIDDEN",
      "Refusing to read a GitHub token interactively from a TTY. Pipe the token via stdin instead.",
    );
  }

  const chunks = [];
  let totalBytes = 0;
  for await (const chunk of stdin) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8");
    totalBytes += buf.byteLength;
    if (totalBytes > MAX_STDIN_TOKEN_BYTES) {
      throw new CliError(2, "CONFIG_TOKEN_TOO_LARGE", `Token stdin input exceeds ${MAX_STDIN_TOKEN_BYTES} bytes.`);
    }
    chunks.push(buf);
  }

  const raw = Buffer.concat(chunks).toString("utf8").replace(/[\r\n]+$/, "");
  try {
    return validateGitHubToken(raw);
  } catch (err) {
    const f = formatFailure(err, "INVALID_TOKEN", "Invalid GitHub token.");
    throw new CliError(2, f.code, f.message);
  }
}

async function probeServiceHealth(port, fetchImpl, timeoutMs = HEALTH_PROBE_TIMEOUT_MS) {
  const url = `http://127.0.0.1:${port}/api/health`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, { method: "GET", redirect: "error", signal: controller.signal });
    const body = await res.json();
    if (!res.ok || !body?.ok) {
      return { running: false, port, url, error: `HTTP ${res.status}` };
    }
    // `/api/health` serves `{ ok, version }`; keep the legacy `pluginVersion`
    // fallback so mixed-version hosts still report a version.
    const reportedVersion = typeof body.version === "string" && body.version.trim() !== ""
      ? body.version
      : typeof body.pluginVersion === "string" && body.pluginVersion.trim() !== ""
        ? body.pluginVersion
        : null;
    return { running: true, port, url, version: reportedVersion };
  } catch (err) {
    return {
      running: false,
      port,
      url,
      error: err?.name === "AbortError" ? "Timed out probing service health." : "Service not reachable.",
    };
  } finally {
    clearTimeout(timer);
  }
}

function formatHumanSummary(payload, useColor) {
  const { summary, breakdown, range } = payload;
  const totals = summary.totals;
  const lines = [
    paint(`Usage Summary (${range})`, "1", useColor),
    `  Devices: ${summary.devices.length}   Calls: ${totals.calls}   Errors: ${totals.errors}`,
    `  Tokens:  total=${totals.totalTokens} (in=${totals.input}, out=${totals.output}, cacheRead=${totals.cacheRead}, cacheWrite=${totals.cacheWrite})`,
    `  Cost:    $${totals.cost}   Cache hit: ${(totals.cacheHitRatio * 100).toFixed(1)}%`,
  ];

  const list = breakdown ? summary.breakdowns?.[breakdown] || [] : [];
  if (breakdown && list.length > 0) {
    lines.push(`  Top ${breakdown}:`);
    for (const item of list.slice(0, 10)) {
      lines.push(`    - ${item.name}: tokens=${item.totalTokens}, calls=${item.calls}, cost=$${item.cost}`);
    }
  }
  return lines.join("\n");
}

function computeComparableDayMetrics(bucket) {
  return {
    calls: bucket.calls ?? 0,
    errors: bucket.errors ?? 0,
    input: bucket.input ?? 0,
    output: bucket.output ?? 0,
    cacheRead: bucket.cacheRead ?? 0,
    cacheWrite: bucket.cacheWrite ?? 0,
    cost: bucket.cost ?? 0,
    byModel: bucket.byModel ?? {},
    byAgent: bucket.byAgent ?? {},
    byProvider: bucket.byProvider ?? {},
  };
}

async function checkLocalLedgerPrefixMatch({ dataDir, month, day, oldDay, newDay, filterForwarded }) {
  const localMonthsDir = path.join(path.resolve(dataDir), "local-months");
  const monthRead = await readJsonVerified(path.join(localMonthsDir, `${month}.json`), {
    requirePrivateMode: false,
  });
  const rowsMap = monthRead.status === "ok" ? monthRead.value?.rows : null;
  if (!rowsMap || typeof rowsMap !== "object" || Array.isArray(rowsMap)) {
    return false;
  }

  const dayRows = Object.values(rowsMap)
    .filter((row) => (
      row
      && row.day === day
      && row.month === month
      && (!filterForwarded || row.via === "")
    ));
  if (dayRows.length === 0 || !dayRows.every((row) => Number.isInteger(row.seq) && row.seq >= 0)) {
    return false;
  }
  const uniqueSeqs = new Set(dayRows.map((row) => row.seq));
  if (uniqueSeqs.size !== dayRows.length) {
    return false;
  }
  dayRows.sort((a, b) => a.seq - b.seq);

  const expectedNew = canonicalJson(computeComparableDayMetrics(newDay));
  const fullSnap = buildMonthlySnapshot({
    deviceId: "keep",
    month,
    rows: dayRows,
    filterForwarded: false,
  }).snapshot.days[day];
  if (!fullSnap || canonicalJson(computeComparableDayMetrics(fullSnap)) !== expectedNew) {
    return false;
  }

  // Every remaining row contributes exactly `calls: 1`, so the older snapshot
  // can only equal the aggregate of one prefix length: its recorded call count.
  // Build that single prefix instead of re-aggregating every possible prefix.
  const expectedOld = computeComparableDayMetrics(oldDay);
  const prefixLength = expectedOld.calls;
  if (!Number.isInteger(prefixLength) || prefixLength < 1 || prefixLength > dayRows.length) {
    return false;
  }
  const prefixSnap = buildMonthlySnapshot({
    deviceId: "trim",
    month,
    rows: dayRows.slice(0, prefixLength),
    filterForwarded: false,
  }).snapshot.days[day];
  return Boolean(prefixSnap) && canonicalJson(computeComparableDayMetrics(prefixSnap)) === canonicalJson(expectedOld);
}

async function inspectLockArtifacts(
  dataDir,
  nowFn,
  {
    platform = process.platform,
    killImpl = process.kill,
    readdirImpl = fs.readdir,
    lockPrefixes = [".sync.lock", ".config.lock", ".pull.lock"],
  } = {},
) {
  let entries = [];
  try {
    entries = await readdirImpl(dataDir);
  } catch (err) {
    if (err?.code === "ENOENT") {
      return [];
    }
    return [{ file: ".", kind: "unreadable_dir" }];
  }

  const issues = [];
  for (const name of entries.sort()) {
    if (!lockPrefixes.some((prefix) => name.startsWith(prefix))) {
      continue;
    }
    const fullPath = path.join(dataDir, name);
    if (name.includes(".reclaim.") || name.includes(".tmp.")) {
      issues.push({ file: name, kind: "orphaned_artifact" });
      continue;
    }
    try {
      const raw = await openVerifiedRegularFile(fullPath, { platform, requirePrivateMode: true });
      const parsed = JSON.parse(raw);
      const acquiredAt = typeof parsed?.acquiredAt === "number" ? parsed.acquiredAt : Date.parse(parsed?.acquiredAt);
      let dead = false;
      if (Number.isInteger(parsed?.pid) && parsed.pid > 0) {
        try {
          killImpl(parsed.pid, 0);
        } catch (killErr) {
          if (killErr?.code === "ESRCH") {
            dead = true;
          }
        }
      }
      if (!parsed || dead || !Number.isFinite(acquiredAt) || nowFn() - acquiredAt > LOCK_STALE_DEFAULT_MS) {
        issues.push({ file: name, kind: dead ? "dead_owner" : "stale_or_corrupt" });
      }
    } catch {
      issues.push({ file: name, kind: "unreadable_or_special" });
    }
  }
  return issues;
}

function getCachedRemoteDevicesMap(state, activeTargetKey) {
  return activeTargetKey ? state?.remoteTargets?.[activeTargetKey]?.devices || null : null;
}

/**
 * Detect whether a persisted fallbackDeviceId still poses a split-identity risk
 * against the active Magpie ID. Once the active target has already pushed under
 * the active ID and the fallback ID is absent from remote devices, the stale
 * fallback field alone is no longer an active split.
 */
function hasFallbackIdentitySplit({
  identity,
  fallbackId,
  pushedRecord,
  remoteDevicesMap,
  remoteDeviceIds,
}) {
  if (!identity?.deviceId || identity.source !== "magpie") {
    return false;
  }
  const normalizedFallback = typeof fallbackId === "string" ? fallbackId.trim().toLowerCase() : "";
  if (!DEVICE_ID_PATTERN.test(normalizedFallback) || normalizedFallback === identity.deviceId) {
    return false;
  }
  const resolvedSelfId = identity.resolvedDeviceId ?? identity.deviceId;
  const pushedAligned = Boolean(pushedRecord?.deviceId && pushedRecord.deviceId === resolvedSelfId);
  if (!pushedAligned) {
    return true;
  }
  if (remoteDevicesMap && Object.prototype.hasOwnProperty.call(remoteDevicesMap, normalizedFallback)) {
    return true;
  }
  if (remoteDeviceIds && remoteDeviceIds.has(normalizedFallback)) {
    return true;
  }
  return false;
}

/**
 * Execute the CLI entrypoint with injectable stdio, env, clock, and HTTP dependencies.
 */
export async function runCli(argv, deps = {}) {
  const env = deps.env || process.env;
  const homeDir = deps.homeDir || os.homedir();
  const platform = deps.platform || process.platform;
  const stdout = deps.stdout || process.stdout;
  const stderr = deps.stderr || process.stderr;
  const stdin = deps.stdin || process.stdin;
  const isStdinTTY = deps.isStdinTTY ?? Boolean(stdin?.isTTY);
  const now = deps.now || Date.now;
  const fetchImpl = deps.fetchImpl || globalThis.fetch;
  const createSyncEngineImpl = deps.createSyncEngineImpl || createSyncEngine;
  const createStoreImpl = deps.createStoreImpl || createGitHubRelayStore;
  const killImpl = deps.killImpl || process.kill;
  const readdirImpl = deps.readdirImpl || fs.readdir;
  const probeTimeoutMs = deps.probeTimeoutMs ?? HEALTH_PROBE_TIMEOUT_MS;
  const version = deps.version || PLUGIN_VERSION;
  const followPollMs = deps.followPollMs ?? 500;
  const maxFollowTicks = deps.maxFollowTicks ?? Infinity;
  const followSignal = deps.signal || null;
  const sleepImpl = deps.sleep || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const readLogEntriesImpl = deps.readLogEntries || readLogEntries;
  const secrets = [];
  const cmdStartMs = now();

  const emitMutatingCommandLog = async (targetDataDir, targetMagpieDir, cmdName, exitCode) => {
    const cliLogger = createLogger({
      dataDir: targetDataDir,
      magpieConfigDir: targetMagpieDir,
      env,
      homeDir,
      platform,
      now,
      // The Magpie service can inherit a smaller limit than the CLI default.
      defaults: cmdName === "config" ? { logMaxSizeMb: Math.min(...ALLOWED_LOG_MAX_SIZE_MB) } : undefined,
      rotate: cmdName !== "config",
    });
    cliLogger.debug("cli.command", {
      command: cmdName,
      exitCode,
      durationMs: Math.max(0, now() - cmdStartMs),
    });
    await cliLogger.flush();
  };

  const emitResult = (flags, ok, jsonPayload, humanText) => {
    if (flags.json) {
      stdout.write(`${sanitizeCliOutput(JSON.stringify(jsonPayload), secrets)}\n`);
    } else {
      const targetStream = ok ? stdout : stderr;
      targetStream.write(`${sanitizeCliOutput(humanText, secrets)}\n`);
    }
  };

  let flags = {};
  let command = "";
  let positionals = [];

  try {
    ({ command, positionals, flags } = parseCliArgs(argv));
    const useColor = resolveColorEnabled(flags, deps, env);

    if (flags.version) {
      emitResult(flags, true, { ok: true, version }, `magpie-multi-usage v${version}`);
      return 0;
    }

    if (flags.help || !command) {
      stdout.write(buildHelpText(command));
      return 0;
    }

    const resolvedMagpieConfigDir = flags["magpie-config-dir"]
      ? path.resolve(flags["magpie-config-dir"])
      : resolveMagpieConfigDir({ env, homeDir });

    let storageResolution = null;
    let resolvedDataDir = null;
    if (command !== "doctor") {
      storageResolution = await resolveEffectiveDataDir({
        optionDataDir: flags["data-dir"] || "",
        magpieConfigDir: resolvedMagpieConfigDir,
        env,
        homeDir,
        platform,
      });
      resolvedDataDir = storageResolution.dataDir;
    }

    let engine = resolvedDataDir
      ? createSyncEngineImpl({
          dataDir: resolvedDataDir,
          magpieConfigDir: resolvedMagpieConfigDir,
          env,
          homeDir,
          now,
          fetchImpl,
          pluginVersion: version,
          storageResolution,
        })
      : null;

    if (command === "status") {
      if (positionals.length > 0) {
        throw new CliError(2, "INVALID_ARGUMENTS", "status does not accept positional arguments.");
      }
      const inspected = await engine.inspectState({ persistFallback: false });
      const [pubConfig, logCfg] = await Promise.all([
        getPublicConfigView(resolvedDataDir, {
          deviceId: inspected.identity.deviceId || "",
          env,
        }),
        resolveEffectiveLogConfig({
          dataDir: resolvedDataDir,
          magpieConfigDir: resolvedMagpieConfigDir,
          env,
          homeDir,
          platform,
        }),
      ]);
      const logging = {
        logLevel: logCfg.logLevel,
        effectiveLogLevel: logCfg.effectiveLogLevel,
        logLevelSource: logCfg.logLevelSource,
        logLevelEnvWarning: logCfg.logLevelEnvWarning,
        logDisabledReason: logCfg.logDisabledReason,
        logMaxSizeMb: logCfg.logMaxSizeMb,
        logMaxFiles: logCfg.logMaxFiles,
        logFilePath: logCfg.logFilePath,
      };
      const pushedRecord = inspected.activeTargetKey
        ? inspected.state.pushedTargets?.[inspected.activeTargetKey] || null
        : null;
      const fallbackId = inspected.state.fallbackDeviceId || null;
      const resolvedSelfId = inspected.identity.resolvedDeviceId ?? inspected.identity.deviceId;
      const remoteDevicesMap = getCachedRemoteDevicesMap(inspected.state, inspected.activeTargetKey);
      const remoteDeviceIds = Array.isArray(inspected.remoteDevices)
        ? new Set(inspected.remoteDevices.map((d) => d?.deviceId).filter(Boolean))
        : null;
      const identityMismatch = Boolean(
        inspected.identity.pinned
        || (
          inspected.identity.deviceId
          && (
            (pushedRecord?.deviceId && pushedRecord.deviceId !== resolvedSelfId)
            || hasFallbackIdentitySplit({
              identity: inspected.identity,
              fallbackId,
              pushedRecord,
              remoteDevicesMap,
              remoteDeviceIds,
            })
          )
        ),
      );
      const service = await probeServiceHealth(pubConfig.port, fetchImpl, probeTimeoutMs);
      const payload = {
        ok: true,
        dataDir: resolvedDataDir,
        storageSource: storageResolution.source,
        fallbackUsed: storageResolution.fallbackUsed,
        magpieConfigDir: resolvedMagpieConfigDir,
        config: { ...pubConfig, ...logging },
        logging,
        identity: inspected.identity,
        identityMismatch,
        fallbackDeviceId: fallbackId,
        pushedDeviceId: pushedRecord?.deviceId || null,
        service,
        sync: inspected.summary.sync,
      };
      const identityLabel = inspected.identity.pinned
        ? `pinned, ${inspected.identity.resolvedSource}=${inspected.identity.resolvedDeviceId}`
        : inspected.identity.source;
      const loggingLabel = logging.logDisabledReason
        ? `disabled (${logging.logDisabledReason})`
        : `${logging.effectiveLogLevel} (${logging.logLevelSource}, ${logging.logMaxFiles}x${logging.logMaxSizeMb} MiB)`;
      const humanLines = [
        paint("Magpie Multi-Usage Status", "1", useColor),
        `  Data dir:       ${resolvedDataDir}`,
        `  Identity:       ${inspected.identity.deviceId || "(uninitialized)"} (${identityLabel})`,
        `  Repository:     ${pubConfig.repo || "(not configured)"}`,
        `  GitHub token:   ${pubConfig.tokenConfigured ? `${pubConfig.tokenHint} (${pubConfig.tokenSource})` : "not configured"}`,
        `  Logging:        ${loggingLabel}`,
        `  Service:        ${service.running ? `running on port ${service.port}${service.version ? ` (v${service.version})` : ""}` : `not running (${service.error})`}`,
        `  Identity split: ${identityMismatch ? "YES (fallback vs magpie mismatch)" : "no"}`,
      ];
      emitResult(flags, true, payload, humanLines.join("\n"));
      return 0;
    }

    if (command === "sync") {
      if (positionals.length > 0) {
        throw new CliError(2, "INVALID_ARGUMENTS", "sync does not accept positional arguments.");
      }
      const modes = [flags["local-only"], flags["push-only"], flags["pull-only"]].filter(Boolean);
      if (modes.length > 1) {
        throw new CliError(2, "CONFLICTING_FLAGS", "Choose at most one of --local-only, --push-only, or --pull-only.");
      }
      if (flags["local-only"] && (flags["if-stale"] || flags.force)) {
        throw new CliError(2, "CONFLICTING_FLAGS", "--local-only cannot be combined with --if-stale or --force.");
      }
      if (flags["push-only"] && flags["if-stale"]) {
        throw new CliError(2, "CONFLICTING_FLAGS", "--push-only cannot be combined with --if-stale.");
      }
      if (flags["pull-only"] && flags.force) {
        throw new CliError(2, "CONFLICTING_FLAGS", "--pull-only cannot be combined with --force.");
      }

      const finishSync = async (exitCode) => {
        await emitMutatingCommandLog(resolvedDataDir, resolvedMagpieConfigDir, "sync", exitCode);
        return exitCode;
      };

      if (flags["local-only"]) {
        const local = await engine.ingestLocal();
        const ok = Boolean(local.ok);
        emitResult(
          flags,
          ok,
          { ok, mode: "local-only", local },
          ok ? `Local ingest complete (+${local.rowsIngested ?? 0} rows).` : `Local ingest failed: ${formatFailure(local, "LOCAL_INGEST_FAILED").message}`,
        );
        return finishSync(ok ? 0 : 1);
      }

      if (flags["push-only"]) {
        const local = await engine.ingestLocal();
        if (!local.ok) {
          const f = formatFailure(local, "LOCAL_INGEST_FAILED");
          emitResult(
            flags,
            false,
            { ok: false, mode: "push-only", code: f.code, local },
            `Push aborted because local ingest failed: ${f.message}`,
          );
          return finishSync(1);
        }
        const push = await engine.pushLocal({ force: Boolean(flags.force), skipIngest: true });
        const ok = Boolean(push.ok);
        emitResult(
          flags,
          ok,
          { ok, mode: "push-only", local, push },
          ok ? `Push complete (${push.pushed ? `revision ${push.revision}` : push.reason ?? "up_to_date"}).` : `Push failed: ${formatFailure(push, "PUSH_FAILED").message}`,
        );
        return finishSync(ok ? 0 : 1);
      }

      if (flags["pull-only"]) {
        if (flags["if-stale"]) {
          const config = await loadConfig(resolvedDataDir);
          const stateRead = await readJsonVerified(path.join(resolvedDataDir, "state.json"));
          if (stateRead.status === "error") {
            throw new CliError(1, stateRead.code, "Failed to read state.json.");
          }
          const state = stateRead.value ?? {};
          const decision = getAutoPullDecision({ config, state, env, nowMs: now() });
          if (!decision.due) {
            const payload = { ok: true, mode: "pull-only", pull: { ok: true, skipped: true, reason: decision.reason } };
            emitResult(flags, true, payload, `Pull skipped (${decision.reason}).`);
            return finishSync(0);
          }
          const pull = await engine.pullRemote({ automatic: true, ifStale: true });
          const pullOk = Boolean(pull.ok);
          const message = pull.skipped ? `Pull skipped (${pull.reason}).` : "Pull complete.";
          emitResult(flags, pullOk, { ok: pullOk, mode: "pull-only", pull }, pullOk ? message : `Pull failed: ${formatFailure(pull, "PULL_FAILED").message}`);
          return finishSync(pullOk ? 0 : 1);
        }
        const pull = await engine.pullRemote();
        const pullOk = Boolean(pull.ok);
        emitResult(flags, pullOk, { ok: pullOk, mode: "pull-only", pull }, pullOk ? "Pull complete." : `Pull failed: ${formatFailure(pull, "PULL_FAILED").message}`);
        return finishSync(pullOk ? 0 : 1);
      }

      const result = await engine.refresh({
        push: true,
        pull: !flags["if-stale"],
        pullIfStale: Boolean(flags["if-stale"]),
        forcePush: Boolean(flags.force),
      });
      const ok = Boolean(result.local.ok && result.push.ok && result.pull.ok);
      emitResult(
        flags,
        ok,
        { ok, mode: flags["if-stale"] ? "sync-if-stale" : "sync", ...result },
        ok ? "Sync completed successfully." : "Sync completed with errors.",
      );
      return finishSync(ok ? 0 : 1);
    }

    if (command === "test") {
      if (positionals.length > 0) {
        throw new CliError(2, "INVALID_ARGUMENTS", "test does not accept positional arguments.");
      }
      let token;
      if (flags["token-stdin"]) {
        token = await readTokenFromStdin({ stdin, isStdinTTY });
        secrets.push(token);
      }
      const res = await engine.testConnection({
        repo: flags.repo,
        branch: flags.branch,
        prefix: flags.prefix,
        token,
        recordState: false,
      });
      if (!res.ok) {
        const f = formatFailure(res, "ERROR");
        emitResult(flags, false, res, `Connection test failed [${f.code}]: ${f.message}`);
        return 1;
      }
      if (flags["require-write"] && res.canPush !== true) {
        const failed = {
          ...res,
          ok: false,
          code: "WRITE_PERMISSION_REQUIRED",
          error: "Token does not confirm push permission (--require-write).",
        };
        emitResult(flags, false, failed, failed.error);
        return 1;
      }
      emitResult(
        flags,
        true,
        res,
        `Repository ${res.repo} (${res.branch}) verified private (emptyRepo=${Boolean(res.emptyRepo)}, canPush=${res.canPush}).`,
      );
      return 0;
    }

    if (command === "summary") {
      if (positionals.length > 1) {
        throw new CliError(2, "INVALID_ARGUMENTS", "summary accepts at most one range positional (today|7d|30d|all).");
      }
      const range = positionals[0] || "7d";
      if (!SUMMARY_RANGES.has(range)) {
        throw new CliError(2, "INVALID_RANGE", "Summary range must be today, 7d, 30d, or all.");
      }
      const breakdown = flags.breakdown || null;
      if (breakdown && !SUMMARY_BREAKDOWNS.has(breakdown)) {
        throw new CliError(2, "INVALID_BREAKDOWN", "Breakdown must be agents, models, or providers.");
      }
      const deviceFilter = flags.device || "all";

      if (flags["local-sync"]) {
        const local = await engine.ingestLocal();
        if (!local.ok) {
          const lastGood = await engine.getSummary({
            range,
            deviceFilter,
            persistFallback: false,
          }).catch(() => null);
          const f = formatFailure(local, "LOCAL_INGEST_FAILED", "Local ingest failed.");
          const errPayload = {
            ok: false,
            code: f.code,
            error: sanitizeCliOutput(f.message, secrets),
            summary: lastGood,
          };
          emitResult(flags, false, errPayload, `Error [${errPayload.code}]: ${errPayload.error}`);
          await emitMutatingCommandLog(resolvedDataDir, resolvedMagpieConfigDir, "summary", 1);
          return 1;
        }
      }

      const summary = await engine.getSummary({ range, deviceFilter, persistFallback: false });
      const payload = { ok: true, range, breakdown, summary };
      emitResult(flags, true, payload, formatHumanSummary(payload, useColor));
      if (flags["local-sync"]) {
        await emitMutatingCommandLog(resolvedDataDir, resolvedMagpieConfigDir, "summary", 0);
      }
      return 0;
    }

    if (command === "config") {
      const sub = positionals[0] || "";
      if (sub === "get") {
        if (flags.stdin) {
          throw new CliError(2, "INVALID_OPTION", "Option --stdin is not valid for config get.");
        }
        if (positionals.length > 2) {
          throw new CliError(2, "INVALID_ARGUMENTS", "Usage: config get [key]");
        }
        const identity = await resolveEffectiveDeviceIdentity({
          dataDir: resolvedDataDir,
          magpieConfigDir: resolvedMagpieConfigDir,
          env,
          homeDir,
          persistFallback: false,
        });
        const [baseView, logCfg] = await Promise.all([
          getPublicConfigView(resolvedDataDir, {
            deviceId: identity.deviceId || "",
            env,
          }),
          resolveEffectiveLogConfig({
            dataDir: resolvedDataDir,
            magpieConfigDir: resolvedMagpieConfigDir,
            env,
            homeDir,
            platform,
          }),
        ]);
        const view = {
          ...baseView,
          logLevel: logCfg.logLevel,
          effectiveLogLevel: logCfg.effectiveLogLevel,
          logLevelSource: logCfg.logLevelSource,
          logLevelEnvWarning: logCfg.logLevelEnvWarning,
          logDisabledReason: logCfg.logDisabledReason,
          logMaxSizeMb: logCfg.logMaxSizeMb,
          logMaxFiles: logCfg.logMaxFiles,
          logFilePath: logCfg.logFilePath,
        };
        const key = positionals[1];
        if (key) {
          if (!READ_PUBLIC_KEYS.has(key)) {
            throw new CliError(2, "INVALID_CONFIG_KEY", "Unknown or protected config key.");
          }
          const value = view[key];
          const text = key === "modelPalette" ? JSON.stringify(value) : String(value);
          emitResult(flags, true, { ok: true, key, value }, `${key}=${text}`);
          return 0;
        }
        emitResult(flags, true, { ok: true, config: view }, JSON.stringify(view, null, 2));
        return 0;
      }

      const finalizeConfigMutation = async () => {
        if (storageResolution.fallbackUsed) {
          await commitFallbackStorageMarker(resolvedDataDir, {
            legacyUnimported: storageResolution.legacyUnimported,
            magpieConfigDir: resolvedMagpieConfigDir,
            env,
            homeDir,
            platform,
          });
        }
        await acknowledgeLegacyFallback(resolvedDataDir, { platform });
        await emitMutatingCommandLog(resolvedDataDir, resolvedMagpieConfigDir, "config", 0);
      };

      if (sub === "set") {
        if (flags.stdin) {
          throw new CliError(2, "INVALID_OPTION", "Option --stdin is not valid for config set.");
        }
        if (positionals.length !== 3) {
          throw new CliError(2, "INVALID_ARGUMENTS", "Usage: config set <key> <value>");
        }
        const key = positionals[1];
        const rawValue = positionals[2];
        let coerced;
        if (BOOLEAN_SET_KEYS.has(key)) {
          if (rawValue === "true" || rawValue === "1") {
            coerced = true;
          } else if (rawValue === "false" || rawValue === "0") {
            coerced = false;
          } else {
            throw new CliError(2, "INVALID_BOOLEAN", `Config key "${key}" requires true/false or 1/0.`);
          }
        } else if (INT_SET_KEYS.has(key)) {
          if (!/^-?\d+$/.test(rawValue)) {
            throw new CliError(2, "INVALID_INTEGER", `Config key "${key}" requires an integer.`);
          }
          coerced = Number(rawValue);
        } else if (key === "modelPalette") {
          try {
            coerced = JSON.parse(rawValue);
          } catch {
            throw new CliError(2, "INVALID_MODEL_PALETTE", "Model palette must be valid JSON.");
          }
        } else if (STRING_SET_KEYS.has(key)) {
          coerced = rawValue;
        } else {
          throw new CliError(2, "INVALID_CONFIG_KEY", "Unsupported or secret config key for config set.");
        }

        const changesRetention = key === "logMaxSizeMb" || key === "logMaxFiles";
        const { config, afterSaveResult } = await updateConfigAndToken(resolvedDataDir, {
          patch: { [key]: coerced },
          overridesOnly: true,
          afterSave: changesRetention ? (saved) => enforceLogRetention({
            dataDir: resolvedDataDir,
            magpieConfigDir: resolvedMagpieConfigDir,
            env,
            homeDir,
            platform,
            // CLI cannot resolve the host's default for the other limit.
            maxSizeMb: key === "logMaxSizeMb" ? saved.logMaxSizeMb : Infinity,
            maxFiles: key === "logMaxFiles" ? saved.logMaxFiles : Infinity,
          }) : undefined,
        });
        await finalizeConfigMutation();
        emitResult(
          flags,
          true,
          { ok: true, key, config, ...afterSaveResult },
          `Saved ${key}=${key === "modelPalette" ? JSON.stringify(config[key]) : String(config[key])}.`,
        );
        return 0;
      }

      if (sub === "set-token") {
        if (!flags.stdin || positionals.length !== 1) {
          throw new CliError(2, "INVALID_ARGUMENTS", "Usage: config set-token --stdin (do not pass raw tokens in argv)");
        }
        const token = await readTokenFromStdin({ stdin, isStdinTTY });
        secrets.push(token);
        await updateConfigAndToken(resolvedDataDir, { githubToken: token });
        await finalizeConfigMutation();
        const hint = maskToken(token);
        emitResult(flags, true, { ok: true, tokenConfigured: true, tokenHint: hint }, `GitHub token saved (${hint}).`);
        return 0;
      }

      if (sub === "clear-token") {
        if (flags.stdin) {
          throw new CliError(2, "INVALID_OPTION", "Option --stdin is not valid for config clear-token.");
        }
        if (positionals.length !== 1) {
          throw new CliError(2, "INVALID_ARGUMENTS", "Usage: config clear-token");
        }
        const { tokenRemoved } = await updateConfigAndToken(resolvedDataDir, { clearToken: true });
        await finalizeConfigMutation();
        emitResult(
          flags,
          true,
          { ok: true, removed: tokenRemoved },
          tokenRemoved ? "Cleared stored GitHub token." : "No stored GitHub token file existed.",
        );
        return 0;
      }

      throw new CliError(2, "INVALID_ARGUMENTS", "Unknown config action. Use get, set, set-token, or clear-token.");
    }

    if (command === "devices") {
      const sub = positionals[0] || "";
      if (sub === "list" && positionals.length === 1) {
        if (flags.fetch || flags["fail-on-findings"]) {
          throw new CliError(2, "INVALID_OPTION", "Flags --fetch and --fail-on-findings are only valid for devices audit.");
        }
        const inspected = await engine.inspectState({ persistFallback: false, range: "all" });
        const devices = inspected.summary.devices.map((dev) => ({
          deviceId: dev.deviceId,
          displayName: dev.displayName,
          isLocal: dev.isLocal,
          status: dev.status,
          verified: dev.verified,
          lastSyncedAt: dev.lastSyncedAt,
          coverage: dev.coverage,
          totals: dev.totals,
        }));
        const payload = {
          ok: true,
          selfDeviceId: inspected.identity.deviceId,
          identitySource: inspected.identity.source,
          devices,
        };
        const text = devices
          .map((d) => `${d.deviceId || "(uninitialized)"}  ${d.displayName}  [${d.isLocal ? "local" : "remote"}:${d.status}]  calls=${d.totals.calls}`)
          .join("\n");
        emitResult(flags, true, payload, text || "No devices found.");
        return 0;
      }

      if (sub === "audit" && positionals.length === 1) {
        const inspected = await engine.inspectState({ persistFallback: false, range: "all" });
        const findings = [];
        const fallbackId = inspected.state.fallbackDeviceId || null;
        const selfId = inspected.identity.deviceId || null;
        const pushedRecord = inspected.activeTargetKey
          ? inspected.state.pushedTargets?.[inspected.activeTargetKey] || null
          : null;

        const deviceSnapshots = [
          ...inspected.remoteDevices.map((d) => ({ deviceId: d.deviceId, displayName: d.displayName, months: d.months || [] })),
        ];
        if (selfId && inspected.localSnapshots.length > 0) {
          deviceSnapshots.unshift({ deviceId: selfId, displayName: inspected.identity.displayName, months: inspected.localSnapshots });
        }

        const fetchedRemoteIds = [];
        if (flags.fetch && inspected.config.repo) {
          const cred = await loadGitHubToken(resolvedDataDir, { env });
          secrets.push(cred.token);
          const store = createStoreImpl({
            repo: inspected.config.repo,
            branch: inspected.config.branch,
            prefix: inspected.config.prefix,
            token: cred.token,
            apiBaseUrl: resolveGitHubApiBaseUrl(env),
            fetchImpl,
            pluginVersion: version,
          });
          let remoteListing;
          if (typeof store.listAuthoritativeDeviceIds === "function") {
            try {
              remoteListing = await store.listAuthoritativeDeviceIds();
            } catch (treeErr) {
              if (treeErr?.code !== "GITHUB_TREE_TRUNCATED") {
                throw treeErr;
              }
              remoteListing = await store.listDeviceIds();
            }
          } else {
            remoteListing = await store.listDeviceIds();
          }
          fetchedRemoteIds.push(...remoteListing.deviceIds);
          const pinnedRef = isGitCommitSha(remoteListing.headCommitSha) ? remoteListing.headCommitSha : undefined;
          for (const remoteId of remoteListing.deviceIds) {
            if (remoteId === selfId || deviceSnapshots.some((d) => d.deviceId === remoteId)) {
              continue;
            }
            // Read the manifest and each month from the listing's pinned commit
            // and verify month hashes exactly as the sync engine does.
            const manifestRes = await store.fetchDeviceManifest(remoteId, {
              verified: remoteListing.target,
              ref: pinnedRef,
            });
            if (manifestRes?.status !== "ok" || !manifestRes.manifest) {
              continue;
            }
            const months = [];
            for (const m of Object.keys(manifestRes.manifest.months || {})) {
              const monthMeta = manifestRes.manifest.months[m];
              const expectedSha256 = monthMeta?.sha256;
              if (typeof expectedSha256 !== "string" || !/^[0-9a-f]{64}$/.test(expectedSha256)) {
                continue;
              }
              const expectedHoursSha256 = monthMeta.hoursSha256 || "";
              const fetchedMonth = await store.fetchDeviceMonth(remoteId, m, {
                verified: remoteListing.target,
                ref: pinnedRef,
                expectedSha256,
                expectedHoursSha256,
              });
              if (fetchedMonth?.status === "ok" && fetchedMonth.snapshot) {
                months.push(fetchedMonth.snapshot);
              }
            }
            deviceSnapshots.push({
              deviceId: remoteId,
              displayName: manifestRes.manifest.displayName || remoteId,
              months,
            });
          }
        }

        const remoteDevicesMap = getCachedRemoteDevicesMap(inspected.state, inspected.activeTargetKey);
        const remoteDeviceIds = new Set([
          ...inspected.remoteDevices.map((d) => d?.deviceId).filter(Boolean),
          ...fetchedRemoteIds,
        ]);
        if (inspected.identity.pinned) {
          findings.push({
            kind: "identity_mismatch",
            oldDeviceId: inspected.identity.deviceId,
            newDeviceId: inspected.identity.resolvedDeviceId,
            fallbackWasPushed: pushedRecord?.deviceId === inspected.identity.deviceId,
            pushedDeviceId: pushedRecord?.deviceId || null,
            pinned: true,
            message: "Publishing remains pinned to the prior target device ID because active local identity changed.",
          });
        } else if (
          selfId
          && (
            (pushedRecord?.deviceId && pushedRecord.deviceId !== selfId)
            || hasFallbackIdentitySplit({
              identity: inspected.identity,
              fallbackId,
              pushedRecord,
              remoteDevicesMap,
              remoteDeviceIds,
            })
          )
        ) {
          findings.push({
            kind: "identity_mismatch",
            oldDeviceId: fallbackId || pushedRecord?.deviceId,
            newDeviceId: selfId,
            fallbackWasPushed: pushedRecord?.deviceId === fallbackId,
            pushedDeviceId: pushedRecord?.deviceId || null,
            message: "Active Magpie device identity differs from persisted fallback or last pushed device identity.",
          });
        }

        for (let i = 0; i < deviceSnapshots.length; i += 1) {
          for (let j = i + 1; j < deviceSnapshots.length; j += 1) {
            const devA = deviceSnapshots[i];
            const devB = deviceSnapshots[j];
            for (const snapA of devA.months) {
              const snapB = devB.months.find((m) => m.month === snapA.month);
              if (!snapB) {
                continue;
              }
              for (const day of Object.keys(snapA.days || {}).sort()) {
                if (!isValidCalendarDay(day) || !isValidCalendarMonth(snapA.month) || !snapB.days?.[day]) {
                  continue;
                }
                const dayA = snapA.days[day];
                const dayB = snapB.days[day];
                let overlapKind = "partial_overlap";
                const splitOld = devA.deviceId === fallbackId ? devA : devB.deviceId === fallbackId ? devB : null;
                const splitNew = devA.deviceId === selfId ? devA : devB.deviceId === selfId ? devB : null;
                if (canonicalJson(computeComparableDayMetrics(dayA)) === canonicalJson(computeComparableDayMetrics(dayB))) {
                  overlapKind = "aggregate_day_match";
                } else if (splitOld && splitNew && splitOld !== splitNew) {
                  const oldDay = splitOld === devA ? dayA : dayB;
                  const newDay = splitNew === devA ? dayA : dayB;
                  const matched = await checkLocalLedgerPrefixMatch({
                    dataDir: resolvedDataDir,
                    month: snapA.month,
                    day,
                    oldDay,
                    newDay,
                    filterForwarded: inspected.config.filterForwarded,
                  });
                  if (matched) {
                    overlapKind = "local_ledger_prefix_match";
                  }
                }
                findings.push({
                  kind: overlapKind,
                  month: snapA.month,
                  day,
                  deviceA: devA.deviceId,
                  deviceB: devB.deviceId,
                });
              }
            }
          }
        }

        const payload = {
          ok: true,
          selfDeviceId: selfId,
          findings,
          summary: { totalFindings: findings.length },
        };
        const text = findings.length === 0
          ? "Audit found zero identity splits or overlapping device dates."
          : findings.map((f) => `[${f.kind}] ${f.day || `${f.oldDeviceId} -> ${f.newDeviceId}`}`).join("\n");
        emitResult(flags, true, payload, text);
        return flags["fail-on-findings"] && findings.length > 0 ? 3 : 0;
      }

      throw new CliError(2, "INVALID_ARGUMENTS", "Usage: devices <list|audit>");
    }

    if (command === "logs") {
      if (positionals.length > 0) {
        throw new CliError(2, "INVALID_ARGUMENTS", "logs does not accept positional arguments.");
      }
      if (flags.clear) {
        if (flags.follow || flags.raw || flags.limit !== undefined || flags.level !== undefined) {
          throw new CliError(2, "CONFLICTING_FLAGS", "--clear cannot be combined with --follow, --raw, --limit, or --level.");
        }
        const cleared = await clearLogFiles({
          dataDir: resolvedDataDir,
          magpieConfigDir: resolvedMagpieConfigDir,
          env,
          homeDir,
          platform,
        });
        emitResult(flags, true, cleared, `Cleared ${cleared.removed} log file(s).`);
        return 0;
      }

      let limit = DEFAULT_LOG_READ_LIMIT;
      if (flags.limit !== undefined) {
        if (!/^\d+$/.test(flags.limit) || Number(flags.limit) < 1 || Number(flags.limit) > MAX_LOG_READ_LIMIT) {
          throw new CliError(2, "INVALID_LOG_QUERY", `Option --limit must be an integer between 1 and ${MAX_LOG_READ_LIMIT}.`);
        }
        limit = Number(flags.limit);
      }
      let level = null;
      if (flags.level !== undefined) {
        const normalizedLevel = flags.level.trim().toLowerCase();
        if (!Object.hasOwn(LOG_LEVEL_WEIGHT, normalizedLevel) || normalizedLevel === "off") {
          throw new CliError(2, "INVALID_LOG_QUERY", "Option --level must be error, warn, info, or debug.");
        }
        level = normalizedLevel;
      }

      const writeLogBatch = (entries) => {
        for (const entry of entries) {
          const formatted = flags.raw || flags.json
            ? sanitizeCliOutput(JSON.stringify(entry), secrets)
            : sanitizeCliOutput(formatLogPreviewLine(entry), secrets);
          stdout.write(`${formatted}\n`);
        }
      };

      const initial = await readLogEntriesImpl({
        dataDir: resolvedDataDir,
        magpieConfigDir: resolvedMagpieConfigDir,
        env,
        homeDir,
        platform,
        limit: flags.follow ? MAX_LOG_READ_LIMIT : limit,
        level,
      });
      if (!flags.follow) {
        if (flags.json) {
          emitResult(flags, true, initial, "");
        } else if (initial.entries.length > 0) {
          writeLogBatch(initial.entries);
        } else if (initial.unstable && !flags.raw) {
          stdout.write("Log files changed during the read. Try again.\n");
        } else if (!flags.raw) {
          stdout.write(`${initial.logDisabledReason ? `Logging disabled (${initial.logDisabledReason}).` : "No log entries found."}\n`);
        }
        return 0;
      }

      // Follow seeds its anchor from the same bounded window every poll uses,
      // then prints only the requested tail. This avoids replaying history when
      // --limit is narrower than the poll window.
      writeLogBatch(initial.entries.slice(-limit));
      let seenKeys = initial.entries.map((entry) => JSON.stringify(entry));
      // If the bounded seed read stayed unstable, the first stable poll becomes
      // the seed and prints only the requested tail instead of the whole window.
      let seedPending = Boolean(initial.unstable);
      let stopRequested = Boolean(followSignal?.aborted);
      const onStop = () => {
        stopRequested = true;
      };
      const cleanupSignals = [];
      if (followSignal) {
        followSignal.addEventListener("abort", onStop, { once: true });
        cleanupSignals.push(() => followSignal.removeEventListener("abort", onStop));
      } else {
        process.once("SIGINT", onStop);
        process.once("SIGTERM", onStop);
        cleanupSignals.push(() => {
          process.off("SIGINT", onStop);
          process.off("SIGTERM", onStop);
        });
      }

      try {
        let tick = 0;
        while (!stopRequested && tick < maxFollowTicks) {
          tick += 1;
          await sleepImpl(followPollMs);
          if (stopRequested) {
            break;
          }
          const pollRes = await readLogEntriesImpl({
            dataDir: resolvedDataDir,
            magpieConfigDir: resolvedMagpieConfigDir,
            env,
            homeDir,
            platform,
            limit: MAX_LOG_READ_LIMIT,
            level,
          });
          if (pollRes.unstable) {
            // Keep the prior anchor so a later stable poll does not replay history.
            continue;
          }
          const nextKeys = pollRes.entries.map((entry) => JSON.stringify(entry));
          if (seedPending) {
            writeLogBatch(pollRes.entries.slice(-limit));
            seenKeys = nextKeys;
            seedPending = false;
            continue;
          }
          const start = findFollowDeltaStart(seenKeys, nextKeys);
          const delta = pollRes.entries.slice(start);
          if (delta.length > 0) {
            writeLogBatch(delta);
          }
          seenKeys = nextKeys;
        }
      } finally {
        for (const cleanup of cleanupSignals) {
          cleanup();
        }
      }
      return 0;
    }

    if (positionals.length > 0) {
      throw new CliError(2, "INVALID_ARGUMENTS", "doctor does not accept positional arguments.");
    }
    const checks = [];
    let cfg = null;
    let tok = null;
    let identity = { deviceId: null, source: "uninitialized" };
    let platformTrustOk = false;

    try {
      storageResolution = await resolveEffectiveDataDir({
        optionDataDir: flags["data-dir"] || "",
        magpieConfigDir: resolvedMagpieConfigDir,
        env,
        homeDir,
        platform,
      });
      resolvedDataDir = storageResolution.dataDir;
      engine = createSyncEngineImpl({
        dataDir: resolvedDataDir,
        magpieConfigDir: resolvedMagpieConfigDir,
        env,
        homeDir,
        now,
        fetchImpl,
        pluginVersion: version,
        storageResolution,
      });
      platformTrustOk = true;
      checks.push({
        name: "platform_trust",
        status: platform === "win32" ? "warn" : "ok",
        code: platform === "win32" ? "WINDOWS_POSIX_GUARANTEES_UNAVAILABLE" : "OK",
        message: platform === "win32"
          ? "POSIX ancestor/handle guarantees are unavailable on Windows."
          : storageResolution.fallbackUsed
            ? `Trusted fallback dataDir verified (${resolvedDataDir}).`
            : "Trusted non-symlinked dataDir ancestors verified.",
      });
      if (storageResolution.legacyUnimported && !storageResolution.legacyUnimported.acknowledged) {
        const legacy = storageResolution.legacyUnimported;
        const modeHint = legacy.mode ? ` (mode ${legacy.mode})` : "";
        checks.push({
          name: "legacy_storage",
          status: "warn",
          code: legacy.reason || "LEGACY_DATA_UNIMPORTED",
          message: sanitizeCliOutput(
            `Legacy data at ${legacy.path} was not auto-imported because ${legacy.failedPath} failed trust checks${modeHint}. Tighten permissions (e.g. chmod go-w) or reconfigure settings in the active directory.`,
            secrets,
          ),
        });
      }
    } catch (err) {
      pushFailCheck(checks, "platform_trust", "INSECURE_PATH", err, secrets);
    }

    let stateRead = { status: "missing" };
    if (platformTrustOk) {
      try {
        cfg = await loadConfig(resolvedDataDir);
        checks.push({ name: "config_integrity", status: "ok", code: "OK", message: "config.json valid or absent." });
      } catch (err) {
        pushFailCheck(checks, "config_integrity", "CONFIG_READ_ERROR", err, secrets);
      }

      stateRead = await readJsonVerified(path.join(resolvedDataDir, "state.json"), { platform });
      if (stateRead.status === "error") {
        checks.push({ name: "state_integrity", status: "fail", code: stateRead.code, message: "state.json is unreadable or corrupt." });
      } else {
        checks.push({ name: "state_integrity", status: "ok", code: "OK", message: stateRead.status === "missing" ? "state.json absent (uninitialized)." : "state.json valid." });
      }

      try {
        tok = await loadGitHubToken(resolvedDataDir, { env });
        secrets.push(tok.token);
        checks.push({
          name: "credentials",
          status: tok.token ? "ok" : "warn",
          code: tok.token ? "OK" : "GITHUB_TOKEN_MISSING",
          message: tok.token ? `GitHub token loaded (${tok.source}).` : "GitHub token not configured.",
        });
      } catch (err) {
        pushFailCheck(checks, "credentials", "CREDENTIALS_READ_ERROR", err, secrets);
      }

      try {
        identity = await resolveDeviceIdentity({
          dataDir: resolvedDataDir,
          magpieConfigDir: resolvedMagpieConfigDir,
          deviceNameOverride: cfg?.deviceName ?? "",
          env,
          homeDir,
          persistFallback: false,
        });
        const fallbackId = stateRead.value?.fallbackDeviceId;
        const pushedEntries = Object.values(stateRead.value?.pushedTargets || {});
        const pushedMismatch = Boolean(
          identity.deviceId
          && pushedEntries.some((entry) => DEVICE_ID_PATTERN.test(String(entry?.deviceId || "")) && entry.deviceId !== identity.deviceId),
        );
        const scopeKey = cfg ? buildConfigScopeKey(cfg, safeResolveRelayApiBaseUrl(env)) : null;
        const activeTargetKey = scopeKey ? (stateRead.value?.scopeTargetMap?.[scopeKey] || null) : null;
        const activePushedRecord = activeTargetKey ? (stateRead.value?.pushedTargets?.[activeTargetKey] || null) : null;
        const activeRemoteDevicesMap = getCachedRemoteDevicesMap(stateRead.value, activeTargetKey);
        const mismatch = pushedMismatch
          || hasFallbackIdentitySplit({
            identity,
            fallbackId,
            pushedRecord: activePushedRecord,
            remoteDevicesMap: activeRemoteDevicesMap,
          });
        checks.push({
          name: "identity",
          status: !identity.deviceId || mismatch ? "warn" : "ok",
          code: !identity.deviceId ? "IDENTITY_UNINITIALIZED" : mismatch ? "IDENTITY_MISMATCH" : "OK",
          message: !identity.deviceId
            ? "No usage-computer.json or fallbackDeviceId exists yet."
            : mismatch
              ? "Persisted fallback or target-pinned deviceId differs from active Magpie identity."
              : `Resolved ${identity.deviceId} (${identity.source}).`,
        });
      } catch (err) {
        pushFailCheck(checks, "identity", "IDENTITY_ERROR", err, secrets);
      }
    }

    try {
      const gwUrl = await resolveGatewayBaseUrl({ env, magpieConfigDir: resolvedMagpieConfigDir, homeDir });
      checks.push({ name: "magpie_gateway", status: "ok", code: "OK", message: `Gateway resolved to ${gwUrl}.` });
    } catch (err) {
      pushFailCheck(checks, "magpie_gateway", "GATEWAY_ERROR", err, secrets);
    }

    if (platformTrustOk) {
      try {
        const months = await listLocalMonths(resolvedDataDir);
        for (const m of months) {
          await loadLocalMonthRows(resolvedDataDir, m);
        }
        checks.push({ name: "local_ledger", status: "ok", code: "OK", message: `Verified ${months.length} local ledger month(s).` });
      } catch (err) {
        pushFailCheck(checks, "local_ledger", "LOCAL_LEDGER_ERROR", err, secrets);
      }

      if (cfg && stateRead.status !== "error") {
        try {
          const inspected = await engine.inspectState({ persistFallback: false });
          const badRemote = inspected.remoteDevices.filter((d) => d.status === "error" || !d.verified);
          checks.push({
            name: "remote_cache",
            status: badRemote.length > 0 ? "warn" : "ok",
            code: badRemote.length > 0 ? "REMOTE_CACHE_DEGRADED" : "OK",
            message: badRemote.length > 0
              ? `${badRemote.length} remote device(s) have degraded/error cache.`
              : `Verified ${inspected.remoteDevices.length} remote cached device(s).`,
          });
        } catch (err) {
          pushFailCheck(checks, "remote_cache", "REMOTE_CACHE_ERROR", err, secrets);
        }
      } else {
        checks.push({ name: "remote_cache", status: "warn", code: "SKIPPED", message: "Skipped due to invalid config or state." });
      }
    }

    const health = await probeServiceHealth(cfg?.port || 18792, fetchImpl, probeTimeoutMs);
    checks.push({
      name: "service_health",
      status: health.running ? "ok" : "warn",
      code: health.running ? "OK" : "SERVICE_UNREACHABLE",
      message: health.running
        ? `Service healthy on port ${health.port}${health.version ? ` (v${health.version})` : ""}.`
        : health.error,
    });

    if (platformTrustOk) {
      const lockIssues = await inspectLockArtifacts(resolvedDataDir, now, { platform, killImpl, readdirImpl });
      checks.push({
        name: "locks",
        status: lockIssues.length > 0 ? "fail" : "ok",
        code: lockIssues.length > 0 ? "STUCK_LOCK" : "OK",
        message: lockIssues.length > 0
          ? `Detected ${lockIssues.length} stuck lock or orphaned artifact(s): ${lockIssues.map((i) => i.file).join(", ")}.`
          : "No stuck lock or reclaim artifacts detected.",
      });

      if (cfg) {
        const logCfg = await resolveEffectiveLogConfig({
          dataDir: resolvedDataDir,
          magpieConfigDir: resolvedMagpieConfigDir,
          env,
          homeDir,
          platform,
        });
        const logLockIssues = logCfg.target.ok && logCfg.target.exists
          ? await inspectLockArtifacts(logCfg.target.logDir, now, {
            platform,
            killImpl,
            readdirImpl,
            lockPrefixes: [`${path.basename(logCfg.target.logFilePath)}.lock`],
          })
          : [];
        if (logCfg.logDisabledReason === "INSECURE_LOG_TARGET" || logCfg.logDisabledReason === "LOG_TARGET_OWNER_CONFLICT") {
          checks.push({
            name: "logging",
            status: "fail",
            code: logCfg.logDisabledReason,
            message: `Logging disabled: ${logCfg.logDisabledReason}.`,
          });
        } else if (logLockIssues.length > 0) {
          checks.push({
            name: "logging",
            status: "fail",
            code: "STUCK_LOCK",
            message: `Detected ${logLockIssues.length} stuck log lock artifact(s): ${logLockIssues.map((i) => i.file).join(", ")}.`,
          });
        } else if (logCfg.logDisabledReason || logCfg.logLevelEnvWarning) {
          const warnCode = logCfg.logDisabledReason || logCfg.logLevelEnvWarning;
          checks.push({
            name: "logging",
            status: "warn",
            code: warnCode,
            message: `Logging environment override invalid (${warnCode}).`,
          });
        } else {
          checks.push({
            name: "logging",
            status: "ok",
            code: "OK",
            message: `Logging level ${logCfg.effectiveLogLevel} (${logCfg.logLevelSource}, ${logCfg.logMaxFiles}x${logCfg.logMaxSizeMb} MiB).`,
          });
        }
      } else {
        checks.push({ name: "logging", status: "warn", code: "SKIPPED", message: "Skipped due to invalid config." });
      }
    }

    const summary = {
      ok: checks.filter((c) => c.status === "ok").length,
      warn: checks.filter((c) => c.status === "warn").length,
      fail: checks.filter((c) => c.status === "fail").length,
    };
    const healthy = summary.fail === 0 && (!flags.strict || summary.warn === 0);
    const payload = { ok: healthy, checks, summary };
    const text = checks.map((c) => `[${c.status.toUpperCase()}] ${c.name}: ${c.message}`).join("\n");
    emitResult(flags, healthy, payload, text);
    return healthy ? 0 : 3;
  } catch (err) {
    const f = formatFailure(err, "CLI_ERROR", "Unexpected CLI error.");
    const exitCode = Number.isInteger(err?.exitCode) ? err.exitCode : 1;
    const safeMessage = sanitizeCliOutput(f.message, secrets);
    if (flags.json) {
      stdout.write(`${JSON.stringify({ ok: false, code: f.code, message: safeMessage })}\n`);
    } else {
      stderr.write(`Error [${f.code}]: ${safeMessage}\n`);
    }
    return exitCode;
  }
}
