import { sha256CanonicalJson } from "./atomic-fs.mjs";
import { PLUGIN_VERSION } from "./version.mjs";

export const SCHEMA_VERSION = 1;
const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const MONTH_PATTERN = /^\d{4}-\d{2}$/;
const UTC_HOUR_PATTERN = /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3])$/;
const UTC_ISO_Z_PATTERN = /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):\d{2}:\d{2}(?:\.\d+)?Z$/;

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

function defineProp(target, key, value) {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    configurable: true,
    writable: true,
  });
}

function sortNullMap(map) {
  const out = Object.create(null);
  for (const key of Object.keys(map).sort()) {
    defineProp(out, key, map[key]);
  }
  return out;
}

const DAYS_IN_MONTH = [0, 31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
const VALID_UTC_HOUR_DAY_CACHE = new Set();
const MAX_VALID_DAY_CACHE = 4096;

function isValidYmdNumbers(y, m, d) {
  if (m < 1 || m > 12 || d < 1) {
    return false;
  }
  const maxDay = m === 2 && ((y % 4 === 0 && y % 100 !== 0) || y % 400 === 0) ? 29 : DAYS_IN_MONTH[m];
  return d <= maxDay;
}

/**
 * Verify that a YYYY-MM-DD string represents an actual Gregorian calendar date.
 */
export function isValidCalendarDay(dayString) {
  if (typeof dayString !== "string" || !DAY_PATTERN.test(dayString)) {
    return false;
  }
  const [y, m, d] = dayString.split("-").map(Number);
  if (m < 1 || m > 12 || d < 1 || d > 31) {
    return false;
  }
  const dt = new Date(Date.UTC(y, m - 1, d));
  return (
    dt.getUTCFullYear() === y &&
    dt.getUTCMonth() + 1 === m &&
    dt.getUTCDate() === d
  );
}

/**
 * Verify that a YYYY-MM string represents a valid calendar month (01..12).
 */
export function isValidCalendarMonth(monthString) {
  if (typeof monthString !== "string" || !MONTH_PATTERN.test(monthString)) {
    return false;
  }
  const month = Number(monthString.slice(5, 7));
  return month >= 1 && month <= 12;
}

/**
 * Verify that a YYYY-MM-DDTHH string represents a valid UTC calendar hour.
 */
export function isValidUtcHourKey(hourString) {
  if (typeof hourString !== "string" || hourString.length !== 13 || hourString.charCodeAt(10) !== 84) {
    return false;
  }
  const h1 = hourString.charCodeAt(11);
  const h2 = hourString.charCodeAt(12);
  if (h1 < 48 || h1 > 50 || h2 < 48 || h2 > 57 || (h1 === 50 && h2 > 51)) {
    return false;
  }
  const day = hourString.slice(0, 10);
  if (VALID_UTC_HOUR_DAY_CACHE.has(day)) {
    return true;
  }
  if (!DAY_PATTERN.test(day) || !isValidYmdNumbers(Number(day.slice(0, 4)), Number(day.slice(5, 7)), Number(day.slice(8, 10)))) {
    return false;
  }
  if (VALID_UTC_HOUR_DAY_CACHE.size < MAX_VALID_DAY_CACHE) {
    VALID_UTC_HOUR_DAY_CACHE.add(day);
  }
  return true;
}

/**
 * Format a timestamp into its UTC hour key ("YYYY-MM-DDTHH").
 */
export function toUtcHourKey(timestamp) {
  if (typeof timestamp === "string" && UTC_ISO_Z_PATTERN.test(timestamp)) {
    const key = timestamp.slice(0, 13);
    if (isValidUtcHourKey(key)) {
      return key;
    }
  }
  if (timestamp === undefined || timestamp === null || timestamp === "" || typeof timestamp === "boolean") {
    throw new AggregatorError("INVALID_TIMESTAMP", `Invalid timestamp: ${String(timestamp)}`);
  }
  const date = timestamp instanceof Date ? timestamp : new Date(timestamp);
  if (Number.isNaN(date.getTime())) {
    throw new AggregatorError("INVALID_TIMESTAMP", `Invalid timestamp: ${String(timestamp)}`);
  }
  return date.toISOString().slice(0, 13);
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

function createDateFormatter(timeZone) {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
}

function formatDateParts(timestamp, getFormatter) {
  const date = timestamp instanceof Date ? timestamp : new Date(timestamp);
  if (Number.isNaN(date.getTime())) {
    throw new AggregatorError("INVALID_TIMESTAMP", `Invalid timestamp: ${String(timestamp)}`);
  }

  const parts = getFormatter().formatToParts(date);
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

/** Format a timestamp as YYYY-MM-DD and YYYY-MM in the reporting time zone. */
export function formatLocalDateParts(timestamp, timeZone) {
  return formatDateParts(timestamp, () => createDateFormatter(timeZone));
}

/**
 * Build a single cached civil-hour formatter for one chart request.
 */
function createHourFormatter(timeZone) {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    hourCycle: "h23",
  });
}

function formatHourPartsWith(formatter, timestamp) {
  const date = timestamp instanceof Date ? timestamp : new Date(timestamp);
  if (Number.isNaN(date.getTime())) {
    throw new AggregatorError("INVALID_TIMESTAMP", `Invalid timestamp: ${String(timestamp)}`);
  }

  const parts = formatter.formatToParts(date);
  const pick = (type) => parts.find((p) => p.type === type)?.value;
  const year = pick("year");
  const month = pick("month");
  const day = pick("day");
  const hourValue = pick("hour");

  if (!year || !month || !day || hourValue === undefined) {
    throw new AggregatorError("INVALID_TIMESTAMP", `Unable to format time parts for ${date.toISOString()}`);
  }

  // Some ICU builds render midnight as "24" even with hourCycle h23.
  return {
    iso: date.toISOString(),
    day: `${year}-${month}-${day}`,
    month: `${year}-${month}`,
    hour: Number(hourValue) % 24,
  };
}

/**
 * Format an ISO timestamp (or Date / epoch ms) into a civil wall-clock hour in
 * the requested timezone. Hours use the 00..23 range so repeated DST hours can
 * be combined into one named slot.
 */
export function formatLocalHourParts(timestamp, timeZone) {
  return formatHourPartsWith(createHourFormatter(timeZone), timestamp);
}

const MAX_TIMEZONE_CACHES = 16;
const MAX_HOUR_PROJECTIONS_PER_ZONE = 4096;
const timezoneHourFormatters = new Map();
const timezoneHourProjections = new Map();
// Internal only. Keep the public trend and serialized summary unchanged.
const splitRemoteHours = new WeakMap();

function getCachedUtcHourProjection(utcHourKey, timeZone) {
  if (timeZone === "UTC" || timeZone === "Etc/UTC") {
    return {
      day: utcHourKey.slice(0, 10),
      hour: Number(utcHourKey.slice(11, 13)),
    };
  }
  let zoneCache = timezoneHourProjections.get(timeZone);
  if (!zoneCache) {
    if (timezoneHourProjections.size >= MAX_TIMEZONE_CACHES) {
      const oldest = timezoneHourProjections.keys().next().value;
      timezoneHourProjections.delete(oldest);
      timezoneHourFormatters.delete(oldest);
    }
    zoneCache = new Map();
    timezoneHourProjections.set(timeZone, zoneCache);
  }
  let projected = zoneCache.get(utcHourKey);
  if (!projected) {
    let formatter = timezoneHourFormatters.get(timeZone);
    if (!formatter) {
      formatter = createHourFormatter(timeZone);
      timezoneHourFormatters.set(timeZone, formatter);
    }
    const parts = formatHourPartsWith(formatter, `${utcHourKey}:00:00Z`);
    projected = { day: parts.day, hour: parts.hour };
    if (zoneCache.size >= MAX_HOUR_PROJECTIONS_PER_ZONE) {
      zoneCache.clear();
    }
    zoneCache.set(utcHourKey, projected);
  }
  return projected;
}

function padHour(hour) {
  return String(hour).padStart(2, "0");
}

/**
 * Bucket normalized local ledger rows into the fixed 24 named wall-clock hours
 * of one civil day. Repeated DST hours combine; a nonexistent hour simply
 * stays empty. Rows whose calculated local date disagrees with the
 * authoritative feed day are deliberately left out; the caller exposes them as
 * a daily-only remainder so totals still reconcile.
 */
export function buildHourlyTrendPoints(
  rows = [],
  { day, timeZone, filterForwarded = true, extraHourBuckets = null } = {},
) {
  if (!isValidCalendarDay(day)) {
    throw new AggregatorError("INVALID_DAY", `Invalid YYYY-MM-DD date: ${day}`);
  }

  const buckets = new Map();
  const getOrCreateHourBucket = (hour) => {
    let bucket = buckets.get(hour);
    if (!bucket) {
      bucket = { metrics: createEmptyBucket(), models: new Map() };
      buckets.set(hour, bucket);
    }
    return bucket;
  };

  if (rows.length > 0) {
    const formatter = createHourFormatter(timeZone);
    for (const row of rows) {
      if (!row || row.day !== day) {
        continue;
      }
      if (filterForwarded && row.via !== "") {
        continue;
      }
      const parts = formatHourPartsWith(formatter, row.t);
      if (parts.day !== row.day) {
        continue;
      }
      const bucket = getOrCreateHourBucket(parts.hour);
      const delta = {
        calls: 1,
        errors: isErrorRow(row) ? 1 : 0,
        input: Number(row.in) || 0,
        output: Number(row.out) || 0,
        cacheRead: Number(row.cacheRead) || 0,
        cacheWrite: Number(row.cacheWrite) || 0,
        cost: Number(row.cost) || 0,
      };
      addMetrics(bucket.metrics, delta);
      addTrendModel(bucket.models, row.model || "unknown", {
        totalTokens: computeTotalTokens(delta),
        calls: delta.calls,
        cost: delta.cost,
      });
    }
  }

  if (extraHourBuckets) {
    for (const [hour, extra] of extraHourBuckets.entries()) {
      const bucket = getOrCreateHourBucket(hour);
      addMetrics(bucket.metrics, extra.metrics);
      for (const model of extra.models.values()) {
        addTrendModel(bucket.models, model.name, model);
      }
    }
  }

  const points = [];
  for (let hour = 0; hour < 24; hour += 1) {
    const bucket = buckets.get(hour);
    const metrics = bucket?.metrics || createEmptyBucket();
    points.push({
      key: `${day}T${padHour(hour)}`,
      day,
      hour,
      label: `${padHour(hour)}:00`,
      ...metrics,
      totalTokens: computeTotalTokens(metrics),
      models: trendModelEntries(bucket?.models),
    });
  }
  return points;
}

/** Reuse one reporting-zone formatter for a batch of feed rows. */
export function createFeedRowNormalizer({ timeZone } = {}) {
  let formatter;
  const getFormatter = () => (formatter ??= createDateFormatter(timeZone));
  return (rawRow) => normalizeFeedRowWith(rawRow, getFormatter);
}

/**
 * Normalize a raw Magpie feed row into a strictly non-sensitive ledger record.
 * Strips all unapproved fields and validates calendar date/month consistency.
 */
export function normalizeFeedRow(rawRow, { timeZone } = {}) {
  return normalizeFeedRowWith(rawRow, () => createDateFormatter(timeZone));
}

function normalizeFeedRowWith(rawRow, getFormatter) {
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
  const dateParts = formatDateParts(rawTime, getFormatter);

  let day = dateParts.day;
  if (rawRow.day !== undefined && rawRow.day !== null && rawRow.day !== "") {
    if (!isValidCalendarDay(rawRow.day)) {
      throw new AggregatorError("INVALID_ROW", `Feed row ${id} has an invalid calendar day: ${String(rawRow.day)}`);
    }
    day = rawRow.day;
  }

  let month = day.slice(0, 7);
  if (rawRow.month !== undefined && rawRow.month !== null && rawRow.month !== "") {
    if (!isValidCalendarMonth(rawRow.month) || rawRow.month !== day.slice(0, 7)) {
      throw new AggregatorError(
        "INVALID_ROW",
        `Feed row ${id} has month ${String(rawRow.month)} inconsistent with day ${day}.`,
      );
    }
    month = rawRow.month;
  }

  const input = assertNonNegativeNumber(rawRow.in ?? rawRow.input, "in");
  const output = assertNonNegativeNumber(rawRow.out ?? rawRow.output, "out");
  const cacheRead = assertNonNegativeNumber(rawRow.cache_read ?? rawRow.cacheRead, "cache_read");
  const cacheWrite = assertNonNegativeNumber(rawRow.cache_write ?? rawRow.cacheWrite, "cache_write");
  const cost = roundCost(assertNonNegativeNumber(rawRow.cost, "cost"));

  const statusRaw = rawRow.status === undefined || rawRow.status === null ? 200 : Number(rawRow.status);
  if (!Number.isInteger(statusRaw) || statusRaw < 0) {
    throw new AggregatorError("INVALID_ROW", `Feed row ${id} has an invalid status.`);
  }

  const seq = Number.isInteger(rawRow.seq) && rawRow.seq >= 0 ? rawRow.seq : null;

  const record = {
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
  if (seq !== null) {
    record.seq = seq;
  }
  return record;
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
    byModel: Object.create(null),
    byAgent: Object.create(null),
    byProvider: Object.create(null),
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
    defineProp(map, key, createEmptyBucket());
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
 * Compute stable SHA-256 for a monthly snapshot's UTC hourly buckets, or null
 * when the snapshot does not carry an hours map.
 */
export function computeMonthHoursHash(snapshot) {
  if (
    !snapshot
    || snapshot.hours === undefined
    || snapshot.hours === null
    || typeof snapshot.hours !== "object"
    || Array.isArray(snapshot.hours)
  ) {
    return null;
  }
  return sha256CanonicalJson({
    schemaVersion: snapshot.schemaVersion,
    deviceId: snapshot.deviceId,
    month: snapshot.month,
    hours: snapshot.hours,
  });
}

function ensureBucketEntry(map, key) {
  if (!Object.prototype.hasOwnProperty.call(map, key)) {
    defineProp(map, key, createEmptyDayBucket());
  }
  return map[key];
}

function applyPrecomputedRow(bucket, row, errored, modelKey, agentKey, providerKey) {
  addMetrics(bucket, {
    calls: 1,
    errors: errored ? 1 : 0,
    input: row.in,
    output: row.out,
    cacheRead: row.cacheRead,
    cacheWrite: row.cacheWrite,
    cost: row.cost,
  });
  addRowToBreakdown(bucket.byModel, modelKey, row, errored);
  addRowToBreakdown(bucket.byAgent, agentKey, row, errored);
  addRowToBreakdown(bucket.byProvider, providerKey, row, errored);
}

function addRowToUsageBucket(bucket, row, filterForwarded) {
  if (filterForwarded && row.via !== "") {
    bucket.excludedForwarded += 1;
    return;
  }
  applyPrecomputedRow(
    bucket,
    row,
    isErrorRow(row),
    formatModelKey(row.provider, row.model),
    row.agent || "unknown",
    row.provider || "unknown",
  );
}

function sortBucketMap(map) {
  const sorted = Object.create(null);
  for (const key of Object.keys(map).sort()) {
    const bucket = map[key];
    defineProp(sorted, key, {
      ...bucket,
      byModel: sortNullMap(bucket.byModel),
      byAgent: sortNullMap(bucket.byAgent),
      byProvider: sortNullMap(bucket.byProvider),
    });
  }
  return sorted;
}

/**
 * Aggregate normalized local rows. Optional bounds retain days outside the
 * selection for coverage while skipping their totals and breakdowns.
 */
export function buildMonthlySnapshotData({
  deviceId,
  month,
  rows = [],
  hourRows,
  revision = 1,
  updatedAt = new Date().toISOString(),
  filterForwarded = true,
  includeHours = true,
}, bounds) {
  if (!deviceId || typeof deviceId !== "string") {
    throw new AggregatorError("INVALID_DEVICE_ID", "deviceId is required.");
  }
  if (!isValidCalendarMonth(month)) {
    throw new AggregatorError("INVALID_MONTH", `Invalid month format: ${month}`);
  }

  const days = Object.create(null);
  const buildHours = !bounds && includeHours;

  if (buildHours && hourRows === undefined) {
    const hours = Object.create(null);
    for (const row of rows) {
      const matchesDay = row.month === month;
      const utcHourKey = toUtcHourKey(row?.t);
      const matchesHour = utcHourKey.slice(0, 7) === month;
      if (!matchesDay && !matchesHour) {
        continue;
      }
      if (filterForwarded && row.via !== "") {
        if (matchesDay) {
          ensureBucketEntry(days, row.day).excludedForwarded += 1;
        }
        if (matchesHour) {
          ensureBucketEntry(hours, utcHourKey).excludedForwarded += 1;
        }
        continue;
      }
      const errored = isErrorRow(row);
      const modelKey = formatModelKey(row.provider, row.model);
      const agentKey = row.agent || "unknown";
      const providerKey = row.provider || "unknown";
      if (matchesDay) {
        applyPrecomputedRow(ensureBucketEntry(days, row.day), row, errored, modelKey, agentKey, providerKey);
      }
      if (matchesHour) {
        applyPrecomputedRow(ensureBucketEntry(hours, utcHourKey), row, errored, modelKey, agentKey, providerKey);
      }
    }
    return {
      schemaVersion: SCHEMA_VERSION,
      deviceId,
      month,
      revision,
      updatedAt,
      days: sortBucketMap(days),
      hours: sortBucketMap(hours),
    };
  }

  for (const row of rows) {
    if (row.month !== month) {
      continue;
    }
    const dayBucket = ensureBucketEntry(days, row.day);

    if (filterForwarded && row.via !== "") {
      dayBucket.excludedForwarded += 1;
      continue;
    }

    // Unexpected persisted values still go through normal aggregation, where
    // numeric and property-key coercion can surface a damaged ledger.
    if (bounds && typeof row.day === "string" && (row.day < bounds.startDay || row.day > bounds.endDay)
      && typeof row.status === "number" && typeof row.in === "number" && typeof row.out === "number"
      && typeof row.cacheRead === "number" && typeof row.cacheWrite === "number" && typeof row.cost === "number"
      && typeof row.agent === "string" && typeof row.provider === "string") {
      continue;
    }

    addRowToUsageBucket(dayBucket, row, false);
  }

  const snapshot = {
    schemaVersion: SCHEMA_VERSION,
    deviceId,
    month,
    revision,
    updatedAt,
    days: sortBucketMap(days),
  };

  if (buildHours) {
    const hours = Object.create(null);
    for (const row of hourRows) {
      const utcHourKey = toUtcHourKey(row?.t);
      if (utcHourKey.slice(0, 7) !== month) {
        continue;
      }
      addRowToUsageBucket(ensureBucketEntry(hours, utcHourKey), row, filterForwarded);
    }
    snapshot.hours = sortBucketMap(hours);
  }

  return snapshot;
}

/** Build a complete monthly snapshot and stable content hash for the relay. */
export function buildMonthlySnapshot(options) {
  const snapshot = buildMonthlySnapshotData(options);
  const hoursSha256 = computeMonthHoursHash(snapshot);
  return hoursSha256
    ? { snapshot, sha256: computeMonthContentHash(snapshot), hoursSha256 }
    : { snapshot, sha256: computeMonthContentHash(snapshot) };
}

/**
 * Build a schemaVersion 1 device manifest (manifest.json) from monthly snapshots.
 */
export function buildDeviceManifest({
  deviceId,
  displayName,
  platform = process.platform,
  pluginVersion = PLUGIN_VERSION,
  revision = 1,
  updatedAt = new Date().toISOString(),
  snapshots = [],
}) {
  if (!deviceId || typeof deviceId !== "string") {
    throw new AggregatorError("INVALID_DEVICE_ID", "deviceId is required.");
  }

  const months = Object.create(null);
  let firstDay = null;
  let lastDay = null;

  const sortedSnapshots = [...snapshots].sort((a, b) => a.month.localeCompare(b.month));
  for (const snap of sortedSnapshots) {
    const dayKeys = Object.keys(snap.days || {}).sort();
    const hasHoursObj = Boolean(
      snap.hours && typeof snap.hours === "object" && !Array.isArray(snap.hours),
    );
    const hourKeys = hasHoursObj ? Object.keys(snap.hours).sort() : [];
    if (dayKeys.length === 0 && hourKeys.length === 0) {
      continue;
    }
    let calls = 0;
    if (dayKeys.length > 0) {
      for (const dayKey of dayKeys) {
        calls += snap.days[dayKey].calls || 0;
        if (firstDay === null || dayKey < firstDay) {
          firstDay = dayKey;
        }
        if (lastDay === null || dayKey > lastDay) {
          lastDay = dayKey;
        }
      }
    } else {
      for (const hourKey of hourKeys) {
        calls += snap.hours[hourKey]?.calls || 0;
      }
    }
    const monthEntry = {
      sha256: computeMonthContentHash(snap),
      days: dayKeys.length,
      calls,
    };
    const hoursSha256 = computeMonthHoursHash(snap);
    if (hoursSha256) {
      monthEntry.hoursSha256 = hoursSha256;
    }
    defineProp(months, snap.month, monthEntry);
  }

  return {
    schemaVersion: SCHEMA_VERSION,
    deviceId,
    displayName: typeof displayName === "string" && displayName.trim() ? displayName.trim() : deviceId,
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

export function shiftCalendarDay(dayString, offsetDays) {
  if (!isValidCalendarDay(dayString)) {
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
  if (!isValidCalendarDay(todayDay)) {
    throw new AggregatorError("INVALID_DAY", `todayDay must be a valid YYYY-MM-DD date, got: ${todayDay}`);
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

/**
 * Matches Magpie's Totals.HitRate() formula (internal/usage/usage.go):
 * cacheRead / (input + cacheRead + cacheWrite).
 */
export function computeCacheHitRatio(metrics) {
  const denom = metrics.input + metrics.cacheRead + metrics.cacheWrite;
  if (denom <= 0) {
    return 0;
  }
  return Math.round((metrics.cacheRead / denom) * 10000) / 10000;
}

function mergeBreakdownMap(targetMap, sourceMap) {
  if (!sourceMap || typeof sourceMap !== "object") {
    return;
  }
  for (const key of Object.keys(sourceMap)) {
    const bucket = sourceMap[key];
    if (!bucket || typeof bucket !== "object") {
      continue;
    }
    if (!Object.prototype.hasOwnProperty.call(targetMap, key)) {
      defineProp(targetMap, key, createEmptyBucket());
    }
    const dst = targetMap[key];
    dst.calls += bucket.calls || 0;
    dst.errors += bucket.errors || 0;
    dst.input += bucket.input || 0;
    dst.output += bucket.output || 0;
    dst.cacheRead += bucket.cacheRead || 0;
    dst.cacheWrite += bucket.cacheWrite || 0;
    dst.cost = roundCost(dst.cost + (bucket.cost || 0));
  }
}

function sortBreakdownEntries(map) {
  return Object.keys(map)
    .map((name) => {
      const metrics = map[name];
      return {
        name,
        ...metrics,
        totalTokens: computeTotalTokens(metrics),
      };
    })
    .sort((a, b) => b.totalTokens - a.totalTokens || b.cost - a.cost || a.name.localeCompare(b.name));
}

function computeTrendAvailability({ verifiedDeviceCount, staleDeviceCount, unknownDeviceCount }) {
  if (verifiedDeviceCount === 0) {
    return "unavailable";
  }
  if (staleDeviceCount > 0 || unknownDeviceCount > 0) {
    return "partial";
  }
  return "ok";
}

const TREND_METRIC_KEYS = ["calls", "errors", "input", "output", "cacheRead", "cacheWrite"];

function sumPointMetrics(points) {
  const totals = createEmptyBucket();
  for (const point of points) {
    for (const key of TREND_METRIC_KEYS) {
      totals[key] += Number(point[key]) || 0;
    }
    totals.cost += Number(point.cost) || 0;
  }
  totals.cost = roundCost(totals.cost);
  return totals;
}

function hasAnyMetric(metrics) {
  return TREND_METRIC_KEYS.some((key) => Boolean(metrics[key])) || Boolean(metrics.cost);
}

function subtractMetrics(source, deducted) {
  const remainder = createEmptyBucket();
  for (const key of TREND_METRIC_KEYS) {
    remainder[key] = Math.max(0, (Number(source[key]) || 0) - (Number(deducted[key]) || 0));
  }
  remainder.cost = roundCost(Math.max(0, (Number(source.cost) || 0) - (Number(deducted.cost) || 0)));
  return remainder;
}

function addTrendModel(models, name, { totalTokens, calls, cost }) {
  let model = models.get(name);
  if (!model) {
    model = { name, totalTokens: 0, calls: 0, cost: 0 };
    models.set(name, model);
  }
  model.totalTokens += totalTokens;
  model.calls += calls;
  model.cost += cost;
}

function trendModelEntries(models) {
  return Array.from(models?.values() || [], (model) => ({ ...model, cost: roundCost(model.cost) }));
}

function snapshotTrendModelName(key, providers) {
  // Existing snapshots prefix model keys with the provider. Strip a prefix
  // only when the day identifies it as a provider, preserving vendor/model IDs.
  for (let slash = key.lastIndexOf("/"); slash > 0; slash = key.lastIndexOf("/", slash - 1)) {
    if (slash < key.length - 1 && Object.hasOwn(providers, key.slice(0, slash))) {
      return key.slice(slash + 1);
    }
  }
  return key;
}

function mergeSnapshotTrendModels(models, day) {
  const byModel = day.byModel;
  if (!byModel || typeof byModel !== "object") {
    return;
  }
  const providers = day.byProvider || {};
  for (const key of Object.keys(byModel)) {
    const metrics = byModel[key];
    if (!metrics || typeof metrics !== "object") {
      continue;
    }
    const name = snapshotTrendModelName(key, providers);
    const totalTokens =
      (Number(metrics.input) || 0)
      + (Number(metrics.output) || 0)
      + (Number(metrics.cacheRead) || 0)
      + (Number(metrics.cacheWrite) || 0);
    addTrendModel(models, name, {
      totalTokens,
      calls: Number(metrics.calls) || 0,
      cost: Number(metrics.cost) || 0,
    });
  }
}

function buildDayTrendPoint(day, bucket, models) {
  return {
    key: day,
    day,
    label: day.slice(5),
    ...bucket,
    totalTokens: computeTotalTokens(bucket),
    models: trendModelEntries(models),
  };
}

function buildTrendSeries({
  range,
  bounds,
  timeZone,
  effectiveTimeZone,
  filterForwarded,
  daily,
  dailyMap,
  dailyModelMap,
  hourlyRows,
  remoteHourBuckets,
  hasHourlySource,
  availability,
}) {
  const points = [];
  let dailyOnly = null;

  if (range === "today") {
    if (hasHourlySource && availability !== "unavailable") {
      for (const point of buildHourlyTrendPoints(hourlyRows, {
        day: bounds.startDay,
        timeZone: effectiveTimeZone,
        filterForwarded,
        extraHourBuckets: remoteHourBuckets,
      })) {
        points.push(point);
      }
    }
    const dayBucket = dailyMap[bounds.startDay];
    if (dayBucket) {
      const remainder = subtractMetrics(dayBucket, sumPointMetrics(points));
      if (hasAnyMetric(remainder)) {
        dailyOnly = {
          day: bounds.startDay,
          ...remainder,
          totalTokens: computeTotalTokens(remainder),
        };
      }
    }
  } else if (availability !== "unavailable") {
    if (range === "7d" || range === "30d") {
      const slotCount = range === "7d" ? 7 : 30;
      for (let offset = 0; offset < slotCount; offset += 1) {
        const day = shiftCalendarDay(bounds.startDay, offset);
        points.push(buildDayTrendPoint(day, dailyMap[day] || createEmptyBucket(), dailyModelMap.get(day)));
      }
    } else {
      for (const entry of daily) {
        points.push(buildDayTrendPoint(entry.day, entry, dailyModelMap.get(entry.day)));
      }
    }
  }

  return {
    bucket: range === "today" ? "hour" : "day",
    timeZone: range === "today" ? (timeZone || null) : null,
    startDay: bounds.startDay,
    endDay: bounds.endDay,
    points,
    dailyOnly,
    availability,
  };
}

export function isoWeekday(dayString) {
  const [y, m, d] = dayString.split("-").map(Number);
  return (new Date(Date.UTC(y, m - 1, d)).getUTCDay() + 6) % 7;
}

function createEmptyActivityCell() {
  return { calls: 0, totalTokens: 0, cost: 0 };
}

export function createEmptyActivityMatrix() {
  return Array.from({ length: 7 }, () => Array.from({ length: 24 }, createEmptyActivityCell));
}

function addActivityDelta(target, delta) {
  target.calls += delta.calls;
  target.totalTokens += delta.totalTokens;
  target.cost = roundCost(target.cost + delta.cost);
}

function hasActivityMetric(cell) {
  return cell.calls > 0 || cell.totalTokens > 0 || cell.cost > 0;
}

/**
 * Accumulate local ledger rows into an ISO weekday (0=Mon..6=Sun) x 24-hour
 * activity matrix in one pass. Rows whose local civil date disagrees with their
 * authoritative feed day are routed to `dailyOnly` instead of being spread into
 * hourly buckets.
 */
export function accumulateLocalActivityRows(rows, {
  bounds,
  timeZone,
  filterForwarded = true,
  matrix = createEmptyActivityMatrix(),
  dailyOnly = createEmptyActivityCell(),
  hourlyDays = new Set(),
  dailyOnlyDays = new Set(),
} = {}) {
  const formatter = createHourFormatter(timeZone);
  for (const row of rows) {
    if (!row || typeof row !== "object") {
      continue;
    }
    if (filterForwarded && row.via) {
      continue;
    }
    const day = row.day;
    if (bounds?.startDay && day < bounds.startDay) {
      continue;
    }
    if (bounds?.endDay && day > bounds.endDay) {
      continue;
    }
    const delta = {
      calls: 1,
      totalTokens: (Number(row.in) || 0) + (Number(row.out) || 0) + (Number(row.cacheRead) || 0) + (Number(row.cacheWrite) || 0),
      cost: Number(row.cost) || 0,
    };
    const parts = formatHourPartsWith(formatter, row.t);
    if (parts.day !== day) {
      addActivityDelta(dailyOnly, delta);
      dailyOnlyDays.add(day);
      continue;
    }
    addActivityDelta(matrix[isoWeekday(day)][parts.hour], delta);
    hourlyDays.add(day);
  }
  return { matrix, dailyOnly, hourlyDays, dailyOnlyDays };
}

const MAX_CALENDAR_DAYS = 371;

function calendarDaySpan(startDay, endDay) {
  const [sy, sm, sd] = startDay.split("-").map(Number);
  const [ey, em, ed] = endDay.split("-").map(Number);
  return Math.round((Date.UTC(ey, em - 1, ed) - Date.UTC(sy, sm - 1, sd)) / 86400000) + 1;
}

function buildActivitySummary({
  range,
  bounds,
  todayDay,
  effectiveTimeZone,
  availability,
  daily,
  dailyMap,
  totals,
  matrix,
  dailyOnly,
  hourlyDays,
  dailyOnlyDays,
  hasHourlySource,
}) {
  const hasDailyOnly = hasActivityMetric(dailyOnly);
  let hourlyAvailability = "unavailable";
  if (availability !== "unavailable" && hasHourlySource) {
    hourlyAvailability = availability === "ok" && !hasDailyOnly ? "ok" : "partial";
  }

  let calStart = bounds.startDay;
  let calEnd = bounds.endDay;
  let truncated = false;
  if (range === "all") {
    if (daily.length > 0) {
      calStart = daily[0].day;
      calEnd = daily[daily.length - 1].day > todayDay ? daily[daily.length - 1].day : todayDay;
      if (calendarDaySpan(calStart, calEnd) > MAX_CALENDAR_DAYS) {
        calStart = shiftCalendarDay(calEnd, -(MAX_CALENDAR_DAYS - 1));
        truncated = true;
      }
    }
  }

  const coveredWeekdays = [false, false, false, false, false, false, false];
  const calendarDays = [];
  if (calStart && calEnd) {
    const span = calendarDaySpan(calStart, calEnd);
    for (let offset = 0; offset < span; offset += 1) {
      const day = shiftCalendarDay(calStart, offset);
      const weekday = isoWeekday(day);
      coveredWeekdays[weekday] = true;
      const entry = dailyMap[day];
      const calls = entry ? entry.calls : 0;
      const totalTokens = entry ? computeTotalTokens(entry) : 0;
      const cost = entry ? entry.cost : 0;
      calendarDays.push({
        day,
        weekday,
        calls,
        totalTokens,
        cost,
        hasHourly: hourlyDays.has(day),
        hasDailyOnly: dailyOnlyDays.has(day),
        missing: availability === "unavailable",
      });
    }
  }

  let activeDays = 0;
  for (const entry of daily) {
    if (entry.calls > 0) {
      activeDays += 1;
    }
  }
  const avgCallsPerActiveDay = activeDays > 0
    ? Math.round((totals.calls / activeDays) * 10) / 10
    : null;

  return {
    weekStartsOn: "monday",
    timeZone: effectiveTimeZone,
    availability,
    hourly: {
      availability: hourlyAvailability,
      matrix: hourlyAvailability === "unavailable" ? createEmptyActivityMatrix() : matrix,
      coveredWeekdays,
      dailyOnly: hasDailyOnly ? dailyOnly : null,
    },
    calendar: {
      availability,
      startDay: calStart,
      endDay: calEnd,
      truncated,
      days: calendarDays,
    },
    stats: {
      activeDays,
      totalDays: calendarDays.length,
      avgCallsPerActiveDay,
    },
  };
}

/**
 * Aggregate local and cached remote device snapshots across a date range and
 * optional device filter.
 */
export function aggregateDevices({
  devices = [],
  range = "7d",
  deviceFilter = "all",
  todayDay = formatLocalDateParts(new Date()).day,
  timeZone,
  filterForwarded = true,
  includeActivity = false,
} = {}) {
  const bounds = getDateRangeBounds(range, todayDay);
  const effectiveTimeZone = timeZone || "UTC";
  const minUtcHour = bounds.startDay ? `${shiftCalendarDay(bounds.startDay, -1)}T00` : null;
  const maxUtcHour = bounds.endDay ? `${shiftCalendarDay(bounds.endDay, 1)}T23` : null;

  const combinedTotals = {
    ...createEmptyBucket(),
    excludedForwarded: 0,
  };
  const dailyMap = Object.create(null);
  const dailyModelMap = new Map();
  const modelMap = Object.create(null);
  const agentMap = Object.create(null);
  const providerMap = Object.create(null);
  const deviceSummaries = [];
  const hourlyRows = [];
  const remoteHourBuckets = new Map();
  const splitHours = [];
  let hasHourlySource = false;
  const activityMatrix = includeActivity ? createEmptyActivityMatrix() : null;
  const activityDailyOnly = includeActivity ? createEmptyActivityCell() : null;
  const activityHourlyDays = includeActivity ? new Set() : null;
  const activityDailyOnlyDays = includeActivity ? new Set() : null;
  let hasActivityHourlySource = false;
  let verifiedDeviceCount = 0;
  let staleDeviceCount = 0;
  let unknownDeviceCount = 0;

  for (const device of devices) {
    const deviceTotals = {
      ...createEmptyBucket(),
      excludedForwarded: 0,
    };
    let coverageFirstDay = null;
    let coverageLastDay = null;

    const included = deviceFilter === "all" || deviceFilter === device.deviceId;
    const verified = device.verified !== false;
    const isLocalDevice = Boolean(device.isLocal) || Array.isArray(device.hourRows);

    if (included) {
      if (verified) {
        verifiedDeviceCount += 1;
        if (device.status === "stale" || device.status === "error") {
          staleDeviceCount += 1;
        }
        if (range === "today" && Array.isArray(device.hourRows)) {
          hasHourlySource = true;
          for (const row of device.hourRows) {
            hourlyRows.push(row);
          }
        }
        if (includeActivity) {
          if (device.activityHourly) {
            hasActivityHourlySource = true;
            for (let w = 0; w < 7; w += 1) {
              for (let h = 0; h < 24; h += 1) {
                addActivityDelta(activityMatrix[w][h], device.activityHourly.matrix[w][h]);
              }
            }
            addActivityDelta(activityDailyOnly, device.activityHourly.dailyOnly);
            for (const day of device.activityHourly.hourlyDays) activityHourlyDays.add(day);
            for (const day of device.activityHourly.dailyOnlyDays) activityDailyOnlyDays.add(day);
          } else if (Array.isArray(device.hourRows)) {
            hasActivityHourlySource = true;
            accumulateLocalActivityRows(device.hourRows, {
              bounds,
              timeZone: effectiveTimeZone,
              filterForwarded,
              matrix: activityMatrix,
              dailyOnly: activityDailyOnly,
              hourlyDays: activityHourlyDays,
              dailyOnlyDays: activityDailyOnlyDays,
            });
          }
        }
      } else {
        unknownDeviceCount += 1;
      }
    }

    const recordBucket = (dayKey, bucket, projectedHour = null) => {
      if (coverageFirstDay === null || dayKey < coverageFirstDay) {
        coverageFirstDay = dayKey;
      }
      if (coverageLastDay === null || dayKey > coverageLastDay) {
        coverageLastDay = dayKey;
      }

      if (bounds.startDay && dayKey < bounds.startDay) {
        return;
      }
      if (bounds.endDay && dayKey > bounds.endDay) {
        return;
      }

      const calls = bucket.calls || 0;
      const errors = bucket.errors || 0;
      const input = bucket.input || 0;
      const output = bucket.output || 0;
      const cacheRead = bucket.cacheRead || 0;
      const cacheWrite = bucket.cacheWrite || 0;
      const cost = bucket.cost || 0;
      const excluded = bucket.excludedForwarded || 0;

      deviceTotals.calls += calls;
      deviceTotals.errors += errors;
      deviceTotals.input += input;
      deviceTotals.output += output;
      deviceTotals.cacheRead += cacheRead;
      deviceTotals.cacheWrite += cacheWrite;
      deviceTotals.cost = roundCost(deviceTotals.cost + cost);
      deviceTotals.excludedForwarded += excluded;

      if (!included) {
        return;
      }

      combinedTotals.calls += calls;
      combinedTotals.errors += errors;
      combinedTotals.input += input;
      combinedTotals.output += output;
      combinedTotals.cacheRead += cacheRead;
      combinedTotals.cacheWrite += cacheWrite;
      combinedTotals.cost = roundCost(combinedTotals.cost + cost);
      combinedTotals.excludedForwarded += excluded;

      if (!Object.prototype.hasOwnProperty.call(dailyMap, dayKey)) {
        defineProp(dailyMap, dayKey, { ...createEmptyBucket(), excludedForwarded: 0 });
      }
      const dailyEntry = dailyMap[dayKey];
      dailyEntry.calls += calls;
      dailyEntry.errors += errors;
      dailyEntry.input += input;
      dailyEntry.output += output;
      dailyEntry.cacheRead += cacheRead;
      dailyEntry.cacheWrite += cacheWrite;
      dailyEntry.cost = roundCost(dailyEntry.cost + cost);
      dailyEntry.excludedForwarded += excluded;

      if (includeActivity) {
        const activityDelta = {
          calls,
          totalTokens: input + output + cacheRead + cacheWrite,
          cost,
        };
        if (projectedHour !== null) {
          addActivityDelta(activityMatrix[isoWeekday(dayKey)][projectedHour], activityDelta);
          activityHourlyDays.add(dayKey);
        } else if (!isLocalDevice) {
          addActivityDelta(activityDailyOnly, activityDelta);
          activityDailyOnlyDays.add(dayKey);
        }
      }

      if (range === "today") {
        if (projectedHour !== null) {
          let hourEntry = remoteHourBuckets.get(projectedHour);
          if (!hourEntry) {
            hourEntry = { metrics: createEmptyBucket(), models: new Map() };
            remoteHourBuckets.set(projectedHour, hourEntry);
          }
          const hm = hourEntry.metrics;
          hm.calls += calls;
          hm.errors += errors;
          hm.input += input;
          hm.output += output;
          hm.cacheRead += cacheRead;
          hm.cacheWrite += cacheWrite;
          hm.cost = roundCost(hm.cost + cost);
          if (bucket.byModel) {
            mergeSnapshotTrendModels(hourEntry.models, bucket);
          }
        }
      } else if (bucket.byModel) {
        let models = dailyModelMap.get(dayKey);
        if (!models) {
          models = new Map();
          dailyModelMap.set(dayKey, models);
        }
        mergeSnapshotTrendModels(models, bucket);
      }

      mergeBreakdownMap(modelMap, bucket.byModel);
      mergeBreakdownMap(agentMap, bucket.byAgent);
      mergeBreakdownMap(providerMap, bucket.byProvider);
    };

    for (const snapshot of (verified ? device.months || [] : [])) {
      const hasRemoteHours = !isLocalDevice
        && Boolean(snapshot?.hours && typeof snapshot.hours === "object" && !Array.isArray(snapshot.hours));

      if (hasRemoteHours) {
        if (included && range === "today") {
          hasHourlySource = true;
        }
        if (included && includeActivity) {
          hasActivityHourlySource = true;
        }
        let minHourKey = null;
        let maxHourKey = null;
        const hours = snapshot.hours;
        for (const hourKey of Object.keys(hours)) {
          if (minUtcHour && (hourKey < minUtcHour || hourKey > maxUtcHour)) {
            if (isValidUtcHourKey(hourKey)) {
              const hourBucket = hours[hourKey];
              if (hourBucket && typeof hourBucket === "object") {
                if (minHourKey === null || hourKey < minHourKey) {
                  minHourKey = hourKey;
                }
                if (maxHourKey === null || hourKey > maxHourKey) {
                  maxHourKey = hourKey;
                }
              }
            }
            continue;
          }
          if (!isValidUtcHourKey(hourKey)) {
            continue;
          }
          const hourBucket = hours[hourKey];
          if (!hourBucket || typeof hourBucket !== "object") {
            continue;
          }
          const projected = getCachedUtcHourProjection(hourKey, effectiveTimeZone);
          if (included && range === "today" && hasAnyMetric(hourBucket)
              && effectiveTimeZone !== "UTC" && effectiveTimeZone !== "Etc/UTC") {
            // A UTC bucket can span two civil hours, including across midnight.
            const last = formatHourPartsWith(timezoneHourFormatters.get(effectiveTimeZone), `${hourKey}:59:59Z`);
            if (last.hour !== projected.hour || last.day !== projected.day) {
              splitHours.push([projected, last]);
            }
          }
          recordBucket(projected.day, hourBucket, projected.hour);
        }
        if (minHourKey !== null) {
          const firstDay = getCachedUtcHourProjection(minHourKey, effectiveTimeZone).day;
          if (coverageFirstDay === null || firstDay < coverageFirstDay) {
            coverageFirstDay = firstDay;
          }
          const lastDay = getCachedUtcHourProjection(maxHourKey, effectiveTimeZone).day;
          if (coverageLastDay === null || lastDay > coverageLastDay) {
            coverageLastDay = lastDay;
          }
        }
        continue;
      }

      const days = snapshot?.days || {};
      for (const dayKey of Object.keys(days)) {
        if (!isValidCalendarDay(dayKey)) {
          continue;
        }
        const dayBucket = days[dayKey];
        if (!dayBucket || typeof dayBucket !== "object") {
          continue;
        }
        recordBucket(dayKey, dayBucket);
      }
    }

    const safeName = typeof device.displayName === "string" && device.displayName.trim()
      ? device.displayName.trim()
      : String(device.deviceId || "unknown");

    deviceSummaries.push({
      deviceId: String(device.deviceId || ""),
      displayName: safeName,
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

  const availability = computeTrendAvailability({
    verifiedDeviceCount,
    staleDeviceCount,
    unknownDeviceCount,
  });
  const trend = buildTrendSeries({
    range,
    bounds,
    timeZone,
    effectiveTimeZone,
    filterForwarded,
    daily,
    dailyMap,
    dailyModelMap,
    hourlyRows,
    remoteHourBuckets,
    hasHourlySource,
    availability,
  });

  const summary = {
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
    trend: {
      ...trend,
      sources: {
        verified: verifiedDeviceCount,
        stale: staleDeviceCount,
        unknown: unknownDeviceCount,
      },
    },
    topModels: sortBreakdownEntries(modelMap),
    topAgents: sortBreakdownEntries(agentMap),
    topProviders: sortBreakdownEntries(providerMap),
  };
  if (includeActivity) {
    summary.activity = buildActivitySummary({
      range,
      bounds,
      todayDay,
      effectiveTimeZone,
      availability,
      daily,
      dailyMap,
      totals: combinedTotals,
      matrix: activityMatrix,
      dailyOnly: activityDailyOnly,
      hourlyDays: activityHourlyDays,
      dailyOnlyDays: activityDailyOnlyDays,
      hasHourlySource: hasActivityHourlySource,
    });
  }
  if (splitHours.length) splitRemoteHours.set(summary.trend, splitHours);
  return summary;
}

function crossesComparisonBoundary(trend, hour) {
  const inside = (part) => part.day === trend.startDay && part.hour < hour;
  return splitRemoteHours.get(trend)?.some(([first, last]) => inside(first) !== inside(last));
}

// Hourly snapshots cannot distinguish minutes within the current hour.
export function compareUsage(current, previous, hour) {
  const hourly = current.range === "today";
  const window = { ...previous.bounds, endHour: hourly ? hour : null };
  const incompleteHistory = previous.devices.some(({ deviceId, coverage }) =>
    (previous.deviceFilter === "all" || previous.deviceFilter === deviceId)
    && coverage.firstDay > window.startDay);
  if (incompleteHistory || current.trend.availability !== "ok" || previous.trend.availability !== "ok"
      || !previous.daily.length || (hourly && (!hour || current.trend.dailyOnly || previous.trend.dailyOnly
        || crossesComparisonBoundary(current.trend, hour) || crossesComparisonBoundary(previous.trend, hour)))) {
    return { ...window, unavailable: true };
  }
  const metrics = (summary) => {
    const totals = hourly ? sumPointMetrics(summary.trend.points.slice(0, hour)) : summary.totals;
    const { input, output, cacheRead, cacheWrite, cost } = totals;
    return {
      totalTokens: computeTotalTokens(totals), calls: totals.calls, input, output, cacheRead, cacheWrite, cost,
      cacheHitRatio: input + cacheRead + cacheWrite ? computeCacheHitRatio(totals) : null,
    };
  };
  const baseline = metrics(previous);
  if (!hasAnyMetric(baseline)) return { ...window, unavailable: true };
  return { ...window, current: metrics(current), previous: baseline };
}
