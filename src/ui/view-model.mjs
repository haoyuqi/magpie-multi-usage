/**
 * Pure dashboard view-model helpers, formatters, SVG stacked chart geometry,
 * proportional mix calculation, and EN/ZH localization catalog.
 */

export const MESSAGES = Object.freeze({
  en: Object.freeze({
    title: "Multi-Device Usage",
    subtitle: "Combined token telemetry across your Magpie machines",
    rangeToday: "Today",
    range7d: "7d",
    range30d: "30d",
    rangeAll: "All",
    allDevices: "All devices",
    thisMachine: "Local",
    refresh: "Sync now",
    refreshing: "Syncing...",
    settings: "Settings",
    lastSynced: "Last synced",
    never: "Never",
    kpiRequests: "Calls",
    kpiErrorsSuffix: "failed",
    kpiForwardedSuffix: "forwarded excluded",
    kpiTotalTokens: "Tokens",
    kpiTokensFormula: "Input, output, cache read, and cache write",
    kpiInputOutput: "Input / Output",
    kpiCache: "Cache read",
    kpiCacheHit: "hit rate",
    kpiCost: "Est. cost",
    estCostShort: "estimated",
    devicesUnit: "devices",
    deviceUnitSingular: "device",
    inShort: "in",
    outShort: "out",
    cacheShort: "cache",
    cachedShort: "cached",
    writtenShort: "written",
    callsSingular: "call",
    callsPlural: "calls",
    mixHeading: "Token composition",
    devicesHeading: "Devices",
    devicesHint: "Click a device to filter",
    sortedByTokens: "Sorted by tokens",
    colDevice: "Device",
    colStatus: "Status",
    colUpdated: "Updated",
    colCoverage: "Coverage",
    colRequests: "Requests",
    colInput: "Input",
    colOutput: "Output",
    colCacheRead: "Cache read",
    colCacheWrite: "Cache write",
    colShare: "Share",
    colCost: "Cost",
    statusOk: "Synced",
    statusStale: "Cached",
    statusError: "Error",
    statusEmpty: "No data",
    trendHeading: "Daily token activity",
    trendHint: "Hover a bar for details · light prompt/cache, solid output",
    trendEmpty: "No usage recorded in the selected range.",
    legendInput: "Input",
    legendOutput: "Output",
    legendCacheRead: "Cache read",
    legendCacheWrite: "Cache write",
    topModelsHeading: "Models",
    topAgentsHeading: "Agents",
    topProvidersHeading: "Providers",
    colName: "Name",
    colTokens: "Tokens",
    noRows: "No records in this range.",
    warningPrefix: "Showing cached snapshot for",
    notConfiguredHint: "Configure a dedicated private GitHub repository in Settings to sync usage across machines.",
    relayLocalOnly: "Local only",
    relayRepoPrefix: "Relay:",
    drawerTitle: "Relay settings",
    close: "Close",
    fieldLang: "Language",
    langAuto: "Follow system",
    langEn: "English",
    langZh: "中文",
    openSettingsAction: "Configure",
    fieldDeviceId: "Persistent device ID",
    fieldDeviceName: "Device display name",
    fieldRepo: "Private GitHub repository",
    fieldRepoPlaceholder: "owner/magpie-usage-stats",
    fieldBranch: "Branch (optional)",
    fieldBranchPlaceholder: "Repository default branch",
    fieldPrefix: "Folder prefix",
    fieldToken: "GitHub Fine-grained PAT",
    fieldTokenPlaceholder: "Leave blank to keep existing token",
    fieldTokenHelp: "Requires a dedicated private repo: Contents Read & Write to publish, or Read-only for view-only mode. Stored locally in 0600 credentials.json.",
    fieldTokenEnvNote: "Token supplied by MAGPIE_MULTI_USAGE_GITHUB_TOKEN.",
    tokenConfiguredPrefix: "Configured:",
    clearToken: "Clear token",
    fieldPushEnabled: "Publish this machine's usage",
    fieldFilterForwarded: "Exclude cross-Magpie forwarded calls (via)",
    fieldPushInterval: "Auto-push cooldown (seconds)",
    testConnection: "Test connection",
    saveAndSync: "Save and sync",
    testing: "Testing...",
    saving: "Saving...",
    testSuccess: "Private repository verified",
    savedSuccess: "Settings saved and synced.",
    branchMissingWarning: "branch not initialized yet",
    readOnlyNote: "read-only token",
    readWriteNote: "read/write token",
  }),
  zh: Object.freeze({
    title: "多端用量",
    subtitle: "跨设备 Magpie Token 统计总览",
    rangeToday: "今日",
    range7d: "7 天",
    range30d: "30 天",
    rangeAll: "全部",
    allDevices: "全部设备",
    thisMachine: "本机",
    refresh: "立即同步",
    refreshing: "同步中...",
    settings: "设置",
    lastSynced: "最近同步",
    never: "从未",
    kpiRequests: "调用次数",
    kpiErrorsSuffix: "失败",
    kpiForwardedSuffix: "转发已排除",
    kpiTotalTokens: "总 Token",
    kpiTokensFormula: "输入、输出、缓存读取与缓存写入之和",
    kpiInputOutput: "输入 / 输出",
    kpiCache: "缓存读取",
    kpiCacheHit: "命中率",
    kpiCost: "预估费用",
    estCostShort: "预估",
    devicesUnit: "台设备",
    deviceUnitSingular: "台设备",
    inShort: "输入",
    outShort: "输出",
    cacheShort: "缓存",
    cachedShort: "缓存",
    writtenShort: "写入",
    callsSingular: "次调用",
    callsPlural: "次调用",
    mixHeading: "Token 构成",
    devicesHeading: "设备",
    devicesHint: "点击任意设备筛选范围",
    sortedByTokens: "按总 Token 排序",
    colDevice: "设备",
    colStatus: "状态",
    colUpdated: "更新时间",
    colCoverage: "覆盖日期",
    colRequests: "请求数",
    colInput: "输入",
    colOutput: "输出",
    colCacheRead: "缓存读取",
    colCacheWrite: "缓存写入",
    colShare: "占比",
    colCost: "费用",
    statusOk: "已同步",
    statusStale: "缓存",
    statusError: "异常",
    statusEmpty: "无数据",
    trendHeading: "每日 Token 趋势",
    trendHint: "悬停柱体查看当日明细 · 浅色为输入/缓存，深色为输出",
    trendEmpty: "所选范围内暂无用量数据。",
    legendInput: "输入",
    legendOutput: "输出",
    legendCacheRead: "缓存读取",
    legendCacheWrite: "缓存写入",
    topModelsHeading: "模型",
    topAgentsHeading: "Agents",
    topProvidersHeading: "Providers",
    colName: "名称",
    colTokens: "Token",
    noRows: "当前范围暂无记录。",
    warningPrefix: "当前展示缓存快照：",
    notConfiguredHint: "请在设置中配置专用私有 GitHub 仓库，以开启多端用量同步。",
    relayLocalOnly: "仅本机数据",
    relayRepoPrefix: "中继仓库：",
    drawerTitle: "同步中继设置",
    close: "关闭",
    fieldLang: "界面语言",
    langAuto: "跟随系统",
    langEn: "English",
    langZh: "中文",
    openSettingsAction: "去配置",
    fieldDeviceId: "持久设备 ID",
    fieldDeviceName: "本机名称",
    fieldRepo: "专用私有 GitHub 仓库",
    fieldRepoPlaceholder: "owner/magpie-usage-stats",
    fieldBranch: "分支（可选）",
    fieldBranchPlaceholder: "默认使用仓库默认分支",
    fieldPrefix: "目录前缀",
    fieldToken: "GitHub Fine-grained PAT",
    fieldTokenPlaceholder: "留空以保留已保存令牌",
    fieldTokenHelp: "必须使用专用私有仓库：上报需 Contents Read & Write，只读查看只需 Read-only。令牌仅存于本机 0600 权限的 credentials.json。",
    fieldTokenEnvNote: "当前使用环境变量 MAGPIE_MULTI_USAGE_GITHUB_TOKEN。",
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
 * Compute proportional share segments for the token composition bar.
 */
export function buildTokenMix(totals = {}) {
  const input = Number(totals.input) || 0;
  const output = Number(totals.output) || 0;
  const cacheRead = Number(totals.cacheRead) || 0;
  const cacheWrite = Number(totals.cacheWrite) || 0;
  const total = input + output + cacheRead + cacheWrite;

  return [
    { key: "input", value: input, pct: total > 0 ? (input / total) * 100 : 0 },
    { key: "output", value: output, pct: total > 0 ? (output / total) * 100 : 0 },
    { key: "cacheRead", value: cacheRead, pct: total > 0 ? (cacheRead / total) * 100 : 0 },
    { key: "cacheWrite", value: cacheWrite, pct: total > 0 ? (cacheWrite / total) * 100 : 0 },
  ];
}

/**
 * Compute deterministic stacked bar geometry for the daily token trend SVG.
 */
export function buildDailyChartModel(daily = [], { width = 880, height = 224 } = {}) {
  const padLeft = 56;
  const padRight = 16;
  const padTop = 16;
  const padBottom = 30;
  const plotWidth = Math.max(100, width - padLeft - padRight);
  const plotHeight = Math.max(60, height - padTop - padBottom);

  const maxTokens = daily.reduce((max, item) => Math.max(max, Number(item.totalTokens) || 0), 0);
  const scaleMax = maxTokens > 0 ? maxTokens : 1;

  const count = daily.length;
  const slotWidth = count > 0 ? plotWidth / count : plotWidth;
  const barWidth = Math.max(6, Math.min(40, slotWidth * 0.62));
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
      slotX: padLeft + idx * slotWidth,
      slotWidth,
      input: Number(item.input) || 0,
      output: Number(item.output) || 0,
      cacheRead: Number(item.cacheRead) || 0,
      cacheWrite: Number(item.cacheWrite) || 0,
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
