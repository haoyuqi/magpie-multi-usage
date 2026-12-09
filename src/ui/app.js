import {
  applySummaryResult,
  beginSummaryRequest,
  buildSessionReloadTarget,
  failSummaryRequest,
  isSessionExpiredResponse,
  planSessionRecovery,
  shouldTriggerResumeRefresh,
} from "./dashboard-state.mjs";
import {
  buildTrendAxisModel,
  extractDeviceWarnings,
  extractSyncBanners,
  formatCompactTokens,
  formatCoverageWindow,
  formatExactNumber,
  formatLogPreviewLine,
  formatLogRetentionHint,
  formatPercent,
  formatSyncFooterMeta,
  formatTestConnectionFeedback,
  formatTimestamp,
  formatTrendPointTitle,
  formatUsd,
  isUnverifiedEmptyTrendPoint,
  resolveLang,
  resolveUiEffectiveLogLevel,
  statusLabel,
  summarySelectionKey,
  t,
  trendFocusTarget,
  trendLabelEvery,
  vendorIconForAgent,
  vendorIconForModel,
  vendorIconForProvider,
} from "./view-model.mjs";

const TOKEN_HEADER = "X-Multi-Usage-Token";
const DEFAULT_AUTO_SYNC_INTERVAL = 3;
const SVG_NS = "http://www.w3.org/2000/svg";
const RANGES = ["today", "7d", "30d", "all"];
const BREAKDOWN_TABS = ["agents", "models", "providers"];

const ICON_DEVICE = "M2.5 3.5h11v7.5h-11zM5.5 13h5M8 11v2";
const ICON_AGENT = "M4.5 5.5 2 8l2.5 2.5M11.5 5.5 14 8l-2.5 2.5M9.2 3.5 6.8 12.5";
const ICON_MODEL = "M8 2 13 5v6l-5 3-5-3V5zM8 8l5-3M8 8 3 5M8 8v6";
const ICON_PROVIDER = "M3 5.5h10M3 10.5h10M5.5 3v10M10.5 3v10";

const state = {
  lang: "en",
  langPref: "auto",
  queryLang: "",
  range: "7d",
  device: "all",
  breakdownTab: "agents",
  loading: false,
  backgroundPulling: false,
  lastResumeRefreshMs: 0,
  summary: null,
  summarySelection: null,
  chartStale: false,
  requestError: null,
  trendFocusIndex: 0,
  deviceChoices: [],
  pendingSelection: null,
  sync: null,
  config: null,
  clearTokenRequested: false,
  settingsReturnFocus: null,
  settingsLoad: null,
  settingsGen: 0,
  logPreviewGen: 0,
  logClearInFlight: false,
  sessionReloading: false,
  requestGen: 0,
};

function resolveEffectiveLang(langPref = "auto") {
  if (langPref === "zh" || langPref === "en") {
    return langPref;
  }
  return resolveLang(navigator.language || "en");
}

function applyThemeAndTokensFromQuery() {
  const params = new URLSearchParams(window.location.search);
  const theme = params.get("theme");
  if (theme === "dark" || theme === "light") {
    document.documentElement.dataset.theme = theme;
  }

  const rawLang = (params.get("lang") || "").trim().toLowerCase();
  if (rawLang === "zh" || rawLang === "en" || rawLang.startsWith("zh-") || rawLang.startsWith("en-")) {
    state.queryLang = resolveLang(rawLang);
    state.lang = state.queryLang;
  } else {
    state.lang = resolveEffectiveLang("auto");
  }

  const safeColorRe = /^(#[0-9a-fA-F]{3,8}|rgb\([0-9., %]+\)|rgba\([0-9., %]+\))$/;
  const tokenMap = [
    ["bg", "--magpie-bg"],
    ["surface", "--magpie-surface"],
    ["fg", "--magpie-fg"],
    ["muted", "--magpie-muted"],
    ["border", "--magpie-border"],
    ["accent", "--magpie-accent"],
  ];
  for (const [param, cssVar] of tokenMap) {
    const val = params.get(param);
    if (val && safeColorRe.test(val.trim())) {
      document.documentElement.style.setProperty(cssVar, val.trim());
    }
  }
}

function getSessionToken() {
  return typeof window.__MULTI_USAGE_TOKEN__ === "string" ? window.__MULTI_USAGE_TOKEN__ : "";
}

function navigateForSessionRecovery(nextSearch) {
  const target = buildSessionReloadTarget(window.location, nextSearch);
  if (typeof window.location?.replace === "function") {
    window.location.replace(target);
    return;
  }
  window.location?.reload?.();
}

async function apiFetch(relativePath, { method = "GET", body, allowSessionReload = true } = {}) {
  const headers = {
    [TOKEN_HEADER]: getSessionToken(),
  };
  const init = { method, headers };
  if (body !== undefined) {
    headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(body);
  }
  const res = await fetch(relativePath, init);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (isSessionExpiredResponse(res.status, data)) {
      const plan = planSessionRecovery({
        search: window.location?.search || "",
        nowMs: Date.now(),
        alreadyReloading: state.sessionReloading,
        allowReload: allowSessionReload,
      });
      if (plan.action === "reload") {
        state.sessionReloading = true;
        navigateForSessionRecovery(plan.nextSearch);
      }
      const message = plan.action === "reload" || plan.action === "pending"
        ? t(state.lang, "sessionReloading")
        : plan.action === "manual"
          ? t(state.lang, "sessionExpiredWrite")
          : t(state.lang, "sessionExpired");
      const err = new Error(message);
      err.code = plan.action === "reload" || plan.action === "pending"
        ? "SESSION_RELOADING"
        : "SESSION_EXPIRED";
      throw err;
    }
    throw new Error(data.error || `Request failed (${res.status})`);
  }
  return data;
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) {
    node.className = className;
  }
  if (text !== undefined) {
    node.textContent = text;
  }
  return node;
}

function svgIcon(pathD) {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", "0 0 16 16");
  svg.setAttribute("width", "12");
  svg.setAttribute("height", "12");
  svg.setAttribute("aria-hidden", "true");
  const path = document.createElementNS(SVG_NS, "path");
  path.setAttribute("d", pathD);
  path.setAttribute("fill", "none");
  path.setAttribute("stroke", "currentColor");
  path.setAttribute("stroke-width", "1.4");
  path.setAttribute("stroke-linecap", "round");
  path.setAttribute("stroke-linejoin", "round");
  svg.appendChild(path);
  return svg;
}

function vendorIcon(key) {
  const img = document.createElement("img");
  img.src = `./icons/${key}.svg`;
  img.alt = "";
  img.className = "vendor-logo";
  return img;
}

function formatCallsLabel(count) {
  const n = Number(count) || 0;
  const formatted = formatExactNumber(n);
  if (state.lang === "zh") {
    return `${formatted} ${t("zh", "callsPlural")}`;
  }
  return `${formatted} ${n === 1 ? t("en", "callsSingular") : t("en", "callsPlural")}`;
}

function formatDevicesCount(count) {
  const n = Number(count) || 0;
  if (state.lang === "zh") {
    return `${n} ${t("zh", "devicesUnit")}`;
  }
  return `${n} ${n === 1 ? t("en", "deviceUnitSingular") : t("en", "devicesUnit")}`;
}

function renderStaticText() {
  document.documentElement.lang = state.lang === "zh" ? "zh-CN" : "en";
  document.title = t(state.lang, "title");

  document.getElementById("refresh-btn").title = t(state.lang, "refresh");
  document.getElementById("refresh-btn").setAttribute("aria-label", t(state.lang, "refresh"));
  document.getElementById("settings-btn").title = t(state.lang, "settings");
  document.getElementById("settings-btn").setAttribute("aria-label", t(state.lang, "settings"));

  document.getElementById("devices-heading").textContent = t(state.lang, "devicesHeading");
  document.getElementById("devices-meta").textContent = t(state.lang, "devicesHint");
  document.getElementById("breakdown-meta").textContent = t(state.lang, "sortedByTokens");
  document.getElementById("trend-section").setAttribute("aria-label", t(state.lang, "trendHeading"));
  document.getElementById("trend-keyboard-hint").textContent = t(state.lang, "trendKeyboardHint");

  document.getElementById("drawer-title").textContent = t(state.lang, "drawerTitle");
  document.getElementById("drawer-close").setAttribute("aria-label", t(state.lang, "close"));
  document.getElementById("settings-tab-general").textContent = t(state.lang, "settingsGeneral");
  document.getElementById("settings-tab-repo").textContent = t(state.lang, "settingsSyncRepo");
  document.getElementById("lbl-settings-advanced").textContent = t(state.lang, "settingsAdvanced");
  document.getElementById("lbl-lang").textContent = t(state.lang, "fieldLang");
  document.getElementById("opt-lang-auto").textContent = t(state.lang, "langAuto");
  document.getElementById("opt-lang-en").textContent = t(state.lang, "langEn");
  document.getElementById("opt-lang-zh").textContent = t(state.lang, "langZh");
  document.getElementById("lbl-device-id").textContent = t(state.lang, "fieldDeviceId");
  document.getElementById("lbl-device-name").textContent = t(state.lang, "fieldDeviceName");
  document.getElementById("lbl-device-name-help").textContent = t(state.lang, "fieldDeviceNameHelp");
  document.getElementById("lbl-repo").textContent = t(state.lang, "fieldRepo");
  document.getElementById("cfg-repo").placeholder = t(state.lang, "fieldRepoPlaceholder");
  document.getElementById("lbl-branch").textContent = t(state.lang, "fieldBranch");
  document.getElementById("cfg-branch").placeholder = t(state.lang, "fieldBranchPlaceholder");
  document.getElementById("lbl-prefix").textContent = t(state.lang, "fieldPrefix");
  document.getElementById("lbl-token").textContent = t(state.lang, "fieldToken");
  document.getElementById("cfg-token").placeholder = t(state.lang, "fieldTokenPlaceholder");
  document.getElementById("lbl-token-help").textContent = t(state.lang, "fieldTokenHelp");
  document.getElementById("clear-token-btn").textContent = t(state.lang, "clearToken");
  document.getElementById("lbl-push-enabled").textContent = t(state.lang, "fieldPushEnabled");
  document.getElementById("lbl-filter-forwarded").textContent = t(state.lang, "fieldFilterForwarded");
  document.getElementById("lbl-filter-forwarded-help").textContent = t(state.lang, "fieldFilterForwardedHelp");
  document.getElementById("lbl-auto-sync-interval").textContent = t(state.lang, "fieldAutoSyncInterval");
  document.getElementById("lbl-auto-sync-help").textContent = t(state.lang, "fieldAutoSyncHelp");
  for (const option of document.getElementById("cfg-auto-sync-interval").children) {
    option.textContent = option.value === "0"
      ? t(state.lang, "autoSyncManual")
      : t(state.lang, "autoSyncMinutes").replace("{minutes}", option.value);
  }
  document.getElementById("lbl-push-interval").textContent = t(state.lang, "fieldPushInterval");
  document.getElementById("lbl-settings-logging").textContent = t(state.lang, "settingsLogging");
  document.getElementById("lbl-log-level").textContent = t(state.lang, "fieldLogLevel");
  document.getElementById("opt-log-off").textContent = t(state.lang, "logLevelOff");
  document.getElementById("opt-log-error").textContent = t(state.lang, "logLevelError");
  document.getElementById("opt-log-warn").textContent = t(state.lang, "logLevelWarn");
  document.getElementById("opt-log-info").textContent = t(state.lang, "logLevelInfo");
  document.getElementById("opt-log-debug").textContent = t(state.lang, "logLevelDebug");
  document.getElementById("lbl-log-max-size").textContent = t(state.lang, "fieldLogMaxSize");
  document.getElementById("lbl-log-max-files").textContent = t(state.lang, "fieldLogMaxFiles");
  document.getElementById("lbl-log-file").textContent = t(state.lang, "fieldLogFile");
  const viewLogsBtn = document.getElementById("view-logs-btn");
  const clearLogsBtn = document.getElementById("clear-logs-btn");
  viewLogsBtn.textContent = t(state.lang, viewLogsBtn.disabled ? "loadingLogs" : "viewLogs");
  clearLogsBtn.textContent = t(state.lang, clearLogsBtn.disabled ? "clearingLogs" : "clearLogs");
  const testBtn = document.getElementById("test-conn-btn");
  const saveBtn = document.getElementById("save-cfg-btn");
  testBtn.textContent = t(state.lang, testBtn.disabled ? "testing" : "testConnection");
  saveBtn.textContent = t(state.lang, saveBtn.disabled ? "saving" : "saveAndSync");

  renderLoggingState();
  renderTokenStatus();
  renderRefreshButton();
  renderRangeGroup();
  renderBreakdownTabs();
}

function renderRefreshButton() {
  const btn = document.getElementById("refresh-btn");
  btn.disabled = state.loading;
  btn.classList.toggle("spin", state.loading);
}

function renderRangeGroup() {
  const group = document.getElementById("range-group");
  group.replaceChildren();
  const keyMap = {
    today: "rangeToday",
    "7d": "range7d",
    "30d": "range30d",
    all: "rangeAll",
  };
  for (const r of RANGES) {
    const btn = el("button", state.range === r ? "opt on" : "opt", t(state.lang, keyMap[r]));
    btn.type = "button";
    btn.setAttribute("aria-pressed", String(state.range === r));
    btn.addEventListener("click", () => {
      if (state.range === r) {
        return;
      }
      state.range = r;
      renderRangeGroup();
      loadSummary();
    });
    group.appendChild(btn);
  }
}

function renderDeviceTabs(devices = []) {
  const container = document.getElementById("device-tabs");
  container.replaceChildren();

  const allBtn = el("button", state.device === "all" ? "opt on" : "opt", t(state.lang, "allDevices"));
  allBtn.type = "button";
  allBtn.setAttribute("role", "tab");
  allBtn.setAttribute("aria-selected", String(state.device === "all"));
  allBtn.addEventListener("click", () => {
    if (state.device !== "all") {
      state.device = "all";
      loadSummary();
    }
  });
  container.appendChild(allBtn);

  for (const dev of devices) {
    const isActive = state.device === dev.deviceId;
    const btn = el("button", isActive ? "opt on" : "opt");
    btn.type = "button";
    btn.setAttribute("role", "tab");
    btn.setAttribute("aria-selected", String(isActive));
    btn.title = dev.deviceId;
    btn.appendChild(el("span", `dot dot-${dev.status || "empty"}`));
    btn.appendChild(document.createTextNode(dev.displayName || dev.deviceId));
    btn.addEventListener("click", () => {
      if (state.device !== dev.deviceId) {
        state.device = dev.deviceId;
        loadSummary();
      }
    });
    container.appendChild(btn);
  }
}

function renderHeaderCost(summary) {
  const box = document.getElementById("usage-cost");
  box.replaceChildren();
  const count = (summary.devices || []).length;
  box.appendChild(el("b", "", formatUsd(summary.totals?.cost)));
  box.appendChild(el("span", "", `${t(state.lang, "estCostShort")} · ${formatDevicesCount(count)}`));
}

function renderBanners(summary) {
  const box = document.getElementById("banners");
  box.replaceChildren();

  if (state.requestError) {
    const err = el("div", "banner banner-warn");
    err.appendChild(el("span", "dot dot-error"));
    err.appendChild(el("span", "", state.requestError));
    box.appendChild(err);
  }

  if (summary.sync && !summary.sync.repoConfigured) {
    const info = el("div", "banner banner-info");
    info.appendChild(el("span", "dot dot-ok"));
    info.appendChild(el("span", "", t(state.lang, "notConfiguredHint")));
    const actionBtn = el("button", "banner-action", t(state.lang, "openSettingsAction"));
    actionBtn.type = "button";
    actionBtn.addEventListener("click", openSettingsDrawer);
    info.appendChild(actionBtn);
    box.appendChild(info);
  }

  const warnings = extractDeviceWarnings(summary.devices || []);
  for (const warn of warnings) {
    const div = el("div", "banner banner-warn");
    div.appendChild(el("span", `dot dot-${warn.status}`));
    const ts = warn.lastSyncedAt ? ` (${formatTimestamp(warn.lastSyncedAt, state.lang)})` : "";
    const prefix = t(state.lang, "warningPrefix");
    const sep = state.lang === "zh" ? "" : " ";
    div.appendChild(el("span", "", `${prefix}${sep}${warn.displayName}${ts}: ${warn.lastError}`));
    box.appendChild(div);
  }

  for (const banner of extractSyncBanners(summary.sync, warnings, state.lang)) {
    const div = el("div", "banner banner-warn");
    div.appendChild(el("span", `dot dot-${banner.status}`));
    div.appendChild(el("span", "", banner.text));
    box.appendChild(div);
  }
}

function renderKpis(summary) {
  const strip = document.getElementById("kpi-strip");
  strip.replaceChildren();
  const totals = summary.totals || {};
  const devices = summary.devices || [];
  const cacheTotal = (totals.cacheRead || 0) + (totals.cacheWrite || 0);
  const staleCount = devices.filter((d) => d.status === "stale" || d.status === "error").length;

  const costSub = staleCount > 0
    ? `${formatDevicesCount(devices.length)} · ${staleCount} ${t(state.lang, "cachedShort")}`
    : formatDevicesCount(devices.length);

  const tiles = [
    {
      value: formatCompactTokens(totals.totalTokens),
      label: t(state.lang, "kpiTotalTokens"),
      sub: `${formatCompactTokens(totals.input)} ${t(state.lang, "inShort")} · ${formatCompactTokens(totals.output)} ${t(state.lang, "outShort")} · ${formatCompactTokens(cacheTotal)} ${t(state.lang, "cacheShort")}`,
    },
    {
      value: formatCompactTokens(totals.cacheRead),
      label: t(state.lang, "kpiCache"),
      sub: `${t(state.lang, "kpiCacheHit")} ${formatPercent(totals.cacheHitRatio)} · ${formatCompactTokens(totals.cacheWrite)} ${t(state.lang, "writtenShort")}`,
    },
    {
      value: formatUsd(totals.cost),
      label: t(state.lang, "kpiCost"),
      sub: costSub,
      isCost: true,
    },
    {
      value: formatExactNumber(totals.calls),
      label: t(state.lang, "kpiRequests"),
      sub: `${formatExactNumber(totals.errors)} ${t(state.lang, "kpiErrorsSuffix")} · ${formatExactNumber(totals.excludedForwarded)} ${t(state.lang, "kpiForwardedSuffix")}`,
    },
  ];

  for (const item of tiles) {
    const tile = el("div", "kpi");
    tile.appendChild(el("b", item.isCost ? "cost-val" : "", item.value));
    tile.appendChild(el("span", "", item.label));
    tile.appendChild(el("small", "", item.sub));
    strip.appendChild(tile);
  }
}

function legacyTrend(summary) {
  const daily = summary.daily || [];
  return {
    bucket: "day",
    points: daily.map((entry) => ({
      ...entry,
      key: entry.day,
      label: typeof entry.day === "string" ? entry.day.slice(5) : String(entry.day || ""),
    })),
    dailyOnly: null,
    availability: "ok",
  };
}

function appendDailyOnlyNote(container, dailyOnly) {
  if (!dailyOnly) {
    return;
  }
  const text = [
    t(state.lang, "trendDailyOnly"),
    dailyOnly.day || "",
    `${formatCompactTokens(dailyOnly.totalTokens)} ${t(state.lang, "tokensUnit")}`,
    formatCallsLabel(dailyOnly.calls),
    formatUsd(dailyOnly.cost),
  ].filter(Boolean).join(" · ");
  container.appendChild(el("div", "trend-note", text));
}

function renderTrendChart(summary) {
  const container = document.getElementById("trend-container");
  const readout = document.getElementById("trend-readout");
  const peakEl = document.getElementById("trend-peak");
  container.replaceChildren();

  const trend = summary.trend && Array.isArray(summary.trend.points)
    ? summary.trend
    : legacyTrend(summary);
  const points = trend.points || [];
  const dailyOnly = trend.dailyOnly || null;
  const availability = trend.availability || "ok";

  const notices = [];
  if (state.chartStale) {
    notices.push(t(state.lang, "trendStale"));
  }
  if (availability === "partial") {
    notices.push(t(state.lang, "trendPartial"));
  }
  const noticeText = notices.join(" · ");
  const withNotices = (text) => (noticeText ? `${noticeText} · ${text}` : text);

  if (availability === "unavailable") {
    readout.textContent = noticeText;
    peakEl.textContent = "";
    container.appendChild(el("div", "empty-state", t(state.lang, "trendUnavailable")));
    return;
  }

  if (points.length === 0) {
    readout.textContent = noticeText;
    peakEl.textContent = "";
    const message = trend.bucket === "hour" && dailyOnly
      ? t(state.lang, "trendNoHourly")
      : t(state.lang, "trendEmpty");
    container.appendChild(el("div", "empty-state", message));
    appendDailyOnlyNote(container, dailyOnly);
    return;
  }

  const defaultReadout = withNotices(t(state.lang, "trendHint"));
  readout.textContent = defaultReadout;

  const peak = points.reduce((max, point) => Math.max(max, Number(point.totalTokens) || 0), 0);
  const scalePeak = Math.max(1, peak);
  peakEl.textContent = formatCompactTokens(peak);

  const bars = el("div", "bars");
  bars.setAttribute("role", "group");
  bars.setAttribute("aria-label", t(state.lang, "trendHeading"));
  bars.setAttribute("aria-describedby", "trend-keyboard-hint");
  const labels = el("div", "labels");
  const n = points.length;
  const every = trendLabelEvery(n);
  const axisLabels = buildTrendAxisModel(points, { bucket: trend.bucket, every });
  let activeIndex = Number.isInteger(state.trendFocusIndex) && state.trendFocusIndex >= 0 && state.trendFocusIndex < n
    ? state.trendFocusIndex
    : 0;
  state.trendFocusIndex = activeIndex;
  const barNodes = [];
  const detailTexts = [];

  const applyActiveBar = (nextIndex) => {
    activeIndex = nextIndex;
    state.trendFocusIndex = nextIndex;
    barNodes.forEach((node, nodeIndex) => {
      node.tabIndex = nodeIndex === nextIndex ? 0 : -1;
    });
  };

  points.forEach((point, idx) => {
    const total = Number(point.totalTokens) || 0;
    const output = Number(point.output) || 0;
    const promptPart = Math.max(0, total - output);

    const bar = el("div", "bar");
    const outEl = el("i", "out");
    const inEl = el("i", "in");
    outEl.style.height = `${(output > 0 ? Math.max(2, (output / scalePeak) * 100) : 0).toFixed(1)}%`;
    inEl.style.height = `${(promptPart > 0 ? Math.max(2, (promptPart / scalePeak) * 100) : 0).toFixed(1)}%`;
    bar.appendChild(outEl);
    bar.appendChild(inEl);

    const title = formatTrendPointTitle(point);
    const summaryText = isUnverifiedEmptyTrendPoint(point, availability)
      ? `${title} · ${t(state.lang, "trendNoVerifiedPoint")}`
      : `${title} · ${formatCompactTokens(total)} ${t(state.lang, "tokensUnit")} · ${formatCallsLabel(point.calls)} · ${formatUsd(point.cost)}`;
    bar.title = summaryText;
    barNodes.push(bar);
    detailTexts.push(summaryText);
    bars.appendChild(bar);

    const axis = axisLabels[idx];
    const labelNode = el("span");
    if (axis.show) {
      if (axis.compactLabel && axis.compactLabel !== axis.fullLabel) {
        labelNode.appendChild(el("span", "axis-full", axis.fullLabel));
        labelNode.appendChild(el("span", "axis-compact", axis.compactLabel));
      } else {
        labelNode.textContent = axis.fullLabel;
      }
    }
    labels.appendChild(labelNode);
  });

  barNodes.forEach((bar, idx) => {
    bar.tabIndex = idx === activeIndex ? 0 : -1;
    bar.setAttribute("role", "img");
    bar.setAttribute("aria-label", detailTexts[idx]);
    bar.setAttribute("aria-keyshortcuts", "ArrowLeft ArrowRight ArrowUp ArrowDown Home End");
    bar.addEventListener("focus", () => {
      applyActiveBar(idx);
      readout.textContent = withNotices(detailTexts[idx]);
    });
    bar.addEventListener("blur", (event) => {
      if (event.relatedTarget && bars.contains(event.relatedTarget)) {
        return;
      }
      readout.textContent = defaultReadout;
    });
    bar.addEventListener("keydown", (event) => {
      const target = trendFocusTarget(idx, event.key, n);
      if (target === null) {
        return;
      }
      event.preventDefault();
      applyActiveBar(target);
      barNodes[target].focus();
    });
    bar.addEventListener("mouseenter", () => {
      readout.textContent = withNotices(detailTexts[idx]);
    });
    bar.addEventListener("mouseleave", () => {
      const focusedIndex = barNodes.indexOf(document.activeElement);
      readout.textContent = focusedIndex >= 0
        ? withNotices(detailTexts[focusedIndex])
        : defaultReadout;
    });
  });

  container.appendChild(bars);
  container.appendChild(labels);
  appendDailyOnlyNote(container, dailyOnly);
}

function renderDevicesList(summary) {
  const box = document.getElementById("devices-list");
  box.replaceChildren();
  const devices = summary.devices || [];

  if (devices.length === 0) {
    box.appendChild(el("div", "empty-state", t(state.lang, "noRows")));
    return;
  }

  const allTotal = Math.max(1, devices.reduce((acc, d) => acc + (d.totals?.totalTokens || 0), 0));

  for (const dev of devices) {
    const isSelected = state.device === dev.deviceId;
    const row = el("div", isSelected ? "row stat clickable selected" : "row stat clickable");
    row.addEventListener("click", () => {
      state.device = state.device === dev.deviceId ? "all" : dev.deviceId;
      loadSummary();
    });

    const ic = el("span", "ic");
    ic.appendChild(svgIcon(ICON_DEVICE));
    row.appendChild(ic);

    const who = el("div", "who");
    const nameLine = el("div", "name-line");
    nameLine.appendChild(el("span", `dot dot-${dev.status || "empty"}`));
    const nameEl = el("span", "name", dev.displayName || dev.deviceId);
    nameEl.title = dev.deviceId;
    nameLine.appendChild(nameEl);
    if (dev.isLocal) {
      nameLine.appendChild(el("span", "pill-tag", t(state.lang, "thisMachine")));
    }
    if (dev.status === "stale" || dev.status === "error") {
      const tag = el("span", `pill-tag ${dev.status}`, statusLabel(dev.status, state.lang));
      if (dev.lastError) {
        tag.title = dev.lastError;
      }
      nameLine.appendChild(tag);
    }
    who.appendChild(nameLine);

    const subText = [
      formatTimestamp(dev.lastSyncedAt, state.lang),
      formatCoverageWindow(dev.coverage),
      formatCallsLabel(dev.totals?.calls),
    ].join(" · ");
    who.appendChild(el("div", "sub", subText));
    row.appendChild(who);

    const share = el("div", "share");
    const fill = el("i");
    const devTokens = dev.totals?.totalTokens || 0;
    fill.style.width = `${devTokens > 0 ? Math.max(1.5, (devTokens / allTotal) * 100).toFixed(1) : "0"}%`;
    share.appendChild(fill);
    row.appendChild(share);

    const num = el("div", "num");
    num.appendChild(el("b", "", formatCompactTokens(devTokens)));
    num.appendChild(el(
      "small",
      "",
      `${formatCompactTokens(dev.totals?.input)} ${t(state.lang, "inShort")} · ${formatCompactTokens(dev.totals?.output)} ${t(state.lang, "outShort")} · ${formatCompactTokens(dev.totals?.cacheRead)} ${t(state.lang, "cachedShort")}`,
    ));
    row.appendChild(num);

    row.appendChild(el("div", "cost", formatUsd(dev.totals?.cost)));
    box.appendChild(row);
  }
}

function renderBreakdownTabs() {
  const container = document.getElementById("breakdown-tabs");
  container.replaceChildren();
  const labelKey = {
    agents: "topAgentsHeading",
    models: "topModelsHeading",
    providers: "topProvidersHeading",
  };
  for (const tab of BREAKDOWN_TABS) {
    const active = state.breakdownTab === tab;
    const btn = el("button", active ? "opt on" : "opt", t(state.lang, labelKey[tab]));
    btn.type = "button";
    btn.setAttribute("role", "tab");
    btn.setAttribute("aria-selected", String(active));
    btn.addEventListener("click", () => {
      if (state.breakdownTab === tab) {
        return;
      }
      state.breakdownTab = tab;
      renderBreakdownTabs();
      if (state.summary) {
        renderBreakdownList(state.summary);
      }
    });
    container.appendChild(btn);
  }
}

function renderBreakdownList(summary) {
  const box = document.getElementById("breakdown-list");
  box.replaceChildren();

  let rows = [];
  let iconPath = ICON_AGENT;
  let monoName = false;
  if (state.breakdownTab === "models") {
    rows = summary.topModels || [];
    iconPath = ICON_MODEL;
    monoName = true;
  } else if (state.breakdownTab === "providers") {
    rows = summary.topProviders || [];
    iconPath = ICON_PROVIDER;
    monoName = true;
  } else {
    rows = summary.topAgents || [];
    iconPath = ICON_AGENT;
  }

  if (rows.length === 0) {
    box.appendChild(el("div", "empty-state", t(state.lang, "noRows")));
    return;
  }

  const denom = Math.max(1, Number(summary.totals?.totalTokens) || 0);

  for (const item of rows.slice(0, 12)) {
    const row = el("div", "row stat");
    const ic = el("span", "ic");
    let logoKey = "";
    if (state.breakdownTab === "models") {
      logoKey = vendorIconForModel(item.name);
    } else if (state.breakdownTab === "providers") {
      logoKey = vendorIconForProvider(item.name);
    } else {
      logoKey = vendorIconForAgent(item.name);
    }
    ic.appendChild(logoKey ? vendorIcon(logoKey) : svgIcon(iconPath));
    row.appendChild(ic);

    const who = el("div", "who");
    const nameLine = el("div", "name-line");
    const nameEl = el("span", monoName ? "name mono" : "name", item.name);
    nameEl.title = item.name;
    nameLine.appendChild(nameEl);
    who.appendChild(nameLine);

    const tokens = Number(item.totalTokens) || 0;
    const pct = ((tokens / denom) * 100).toFixed(1);
    who.appendChild(el("div", "sub", `${formatCallsLabel(item.calls)} · ${pct}%`));
    row.appendChild(who);

    const share = el("div", "share");
    const fill = el("i");
    fill.style.width = `${tokens > 0 ? Math.max(1.5, (tokens / denom) * 100).toFixed(1) : "0"}%`;
    share.appendChild(fill);
    row.appendChild(share);

    const num = el("div", "num");
    num.appendChild(el("b", "", formatCompactTokens(tokens)));
    num.appendChild(el(
      "small",
      "",
      `${formatCompactTokens(item.input)} ${t(state.lang, "inShort")} · ${formatCompactTokens(item.output)} ${t(state.lang, "outShort")} · ${formatCompactTokens(item.cacheRead)} ${t(state.lang, "cachedShort")}`,
    ));
    row.appendChild(num);

    row.appendChild(el("div", "cost", formatUsd(item.cost)));
    box.appendChild(row);
  }
}

function renderSyncFooter(summary) {
  const footer = document.getElementById("sync-footer");
  footer.replaceChildren();

  const repoInfo = state.config?.repo
    ? `${t(state.lang, "relayRepoPrefix")} ${state.config.repo}${state.config.branch ? ` (${state.config.branch})` : ""}`
    : t(state.lang, "relayLocalOnly");
  footer.appendChild(el("span", state.config?.repo ? "mono" : "", repoInfo));

  footer.appendChild(el("span", "", formatSyncFooterMeta(summary.sync, state.lang)));
}

function renderDashboard({ footerOnly = false } = {}) {
  const summary = state.summary;
  if (!summary) {
    return;
  }
  if (state.summarySelection !== summarySelectionKey(state.range, state.device)) {
    state.summary = null;
    state.summarySelection = null;
    state.chartStale = false;
    renderSummaryPlaceholder("trendUnavailable", "summaryUnavailable");
    return;
  }

  if (!footerOnly) {
    renderHeaderCost(summary);
    renderDeviceTabs(summary.devices || []);
    renderBanners(summary);
    renderKpis(summary);
    renderTrendChart(summary);
    renderDevicesList(summary);
    renderBreakdownList(summary);
  }
  renderSyncFooter(summary);
}

function renderSummaryPlaceholder(kpiKey, chartKey) {
  document.getElementById("usage-cost").replaceChildren();
  renderDeviceTabs(state.deviceChoices || []);
  renderBanners({ devices: [], sync: state.sync || null });
  document.getElementById("kpi-strip").replaceChildren(el("div", "empty-state", t(state.lang, kpiKey)));
  const container = document.getElementById("trend-container");
  container.replaceChildren(el("div", "empty-state", t(state.lang, chartKey)));
  document.getElementById("trend-readout").textContent = "";
  document.getElementById("trend-peak").textContent = "";
  document.getElementById("devices-list").replaceChildren(el("div", "empty-state", t(state.lang, "noRows")));
  document.getElementById("breakdown-list").replaceChildren(el("div", "empty-state", t(state.lang, "noRows")));
  document.getElementById("sync-footer").replaceChildren();
}

function renderSummaryPending() {
  renderSummaryPlaceholder("trendLoading", "trendLoading");
}

function renderSummaryUnavailable() {
  renderSummaryPlaceholder("summaryUnavailable", "trendUnavailable");
}

function handleSummarySuccess(gen, reqRange, reqDevice, result) {
  if (!applySummaryResult(state, {
    gen,
    range: reqRange,
    device: reqDevice,
    result,
  })) {
    return;
  }
  state.sync = result.sync || state.sync || null;
  renderDashboard();
}

function handleSummaryFailure(gen, reqRange, reqDevice, message) {
  const outcome = failSummaryRequest(state, {
    gen,
    range: reqRange,
    device: reqDevice,
    message,
  });
  if (outcome === "retained") {
    renderDashboard();
  } else if (outcome === "unavailable") {
    renderSummaryUnavailable();
  }
}

function setFeedback(text, kind = "ok") {
  const box = document.getElementById("drawer-feedback");
  if (!text) {
    box.className = "feedback hidden";
    box.textContent = "";
    return;
  }
  box.className = `feedback ${kind}`;
  box.textContent = text;
}

function renderLoggingState() {
  const levelSelect = document.getElementById("cfg-log-level");
  const sizeSelect = document.getElementById("cfg-log-max-size");
  const filesSelect = document.getElementById("cfg-log-max-files");
  const helpNode = document.getElementById("lbl-log-level-help");
  const retentionHelpNode = document.getElementById("lbl-log-retention-help");
  const fileInput = document.getElementById("cfg-log-file");

  const effectiveLevel = resolveUiEffectiveLogLevel({
    draftLevel: levelSelect.value || "off",
    config: state.config,
  });
  const disabled = effectiveLevel === "off";
  sizeSelect.disabled = disabled;
  filesSelect.disabled = disabled;

  if (state.config?.logDisabledReason) {
    helpNode.textContent = t(state.lang, "logTargetDisabledNote");
  } else if (state.config?.logLevelSource === "env") {
    helpNode.textContent = t(state.lang, "fieldLogLevelEnvNote");
  } else if (state.config?.logLevelEnvWarning) {
    helpNode.textContent = t(state.lang, "fieldLogLevelEnvInvalid");
  } else {
    helpNode.textContent = "";
  }

  retentionHelpNode.textContent = formatLogRetentionHint(sizeSelect.value, filesSelect.value, state.lang);
  fileInput.value = state.config?.logDisabledReason
    ? t(state.lang, "logFileUnavailable")
    : (state.config?.logFilePath || "");
}

function populateSettingsForm(cfg) {
  state.config = cfg;
  state.clearTokenRequested = false;
  state.langPref = cfg.lang || "auto";

  document.getElementById("cfg-lang").value = state.langPref;
  document.getElementById("cfg-device-id").value = cfg.deviceId || "";
  document.getElementById("cfg-device-name").value = cfg.deviceName || "";
  document.getElementById("cfg-repo").value = cfg.repo || "";
  document.getElementById("cfg-branch").value = cfg.branch || "";
  document.getElementById("cfg-prefix").value = cfg.prefix || "devices";
  document.getElementById("cfg-token").value = "";
  document.getElementById("cfg-push-enabled").checked = cfg.pushEnabled !== false;
  document.getElementById("cfg-filter-forwarded").checked = cfg.filterForwarded !== false;
  document.getElementById("cfg-auto-sync-interval").value = String(cfg.autoSyncIntervalMin ?? DEFAULT_AUTO_SYNC_INTERVAL);
  document.getElementById("cfg-push-interval").value = String(cfg.pushIntervalSec || 300);
  document.getElementById("cfg-log-level").value = cfg.logLevel || "off";
  document.getElementById("cfg-log-max-size").value = String(cfg.logMaxSizeMb || 2);
  document.getElementById("cfg-log-max-files").value = String(cfg.logMaxFiles || 3);

  renderLoggingState();
  renderTokenStatus();
  if (state.summary) {
    renderSyncFooter(state.summary);
  }
}

function renderTokenStatus() {
  const cfg = state.config;
  const hint = document.getElementById("token-hint");
  const clearBtn = document.getElementById("clear-token-btn");
  const canClear = Boolean(cfg?.tokenConfigured && cfg.tokenSource !== "env" && !state.clearTokenRequested);
  clearBtn.classList.toggle("hidden", !canClear);
  if (cfg?.tokenSource === "env") {
    hint.textContent = `${t(state.lang, "fieldTokenEnvNote")} (${cfg.tokenHint})`;
  } else {
    hint.textContent = canClear ? `${t(state.lang, "tokenConfiguredPrefix")} ${cfg.tokenHint}` : "";
  }
}

function selectSettingsTab(selectedTab) {
  for (const tab of document.getElementById("settings-tabs").children) {
    const active = tab === selectedTab;
    tab.classList.toggle("on", active);
    tab.setAttribute("aria-selected", String(active));
    tab.tabIndex = active ? 0 : -1;
    document.getElementById(tab.getAttribute("aria-controls")).classList.toggle("hidden", !active);
  }
  document.getElementById("test-conn-btn").classList.toggle("hidden", selectedTab.id !== "settings-tab-repo");
  selectedTab.focus();
}

function isSettingsDrawerOpen() {
  const drawer = document.getElementById("settings-drawer");
  return Boolean(drawer && !drawer.classList.contains("hidden"));
}

function isCurrentSettingsSession(generation) {
  return generation === state.settingsGen && isSettingsDrawerOpen();
}

function restoreSettingsFocus() {
  const target = state.settingsReturnFocus;
  state.settingsReturnFocus = null;
  const canFocus = (node) => Boolean(
    node
    && typeof node.focus === "function"
    && node !== document.body
    && document.body?.contains(node),
  );
  if (canFocus(target)) {
    target.focus();
    return;
  }
  const settingsBtn = document.getElementById("settings-btn");
  if (canFocus(settingsBtn)) {
    settingsBtn.focus();
  }
}

async function openSettingsDrawer() {
  if (isSettingsDrawerOpen()) {
    return;
  }
  state.settingsGen += 1;
  state.settingsReturnFocus = document.activeElement || null;
  const form = document.getElementById("settings-form");
  form.setAttribute("inert", "");
  form.classList.remove("settings-load-error");
  setFeedback("");
  document.getElementById("drawer-backdrop").classList.remove("hidden");
  document.getElementById("settings-drawer").classList.remove("hidden");
  document.getElementById("drawer-close").focus();

  const load = apiFetch("./api/config");
  state.settingsLoad = load;
  try {
    const cfg = await load;
    if (state.settingsLoad === load) {
      populateSettingsForm(cfg);
    }
  } catch (err) {
    if (state.settingsLoad === load) {
      form.classList.add("settings-load-error");
      setFeedback(err.message, "err");
    }
  } finally {
    if (state.settingsLoad === load) {
      state.settingsLoad = null;
      form.removeAttribute("inert");
      if (!form.classList.contains("settings-load-error")) {
        document.getElementById("settings-advanced").removeAttribute("open");
        document.getElementById("settings-logging").removeAttribute("open");
        const preview = document.getElementById("log-preview");
        preview.classList.add("hidden");
        preview.textContent = "";
        selectSettingsTab(document.getElementById("settings-tab-general"));
      }
    }
  }
}

function closeSettingsDrawer() {
  const wasOpen = isSettingsDrawerOpen();
  state.settingsLoad = null;
  document.getElementById("drawer-backdrop").classList.add("hidden");
  document.getElementById("settings-drawer").classList.add("hidden");
  if (wasOpen) {
    state.settingsGen += 1;
    restoreSettingsFocus();
  }
}

async function loadConfigMeta() {
  try {
    const cfg = await apiFetch("./api/config");
    state.config = cfg;
    state.langPref = cfg.lang || "auto";
    const nextLang = state.queryLang || resolveEffectiveLang(state.langPref);
    const languageChanged = nextLang !== state.lang;
    if (languageChanged) {
      state.lang = nextLang;
      renderStaticText();
    }
    renderDashboard({ footerOnly: !languageChanged });
  } catch {
    // Non-fatal metadata fetch.
  }
}

async function syncLocalOnBoot() {
  if (state.loading) {
    return;
  }
  state.loading = true;
  renderRefreshButton();
  const gen = ++state.requestGen;
  const reqRange = state.range;
  const reqDevice = state.device;
  const { invalidated } = beginSummaryRequest(state, { range: reqRange, device: reqDevice, gen });
  if (invalidated) {
    renderSummaryPending();
  }
  try {
    const result = await apiFetch("./api/refresh", {
      method: "POST",
      body: {
        range: reqRange,
        device: reqDevice,
        push: false,
        pull: false,
      },
    });
    if (result.summary) {
      handleSummarySuccess(gen, reqRange, reqDevice, result.summary);
    }
  } catch (err) {
    handleSummaryFailure(gen, reqRange, reqDevice, err.message);
  } finally {
    state.loading = false;
    renderRefreshButton();
  }
}

async function syncRemoteIfStale({ alwaysFetch = false, skipIngest = false } = {}) {
  if (state.backgroundPulling) {
    return;
  }
  if (!alwaysFetch && (!state.config?.repo || (state.config?.autoSyncIntervalMin ?? DEFAULT_AUTO_SYNC_INTERVAL) <= 0)) {
    return;
  }
  state.backgroundPulling = true;
  const reqRange = state.range;
  const reqDevice = state.device;
  const startGen = state.requestGen;
  try {
    const result = await apiFetch("./api/refresh", {
      method: "POST",
      body: {
        range: reqRange,
        device: reqDevice,
        push: false,
        pull: false,
        pullIfStale: true,
        ...(skipIngest ? { ingest: false } : {}),
      },
    });
    const saving = Boolean(document.getElementById("save-cfg-btn")?.disabled);
    const canApplyDirectly = !state.loading
      && !saving
      && state.range === reqRange
      && state.device === reqDevice
      && state.requestGen === startGen
      && state.pendingSelection === null;
    if (canApplyDirectly) {
      if (result.summary) {
        const applyGen = ++state.requestGen;
        beginSummaryRequest(state, { range: reqRange, device: reqDevice, gen: applyGen });
        handleSummarySuccess(applyGen, reqRange, reqDevice, result.summary);
      }
    } else if (!state.loading && !saving && result.pull && !result.pull.skipped) {
      await loadSummary();
    }
  } catch (err) {
    if (err?.code === "SESSION_EXPIRED") {
      state.requestError = err.message;
      renderBanners(state.summary || { devices: [], sync: state.sync || null });
    }
    // Non-fatal background refresh; retain existing dashboard view.
  } finally {
    state.backgroundPulling = false;
  }
}

async function loadSummary() {
  const gen = ++state.requestGen;
  const reqRange = state.range;
  const reqDevice = state.device;
  const { invalidated } = beginSummaryRequest(state, { range: reqRange, device: reqDevice, gen });
  if (invalidated) {
    renderSummaryPending();
  }
  try {
    const qs = new URLSearchParams({ range: reqRange, device: reqDevice });
    const result = await apiFetch(`./api/summary?${qs.toString()}`);
    handleSummarySuccess(gen, reqRange, reqDevice, result);
  } catch (err) {
    handleSummaryFailure(gen, reqRange, reqDevice, err.message);
  }
}

async function triggerRefresh() {
  if (state.loading) {
    return;
  }
  state.loading = true;
  renderRefreshButton();
  const gen = ++state.requestGen;
  const reqRange = state.range;
  const reqDevice = state.device;
  const { invalidated } = beginSummaryRequest(state, { range: reqRange, device: reqDevice, gen });
  if (invalidated) {
    renderSummaryPending();
  }
  try {
    const result = await apiFetch("./api/refresh", {
      method: "POST",
      body: { range: reqRange, device: reqDevice },
    });
    if (result.summary) {
      handleSummarySuccess(gen, reqRange, reqDevice, result.summary);
    }
  } catch (err) {
    handleSummaryFailure(gen, reqRange, reqDevice, err.message);
  } finally {
    state.loading = false;
    renderRefreshButton();
  }
}

function readFormPayload() {
  const payload = {
    lang: document.getElementById("cfg-lang").value || "auto",
    deviceName: document.getElementById("cfg-device-name").value.trim(),
    repo: document.getElementById("cfg-repo").value.trim(),
    branch: document.getElementById("cfg-branch").value.trim(),
    prefix: document.getElementById("cfg-prefix").value.trim() || "devices",
    pushEnabled: document.getElementById("cfg-push-enabled").checked,
    filterForwarded: document.getElementById("cfg-filter-forwarded").checked,
    autoSyncIntervalMin: Number(document.getElementById("cfg-auto-sync-interval").value || DEFAULT_AUTO_SYNC_INTERVAL),
    pushIntervalSec: Number(document.getElementById("cfg-push-interval").value) || 300,
    logLevel: document.getElementById("cfg-log-level").value || "off",
    logMaxSizeMb: Number(document.getElementById("cfg-log-max-size").value) || 2,
    logMaxFiles: Number(document.getElementById("cfg-log-max-files").value) || 3,
  };
  const tokenInput = document.getElementById("cfg-token").value.trim();
  if (tokenInput) {
    payload.githubToken = tokenInput;
  } else if (state.clearTokenRequested) {
    payload.clearToken = true;
  }
  return payload;
}

async function handleViewLogs() {
  const btn = document.getElementById("view-logs-btn");
  const preview = document.getElementById("log-preview");
  if (btn.disabled || state.logClearInFlight) {
    return;
  }
  const generation = ++state.logPreviewGen;
  const settingsGeneration = state.settingsGen;
  btn.disabled = true;
  btn.textContent = t(state.lang, "loadingLogs");
  try {
    const res = await apiFetch("./api/logs?limit=200", { allowSessionReload: false });
    if (generation !== state.logPreviewGen || !isCurrentSettingsSession(settingsGeneration)) {
      return;
    }
    if (res?.unstable) {
      setFeedback(t(state.lang, "logReadUnstable"), "err");
      return;
    }
    const entries = Array.isArray(res?.entries) ? res.entries : [];
    preview.classList.remove("hidden");
    preview.textContent = entries.length > 0
      ? entries.map((entry) => formatLogPreviewLine(entry)).join("\n")
      : t(state.lang, "noLogsYet");
  } catch (err) {
    if (generation === state.logPreviewGen && isCurrentSettingsSession(settingsGeneration)) {
      setFeedback(`${t(state.lang, "logLoadFailed")}: ${err.message}`, "err");
    }
  } finally {
    if (generation === state.logPreviewGen) {
      btn.textContent = t(state.lang, "viewLogs");
      if (!state.logClearInFlight) {
        btn.disabled = false;
      }
    }
  }
}

async function handleClearLogs() {
  const btn = document.getElementById("clear-logs-btn");
  const preview = document.getElementById("log-preview");
  const viewBtn = document.getElementById("view-logs-btn");
  if (btn.disabled || state.logClearInFlight) {
    return;
  }
  const generation = ++state.logPreviewGen;
  const settingsGeneration = state.settingsGen;
  state.logClearInFlight = true;
  viewBtn.disabled = true;
  viewBtn.textContent = t(state.lang, "viewLogs");
  btn.disabled = true;
  btn.textContent = t(state.lang, "clearingLogs");
  try {
    await apiFetch("./api/logs/clear", {
      method: "POST",
      allowSessionReload: false,
      body: {},
    });
    if (generation === state.logPreviewGen && isCurrentSettingsSession(settingsGeneration)) {
      preview.classList.remove("hidden");
      preview.textContent = t(state.lang, "noLogsYet");
      setFeedback(t(state.lang, "logsCleared"), "ok");
    }
  } catch (err) {
    if (generation === state.logPreviewGen && isCurrentSettingsSession(settingsGeneration)) {
      setFeedback(`${t(state.lang, "logClearFailed")}: ${err.message}`, "err");
    }
  } finally {
    state.logClearInFlight = false;
    viewBtn.disabled = false;
    btn.disabled = false;
    btn.textContent = t(state.lang, "clearLogs");
  }
}

async function handleTestConnection() {
  const btn = document.getElementById("test-conn-btn");
  btn.disabled = true;
  btn.textContent = t(state.lang, "testing");
  setFeedback("");
  try {
    const payload = readFormPayload();
    const res = await apiFetch("./api/test-connection", {
      method: "POST",
      allowSessionReload: false,
      body: {
        repo: payload.repo,
        branch: payload.branch,
        prefix: payload.prefix,
        githubToken: payload.githubToken,
      },
    });
    setFeedback(formatTestConnectionFeedback(res, state.lang), "ok");
  } catch (err) {
    setFeedback(err.message, "err");
  } finally {
    btn.disabled = false;
    btn.textContent = t(state.lang, "testConnection");
  }
}

async function handleSaveSettings(event) {
  event?.preventDefault?.();
  const btn = document.getElementById("save-cfg-btn");
  if (btn.disabled) {
    return;
  }
  btn.disabled = true;
  btn.textContent = t(state.lang, "saving");
  setFeedback("");
  const settingsGeneration = state.settingsGen;
  const settingsAlive = () => isCurrentSettingsSession(settingsGeneration);
  let refreshGen = null;
  let refreshRange = null;
  let refreshDevice = null;
  try {
    const payload = readFormPayload();
    const saved = await apiFetch("./api/config", {
      method: "POST",
      allowSessionReload: false,
      body: payload,
    });
    if (settingsAlive()) {
      populateSettingsForm(saved);
    }

    refreshRange = state.range;
    refreshDevice = state.device;
    refreshGen = ++state.requestGen;
    const { invalidated } = beginSummaryRequest(state, {
      range: refreshRange,
      device: refreshDevice,
      gen: refreshGen,
    });
    if (invalidated) {
      renderSummaryPending();
    }

    const refreshed = await apiFetch("./api/refresh", {
      method: "POST",
      body: { range: refreshRange, device: refreshDevice },
    });
    if (refreshed.summary) {
      handleSummarySuccess(refreshGen, refreshRange, refreshDevice, refreshed.summary);
    }
    const pullDeviceErrors = Object.values(refreshed.pull?.devices || {})
      .map((entry) => entry?.error)
      .filter(Boolean);
    const syncErrors = Array.from(new Set([
      refreshed.local?.error,
      refreshed.push?.error,
      refreshed.pull?.error,
      ...pullDeviceErrors,
    ].filter(Boolean)));
    const hasSyncFailure = syncErrors.length > 0
      || refreshed.local?.ok === false
      || refreshed.push?.ok === false
      || refreshed.pull?.ok === false;
    if (hasSyncFailure) {
      const message = syncErrors.length > 0
        ? syncErrors.join("; ")
        : (refreshed.summary?.sync?.lastPushError
          || refreshed.summary?.sync?.lastPullError
          || t(state.lang, "statusError"));
      if (settingsAlive()) {
        setFeedback(message, "err");
      }
    } else if (saved.retentionApplied === false) {
      if (settingsAlive()) {
        const reason = saved.retentionDeferredReason || "unknown";
        setFeedback(t(state.lang, "logRetentionDeferred").replace("{reason}", reason), "err");
      }
    } else if (settingsAlive()) {
      setFeedback(t(state.lang, "savedSuccess"), "ok");
      closeSettingsDrawer();
    }
  } catch (err) {
    if (refreshGen !== null) {
      handleSummaryFailure(refreshGen, refreshRange, refreshDevice, err.message);
    }
    if (settingsAlive()) {
      setFeedback(err.message, "err");
    }
  } finally {
    btn.disabled = false;
    btn.textContent = t(state.lang, "saveAndSync");
  }
}

function wireEvents() {
  const tabs = Array.from(document.getElementById("settings-tabs").children);
  tabs.forEach((tab, index) => {
    tab.addEventListener("click", () => selectSettingsTab(tab));
    tab.addEventListener("keydown", (event) => {
      let target;
      switch (event.key) {
        case "ArrowLeft":
          target = (index + tabs.length - 1) % tabs.length;
          break;
        case "ArrowRight":
          target = (index + 1) % tabs.length;
          break;
        case "Home":
          target = 0;
          break;
        case "End":
          target = tabs.length - 1;
          break;
        default:
          return;
      }
      event.preventDefault();
      selectSettingsTab(tabs[target]);
    });
  });
  document.getElementById("cfg-lang").addEventListener("change", async (event) => {
    const nextPref = event.target.value || "auto";
    state.langPref = nextPref;
    state.queryLang = "";
    state.lang = resolveEffectiveLang(nextPref);
    renderStaticText();
    renderDashboard();
    try {
      const saved = await apiFetch("./api/config", {
        method: "POST",
        allowSessionReload: false,
        body: { lang: nextPref },
      });
      state.config = saved;
    } catch (err) {
      if (err?.code === "SESSION_EXPIRED" && isSettingsDrawerOpen()) {
        setFeedback(err.message, "err");
      }
      // Keep live language switch even if persisting fails; Save & Sync will retry.
    }
  });
  document.getElementById("refresh-btn").addEventListener("click", triggerRefresh);
  document.getElementById("settings-btn").addEventListener("click", openSettingsDrawer);
  document.getElementById("drawer-close").addEventListener("click", closeSettingsDrawer);
  document.getElementById("drawer-backdrop").addEventListener("click", closeSettingsDrawer);
  document.getElementById("clear-token-btn").addEventListener("click", () => {
    state.clearTokenRequested = true;
    document.getElementById("cfg-token").value = "";
    renderTokenStatus();
  });
  document.getElementById("cfg-log-level").addEventListener("change", renderLoggingState);
  document.getElementById("cfg-log-max-size").addEventListener("change", renderLoggingState);
  document.getElementById("cfg-log-max-files").addEventListener("change", renderLoggingState);
  document.getElementById("view-logs-btn").addEventListener("click", handleViewLogs);
  document.getElementById("clear-logs-btn").addEventListener("click", handleClearLogs);
  document.getElementById("test-conn-btn").addEventListener("click", handleTestConnection);
  document.getElementById("save-cfg-btn").addEventListener("click", handleSaveSettings);
  document.getElementById("settings-form").addEventListener("submit", handleSaveSettings);
  document.getElementById("settings-form").addEventListener("keydown", (event) => {
    if (event.key !== "Enter") {
      return;
    }
    const tag = event.target?.tagName?.toUpperCase();
    if (tag === "INPUT") {
      handleSaveSettings(event);
    }
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      closeSettingsDrawer();
    }
  });
  document.addEventListener("visibilitychange", () => {
    const nowMs = Date.now();
    if (!shouldTriggerResumeRefresh({
      visible: document.visibilityState !== "hidden",
      loading: state.loading,
      settingsOpen: isSettingsDrawerOpen(),
      lastResumeMs: state.lastResumeRefreshMs,
      nowMs,
    })) {
      return;
    }
    state.lastResumeRefreshMs = nowMs;
    void syncRemoteIfStale({ alwaysFetch: true });
  });
}

async function bootDashboard() {
  applyThemeAndTokensFromQuery();
  renderStaticText();
  wireEvents();
  await Promise.all([loadConfigMeta(), loadSummary()]);
  await syncLocalOnBoot();
  // The boot local ingest already ran; the stale remote phase must not re-ingest.
  void syncRemoteIfStale({ skipIngest: true });
}

bootDashboard();
