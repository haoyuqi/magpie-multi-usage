import {
  buildDailyChartModel,
  extractDeviceWarnings,
  formatCompactTokens,
  formatCoverageWindow,
  formatExactNumber,
  formatPercent,
  formatTimestamp,
  formatUsd,
  resolveLang,
  statusLabel,
  t,
} from "./view-model.mjs";

const TOKEN_HEADER = "X-Multi-Usage-Token";
const SVG_NS = "http://www.w3.org/2000/svg";
const RANGES = ["today", "7d", "30d", "all"];

const state = {
  lang: "en",
  range: "7d",
  device: "all",
  loading: false,
  summary: null,
  config: null,
  clearTokenRequested: false,
  requestGen: 0,
};

function applyThemeAndTokensFromQuery() {
  const params = new URLSearchParams(window.location.search);
  const theme = params.get("theme");
  if (theme === "dark" || theme === "light") {
    document.documentElement.dataset.theme = theme;
  }

  const queryLang = params.get("lang");
  state.lang = resolveLang(queryLang || navigator.language || "en");

  const encodedTokens = params.get("tokens");
  if (encodedTokens) {
    try {
      const binary = atob(encodedTokens);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i += 1) {
        bytes[i] = binary.charCodeAt(i);
      }
      const parsed = JSON.parse(new TextDecoder().decode(bytes));
      if (parsed && typeof parsed === "object") {
        for (const [key, value] of Object.entries(parsed)) {
          if (/^--[a-zA-Z0-9-]+$/.test(key) && typeof value === "string") {
            document.documentElement.style.setProperty(key, value);
          }
        }
      }
    } catch {
      // Ignore malformed theme token payloads.
    }
  }
}

async function apiFetch(relativePath, { method = "GET", body } = {}) {
  const headers = {
    [TOKEN_HEADER]: String(window.__MULTI_USAGE_TOKEN__ || ""),
  };
  if (body !== undefined) {
    headers["Content-Type"] = "application/json";
  }
  const response = await fetch(relativePath, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await response.text();
  let json = {};
  try {
    json = text ? JSON.parse(text) : {};
  } catch {
    json = { error: text || `HTTP ${response.status}` };
  }
  if (!response.ok) {
    const err = new Error(json?.error || `Request failed (${response.status})`);
    err.status = response.status;
    err.payload = json;
    throw err;
  }
  return json;
}

function el(tag, className = "", text = "") {
  const node = document.createElement(tag);
  if (className) {
    node.className = className;
  }
  if (text !== "") {
    node.textContent = text;
  }
  return node;
}

function svgEl(tag, attrs = {}) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    node.setAttribute(k, String(v));
  }
  return node;
}

function renderStaticCopy() {
  const lang = state.lang;
  document.documentElement.lang = lang;
  document.title = t(lang, "title");
  document.getElementById("page-title").textContent = t(lang, "title");
  document.getElementById("page-subtitle").textContent = t(lang, "subtitle");
  document.getElementById("lang-btn").textContent = lang === "zh" ? "EN" : "中文";
  document.getElementById("settings-btn").textContent = t(lang, "settings");
  document.getElementById("devices-heading").textContent = t(lang, "devicesHeading");
  document.getElementById("trend-heading").textContent = t(lang, "trendHeading");
  document.getElementById("models-heading").textContent = t(lang, "topModelsHeading");
  document.getElementById("agents-heading").textContent = t(lang, "topAgentsHeading");

  document.getElementById("drawer-title").textContent = t(lang, "drawerTitle");
  document.getElementById("drawer-close").textContent = t(lang, "close");
  document.getElementById("lbl-device-id").textContent = t(lang, "fieldDeviceId");
  document.getElementById("lbl-device-name").textContent = t(lang, "fieldDeviceName");
  document.getElementById("lbl-repo").textContent = t(lang, "fieldRepo");
  document.getElementById("cfg-repo").placeholder = t(lang, "fieldRepoPlaceholder");
  document.getElementById("lbl-branch").textContent = t(lang, "fieldBranch");
  document.getElementById("cfg-branch").placeholder = t(lang, "fieldBranchPlaceholder");
  document.getElementById("lbl-prefix").textContent = t(lang, "fieldPrefix");
  document.getElementById("lbl-token").textContent = t(lang, "fieldToken");
  document.getElementById("cfg-token").placeholder = t(lang, "fieldTokenPlaceholder");
  document.getElementById("lbl-token-help").textContent = t(lang, "fieldTokenHelp");
  document.getElementById("clear-token-btn").textContent = t(lang, "clearToken");
  document.getElementById("lbl-push-enabled").textContent = t(lang, "fieldPushEnabled");
  document.getElementById("lbl-filter-forwarded").textContent = t(lang, "fieldFilterForwarded");
  document.getElementById("lbl-push-interval").textContent = t(lang, "fieldPushInterval");
  document.getElementById("test-conn-btn").textContent = t(lang, "testConnection");
  document.getElementById("save-cfg-btn").textContent = t(lang, "saveAndSync");

  renderRangeButtons();
  renderRefreshButton();
  renderTableHeaders();
  renderLegend();
}

function renderRefreshButton() {
  const btn = document.getElementById("refresh-btn");
  btn.disabled = state.loading;
  btn.textContent = state.loading ? t(state.lang, "refreshing") : t(state.lang, "refresh");
}

function renderRangeButtons() {
  const group = document.getElementById("range-group");
  group.replaceChildren();
  const labels = {
    today: t(state.lang, "rangeToday"),
    "7d": t(state.lang, "range7d"),
    "30d": t(state.lang, "range30d"),
    all: t(state.lang, "rangeAll"),
  };
  for (const r of RANGES) {
    const btn = el("button", r === state.range ? "active" : "", labels[r]);
    btn.type = "button";
    btn.addEventListener("click", () => {
      if (state.range !== r) {
        state.range = r;
        loadSummary();
      }
    });
    group.appendChild(btn);
  }
}

function renderTableHeaders() {
  const lang = state.lang;
  const deviceHeaders = [
    [t(lang, "colDevice"), ""],
    [t(lang, "colStatus"), ""],
    [t(lang, "colUpdated"), ""],
    [t(lang, "colCoverage"), ""],
    [t(lang, "colRequests"), "num"],
    [t(lang, "colInput"), "num"],
    [t(lang, "colOutput"), "num"],
    [t(lang, "colCacheRead"), "num"],
    [t(lang, "colCacheWrite"), "num"],
    [t(lang, "colCost"), "num"],
  ];
  const devRow = document.getElementById("devices-thead-row");
  devRow.replaceChildren(...deviceHeaders.map(([label, cls]) => el("th", cls, label)));

  const breakdownHeaders = [
    [t(lang, "colName"), ""],
    [t(lang, "colRequests"), "num"],
    [t(lang, "colTokens"), "num"],
    [t(lang, "colCost"), "num"],
  ];
  document.getElementById("models-thead-row").replaceChildren(
    ...breakdownHeaders.map(([label, cls]) => el("th", cls, label)),
  );
  document.getElementById("agents-thead-row").replaceChildren(
    ...breakdownHeaders.map(([label, cls]) => el("th", cls, label)),
  );
}

function renderLegend() {
  const legend = document.getElementById("chart-legend");
  legend.replaceChildren();
  const items = [
    ["input", t(state.lang, "legendInput")],
    ["output", t(state.lang, "legendOutput")],
    ["cacheRead", t(state.lang, "legendCacheRead")],
    ["cacheWrite", t(state.lang, "legendCacheWrite")],
  ];
  for (const [key, label] of items) {
    const item = el("span", "legend-item");
    item.appendChild(el("span", `swatch swatch-${key}`));
    item.appendChild(el("span", "", label));
    legend.appendChild(item);
  }
}

function renderDashboard() {
  const summary = state.summary;
  if (!summary) {
    return;
  }
  renderRangeButtons();
  renderDevicePills(summary);
  renderSyncMeta(summary);
  renderBanners(summary);
  renderKpis(summary);
  renderDevicesTable(summary);
  renderTrendChart(summary);
  renderBreakdownTable("models-tbody", summary.topModels || []);
  renderBreakdownTable("agents-tbody", summary.topAgents || []);
}

function renderDevicePills(summary) {
  const row = document.getElementById("device-pills");
  row.replaceChildren();

  const allBtn = el("button", state.device === "all" ? "pill active" : "pill", t(state.lang, "allDevices"));
  allBtn.type = "button";
  allBtn.addEventListener("click", () => {
    if (state.device !== "all") {
      state.device = "all";
      loadSummary();
    }
  });
  row.appendChild(allBtn);

  for (const dev of summary.devices || []) {
    const pill = el("button", state.device === dev.deviceId ? "pill active" : "pill");
    pill.type = "button";
    pill.title = dev.deviceId;
    pill.appendChild(el("span", `dot dot-${dev.status || "empty"}`));
    pill.appendChild(el("span", "", dev.displayName || dev.deviceId));
    if (dev.isLocal) {
      pill.appendChild(el("span", "tag", t(state.lang, "thisMachine")));
    }
    pill.addEventListener("click", () => {
      state.device = state.device === dev.deviceId ? "all" : dev.deviceId;
      loadSummary();
    });
    row.appendChild(pill);
  }
}

function renderSyncMeta(summary) {
  const meta = document.getElementById("sync-meta");
  const ts = summary.sync?.lastPullAt || summary.sync?.lastLocalSyncAt || null;
  meta.textContent = `${t(state.lang, "lastSynced")}: ${formatTimestamp(ts, state.lang)}`;
}

function renderBanners(summary) {
  const box = document.getElementById("banners");
  box.replaceChildren();

  if (!summary.sync?.repoConfigured) {
    const info = el("div", "banner banner-info");
    info.appendChild(el("span", "dot dot-ok"));
    info.appendChild(el("span", "", t(state.lang, "notConfiguredHint")));
    box.appendChild(info);
  }

  for (const warn of extractDeviceWarnings(summary.devices || [])) {
    const div = el("div", "banner banner-warn");
    div.appendChild(el("span", `dot dot-${warn.status}`));
    const ts = warn.lastSyncedAt ? ` (${formatTimestamp(warn.lastSyncedAt, state.lang)})` : "";
    div.appendChild(
      el("span", "", `${t(state.lang, "warningPrefix")} ${warn.displayName}${ts}: ${warn.lastError}`),
    );
    box.appendChild(div);
  }
}

function renderKpis(summary) {
  const grid = document.getElementById("kpi-grid");
  grid.replaceChildren();
  const totals = summary.totals || {};

  const cards = [
    {
      label: t(state.lang, "kpiRequests"),
      value: formatExactNumber(totals.calls),
      sub: `${formatExactNumber(totals.errors)} ${t(state.lang, "kpiErrorsSuffix")} · ${formatExactNumber(totals.excludedForwarded)} ${t(state.lang, "kpiForwardedSuffix")}`,
    },
    {
      label: t(state.lang, "kpiTotalTokens"),
      value: formatCompactTokens(totals.totalTokens),
      sub: t(state.lang, "kpiTokensFormula"),
      title: formatExactNumber(totals.totalTokens),
    },
    {
      label: t(state.lang, "kpiInputOutput"),
      value: `${formatCompactTokens(totals.input)} / ${formatCompactTokens(totals.output)}`,
      sub: `${formatExactNumber(totals.input)} / ${formatExactNumber(totals.output)}`,
    },
    {
      label: t(state.lang, "kpiCache"),
      value: `${formatCompactTokens(totals.cacheRead)} / ${formatCompactTokens(totals.cacheWrite)}`,
      sub: `${t(state.lang, "kpiCacheHit")}: ${formatPercent(totals.cacheHitRatio)}`,
    },
    {
      label: t(state.lang, "kpiCost"),
      value: formatUsd(totals.cost),
      sub: `${(summary.devices || []).length} ${t(state.lang, "devicesHeading").toLowerCase()}`,
    },
  ];

  for (const card of cards) {
    const node = el("div", "kpi-card");
    node.appendChild(el("div", "kpi-label", card.label));
    const val = el("div", "kpi-value", card.value);
    if (card.title) {
      val.title = card.title;
    }
    node.appendChild(val);
    node.appendChild(el("div", "kpi-sub", card.sub));
    grid.appendChild(node);
  }
}

function renderDevicesTable(summary) {
  const tbody = document.getElementById("devices-tbody");
  tbody.replaceChildren();
  const devices = summary.devices || [];

  if (devices.length === 0) {
    const tr = el("tr");
    const td = el("td", "empty-state", t(state.lang, "noRows"));
    td.colSpan = 10;
    tr.appendChild(td);
    tbody.appendChild(tr);
    return;
  }

  for (const dev of devices) {
    const tr = el("tr", state.device === dev.deviceId ? "clickable selected" : "clickable");
    tr.addEventListener("click", () => {
      state.device = state.device === dev.deviceId ? "all" : dev.deviceId;
      loadSummary();
    });

    const tdName = el("td");
    const nameWrap = el("span", "device-cell");
    nameWrap.title = dev.deviceId;
    nameWrap.appendChild(el("span", "", dev.displayName || dev.deviceId));
    if (dev.isLocal) {
      nameWrap.appendChild(el("span", "tag", t(state.lang, "thisMachine")));
    }
    tdName.appendChild(nameWrap);
    tr.appendChild(tdName);

    const tdStatus = el("td");
    const statusWrap = el("span", "status-cell");
    statusWrap.appendChild(el("span", `dot dot-${dev.status || "empty"}`));
    statusWrap.appendChild(el("span", "", statusLabel(dev.status, state.lang)));
    if (dev.lastError) {
      statusWrap.title = dev.lastError;
    }
    tdStatus.appendChild(statusWrap);
    tr.appendChild(tdStatus);

    tr.appendChild(el("td", "muted", formatTimestamp(dev.lastSyncedAt, state.lang)));
    tr.appendChild(el("td", "mono muted", formatCoverageWindow(dev.coverage)));
    tr.appendChild(el("td", "num", formatExactNumber(dev.totals?.calls)));
    tr.appendChild(el("td", "num", formatCompactTokens(dev.totals?.input)));
    tr.appendChild(el("td", "num", formatCompactTokens(dev.totals?.output)));
    tr.appendChild(el("td", "num", formatCompactTokens(dev.totals?.cacheRead)));
    tr.appendChild(el("td", "num", formatCompactTokens(dev.totals?.cacheWrite)));
    tr.appendChild(el("td", "num", formatUsd(dev.totals?.cost)));
    tbody.appendChild(tr);
  }
}

function renderTrendChart(summary) {
  const container = document.getElementById("trend-container");
  container.replaceChildren();
  const daily = summary.daily || [];

  if (daily.length === 0) {
    container.appendChild(el("div", "empty-state", t(state.lang, "trendEmpty")));
    return;
  }

  const model = buildDailyChartModel(daily);
  const svg = svgEl("svg", {
    class: "trend-svg",
    viewBox: `0 0 ${model.width} ${model.height}`,
    role: "img",
    "aria-label": t(state.lang, "trendHeading"),
  });

  for (const tick of model.ticks) {
    svg.appendChild(svgEl("line", {
      class: "trend-gridline",
      x1: model.padLeft,
      x2: model.padLeft + model.plotWidth,
      y1: tick.y,
      y2: tick.y,
    }));
    const label = svgEl("text", {
      class: "trend-axis-label",
      x: model.padLeft - 6,
      y: tick.y + 3,
      "text-anchor": "end",
    });
    label.textContent = tick.label;
    svg.appendChild(label);
  }

  for (const bar of model.bars) {
    const group = svgEl("g");
    const title = svgEl("title");
    title.textContent = `${bar.day}: ${formatCompactTokens(bar.totalTokens)} tokens (${formatExactNumber(bar.calls)} calls, ${formatUsd(bar.cost)})`;
    group.appendChild(title);

    for (const seg of bar.segments) {
      group.appendChild(svgEl("rect", {
        class: `bar-${seg.key}`,
        x: seg.x.toFixed(2),
        y: seg.y.toFixed(2),
        width: seg.width.toFixed(2),
        height: Math.max(1, seg.height).toFixed(2),
        rx: 1.5,
      }));
    }

    if (bar.showLabel) {
      const xLabel = svgEl("text", {
        class: "trend-axis-label",
        x: bar.labelX.toFixed(2),
        y: model.height - 8,
        "text-anchor": "middle",
      });
      xLabel.textContent = bar.shortDay;
      group.appendChild(xLabel);
    }

    svg.appendChild(group);
  }

  container.appendChild(svg);
}

function renderBreakdownTable(tbodyId, rows) {
  const tbody = document.getElementById(tbodyId);
  tbody.replaceChildren();

  if (!rows || rows.length === 0) {
    const tr = el("tr");
    const td = el("td", "empty-state", t(state.lang, "noRows"));
    td.colSpan = 4;
    tr.appendChild(td);
    tbody.appendChild(tr);
    return;
  }

  for (const item of rows.slice(0, 12)) {
    const tr = el("tr");
    tr.appendChild(el("td", "mono", item.name));
    tr.appendChild(el("td", "num", formatExactNumber(item.calls)));
    tr.appendChild(el("td", "num", formatCompactTokens(item.totalTokens)));
    tr.appendChild(el("td", "num", formatUsd(item.cost)));
    tbody.appendChild(tr);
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

function populateSettingsForm(cfg) {
  state.config = cfg;
  state.clearTokenRequested = false;

  document.getElementById("cfg-device-id").value = cfg.deviceId || "";
  document.getElementById("cfg-device-name").value = cfg.deviceName || "";
  document.getElementById("cfg-repo").value = cfg.repo || "";
  document.getElementById("cfg-branch").value = cfg.branch || "";
  document.getElementById("cfg-prefix").value = cfg.prefix || "devices";
  document.getElementById("cfg-token").value = "";
  document.getElementById("cfg-push-enabled").checked = cfg.pushEnabled !== false;
  document.getElementById("cfg-filter-forwarded").checked = cfg.filterForwarded !== false;
  document.getElementById("cfg-push-interval").value = String(cfg.pushIntervalSec || 300);

  const hint = document.getElementById("token-hint");
  const clearBtn = document.getElementById("clear-token-btn");
  if (cfg.tokenSource === "env") {
    hint.textContent = `${t(state.lang, "fieldTokenEnvNote")} (${cfg.tokenHint})`;
    clearBtn.classList.add("hidden");
  } else if (cfg.tokenConfigured) {
    hint.textContent = `${t(state.lang, "tokenConfiguredPrefix")} ${cfg.tokenHint}`;
    clearBtn.classList.remove("hidden");
  } else {
    hint.textContent = "";
    clearBtn.classList.add("hidden");
  }
}

async function openSettingsDrawer() {
  setFeedback("");
  document.getElementById("drawer-backdrop").classList.remove("hidden");
  document.getElementById("settings-drawer").classList.remove("hidden");
  try {
    const cfg = await apiFetch("./api/config");
    populateSettingsForm(cfg);
  } catch (err) {
    setFeedback(err.message, "err");
  }
}

function closeSettingsDrawer() {
  document.getElementById("drawer-backdrop").classList.add("hidden");
  document.getElementById("settings-drawer").classList.add("hidden");
}

async function loadSummary() {
  const gen = ++state.requestGen;
  const reqRange = state.range;
  const reqDevice = state.device;
  try {
    const qs = new URLSearchParams({ range: reqRange, device: reqDevice });
    const result = await apiFetch(`./api/summary?${qs.toString()}`);
    if (gen !== state.requestGen || state.range !== reqRange || state.device !== reqDevice) {
      return;
    }
    state.summary = result;
    renderDashboard();
  } catch (err) {
    if (gen !== state.requestGen) {
      return;
    }
    const banners = document.getElementById("banners");
    banners.replaceChildren(el("div", "banner banner-warn", err.message));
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
  try {
    const result = await apiFetch("./api/refresh", {
      method: "POST",
      body: { range: reqRange, device: reqDevice },
    });
    if (gen === state.requestGen && state.range === reqRange && state.device === reqDevice) {
      state.summary = result.summary;
      renderDashboard();
    } else {
      await loadSummary();
    }
  } catch (err) {
    if (gen === state.requestGen) {
      const banners = document.getElementById("banners");
      banners.replaceChildren(el("div", "banner banner-warn", err.message));
    }
  } finally {
    state.loading = false;
    renderRefreshButton();
  }
}

function wireEvents() {
  document.getElementById("lang-btn").addEventListener("click", () => {
    state.lang = state.lang === "zh" ? "en" : "zh";
    renderStaticCopy();
    renderDashboard();
    if (state.config) {
      populateSettingsForm(state.config);
    }
  });

  document.getElementById("refresh-btn").addEventListener("click", triggerRefresh);
  document.getElementById("settings-btn").addEventListener("click", openSettingsDrawer);
  document.getElementById("drawer-close").addEventListener("click", closeSettingsDrawer);
  document.getElementById("drawer-backdrop").addEventListener("click", closeSettingsDrawer);

  document.getElementById("clear-token-btn").addEventListener("click", () => {
    state.clearTokenRequested = true;
    document.getElementById("cfg-token").value = "";
    document.getElementById("token-hint").textContent = "";
    document.getElementById("clear-token-btn").classList.add("hidden");
  });

  document.getElementById("test-conn-btn").addEventListener("click", async () => {
    const btn = document.getElementById("test-conn-btn");
    btn.disabled = true;
    btn.textContent = t(state.lang, "testing");
    setFeedback("");
    try {
      const payload = {
        repo: document.getElementById("cfg-repo").value.trim(),
        branch: document.getElementById("cfg-branch").value.trim(),
        prefix: document.getElementById("cfg-prefix").value.trim(),
        githubToken: document.getElementById("cfg-token").value.trim(),
      };
      const res = await apiFetch("./api/test-connection", { method: "POST", body: payload });
      const permNote = res.canPush === false
        ? t(state.lang, "readOnlyNote")
        : res.canPush === true
          ? t(state.lang, "readWriteNote")
          : "";
      const branchNote = res.branchExists ? res.branch : `${res.branch} (${t(state.lang, "branchMissingWarning")})`;
      setFeedback(`${t(state.lang, "testSuccess")}: ${res.repo}@${branchNote}${permNote ? ` · ${permNote}` : ""}`, "ok");
    } catch (err) {
      setFeedback(err.message, "err");
    } finally {
      btn.disabled = false;
      btn.textContent = t(state.lang, "testConnection");
    }
  });

  document.getElementById("settings-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const saveBtn = document.getElementById("save-cfg-btn");
    saveBtn.disabled = true;
    saveBtn.textContent = t(state.lang, "saving");
    setFeedback("");
    try {
      const body = {
        deviceName: document.getElementById("cfg-device-name").value.trim(),
        repo: document.getElementById("cfg-repo").value.trim(),
        branch: document.getElementById("cfg-branch").value.trim(),
        prefix: document.getElementById("cfg-prefix").value.trim() || "devices",
        pushEnabled: document.getElementById("cfg-push-enabled").checked,
        filterForwarded: document.getElementById("cfg-filter-forwarded").checked,
        pushIntervalSec: Number(document.getElementById("cfg-push-interval").value) || 300,
      };
      const tokenValue = document.getElementById("cfg-token").value.trim();
      if (state.clearTokenRequested && !tokenValue) {
        body.clearToken = true;
      } else if (tokenValue) {
        body.githubToken = tokenValue;
      }

      const updatedCfg = await apiFetch("./api/config", { method: "POST", body });
      populateSettingsForm(updatedCfg);
      const gen = ++state.requestGen;
      const reqRange = state.range;
      const reqDevice = state.device;
      const refreshed = await apiFetch("./api/refresh", {
        method: "POST",
        body: { range: reqRange, device: reqDevice },
      });
      if (gen === state.requestGen && state.range === reqRange && state.device === reqDevice) {
        state.summary = refreshed.summary;
        renderDashboard();
      } else {
        await loadSummary();
      }

      const syncErrors = [];
      if (refreshed.local && refreshed.local.ok === false && refreshed.local.error) {
        syncErrors.push(`local: ${refreshed.local.error}`);
      }
      if (refreshed.push && refreshed.push.ok === false && refreshed.push.error) {
        syncErrors.push(`push: ${refreshed.push.error}`);
      }
      if (refreshed.pull && refreshed.pull.ok === false && refreshed.pull.error) {
        syncErrors.push(`pull: ${refreshed.pull.error}`);
      }

      if (syncErrors.length > 0) {
        setFeedback(`Settings saved, but sync reported errors: ${syncErrors.join(" | ")}`, "err");
      } else {
        setFeedback(t(state.lang, "savedSuccess"), "ok");
      }
    } catch (err) {
      setFeedback(err.message, "err");
    } finally {
      saveBtn.disabled = false;
      saveBtn.textContent = t(state.lang, "saveAndSync");
    }
  });
}

async function boot() {
  applyThemeAndTokensFromQuery();
  renderStaticCopy();
  wireEvents();
  await loadSummary();
  await triggerRefresh();
}

boot();
