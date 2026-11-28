import { sha256CanonicalJson } from "./atomic-fs.mjs";

export const SCHEMA_VERSION = 1;
const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const MONTH_PATTERN = /^\d{4}-\d{2}$/;

export class AggregatorError extends Error {
  constructor(code, message, options) {
    super(message, options);
    this.name = "AggregatorError";
    this.code = code;
  }
}

function roundCost(value) {
  return Math.round(value * 1e8) / 1e8;
}

function assertNonNegativeNumber(value, fieldName, fallback = 0) {
  if (value === undefined || value === null || value === "") {
    return fallback;
  }
  const num = Number(value);
  if (!Number.isFinite(num) || num < 0) {
    throw new AggregatorError("INVALID_METRIC", `${fieldName} must be a non-negative finite number.`);
  }
  return num;
}

function normalizeLabel(value, fallback = "unknown") {
  if (typeof value !== "string") {
    return fallback;
  }
  const trimmed = value.trim();
  return trimmed || fallback;
}

function formatModelKey(provider, model) {
  const cleanProvider = typeof provider === "string" ? provider.trim() : "";
  const cleanModel = typeof model === "string" ? model.trim() : "";
  if (!cleanModel) {
    return cleanProvider ? `${cleanProvider}/unknown` : "unknown";
  }
  if (!cleanProvider) {
    return cleanModel;
  }
  if (cleanModel.startsWith(`${cleanProvider}/`)) {
    return cleanModel;
  }
  return `${cleanProvider}/${cleanModel}`;
}

/**
 * Format an ISO timestamp (or Date / epoch ms) into local YYYY-MM-DD and YYYY-MM.
 */
export function formatLocalDateParts(timestamp, timeZone) {
  const date = timestamp instanceof Date ? timestamp : new Date(timestamp);
  if (Number.isNaN(date.getTime())) {
    throw new AggregatorError("INVALID_TIMESTAMP", `Invalid timestamp: ${String(timestamp)}`);
  }

  const formatter = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  const parts = formatter.formatToParts(date);
  const year = parts.find((p) => p.type === "year")?.value;
  const month = parts.find((p) => p.type === "month")?.value;
  const day = parts.find((p) => p.type === "day")?.value;

  if (!year || !month || !day) {
    throw new AggregatorError("INVALID_TIMESTAMP", `Unable to format date parts for ${date.toISOString()}`);
  }

  return {
    iso: date.toISOString(),
    day: `${year}-${month}-${day}`,
    month: `${year}-${month}`,
  };
}

/**
 * Normalize a raw Magpie feed row into a strictly non-sensitive ledger record.
 * Strips all unapproved fields so prompts, responses, or account details are never stored.
 */
export function normalizeFeedRow(rawRow, { timeZone } = {}) {
  if (rawRow === null || typeof rawRow !== "object" || Array.isArray(rawRow)) {
    throw new AggregatorError("INVALID_ROW", "Feed row must be an object.");
  }

  const id = typeof rawRow.id === "string" ? rawRow.id.trim() : "";
  if (!id) {
    throw new AggregatorError("INVALID_ROW", "Feed row must include a non-empty string id.");
  }

  const rawTime = rawRow.t ?? rawRow.time ?? rawRow.timestamp;
  if (rawTime === undefined || rawTime === null || rawTime === "") {
    throw new AggregatorError("INVALID_ROW", `Feed row ${id} is missing timestamp t.`);
  }
  const dateParts = formatLocalDateParts(rawTime, timeZone);

  const day = typeof rawRow.day === "string" && DAY_PATTERN.test(rawRow.day)
    ? rawRow.day
    : dateParts.day;
  const month = typeof rawRow.month === "string" && MONTH_PATTERN.test(rawRow.month)
    ? rawRow.month
    : day.slice(0, 7);

  const input = assertNonNegativeNumber(rawRow.in ?? rawRow.input, "in");
  const output = assertNonNegativeNumber(rawRow.out ?? rawRow.output, "out");
  const cacheRead = assertNonNegativeNumber(rawRow.cache_read ?? rawRow.cacheRead, "cache_read");
  const cacheWrite = assertNonNegativeNumber(rawRow.cache_write ?? rawRow.cacheWrite, "cache_write");
  const cost = roundCost(assertNonNegativeNumber(rawRow.cost, "cost"));

  const statusRaw = rawRow.status === undefined || rawRow.status === null ? 200 : Number(rawRow.status);
  if (!Number.isInteger(statusRaw) || statusRaw < 0) {
    throw new AggregatorError("INVALID_ROW", `Feed row ${id} has an invalid status.`);
  }

  return {
    id,
    t: dateParts.iso,
    day,
    month,
    agent: normalizeLabel(rawRow.agent, "unknown"),
    provider: normalizeLabel(rawRow.provider, "unknown"),
    model: normalizeLabel(rawRow.model, "unknown"),
    in: input,
    out: output,
    cacheRead,
    cacheWrite,
    cost,
    status: statusRaw,
    canceled: Boolean(rawRow.canceled),
    via: typeof rawRow.via === "string" ? rawRow.via.trim() : "",
  };
}

/**
 * Matches Magpie's error counting rule:
 * failed if not canceled and (status >= 400 or status === 0).
 */
export function isErrorRow(row) {
  return !row.canceled && (row.status >= 400 || row.status === 0);
}

function createEmptyBucket() {
  return {
    calls: 0,
    errors: 0,
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    cost: 0,
  };
}

function createEmptyDayBucket() {
  return {
    calls: 0,
    errors: 0,
    excludedForwarded: 0,
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    cost: 0,
    byModel: {},
    byAgent: {},
    byProvider: {},
  };
}

function addMetrics(target, delta) {
  target.calls += delta.calls;
  target.errors += delta.errors;
  target.input += delta.input;
  target.output += delta.output;
  target.cacheRead += delta.cacheRead;
  target.cacheWrite += delta.cacheWrite;
  target.cost = roundCost(target.cost + delta.cost);
}

function addRowToBreakdown(map, key, row, errored) {
  if (!Object.prototype.hasOwnProperty.call(map, key)) {
    map[key] = createEmptyBucket();
  }
  addMetrics(map[key], {
    calls: 1,
    errors: errored ? 1 : 0,
    input: row.in,
    output: row.out,
    cacheRead: row.cacheRead,
    cacheWrite: row.cacheWrite,
    cost: row.cost,
  });
}

/**
 * Compute stable content SHA-256 for a monthly snapshot, excluding volatile
 * metadata (revision, updatedAt) so unchanged months trigger zero writes.
 */
export function computeMonthContentHash(snapshot) {
  return sha256CanonicalJson({
    schemaVersion: snapshot.schemaVersion,
    deviceId: snapshot.deviceId,
    month: snapshot.month,
    days: snapshot.days,
  });
}

/**
 * Build a schemaVersion 1 monthly aggregate snapshot (<YYYY-MM>.json) from
 * normalized local rows.
 */
export function buildMonthlySnapshot({
  deviceId,
  month,
  rows = [],
  revision = 1,
  updatedAt = new Date().toISOString(),
  filterForwarded = true,
}) {
  if (!deviceId || typeof deviceId !== "string") {
    throw new AggregatorError("INVALID_DEVICE_ID", "deviceId is required.");
  }
  if (!MONTH_PATTERN.test(month)) {
    throw new AggregatorError("INVALID_MONTH", `Invalid month format: ${month}`);
  }

  const days = {};
  for (const row of rows) {
    if (row.month !== month) {
      continue;
    }
    if (!Object.prototype.hasOwnProperty.call(days, row.day)) {
      days[row.day] = createEmptyDayBucket();
    }
    const dayBucket = days[row.day];

    if (filterForwarded && row.via !== "") {
      dayBucket.excludedForwarded += 1;
      continue;
    }

    const errored = isErrorRow(row);
    addMetrics(dayBucket, {
      calls: 1,
      errors: errored ? 1 : 0,
      input: row.in,
      output: row.out,
      cacheRead: row.cacheRead,
      cacheWrite: row.cacheWrite,
      cost: row.cost,
    });

    addRowToBreakdown(dayBucket.byModel, formatModelKey(row.provider, row.model), row, errored);
    addRowToBreakdown(dayBucket.byAgent, row.agent || "unknown", row, errored);
    addRowToBreakdown(dayBucket.byProvider, row.provider || "unknown", row, errored);
  }

  const sortedDays = {};
  for (const dayKey of Object.keys(days).sort()) {
    const bucket = days[dayKey];
    const sortMap = (m) => Object.fromEntries(Object.keys(m).sort().map((k) => [k, m[k]]));
    sortedDays[dayKey] = {
      ...bucket,
      byModel: sortMap(bucket.byModel),
      byAgent: sortMap(bucket.byAgent),
      byProvider: sortMap(bucket.byProvider),
    };
  }

  const snapshot = {
    schemaVersion: SCHEMA_VERSION,
    deviceId,
    month,
    revision,
    updatedAt,
    days: sortedDays,
  };

  return {
    snapshot,
    sha256: computeMonthContentHash(snapshot),
  };
}

/**
 * Build a schemaVersion 1 device manifest (manifest.json) from monthly snapshots.
 */
export function buildDeviceManifest({
  deviceId,
  displayName,
  platform = process.platform,
  pluginVersion = "0.1.0",
  revision = 1,
  updatedAt = new Date().toISOString(),
  snapshots = [],
}) {
  if (!deviceId || typeof deviceId !== "string") {
    throw new AggregatorError("INVALID_DEVICE_ID", "deviceId is required.");
  }

  const months = {};
  let firstDay = null;
  let lastDay = null;

  const sortedSnapshots = [...snapshots].sort((a, b) => a.month.localeCompare(b.month));
  for (const snap of sortedSnapshots) {
    const dayKeys = Object.keys(snap.days || {}).sort();
    if (dayKeys.length === 0) {
      continue;
    }
    let calls = 0;
    for (const dayKey of dayKeys) {
      calls += snap.days[dayKey].calls || 0;
      if (firstDay === null || dayKey < firstDay) {
        firstDay = dayKey;
      }
      if (lastDay === null || dayKey > lastDay) {
        lastDay = dayKey;
      }
    }
    months[snap.month] = {
      sha256: computeMonthContentHash(snap),
      days: dayKeys.length,
      calls,
    };
  }

  return {
    schemaVersion: SCHEMA_VERSION,
    deviceId,
    displayName: displayName || deviceId,
    platform,
    pluginVersion,
    revision,
    updatedAt,
    coverage: {
      firstDay,
      lastDay,
    },
    months,
  };
}

function shiftCalendarDay(dayString, offsetDays) {
  if (!DAY_PATTERN.test(dayString)) {
    throw new AggregatorError("INVALID_DAY", `Invalid YYYY-MM-DD date: ${dayString}`);
  }
  const [y, m, d] = dayString.split("-").map(Number);
  const utcDate = new Date(Date.UTC(y, m - 1, d + offsetDays));
  const yy = String(utcDate.getUTCFullYear()).padStart(4, "0");
  const mm = String(utcDate.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(utcDate.getUTCDate()).padStart(2, "0");
  return `${yy}-${mm}-${dd}`;
}

/**
 * Resolve inclusive YYYY-MM-DD bounds for supported dashboard ranges.
 */
export function getDateRangeBounds(range, todayDay) {
  if (range === "all") {
    return { startDay: null, endDay: null };
  }
  if (!DAY_PATTERN.test(todayDay)) {
    throw new AggregatorError("INVALID_DAY", `todayDay must be YYYY-MM-DD, got: ${todayDay}`);
  }
  if (range === "today") {
    return { startDay: todayDay, endDay: todayDay };
  }
  if (range === "7d") {
    return { startDay: shiftCalendarDay(todayDay, -6), endDay: todayDay };
  }
  if (range === "30d") {
    return { startDay: shiftCalendarDay(todayDay, -29), endDay: todayDay };
  }
  throw new AggregatorError("INVALID_RANGE", `Unsupported range: ${range}`);
}

function computeTotalTokens(metrics) {
  return metrics.input + metrics.output + metrics.cacheRead + metrics.cacheWrite;
}

function computeCacheHitRatio(metrics) {
  const denom = metrics.input + metrics.cacheRead;
  if (denom <= 0) {
    return 0;
  }
  return Math.round((metrics.cacheRead / denom) * 10000) / 10000;
}

function mergeBreakdownMap(targetMap, sourceMap) {
  if (!sourceMap || typeof sourceMap !== "object") {
    return;
  }
  for (const [key, bucket] of Object.entries(sourceMap)) {
    if (!Object.prototype.hasOwnProperty.call(targetMap, key)) {
      targetMap[key] = createEmptyBucket();
    }
    addMetrics(targetMap[key], {
      calls: bucket.calls || 0,
      errors: bucket.errors || 0,
      input: bucket.input || 0,
      output: bucket.output || 0,
      cacheRead: bucket.cacheRead || 0,
      cacheWrite: bucket.cacheWrite || 0,
      cost: bucket.cost || 0,
    });
  }
}

function sortBreakdownEntries(map) {
  return Object.entries(map)
    .map(([name, metrics]) => ({
      name,
      ...metrics,
      totalTokens: computeTotalTokens(metrics),
    }))
    .sort((a, b) => b.totalTokens - a.totalTokens || b.cost - a.cost || a.name.localeCompare(b.name));
}

/**
 * Aggregate local and cached remote device snapshots across a date range and
 * optional device filter.
 *
 * Guarantees:
 * - totalTokens = input + output + cacheRead + cacheWrite (no double-counting).
 * - Combined totals equal the exact sum of included devices.
 * - Stale/errored devices preserve their last-good cached data while surfacing status.
 */
export function aggregateDevices({
  devices = [],
  range = "7d",
  deviceFilter = "all",
  todayDay = formatLocalDateParts(new Date()).day,
} = {}) {
  const bounds = getDateRangeBounds(range, todayDay);

  const combinedTotals = {
    ...createEmptyBucket(),
    excludedForwarded: 0,
  };
  const dailyMap = {};
  const modelMap = {};
  const agentMap = {};
  const providerMap = {};
  const deviceSummaries = [];

  for (const device of devices) {
    const deviceTotals = {
      ...createEmptyBucket(),
      excludedForwarded: 0,
    };
    let coverageFirstDay = null;
    let coverageLastDay = null;

    const included = deviceFilter === "all" || deviceFilter === device.deviceId;

    for (const snapshot of device.months || []) {
      const days = snapshot?.days || {};
      for (const [dayKey, dayBucket] of Object.entries(days)) {
        if (!DAY_PATTERN.test(dayKey)) {
          continue;
        }
        if (coverageFirstDay === null || dayKey < coverageFirstDay) {
          coverageFirstDay = dayKey;
        }
        if (coverageLastDay === null || dayKey > coverageLastDay) {
          coverageLastDay = dayKey;
        }

        if (bounds.startDay && dayKey < bounds.startDay) {
          continue;
        }
        if (bounds.endDay && dayKey > bounds.endDay) {
          continue;
        }

        const delta = {
          calls: dayBucket.calls || 0,
          errors: dayBucket.errors || 0,
          input: dayBucket.input || 0,
          output: dayBucket.output || 0,
          cacheRead: dayBucket.cacheRead || 0,
          cacheWrite: dayBucket.cacheWrite || 0,
          cost: dayBucket.cost || 0,
        };
        const excluded = dayBucket.excludedForwarded || 0;

        addMetrics(deviceTotals, delta);
        deviceTotals.excludedForwarded += excluded;

        if (included) {
          addMetrics(combinedTotals, delta);
          combinedTotals.excludedForwarded += excluded;

          if (!Object.prototype.hasOwnProperty.call(dailyMap, dayKey)) {
            dailyMap[dayKey] = { ...createEmptyBucket(), excludedForwarded: 0 };
          }
          addMetrics(dailyMap[dayKey], delta);
          dailyMap[dayKey].excludedForwarded += excluded;

          mergeBreakdownMap(modelMap, dayBucket.byModel);
          mergeBreakdownMap(agentMap, dayBucket.byAgent);
          mergeBreakdownMap(providerMap, dayBucket.byProvider);
        }
      }
    }

    deviceSummaries.push({
      deviceId: device.deviceId,
      displayName: device.displayName || device.deviceId,
      isLocal: Boolean(device.isLocal),
      status: device.status || (coverageFirstDay ? "ok" : "empty"),
      lastSyncedAt: device.lastSyncedAt || null,
      lastError: device.lastError || null,
      coverage: {
        firstDay: coverageFirstDay,
        lastDay: coverageLastDay,
      },
      totals: {
        ...deviceTotals,
        totalTokens: computeTotalTokens(deviceTotals),
        cacheHitRatio: computeCacheHitRatio(deviceTotals),
      },
    });
  }

  deviceSummaries.sort((a, b) => {
    if (a.isLocal !== b.isLocal) {
      return a.isLocal ? -1 : 1;
    }
    return b.totals.totalTokens - a.totals.totalTokens || a.displayName.localeCompare(b.displayName);
  });

  const daily = Object.keys(dailyMap)
    .sort()
    .map((day) => ({
      day,
      ...dailyMap[day],
      totalTokens: computeTotalTokens(dailyMap[day]),
    }));

  return {
    range,
    deviceFilter,
    bounds,
    totals: {
      ...combinedTotals,
      totalTokens: computeTotalTokens(combinedTotals),
      cacheHitRatio: computeCacheHitRatio(combinedTotals),
    },
    devices: deviceSummaries,
    daily,
    topModels: sortBreakdownEntries(modelMap),
    topAgents: sortBreakdownEntries(agentMap),
    topProviders: sortBreakdownEntries(providerMap),
  };
}
