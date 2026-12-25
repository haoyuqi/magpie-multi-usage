import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  accumulateLocalActivityRows,
  aggregateDevices,
  buildDeviceManifest,
  buildMonthlySnapshotData,
  computeMonthContentHash,
  computeMonthHoursHash,
  compareUsage,
  createEmptyActivityMatrix,
  formatLocalHourParts,
  shiftCalendarDay,
  getDateRangeBounds,
  isValidCalendarMonth,
  toUtcHourKey,
} from "./aggregator.mjs";
import {
  assertContainedPath,
  ensureDir,
  readJsonVerified,
  removeDirSafe,
  sha256Hex,
  verifyTrustedAncestors,
  withFileLock,
  writeJsonAtomic,
} from "./atomic-fs.mjs";
import {
  acknowledgeLegacyFallback,
  assertIsolatedDataDir,
  DEFAULT_GITHUB_API_BASE_URL,
  getConfigPaths,
  loadConfig,
  loadGitHubToken,
  readStorageReadyMarker,
  resolveDataDir,
  resolveDefaultHomeDir,
  resolveEffectiveDataDir,
  resolveGitHubApiBaseUrl,
} from "./config.mjs";
import { createGitHubRelayStore, isGitCommitSha } from "./github-store.mjs";
import { NOOP_LOGGER } from "./logger.mjs";
import {
  DEVICE_ID_PATTERN,
  listLocalMonths,
  loadLocalMonthRows,
  resolveDeviceIdentity,
  resolveGatewayBaseUrl,
  syncLocalLedger,
} from "./magpie-client.mjs";
import { PLUGIN_VERSION } from "./version.mjs";

const REMOTE_PULL_CONCURRENCY = 3;
const GEN_ID_PATTERN = /^[a-zA-Z0-9_-]{4,64}$/;
const MAX_VERIFIED_MONTH_CACHE = 512;

const sharedEngines = new Map();
const verifiedMonthHashes = new Map();

function sanitizeErrorForUi(error, secretToken = "") {
  let msg = error?.message ? String(error.message) : String(error || "Unknown error");
  if (secretToken) {
    msg = msg.split(secretToken).join("[REDACTED]");
  }
  return msg.slice(0, 300);
}

/**
 * Extract ingested and deleted row counts from syncLocalLedger() results
 * while staying compatible with legacy added/deleted shapes.
 */
export function extractIngestCounts(result) {
  return {
    added: Number(result?.rowsIngested ?? result?.added ?? 0),
    deleted: Number(result?.rowsDeleted ?? result?.deleted ?? 0),
  };
}

function buildFailureLogMeta(error, fallbackCode, extra) {
  return {
    ...extra,
    code: error?.code || fallbackCode,
    ...(Number.isInteger(error?.status) ? { httpStatus: error.status } : {}),
    ...(typeof error?.stage === "string" ? { stage: error.stage } : {}),
  };
}

/**
 * Normalized relay API base for state scoping. Empty for the default public
 * GitHub API so existing state keeps its exact pre-override key format.
 */
function apiBaseForScopeKeys(apiBaseUrl) {
  const stripped = typeof apiBaseUrl === "string" ? apiBaseUrl.replace(/\/+$/, "") : "";
  return stripped && stripped !== DEFAULT_GITHUB_API_BASE_URL ? stripped : "";
}

function buildTargetKey({ repoId, repo, branch, prefix }, apiBaseUrl) {
  const idPart = repoId || repo || "";
  const basePart = apiBaseForScopeKeys(apiBaseUrl);
  return sha256Hex(`${idPart}|${branch || ""}|${prefix || "devices"}${basePart ? `|${basePart}` : ""}`).slice(0, 24);
}

export function buildConfigScopeKey(config, apiBaseUrl) {
  const basePart = apiBaseForScopeKeys(apiBaseUrl);
  return sha256Hex(`${config.repo || ""}|${config.branch || ""}|${config.prefix || "devices"}${basePart ? `|${basePart}` : ""}`).slice(0, 24);
}

/**
 * Resolve the relay API base without throwing on invalid env overrides so
 * read-only config/status views fall back to the default scope format.
 */
export function safeResolveRelayApiBaseUrl(env, explicitBaseUrl) {
  try {
    return resolveGitHubApiBaseUrl(env, explicitBaseUrl);
  } catch {
    return DEFAULT_GITHUB_API_BASE_URL;
  }
}

export function parseIsoTimestampMs(value) {
  if (typeof value !== "string" || !value.trim()) {
    return 0;
  }
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

/**
 * Pin publishing/local identity to a target's already-published deviceId so
 * creating or changing Magpie's usage-computer.json does not publish a second
 * overlapping directory for the same machine.
 */
export function resolvePinnedPublishIdentity(identity, pushedRecord) {
  const pinnedId = typeof pushedRecord?.deviceId === "string"
    ? pushedRecord.deviceId.trim().toLowerCase()
    : "";
  if (DEVICE_ID_PATTERN.test(pinnedId) && pinnedId !== identity.deviceId) {
    return {
      ...identity,
      deviceId: pinnedId,
      source: "pinned",
      pinned: true,
      resolvedDeviceId: identity.deviceId,
      resolvedSource: identity.source,
    };
  }
  return {
    ...identity,
    pinned: false,
    resolvedDeviceId: identity.deviceId,
    resolvedSource: identity.source,
  };
}

/**
 * Resolve the effective device identity for config views and diagnostics,
 * returning any target-pinned deviceId recorded in state.pushedTargets.
 */
export async function resolveEffectiveDeviceIdentity({
  dataDir,
  magpieConfigDir,
  defaults,
  env,
  homeDir,
  hostname,
  apiBaseUrl,
  persistFallback = true,
}) {
  const paths = getConfigPaths(dataDir);
  const config = await loadConfig(paths.root, { defaults });
  const identity = await resolveDeviceIdentity({
    dataDir: paths.root,
    magpieConfigDir,
    deviceNameOverride: config.deviceName,
    hostname,
    env,
    homeDir,
    persistFallback,
  });
  const state = await readStateStrict(paths.stateFile);
  const scopeKey = buildConfigScopeKey(config, safeResolveRelayApiBaseUrl(env, apiBaseUrl));
  const activeTargetKey = state.scopeTargetMap?.[scopeKey] || null;
  const pushedRecord = activeTargetKey ? (state.pushedTargets?.[activeTargetKey] || null) : null;
  return resolvePinnedPublishIdentity(identity, pushedRecord);
}

async function readCachedDeviceDirs(targetCacheDir) {
  await verifyTrustedAncestors(targetCacheDir);
  try {
    return await fs.readdir(targetCacheDir);
  } catch (error) {
    if (!error || error.code !== "ENOENT") {
      throw error;
    }
    return [];
  }
}

function buildPullActivityScope(config, env, apiBaseUrl) {
  try {
    return buildConfigScopeKey(config, resolveGitHubApiBaseUrl(env, apiBaseUrl));
  } catch {
    return buildConfigScopeKey(config, "invalid-relay-api-base");
  }
}

export function getAutoPullDecision({ config = {}, state = {}, env, apiBaseUrl, nowMs = Date.now() } = {}) {
  if (!config.repo) {
    return { due: false, reason: "not_configured" };
  }
  if (config.autoSyncIntervalMin === 0) {
    return { due: false, reason: "manual_sync" };
  }
  const scopeKey = buildPullActivityScope(config, env, apiBaseUrl);
  const lastActivityMs = parseIsoTimestampMs(state.pullActivityByScope?.[scopeKey]);
  const intervalMs = config.autoSyncIntervalMin * 60_000;
  if (lastActivityMs > 0 && nowMs >= lastActivityMs && nowMs - lastActivityMs < intervalMs) {
    return { due: false, reason: "fresh" };
  }
  return { due: true, reason: lastActivityMs === 0 ? "never_pulled" : "stale" };
}

async function readStateStrict(stateFile) {
  const result = await readJsonVerified(stateFile);
  if (result.status === "missing") {
    return {};
  }
  if (result.status === "error") {
    throw new Error(`Failed to read plugin state at ${stateFile}: ${result.code}`);
  }
  if (result.value === null || typeof result.value !== "object" || Array.isArray(result.value)) {
    throw new Error(`Plugin state at ${stateFile} must be a JSON object.`);
  }
  return result.value;
}

async function runWithConcurrency(items, concurrency, worker) {
  const results = new Array(items.length);
  let cursor = 0;

  async function next() {
    while (cursor < items.length) {
      const index = cursor;
      cursor += 1;
      try {
        results[index] = { status: "fulfilled", value: await worker(items[index], index) };
      } catch (reason) {
        results[index] = { status: "rejected", reason };
      }
    }
  }

  const runners = Array.from({ length: Math.min(concurrency, items.length) }, () => next());
  await Promise.all(runners);
  return results;
}

/**
 * Read and verify a committed remote device generation via current.json.
 * Returns { valid: true, generationId, manifest, snapshots } only when the
 * manifest and EVERY referenced month exist and match their sha256 hashes.
 */
async function readCommittedDeviceGeneration(deviceCacheDir) {
  await verifyTrustedAncestors(deviceCacheDir);
  const pointerRead = await readJsonVerified(path.join(deviceCacheDir, "current.json"));
  if (pointerRead.status === "missing") {
    return { status: "missing" };
  }
  if (pointerRead.status === "error" || !GEN_ID_PATTERN.test(String(pointerRead.value?.generation || ""))) {
    return { status: "corrupt", error: "Cached generation pointer is unreadable." };
  }

  const generationId = pointerRead.value.generation;
  const genDir = assertContainedPath(deviceCacheDir, path.join(deviceCacheDir, "generations", generationId));
  await verifyTrustedAncestors(genDir);
  const manifestRead = await readJsonVerified(path.join(genDir, "manifest.json"));
  if (manifestRead.status !== "ok") {
    return { status: "corrupt", error: "Cached manifest is missing or unreadable." };
  }

  const manifest = manifestRead.value;
  if (!manifest || typeof manifest !== "object" || !manifest.months || typeof manifest.months !== "object") {
    return { status: "corrupt", error: "Cached manifest has an invalid structure." };
  }

  const monthKeys = Object.keys(manifest.months).sort();
  for (const monthKey of monthKeys) {
    if (!isValidCalendarMonth(monthKey)) {
      return { status: "corrupt", error: `Cached manifest contains invalid month ${monthKey}.` };
    }
  }

  const loadedMonths = await Promise.all(monthKeys.map(async (monthKey) => {
    const monthMeta = manifest.months[monthKey];
    const expectedHash = monthMeta?.sha256;
    const expectedHoursHash = monthMeta?.hoursSha256;
    const monthPath = assertContainedPath(genDir, path.join(genDir, `${monthKey}.json`));
    const monthRead = await readJsonVerified(monthPath, { includeRawSha256: true, skipAncestorCheck: true });
    if (monthRead.status !== "ok") {
      return { ok: false, error: `Cached month ${monthKey} is missing or unreadable.` };
    }
    const cachedHashes = verifiedMonthHashes.get(monthRead.rawSha256);
    const cacheHit = Boolean(
      cachedHashes
      && (!expectedHash || cachedHashes.sha256 === expectedHash)
      && (!expectedHoursHash || cachedHashes.hoursSha256 === expectedHoursHash),
    );
    if (!cacheHit) {
      const actualHash = computeMonthContentHash(monthRead.value);
      if (expectedHash && actualHash !== expectedHash) {
        return { ok: false, error: `Cached month ${monthKey} failed integrity verification.` };
      }
      const actualHoursHash = computeMonthHoursHash(monthRead.value);
      if (expectedHoursHash && (!actualHoursHash || actualHoursHash !== expectedHoursHash)) {
        return { ok: false, error: `Cached month ${monthKey} failed hourly integrity verification.` };
      }
      if (verifiedMonthHashes.size >= MAX_VERIFIED_MONTH_CACHE) {
        verifiedMonthHashes.clear();
      }
      verifiedMonthHashes.set(monthRead.rawSha256, {
        sha256: actualHash,
        hoursSha256: actualHoursHash,
      });
    }
    // Legacy manifests authenticate only days, even if an older cache retained hours.
    if (!expectedHoursHash) {
      delete monthRead.value.hours;
    }
    return { ok: true, monthKey, snapshot: monthRead.value };
  }));

  const snapshots = [];
  const snapshotsByMonth = new Map();
  for (const entry of loadedMonths) {
    if (!entry.ok) {
      return { status: "corrupt", error: entry.error };
    }
    snapshots.push(entry.snapshot);
    snapshotsByMonth.set(entry.monthKey, entry.snapshot);
  }

  return {
    status: "ok",
    generationId,
    manifest,
    snapshots,
    snapshotsByMonth,
  };
}

/**
 * Create a single-flight, fault-isolated multi-device sync engine backed by
 * local Magpie ingestion and a pluggable remote relay store (GitHub by default).
 */
export function createSyncEngine({
  dataDir,
  magpieConfigDir,
  defaults = {},
  env = process.env,
  homeDir = os.homedir(),
  hostname = os.hostname(),
  fetchImpl = globalThis.fetch,
  apiBaseUrl,
  gatewayBaseUrl,
  pluginVersion = PLUGIN_VERSION,
  timeZone,
  now = () => Date.now(),
  storeFactory = createGitHubRelayStore,
  logger = NOOP_LOGGER,
  storageResolution = null,
} = {}) {
  const resolvedDataDir = path.resolve(dataDir);
  const paths = getConfigPaths(resolvedDataDir);
  let activeLogger = logger || NOOP_LOGGER;
  let knownHostDirs = null;
  let activeStorageResolution = storageResolution;

  async function getUnacknowledgedLegacyFallback() {
    const marker = await readStorageReadyMarker(resolvedDataDir);
    if (marker) {
      if (marker.legacyUnimported && !marker.legacyAcknowledged) {
        return { ...marker.legacyUnimported, acknowledged: false };
      }
      return null;
    }
    const candidate = activeStorageResolution?.legacyUnimported;
    if (candidate && !candidate.acknowledged) {
      return { ...candidate, acknowledged: false };
    }
    return null;
  }

  let ingestInFlight = null;
  let pushInFlight = null;
  let pullInFlight = null;
  let pullCanSkip = false;
  let lastDebouncedPushMs = 0;
  let lastScheduledPushMs = null;
  let lastScheduledPullMs = null;
  let scheduledSyncInFlight = null;
  let explicitRefreshInFlight = null;
  let localSyncStatus = {
    status: "ok",
    lastSyncedAt: null,
    lastError: null,
  };

  async function verifyPluginStorage() {
    if (knownHostDirs) {
      await assertIsolatedDataDir(resolvedDataDir, { env, homeDir, knownHostDirs });
    }
  }

  async function updateState(mutator) {
    await verifyPluginStorage();
    return withFileLock(paths.syncLockFile, async () => {
      await verifyPluginStorage();
      await ensureDir(paths.root, 0o700);
      const current = await readStateStrict(paths.stateFile);
      const next = mutator(current);
      await writeJsonAtomic(paths.stateFile, next, { mode: 0o600 });
      return next;
    });
  }

  async function buildLocalSnapshots({
    config,
    identity,
    revision,
    hourlyDay,
    bounds,
    includeHours = false,
    activityBounds = null,
    activityTimeZone = null,
  }) {
    const months = await listLocalMonths(resolvedDataDir);
    const snapshots = [];
    const timestampIso = new Date(now()).toISOString();
    let hourRows = null;
    const activityHourly = activityBounds ? {
      matrix: createEmptyActivityMatrix(),
      dailyOnly: { calls: 0, totalTokens: 0, cost: 0 },
      hourlyDays: new Set(),
      dailyOnlyDays: new Set(),
    } : null;

    if (!includeHours) {
      const activityStartMonth = activityBounds?.startDay ? activityBounds.startDay.slice(0, 7) : null;
      const activityEndMonth = activityBounds?.endDay ? activityBounds.endDay.slice(0, 7) : null;
      for (const month of months) {
        const rows = await loadLocalMonthRows(resolvedDataDir, month);
        if (hourlyDay && (month === hourlyDay.slice(0, 7) || month === bounds?.startDay.slice(0, 7))) {
          hourRows ??= [];
          for (const row of rows) {
            if (row?.day === hourlyDay || row?.day === bounds?.startDay) hourRows.push(row);
          }
        }
        if (activityHourly
            && (!activityStartMonth || month >= activityStartMonth)
            && (!activityEndMonth || month <= activityEndMonth)) {
          accumulateLocalActivityRows(rows, {
            bounds: activityBounds,
            timeZone: activityTimeZone || "UTC",
            filterForwarded: config.filterForwarded,
            matrix: activityHourly.matrix,
            dailyOnly: activityHourly.dailyOnly,
            hourlyDays: activityHourly.hourlyDays,
            dailyOnlyDays: activityHourly.dailyOnlyDays,
          });
        }
        const snapshot = buildMonthlySnapshotData({
          deviceId: identity.deviceId,
          month,
          rows,
          revision,
          updatedAt: timestampIso,
          filterForwarded: config.filterForwarded,
          includeHours: false,
        }, bounds);
        if (Object.keys(snapshot.days).length > 0) {
          snapshots.push(snapshot);
        }
      }
      return { snapshots, hourRows, activityHourly };
    }

    const dayRowsByMonth = new Map();
    const hourRowsByUtcMonth = new Map();

    for (const month of months) {
      const rows = await loadLocalMonthRows(resolvedDataDir, month);
      for (const row of rows) {
        if (row && typeof row.month === "string" && isValidCalendarMonth(row.month)) {
          let dayList = dayRowsByMonth.get(row.month);
          if (!dayList) {
            dayList = [];
            dayRowsByMonth.set(row.month, dayList);
          }
          dayList.push(row);
        }
        const utcMonth = toUtcHourKey(row?.t).slice(0, 7);
        let hourList = hourRowsByUtcMonth.get(utcMonth);
        if (!hourList) {
          hourList = [];
          hourRowsByUtcMonth.set(utcMonth, hourList);
        }
        hourList.push(row);
      }
    }

    const allMonths = Array.from(new Set([...dayRowsByMonth.keys(), ...hourRowsByUtcMonth.keys()])).sort();
    for (const month of allMonths) {
      const snapshot = buildMonthlySnapshotData({
        deviceId: identity.deviceId,
        month,
        rows: dayRowsByMonth.get(month) || [],
        hourRows: hourRowsByUtcMonth.get(month) || [],
        revision,
        updatedAt: timestampIso,
        filterForwarded: config.filterForwarded,
        includeHours: true,
      });
      if (Object.keys(snapshot.days).length > 0 || Object.keys(snapshot.hours || {}).length > 0) {
        snapshots.push(snapshot);
      }
    }

    return { snapshots, hourRows };
  }

  async function runIngestLocal({ silentLog = false } = {}) {
    const startMs = Date.now();
    const log = silentLog ? NOOP_LOGGER : activeLogger;
    await verifyPluginStorage();
    const config = await loadConfig(resolvedDataDir, { defaults });
    const identity = await resolveDeviceIdentity({
      dataDir: resolvedDataDir,
      magpieConfigDir,
      deviceNameOverride: config.deviceName,
      hostname,
      env,
      homeDir,
    });
    const baseUrl = gatewayBaseUrl || await resolveGatewayBaseUrl({ env, magpieConfigDir, homeDir });

    try {
      const result = await syncLocalLedger({
        dataDir: resolvedDataDir,
        baseUrl,
        fetchImpl,
        timeZone,
        verifyStorage: verifyPluginStorage,
      });
      localSyncStatus = {
        status: "ok",
        lastSyncedAt: new Date(now()).toISOString(),
        lastError: null,
      };
      const { added, deleted } = extractIngestCounts(result);
      log.log(added > 0 || deleted > 0 ? "info" : "debug", "ingest.completed", {
        added,
        deleted,
        durationMs: Math.max(0, Date.now() - startMs),
      });
      return { ok: true, identity, config, result };
    } catch (error) {
      const hasLocalData = (await listLocalMonths(resolvedDataDir)).length > 0;
      localSyncStatus = {
        status: hasLocalData ? "stale" : "error",
        lastSyncedAt: localSyncStatus.lastSyncedAt,
        lastError: sanitizeErrorForUi(error),
      };
      log.error("ingest.failed", {
        code: error?.code || "LOCAL_INGEST_FAILED",
      });
      return {
        ok: false,
        identity,
        config,
        error: localSyncStatus.lastError,
      };
    }
  }

  function ingestLocal(options = {}) {
    if (!ingestInFlight) {
      ingestInFlight = runIngestLocal(options).finally(() => {
        ingestInFlight = null;
      });
    }
    return ingestInFlight;
  }

  async function resolveStore(config) {
    const { token } = await loadGitHubToken(resolvedDataDir, { env });
    if (!config.repo || !token) {
      return { store: null, token: "", apiBaseUrl: DEFAULT_GITHUB_API_BASE_URL };
    }
    // Resolved after the not-configured early return: local-only mode never
    // depends on the relay API base, and an invalid MAGPIE_MULTI_USAGE_GITHUB_API_BASE
    // only surfaces on paths that would actually talk to the relay.
    const resolvedApiBaseUrl = resolveGitHubApiBaseUrl(env, apiBaseUrl);
    const store = storeFactory({
      repo: config.repo,
      branch: config.branch,
      prefix: config.prefix,
      token,
      apiBaseUrl: resolvedApiBaseUrl,
      fetchImpl,
      pluginVersion,
    });
    return { store, token, apiBaseUrl: resolvedApiBaseUrl };
  }

  async function runPushLocal({ force = false, skipIngest = false, automatic = false, silentLog = false } = {}) {
    const startMs = Date.now();
    const log = silentLog ? NOOP_LOGGER : activeLogger;
    await verifyPluginStorage();
    const config = await loadConfig(resolvedDataDir, { defaults });
    if (automatic && config.autoSyncIntervalMin === 0) {
      return { ok: true, skipped: true, reason: "manual_sync", writtenMonths: [] };
    }
    if (automatic && !force && await getUnacknowledgedLegacyFallback()) {
      return { ok: true, skipped: true, reason: "legacy_fallback_unacknowledged", writtenMonths: [] };
    }
    if (force) {
      await acknowledgeLegacyFallback(resolvedDataDir);
    }
    if (!config.pushEnabled) {
      return { ok: true, skipped: true, reason: "push_disabled", writtenMonths: [] };
    }

    let store;
    let token = "";
    let relayApiBaseUrl = DEFAULT_GITHUB_API_BASE_URL;
    try {
      ({ store, token, apiBaseUrl: relayApiBaseUrl } = await resolveStore(config));
    } catch (error) {
      let safeMessage = sanitizeErrorForUi(error, token);
      try {
        await updateState((prev) => ({
          ...prev,
          lastPushAttemptAt: new Date(now()).toISOString(),
          lastPushError: safeMessage,
        }));
      } catch (stateError) {
        // A failed state write must not mask the typed relay failure.
        safeMessage = `${safeMessage} (relay state update failed: ${sanitizeErrorForUi(stateError, token)})`;
      }
      log.error(
        "push.failed",
        buildFailureLogMeta(error, "PUSH_FAILED", { durationMs: Math.max(0, Date.now() - startMs) }),
      );
      return {
        ok: false,
        skipped: false,
        pushed: false,
        code: error?.code || "PUSH_FAILED",
        error: safeMessage,
        writtenMonths: [],
      };
    }
    if (!store) {
      return { ok: true, skipped: true, reason: "not_configured", writtenMonths: [] };
    }

    const currentMs = now();
    if (!force && lastDebouncedPushMs > 0 && currentMs - lastDebouncedPushMs < config.pushIntervalSec * 1000) {
      return { ok: true, skipped: true, reason: "debounced", writtenMonths: [] };
    }

    let identity;
    if (skipIngest) {
      await verifyPluginStorage();
      identity = await resolveDeviceIdentity({
        dataDir: resolvedDataDir,
        magpieConfigDir,
        deviceNameOverride: config.deviceName,
        hostname,
        env,
        homeDir,
      });
    } else {
      const ingested = await ingestLocal({ silentLog });
      if (!ingested.ok) {
        return {
          ok: false,
          skipped: false,
          reason: "local_ingest_failed",
          error: ingested.error,
          writtenMonths: [],
        };
      }
      identity = ingested.identity;
    }

    const scopeKey = buildConfigScopeKey(config, relayApiBaseUrl);
    const state = await readStateStrict(paths.stateFile);
    const knownTargetKey = state.scopeTargetMap?.[scopeKey] || null;
    const knownPushedRecord = knownTargetKey ? (state.pushedTargets?.[knownTargetKey] || null) : null;
    const hasKnownTarget = Boolean(
      knownTargetKey
      && knownPushedRecord
      && knownPushedRecord.repo === config.repo
      && (!config.branch || knownPushedRecord.branch === config.branch)
      && knownPushedRecord.prefix === config.prefix,
    );

    async function preparePublishPlan(pushedRecord) {
      const effectiveIdentity = resolvePinnedPublishIdentity(identity, pushedRecord);
      const previousHashes = pushedRecord?.deviceId === effectiveIdentity.deviceId && pushedRecord.months
        ? pushedRecord.months
        : {};
      const previousHoursHashes = pushedRecord?.deviceId === effectiveIdentity.deviceId && pushedRecord.monthHoursHashes
        ? pushedRecord.monthHoursHashes
        : {};
      const previousRevision = pushedRecord?.deviceId === effectiveIdentity.deviceId && Number.isInteger(pushedRecord.revision)
        ? pushedRecord.revision
        : 0;
      const nextRevision = previousRevision + 1;

      const { snapshots } = await buildLocalSnapshots({
        config,
        identity: effectiveIdentity,
        revision: nextRevision,
        includeHours: true,
      });
      const manifest = buildDeviceManifest({
        deviceId: effectiveIdentity.deviceId,
        displayName: effectiveIdentity.displayName,
        platform: process.platform,
        pluginVersion,
        revision: nextRevision,
        updatedAt: new Date(now()).toISOString(),
        snapshots,
      });
      const monthHashes = Object.fromEntries(
        Object.entries(manifest.months).map(([month, { sha256 }]) => [month, sha256]),
      );
      const monthHoursHashes = Object.fromEntries(
        Object.entries(manifest.months)
          .filter(([, meta]) => Boolean(meta.hoursSha256))
          .map(([month, { hoursSha256 }]) => [month, hoursSha256]),
      );

      const changedMonths = snapshots
        .filter((snap) => (
          previousHashes[snap.month] !== monthHashes[snap.month]
          || previousHoursHashes[snap.month] !== monthHoursHashes[snap.month]
        ))
        .map((snap) => ({ month: snap.month, snapshot: snap }));

      const removedMonths = Object.keys(previousHashes).filter((m) => !Object.prototype.hasOwnProperty.call(monthHashes, m));
      const displayNameChanged = pushedRecord ? pushedRecord.displayName !== effectiveIdentity.displayName : false;
      const firstPublish = !pushedRecord || previousRevision === 0;
      const upToDate = !firstPublish && changedMonths.length === 0 && removedMonths.length === 0 && !displayNameChanged;

      return {
        effectiveIdentity,
        previousRevision,
        nextRevision,
        manifest,
        monthHashes,
        monthHoursHashes,
        changedMonths,
        removedMonths,
        upToDate,
      };
    }

    function returnUpToDate(plan) {
      if (plan.effectiveIdentity.pinned) {
        log.warn("identity.switched", {
          previousDeviceId: plan.effectiveIdentity.deviceId,
          nextDeviceId: plan.effectiveIdentity.resolvedDeviceId,
        });
      }
      log.debug("push.completed", {
        pushed: false,
        reason: "up_to_date",
        writtenMonths: 0,
        revision: plan.previousRevision,
        durationMs: Math.max(0, Date.now() - startMs),
      });
      return {
        ok: true,
        skipped: false,
        pushed: false,
        reason: "up_to_date",
        deviceId: plan.effectiveIdentity.deviceId,
        pinned: plan.effectiveIdentity.pinned,
        writtenMonths: [],
      };
    }

    let plan = hasKnownTarget ? await preparePublishPlan(knownPushedRecord) : null;
    if (plan?.upToDate) {
      return returnUpToDate(plan);
    }

    // Enter cooldown only once a remote verification/publish actually runs so
    // idle up_to_date checks never debounce a real request seconds later.
    lastDebouncedPushMs = currentMs;

    let verified;
    try {
      verified = await store.verifyPrivateRepo({ requirePush: true });
    } catch (error) {
      const safeMessage = sanitizeErrorForUi(error, token);
      await updateState((prev) => ({
        ...prev,
        lastPushAttemptAt: new Date(now()).toISOString(),
        lastPushError: safeMessage,
      }));
      log.error(
        "push.failed",
        buildFailureLogMeta(error, "PUSH_FAILED", { durationMs: Math.max(0, Date.now() - startMs) }),
      );
      return {
        ok: false,
        skipped: false,
        pushed: false,
        code: error?.code || "PUSH_FAILED",
        error: safeMessage,
        writtenMonths: [],
      };
    }

    const targetKey = buildTargetKey(verified, relayApiBaseUrl);
    if (!plan || targetKey !== knownTargetKey) {
      plan = await preparePublishPlan(state.pushedTargets?.[targetKey] || null);
      if (plan.upToDate) {
        return returnUpToDate(plan);
      }
    }

    const { effectiveIdentity, nextRevision, manifest, monthHashes, monthHoursHashes, changedMonths, removedMonths } = plan;
    if (effectiveIdentity.pinned) {
      log.warn("identity.switched", {
        previousDeviceId: effectiveIdentity.deviceId,
        nextDeviceId: effectiveIdentity.resolvedDeviceId,
      });
    }
    try {
      const published = await store.publishDevice({
        deviceId: effectiveIdentity.deviceId,
        manifest,
        changedMonths,
        removedMonths,
        verified,
      });

      const pushIso = new Date(now()).toISOString();
      await updateState((prev) => ({
        ...prev,
        scopeTargetMap: {
          ...(prev.scopeTargetMap || {}),
          [scopeKey]: targetKey,
        },
        pushedTargets: {
          ...(prev.pushedTargets || {}),
          [targetKey]: {
            repo: verified.repo,
            repoId: verified.repoId,
            branch: verified.branch,
            prefix: verified.prefix,
            deviceId: effectiveIdentity.deviceId,
            displayName: effectiveIdentity.displayName,
            revision: nextRevision,
            months: monthHashes,
            monthHoursHashes,
            lastCommitSha: published.commitSha,
          },
        },
        lastPushAt: pushIso,
        lastPushAttemptAt: pushIso,
        lastPushError: null,
      }));

      log.info("push.completed", {
        pushed: true,
        reason: "synced",
        writtenMonths: published.publishedMonths.length,
        revision: nextRevision,
        durationMs: Math.max(0, Date.now() - startMs),
      });
      return {
        ok: true,
        skipped: false,
        pushed: true,
        revision: nextRevision,
        deviceId: effectiveIdentity.deviceId,
        pinned: effectiveIdentity.pinned,
        writtenMonths: published.publishedMonths,
      };
    } catch (error) {
      const safeMessage = sanitizeErrorForUi(error, token);
      await updateState((prev) => ({
        ...prev,
        lastPushAttemptAt: new Date(now()).toISOString(),
        lastPushError: safeMessage,
      }));
      log.error(
        "push.failed",
        buildFailureLogMeta(error, "PUSH_FAILED", { durationMs: Math.max(0, Date.now() - startMs) }),
      );
      return {
        ok: false,
        skipped: false,
        pushed: false,
        code: error?.code || "PUSH_FAILED",
        error: safeMessage,
        writtenMonths: [],
      };
    }
  }

  async function pullSingleRemoteDevice({ store, verifiedTarget, targetCacheDir, deviceId, previousMeta, token, ref }) {
    if (!DEVICE_ID_PATTERN.test(deviceId)) {
      return {
        deviceId,
        ok: false,
        error: "Invalid remote device ID.",
        meta: { ...previousMeta, status: "error", lastError: "Invalid remote device ID." },
      };
    }

    const deviceCacheDir = assertContainedPath(targetCacheDir, path.join(targetCacheDir, deviceId));
    const attemptIso = new Date(now()).toISOString();

    let hasValidCommittedCache = false;
    let stagingDir = null;
    try {
      const committed = await readCommittedDeviceGeneration(deviceCacheDir);
      hasValidCommittedCache = committed.status === "ok";
      // Only send ETag when our committed local generation is completely intact.
      const manifestRes = await store.fetchDeviceManifest(deviceId, {
        etag: hasValidCommittedCache ? previousMeta?.etag || null : null,
        verified: verifiedTarget,
        ref,
      });

      if (manifestRes.status === "not_modified" && hasValidCommittedCache) {
        return {
          deviceId,
          ok: true,
          notModified: true,
          meta: {
            ...previousMeta,
            displayName: committed.manifest.displayName || previousMeta?.displayName || deviceId,
            status: "ok",
            lastSyncedAt: attemptIso,
            lastAttemptAt: attemptIso,
            lastError: null,
          },
        };
      }

      if (manifestRes.status === "missing") {
        return {
          deviceId,
          ok: true,
          missing: true,
          meta: {
            ...previousMeta,
            status: hasValidCommittedCache ? "stale" : "empty",
            lastAttemptAt: attemptIso,
            lastError: hasValidCommittedCache ? "Remote manifest not found; preserving cached snapshot." : null,
          },
        };
      }

      const manifest = manifestRes.manifest;
      const genId = `g_${Date.now()}_${crypto.randomBytes(4).toString("hex")}`;
      const generationsDir = assertContainedPath(deviceCacheDir, path.join(deviceCacheDir, "generations"));
      const nextGeneration = assertContainedPath(generationsDir, path.join(generationsDir, genId));
      await verifyPluginStorage();
      await verifyTrustedAncestors(generationsDir);
      await ensureDir(generationsDir, 0o700);
      await fs.mkdir(nextGeneration, { mode: 0o700 });
      stagingDir = nextGeneration;

      const downloadedMonths = [];
      const nextMonthHashes = {};
      const nextMonthHoursHashes = {};

      for (const monthKey of Object.keys(manifest.months || {}).sort()) {
        const monthMeta = manifest.months[monthKey];
        const expectedHash = monthMeta.sha256;
        const expectedHoursHash = monthMeta.hoursSha256 || "";
        let snapshot = null;

        if (hasValidCommittedCache && committed.snapshotsByMonth.has(monthKey)) {
          const prevSnap = committed.snapshotsByMonth.get(monthKey);
          const contentOk = computeMonthContentHash(prevSnap) === expectedHash;
          const hoursOk = !expectedHoursHash || computeMonthHoursHash(prevSnap) === expectedHoursHash;
          if (contentOk && hoursOk) {
            snapshot = prevSnap;
          }
        }

        if (!snapshot) {
          const fetched = await store.fetchDeviceMonth(deviceId, monthKey, {
            expectedSha256: expectedHash,
            expectedHoursSha256: expectedHoursHash,
            verified: verifiedTarget,
            ref,
          });
          if (fetched.status !== "ok") {
            throw new Error(`Unexpected response fetching ${deviceId}/${monthKey}.json.`);
          }
          snapshot = fetched.snapshot;
          downloadedMonths.push(monthKey);
        }

        if (!expectedHoursHash && snapshot.hours !== undefined) {
          snapshot = { ...snapshot };
          delete snapshot.hours;
        }

        const monthFile = assertContainedPath(stagingDir, path.join(stagingDir, `${monthKey}.json`));
        await verifyPluginStorage();
        await verifyTrustedAncestors(path.dirname(monthFile));
        await writeJsonAtomic(monthFile, snapshot, { mode: 0o600, pretty: false });
        nextMonthHashes[monthKey] = expectedHash;
        if (expectedHoursHash) {
          nextMonthHoursHashes[monthKey] = expectedHoursHash;
        }
      }

      await verifyPluginStorage();
      await verifyTrustedAncestors(stagingDir);
      await writeJsonAtomic(path.join(stagingDir, "manifest.json"), manifest, { mode: 0o600 });

      // Atomically flip current.json only after every required month is staged and verified.
      await verifyPluginStorage();
      await verifyTrustedAncestors(deviceCacheDir);
      await writeJsonAtomic(
        path.join(deviceCacheDir, "current.json"),
        { generation: genId, updatedAt: attemptIso },
        { mode: 0o600 },
      );

      // Best-effort pruning of previous generations after the new pointer is committed.
      try {
        await verifyPluginStorage();
        await verifyTrustedAncestors(generationsDir);
        const entries = await fs.readdir(generationsDir);
        for (const oldGen of entries) {
          if (oldGen !== genId) {
            await verifyPluginStorage();
            await removeDirSafe(generationsDir, path.join(generationsDir, oldGen));
          }
        }
      } catch {
        // Non-fatal cleanup error.
      }

      const updated = !hasValidCommittedCache
        || downloadedMonths.length > 0
        || previousMeta?.status !== "ok"
        || manifest.revision !== committed.manifest.revision
        || manifest.displayName !== committed.manifest.displayName;

      return {
        deviceId,
        ok: true,
        updated,
        downloadedMonths,
        meta: {
          displayName: manifest.displayName || deviceId,
          etag: manifestRes.etag,
          revision: manifest.revision,
          monthHashes: nextMonthHashes,
          monthHoursHashes: nextMonthHoursHashes,
          status: "ok",
          lastSyncedAt: attemptIso,
          lastAttemptAt: attemptIso,
          lastError: null,
        },
      };
    } catch (error) {
      if (stagingDir) {
        try {
          await verifyPluginStorage();
          await removeDirSafe(deviceCacheDir, stagingDir);
        } catch {
          // Leave an uncommitted generation in place if its path is unsafe.
        }
      }
      const safeMessage = sanitizeErrorForUi(error, token);
      return {
        deviceId,
        ok: false,
        error: safeMessage,
        code: error?.code || "REMOTE_PULL_FAILED",
        httpStatus: Number.isInteger(error?.status) ? error.status : null,
        stage: typeof error?.stage === "string" ? error.stage : null,
        meta: {
          ...previousMeta,
          status: hasValidCommittedCache || (error?.code === "INSECURE_PATH" && previousMeta.lastSyncedAt) ? "stale" : "error",
          lastAttemptAt: attemptIso,
          lastError: safeMessage,
        },
      };
    }
  }

  async function canShortCircuitRemotePull({ targetKey, targetRecord, selfDeviceId }) {
    if (
      !targetKey
      || targetRecord?.authoritative !== true
      || !isGitCommitSha(targetRecord.lastHeadCommitSha)
      || targetRecord.selfDeviceId !== selfDeviceId
    ) {
      return false;
    }
    if (!targetRecord.devices || typeof targetRecord.devices !== "object") {
      return false;
    }
    try {
      const targetCacheDir = assertContainedPath(paths.remoteCacheDir, path.join(paths.remoteCacheDir, targetKey));
      await verifyTrustedAncestors(targetCacheDir);
      for (const [deviceId, meta] of Object.entries(targetRecord.devices)) {
        if (!DEVICE_ID_PATTERN.test(deviceId) || deviceId === selfDeviceId || meta?.status !== "ok") {
          return false;
        }
        const deviceDir = assertContainedPath(targetCacheDir, path.join(targetCacheDir, deviceId));
        const committed = await readCommittedDeviceGeneration(deviceDir);
        if (committed.status !== "ok") {
          return false;
        }
      }
      return true;
    } catch {
      return false;
    }
  }

  async function runPullRemote({ automatic = false, ifStale = false } = {}) {
    await verifyPluginStorage();
    const config = await loadConfig(resolvedDataDir, { defaults });
    if (automatic && config.autoSyncIntervalMin === 0) {
      return { ok: true, skipped: true, reason: "manual_sync", devices: {} };
    }
    if (!config.repo) {
      return { ok: true, skipped: true, reason: "not_configured", devices: {} };
    }
    return withFileLock(paths.pullLockFile, async () => {
      await verifyPluginStorage();
      const current = await loadConfig(resolvedDataDir, { defaults });
      return pullLocked(current, { automatic, ifStale });
    });
  }

  async function pullLocked(config, { automatic, ifStale }) {
    const startMs = Date.now();
    if (automatic && config.autoSyncIntervalMin === 0) {
      return { ok: true, skipped: true, reason: "manual_sync", devices: {} };
    }
    const activityScope = buildPullActivityScope(config, env, apiBaseUrl);
    let pullStartedIso = null;
    if (ifStale) {
      const state = await readStateStrict(paths.stateFile);
      const startNowMs = now();
      const decision = getAutoPullDecision({ config, state, env, apiBaseUrl, nowMs: startNowMs });
      if (!decision.due) {
        return { ok: true, skipped: true, reason: decision.reason, devices: {} };
      }
      pullStartedIso = new Date(startNowMs).toISOString();
    } else if (automatic) {
      pullStartedIso = new Date(now()).toISOString();
    }
    // Relay validation precedes identity resolution: identity falls back to
    // state.json for a persistent device id, and a corrupt state file there
    // must not mask a typed relay failure with STATE_READ_ERROR.
    let store;
    let token = "";
    let relayApiBaseUrl = DEFAULT_GITHUB_API_BASE_URL;
    try {
      ({ store, token, apiBaseUrl: relayApiBaseUrl } = await resolveStore(config));
    } catch (error) {
      let safeMessage = sanitizeErrorForUi(error, token);
      const attemptIso = new Date(now()).toISOString();
      try {
        await updateState((prev) => ({
          ...prev,
          lastPullAttemptAt: attemptIso,
          lastPullError: safeMessage,
          pullActivityByScope: { ...prev.pullActivityByScope, [activityScope]: pullStartedIso || attemptIso },
        }));
      } catch (stateError) {
        // A failed state write must not mask the typed relay failure.
        safeMessage = `${safeMessage} (relay state update failed: ${sanitizeErrorForUi(stateError, token)})`;
      }
      activeLogger.error(
        "pull.failed",
        buildFailureLogMeta(error, "REMOTE_LIST_FAILED", { durationMs: Math.max(0, Date.now() - startMs) }),
      );
      return {
        ok: false,
        skipped: false,
        code: error?.code || "REMOTE_LIST_FAILED",
        error: safeMessage,
        devices: {},
      };
    }
    if (!store) {
      return { ok: true, skipped: true, reason: "not_configured", devices: {} };
    }

    await verifyPluginStorage();
    const identity = await resolveDeviceIdentity({
      dataDir: resolvedDataDir,
      magpieConfigDir,
      deviceNameOverride: config.deviceName,
      hostname,
      env,
      homeDir,
    });
    const scopeKey = buildConfigScopeKey(config, relayApiBaseUrl);
    const state = await readStateStrict(paths.stateFile);
    const knownTargetKey = state.scopeTargetMap?.[scopeKey] || null;
    const knownTargetRecord = knownTargetKey ? (state.remoteTargets?.[knownTargetKey] || null) : null;
    const knownEffectiveIdentity = resolvePinnedPublishIdentity(
      identity,
      knownTargetKey ? state.pushedTargets?.[knownTargetKey] : null,
    );
    const shortCircuitReady = typeof store.listAuthoritativeDeviceIds === "function"
      && await canShortCircuitRemotePull({
        targetKey: knownTargetKey,
        targetRecord: knownTargetRecord,
        selfDeviceId: knownEffectiveIdentity.deviceId,
      });

    let verifiedTarget;
    let listed;
    let authoritative = false;
    try {
      if (typeof store.listAuthoritativeDeviceIds === "function") {
        try {
          listed = await store.listAuthoritativeDeviceIds(
            shortCircuitReady
              ? {
                  knownHeadCommitSha: knownTargetRecord.lastHeadCommitSha,
                  refEtag: knownTargetRecord.refEtag,
                }
              : {},
          );
          authoritative = listed.authoritative === true;
          if (
            listed.unchanged === true
            && (!shortCircuitReady || buildTargetKey(listed.target, relayApiBaseUrl) !== knownTargetKey)
          ) {
            listed = await store.listAuthoritativeDeviceIds({ verified: listed.target });
            authoritative = listed.authoritative === true;
          }
        } catch (treeErr) {
          if (treeErr?.code !== "GITHUB_TREE_TRUNCATED") {
            throw treeErr;
          }
          // Truncated trees cannot pin a commit or prove the full device set, so
          // fall back to a non-authoritative listing that preserves last-good.
          listed = await store.listDeviceIds();
          authoritative = false;
        }
      } else {
        listed = await store.listDeviceIds();
        authoritative = false;
      }
      verifiedTarget = listed.target;
    } catch (error) {
      const safeMessage = sanitizeErrorForUi(error, token);
      const attemptIso = new Date(now()).toISOString();
      const previousRemote = knownTargetKey ? (state.remoteTargets?.[knownTargetKey]?.devices || {}) : {};
      const updated = {};
      for (const [id, meta] of Object.entries(previousRemote)) {
        updated[id] = {
          ...meta,
          status: meta?.lastSyncedAt ? "stale" : "error",
          lastAttemptAt: attemptIso,
          lastError: safeMessage,
        };
      }
      await updateState((prev) => ({
        ...prev,
        ...(knownTargetKey
          ? {
              remoteTargets: {
                ...(prev.remoteTargets || {}),
                [knownTargetKey]: {
                  ...(prev.remoteTargets?.[knownTargetKey] || {}),
                  devices: updated,
                },
              },
            }
          : {}),
        lastPullAttemptAt: attemptIso,
        lastPullError: safeMessage,
        pullActivityByScope: { ...prev.pullActivityByScope, [activityScope]: pullStartedIso || attemptIso },
      }));
      activeLogger.error(
        "pull.failed",
        buildFailureLogMeta(error, "REMOTE_LIST_FAILED", { durationMs: Math.max(0, Date.now() - startMs) }),
      );
      return {
        ok: false,
        skipped: false,
        code: error?.code || "REMOTE_LIST_FAILED",
        error: safeMessage,
        devices: updated,
      };
    }

    const targetKey = buildTargetKey(verifiedTarget, relayApiBaseUrl);
    if (shortCircuitReady && listed.unchanged === true) {
      const perDeviceOutcome = {};
      let devicesOk = 0;
      for (const [deviceId, meta] of Object.entries(knownTargetRecord.devices)) {
        perDeviceOutcome[deviceId] = {
          ok: true,
          status: meta.status,
          error: null,
          downloadedMonths: [],
          notModified: true,
        };
        devicesOk += 1;
      }
      const attemptIso = new Date(now()).toISOString();
      await updateState((prev) => ({
        ...prev,
        scopeTargetMap: {
          ...(prev.scopeTargetMap || {}),
          [scopeKey]: targetKey,
        },
        remoteTargets: {
          ...(prev.remoteTargets || {}),
          [targetKey]: {
            ...(prev.remoteTargets?.[targetKey] || {}),
            repo: verifiedTarget.repo,
            repoId: verifiedTarget.repoId,
            branch: verifiedTarget.branch,
            prefix: verifiedTarget.prefix,
            authoritative: true,
            lastHeadCommitSha: listed.headCommitSha,
            refEtag: listed.refEtag ?? knownTargetRecord.refEtag,
            selfDeviceId: knownEffectiveIdentity.deviceId,
          },
        },
        lastPullAt: attemptIso,
        lastPullAttemptAt: attemptIso,
        lastPullError: null,
        pullActivityByScope: { ...prev.pullActivityByScope, [activityScope]: pullStartedIso || attemptIso },
      }));

      activeLogger.log(automatic ? "debug" : "info", "pull.completed", {
        automatic: Boolean(automatic),
        devicesOk,
        devicesFailed: 0,
        updatedDevices: 0,
        durationMs: Math.max(0, Date.now() - startMs),
      });

      return {
        ok: true,
        skipped: false,
        unchanged: true,
        devices: perDeviceOutcome,
        prunedDevices: [],
      };
    }

    // The authoritative listing already identified one commit. Pin every
    // manifest/month read to it so devices, manifests, and months cannot span
    // different commits, and only prune when such a commit was obtained.
    const pinnedRef = isGitCommitSha(listed.headCommitSha) ? listed.headCommitSha : undefined;
    const canPrune = authoritative && Boolean(pinnedRef);

    const effectiveIdentity = resolvePinnedPublishIdentity(identity, state.pushedTargets?.[targetKey]);
    const listedAllSet = new Set(listed.deviceIds);
    const deviceIds = listed.deviceIds.filter((id) => id !== effectiveIdentity.deviceId);
    const targetCacheDir = assertContainedPath(paths.remoteCacheDir, path.join(paths.remoteCacheDir, targetKey));
    await verifyTrustedAncestors(targetCacheDir);
    const previousRemote = state.remoteTargets?.[targetKey]?.devices || {};

    const settled = await runWithConcurrency(deviceIds, REMOTE_PULL_CONCURRENCY, (deviceId) =>
      pullSingleRemoteDevice({
        store,
        verifiedTarget,
        targetCacheDir,
        deviceId,
        previousMeta: previousRemote[deviceId] || {},
        token,
        ref: pinnedRef,
      }),
    );

    const nextRemoteDevices = canPrune ? {} : { ...previousRemote };
    const perDeviceOutcome = {};
    let hadFailure = false;
    let devicesOk = 0;
    let devicesFailed = 0;
    let updatedDevices = 0;

    for (const entry of settled) {
      if (entry.status === "fulfilled") {
        const result = entry.value;
        nextRemoteDevices[result.deviceId] = result.meta;
        perDeviceOutcome[result.deviceId] = {
          ok: result.ok,
          status: result.meta.status,
          error: result.error || null,
          downloadedMonths: result.downloadedMonths || [],
          notModified: Boolean(result.notModified),
        };
        if (!result.ok) {
          hadFailure = true;
          devicesFailed += 1;
          activeLogger.warn(
            "pull.device_failed",
            buildFailureLogMeta(
              { code: result.code, status: result.httpStatus, stage: result.stage },
              "REMOTE_PULL_FAILED",
              { deviceId: result.deviceId },
            ),
          );
        } else {
          devicesOk += 1;
          if (result.updated) {
            updatedDevices += 1;
          }
        }
      }
    }

    let prunedDevices = [];
    if (canPrune) {
      const existingDirs = await readCachedDeviceDirs(targetCacheDir);
      const knownCandidateIds = new Set([
        ...Object.keys(previousRemote).filter((id) => DEVICE_ID_PATTERN.test(id)),
        ...existingDirs.filter((name) => DEVICE_ID_PATTERN.test(name)),
      ]);
      prunedDevices = Array.from(knownCandidateIds)
        .filter((id) => !listedAllSet.has(id))
        .sort();
    }

    const attemptIso = new Date(now()).toISOString();
    const saveHeadCommitSha = !hadFailure && canPrune ? listed.headCommitSha : null;
    const saveRefEtag = !hadFailure && canPrune ? (listed.refEtag ?? null) : null;
    await updateState((prev) => ({
      ...prev,
      scopeTargetMap: {
        ...(prev.scopeTargetMap || {}),
        [scopeKey]: targetKey,
      },
      remoteTargets: {
        ...(prev.remoteTargets || {}),
        [targetKey]: {
          repo: verifiedTarget.repo,
          repoId: verifiedTarget.repoId,
          branch: verifiedTarget.branch,
          prefix: verifiedTarget.prefix,
          ...(canPrune || prev.remoteTargets?.[targetKey]?.authoritative ? { authoritative: true } : {}),
          ...(saveHeadCommitSha
            ? { lastHeadCommitSha: saveHeadCommitSha, refEtag: saveRefEtag, selfDeviceId: effectiveIdentity.deviceId }
            : {}),
          devices: nextRemoteDevices,
        },
      },
      lastPullAt: attemptIso,
      lastPullAttemptAt: attemptIso,
      lastPullError: hadFailure ? "One or more remote devices failed to refresh." : null,
      pullActivityByScope: { ...prev.pullActivityByScope, [activityScope]: pullStartedIso || attemptIso },
    }));

    for (const removedId of prunedDevices) {
      try {
        await verifyPluginStorage();
        await removeDirSafe(targetCacheDir, path.join(targetCacheDir, removedId));
      } catch {
        // Post-commit physical GC is best-effort; logical removal in state.json is already authoritative.
      }
    }

    const pullLogLevel = !automatic || updatedDevices > 0 || prunedDevices.length > 0 || devicesFailed > 0
      ? "info"
      : "debug";
    activeLogger.log(pullLogLevel, "pull.completed", {
      automatic: Boolean(automatic),
      devicesOk,
      devicesFailed,
      updatedDevices,
      durationMs: Math.max(0, Date.now() - startMs),
    });

    return {
      ok: !hadFailure,
      skipped: false,
      devices: perDeviceOutcome,
      prunedDevices,
    };
  }

  async function loadCachedRemoteDevices(selfDeviceId, config, state) {
    if (!config.repo) {
      return [];
    }
    const scopeKey = buildConfigScopeKey(config, safeResolveRelayApiBaseUrl(env, apiBaseUrl));
    const targetKey = state.scopeTargetMap?.[scopeKey] || null;
    if (!targetKey) {
      return [];
    }

    const targetCacheDir = assertContainedPath(paths.remoteCacheDir, path.join(paths.remoteCacheDir, targetKey));
    const targetRecord = state.remoteTargets?.[targetKey];
    const remoteMetaMap = targetRecord?.devices || {};
    const authoritative = targetRecord?.authoritative === true;
    const dirNames = authoritative ? [] : await readCachedDeviceDirs(targetCacheDir);

    const candidateIds = new Set([
      ...Object.keys(remoteMetaMap).filter((id) => DEVICE_ID_PATTERN.test(id)),
      ...dirNames.filter((name) => DEVICE_ID_PATTERN.test(name)),
    ]);
    candidateIds.delete(selfDeviceId);

    const sortedIds = Array.from(candidateIds).sort();
    const remoteDevices = await Promise.all(sortedIds.map(async (deviceId) => {
      const meta = remoteMetaMap[deviceId] || {};
      const deviceDir = assertContainedPath(targetCacheDir, path.join(targetCacheDir, deviceId));
      const committed = await readCommittedDeviceGeneration(deviceDir).catch((error) => ({
        status: "corrupt",
        error: sanitizeErrorForUi(error),
      }));

      if (committed.status !== "ok") {
        const hadPreviousData = Boolean(
          meta.lastSyncedAt
          || meta.status === "ok"
          || meta.status === "stale"
          || (meta.monthHashes && Object.keys(meta.monthHashes).length > 0),
        );
        return {
          deviceId,
          displayName: typeof meta.displayName === "string" && meta.displayName ? meta.displayName : deviceId,
          isLocal: false,
          status: committed.status === "corrupt" || hadPreviousData ? "error" : (meta.status || "empty"),
          lastSyncedAt: meta.lastSyncedAt || null,
          lastError: meta.lastError || (committed.status === "corrupt" ? committed.error : null),
          months: [],
          verified: false,
        };
      }

      const manifest = committed.manifest;
      return {
        deviceId,
        displayName: typeof manifest.displayName === "string" && manifest.displayName
          ? manifest.displayName
          : (typeof meta.displayName === "string" && meta.displayName ? meta.displayName : deviceId),
        isLocal: false,
        status: meta.status || (committed.snapshots.length > 0 ? "ok" : "empty"),
        lastSyncedAt: meta.lastSyncedAt || manifest.updatedAt || null,
        lastError: meta.lastError || null,
        months: committed.snapshots,
        verified: true,
      };
    }));

    return remoteDevices;
  }

  async function syncIfDue() {
    await verifyPluginStorage();
    const config = await loadConfig(resolvedDataDir, { defaults });
    const tickMs = now();
    lastScheduledPushMs ??= tickMs;
    lastScheduledPullMs ??= tickMs;
    if (!config.repo || config.autoSyncIntervalMin === 0) {
      lastScheduledPushMs = tickMs;
      lastScheduledPullMs = tickMs;
      return;
    }
    const intervalMs = config.autoSyncIntervalMin * 60_000;
    const pullDue = tickMs - lastScheduledPullMs >= intervalMs;
    const pushDue = config.pushEnabled && tickMs - lastScheduledPushMs >= intervalMs;
    const due = !explicitRefreshInFlight && (pullDue || pushDue);
    activeLogger.debug("scheduled.tick", {
      intervalMin: config.autoSyncIntervalMin,
      due,
    });
    if (!due) {
      return;
    }

    const operations = [];
    if (pullDue) {
      operations.push(engine.pullRemote({ automatic: true, ifStale: true }).then((result) => {
        if (result.reason !== "fresh") {
          lastScheduledPullMs = tickMs;
        }
      }));
    }
    if (pushDue) {
      operations.push(engine.pushLocal({ automatic: true }).then((result) => {
        if (result?.reason !== "debounced") {
          lastScheduledPushMs = tickMs;
        }
        return result;
      }));
    }
    await Promise.allSettled(operations);
  }

  async function refreshUsage({ ingest = true, push, pull, pullIfStale, forcePush, range, deviceFilter, todayDay, compare, activity }) {
    const localResult = ingest ? await ingestLocal() : { ok: true };
    let pushResult;
    if (!push) {
      pushResult = { ok: true, skipped: true };
    } else if (!ingest) {
      // A remote-only refresh must not publish local data that was not just ingested.
      pushResult = { ok: true, skipped: true, reason: "ingest_skipped", writtenMonths: [] };
    } else if (localResult.ok) {
      pushResult = await engine.pushLocal({ force: forcePush, skipIngest: true });
    } else {
      pushResult = { ok: false, skipped: false, reason: "local_ingest_failed", error: localResult.error, writtenMonths: [] };
    }
    let pullResult;
    if (pull) {
      pullResult = await engine.pullRemote();
    } else if (pullIfStale) {
      pullResult = await engine.pullRemote({ automatic: true, ifStale: true });
    } else {
      pullResult = { ok: true, skipped: true };
    }
    // A skipped pull changes no summarized data, so a remote-only refresh can
    // keep the already-rendered summary instead of rebuilding it.
    const summary = ingest || !pullResult.skipped
      ? await engine.getSummary({ range, deviceFilter, todayDay, compare, activity })
      : null;

    return {
      local: {
        ok: localResult.ok,
        error: localResult.error || null,
      },
      push: pushResult,
      pull: pullResult,
      summary,
    };
  }

  async function readDashboardState({ range, deviceFilter, todayDay, persistFallback, compare, activity }, summaryOnly) {
    await verifyPluginStorage();
    const config = await loadConfig(resolvedDataDir, { defaults });
    const identity = await resolveDeviceIdentity({
      dataDir: resolvedDataDir,
      magpieConfigDir,
      deviceNameOverride: config.deviceName,
      hostname,
      env,
      homeDir,
      persistFallback,
    });
    const state = await readStateStrict(paths.stateFile);
    const scopeKey = buildConfigScopeKey(config, safeResolveRelayApiBaseUrl(env, apiBaseUrl));
    const activeTargetKey = state.scopeTargetMap?.[scopeKey] || null;
    const pushedRecord = activeTargetKey ? (state.pushedTargets?.[activeTargetKey] || null) : null;
    const effectiveIdentity = resolvePinnedPublishIdentity(identity, pushedRecord);
    const pushRev = pushedRecord && pushedRecord.deviceId === effectiveIdentity.deviceId && Number.isInteger(pushedRecord.revision)
      ? pushedRecord.revision
      : 0;

    const reportingTimeZone = timeZone || Intl.DateTimeFormat().resolvedOptions().timeZone || null;
    const clock = formatLocalHourParts(new Date(now()), reportingTimeZone);
    const effectiveToday = todayDay || clock.day;
    const bounds = getDateRangeBounds(range, effectiveToday);
    const previousBounds = compare && bounds.startDay
      ? getDateRangeBounds(range, shiftCalendarDay(bounds.startDay, -1))
      : null;
    const [localBuilt, remoteDevices] = await Promise.all([
      effectiveIdentity.deviceId
        ? buildLocalSnapshots({
            config,
            identity: effectiveIdentity,
            revision: pushRev,
            hourlyDay: range === "today" ? effectiveToday : undefined,
            bounds: summaryOnly && bounds.startDay
              ? { ...bounds, startDay: previousBounds?.startDay || bounds.startDay }
              : undefined,
            activityBounds: activity ? bounds : null,
            activityTimeZone: reportingTimeZone,
          })
        : Promise.resolve({ snapshots: [], hourRows: [], activityHourly: null }),
      loadCachedRemoteDevices(effectiveIdentity.deviceId, config, state),
    ]);

    const localDevice = {
      deviceId: effectiveIdentity.deviceId || "uninitialized",
      displayName: effectiveIdentity.displayName,
      isLocal: true,
      status: localSyncStatus.status === "ok"
        ? (localBuilt.snapshots.length > 0 ? "ok" : "empty")
        : localSyncStatus.status,
      lastSyncedAt: localSyncStatus.lastSyncedAt || state.lastLocalSyncAt || null,
      lastError: localSyncStatus.lastError,
      months: localBuilt.snapshots,
      hourRows: localBuilt.hourRows || [],
      activityHourly: localBuilt.activityHourly || null,
      verified: localSyncStatus.status !== "error",
    };

    const selection = {
      devices: [localDevice, ...remoteDevices],
      range,
      deviceFilter,
      todayDay: effectiveToday,
      timeZone: reportingTimeZone,
      filterForwarded: config.filterForwarded,
      includeActivity: Boolean(activity),
    };
    const aggregated = aggregateDevices(selection);
    if (previousBounds) {
      const previous = aggregateDevices({
        ...selection,
        todayDay: previousBounds.endDay,
        includeActivity: false,
      });
      aggregated.comparison = compareUsage(aggregated, previous, clock.hour);
    }
    if (!effectiveIdentity.deviceId && aggregated.devices[0]) {
      aggregated.devices[0] = { ...aggregated.devices[0], deviceId: null };
    }

    const summary = {
      ...aggregated,
      todayDay: effectiveToday,
      reportingTimeZone,
      sync: {
        pushEnabled: config.pushEnabled,
        repoConfigured: Boolean(config.repo),
        autoSyncIntervalMin: config.autoSyncIntervalMin,
        lastLocalSyncAt: state.lastLocalSyncAt || null,
        lastPushAt: state.lastPushAt || null,
        lastPushAttemptAt: state.lastPushAttemptAt || null,
        lastPushError: state.lastPushError || null,
        lastPullAt: state.lastPullAt || null,
        lastPullAttemptAt: state.lastPullAttemptAt || null,
        lastPullError: state.lastPullError || null,
        legacyUnimported: await getUnacknowledgedLegacyFallback(),
      },
    };

    return {
      config,
      identity: effectiveIdentity,
      state,
      scopeKey,
      activeTargetKey,
      localSnapshots: localBuilt.snapshots,
      remoteDevices,
      summary,
    };
  }

  const engine = {
    dataDir: resolvedDataDir,

    registerPluginHostDir(directory) {
      knownHostDirs ??= new Set();
      if (directory) {
        knownHostDirs.add(directory);
        magpieConfigDir ??= directory;
      }
    },

    verifyPluginStorage,

    getPluginHostDirs() {
      return knownHostDirs ?? [];
    },

    get storageResolution() {
      return activeStorageResolution;
    },

    setStorageResolution(nextResolution) {
      activeStorageResolution = nextResolution || null;
    },

    setLogger(nextLogger) {
      activeLogger = nextLogger || NOOP_LOGGER;
    },

    ingestLocal,

    pushLocal(options = {}) {
      if (!pushInFlight) {
        pushInFlight = runPushLocal(options).finally(() => {
          pushInFlight = null;
        });
      }
      return pushInFlight;
    },

    pullRemote(options = {}) {
      if (!pullInFlight) {
        pullCanSkip = Boolean(options.ifStale || options.automatic);
        pullInFlight = runPullRemote(options).finally(() => {
          pullInFlight = null;
        });
      } else if (pullCanSkip && !options.ifStale && !options.automatic) {
        return pullInFlight.then((result) => result.skipped ? engine.pullRemote(options) : result);
      }
      return pullInFlight;
    },

    /**
     * Trigger a debounced background push without throwing or blocking callers.
     */
    scheduleDebouncedPush() {
      if (pushInFlight || explicitRefreshInFlight) {
        return null;
      }
      return engine.pushLocal({ automatic: true, silentLog: true }).catch(() => ({
        ok: false,
        skipped: false,
        reason: "unexpected_error",
      }));
    },

    runScheduledSync() {
      if (explicitRefreshInFlight) {
        return null;
      }
      if (!scheduledSyncInFlight) {
        scheduledSyncInFlight = syncIfDue().catch(() => {
          // A failed config or credential read leaves the existing cache intact.
        }).finally(() => {
          scheduledSyncInFlight = null;
        });
      }
      return scheduledSyncInFlight;
    },

    async testConnection({ repo, branch, prefix, token, recordState = true } = {}) {
      await verifyPluginStorage();
      const config = await loadConfig(resolvedDataDir, { defaults });
      const storedToken = await loadGitHubToken(resolvedDataDir, { env });
      const effectiveToken = typeof token === "string" && token.trim() ? token.trim() : storedToken.token;
      const effectiveRepo = repo !== undefined ? repo : config.repo;
      const effectiveBranch = branch !== undefined ? branch : config.branch;
      const effectivePrefix = prefix !== undefined ? prefix : config.prefix;

      try {
        const store = storeFactory({
          repo: effectiveRepo,
          branch: effectiveBranch,
          prefix: effectivePrefix,
          token: effectiveToken,
          apiBaseUrl: resolveGitHubApiBaseUrl(env, apiBaseUrl),
          fetchImpl,
          pluginVersion,
        });
        return await store.testConnection();
      } catch (error) {
        const safeMessage = sanitizeErrorForUi(error, effectiveToken);
        if (recordState) {
          try {
            await updateState((prev) => ({
              ...prev,
              lastConnectionTestAt: new Date(now()).toISOString(),
              lastConnectionTestError: safeMessage,
            }));
          } catch {
            // The typed result below still reaches the caller without state.
          }
        }
        return {
          ok: false,
          code: error?.code || "CONNECTION_FAILED",
          error: safeMessage,
        };
      }
    },

    inspectState({ range = "7d", deviceFilter = "all", todayDay, persistFallback = false } = {}) {
      return readDashboardState({ range, deviceFilter, todayDay, persistFallback }, false);
    },

    async getSummary({ range = "7d", deviceFilter = "all", todayDay, compare = false, activity = false, persistFallback = true } = {}) {
      const inspected = await readDashboardState({ range, deviceFilter, todayDay, persistFallback, compare, activity }, true);
      return inspected.summary;
    },

    refresh({ ingest = true, push = true, pull = true, pullIfStale = false, forcePush = true, range = "7d", deviceFilter = "all", todayDay, compare = false, activity = false } = {}) {
      const run = () => refreshUsage({ ingest, push, pull, pullIfStale, forcePush, range, deviceFilter, todayDay, compare, activity });
      if (!forcePush || (!push && !pull)) {
        return run();
      }

      // An explicit sync uses the saved settings after older operations settle.
      const refresh = Promise.allSettled([explicitRefreshInFlight, scheduledSyncInFlight, pushInFlight, pullInFlight])
        .then(run)
        .finally(() => {
          if (explicitRefreshInFlight === refresh) {
            explicitRefreshInFlight = null;
          }
        });
      explicitRefreshInFlight = refresh;
      return refresh;
    },
  };
  return engine;
}

/**
 * Return a process-wide shared SyncEngine keyed by resolved dataDir so
 * index.mjs and hooks.mjs share single-flight and debounce state cleanly.
 */
export function getSharedSyncEngine(options = {}) {
  const dataDir = options.dataDir
    ? path.resolve(options.dataDir)
    : resolveDataDir({
        optionDataDir: options.optionDataDir || "",
        env: options.env || process.env,
        homeDir: options.homeDir || os.homedir(),
      });

  if (!sharedEngines.has(dataDir)) {
    sharedEngines.set(dataDir, createSyncEngine({ ...options, dataDir }));
  }
  return sharedEngines.get(dataDir);
}

/** Prepare shared host context without reading or writing any plugin files. */
export async function getPluginSyncEngine({
  directory,
  optionDataDir,
  defaults,
  env = process.env,
  platform = process.platform,
  homeDir = resolveDefaultHomeDir(env, platform),
} = {}) {
  const hostDir = typeof directory === "string" && directory.trim() ? path.resolve(directory.trim()) : undefined;
  const envDir = typeof env?.MAGPIE_MULTI_USAGE_DATA_DIR === "string" ? env.MAGPIE_MULTI_USAGE_DATA_DIR.trim() : "";
  const explicitDir = envDir || (typeof optionDataDir === "string" ? optionDataDir.trim() : "");
  let resolution;
  if (explicitDir) {
    resolution = {
      dataDir: path.resolve(explicitDir),
      source: "explicit",
      fallbackUsed: false,
      legacyUnimported: null,
    };
  } else {
    resolution = await resolveEffectiveDataDir({
      optionDataDir,
      magpieConfigDir: hostDir,
      env,
      homeDir,
      platform,
    });
  }
  const engine = getSharedSyncEngine({
    dataDir: resolution.dataDir,
    magpieConfigDir: hostDir,
    defaults,
    env,
    homeDir,
    storageResolution: resolution,
  });
  engine.registerPluginHostDir(hostDir);
  engine.setStorageResolution(resolution);
  return engine;
}

/**
 * Reset process-wide cached engines (for test isolation).
 */
export function resetSharedSyncEngines() {
  sharedEngines.clear();
}
