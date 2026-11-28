/**
 * Pure dashboard view-model helpers, formatters, SVG stacked chart geometry,
 * and EN/ZH localization catalog for the Multi-Device Usage UI.
 */

export const MESSAGES = Object.freeze({
  en: Object.freeze({
    title: "Multi-Device Usage",
    subtitle: "Sanitized cross-device token aggregation via dedicated private GitHub relay",
    rangeToday: "Today",
    range7d: "7d",
    range30d: "30d",
    rangeAll: "All",
    allDevices: "All Devices",
    thisMachine: "This machine",
    refresh: "Refresh",
    refreshing: "Syncing...",
    settings: "Settings",
    lastSynced: "Last synced",
    never: "Never",
    kpiRequests: "Total Requests",
    kpiErrorsSuffix: "errors",
    kpiForwardedSuffix: "forwarded filtered",
    kpiTotalTokens: "Total Tokens",
    kpiTokensFormula: "Input + Output + Cache Read + Cache Write",
    kpiInputOutput: "Input / Output",
    kpiCache: "Cache Read / Write",
    kpiCacheHit: "Cache hit",
    kpiCost: "Estimated Cost",
    devicesHeading: "Devices",
    colDevice: "Device",
    colStatus: "Status",
    colUpdated: "Last Updated",
    colCoverage: "Coverage",
    colRequests: "Requests",
    colInput: "Input",
    colOutput: "Output",
    colCacheRead: "Cache Read",
    colCacheWrite: "Cache Write",
    colCost: "Cost",
    statusOk: "Synced",
    statusStale: "Stale",
    statusError: "Error",
    statusEmpty: "No Data",
    trendHeading: "Daily Token Trend",
    trendEmpty: "No usage data in the selected range.",
    legendInput: "Input",
    legendOutput: "Output",
    legendCacheRead: "Cache Read",
    legendCacheWrite: "Cache Write",
    topModelsHeading: "Top Models",
    topAgentsHeading: "Top Agents",
    colName: "Name",
    colTokens: "Total Tokens",
    noRows: "No records in this range.",
    warningPrefix: "Using cached snapshot for",
    notConfiguredHint: "Connect a dedicated private GitHub repository in Settings to sync usage across machines.",
    drawerTitle: "Relay Settings",
    close: "Close",
    fieldDeviceId: "Persistent Device ID",
    fieldDeviceName: "Device Display Name",
    fieldRepo: "Private GitHub Repository",
    fieldRepoPlaceholder: "owner/magpie-usage-stats",
    fieldBranch: "Branch (optional)",
    fieldBranchPlaceholder: "Default repository branch",
    fieldPrefix: "Folder Prefix",
    fieldToken: "GitHub Fine-grained PAT",
    fieldTokenPlaceholder: "Leave blank to keep existing token",
    fieldTokenHelp: "Requires a dedicated PRIVATE repo: Contents Read & Write to publish, or Read-only for view-only mode. Stored locally in 0600 credentials.json.",
    fieldTokenEnvNote: "Token is currently provided by MAGPIE_MULTI_USAGE_GITHUB_TOKEN.",
    tokenConfiguredPrefix: "Configured:",
    clearToken: "Clear token",
    fieldPushEnabled: "Publish this device's usage",
    fieldFilterForwarded: "Filter cross-Magpie forwarded calls (via)",
    fieldPushInterval: "Auto-push cooldown (seconds)",
    testConnection: "Test Connection",
    saveAndSync: "Save & Sync",
    testing: "Testing...",
    saving: "Saving...",
    testSuccess: "Private repository verified",
    savedSuccess: "Settings saved and synced.",
    branchMissingWarning: "default branch does not exist yet",
    readOnlyNote: "read-only token",
    readWriteNote: "read/write token",
  }),
  zh: Object.freeze({
    title: "多端用量",
    subtitle: "通过专用私有 GitHub 统计仓库汇总多台设备的脱敏 Token 用量",
    rangeToday: "今日",
    range7d: "7 天",
    range30d: "30 天",
    rangeAll: "全部",
    allDevices: "全部设备",
    thisMachine: "本机",
    refresh: "刷新同步",
    refreshing: "同步中...",
    settings: "设置",
    lastSynced: "最近同步",
    never: "从未",
    kpiRequests: "总请求数",
    kpiErrorsSuffix: "错误",
    kpiForwardedSuffix: "已过滤转发",
    kpiTotalTokens: "总 Token 数",
    kpiTokensFormula: "输入 + 输出 + 缓存读取 + 缓存写入",
    kpiInputOutput: "输入 / 输出",
    kpiCache: "缓存读取 / 写入",
    kpiCacheHit: "缓存命中率",
    kpiCost: "预估费用",
    devicesHeading: "设备明细",
    colDevice: "设备",
    colStatus: "状态",
    colUpdated: "最近更新",
    colCoverage: "数据范围",
    colRequests: "请求数",
    colInput: "输入",
    colOutput: "输出",
    colCacheRead: "缓存读取",
    colCacheWrite: "缓存写入",
    colCost: "费用",
    statusOk: "已同步",
    statusStale: "缓存旧数据",
    statusError: "异常",
    statusEmpty: "暂无数据",
    trendHeading: "每日 Token 趋势",
    trendEmpty: "所选时间范围内暂无用量数据。",
    legendInput: "输入",
    legendOutput: "输出",
    legendCacheRead: "缓存读取",
    legendCacheWrite: "缓存写入",
    topModelsHeading: "热门模型",
    topAgentsHeading: "热门 Agent",
    colName: "名称",
    colTokens: "总 Token",
    noRows: "当前范围暂无记录。",
    warningPrefix: "当前展示缓存快照：",
    notConfiguredHint: "请在「设置」中配置专用私有 GitHub 仓库以开启多端用量同步。",
    drawerTitle: "同步中继设置",
    close: "关闭",
    fieldDeviceId: "持久设备 ID",
    fieldDeviceName: "本机显示名称",
    fieldRepo: "专用私有 GitHub 仓库",
    fieldRepoPlaceholder: "owner/magpie-usage-stats",
    fieldBranch: "分支（可选）",
    fieldBranchPlaceholder: "默认使用仓库默认分支",
    fieldPrefix: "目录前缀",
    fieldToken: "GitHub Fine-grained PAT",
    fieldTokenPlaceholder: "留空以保留已保存令牌",
    fieldTokenHelp: "必须使用专用私有仓库：上报需 Contents Read & Write，只读查看只需 Read-only。令牌仅存于本机 0600 权限的 credentials.json。",
    fieldTokenEnvNote: "当前正使用环境变量 MAGPIE_MULTI_USAGE_GITHUB_TOKEN。",
    tokenConfiguredPrefix: "已配置：",
    clearToken: "清除令牌",
    fieldPushEnabled: "上报本机用量",
    fieldFilterForwarded: "过滤跨 Magpie 转发调用（via）",
    fieldPushInterval: "自动上报防抖间隔（秒）",
    testConnection: "测试连接",
    saveAndSync: "保存并同步",
    testing: "测试中...",
    saving: "保存中...",
    testSuccess: "私有仓库校验通过",
    savedSuccess: "设置已保存并完成同步。",
    branchMissingWarning: "分支尚未初始化",
    readOnlyNote: "只读权限",
    readWriteNote: "读写权限",
  }),
});

export function resolveLang(rawLang = "") {
  const lower = String(rawLang || "").trim().toLowerCase();
  return lower.startsWith("zh") ? "zh" : "en";
}

export function t(lang, key) {
  const dict = MESSAGES[resolveLang(lang)] || MESSAGES.en;
  return dict[key] ?? MESSAGES.en[key] ?? key;
}

export function formatCompactTokens(value) {
  const n = Number(value) || 0;
  const abs = Math.abs(n);
  if (abs >= 1e9) {
    return `${(n / 1e9).toFixed(2)}B`;
  }
  if (abs >= 1e6) {
    return `${(n / 1e6).toFixed(2)}M`;
  }
  if (abs >= 1e3) {
    return `${(n / 1e3).toFixed(1)}K`;
  }
  return String(Math.round(n));
}

export function formatExactNumber(value) {
  const n = Number(value) || 0;
  return Math.round(n).toLocaleString("en-US");
}

export function formatUsd(value) {
  const n = Number(value) || 0;
  if (n === 0) {
    return "$0.00";
  }
  if (n < 0.01) {
    return `$${n.toFixed(4)}`;
  }
  return `$${n.toFixed(2)}`;
}

export function formatPercent(ratio) {
  const n = Number(ratio) || 0;
  return `${(n * 100).toFixed(1)}%`;
}

export function formatCoverageWindow(coverage) {
  if (!coverage?.firstDay || !coverage?.lastDay) {
    return "—";
  }
  if (coverage.firstDay === coverage.lastDay) {
    return coverage.firstDay;
  }
  return `${coverage.firstDay} ~ ${coverage.lastDay}`;
}

export function formatTimestamp(isoString, lang = "en") {
  if (!isoString) {
    return t(lang, "never");
  }
  const date = new Date(isoString);
  if (Number.isNaN(date.getTime())) {
    return String(isoString);
  }
  const yyyy = date.getFullYear();
  const mm = String(date.getMonth() + 1).padStart(2, "0");
  const dd = String(date.getDate()).padStart(2, "0");
  const hh = String(date.getHours()).padStart(2, "0");
  const min = String(date.getMinutes()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd} ${hh}:${min}`;
}

export function statusLabel(status, lang = "en") {
  switch (status) {
    case "ok":
      return t(lang, "statusOk");
    case "stale":
      return t(lang, "statusStale");
    case "error":
      return t(lang, "statusError");
    default:
      return t(lang, "statusEmpty");
  }
}

export function extractDeviceWarnings(devices = []) {
  return devices
    .filter((d) => d && (d.status === "stale" || d.status === "error") && d.lastError)
    .map((d) => ({
      deviceId: d.deviceId,
      displayName: d.displayName || d.deviceId,
      status: d.status,
      lastSyncedAt: d.lastSyncedAt || null,
      lastError: d.lastError,
    }));
}

/**
 * Compute deterministic stacked bar geometry for the daily token trend SVG.
 */
export function buildDailyChartModel(daily = [], { width = 760, height = 210 } = {}) {
  const padLeft = 52;
  const padRight = 14;
  const padTop = 14;
  const padBottom = 28;
  const plotWidth = Math.max(100, width - padLeft - padRight);
  const plotHeight = Math.max(60, height - padTop - padBottom);

  const maxTokens = daily.reduce((max, item) => Math.max(max, Number(item.totalTokens) || 0), 0);
  const scaleMax = maxTokens > 0 ? maxTokens : 1;

  const count = daily.length;
  const slotWidth = count > 0 ? plotWidth / count : plotWidth;
  const barWidth = Math.max(4, Math.min(34, slotWidth * 0.66));
  const labelEvery = count > 10 ? Math.ceil(count / 8) : 1;

  const bars = daily.map((item, idx) => {
    const x = padLeft + idx * slotWidth + (slotWidth - barWidth) / 2;
    const parts = [
      { key: "input", value: Number(item.input) || 0 },
      { key: "output", value: Number(item.output) || 0 },
      { key: "cacheRead", value: Number(item.cacheRead) || 0 },
      { key: "cacheWrite", value: Number(item.cacheWrite) || 0 },
    ];

    let currentTop = padTop + plotHeight;
    const segments = [];
    for (const part of parts) {
      if (part.value <= 0) {
        continue;
      }
      const segHeight = (part.value / scaleMax) * plotHeight;
      const y = currentTop - segHeight;
      segments.push({
        key: part.key,
        x,
        y,
        width: barWidth,
        height: segHeight,
        value: part.value,
      });
      currentTop = y;
    }

    return {
      day: item.day,
      shortDay: typeof item.day === "string" && item.day.length === 10 ? item.day.slice(5) : String(item.day || ""),
      showLabel: idx === 0 || idx === count - 1 || idx % labelEvery === 0,
      labelX: x + barWidth / 2,
      totalTokens: Number(item.totalTokens) || 0,
      calls: Number(item.calls) || 0,
      cost: Number(item.cost) || 0,
      segments,
    };
  });

  const ticks = [0, 0.5, 1].map((frac) => ({
    y: padTop + plotHeight * (1 - frac),
    value: scaleMax * frac,
    label: formatCompactTokens(scaleMax * frac),
  }));

  return {
    width,
    height,
    padLeft,
    padTop,
    plotWidth,
    plotHeight,
    maxTokens,
    ticks,
    bars,
  };
}
