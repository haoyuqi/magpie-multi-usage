/**
 * Pure UI request-lifecycle helpers for the dashboard. Keeping the
 * selection/race logic here makes pending replacement, late responses,
 * same-selection last-good retention, and navigation recovery executable in
 * Node without a browser DOM.
 */

import { summarySelectionKey } from "./view-model.mjs";

export const SESSION_REAUTH_PARAM = "_reauth";
export const SESSION_REAUTH_COOLDOWN_MS = 15_000;

const SUMMARY_DEVICE_FIELDS = ["deviceId", "displayName", "status", "isLocal"];
export const RESUME_REFRESH_COOLDOWN_MS = 15_000;

export function shouldTriggerResumeRefresh({
  visible = true,
  loading = false,
  settingsOpen = false,
  lastResumeMs = 0,
  nowMs = Date.now(),
  cooldownMs = RESUME_REFRESH_COOLDOWN_MS,
} = {}) {
  if (!visible || loading || settingsOpen) {
    return false;
  }
  if (lastResumeMs > 0 && nowMs >= lastResumeMs && nowMs - lastResumeMs < cooldownMs) {
    return false;
  }
  return true;
}

export function isSessionExpiredResponse(status, data) {
  return status === 401 && (data?.code === "SESSION_EXPIRED" || data?.error === "Unauthorized");
}

/**
 * Plan recovery for a local 401 session-expiry response without touching
 * sessionStorage, localStorage, or history.replaceState (all of which throw
 * inside sandbox="allow-scripts" opaque-origin iframes).
 */
export function planSessionRecovery({
  search = "",
  nowMs = Date.now(),
  cooldownMs = SESSION_REAUTH_COOLDOWN_MS,
  alreadyReloading = false,
  allowReload = true,
} = {}) {
  if (!allowReload) {
    return { action: "manual" };
  }
  if (alreadyReloading) {
    return { action: "pending" };
  }
  const params = new URLSearchParams(search || "");
  const rawPrev = params.get(SESSION_REAUTH_PARAM);
  if (rawPrev !== null && /^\d+$/.test(rawPrev)) {
    const prevMs = Number(rawPrev);
    if (Number.isSafeInteger(prevMs) && nowMs >= prevMs && nowMs - prevMs < cooldownMs) {
      return { action: "exhausted" };
    }
  }
  params.set(SESSION_REAUTH_PARAM, String(Math.max(0, Math.floor(nowMs))));
  return {
    action: "reload",
    nextSearch: `?${params.toString()}`,
  };
}

export function buildSessionReloadTarget(location, nextSearch = "") {
  const { pathname = "/", hash = "" } = location || {};
  return `${pathname || "./"}${nextSearch || ""}${hash || ""}`;
}

export function formatDayInTimeZone(value, timeZone) {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) {
    return null;
  }
  try {
    return new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(date);
  } catch {
    return null;
  }
}

export function summaryChartDay(summary) {
  const trendEnd = summary?.trend?.endDay;
  if (typeof trendEnd === "string" && trendEnd) {
    return trendEnd;
  }
  const boundsEnd = summary?.bounds?.endDay;
  return typeof boundsEnd === "string" && boundsEnd ? boundsEnd : null;
}

/**
 * All-history charts have no bounded end day. Finite ranges can be reused only
 * in the server-reported timezone, so a browser in a different host timezone
 * cannot mislabel yesterday's chart as today's.
 */
export function isSummaryChartCurrent(summary, now = new Date()) {
  const chartDay = summaryChartDay(summary);
  if (!chartDay) {
    return true;
  }
  const zone = typeof summary?.reportingTimeZone === "string"
    ? summary.reportingTimeZone.trim()
    : "";
  if (!zone) {
    return false;
  }
  return formatDayInTimeZone(now, zone) === chartDay;
}

function selectDeviceChoices(devices = []) {
  return devices
    .filter((device) => device && typeof device.deviceId === "string" && device.deviceId)
    .map((device) => {
      const choice = {};
      for (const field of SUMMARY_DEVICE_FIELDS) {
        choice[field] = device[field];
      }
      choice.displayName = typeof choice.displayName === "string" && choice.displayName
        ? choice.displayName
        : choice.deviceId;
      choice.status = typeof choice.status === "string" && choice.status ? choice.status : "empty";
      choice.isLocal = Boolean(choice.isLocal);
      return choice;
    });
}

export function beginSummaryRequest(state, { range, device, gen }) {
  state.requestGen = gen;
  const key = summarySelectionKey(range, device);
  state.pendingSelection = key;
  state.requestError = null;

  if (state.summary && state.summarySelection !== key) {
    state.summary = null;
    state.summarySelection = null;
    state.chartStale = false;
    return { key, invalidated: true };
  }
  return { key, invalidated: false };
}

export function isCurrentSummaryRequest(state, { gen, range, device }) {
  return state.requestGen === gen
    && state.range === range
    && state.device === device
    && state.pendingSelection === summarySelectionKey(range, device);
}

export function applySummaryResult(state, { gen, range, device, result }) {
  if (!result || !isCurrentSummaryRequest(state, { gen, range, device })) {
    return false;
  }
  state.summary = result;
  state.summarySelection = summarySelectionKey(range, device);
  state.chartStale = false;
  state.requestError = null;
  state.pendingSelection = null;
  state.deviceChoices = selectDeviceChoices(result.devices || []);
  return true;
}

/**
 * Returns "retained" when the previous chart is still for this exact selection
 * and its chart day is still current, "unavailable" when the chart must be
 * dropped, and "ignored" for a late response from a superseded request.
 */
export function failSummaryRequest(state, { gen, range, device, message, now = new Date() }) {
  if (!isCurrentSummaryRequest(state, { gen, range, device })) {
    return "ignored";
  }
  state.pendingSelection = null;
  state.requestError = message;
  const key = summarySelectionKey(range, device);

  if (state.summary && state.summarySelection === key && isSummaryChartCurrent(state.summary, now)) {
    state.chartStale = true;
    return "retained";
  }

  state.summary = null;
  state.summarySelection = null;
  state.chartStale = false;
  return "unavailable";
}
