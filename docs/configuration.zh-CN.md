# 配置指南

[English](configuration.md) | **简体中文**

[← 返回 README](../README.zh-CN.md) · [命令行指南 →](cli.zh-CN.md)

`magpie-multi-usage` 对本机用量开箱即用，无需任何配置。当多台设备使用**不同的 Magpie 配置**（例如工作与个人配置分开，或独立的无头 `magpie serve` 节点，没有同步同一份配置）时，可通过专用的私有 GitHub 仓库汇总各端脱敏用量，而不合并你的 Magpie 配置，也不修改 Magpie 自身用量文件。

## 1. 创建专用私有 GitHub 仓库

1. 在 GitHub 上新建一个仅用于存放脱敏用量统计的仓库（例如 `<you>/magpie-usage-stats`）。
2. 将可见性设为 **Private**（私有）。
3. 保持完全空仓库即可（无需提前创建 README、`.gitignore` 或许可证）。只要**分支（可选）**留空——或填写仓库的默认分支（如 `main`）——首次同步会自动创建 `<prefix>/README.md` 初始化默认分支，再提交本机快照。

> [!IMPORTANT]
> 请**不要**复用 Magpie 的配置同步仓库，也**不要**使用公共仓库。本插件在每次读取和 ref 更新前都会直接向 GitHub 元数据校验 `private === true`，并拒绝公共仓库（`PUBLIC_REPO_REFUSED`）。

## 2. 在 GitHub 创建并添加 Fine-grained PAT

创建一个作用域严格限定在专用统计仓库的 GitHub **细粒度个人访问令牌（Fine-grained PAT）**：

1. 登录 GitHub，点击右上角头像 → **Settings**（设置）。
2. 在左侧栏底部进入 **Developer settings** → **Personal access tokens** → **Fine-grained tokens**。
3. 点击 **Generate new token**。
4. 填写 **Token name**（例如 `magpie-usage-workstation` 或 `magpie-usage-viewer`）并选择 **Expiration**（有效期）。
5. 在 **Resource owner** 中选择拥有该专用统计仓库的账号或组织。
6. 在 **Repository access** 中选择 **Only select repositories**，仅勾选你的专用私有统计仓库（例如 `<you>/magpie-usage-stats`）。
7. 在 **Permissions** → **Repository permissions** 中找到 **Contents**，按机器用途选择权限：
   - **上报本机用量的机器**（工作站、笔记本、无头节点）：选择 **Read and write**（`Contents: Read and write`）。
   - **仅查看汇总的机器**（不上报本机用量）：选择 **Read-only**（`Contents: Read-only`），并在插件设置中取消勾选 **上报本机用量**。
   - 其余所有仓库与账号权限保持 **No access**（GitHub 会自动附带 `Metadata: Read-only`）。
8. 点击 **Generate token**，立即复制生成的令牌（`github_pat_...`）——GitHub 仅显示这一次。

### 在插件中添加令牌

- **Magpie 桌面端 / `magpie web`**：打开 **多端用量** → 点击左侧 **详情** 下方的 **设置**（窄窗口下位于底部导航）（或提示条中的 **去配置**）→ 打开 **同步仓库** → 将令牌粘贴到 **GitHub Fine-grained PAT** → 点击 **测试连接** → 点击 **保存并同步**。令牌会以 `0600` 权限保存在本机 `<dataDir>/credentials.json`。
- **无头 `magpie serve` 节点**：可使用[无头命令行（CLI）](cli.zh-CN.md)（`magpie-multi-usage config set ...` 与 `config set-token --stdin`）、通过环境变量 `MAGPIE_MULTI_USAGE_GITHUB_TOKEN` 提供，或写入 `0600` 权限的 `<dataDir>/credentials.json`。详见下方 [无头 `magpie serve` 配置](#5-无头-magpie-serve-配置)。

> [!CAUTION]
> 切勿将 GitHub PAT 写入 Magpie 的明文 `plugins.json`（`magpie.options`）。插件会从 `config.json` 中剔除敏感字段，且只从 `MAGPIE_MULTI_USAGE_GITHUB_TOKEN` 或 `0600` 权限的 `<dataDir>/credentials.json` 读取 PAT。

## 3. 设置页面说明

打开 **多端用量 → 设置**，通过版本号左侧的标签在 **常规** 和 **同步仓库** 之间切换。两个标签页共用 **保存并同步** 按钮。已保存的设置加载完成后即可编辑。

### 常规

| 界面字段 | 配置键 | 默认值 | 说明 |
| --- | --- | --- | --- |
| **界面语言** | `lang` | `"auto"` | 界面显示语言：**跟随系统**（`auto`）、**English**（`en`）或 **中文**（`zh`）。切换后立即生效并持久化到 `<dataDir>/config.json`。 |
| **持久设备 ID** | *（只读）* | *（自动）* | 决定本机在中继仓库中的 `<prefix>/<device-id>/` 目录。插件优先使用 Magpie `usage-computer.json` 中的设备 ID，其次使用 `<dataDir>/state.json` 中已保存的备用 ID。两者都不可用时，插件会生成并保存由 32 个十六进制字符组成的备用 ID。现有设备 ID 和历史用量无需迁移。 |
| **本机名称** | `deviceName` | `""` | 可选的自定义名称（最多 80 个字符）。留空时依次回退到 Magpie `usage-computer.json` 的名称、操作系统主机名、设备 ID。 |
| **排除转发请求** | `filterForwarded` | `true` | 排除 `via` 字段非空的调用，防止两个 Magpie 节点转发并同时上报时重复计数。 |
| **自动同步间隔** | `autoSyncIntervalMin` | `3` | 可选 **手动**、**3 分钟**、**15 分钟**、**30 分钟**或 **60 分钟**。详见[定时同步](#定时同步)。 |

### 日志记录

展开 **设置 → 常规** 底部的 **日志记录**，可在 `<dataDir>/logs/plugin.jsonl` 启用脱敏后的 JSONL 诊断日志：

| 界面字段 | 配置键 | 默认值 | 说明 |
| --- | --- | --- | --- |
| **日志级别** | `logLevel` | `"off"` | 诊断日志详略：**关闭**（`off`）、**错误**（`error`）、**警告**（`warn`）、**信息**（`info`）或 **调试**（`debug`）。默认关闭（未开启前不创建任何日志目录或文件）。 |
| **单文件上限** | `logMaxSizeMb` | `2` | 触发轮转前的单个日志/归档文件大小上限（可选 `1`、`2`、`5`、`10` MiB）。有效日志关闭时实时禁用。 |
| **保留文件数** | `logMaxFiles` | `3` | 包含活动文件与 `.1..N` 轮转归档在内的保留总数（可选 `1`、`3`、`5`、`10`）。有效日志关闭时实时禁用。 |
| **日志文件路径** | *（只读）* | `<dataDir>/logs/plugin.jsonl` | 当前已校验生效的日志路径（路径不安全或冲突时显示 **已禁用**），附带 **查看最近日志** 与 **清空日志** 按钮。 |

**清空日志** 会使正在进行的预览请求失效，并禁用 **查看最近日志**，直到清空请求结束。如果日志轮转期间无法稳定读取，设置页会提示重试。如果设置已保存但日志保留策略延后应用，设置页会保持打开并显示原因。

### 同步仓库

| 界面字段 | 配置键 | 默认值 | 说明 |
| --- | --- | --- | --- |
| **专用私有 GitHub 仓库** | `repo` | `""` | 专用私有仓库，格式为 `owner/repo`（例如 `owner/magpie-usage-stats`）。留空则保持仅本机模式。 |
| **分支（可选）** | `branch` | `""` | 可选目标分支名。留空表示使用仓库默认分支；若填写自定义分支，该分支须已在 GitHub 上存在。 |
| **目录前缀** | `prefix` | `"devices"` | 仓库内目录前缀（`<prefix>/<device-id>/...`）。使用正斜杠分隔路径段，首尾斜杠会自动去除。 |
| **GitHub Fine-grained PAT** | *（凭据）* | *（无）* | 粘贴 Fine-grained PAT 以保存到 `0600` 权限的 `<dataDir>/credentials.json`。留空可保留已保存的令牌。已配置时下方显示脱敏提示（如 `gith...abcd`）；若由 `MAGPIE_MULTI_USAGE_GITHUB_TOKEN` 提供，则显示环境变量提示。 |
| **清除令牌** | *（操作）* | — | 当令牌保存在 `credentials.json` 时显示。点击 **清除令牌** 后，再点击 **保存并同步** 即可删除 `<dataDir>/credentials.json`。 |
| **上报本机用量** | `pushEnabled` | `true` | 将本机脱敏后的月度快照发布到中继仓库。取消勾选即为只读查看模式。 |
| **自动上报防抖间隔（秒）** | `pushIntervalSec` | `300` | 位于 **高级选项**。用于限制网关请求触发和定时同步自动上报的频率，可设为 `30`–`86400` 秒。 |

### 定时同步

配置仓库和令牌后，定时同步会拉取其他设备的用量；开启 **上报本机用量** 时，也会上报本机数据（受与请求触发推送共享的 **自动上报防抖间隔** `pushIntervalSec` 限制）。计时从插件服务启动并监听端口时开始（打开插件页可能会触发启动），只要服务仍在运行就会继续定时同步。

打开仪表盘时，页面会先显示缓存数据，再刷新一次本机用量，然后在中继到期时从后台拉取；该后台拉取不会再次读取本机用量。切回可见标签页时（受 15 秒恢复冷却限制），页面会在同一次请求中刷新本机用量并拉取。拉取间隔按仓库、分支、路径前缀和 API 地址分别计算，仪表盘拉取不会推迟定时发布。切换日期或设备筛选不会触发远端同步。选择 **手动** 会暂停定时同步、启动或切回时的自动拉取，以及网关请求触发的上报。仍可使用 **立即同步** 或 **保存并同步**。

设置标题旁显示正在运行的插件版本。GitHub 503 警告会在方括号中标出失败步骤，例如 `verify_repo`（校验仓库）或 `update_ref`（更新分支）。检查发现没有数据变化时，仍可能显示上次推送失败的警告。

仪表盘页脚会分别展示 **本地**、**拉取** 与（开启上报时的）**推送** 时间戳，即使尚未缓存任何远端设备，远端拉取或本地推送错误也会通过顶部警告横幅展示。

### 操作按钮

- **测试连接**：使用当前表单值向 GitHub 发起只读校验（令牌输入框留空时沿用已保存或环境变量令牌）。校验仓库是否为私有、分支是否可达（空仓库目标为默认分支时会提示 `空仓库，首次同步将自动初始化`），并反馈检测到的令牌权限（`读写权限` 或 `只读权限`）。
- **保存并同步**：先完整校验所有配置项与令牌格式，再写入 `<dataDir>/config.json`（并更新或清除 `<dataDir>/credentials.json`），随后立即执行本机拉取、可选推送与远端同步。在表单输入框中按 `Enter` 也会触发 **保存并同步**。

### 模型柱状图配色

在现有的 `<dataDir>/config.json` 中设置 `modelPalette`，可自定义所有时间范围的柱状图和折线图配色。`light` 和 `dark` 长度须相同，各填四个或七个六位十六进制色值。填四色时覆盖前四个色槽。保存后重新加载仪表盘。

```json
{
  "modelPalette": {"light":["#1e40af","#b45309","#047857","#be185d"],"dark":["#93c5fd","#fcd34d","#6ee7b7","#f9a8d4"]}
}
```

省略该项或将其设为 `null` 即恢复 Magpie 默认用量图的七色调色板。

## 4. 配置参考

### 插件选项（`magpie plugin options`）

日常配置请使用「多端用量」页面的「设置」。插件不提供 JSON 示例，因此只有已在 Magpie 中保存插件选项时，插件列表才会显示「选项」。仍可通过 `magpie plugin options` 读写这些选项。

通过 `magpie plugin options` 配置的值作为默认值；`<dataDir>/config.json` 中已保存的值优先级更高。
CLI 只写入本次指定的覆盖项，并保留文件中已有的覆盖项。如果旧版 CLI 已写入非预期的覆盖项，可在设置页或通过 `config set` 恢复正确的值。

| 选项 | 默认值 | 约束与说明 |
| --- | --- | --- |
| `port` | `18792` | 本地页面服务在 `127.0.0.1` 上的回环端口（`1024`–`65535`）。 |
| `dataDir` | `""` | 可选：覆盖插件独立数据目录（优先级低于 `MAGPIE_MULTI_USAGE_DATA_DIR`）。 |
| `deviceName` | `""` | 本机自定义标签（最多 80 字符）。缺省时依次回退到 `usage-computer.json` 名称、OS 主机名、设备 ID。 |
| `repo` | `""` | 专用私有 GitHub 仓库，`owner/repo` 格式。 |
| `branch` | `""` | 可选目标分支（默认为仓库默认分支）。 |
| `prefix` | `"devices"` | 仓库内目录前缀（`<prefix>/<device-id>/...`）。 |
| `pushEnabled` | `true` | 将本机脱敏快照发布到中继仓库。设为 `false` 即为只读查看模式。 |
| `autoSyncIntervalMin` | `3` | [定时同步](#定时同步)间隔，单位为分钟。手动为 `0`，其他可选 `3`、`15`、`30`、`60`。 |
| `pushIntervalSec` | `300` | 自动推送（含钩子触发与定时同步）之间的最小防抖间隔（秒，`30`–`86400`）。 |
| `filterForwarded` | `true` | 排除跨 Magpie 转发调用（`via !== ""`），防止重复计数。 |
| `logLevel` | `"off"` | 结构化诊断日志级别（`off`、`error`、`warn`、`info`、`debug`）。为 `off` 时不写入或创建任何日志文件。 |
| `logMaxSizeMb` | `2` | 单文件轮转上限（单位 MiB，可选 `1`、`2`、`5`、`10`）。 |
| `logMaxFiles` | `3` | 包含活动文件 `plugin.jsonl` 在内的最大保留文件数（可选 `1`、`3`、`5`、`10`）。 |
| `lang`*（config.json）* | `"auto"` | 界面语言（`auto`、`en` 或 `zh`），持久化于 `<dataDir>/config.json`。 |

### 数据目录（`<dataDir>`）

插件数据存放于独立的 `<dataDir>`。插件服务端、请求钩子与 CLI 使用以下路径优先级：

1. 环境变量：`MAGPIE_MULTI_USAGE_DATA_DIR`
2. 插件选项：`options.dataDir`
3. 操作系统默认目录：
   - **macOS**：设置 `XDG_DATA_HOME` 时使用 `$XDG_DATA_HOME/magpie-multi-usage`；未设置时优先沿用已存在且通过安全校验的 `~/.local/share/magpie-multi-usage`，新安装或 `~/.local/share` 权限/软链接校验失败时自动启用 `~/Library/Application Support/magpie-multi-usage`（必要时回退至 `~/.magpie-multi-usage`）。
   - **Linux**：设置 `XDG_DATA_HOME` 时使用 `$XDG_DATA_HOME/magpie-multi-usage`；未设置时优先使用 `~/.local/share/magpie-multi-usage`，当 `~/.local/share` 未通过祖先权限/软链接校验（例如 `umask 0002` 产生的 `0775` 或 `0777`）时自动回退至 `~/.magpie-multi-usage`。
   - **Windows**：`%LOCALAPPDATA%\magpie-multi-usage`（未设置时回退为 `%USERPROFILE%\AppData\Local\magpie-multi-usage`）

插件服务、网关钩子和 CLI 共用同一套路径解析与隔离校验逻辑，在使用本地存储前会检查 `<dataDir>` 与宿主 Magpie 目录、生效的 `MAGPIE_CONFIG_DIR`、`$XDG_CONFIG_HOME/magpie` 和 `~/.config/magpie` 保持隔离。显式指定的 `MAGPIE_MULTI_USAGE_DATA_DIR`、`options.dataDir` 与 `XDG_DATA_HOME` 不会自动回退，必须通过可信路径与无符号链接校验。若因旧目录父级权限不安全而自动启用了回退目录，旧数据不会被自动导入，且自动推送会暂停，直到你在设置界面或 CLI 中确认保存配置。

`<dataDir>` 内的核心文件：
- `config.json`（`0600`）：非敏感配置设置
- `credentials.json`（`0600`）：本地保存的 GitHub PAT
- `state.json`（`0600`）：备用设备 ID、本地消费游标与同步状态
- `logs/plugin.jsonl`（`0600`）：默认结构化日志文件（仅在启用日志后创建）
- `local-months/`、`remote-cache/`：本地月度台账与远端设备缓存快照

### 环境变量

| 变量 | 说明 |
| --- | --- |
| `MAGPIE_MULTI_USAGE_GITHUB_TOKEN` | 细粒度 GitHub PAT，优先级高于 `<dataDir>/credentials.json`。 |
| `MAGPIE_MULTI_USAGE_DATA_DIR` | 覆盖 `<dataDir>`（须位于 `~/.config/magpie` 之外）。详见[数据目录](#数据目录datadir)。 |
| `MAGPIE_MULTI_USAGE_GITHUB_API_BASE` | 可选的 GitHub Enterprise Server REST API 基地址（须为不含用户信息、查询串或锚点的绝对 `http://` / `https://` URL；默认为 `https://api.github.com`）。 |
| `MAGPIE_MULTI_USAGE_LOG_LEVEL` | 可选的运行时日志级别覆盖（`off`、`error`、`warn`、`info`、`debug`），优先级高于 `config.json` 中的 `logLevel`。 |
| `MAGPIE_MULTI_USAGE_LOG_FILE` | 可选的绝对日志文件路径。请使用新路径，或使用已有 `<logFile>.owner` 且归属当前 `<dataDir>` 的路径。如果已存在活动日志或带数字编号的归档，但缺少匹配的归属标记，插件将拒绝使用该路径。该路径须位于 Magpie 配置目录之外，并避开插件存储路径及保留后缀。 |
| `MAGPIE_ADDR` | 可选的回环 Magpie 网关地址（缺省时依次读取只读的 `<magpieConfigDir>/settings.json`，再回退 `http://127.0.0.1:3425`）。 |
| `MAGPIE_CONFIG_DIR` | 可选的只读 Magpie 配置目录路径（缺省时依次回退到 `$XDG_CONFIG_HOME/magpie`、`~/.config/magpie`）。 |

### Token 计算

- **总 Token**：`input + output + cacheRead + cacheWrite`（缓存 Token 不会重复计入 `input`）。
- **缓存命中率**：`cacheRead / (input + cacheRead + cacheWrite)`，与 Magpie 的 `Totals.HitRate()` 口径一致。
- **转发去重**：默认排除 `via` 非空的转发请求（`filterForwarded: true`），避免多节点转发同一请求时重复统计。

### 多端跨时区对齐

- **UTC 小时分桶**：`schemaVersion: 1` 月度快照在保留 `days` 的同时，会附加按 UTC 小时（`YYYY-MM-DDTHH`）索引的 `hours` 映射及清单中的 `hoursSha256` 校验和，与 `0.5.7` 旧版保持兼容。升级后的首次同步会自动基于本地台账时间戳在单次提交中补全所有历史月份的 `hours`，不会修改磁盘上的 `local-months/*.json`。
- **查看端时区投影**：汇总读取时，远端设备的 UTC `hours` 会投影到当前查看端的本地时区，从而使不同时区的设备（例如 `Etc/UTC` 无头服务器与 `Asia/Shanghai` 笔记本）对齐到同一本地日历日，并直接参与“今日”24 小时图表。尚未升级的旧版远端设备则自动回退到按天汇总（`dailyOnly`）。
- **半小时及非整小时时区边界说明**：每个完整的 UTC 小时桶均按整点起始时刻（`YYYY-MM-DDTHH:00:00Z`）投影到本地日历日与小时槽位。在半小时或 45 分钟偏移时区（例如 `Asia/Kolkata`、`Australia/Lord_Howe`、`Pacific/Chatham`）以及非整小时夏令时切换边界附近，同一 UTC 小时后半段产生的请求会随该 UTC 小时整点一起归入对应的本地时间槽位。

## 5. 无头 `magpie serve` 配置

在没有桌面界面的服务器上，既可直接通过[无头命令行（CLI）](cli.zh-CN.md)配置与同步，也可手动设置 `magpie plugin options` 与凭据：

1. 通过 `magpie-multi-usage config set <key> <value>` 或 `magpie plugin options` 设置非敏感选项（例如 `repo`、`deviceName`、`pushEnabled`、`autoSyncIntervalMin`、`pushIntervalSec`）。
2. 通过以下安全方式之一提供 Fine-grained PAT：
   - **环境变量（推荐用于 systemd / Docker）**：在服务环境中设置 `MAGPIE_MULTI_USAGE_GITHUB_TOKEN=github_pat_...`。
   - **CLI / 凭据文件**：运行 `printf '%s\n' "$GITHUB_PAT" | magpie-multi-usage config set-token --stdin` 写入（或手动创建 `0600` 权限的 `<dataDir>/credentials.json`）：
     ```bash
     mkdir -p ~/.local/share/magpie-multi-usage
     chmod 700 ~/.local/share/magpie-multi-usage
     printf '{"githubToken":"github_pat_..."}\n' > ~/.local/share/magpie-multi-usage/credentials.json
     chmod 600 ~/.local/share/magpie-multi-usage/credentials.json
     ```
3. 重启 `magpie serve`。

> [!NOTE]
> 启用自动同步后，即使插件页面服务尚未启动，只读请求钩子也能在网关请求完成后触发上报。若没有网关流量，可在 Magpie Web 中打开插件页以启动服务，或手动同步来发布本机用量。

## 6. 故障排查

- **提示 `PUBLIC_REPO_REFUSED`**：配置的仓库为公共仓库（或 GitHub 未确认 `private === true`）。请改用专用私有仓库。
- **测试连接提示 `BRANCH_NOT_FOUND`**：填写的自定义分支尚未创建，或空仓库指定了非默认分支。请将**分支（可选）**留空以自动初始化默认分支，或先在 GitHub 上创建该分支。
- **提示 `CREDENTIALS_INSECURE_PERMISSIONS`**：在 Linux/macOS 上，`<dataDir>/credentials.json` 对组或其他用户有权限。请执行 `chmod 600 <dataDir>/credentials.json` 修复。
- **轮换或清除令牌**：
  - **轮换**：在 GitHub 生成新的 Fine-grained PAT，粘贴到 **同步仓库** 的 **GitHub Fine-grained PAT** 输入框，点击 **测试连接** 再点击 **保存并同步**（或更新 `MAGPIE_MULTI_USAGE_GITHUB_TOKEN` 并重启 Magpie）。
  - **清除**：在 **同步仓库** 中点击 **清除令牌**，再点击 **保存并同步** 以删除 `<dataDir>/credentials.json`。若令牌来自 `MAGPIE_MULTI_USAGE_GITHUB_TOKEN`，请取消该环境变量并重启 Magpie。
- **设备名显示为主机名或设备 ID**：在 **设置 → 常规 → 本机名称** 中填写自定义名称，再点击 **保存并同步**。
- **诊断日志异常（`INVALID_LOG_FILE_ENV`、`INSECURE_LOG_TARGET`、`LOG_TARGET_OWNER_CONFLICT`）**：
  - 日志默认值为 `"off"`，开启前不会创建任何文件；可在 **设置 → 常规 → 日志记录** 开启，或执行 `magpie-multi-usage config set logLevel debug` 开启、用 `magpie-multi-usage logs` 查看，并用 `magpie-multi-usage logs --clear` 或 **清空日志** 清理。
  - 若环境变量 `MAGPIE_MULTI_USAGE_LOG_FILE` 被拒绝，请检查[路径与归属规则](#环境变量)，并确认 POSIX 权限为目录 `0700`、文件 `0600`。
- **重置插件本地数据**：删除 `<dataDir>`（POSIX 默认 `~/.local/share/magpie-multi-usage`，Windows 默认 `%LOCALAPPDATA%\magpie-multi-usage`）。Magpie 自身在 `~/.config/magpie` 中的数据不受影响，下次打开会自动重新拉取。
