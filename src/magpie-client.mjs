import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { isValidCalendarMonth, normalizeFeedRow } from "./aggregator.mjs";
import {
  assertContainedPath,
  ensureDir,
  readJsonVerified,
  verifyTrustedAncestors,
  withFileLock,
  writeJsonAtomic,
} from "./atomic-fs.mjs";
import { getConfigPaths, normalizeDeviceName, resolveMagpieConfigDir } from "./config.mjs";

export const DEFAULT_MAGPIE_PORT = 3425;
export const DEVICE_ID_PATTERN = /^[0-9a-f]{8,64}$/;
const MAX_FEED_RESPONSE_BYTES = 32 * 1024 * 1024;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const WILDCARD_HOSTS = new Set(["0.0.0.0", "::", "[::]", "*"]);
const CURSOR_RESET_CODES = new Set([
  "cursor_expired",
  "cursor_reset",
  "cursor_filter_changed",
  "cursor_invalid",
]);

export class MagpieClientError extends Error {
  constructor(code, message, options) {
    super(message, options);
    this.name = "MagpieClientError";
    this.code = code;
  }
}

/**
 * Resolve Magpie's local loopback gateway base URL.
 */
export async function resolveGatewayBaseUrl({
  env = process.env,
  magpieConfigDir,
  homeDir = os.homedir(),
} = {}) {
  const rawAddr = typeof env.MAGPIE_ADDR === "string" ? env.MAGPIE_ADDR.trim() : "";
  if (rawAddr) {
    const withScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(rawAddr)
      ? rawAddr
      : `http://${rawAddr}`;
    let parsed;
    try {
      parsed = new URL(withScheme);
    } catch (error) {
      throw new MagpieClientError("INVALID_GATEWAY_ADDR", `Invalid MAGPIE_ADDR: ${rawAddr}`, { cause: error });
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new MagpieClientError("INVALID_GATEWAY_ADDR", "MAGPIE_ADDR must use http or https.");
    }
    if (WILDCARD_HOSTS.has(parsed.hostname)) {
      parsed.hostname = "127.0.0.1";
    }
    if (!LOOPBACK_HOSTS.has(parsed.hostname)) {
      throw new MagpieClientError("NON_LOOPBACK_GATEWAY", "MAGPIE_ADDR must resolve to a loopback host.");
    }
    return parsed.origin;
  }

  const configDir = magpieConfigDir ? path.resolve(magpieConfigDir) : resolveMagpieConfigDir({ env, homeDir });
  const settingsFile = path.join(configDir, "settings.json");
  const settings = await readJsonVerified(settingsFile, { allowRootOwner: true });

  if (settings.status === "error") {
    throw new MagpieClientError(
      "MAGPIE_SETTINGS_READ_ERROR",
      `Failed to read Magpie settings at ${settingsFile}: ${settings.code}`,
      { cause: settings.error },
    );
  }
  if (settings.status === "ok" && settings.value && typeof settings.value === "object") {
    const port = Number(settings.value.port);
    if (Number.isInteger(port) && port >= 1 && port <= 65535) {
      return `http://127.0.0.1:${port}`;
    }
  }

  return `http://127.0.0.1:${DEFAULT_MAGPIE_PORT}`;
}

async function readPluginStateStrict(stateFile) {
  const result = await readJsonVerified(stateFile);
  if (result.status === "missing") {
    return {};
  }
  if (result.status === "error") {
    throw new MagpieClientError(
      "STATE_READ_ERROR",
      `Failed to read plugin state at ${stateFile}: ${result.code}`,
      { cause: result.error },
    );
  }
  if (result.value === null || typeof result.value !== "object" || Array.isArray(result.value)) {
    throw new MagpieClientError("STATE_INVALID", `Plugin state at ${stateFile} must be a JSON object.`);
  }
  return result.value;
}

/**
 * Resolve this machine's persistent device ID and display name.
 *
 * Reads <magpieConfigDir>/usage-computer.json read-only. If absent or unparseable,
 * reuses any valid persisted fallback ID or generates and persists a stable 32-char
 * lowercase hex ID under <dataDir>/state.json without ever writing to Magpie's config directory.
 */
export async function resolveDeviceIdentity({
  dataDir,
  magpieConfigDir,
  deviceNameOverride = "",
  hostname = os.hostname(),
  env = process.env,
  homeDir = os.homedir(),
  persistFallback = true,
} = {}) {
  if (!dataDir) {
    throw new MagpieClientError("MISSING_DATA_DIR", "dataDir is required to resolve device identity.");
  }

  const configDir = magpieConfigDir ? path.resolve(magpieConfigDir) : resolveMagpieConfigDir({ env, homeDir });
  const computerFile = path.join(configDir, "usage-computer.json");
  const computer = await readJsonVerified(computerFile, { allowRootOwner: true });
  if (computer.status === "error" && computer.code === "INSECURE_PATH") {
    throw new MagpieClientError("INSECURE_PATH", `Unsafe Magpie identity path at ${computerFile}.`, {
      cause: computer.error,
    });
  }

  let deviceId = "";
  let magpieName = "";
  let source = "fallback";

  if (computer.status === "ok" && computer.value && typeof computer.value === "object") {
    const candidateId = typeof computer.value.id === "string" ? computer.value.id.trim().toLowerCase() : "";
    if (DEVICE_ID_PATTERN.test(candidateId)) {
      deviceId = candidateId;
      source = "magpie";
      if (typeof computer.value.name === "string") {
        magpieName = computer.value.name.trim();
      }
    }
  }

  if (!deviceId) {
    const paths = getConfigPaths(dataDir);
    if (!persistFallback) {
      const stateRead = await readJsonVerified(paths.stateFile);
      if (stateRead.status === "error") {
        throw new MagpieClientError(
          stateRead.code === "INSECURE_PATH" ? "INSECURE_PATH" : "STATE_READ_ERROR",
          `Failed to read plugin state at ${paths.stateFile}: ${stateRead.code}`,
          { cause: stateRead.error },
        );
      }
      const existing = typeof stateRead.value?.fallbackDeviceId === "string"
        ? stateRead.value.fallbackDeviceId.trim().toLowerCase()
        : "";
      if (DEVICE_ID_PATTERN.test(existing)) {
        deviceId = existing;
      } else {
        deviceId = null;
        source = "uninitialized";
      }
    } else {
      await withFileLock(paths.syncLockFile, async () => {
        const state = await readPluginStateStrict(paths.stateFile);
        const existing = typeof state.fallbackDeviceId === "string" ? state.fallbackDeviceId.trim().toLowerCase() : "";

        if (DEVICE_ID_PATTERN.test(existing)) {
          deviceId = existing;
        } else {
          deviceId = crypto.randomBytes(16).toString("hex");
          await ensureDir(paths.root, 0o700);
          await writeJsonAtomic(
            paths.stateFile,
            {
              ...state,
              fallbackDeviceId: deviceId,
            },
            { mode: 0o600 },
          );
        }
      });
    }
  }

  const cleanHost = typeof hostname === "string" ? hostname.replace(/\.local$/i, "") : "";
  const displayName =
    normalizeDeviceName(deviceNameOverride) ||
    normalizeDeviceName(magpieName) ||
    normalizeDeviceName(cleanHost) ||
    deviceId ||
    "uninitialized";

  return {
    deviceId,
    displayName,
    source,
  };
}

function parseErrorCodeFromBody(bodyText) {
  if (!bodyText) {
    return "";
  }
  try {
    const parsed = JSON.parse(bodyText);
    if (typeof parsed?.error?.code === "string") {
      return parsed.error.code;
    }
    if (typeof parsed?.code === "string") {
      return parsed.code;
    }
    if (typeof parsed?.error === "string") {
      return parsed.error;
    }
  } catch {
    // Non-JSON error body.
  }
  return "";
}

function shouldResetCursor(status, errorCode) {
  if (status === 410) {
    return true;
  }
  if (status === 400 && (!errorCode || CURSOR_RESET_CODES.has(errorCode))) {
    return true;
  }
  return false;
}

async function readBoundedText(response, maxBytes = MAX_FEED_RESPONSE_BYTES) {
  const contentLength = Number(response.headers?.get?.("content-length") || 0);
  if (contentLength > maxBytes) {
    throw new MagpieClientError("MAGPIE_FEED_TOO_LARGE", `Feed response exceeded ${maxBytes} bytes.`);
  }
  const text = await response.text();
  if (Buffer.byteLength(text, "utf8") > maxBytes) {
    throw new MagpieClientError("MAGPIE_FEED_TOO_LARGE", `Feed response exceeded ${maxBytes} bytes.`);
  }
  return text;
}

/**
 * Pull pages from Magpie's local incremental usage feed:
 * GET /v1/magpie/usage/requests?computer=this&cursor=<cursor>&limit=<limit>
 *
 * Rejects redirects (redirect: "error") so requests can never leave loopback,
 * and returns hasMore: true when a non-reset incremental pull hits maxPages so
 * progress can be checkpointed across runs.
 */
export async function pullLocalUsageFeed({
  baseUrl,
  cursor = "start",
  limit = 500,
  maxPages = 200,
  fetchImpl = globalThis.fetch,
  timeoutMs = 15000,
} = {}) {
  if (!baseUrl) {
    throw new MagpieClientError("MISSING_GATEWAY_URL", "baseUrl is required.");
  }
  if (typeof fetchImpl !== "function") {
    throw new MagpieClientError("MISSING_FETCH", "A fetch implementation is required.");
  }

  const normalizedBase = baseUrl.replace(/\/+$/, "");
  let currentCursor = typeof cursor === "string" && cursor.trim() ? cursor.trim() : "start";
  let resetRequired = false;
  let didReset = false;
  let pagesFetched = 0;
  let events = [];

  while (true) {
    if (pagesFetched >= maxPages) {
      if (resetRequired) {
        throw new MagpieClientError(
          "FEED_PAGE_LIMIT_EXCEEDED",
          `Exceeded maximum feed page count (${maxPages}) during full reset.`,
        );
      }
      return {
        events,
        nextCursor: currentCursor,
        resetRequired,
        pagesFetched,
        hasMore: true,
      };
    }

    const url = `${normalizedBase}/v1/magpie/usage/requests?computer=this&cursor=${encodeURIComponent(currentCursor)}&limit=${encodeURIComponent(String(limit))}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    let response;
    let bodyText;
    try {
      response = await fetchImpl(url, {
        method: "GET",
        headers: { Accept: "application/json" },
        redirect: "error",
        signal: controller.signal,
      });
      bodyText = await readBoundedText(response);
    } catch (error) {
      if (error instanceof MagpieClientError) {
        throw error;
      }
      throw new MagpieClientError(
        error?.name === "AbortError" ? "MAGPIE_FEED_TIMEOUT" : "MAGPIE_FEED_NETWORK_ERROR",
        `Failed to query Magpie usage feed: ${error?.message || String(error)}`,
        { cause: error },
      );
    } finally {
      clearTimeout(timer);
    }

    if (!response.ok) {
      const errorCode = parseErrorCodeFromBody(bodyText);
      if (!didReset && currentCursor !== "start" && shouldResetCursor(response.status, errorCode)) {
        didReset = true;
        resetRequired = true;
        currentCursor = "start";
        pagesFetched = 0;
        events = [];
        continue;
      }
      throw new MagpieClientError(
        "MAGPIE_FEED_HTTP_ERROR",
        `Magpie usage feed returned HTTP ${response.status}${errorCode ? ` (${errorCode})` : ""}.`,
      );
    }

    let payload;
    try {
      payload = JSON.parse(bodyText);
    } catch (error) {
      throw new MagpieClientError("MAGPIE_FEED_PARSE_ERROR", "Magpie usage feed returned invalid JSON.", {
        cause: error,
      });
    }

    if (
      payload === null ||
      typeof payload !== "object" ||
      !Array.isArray(payload.rows) ||
      (payload.deleted !== undefined && !Array.isArray(payload.deleted)) ||
      typeof payload.next_cursor !== "string" ||
      typeof payload.has_more !== "boolean"
    ) {
      throw new MagpieClientError("MAGPIE_FEED_SCHEMA_ERROR", "Magpie usage feed returned an unexpected payload shape.");
    }

    pagesFetched += 1;

    // Interleave page rows and tombstones in seq order when seq is present so a
    // delete followed by a re-insert at a higher seq never loses the newer row.
    const pageEvents = [];
    let order = 0;
    for (const row of payload.rows) {
      pageEvents.push({
        type: "upsert",
        seq: Number.isInteger(row?.seq) ? row.seq : null,
        order: order++,
        row,
      });
    }
    for (const tombstone of payload.deleted || []) {
      pageEvents.push({
        type: "delete",
        seq: Number.isInteger(tombstone?.seq) ? tombstone.seq : null,
        order: order++,
        tombstone,
      });
    }
    pageEvents.sort((a, b) => {
      if (a.seq !== null && b.seq !== null && a.seq !== b.seq) {
        return a.seq - b.seq;
      }
      return a.order - b.order;
    });
    events.push(...pageEvents);

    const nextCursor = payload.next_cursor;
    if (!payload.has_more) {
      return {
        events,
        nextCursor,
        resetRequired,
        pagesFetched,
        hasMore: false,
      };
    }

    if (!nextCursor || nextCursor === currentCursor) {
      throw new MagpieClientError("MAGPIE_FEED_CURSOR_STALLED", "Magpie usage feed cursor did not advance while has_more is true.");
    }
    currentCursor = nextCursor;
  }
}

function resolveContainedMonthFile(localMonthsDir, month) {
  if (!isValidCalendarMonth(month)) {
    throw new MagpieClientError("INVALID_MONTH_KEY", `Invalid ledger month key: ${String(month)}`);
  }
  return assertContainedPath(localMonthsDir, path.join(localMonthsDir, `${month}.json`));
}

async function readLocalMonthRows(localMonthsDir, month) {
  const monthFile = resolveContainedMonthFile(localMonthsDir, month);
  const result = await readJsonVerified(monthFile);
  if (result.status === "missing") {
    return Object.create(null);
  }
  if (result.status === "error") {
    throw new MagpieClientError(
      "LOCAL_LEDGER_READ_ERROR",
      `Failed to read local monthly ledger at ${monthFile}: ${result.code}`,
      { cause: result.error },
    );
  }
  if (
    result.value === null ||
    typeof result.value !== "object" ||
    result.value.rows === null ||
    typeof result.value.rows !== "object" ||
    Array.isArray(result.value.rows)
  ) {
    throw new MagpieClientError("LOCAL_LEDGER_INVALID", `Local monthly ledger at ${monthFile} has an invalid structure.`);
  }
  const out = Object.create(null);
  for (const key of Object.keys(result.value.rows)) {
    Object.defineProperty(out, key, {
      value: result.value.rows[key],
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  return out;
}

async function rebuildRowIndexFromMonths(localMonthsDir, months) {
  const rebuilt = Object.create(null);
  for (const month of months) {
    const rows = await readLocalMonthRows(localMonthsDir, month);
    for (const id of Object.keys(rows)) {
      Object.defineProperty(rebuilt, id, {
        value: month,
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }
  }
  return rebuilt;
}

async function readRowIndex(indexFile, { localMonthsDir, existingMonths, cursorStarted }) {
  const result = await readJsonVerified(indexFile);
  if (result.status === "missing") {
    // If local months exist while index was lost, rebuild the index from ledger
    // files rather than silently disabling tombstone deletions.
    if (cursorStarted && existingMonths.length > 0) {
      return rebuildRowIndexFromMonths(localMonthsDir, existingMonths);
    }
    return Object.create(null);
  }
  if (result.status === "error") {
    throw new MagpieClientError(
      "ROW_INDEX_READ_ERROR",
      `Failed to read local row index at ${indexFile}: ${result.code}`,
      { cause: result.error },
    );
  }
  if (result.value === null || typeof result.value !== "object" || Array.isArray(result.value)) {
    throw new MagpieClientError("ROW_INDEX_INVALID", `Local row index at ${indexFile} must be a JSON object.`);
  }

  const out = Object.create(null);
  for (const id of Object.keys(result.value)) {
    const month = result.value[id];
    if (!isValidCalendarMonth(month)) {
      throw new MagpieClientError("ROW_INDEX_INVALID", `Invalid month "${String(month)}" in row index for ${id}.`);
    }
    Object.defineProperty(out, id, {
      value: month,
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  return out;
}

/**
 * Load all persisted normalized local rows for a specific YYYY-MM month.
 */
export async function loadLocalMonthRows(dataDir, month) {
  const { localMonthsDir } = getConfigPaths(dataDir);
  const rowsById = await readLocalMonthRows(localMonthsDir, month);
  return Object.values(rowsById);
}

/**
 * List all locally stored YYYY-MM month keys in ascending order.
 */
export async function listLocalMonths(dataDir) {
  const { localMonthsDir } = getConfigPaths(dataDir);
  await verifyTrustedAncestors(localMonthsDir);
  let entries;
  try {
    entries = await fs.readdir(localMonthsDir);
  } catch (error) {
    if (error && error.code === "ENOENT") {
      return [];
    }
    throw error;
  }

  return entries
    .filter((name) => /^\d{4}-\d{2}\.json$/.test(name) && isValidCalendarMonth(name.slice(0, 7)))
    .map((name) => name.slice(0, 7))
    .sort();
}

/**
 * Incrementally sync Magpie's local usage feed into partitioned JSON monthly
 * ledgers under <dataDir>/local-months/<YYYY-MM>.json, serialized across
 * processes via <dataDir>/.sync.lock.
 */
export async function syncLocalLedger({
  dataDir,
  baseUrl,
  fetchImpl = globalThis.fetch,
  limit = 500,
  maxPages = 200,
  timeoutMs = 15000,
  timeZone,
  verifyStorage,
} = {}) {
  if (!dataDir) {
    throw new MagpieClientError("MISSING_DATA_DIR", "dataDir is required.");
  }

  const paths = getConfigPaths(dataDir);
  await verifyTrustedAncestors(paths.localMonthsDir);

  return withFileLock(paths.syncLockFile, async () => {
    const state = await readPluginStateStrict(paths.stateFile);
    const startCursor = typeof state.feedCursor === "string" && state.feedCursor.trim()
      ? state.feedCursor.trim()
      : "start";

    const feed = await pullLocalUsageFeed({
      baseUrl,
      cursor: startCursor,
      limit,
      maxPages,
      fetchImpl,
      timeoutMs,
    });

    const existingMonths = await listLocalMonths(dataDir);
    const rowIndex = feed.resetRequired
      ? Object.create(null)
      : await readRowIndex(paths.localRowIndexFile, {
          localMonthsDir: paths.localMonthsDir,
          existingMonths,
          cursorStarted: startCursor !== "start",
        });

    const loadedMonths = new Map();
    const dirtyMonths = new Set();

    if (feed.resetRequired) {
      for (const month of existingMonths) {
        loadedMonths.set(month, Object.create(null));
        dirtyMonths.add(month);
      }
    }

    async function getMonthMap(month) {
      if (!loadedMonths.has(month)) {
        loadedMonths.set(month, await readLocalMonthRows(paths.localMonthsDir, month));
      }
      return loadedMonths.get(month);
    }

    let rowsIngested = 0;
    let rowsDeleted = 0;

    for (const event of feed.events) {
      if (event.type === "upsert") {
        const normalized = normalizeFeedRow(event.row, { timeZone });
        const previousMonth = Object.prototype.hasOwnProperty.call(rowIndex, normalized.id)
          ? rowIndex[normalized.id]
          : null;
        if (previousMonth && previousMonth !== normalized.month) {
          const oldMap = await getMonthMap(previousMonth);
          if (Object.prototype.hasOwnProperty.call(oldMap, normalized.id)) {
            delete oldMap[normalized.id];
            dirtyMonths.add(previousMonth);
          }
        }

        const monthMap = await getMonthMap(normalized.month);
        Object.defineProperty(monthMap, normalized.id, {
          value: normalized,
          enumerable: true,
          configurable: true,
          writable: true,
        });
        Object.defineProperty(rowIndex, normalized.id, {
          value: normalized.month,
          enumerable: true,
          configurable: true,
          writable: true,
        });
        dirtyMonths.add(normalized.month);
        rowsIngested += 1;
      } else if (event.type === "delete") {
        const id = typeof event.tombstone?.id === "string" ? event.tombstone.id.trim() : "";
        if (!id) {
          continue;
        }
        const targetMonth = Object.prototype.hasOwnProperty.call(rowIndex, id) ? rowIndex[id] : null;
        if (targetMonth) {
          const monthMap = await getMonthMap(targetMonth);
          if (Object.prototype.hasOwnProperty.call(monthMap, id)) {
            delete monthMap[id];
            dirtyMonths.add(targetMonth);
            rowsDeleted += 1;
          }
          delete rowIndex[id];
        }
      }
    }

    await verifyStorage?.();
    await verifyTrustedAncestors(paths.localMonthsDir);
    await ensureDir(paths.localMonthsDir, 0o700);

    const sortedDirtyMonths = Array.from(dirtyMonths).sort();
    const monthsToDelete = [];

    // Write all populated months first before removing empty/obsolete months so
    // an interrupted 410 rebuild never leaves populated data deleted early.
    for (const month of sortedDirtyMonths) {
      const monthFile = resolveContainedMonthFile(paths.localMonthsDir, month);
      const rowsMap = loadedMonths.get(month) || Object.create(null);
      if (Object.keys(rowsMap).length === 0) {
        monthsToDelete.push(monthFile);
      } else {
        await writeJsonAtomic(
          monthFile,
          {
            schemaVersion: 1,
            month,
            rows: rowsMap,
          },
          { mode: 0o600 },
        );
      }
    }

    for (const monthFile of monthsToDelete) {
      try {
        await fs.unlink(monthFile);
      } catch (error) {
        if (!error || error.code !== "ENOENT") {
          throw error;
        }
      }
    }

    await writeJsonAtomic(paths.localRowIndexFile, rowIndex, { mode: 0o600, pretty: false });

    const nextState = {
      ...state,
      feedCursor: feed.nextCursor,
      lastLocalSyncAt: new Date().toISOString(),
    };
    await writeJsonAtomic(paths.stateFile, nextState, { mode: 0o600 });

    return {
      resetRequired: feed.resetRequired,
      rowsIngested,
      rowsDeleted,
      dirtyMonths: sortedDirtyMonths,
      nextCursor: feed.nextCursor,
      pagesFetched: feed.pagesFetched,
      hasMore: feed.hasMore,
    };
  });
}
