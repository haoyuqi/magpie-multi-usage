import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ensureDir, readJsonStrict, writeJsonAtomic } from "./atomic-fs.mjs";
import { getConfigPaths, normalizeDeviceName, resolveMagpieConfigDir } from "./config.mjs";
import { normalizeFeedRow } from "./aggregator.mjs";

export const DEFAULT_MAGPIE_PORT = 3425;
export const DEVICE_ID_PATTERN = /^[0-9a-f]{8,64}$/;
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
 *
 * Precedence:
 * 1. env.MAGPIE_ADDR (wildcard bind host rewritten to 127.0.0.1; non-loopback rejected)
 * 2. <magpieConfigDir>/settings.json port (strictly read-only)
 * 3. http://127.0.0.1:3425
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
  const settings = await readJsonStrict(settingsFile);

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
  const result = await readJsonStrict(stateFile);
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
 * generates and persists a stable 16-char lowercase hex ID under <dataDir>/state.json
 * without ever writing to Magpie's config directory.
 */
export async function resolveDeviceIdentity({
  dataDir,
  magpieConfigDir,
  deviceNameOverride = "",
  hostname = os.hostname(),
  env = process.env,
  homeDir = os.homedir(),
} = {}) {
  if (!dataDir) {
    throw new MagpieClientError("MISSING_DATA_DIR", "dataDir is required to resolve device identity.");
  }

  const configDir = magpieConfigDir ? path.resolve(magpieConfigDir) : resolveMagpieConfigDir({ env, homeDir });
  const computerFile = path.join(configDir, "usage-computer.json");
  const computer = await readJsonStrict(computerFile);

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
    const { root, stateFile } = getConfigPaths(dataDir);
    const state = await readPluginStateStrict(stateFile);
    const existing = typeof state.fallbackDeviceId === "string" ? state.fallbackDeviceId.trim().toLowerCase() : "";

    if (DEVICE_ID_PATTERN.test(existing)) {
      deviceId = existing;
    } else {
      deviceId = crypto.randomBytes(8).toString("hex");
      await ensureDir(root, 0o700);
      await writeJsonAtomic(
        stateFile,
        {
          ...state,
          fallbackDeviceId: deviceId,
        },
        { mode: 0o600 },
      );
    }
  }

  const cleanHost = typeof hostname === "string" ? hostname.replace(/\.local$/i, "") : "";
  const displayName =
    normalizeDeviceName(deviceNameOverride) ||
    normalizeDeviceName(magpieName) ||
    normalizeDeviceName(cleanHost) ||
    deviceId;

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

/**
 * Pull pages from Magpie's local incremental usage feed:
 * GET /v1/magpie/usage/requests?computer=this&cursor=<cursor>&limit=<limit>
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
  let rows = [];
  let deleted = [];

  while (true) {
    if (pagesFetched >= maxPages) {
      throw new MagpieClientError(
        "FEED_PAGE_LIMIT_EXCEEDED",
        `Exceeded maximum feed page count (${maxPages}).`,
      );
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
        signal: controller.signal,
      });
      bodyText = await response.text();
    } catch (error) {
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
        rows = [];
        deleted = [];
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
    rows.push(...payload.rows);
    if (Array.isArray(payload.deleted)) {
      deleted.push(...payload.deleted);
    }

    const nextCursor = payload.next_cursor;
    if (!payload.has_more) {
      return {
        rows,
        deleted,
        nextCursor,
        resetRequired,
        pagesFetched,
      };
    }

    if (!nextCursor || nextCursor === currentCursor) {
      throw new MagpieClientError("MAGPIE_FEED_CURSOR_STALLED", "Magpie usage feed cursor did not advance while has_more is true.");
    }
    currentCursor = nextCursor;
  }
}

async function readLocalMonthRows(monthFile) {
  const result = await readJsonStrict(monthFile);
  if (result.status === "missing") {
    return {};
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
  return { ...result.value.rows };
}

async function readRowIndex(indexFile) {
  const result = await readJsonStrict(indexFile);
  if (result.status === "missing") {
    return {};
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
  return { ...result.value };
}

/**
 * Load all persisted normalized local rows for a specific YYYY-MM month.
 */
export async function loadLocalMonthRows(dataDir, month) {
  const { localMonthsDir } = getConfigPaths(dataDir);
  const monthFile = path.join(localMonthsDir, `${month}.json`);
  const rowsById = await readLocalMonthRows(monthFile);
  return Object.values(rowsById);
}

/**
 * List all locally stored YYYY-MM month keys in ascending order.
 */
export async function listLocalMonths(dataDir) {
  const { localMonthsDir } = getConfigPaths(dataDir);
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
    .filter((name) => /^\d{4}-\d{2}\.json$/.test(name))
    .map((name) => name.slice(0, 7))
    .sort();
}

/**
 * Incrementally sync Magpie's local usage feed into partitioned JSON monthly
 * ledgers under <dataDir>/local-months/<YYYY-MM>.json.
 */
export async function syncLocalLedger({
  dataDir,
  baseUrl,
  fetchImpl = globalThis.fetch,
  limit = 500,
  maxPages = 200,
  timeoutMs = 15000,
  timeZone,
} = {}) {
  if (!dataDir) {
    throw new MagpieClientError("MISSING_DATA_DIR", "dataDir is required.");
  }

  const paths = getConfigPaths(dataDir);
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
  let rowIndex = feed.resetRequired ? {} : await readRowIndex(paths.localRowIndexFile);
  const loadedMonths = new Map();
  const dirtyMonths = new Set();

  if (feed.resetRequired) {
    for (const month of existingMonths) {
      loadedMonths.set(month, {});
      dirtyMonths.add(month);
    }
  }

  async function getMonthMap(month) {
    if (!loadedMonths.has(month)) {
      const monthFile = path.join(paths.localMonthsDir, `${month}.json`);
      loadedMonths.set(month, await readLocalMonthRows(monthFile));
    }
    return loadedMonths.get(month);
  }

  let rowsIngested = 0;
  for (const rawRow of feed.rows) {
    const normalized = normalizeFeedRow(rawRow, { timeZone });
    const previousMonth = rowIndex[normalized.id];
    if (previousMonth && previousMonth !== normalized.month) {
      const oldMap = await getMonthMap(previousMonth);
      if (Object.prototype.hasOwnProperty.call(oldMap, normalized.id)) {
        delete oldMap[normalized.id];
        dirtyMonths.add(previousMonth);
      }
    }

    const monthMap = await getMonthMap(normalized.month);
    monthMap[normalized.id] = normalized;
    rowIndex[normalized.id] = normalized.month;
    dirtyMonths.add(normalized.month);
    rowsIngested += 1;
  }

  let rowsDeleted = 0;
  for (const tombstone of feed.deleted) {
    const id = typeof tombstone?.id === "string" ? tombstone.id.trim() : "";
    if (!id) {
      continue;
    }
    const targetMonth = rowIndex[id];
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

  await ensureDir(paths.localMonthsDir, 0o700);

  const sortedDirtyMonths = Array.from(dirtyMonths).sort();
  for (const month of sortedDirtyMonths) {
    const monthFile = path.join(paths.localMonthsDir, `${month}.json`);
    const rowsMap = loadedMonths.get(month) || {};
    if (Object.keys(rowsMap).length === 0) {
      try {
        await fs.unlink(monthFile);
      } catch (error) {
        if (!error || error.code !== "ENOENT") {
          throw error;
        }
      }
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
  };
}
