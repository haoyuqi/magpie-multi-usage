import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  aggregateDevices,
  buildDeviceManifest,
  buildMonthlySnapshot,
  computeMonthContentHash,
  formatLocalDateParts,
} from "./aggregator.mjs";
import { ensureDir, readJsonStrict, writeJsonAtomic } from "./atomic-fs.mjs";
import {
  getConfigPaths,
  loadConfig,
  loadGitHubToken,
  resolveDataDir,
} from "./config.mjs";
import { createGitHubRelayStore } from "./github-store.mjs";
import {
  DEVICE_ID_PATTERN,
  listLocalMonths,
  loadLocalMonthRows,
  resolveDeviceIdentity,
  resolveGatewayBaseUrl,
  syncLocalLedger,
} from "./magpie-client.mjs";

const REMOTE_PULL_CONCURRENCY = 3;
const MONTH_PATTERN = /^\d{4}-\d{2}$/;

const sharedEngines = new Map();

function sanitizeErrorForUi(error, secretToken = "") {
  let msg = error?.message ? String(error.message) : String(error || "Unknown error");
  if (secretToken) {
    msg = msg.split(secretToken).join("[REDACTED]");
  }
  return msg.slice(0, 300);
}

async function readStateStrict(stateFile) {
  const result = await readJsonStrict(stateFile);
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
  pluginVersion = "0.1.0",
  timeZone,
  now = () => Date.now(),
  storeFactory = createGitHubRelayStore,
} = {}) {
  const resolvedDataDir = path.resolve(dataDir);
  const paths = getConfigPaths(resolvedDataDir);

  let pushInFlight = null;
  let pullInFlight = null;
  let lastDebouncedPushMs = 0;
  let localSyncStatus = {
    status: "ok",
    lastSyncedAt: null,
    lastError: null,
  };

  async function updateState(mutator) {
    await ensureDir(paths.root, 0o700);
    const current = await readStateStrict(paths.stateFile);
    const next = mutator(current);
    await writeJsonAtomic(paths.stateFile, next, { mode: 0o600 });
    return next;
  }

  async function buildLocalSnapshots({ config, identity, revision }) {
    const months = await listLocalMonths(resolvedDataDir);
    const snapshots = [];
    const monthHashes = {};

    for (const month of months) {
      const rows = await loadLocalMonthRows(resolvedDataDir, month);
      const { snapshot, sha256 } = buildMonthlySnapshot({
        deviceId: identity.deviceId,
        month,
        rows,
        revision,
        updatedAt: new Date(now()).toISOString(),
        filterForwarded: config.filterForwarded,
      });
      if (Object.keys(snapshot.days).length > 0) {
        snapshots.push(snapshot);
        monthHashes[month] = sha256;
      }
    }

    const manifest = buildDeviceManifest({
      deviceId: identity.deviceId,
      displayName: identity.displayName,
      platform: process.platform,
      pluginVersion,
      revision,
      updatedAt: new Date(now()).toISOString(),
      snapshots,
    });

    return { snapshots, monthHashes, manifest };
  }

  async function ingestLocal() {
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
      });
      localSyncStatus = {
        status: "ok",
        lastSyncedAt: new Date(now()).toISOString(),
        lastError: null,
      };
      return { ok: true, identity, config, result };
    } catch (error) {
      const hasLocalData = (await listLocalMonths(resolvedDataDir)).length > 0;
      localSyncStatus = {
        status: hasLocalData ? "stale" : "error",
        lastSyncedAt: localSyncStatus.lastSyncedAt,
        lastError: sanitizeErrorForUi(error),
      };
      return {
        ok: false,
        identity,
        config,
        error: localSyncStatus.lastError,
      };
    }
  }

  async function resolveStore(config) {
    const { token } = await loadGitHubToken(resolvedDataDir, { env });
    if (!config.repo || !token) {
      return { store: null, token: "" };
    }
    const store = storeFactory({
      repo: config.repo,
      branch: config.branch,
      prefix: config.prefix,
      token,
      apiBaseUrl,
      fetchImpl,
      pluginVersion,
    });
    return { store, token };
  }

  async function runPushLocal({ force = false } = {}) {
    const config = await loadConfig(resolvedDataDir, { defaults });
    if (!config.pushEnabled) {
      return { ok: true, skipped: true, reason: "push_disabled", writtenMonths: [] };
    }

    const { store, token } = await resolveStore(config);
    if (!store) {
      return { ok: true, skipped: true, reason: "not_configured", writtenMonths: [] };
    }

    const currentMs = now();
    if (!force && lastDebouncedPushMs > 0 && currentMs - lastDebouncedPushMs < config.pushIntervalSec * 1000) {
      return { ok: true, skipped: true, reason: "debounced", writtenMonths: [] };
    }
    lastDebouncedPushMs = currentMs;

    const ingested = await ingestLocal();
    if (!ingested.ok) {
      return {
        ok: false,
        skipped: false,
        reason: "local_ingest_failed",
        error: ingested.error,
        writtenMonths: [],
      };
    }

    const state = await readStateStrict(paths.stateFile);
    const sameTarget =
      state.pushedTarget?.repo === config.repo &&
      state.pushedTarget?.branch === config.branch &&
      state.pushedTarget?.prefix === config.prefix;

    const previousHashes = sameTarget && state.pushedMonths && typeof state.pushedMonths === "object"
      ? state.pushedMonths
      : {};
    const previousRevision = sameTarget && Number.isInteger(state.pushRevision) ? state.pushRevision : 0;
    const nextRevision = previousRevision + 1;

    const { snapshots, monthHashes, manifest } = await buildLocalSnapshots({
      config,
      identity: ingested.identity,
      revision: nextRevision,
    });

    const changedMonths = snapshots
      .filter((snap) => previousHashes[snap.month] !== monthHashes[snap.month])
      .map((snap) => ({ month: snap.month, snapshot: snap }));

    const removedMonths = Object.keys(previousHashes).filter((m) => !Object.prototype.hasOwnProperty.call(monthHashes, m));
    const displayNameChanged = sameTarget && state.pushedDisplayName !== ingested.identity.displayName;
    const firstPublish = !sameTarget || previousRevision === 0;

    if (!firstPublish && changedMonths.length === 0 && removedMonths.length === 0 && !displayNameChanged) {
      return {
        ok: true,
        skipped: false,
        pushed: false,
        reason: "up_to_date",
        writtenMonths: [],
      };
    }

    try {
      const published = await store.publishDevice({
        deviceId: ingested.identity.deviceId,
        manifest,
        changedMonths,
        fileShaCache: sameTarget && state.fileShaCache ? state.fileShaCache : {},
      });

      await updateState((prev) => ({
        ...prev,
        pushRevision: nextRevision,
        pushedTarget: {
          repo: config.repo,
          branch: config.branch,
          prefix: config.prefix,
        },
        pushedDisplayName: ingested.identity.displayName,
        pushedMonths: monthHashes,
        fileShaCache: published.fileShaCache,
        lastPushAt: new Date(now()).toISOString(),
        lastPushError: null,
      }));

      return {
        ok: true,
        skipped: false,
        pushed: true,
        revision: nextRevision,
        writtenMonths: published.publishedMonths,
      };
    } catch (error) {
      const safeMessage = sanitizeErrorForUi(error, token);
      await updateState((prev) => ({
        ...prev,
        lastPushAttemptAt: new Date(now()).toISOString(),
        lastPushError: safeMessage,
      }));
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

  async function pullSingleRemoteDevice({ store, deviceId, previousMeta, token }) {
    const deviceCacheDir = path.join(paths.remoteCacheDir, deviceId);
    const cachedManifestFile = path.join(deviceCacheDir, "manifest.json");
    const existingManifestRead = await readJsonStrict(cachedManifestFile);
    const hasCachedManifest = existingManifestRead.status === "ok";
    const attemptIso = new Date(now()).toISOString();

    try {
      const manifestRes = await store.fetchDeviceManifest(deviceId, {
        etag: hasCachedManifest ? previousMeta?.etag || null : null,
      });

      if (manifestRes.status === "not_modified" && hasCachedManifest) {
        return {
          deviceId,
          ok: true,
          notModified: true,
          meta: {
            ...previousMeta,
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
            status: hasCachedManifest ? "stale" : "empty",
            lastAttemptAt: attemptIso,
            lastError: hasCachedManifest ? "Remote manifest not found; preserving cached snapshot." : null,
          },
        };
      }

      const manifest = manifestRes.manifest;
      const cachedMonthHashes = { ...(previousMeta?.monthHashes || {}) };
      const downloadedMonths = [];

      await ensureDir(deviceCacheDir, 0o700);

      for (const [monthKey, monthInfo] of Object.entries(manifest.months || {})) {
        const monthFile = path.join(deviceCacheDir, `${monthKey}.json`);
        let localValid = false;
        if (cachedMonthHashes[monthKey] === monthInfo.sha256) {
          const existingMonth = await readJsonStrict(monthFile);
          if (existingMonth.status === "ok" && computeMonthContentHash(existingMonth.value) === monthInfo.sha256) {
            localValid = true;
          }
        }

        if (!localValid) {
          const fetchedMonth = await store.fetchDeviceMonth(deviceId, monthKey, {
            expectedSha256: monthInfo.sha256,
          });
          if (fetchedMonth.status === "ok") {
            await writeJsonAtomic(monthFile, fetchedMonth.snapshot, { mode: 0o600 });
            cachedMonthHashes[monthKey] = monthInfo.sha256;
            downloadedMonths.push(monthKey);
          }
        }
      }

      await writeJsonAtomic(cachedManifestFile, manifest, { mode: 0o600 });

      return {
        deviceId,
        ok: true,
        downloadedMonths,
        meta: {
          displayName: manifest.displayName || deviceId,
          etag: manifestRes.etag,
          revision: manifest.revision,
          monthHashes: cachedMonthHashes,
          status: "ok",
          lastSyncedAt: attemptIso,
          lastAttemptAt: attemptIso,
          lastError: null,
        },
      };
    } catch (error) {
      const safeMessage = sanitizeErrorForUi(error, token);
      return {
        deviceId,
        ok: false,
        error: safeMessage,
        code: error?.code || "REMOTE_PULL_FAILED",
        meta: {
          ...previousMeta,
          status: hasCachedManifest ? "stale" : "error",
          lastAttemptAt: attemptIso,
          lastError: safeMessage,
        },
      };
    }
  }

  async function runPullRemote() {
    const config = await loadConfig(resolvedDataDir, { defaults });
    const identity = await resolveDeviceIdentity({
      dataDir: resolvedDataDir,
      magpieConfigDir,
      deviceNameOverride: config.deviceName,
      hostname,
      env,
      homeDir,
    });
    const { store, token } = await resolveStore(config);
    if (!store) {
      return { ok: true, skipped: true, reason: "not_configured", devices: {} };
    }

    const state = await readStateStrict(paths.stateFile);
    const previousRemote = state.remoteDevices && typeof state.remoteDevices === "object"
      ? state.remoteDevices
      : {};

    let deviceIds;
    try {
      deviceIds = (await store.listDeviceIds()).filter((id) => id !== identity.deviceId);
    } catch (error) {
      const safeMessage = sanitizeErrorForUi(error, token);
      const attemptIso = new Date(now()).toISOString();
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
        remoteDevices: updated,
        lastPullAttemptAt: attemptIso,
        lastPullError: safeMessage,
      }));
      return {
        ok: false,
        skipped: false,
        code: error?.code || "REMOTE_LIST_FAILED",
        error: safeMessage,
        devices: updated,
      };
    }

    const settled = await runWithConcurrency(deviceIds, REMOTE_PULL_CONCURRENCY, (deviceId) =>
      pullSingleRemoteDevice({
        store,
        deviceId,
        previousMeta: previousRemote[deviceId] || {},
        token,
      }),
    );

    const nextRemoteDevices = { ...previousRemote };
    const perDeviceOutcome = {};
    let hadFailure = false;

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
        }
      }
    }

    const attemptIso = new Date(now()).toISOString();
    await updateState((prev) => ({
      ...prev,
      remoteDevices: nextRemoteDevices,
      lastPullAt: attemptIso,
      lastPullError: hadFailure ? "One or more remote devices failed to refresh." : null,
    }));

    return {
      ok: !hadFailure,
      skipped: false,
      devices: perDeviceOutcome,
    };
  }

  async function loadCachedRemoteDevices(selfDeviceId, remoteMetaMap) {
    let dirNames = [];
    try {
      dirNames = await fs.readdir(paths.remoteCacheDir);
    } catch (error) {
      if (!error || error.code !== "ENOENT") {
        throw error;
      }
    }

    const candidateIds = new Set([
      ...Object.keys(remoteMetaMap || {}),
      ...dirNames.filter((name) => DEVICE_ID_PATTERN.test(name)),
    ]);
    candidateIds.delete(selfDeviceId);

    const remoteDevices = [];
    for (const deviceId of Array.from(candidateIds).sort()) {
      const meta = remoteMetaMap?.[deviceId] || {};
      const deviceDir = path.join(paths.remoteCacheDir, deviceId);
      const manifestRead = await readJsonStrict(path.join(deviceDir, "manifest.json"));

      if (manifestRead.status !== "ok") {
        remoteDevices.push({
          deviceId,
          displayName: meta.displayName || deviceId,
          isLocal: false,
          status: meta.status || (manifestRead.status === "error" ? "error" : "empty"),
          lastSyncedAt: meta.lastSyncedAt || null,
          lastError: meta.lastError || (manifestRead.status === "error" ? "Cached manifest is unreadable." : null),
          months: [],
        });
        continue;
      }

      const manifest = manifestRead.value;
      const monthSnapshots = [];
      let monthReadError = null;

      for (const monthKey of Object.keys(manifest.months || {}).sort()) {
        if (!MONTH_PATTERN.test(monthKey)) {
          continue;
        }
        const monthRead = await readJsonStrict(path.join(deviceDir, `${monthKey}.json`));
        if (monthRead.status === "ok") {
          monthSnapshots.push(monthRead.value);
        } else if (monthRead.status === "error") {
          monthReadError = `Cached month ${monthKey} is unreadable.`;
        }
      }

      remoteDevices.push({
        deviceId,
        displayName: manifest.displayName || meta.displayName || deviceId,
        isLocal: false,
        status: meta.status || (monthReadError ? "stale" : monthSnapshots.length > 0 ? "ok" : "empty"),
        lastSyncedAt: meta.lastSyncedAt || manifest.updatedAt || null,
        lastError: meta.lastError || monthReadError,
        months: monthSnapshots,
      });
    }

    return remoteDevices;
  }

  return {
    dataDir: resolvedDataDir,

    ingestLocal,

    pushLocal(options = {}) {
      if (!pushInFlight) {
        pushInFlight = runPushLocal(options).finally(() => {
          pushInFlight = null;
        });
      }
      return pushInFlight;
    },

    pullRemote() {
      if (!pullInFlight) {
        pullInFlight = runPullRemote().finally(() => {
          pullInFlight = null;
        });
      }
      return pullInFlight;
    },

    /**
     * Trigger a debounced background push without throwing or blocking callers.
     * Returns immediately if a push is already running or within cooldown.
     */
    scheduleDebouncedPush() {
      if (pushInFlight) {
        return null;
      }
      const promise = this.pushLocal({ force: false }).catch(() => ({
        ok: false,
        skipped: false,
        reason: "unexpected_error",
      }));
      return promise;
    },

    async testConnection({ repo, branch, prefix, token } = {}) {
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
          apiBaseUrl,
          fetchImpl,
          pluginVersion,
        });
        return await store.testConnection();
      } catch (error) {
        return {
          ok: false,
          code: error?.code || "CONNECTION_FAILED",
          error: sanitizeErrorForUi(error, effectiveToken),
        };
      }
    },

    async getSummary({ range = "7d", deviceFilter = "all", todayDay } = {}) {
      const config = await loadConfig(resolvedDataDir, { defaults });
      const identity = await resolveDeviceIdentity({
        dataDir: resolvedDataDir,
        magpieConfigDir,
        deviceNameOverride: config.deviceName,
        hostname,
        env,
        homeDir,
      });
      const state = await readStateStrict(paths.stateFile);
      const localBuilt = await buildLocalSnapshots({
        config,
        identity,
        revision: Number.isInteger(state.pushRevision) ? state.pushRevision : 0,
      });

      const localDevice = {
        deviceId: identity.deviceId,
        displayName: identity.displayName,
        isLocal: true,
        status: localSyncStatus.status === "ok"
          ? (localBuilt.snapshots.length > 0 ? "ok" : "empty")
          : localSyncStatus.status,
        lastSyncedAt: localSyncStatus.lastSyncedAt || state.lastLocalSyncAt || null,
        lastError: localSyncStatus.lastError,
        months: localBuilt.snapshots,
      };

      const remoteDevices = await loadCachedRemoteDevices(
        identity.deviceId,
        state.remoteDevices || {},
      );

      const effectiveToday = todayDay || formatLocalDateParts(new Date(now()), timeZone).day;
      const aggregated = aggregateDevices({
        devices: [localDevice, ...remoteDevices],
        range,
        deviceFilter,
        todayDay: effectiveToday,
      });

      return {
        ...aggregated,
        sync: {
          pushEnabled: config.pushEnabled,
          repoConfigured: Boolean(config.repo),
          lastLocalSyncAt: state.lastLocalSyncAt || null,
          lastPushAt: state.lastPushAt || null,
          lastPushError: state.lastPushError || null,
          lastPullAt: state.lastPullAt || null,
          lastPullError: state.lastPullError || null,
        },
      };
    },

    async refresh({ push = true, pull = true, forcePush = true, range = "7d", deviceFilter = "all", todayDay } = {}) {
      const localResult = await ingestLocal();
      const pushResult = push ? await this.pushLocal({ force: forcePush }) : { ok: true, skipped: true };
      const pullResult = pull ? await this.pullRemote() : { ok: true, skipped: true };
      const summary = await this.getSummary({ range, deviceFilter, todayDay });

      return {
        local: {
          ok: localResult.ok,
          error: localResult.error || null,
        },
        push: pushResult,
        pull: pullResult,
        summary,
      };
    },
  };
}

/**
 * Return a process-wide shared SyncEngine keyed by resolved dataDir so
 * index.mjs and hooks.mjs share single-flight and debounce state cleanly.
 */
export function getSharedSyncEngine(options = {}) {
  const dataDir = resolveDataDir({
    inputDirectory: options.inputDirectory || options.dataDir || "",
    optionDataDir: options.optionDataDir || "",
    env: options.env || process.env,
    homeDir: options.homeDir || os.homedir(),
  });

  if (!sharedEngines.has(dataDir)) {
    sharedEngines.set(dataDir, createSyncEngine({ ...options, dataDir }));
  }
  return sharedEngines.get(dataDir);
}

/**
 * Reset process-wide cached engines (for test isolation).
 */
export function resetSharedSyncEngines() {
  sharedEngines.clear();
}
