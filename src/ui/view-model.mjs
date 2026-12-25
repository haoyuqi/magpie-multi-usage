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
    syncLocalLabel: "Local",
    syncPullLabel: "Pulled",
    syncPushLabel: "Pushed",
    syncPullErrorPrefix: "Remote pull failed",
    syncPushErrorPrefix: "Publish failed",
    legacyFallbackBanner: "Using fallback data directory; previous data was not auto-imported due to unsafe parent folder permissions. Auto-publish is paused until you save Settings.",
    never: "Never",
    kpiInput: "Input",
    kpiOutput: "Output",
    kpiHit: "Cache hit rate",
    analysis: "Details",
    overview: "Overview",
    tokenMix: "Token mix",
    currentShare: "Current share",
    metric: "Metric",
    currentPeriod: "Current",
    previousPeriod: "Previous",
    change: "Change",
    cacheWritten: "Cache write",
    allComparison: "All time has no previous period. Select Today, 7 days or 30 days to compare.",
    kpiVersus: "vs",
    kpiMissing: "Insufficient comparable data",
    kpiZero: "Zero baseline",
    kpiPoints: "pp",
    kpiHours: "Completed hours",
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
    daysSingular: "day",
    daysPlural: "days",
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
    trendHeading: "Token activity",
    trendMode: "Chart style",
    trendHourHeading: "Hourly usage",
    trendDayHeading: "Daily usage",
    trendModelRanking: "Model ranking",
    trendNoModelUsage: "No recorded model usage",
    trendModels: "Bar chart",
    trendLine: "Line chart",
    trendOtherModels: "Other models",
    trendUnattributed: "Model unavailable",
    trendEmpty: "No usage recorded in the selected range.",
    trendUnavailable: "Chart unavailable: no verified data for this selection.",
    trendNoHourly: "Hourly detail is unavailable for the selected devices; showing the daily total.",
    trendPartial: "Some sources are cached or unavailable; the chart shows verified values only.",
    trendStale: "Showing the last successful data for this selection.",
    trendDailyOnly: "Daily total without hourly detail",
    trendNoVerifiedPoint: "No verified usage recorded in this bucket",
    tokensUnit: "tokens",
    summaryUnavailable: "Summary unavailable for this selection.",
    trendLoading: "Loading usage…",
    trendKeyboardHint: "Use the arrow keys, Home, or End to move between time buckets; press Tab to leave the chart.",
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
    drawerTitle: "Multi-Device Usage settings",
    settingsGeneral: "General",
    settingsSyncRepo: "Sync Repository",
    settingsAdvanced: "Advanced options",
    fieldAutoSyncInterval: "Automatic sync interval",
    autoSyncManual: "Manual",
    autoSyncMinutes: "{minutes} minutes",
    fieldAutoSyncHelp: "The running plugin service syncs by this interval. Manual pauses automatic sync and request-triggered publishing.",
    close: "Close",
    fieldLang: "Language",
    langAuto: "Follow system",
    langEn: "English",
    langZh: "中文",
    openSettingsAction: "Configure",
    fieldDeviceId: "Persistent device ID",
    fieldDeviceName: "Device display name",
    fieldDeviceNameHelp: "Stored in the GitHub relay repo (defaults to your hostname). Renaming keeps the device ID and its usage history.",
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
    fieldFilterForwarded: "Exclude forwarded requests",
    fieldFilterForwardedHelp: "Skip records marked as forwarded to avoid counting the same request on two Magpie devices.",
    fieldPushInterval: "Auto-push cooldown (seconds)",
    testConnection: "Test connection",
    saveAndSync: "Save and sync",
    testing: "Testing...",
    saving: "Saving...",
    testSuccess: "Private repository verified",
    savedSuccess: "Settings saved and synced.",
    branchMissingWarning: "empty repo, will initialize on first sync",
    readOnlyNote: "read-only token",
    readWriteNote: "read/write token",
    sessionReloading: "Plugin service restarted. Reloading dashboard...",
    sessionExpired: "Session expired after plugin restart. Reload the page to reconnect.",
    sessionExpiredWrite: "Session expired after plugin restart. Reload the page before saving again.",
    settingsLogging: "Logging",
    fieldLogLevel: "Log level",
    logLevelOff: "Off",
    logLevelError: "Error",
    logLevelWarn: "Warning",
    logLevelInfo: "Info",
    logLevelDebug: "Debug",
    fieldLogLevelEnvNote: "Overridden by MAGPIE_MULTI_USAGE_LOG_LEVEL.",
    fieldLogLevelEnvInvalid: "Ignored invalid MAGPIE_MULTI_USAGE_LOG_LEVEL; using saved setting.",
    logTargetDisabledNote: "File logging disabled due to unsafe or conflicting log path.",
    fieldLogMaxSize: "Max size per file",
    fieldLogMaxFiles: "Retained files",
    fieldLogFile: "Log file path",
    logFileUnavailable: "Disabled",
    viewLogs: "View recent logs",
    loadingLogs: "Loading logs...",
    clearLogs: "Clear logs",
    clearingLogs: "Clearing...",
    logsCleared: "Logs cleared.",
    noLogsYet: "No log entries yet.",
    logReadUnstable: "Log files changed during the read. Try viewing them again.",
    logLoadFailed: "Failed to load logs",
    logClearFailed: "Failed to clear logs",
    logRetentionDeferred: "Settings saved, but log retention was deferred ({reason}). Fix log access and save again.",
    activityHeading: "Usage distribution",
    activityViewHourly: "By hour",
    activityViewCalendar: "Calendar",
    activityMetricTokens: "Tokens",
    activityMetricCalls: "Calls",
    activityMetricCost: "Est. cost",
    activityPeakHour: "Peak hour",
    activityActiveDays: "Active days",
    activityAvgCalls: "Avg calls / active day",
    activityPeakDay: "Peak day",
    activityCoverageComplete: "Complete coverage",
    activityCoveragePartial: "Partial coverage",
    activityCoverageDailyOnly: "Includes daily-only history",
    activityCoverageMissing: "No data coverage",
    activityCoverageOutOfRange: "Outside selected range",
    activityHourlyUnavailable: "Hourly data is unavailable for this selection. Switch to Calendar for daily totals.",
    activityHourlyDailyOnlyNote: "Daily-only history excluded from hourly view",
    activityCalendarTruncated: "Calendar shows the latest 53 weeks; stats cover the full range.",
    activityUnavailable: "Activity data is unavailable for this selection.",
    activityEmpty: "No activity in the selected range.",
    activityLegendLess: "Less",
    activityLegendMore: "More",
    activityLegendMissing: "No data",
    activityHourSumLabel: "24h",
    activityExplainHourlyToday: "Hourly totals for today",
    activityExplainHourly7d: "Last 7 days by weekday and hour; 24h totals above",
    activityExplainHourly30d: "Last 30 days summed by weekday and hour; 24h totals above",
    activityExplainHourlyAll: "All history summed by weekday and hour; 24h totals above",
    activityExplainCalToday: "Daily total for today",
    activityExplainCalDays: "Daily totals by calendar date",
    activityExplainCalAll: "Daily totals by week (up to latest 53 weeks)",
    activityAllWeekdayPrefix: "All ",
    activityHourTotalSuffix: " total",
    activityKeyboardHint: "Use arrow keys, Home, or End to inspect activity cells; press Tab to leave.",
    weekdayMon: "Mon",
    weekdayTue: "Tue",
    weekdayWed: "Wed",
    weekdayThu: "Thu",
    weekdayFri: "Fri",
    weekdaySat: "Sat",
    weekdaySun: "Sun",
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
    syncLocalLabel: "本地",
    syncPullLabel: "拉取",
    syncPushLabel: "推送",
    syncPullErrorPrefix: "远端拉取失败",
    syncPushErrorPrefix: "本地推送失败",
    legacyFallbackBanner: "已自动切换到可信数据目录；旧目录因父目录权限不安全未自动导入。自动推送已暂停，请在设置中确认保存后恢复。",
    never: "从未",
    kpiInput: "输入 Token",
    kpiOutput: "输出 Token",
    kpiHit: "缓存命中率",
    analysis: "详情",
    overview: "概览",
    tokenMix: "Token 构成",
    currentShare: "本期占比",
    metric: "指标",
    currentPeriod: "本期",
    previousPeriod: "上期",
    change: "环比",
    cacheWritten: "缓存写入",
    allComparison: "全部时间没有可比的上期。选择今日、7 天或 30 天可查看环比。",
    kpiVersus: "对比",
    kpiMissing: "可比数据不足",
    kpiZero: "上期为零",
    kpiPoints: "pp",
    kpiHours: "已结束时段",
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
    daysSingular: "天",
    daysPlural: "天",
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
    trendHeading: "Token 趋势",
    trendMode: "图表样式",
    trendHourHeading: "每小时用量",
    trendDayHeading: "每日用量",
    trendModelRanking: "模型排行",
    trendNoModelUsage: "暂无模型用量",
    trendModels: "柱状图",
    trendLine: "折线图",
    trendOtherModels: "其他模型",
    trendUnattributed: "模型明细不可用",
    trendEmpty: "所选范围内暂无用量数据。",
    trendUnavailable: "图表不可用：当前选择没有已校验的数据。",
    trendNoHourly: "所选设备没有小时级明细，以下显示当日总量。",
    trendPartial: "部分数据来源为缓存或不可用，图表仅展示已校验的数据。",
    trendStale: "当前显示该选择上次成功获取的数据。",
    trendDailyOnly: "无小时明细的当日合计",
    trendNoVerifiedPoint: "该时间段没有已校验的用量",
    tokensUnit: "Token",
    summaryUnavailable: "当前选择的汇总数据不可用。",
    trendLoading: "正在加载用量…",
    trendKeyboardHint: "使用方向键、Home 或 End 在各时间桶之间移动；按 Tab 离开图表。",
    legendInput: "输入",
    legendOutput: "输出",
    legendCacheRead: "缓存读取",
    legendCacheWrite: "缓存写入",
    topModelsHeading: "Models",
    topAgentsHeading: "Agents",
    topProvidersHeading: "Providers",
    colName: "名称",
    colTokens: "Token",
    noRows: "当前范围暂无记录。",
    warningPrefix: "当前展示缓存快照：",
    notConfiguredHint: "请在设置中配置专用私有 GitHub 仓库，以开启多端用量同步。",
    relayLocalOnly: "仅本机数据",
    relayRepoPrefix: "中继仓库：",
    drawerTitle: "多端用量设置",
    settingsGeneral: "常规",
    settingsSyncRepo: "同步仓库",
    settingsAdvanced: "高级选项",
    fieldAutoSyncInterval: "自动同步间隔",
    autoSyncManual: "手动",
    autoSyncMinutes: "{minutes} 分钟",
    fieldAutoSyncHelp: "插件服务运行时按此间隔同步。手动模式会暂停定时同步和请求触发的上报。",
    close: "关闭",
    fieldLang: "界面语言",
    langAuto: "跟随系统",
    langEn: "English",
    langZh: "中文",
    openSettingsAction: "去配置",
    fieldDeviceId: "持久设备 ID",
    fieldDeviceName: "本机名称",
    fieldDeviceNameHelp: "此名称（默认为主机名）会存入 GitHub 中继仓库。改名后仍沿用原设备 ID 和历史用量。",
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
    fieldFilterForwarded: "排除转发请求",
    fieldFilterForwardedHelp: "跳过标记为转发的记录，避免两台 Magpie 重复统计同一次请求。",
    fieldPushInterval: "自动上报防抖间隔（秒）",
    testConnection: "测试连接",
    saveAndSync: "保存并同步",
    testing: "测试中...",
    saving: "保存中...",
    testSuccess: "私有仓库校验通过",
    savedSuccess: "设置已保存并完成同步。",
    branchMissingWarning: "空仓库，首次同步将自动初始化",
    readOnlyNote: "只读权限",
    readWriteNote: "读写权限",
    sessionReloading: "插件服务已重启，正在重新加载面板...",
    sessionExpired: "插件会话已过期，请刷新页面重新连接。",
    sessionExpiredWrite: "插件服务已重启导致会话过期，请刷新页面后重新保存。",
    settingsLogging: "日志记录",
    fieldLogLevel: "日志级别",
    logLevelOff: "关闭",
    logLevelError: "错误（Error）",
    logLevelWarn: "警告（Warn）",
    logLevelInfo: "信息（Info）",
    logLevelDebug: "调试（Debug）",
    fieldLogLevelEnvNote: "当前由环境变量 MAGPIE_MULTI_USAGE_LOG_LEVEL 覆盖。",
    fieldLogLevelEnvInvalid: "已忽略无效的环境变量 MAGPIE_MULTI_USAGE_LOG_LEVEL，已回退到已保存配置。",
    logTargetDisabledNote: "由于日志路径不安全或归属冲突，文件日志已自动禁用。",
    fieldLogMaxSize: "单文件上限",
    fieldLogMaxFiles: "保留文件数",
    fieldLogFile: "日志文件路径",
    logFileUnavailable: "已禁用",
    viewLogs: "查看最近日志",
    loadingLogs: "读取日志中...",
    clearLogs: "清空日志",
    clearingLogs: "清空中...",
    logsCleared: "日志已清空。",
    noLogsYet: "暂无日志记录。",
    logReadUnstable: "读取时日志文件发生变化，请重试。",
    logLoadFailed: "读取日志失败",
    logClearFailed: "清空日志失败",
    logRetentionDeferred: "设置已保存，但日志保留策略未能应用（{reason}）。请修复日志访问权限后再次保存。",
    activityHeading: "用量分布",
    activityViewHourly: "分时",
    activityViewCalendar: "日历",
    activityMetricTokens: "Token",
    activityMetricCalls: "调用次数",
    activityMetricCost: "预估费用",
    activityPeakHour: "高峰时段",
    activityActiveDays: "活跃天数",
    activityAvgCalls: "活跃日均调用",
    activityPeakDay: "单日峰值",
    activityCoverageComplete: "数据完整",
    activityCoveragePartial: "部分覆盖",
    activityCoverageDailyOnly: "含仅每日汇总历史",
    activityCoverageMissing: "无数据覆盖",
    activityCoverageOutOfRange: "不在所选范围内",
    activityHourlyUnavailable: "所选来源暂无小时级数据，可切换日历视图查看每日汇总。",
    activityHourlyDailyOnlyNote: "仅每日汇总历史未计入分时",
    activityCalendarTruncated: "日历仅展示最近 53 周，统计卡片覆盖所选全部范围。",
    activityUnavailable: "当前选择暂无已校验的活跃度数据。",
    activityEmpty: "所选范围内暂无活跃记录。",
    activityLegendLess: "少",
    activityLegendMore: "多",
    activityLegendMissing: "缺失",
    activityHourSumLabel: "24h",
    activityExplainHourlyToday: "今日各小时实际用量",
    activityExplainHourly7d: "近 7 天按星期 × 小时统计，上方为 24 小时合计",
    activityExplainHourly30d: "近 30 天按星期 × 小时累计，上方为 24 小时合计",
    activityExplainHourlyAll: "全部历史按星期 × 小时累计，上方为 24 小时合计",
    activityExplainCalToday: "今日单日合计",
    activityExplainCalDays: "按自然日展示每日合计",
    activityExplainCalAll: "按周展示每日合计（最多最近 53 周）",
    activityAllWeekdayPrefix: "所有",
    activityHourTotalSuffix: " 合计",
    activityKeyboardHint: "使用方向键、Home 或 End 查看格子详情；按 Tab 离开。",
    weekdayMon: "周一",
    weekdayTue: "周二",
    weekdayWed: "周三",
    weekdayThu: "周四",
    weekdayFri: "周五",
    weekdaySat: "周六",
    weekdaySun: "周日",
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

// Bundled brand/agent/provider logos under src/ui/icons. Model families match
// by id prefix; provider and agent names match exact allowlists. Anything
// unlisted has no logo.
const MODEL_ICON_FAMILIES = Object.freeze([
  ["claude", "claude-color"],
  ["gpt", "openai"],
  ["o1", "openai"],
  ["o3", "openai"],
  ["o4", "openai"],
  ["codex", "openai"],
  ["gemini", "gemini-color"],
  ["gemma", "gemini-color"],
  ["deepseek", "deepseek-color"],
  ["grok", "xai"],
  ["kimi", "kimi"],
  ["moonshot", "kimi"],
  ["glm", "zhipu-color"],
  ["qwen", "qwen-color"],
  ["qwq", "qwen-color"],
  ["mistral", "mistral-color"],
  ["codestral", "mistral-color"],
  ["devstral", "mistral-color"],
  ["magistral", "mistral-color"],
  ["minimax", "minimax-color"],
  ["mimo", "mimocode"],
  ["xiaomi", "mimocode"],
  ["step", "stepfun"],
]);

const PROVIDER_ICON_NAMES = Object.freeze({
  anthropic: "claude-color",
  claude: "claude-color",
  openai: "openai",
  codex: "codex-color",
  chatgpt: "codex-color",
  google: "gemini-color",
  gemini: "gemini-color",
  vertex: "vertexai-color",
  vertexai: "vertexai-color",
  "google-vertex": "vertexai-color",
  antigravity: "antigravity-color",
  agy: "antigravity-color",
  copilot: "githubcopilot",
  "github-copilot": "githubcopilot",
  kiro: "kiro-color",
  deepseek: "deepseek-color",
  xai: "xai",
  kimi: "kimi",
  moonshot: "kimi",
  "moonshot-cn": "kimi",
  "kimi-code": "kimi",
  "kimi-code-cn": "kimi",
  zhipu: "zhipu-color",
  zai: "zhipu-color",
  qwen: "qwen-color",
  "qwen-cn": "qwen-color",
  "qwen-token-plan": "qwen-color",
  qwencloud: "qwen-color",
  "qwencloud-token-plan": "qwen-color",
  "qwen-decision": "qwen-color",
  alibaba: "qwen-color",
  bailian: "bailian-color",
  "bailian-token-plan": "bailian-color",
  "alibaba-token-plan": "bailian-color",
  "bailian-decision": "bailian-color",
  "baidu-qianfan": "baiducloud-color",
  qianfan: "baiducloud-color",
  "tencent-cloud": "tencentcloud-color",
  tencentcloud: "tencentcloud-color",
  huaweicloud: "huaweicloud-color",
  "huawei-cloud": "huaweicloud-color",
  volcengine: "volcengine-color",
  "volcengine-decision": "volcengine-color",
  ark: "volcengine-color",
  mistral: "mistral-color",
  minimax: "minimax-color",
  "minimax-cn": "minimax-color",
  xiaomi: "mimocode",
  stepfun: "stepfun",
  "stepfun-cn": "stepfun",
  groq: "groq",
  openrouter: "openrouter",
  azure: "azure-color",
  "azure-openai": "azure-color",
  bedrock: "bedrock-color",
  "bedrock-mantle": "bedrock-color",
  ollama: "ollama",
  "ollama-cloud": "ollama",
  lmstudio: "lmstudio",
  "lm-studio": "lmstudio",
  vercel: "vercel",
  "vercel-jev": "vercel",
  together: "together-color",
  togetherai: "together-color",
  fireworks: "fireworks-color",
  "fireworks-nexus": "fireworks-color",
  siliconflow: "siliconcloud-color",
  siliconcloud: "siliconcloud-color",
  nvidia: "nvidia-color",
  "nvidia-nim": "nvidia-color",
  cloudflare: "cloudflare-color",
  "cloudflare-jev": "cloudflare-color",
  workersai: "cloudflare-color",
  modelscope: "modelscope-color",
  aihubmix: "aihubmix-color",
  "302ai": "ai302-color",
  voyage: "voyage-color",
  voyageai: "voyage-color",
  opencode: "opencode",
  "opencode-go": "opencode",
  "opencode-zen": "opencode",
  cline: "cline",
  clinepass: "cline",
  kilo: "kilo",
  nebius: "nebius",
  perplexity: "perplexity-color",
  cohere: "cohere-color",
  huggingface: "huggingface-color",
  github: "github",
  magpie: "magpie",
  "remote-magpie": "magpie",
  qoder: "qoder",
  "qoder-cn": "qoder",
});

// Only exact IDs have stable labels. Profiles and custom clients keep their IDs.
const AGENT_LABELS = new Map([
  ["agy", "Antigravity CLI"],
  ["antigravity", "Antigravity"],
  ["claude", "Claude Code"],
  ["claude-desktop", "Claude Desktop"],
  ["codex", "Codex"],
  ["gemini", "Gemini CLI"],
  ["opencode", "OpenCode"],
]);

export function breakdownLabel(tab, id) {
  if (tab === "agents") {
    return AGENT_LABELS.get(id) ?? id;
  }
  return tab === "providers" && id === "session-unknown" ? "Local session" : id;
}

const AGENT_ICON_NAMES = Object.freeze({
  claude: "claudecode-color",
  "claude-code": "claudecode-color",
  claudecode: "claudecode-color",
  "claude code": "claudecode-color",
  cc: "claudecode-color",
  "claude-desktop": "claudecode-color",
  "claude desktop": "claudecode-color",
  codex: "codex-color",
  "codex-cli": "codex-color",
  "openai-codex": "codex-color",
  gemini: "geminicli-color",
  "gemini-cli": "geminicli-color",
  geminicli: "geminicli-color",
  "gemini cli": "geminicli-color",
  agy: "antigravity-color",
  antigravity: "antigravity-color",
  "antigravity-cli": "antigravity-color",
  "antigravity cli": "antigravity-color",
  "antigravity-app": "antigravity-color",
  "agy-app": "antigravity-color",
  opencode: "opencode",
  "open-code": "opencode",
  cursor: "cursor",
  "cursor-cli": "cursor",
  "cursor cli": "cursor",
  "cursor-agent": "cursor",
  zed: "zed",
  vscode: "vscode",
  "vs-code": "vscode",
  "vs code": "vscode",
  "vscode-insiders": "vscode",
  vscodium: "vscode",
  copilot: "githubcopilot",
  "copilot-cli": "githubcopilot",
  "copilot cli": "githubcopilot",
  "gh-copilot": "githubcopilot",
  "github-copilot": "githubcopilot",
  "github copilot": "githubcopilot",
  "copilot-jetbrains": "githubcopilot",
  cline: "cline",
  "cline-cli": "cline",
  roo: "roocode",
  roocode: "roocode",
  "roo-code": "roocode",
  "roo code": "roocode",
  "roo-cline": "roocode",
  kilo: "kilo",
  kilocode: "kilo",
  "kilo-code": "kilo",
  "kilo code": "kilo",
  windsurf: "windsurf",
  codeium: "windsurf",
  trae: "trae",
  kiro: "kiro-color",
  "kiro-cli": "kiro-color",
  amp: "amp-color",
  ampcode: "amp-color",
  goose: "goose",
  pi: "pi",
  "pi-coding-agent": "pi",
  devin: "devin",
  droid: "factory",
  factory: "factory",
  "factory-droid": "factory",
  hermes: "hermes",
  "hermes-agent": "hermes",
  "hermes agent": "hermes",
  kimi: "kimi",
  "kimi-code": "kimi",
  "kimi code": "kimi",
  "kimi-cli": "kimi",
  qwen: "qwen-color",
  "qwen-code": "qwen-color",
  "qwen code": "qwen-color",
  "qwen-cli": "qwen-color",
  mimocode: "mimocode",
  "mimo-code": "mimocode",
  mimo: "mimocode",
  stepcode: "stepfun",
  "step-code": "stepfun",
  qoder: "qoder",
  "qoder-cn": "qoder",
  qodercli: "qoder",
  codebuddy: "codebuddy-color",
  "codebuddy-code": "codebuddy-color",
  cbc: "codebuddy-color",
  openclaw: "openclaw",
  "open-claw": "openclaw",
  cherrystudio: "cherrystudio-color",
  "cherry-studio": "cherrystudio-color",
  "cherry studio": "cherrystudio-color",
  lobehub: "lobehub-color",
  lobechat: "lobehub-color",
  "lobe-chat": "lobehub-color",
  raycast: "raycast",
  "raycast-ai": "raycast",
  obsidian: "obsidian",
  "obsidian-copilot": "obsidian",
  grok: "xai",
  "grok-cli": "xai",
  magpie: "magpie",
  curl: "curl",
  memory: "memory",
});

export const BUNDLED_ICON_KEYS = Object.freeze(
  Array.from(new Set([
    ...MODEL_ICON_FAMILIES.map(([, icon]) => icon),
    ...Object.values(PROVIDER_ICON_NAMES),
    ...Object.values(AGENT_ICON_NAMES),
  ])).sort(),
);

/**
 * Resolve a bundled vendor logo key for a model id or name. Relay-style
 * "vendor/model" ids match by the model part only; unknown -> "".
 */
export function vendorIconForModel(modelId) {
  if (typeof modelId !== "string") {
    return "";
  }
  let id = modelId.toLowerCase();
  const relaySeparator = id.lastIndexOf("/");
  if (relaySeparator !== -1) {
    id = id.slice(relaySeparator + 1);
  }
  for (const [prefix, icon] of MODEL_ICON_FAMILIES) {
    if (id.startsWith(prefix)) {
      return icon;
    }
  }
  return "";
}

/** Resolve a bundled vendor logo key for a provider name; unknown -> "". */
export function vendorIconForProvider(providerName) {
  if (typeof providerName !== "string") {
    return "";
  }
  const key = providerName.toLowerCase();
  return Object.prototype.hasOwnProperty.call(PROVIDER_ICON_NAMES, key)
    ? PROVIDER_ICON_NAMES[key]
    : "";
}

/**
 * Resolve a bundled logo key for an agent id or display name. Profile-scoped
 * Magpie agent ids like "hermes#work" resolve by their base id; unknown -> "".
 */
export function vendorIconForAgent(agentName) {
  if (typeof agentName !== "string") {
    return "";
  }
  const key = agentName.toLowerCase();
  const profileSeparator = key.indexOf("#");
  const base = profileSeparator !== -1 ? key.slice(0, profileSeparator) : key;
  return Object.prototype.hasOwnProperty.call(AGENT_ICON_NAMES, base)
    ? AGENT_ICON_NAMES[base]
    : "";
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

export function formatSyncFooterMeta(sync, lang = "en") {
  if (!sync?.repoConfigured) {
    return `${t(lang, "lastSynced")}: ${formatTimestamp(sync?.lastLocalSyncAt, lang)}`;
  }
  const parts = [
    `${t(lang, "syncLocalLabel")}: ${formatTimestamp(sync.lastLocalSyncAt, lang)}`,
    `${t(lang, "syncPullLabel")}: ${formatTimestamp(sync.lastPullAt, lang)}`,
  ];
  if (sync.pushEnabled !== false) {
    parts.push(`${t(lang, "syncPushLabel")}: ${formatTimestamp(sync.lastPushAt, lang)}`);
  }
  return parts.join(" · ");
}

export function extractSyncBanners(sync, deviceWarnings = [], lang = "en") {
  const banners = [];
  if (sync?.legacyUnimported && !sync.legacyUnimported.acknowledged) {
    banners.push({
      kind: "legacy",
      status: "warn",
      text: t(lang, "legacyFallbackBanner"),
    });
  }
  if (!sync?.repoConfigured) {
    return banners;
  }
  const warnings = Array.isArray(deviceWarnings) ? deviceWarnings : [];
  if (sync.lastPullError && !warnings.some((warn) => warn && warn.lastError === sync.lastPullError)) {
    banners.push({
      kind: "pull",
      status: "error",
      text: `${t(lang, "syncPullErrorPrefix")}: ${sync.lastPullError}`,
    });
  }
  if (sync.pushEnabled !== false && sync.lastPushError) {
    banners.push({
      kind: "push",
      status: "error",
      text: `${t(lang, "syncPushErrorPrefix")}: ${sync.lastPushError}`,
    });
  }
  return banners;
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

export const MODEL_COLOR_SLOTS = 7;

/**
 * Use Magpie's seven-slot assignment for the visible model keys.
 * Sort before probing for a free slot so rank changes keep the same colors.
 */
export function assignModelColorSlots(names) {
  const slots = new Map();
  const used = new Set();
  for (const name of [...new Set(names)].sort()) {
    if (used.size === MODEL_COLOR_SLOTS) {
      break;
    }
    let hash = 0;
    for (const char of name) {
      hash = (hash * 31 + char.codePointAt(0)) >>> 0;
    }
    let slot = hash % MODEL_COLOR_SLOTS;
    while (used.has(slot)) {
      slot = (slot + 1) % MODEL_COLOR_SLOTS;
    }
    used.add(slot);
    slots.set(name, slot + 1);
  }
  return slots;
}

/**
 * Use Magpie's zero-based axis with four round intervals. At small totals use
 * whole-token ticks and fewer intervals so neighboring labels stay distinct.
 */
export function buildModelTrendScale(peak) {
  if (peak < 4) {
    const intervals = peak > 0 ? Math.ceil(peak) : 4;
    return { max: intervals, intervals, step: 1 };
  }
  const intervals = 4;
  const targetStep = peak / intervals;
  const magnitude = 10 ** Math.floor(Math.log10(targetStep));
  const step = [1, 2, 2.5, 5, 10].find((factor) => factor >= targetStep / magnitude) * magnitude;
  return { max: intervals * step, intervals, step };
}

/**
 * Build smooth SVG traces for consecutive verified slots. Horizontal tangents
 * at extrema and bounded slopes between them prevent invented rises or dips.
 */
export function buildModelTrendPaths(values, maxTokens) {
  const traces = [];
  const slot = 100 / values.length;
  const third = slot / 3;
  const coordinate = (value) => Number(value.toFixed(3));
  let run = [];

  const finish = () => {
    if (!run.length) return;
    const first = run[0];
    const last = run.at(-1);
    let line = `M${coordinate(first.x)} ${coordinate(first.y)}`;
    const slopes = run.slice(1).map((point, index) => (point.y - run[index].y) / slot);
    const tangent = (index) => {
      const left = slopes[index - 1] ?? 0;
      const right = slopes[index] ?? 0;
      return left * right > 0 ? (2 * left * right) / (left + right) : 0;
    };
    for (let index = 1; index < run.length; index += 1) {
      const from = run[index - 1];
      const to = run[index];
      const p1 = `${coordinate(from.x + third)} ${coordinate(from.y + third * tangent(index - 1))}`;
      const p2 = `${coordinate(to.x - third)} ${coordinate(to.y - third * tangent(index))}`;
      line += `C${p1} ${p2} ${coordinate(to.x)} ${coordinate(to.y)}`;
    }
    traces.push({
      line: run.length === 1 ? `${line}h.001` : line,
      area: run.length > 1 ? `${line}L${coordinate(last.x)} 100L${coordinate(first.x)} 100Z` : "",
    });
    run = [];
  };

  values.forEach((value, index) => {
    if (value === null) {
      finish();
    } else {
      run.push({ x: (index + 0.5) * slot, y: 100 - (value / maxTokens) * 100 });
    }
  });
  finish();
  return traces;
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

/**
 * Format a trend point's compact axis label. Hour buckets use 24-hour labels;
 * day buckets use the backend-provided MM-DD label or the day suffix.
 */
export function formatTrendPointLabel(point) {
  if (!point || typeof point !== "object") {
    return "";
  }
  if (Number.isInteger(point.hour) && point.hour >= 0 && point.hour <= 23) {
    return `${String(point.hour).padStart(2, "0")}:00`;
  }
  if (typeof point.label === "string" && point.label) {
    return point.label;
  }
  const day = typeof point.day === "string" ? point.day : "";
  return day.length === 10 ? day.slice(5) : day;
}

/**
 * Format a trend point's full hover title. Hour buckets include the calendar
 * day so repeated daily hours can never be confused.
 */
export function formatTrendPointTitle(point) {
  if (!point || typeof point !== "object") {
    return "";
  }
  const day = typeof point.day === "string" ? point.day : "";
  if (Number.isInteger(point.hour) && point.hour >= 0 && point.hour <= 23) {
    return `${day} ${formatTrendPointLabel(point)}`.trim();
  }
  return day;
}

/**
 * Choose a sparse axis-label interval that keeps dense 24/30-slot charts legible.
 */
export function trendLabelEvery(count) {
  const n = Number(count) || 0;
  if (n <= 8) {
    return 1;
  }
  return n <= 31 ? Math.ceil(n / 6) : Math.ceil(n / 5);
}

/**
 * Decide whether a sparse axis tick should render. The terminal tick is always
 * kept, but a penultimate regular tick is dropped when it would crowd the last
 * label at narrow widths. With a one-slot interval every label remains visible.
 */
export function trendShowLabel(index, count, every) {
  const n = Math.max(0, Math.floor(Number(count) || 0));
  const step = Math.max(1, Math.floor(Number(every) || 1));
  if (!Number.isInteger(index) || index < 0 || index >= n) {
    return false;
  }
  if (index === 0 || index === n - 1) {
    return true;
  }
  if (index % step !== 0) {
    return false;
  }
  return n - 1 - index >= step;
}

/**
 * Build the visual axis plan for a trend chart. Today keeps all hourly bars but
 * labels only the 12 even hours (00, 02, … 22), while date buckets keep the
 * existing sparse terminal-tick policy. Hover/keyboard detail is unaffected.
 */
export function buildTrendAxisModel(points = [], { bucket = "day", every = 1 } = {}) {
  const n = points.length;
  return points.map((point, index) => {
    if (bucket === "hour") {
      const hour = point?.hour;
      const show = Number.isInteger(hour) && hour >= 0 && hour < 24 && hour % 2 === 0;
      const compactLabel = show ? String(hour).padStart(2, "0") : "";
      return {
        index,
        show,
        fullLabel: show ? `${compactLabel}:00` : "",
        compactLabel,
      };
    }
    const show = trendShowLabel(index, n, every);
    const label = show ? formatTrendPointLabel(point) : "";
    return {
      index,
      show,
      fullLabel: label,
      compactLabel: label,
    };
  });
}

/**
 * Resolve a roving-tab-stop target for chart keyboard navigation. Returns null
 * for keys the chart does not handle so Tab and other shortcuts keep working.
 */
export function trendFocusTarget(currentIndex, key, count) {
  const n = Math.max(0, Math.floor(Number(count) || 0));
  if (n === 0) {
    return null;
  }
  const current = Number.isInteger(currentIndex) && currentIndex >= 0 && currentIndex < n
    ? currentIndex
    : 0;
  switch (key) {
    case "ArrowRight":
    case "ArrowDown":
      return Math.min(n - 1, current + 1);
    case "ArrowLeft":
    case "ArrowUp":
      return Math.max(0, current - 1);
    case "Home":
      return 0;
    case "End":
      return n - 1;
    default:
      return null;
  }
}

/**
 * Stable key for a range/device selection so last-good data can be reused only
 * for the exact selection that produced it.
 */
export function summarySelectionKey(range, device) {
  return `${range}|${device}`;
}

/**
 * True only for a partial chart's completely empty bucket. A bucket with calls
 * or cost but no tokens is verified activity and must keep its real tooltip.
 */
export function isUnverifiedEmptyTrendPoint(point, availability = "ok") {
  if (availability !== "partial" || !point || typeof point !== "object") {
    return false;
  }
  return ["totalTokens", "calls", "errors", "cost", "input", "output", "cacheRead", "cacheWrite"]
    .every((key) => !Number(point[key]));
}

/**
 * Format /api/test-connection success feedback using top-level canPush
 * (true -> read/write, false -> read-only, null/absent -> omitted so unknown
 * permissions are never mislabeled as read-only).
 */
export function formatTestConnectionFeedback(res, lang = "en") {
  const branch = res?.branch || "";
  const branchNote = res?.branchExists
    ? branch
    : `${branch} (${t(lang, "branchMissingWarning")})`;
  const parts = [branchNote];
  if (res?.canPush === true) {
    parts.push(t(lang, "readWriteNote"));
  } else if (res?.canPush === false) {
    parts.push(t(lang, "readOnlyNote"));
  }
  return `${t(lang, "testSuccess")}: ${res?.repo || ""} [${parts.join(", ")}]`;
}

/**
 * Determine the effective log level driving UI rotation disable state.
 */
export function resolveUiEffectiveLogLevel({ draftLevel, config } = {}) {
  if (config?.logDisabledReason) {
    return "off";
  }
  if (config?.logLevelSource === "env") {
    return config.effectiveLogLevel || "off";
  }
  return draftLevel || "off";
}

/**
 * Format the bilingual log retention ceiling hint below size/file selectors.
 */
export function formatLogRetentionHint(maxSizeMb, maxFiles, lang = "en") {
  const size = Number(maxSizeMb) || 2;
  const files = Number(maxFiles) || 3;
  const total = size * files;
  if (resolveLang(lang) === "zh") {
    return `最多保留 ${files} 个文件（单文件上限 ${size} MiB，总上限约 ${total} MiB）。`;
  }
  return `Keeps up to ${files} file${files === 1 ? "" : "s"} (${size} MiB each, up to ${total} MiB total).`;
}

/**
 * Format a single parsed structured log entry for inline preview rendering.
 */
export function formatLogPreviewLine(entry) {
  const metaPairs = Object.entries(entry?.meta || {}).map(([k, v]) => `${k}=${v}`);
  const metaSuffix = metaPairs.length > 0 ? ` (${metaPairs.join(" ")})` : "";
  return `${entry?.ts || ""} [${String(entry?.level || "").toUpperCase()}] ${entry?.event || ""} — ${entry?.msg || ""}${metaSuffix}`;
}

export const ACTIVITY_WEEKDAY_KEYS = Object.freeze([
  "weekdayMon",
  "weekdayTue",
  "weekdayWed",
  "weekdayThu",
  "weekdayFri",
  "weekdaySat",
  "weekdaySun",
]);

export function activityMetricValue(cell, metric = "tokens") {
  if (!cell || typeof cell !== "object") {
    return 0;
  }
  if (metric === "calls") {
    return Number(cell.calls) || 0;
  }
  if (metric === "cost") {
    return Number(cell.cost) || 0;
  }
  return Number(cell.totalTokens) || 0;
}

export function computeHeatLevel(value, maxValue) {
  if (!(value > 0) || !(maxValue > 0)) {
    return 0;
  }
  return Math.min(4, Math.max(1, Math.ceil((value / maxValue) * 4)));
}

// Sparse grids use relative intensity. Larger samples use quartiles so a
// single unusually busy day cannot flatten the rest of the distribution.
function heatScale(values) {
  const sorted = values.sort((a, b) => a - b);
  const max = sorted.at(-1) || 0;
  if (sorted.length < 8) return (value) => computeHeatLevel(value, max);
  const thresholds = [0.25, 0.5, 0.75].map((p) => sorted[Math.floor(sorted.length * p)]);
  return (value) => {
    if (value >= max) return 4;
    const index = thresholds.findIndex((limit) => value <= limit);
    return index < 0 ? 4 : index + 1;
  };
}

export function formatHourWindow(hour) {
  const start = String(hour).padStart(2, "0");
  const end = String((hour + 1) % 24).padStart(2, "0");
  return `${start}:00–${end}:00`;
}

export function computeActivityStats(activity, { metric = "tokens", daily = null } = {}) {
  const activeDays = activity?.stats?.activeDays ?? 0;
  const avgCallsPerActiveDay = activity?.stats?.avgCallsPerActiveDay ?? null;

  let peakHour = null;
  if (activity?.hourly && activity.hourly.availability !== "unavailable") {
    const matrix = activity.hourly.matrix || [];
    let bestHour = -1;
    let bestValue = 0;
    for (let h = 0; h < 24; h += 1) {
      let sum = 0;
      for (let w = 0; w < 7; w += 1) {
        sum += activityMetricValue(matrix[w]?.[h], metric);
      }
      if (sum > bestValue) {
        bestValue = sum;
        bestHour = h;
      }
    }
    if (bestHour >= 0) {
      peakHour = {
        hour: bestHour,
        label: formatHourWindow(bestHour),
        value: metric === "cost" ? Math.round(bestValue * 1e6) / 1e6 : bestValue,
      };
    }
  }

  let peakDay = null;
  const daySource = Array.isArray(daily) && daily.length > 0
    ? daily
    : (activity?.calendar?.days || []);
  for (const entry of daySource) {
    if (entry.missing) {
      continue;
    }
    const val = activityMetricValue(entry, metric);
    if (val > (peakDay ? peakDay.value : 0)) {
      peakDay = { day: entry.day, value: val };
    }
  }

  return {
    peakHour,
    activeDays,
    avgCallsPerActiveDay,
    peakDay,
  };
}

export function buildHourlyHeatmapModel(activity, metric = "tokens") {
  const hourly = activity?.hourly;
  const availability = hourly?.availability || "unavailable";
  const matrix = hourly?.matrix || [];
  const coveredWeekdays = hourly?.coveredWeekdays || [false, false, false, false, false, false, false];

  const positives = [];
  let coveredDayCount = 0;
  const hourSums = Array.from({ length: 24 }, (_, hour) => ({
    hour,
    calls: 0,
    totalTokens: 0,
    cost: 0,
    value: 0,
  }));

  if (availability !== "unavailable") {
    for (let w = 0; w < 7; w += 1) {
      if (!coveredWeekdays[w]) {
        continue;
      }
      coveredDayCount += 1;
      for (let h = 0; h < 24; h += 1) {
        const raw = matrix[w]?.[h];
        const val = activityMetricValue(raw, metric);
        if (val > 0) positives.push(val);
        hourSums[h].calls += Number(raw?.calls) || 0;
        hourSums[h].totalTokens += Number(raw?.totalTokens) || 0;
        hourSums[h].cost = Math.round((hourSums[h].cost + (Number(raw?.cost) || 0)) * 1e6) / 1e6;
        hourSums[h].value = Math.round((hourSums[h].value + val) * 1e6) / 1e6;
      }
    }
  }

  let hourMaxValue = 0;
  let peakHourIndex = -1;
  for (let h = 0; h < 24; h += 1) {
    if (hourSums[h].value > hourMaxValue) {
      hourMaxValue = hourSums[h].value;
      peakHourIndex = h;
    }
  }
  const hourTotals = hourSums.map((item) => ({
    ...item,
    ratio: hourMaxValue > 0 ? item.value / hourMaxValue : 0,
    isPeak: availability !== "unavailable" && item.hour === peakHourIndex && item.value > 0,
    state: availability === "unavailable"
      ? "missing"
      : (item.value > 0 ? "active" : "zero"),
  }));

  const levelFor = heatScale(positives);
  const maxValue = positives.at(-1) || 0;
  const rows = [];
  for (let w = 0; w < 7; w += 1) {
    const cells = [];
    const covered = availability !== "unavailable" && Boolean(coveredWeekdays[w]);
    for (let h = 0; h < 24; h += 1) {
      const raw = matrix[w]?.[h];
      const calls = Number(raw?.calls) || 0;
      const totalTokens = Number(raw?.totalTokens) || 0;
      const cost = Number(raw?.cost) || 0;
      const value = covered ? activityMetricValue(raw, metric) : 0;
      let state;
      let level;
      if (!covered) {
        state = availability === "unavailable" ? "missing" : "out-of-range";
        level = -1;
      } else if (value > 0) {
        state = "active";
        level = levelFor(value);
      } else {
        state = "zero";
        level = 0;
      }
      cells.push({
        weekday: w,
        hour: h,
        calls,
        totalTokens,
        cost,
        value,
        state,
        level,
      });
    }
    rows.push({
      weekday: w,
      labelKey: ACTIVITY_WEEKDAY_KEYS[w],
      covered,
      cells,
    });
  }

  return {
    availability,
    maxValue,
    hourMaxValue,
    coveredDayCount,
    dailyOnly: hourly?.dailyOnly || null,
    hourTotals,
    rows,
  };
}

export function buildCalendarHeatmapModel(activity, metric = "tokens") {
  const calendar = activity?.calendar;
  const availability = calendar?.availability || "unavailable";
  const days = calendar?.days || [];

  const positives = [];
  for (const day of days) {
    if (!day.missing) {
      const val = activityMetricValue(day, metric);
      if (val > 0) positives.push(val);
    }
  }

  const levelFor = heatScale(positives);
  const maxValue = positives.at(-1) || 0;
  const weeks = [];
  if (days.length > 0) {
    const firstWeekday = days[0].weekday;
    let currentWeek = [];
    for (let pad = 0; pad < firstWeekday; pad += 1) {
      currentWeek.push({ day: null, weekday: pad, state: "out-of-range", level: -1, calls: 0, totalTokens: 0, cost: 0, value: 0 });
    }
    for (const entry of days) {
      const value = entry.missing ? 0 : activityMetricValue(entry, metric);
      let state;
      let level;
      if (entry.missing) {
        state = "missing";
        level = -1;
      } else if (value > 0) {
        state = "active";
        level = levelFor(value);
      } else {
        state = "zero";
        level = 0;
      }
      currentWeek.push({
        day: entry.day,
        weekday: entry.weekday,
        calls: entry.calls,
        totalTokens: entry.totalTokens,
        cost: entry.cost,
        hasHourly: Boolean(entry.hasHourly),
        hasDailyOnly: Boolean(entry.hasDailyOnly),
        value,
        state,
        level,
      });
      if (currentWeek.length === 7) {
        weeks.push(currentWeek);
        currentWeek = [];
      }
    }
    if (currentWeek.length > 0) {
      for (let pad = currentWeek.length; pad < 7; pad += 1) {
        currentWeek.push({ day: null, weekday: pad, state: "out-of-range", level: -1, calls: 0, totalTokens: 0, cost: 0, value: 0 });
      }
      weeks.push(currentWeek);
    }
  }

  return {
    availability,
    startDay: calendar?.startDay || null,
    endDay: calendar?.endDay || null,
    truncated: Boolean(calendar?.truncated),
    maxValue,
    weeks,
  };
}

export function activityGridFocusTarget(currentIndex, key, { cols, count }) {
  if (!(count > 0) || !(cols > 0)) {
    return null;
  }
  const current = Number.isInteger(currentIndex) && currentIndex >= 0 && currentIndex < count
    ? currentIndex
    : 0;
  switch (key) {
    case "ArrowRight":
      return Math.min(count - 1, current + 1);
    case "ArrowLeft":
      return Math.max(0, current - 1);
    case "ArrowDown":
      return Math.min(count - 1, current + cols);
    case "ArrowUp":
      return Math.max(0, current - cols);
    case "Home":
      return 0;
    case "End":
      return count - 1;
    default:
      return null;
  }
}
