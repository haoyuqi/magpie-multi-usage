# 无头命令行（CLI）使用指南

[English](cli.md) | **简体中文**

[← 返回 README](../README.zh-CN.md) · [配置指南 →](configuration.zh-CN.md)

`magpie-multi-usage` CLI 支持在无桌面 UI 环境下直接完成配置、测试中继仓库连通性、触发同步、查看汇总统计、审计重复设备身份、查看诊断日志以及运行只读健康检查。CLI 与插件服务端及网关钩子共用同一隔离的[数据目录（`<dataDir>`）](configuration.zh-CN.md#数据目录datadir)、跨进程文件锁及 Magpie 只读隔离边界。
GitHub 503 错误消息会在方括号中标出已知的失败步骤。退出码和 JSON 字段保持不变。


## 1. 调用方式

可通过 Node 22+ 或 Bun 按以下方式运行：

```bash
# 从本地克隆或已安装插件目录直接运行 CLI 入口
node /path/to/magpie-multi-usage/bin/cli.mjs <command> [options]
bun /path/to/magpie-multi-usage/bin/cli.mjs <command> [options]

# 若已链接至 PATH，也可直接运行命令名
magpie-multi-usage <command> [options]
```

随时查看帮助或版本号：

```bash
magpie-multi-usage --help
magpie-multi-usage <command> --help
magpie-multi-usage --version
```

## 2. 全局选项、输出约定与退出码

### 全局选项

| 参数 | 短参数 | 类型 | 说明 |
| --- | --- | --- | --- |
| `--json` | | boolean | 向标准输出（stdout）输出单条经过脱敏的 JSON 结果（JSON 报错时 stderr 保持为空）。 |
| `--data-dir <path>` | | string | 覆盖插件数据目录 `<dataDir>`（对应 `MAGPIE_MULTI_USAGE_DATA_DIR` / `options.dataDir`）。 |
| `--magpie-config-dir <path>` | | string | 覆盖只读的 Magpie 配置目录（对应 `MAGPIE_CONFIG_DIR`）。 |
| `--no-color` | | boolean | 禁用 ANSI 终端配色（同时遵守 `NO_COLOR` 环境变量）。 |
| `--version` | `-v` | boolean | 输出版本号（配合 `--json` 输出 `{"ok":true,"version":"..."}`）并以 `0` 退出。 |
| `--help` | `-h` | boolean | 打印顶级或子命令帮助文本（纯文本格式）并以 `0` 退出。 |

### 输出分流约定

- **人类可读模式**：正常结果写入 `stdout`；失败与错误诊断写入 `stderr`。
- **JSON 模式（`--json`）**：向 `stdout` 写入单个合法 JSON 对象（错误时为 `{ "ok": false, "code", "message" }`），并保持 `stderr` 为空（`--help` 始终打印纯文本帮助）。
- 所有错误消息与终端输出均经 `sanitizeCliOutput()` 过滤，自动脱敏 GitHub PAT、`Authorization` / `X-Multi-Usage-Token` 请求头及 URL 内嵌凭据。

### 退出码

| 退出码 | 含义 |
| --- | --- |
| `0` | 成功（`--help`、`--version`、无失败项的 `doctor`，或无异常发现的 `devices audit`）。 |
| `1` | 运行时错误、文件系统安全校验失败、网络/同步/配置部分写入失败，或权限检查失败（含 `test --require-write` 不满足写权限）。 |
| `2` | 命令或参数语法错误、互斥或冲突参数、不支持或受保护的配置键、交互式 TTY 标准输入被拒绝，或 stdin 令牌超过 `4096` 字节。 |
| `3` | `devices audit --fail-on-findings` 发现身份分叉/重叠日期，或 `doctor` 出现 `fail` 检查项（启用 `--strict` 时出现 `warn` 也会返回 `3`）。 |

## 3. 子命令参考

| 命令 | 性质 | 用途 |
| --- | --- | --- |
| `status` | 只读 | 查看配置摘要、日志配置、设备身份、同步时间与服务健康状态 |
| `sync` | 写入 | 拉取本机 Magpie 用量、推送本机快照或拉取远端设备数据 |
| `test` | 只读 | 校验私有仓库属性、分支可达性与令牌权限 |
| `summary` | 默认只读（`--local-sync` 时写入） | 查看多端及单设备 Token 用量汇总与拆解 |
| `config` | 只读（`get`）/ 写入（`set`、`set-token`、`clear-token`） | 读写 `config.json` 与 `0600` 权限的 `credentials.json` |
| `devices` | 只读 | 列出设备并审计身份分叉或日期重叠 |
| `logs` | 默认只读（`--clear` 时清空） | 查看、过滤、跟踪或清空脱敏 JSONL 诊断日志 |
| `doctor` | 只读 | 检查存储信任链、文件完整性、权限、锁产物、日志与本地健康 |

### `status`（只读）

检查当前插件配置摘要、有效日志配置摘要（`logging` 字段）、解析后的设备身份、身份分叉状态（`identityMismatch`，与 `devices audit` / `doctor` 判定规则一致）、同步时间戳（`lastPushAttemptAt` 与 `lastPullAttemptAt` 在同步成功与失败时均会更新）以及本机回环服务 `/api/health`（1000 ms 超时，禁止重定向）。`service` 对象报告 `running`、`port` 以及健康端点返回的插件 `version`（兼容旧版 `pluginVersion` 响应）：

```bash
magpie-multi-usage status
magpie-multi-usage status --json
```

只读保证：不会创建缺失的 `<dataDir>` 或 `state.json`（若 `usage-computer.json` 与 `fallbackDeviceId` 均不存在，则返回 `deviceId: null`、`source: "uninitialized"`）。

### `sync`

触发本机 Magpie 数据拉取、向中继仓库推送或从远端拉取：

```bash
# 完整刷新：拉取本机 + 推送（若开启 pushEnabled）+ 拉取远端
magpie-multi-usage sync

# 适合无头节点 cron / systemd 定时任务：先本机拉取并推送，远端仅在过期时拉取
magpie-multi-usage sync --if-stale

# 单阶段模式（三选一，互斥）
magpie-multi-usage sync --local-only
magpie-multi-usage sync --push-only [--force]
magpie-multi-usage sync --pull-only [--if-stale]
```

说明：
- `--local-only`、`--push-only`、`--pull-only` 相互排斥，同时指定多个返回退出码 `2`。
- 非法组合（如 `--local-only` 搭配 `--if-stale` 或 `--force`、`--push-only` 搭配 `--if-stale`、`--pull-only` 搭配 `--force`）均以退出码 `2` 拒绝。
- `--pull-only` 不读取本机 Magpie 网关。搭配 `--if-stale` 时按当前中继独立计算 `autoSyncIntervalMin`，仍在间隔内、处于手动模式（`0`）或未配置仓库时跳过 GitHub 请求。共用数据目录的 CLI 和仪表盘拉取会依次执行。

### `test`（只读）

校验专用私有仓库元数据、目标分支可达性与令牌权限，不写入也不修改 `state.json`：

```bash
# 使用已保存的配置与令牌测试
magpie-multi-usage test

# 测试指定参数，并要求令牌确认具备推送权限
printf '%s\n' "$TOKEN" | magpie-multi-usage test \
  --repo owner/magpie-usage-stats \
  --branch main \
  --prefix devices \
  --token-stdin \
  --require-write
```

### `summary`

汇总本机与已缓存远端设备的 Token 用量：

```bash
magpie-multi-usage summary [today|7d|30d|all] [--device <id|all>] [--breakdown agents|models|providers] [--local-sync]
```

示例：

```bash
# 只读查询最近 30 天汇总并按模型拆解
magpie-multi-usage summary 30d --breakdown models --json

# 先同步最新本机网关数据，再输出今日统计
magpie-multi-usage summary today --local-sync
```

说明：
- 默认时间范围为 `7d`，默认设备筛选为 `all`。
- 各范围的 JSON 输出在 `summary.trend.points[].models` 中按模型 ID 提供 `{ name, totalTokens, calls, cost }`。「今日」按查看端时区展示本机小时明细和通过校验的远端小时数据。旧版日汇总保留发布端日期，不计入小时柱状图。其他范围按日汇总。
- 未加 `--local-sync` 时保持严格只读，绝不新建 `<dataDir>` 或 `state.json`。
- 指定 `--local-sync` 且本机同步失败时返回退出码 `1`（并在 `--json` 错误响应的 `summary` 字段附上可用缓存摘要）。

### `config`

安全读写 `<dataDir>/config.json` 与 `0600` 权限的 `<dataDir>/credentials.json`：

```bash
# 查看非敏感配置视图（绝不返回明文 PAT）
magpie-multi-usage config get
magpie-multi-usage config get repo

# 修改非敏感配置（通过 <dataDir>/.config.lock 与 Web 设置页互斥同步）
magpie-multi-usage config set repo owner/magpie-usage-stats
magpie-multi-usage config set deviceName "Build Server"
magpie-multi-usage config set pushEnabled true
magpie-multi-usage config set autoSyncIntervalMin 15
magpie-multi-usage config set modelPalette '{"light":["#1e40af","#b45309","#047857","#be185d"],"dark":["#93c5fd","#fcd34d","#6ee7b7","#f9a8d4"]}'

# 仅通过非 TTY 标准输入管道写入 GitHub PAT
printf '%s\n' "$GITHUB_PAT" | magpie-multi-usage config set-token --stdin

# 清除本地保存的 credentials.json
magpie-multi-usage config clear-token
```

`config get <key>` 支持的公开键：`port`、`deviceName`、`lang`、`modelPalette`、`repo`、`branch`、`prefix`、`pushEnabled`、`pushIntervalSec`、`autoSyncIntervalMin`、`filterForwarded`、`logLevel`、`effectiveLogLevel`、`logLevelSource`、`logMaxSizeMb`、`logMaxFiles`、`logFilePath`、`deviceId`、`tokenConfigured`、`tokenSource`、`tokenHint`。

`config set` 将指定的键保存到 `<dataDir>/config.json`，并保留文件中已有的其他覆盖项。Magpie 服务加载配置时，文件中缺少的键仍会继承 Magpie 插件选项。独立 CLI 的输出根据配置文件和内置默认值生成。

`config set <key> <value>` 支持的配置键与类型：
- **字符串**：`deviceName`、`lang`（`auto|en|zh`）、`repo`、`branch`、`prefix`、`logLevel`（`off|error|warn|info|debug`）
- **布尔值**（仅接受 `true|1|false|0`）：`pushEnabled`、`filterForwarded`
- **整数**：`port`（`1024–65535`）、`pushIntervalSec`（`30–86400`）、`autoSyncIntervalMin`（`0|3|15|30|60`）、`logMaxSizeMb`（`1|2|5|10`）、`logMaxFiles`（`1|3|5|10`）
- **JSON**. `modelPalette` 接受 JSON 对象，`light` 和 `dark` 数组长度相同，各填四个或七个 `#RRGGBB` 色值。传入 `null` 恢复默认配色。修改后重新加载仪表盘。

向 `config get`/`config set` 传入 `githubToken` 或未知键、在 `config set-token` 命令行参数中直接传递令牌、交互式 TTY 输入令牌或 stdin 超过 4096 字节，均会以退出码 `2` 拒绝。设置 `logMaxSizeMb` 或 `logMaxFiles` 后立即应用本次指定的限制，`--json` 输出包含执行状态。开启调试日志且有可用空间时，写入类 `config` 命令会追加一条 `cli.command` 日志，追加操作保留现有日志和归档。只读命令不会写日志。

### `devices`

列出本机及已缓存远端设备，并审计是否存在设备身份分叉或日期重叠：

```bash
# 列出本地及已缓存远端设备（只读）
magpie-multi-usage devices list
magpie-multi-usage devices list --json

# 审计本地及缓存设备（加上 --fetch 可额外拉取远端设备清单，--fail-on-findings 在发现异常时返回 3）
magpie-multi-usage devices audit
magpie-multi-usage devices audit --fetch --fail-on-findings --json
```

`devices audit` 会检查并分类以下异常：
- `identity_mismatch`：目标仍固定在旧设备 ID、`pushedTargets[<target>].deviceId` 与当前身份不一致，或在当前目标尚未按 Magpie 身份对齐推送（或缓存/`--fetch` 远端设备中仍存在该 `fallbackDeviceId`）时 `usage-computer.json` 与 `fallbackDeviceId` 不一致。
- `aggregate_day_match`：两个设备在同一天拥有完全一致的日聚合指标。
- `local_ledger_prefix_match`：通过本地 `local-months/<YYYY-MM>.json` 中按 `seq` 排序的逐条记录，可证明旧备用设备快照恰好是本机当天台账的前缀。启用 `filterForwarded` 时先排除转发记录，并且只对唯一候选前缀做一次线性聚合。
- `partial_overlap`：两个设备存在重叠日期，但既不完全相等也无本地台账前缀证明。

使用 `--fetch` 时，如果权威列表提供了提交 SHA，CLI 会按该提交补读远端数据。补读的月份会先按 manifest 中的 SHA-256 校验，再参与比较。

### `doctor`（只读）

运行离线存储完整性、权限与本机服务连通性体检：

```bash
magpie-multi-usage doctor
magpie-multi-usage doctor --strict --json
```

检查项目：
- `platform_trust` — 校验 `<dataDir>` 上游目录不含符号链接且位于 Magpie 配置目录之外（在 Windows 上缺少 POSIX 句柄/祖先权限保证时会给出 `warn`；若为 `fail`，会附带结构化的 `reason`/`mode` 信息，跳过对 `<dataDir>` 的文件读取并返回退出码 `3`）。
- `legacy_storage` — 当自动启用了可信回退 `<dataDir>` 且不可信父目录下仍存在未导入的旧 `~/.local/share/magpie-multi-usage` 目录时输出 `warn`。
- `config_integrity`、`state_integrity` — 句柄校验与严格 JSON 解析。
- `credentials` — POSIX 下验证 `credentials.json` 是否为 `0600` 权限，缺失时标记为 `warn`（`GITHUB_TOKEN_MISSING`）。
- `identity` — 句柄只读校验 `usage-computer.json`，并检查是否存在 `IDENTITY_MISMATCH`（当前目标已按 Magpie 身份对齐且远端缓存中无旧 `fallbackDeviceId` 时不会误报）或尚未初始化。
- `magpie_gateway` — 校验回环网关地址解析（`MAGPIE_ADDR` / 只读 `settings.json`）。
- `local_ledger` — 校验 `local-months/*.json` 月度台账完整性。
- `remote_cache` — 检查已缓存远端设备快照状态与完整性。
- `service_health` — 探测 `http://127.0.0.1:<port>/api/health` 并报告服务返回的插件版本。
- `locks` — 检查 `<dataDir>` 下是否存在属主已退出的死锁、过期/损坏锁、不可读锁或残留 `.tmp.*` / `.reclaim.*` 锁文件产物。
- `logging` — 校验生效日志配置、`MAGPIE_MULTI_USAGE_LOG_FILE` / `MAGPIE_MULTI_USAGE_LOG_LEVEL` 环境变量、`.owner` 归属绑定及日志目录中卡死的 `<logFile>.lock*` 锁文件。

### `logs`

读取、实时跟踪或清空脱敏后的结构化 JSONL 插件日志（默认关闭，需先通过 `logLevel` 或 `MAGPIE_MULTI_USAGE_LOG_LEVEL` 启用）：

```bash
# 查看最近最多 200 条日志（文本格式化输出；加 --raw 输出原始重构后的 JSONL）
magpie-multi-usage logs
magpie-multi-usage logs --limit 50 --level info --json
magpie-multi-usage logs --raw

# 持续跟踪新增日志直到中断
magpie-multi-usage logs --follow

# 清空当前日志与轮转归档文件（即使 config.json 损坏也安全可用）
magpie-multi-usage logs --clear
```

说明：
- `--limit <1-500>` 默认为 `200`；`--level` 支持 `error`、`warn`、`info`、`debug`（传入 `off` 返回退出码 `2`）。
- `--clear` 不能与 `--follow`、`--raw`、`--limit` 或 `--level` 同时使用（退出码 `2`）。
- 只读的 `logs` 查询不会新建缺失的日志目录，也不会写入 `cli.command` 日志条目。
- `--follow` 使用与每次轮询相同的 500 条有界窗口建立位置，并且只显示该窗口中请求的 `--limit` 尾部，因此较小的 `--limit` 不会重放更早的历史。已被保留窗口淘汰、被轮转或 `--clear` 移除的事件可能不再报告；follow 不承诺超出该边界的完整覆盖。
- 读取期间若发生活动文件轮转、替换或截断，会在既定的扫描/响应预算内重试。若所有有界尝试仍不稳定，`logs --json` 返回空的 `entries`、`truncated: true` 与 `unstable: true`；follow 会保留上一次位置并等待下一次稳定轮询，而不是重放历史。若初始种子读取本身不稳定，则第一次稳定轮询会成为种子，并只显示请求的尾部。
- [自定义日志路径](configuration.zh-CN.md#环境变量)中已有活动日志或带数字编号的归档时，须有匹配的归属标记。若无法验证归属，`logs` 会报告 `LOG_TARGET_OWNER_CONFLICT` 并保留原文件。

## 4. 常见无头场景工作流

### 在无头 Linux 主机上完成初始化

```bash
magpie-multi-usage config set repo owner/magpie-usage-stats
magpie-multi-usage config set deviceName "headless-node-1"
printf '%s\n' "$GITHUB_PAT" | magpie-multi-usage config set-token --stdin
magpie-multi-usage test --require-write
magpie-multi-usage sync
```

### 配合 systemd / cron 定期同步

```bash
magpie-multi-usage sync --if-stale
```

### 自动化巡检与监控

```bash
magpie-multi-usage doctor --strict --json
```

### 开启与排查诊断日志

```bash
magpie-multi-usage config set logLevel debug
magpie-multi-usage logs --follow
magpie-multi-usage logs --clear
```

## 5. 安全与隔离约束

- **严禁写入 Magpie 目录**：CLI 会在打开插件文件前拒绝两种目录重叠，即插件数据目录位于生效或默认的 Magpie 配置根目录内，或 Magpie 根目录位于 `local-months/`、`remote-cache/` 等插件保留存储路径内。两种情况均报告 `DATA_DIR_INSIDE_MAGPIE`。
- **拒绝符号链接、硬链接与 FIFO 阻塞**：祖先路径校验与只读文件打开在 POSIX 下均拒绝符号链接、多硬链接（`nlink !== 1`）、命名管道（非阻塞打开 `ENXIO`）及组/全局可写权限。
- **命令行零明文令牌**：令牌仅接受非 TTY 标准输入管道（不超过 `4096` 字节）、`MAGPIE_MULTI_USAGE_GITHUB_TOKEN` 或 `0600` 的 `credentials.json`，所有错误及输出均自动脱敏。
- **配置修改原子互斥**：`config set`、`config set-token` 与 `config clear-token` 与服务端 `POST /api/config` 共享 `<dataDir>/.config.lock` 锁，并在 `config.json` 写入失败时自动回滚凭据变更。
