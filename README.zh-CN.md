# magpie-multi-usage

[English](README.md) | **简体中文**

一个面向 [Magpie](https://github.com/yetone/magpie) 的开源、零依赖多端 Token 用量仪表盘插件，以专用私有 GitHub 仓库作为仅承载脱敏统计数据的"中继"——全程不持有 Magpie 备份解密密钥、不写入 `~/.config/magpie`、也不依赖任何外部定时任务。

## 特性亮点

- **开箱即用**：即使尚未配置 GitHub 中继，也能立即展示本机的用量数据（包括网关请求，以及 Magpie 发现的原生代理会话，如 Claude Code、OpenCode、Codex 与 Antigravity）。
- **Magpie 原生界面**：与 Magpie 内置 Usage 页面的布局、亮/暗主题及 `--magpie-*` 宿主样式令牌保持一致，并支持在设置中选择英文或中文（`auto` / `en` / `zh`）。
- **独立的多端聚合**：聚合工作站、笔记本与无头 `magpie serve` 节点的数据，且无需跨机器合并配置、提供商或同步目标。
- **零解密口令**：绝不接触 Magpie 备份、凭据或同步密钥；仅通过按设备隔离、互不冲突的 JSON 文件中继脱敏后的聚合计数。
- **纯 ESM、零运行时依赖**：在 Magpie 内置的 Bun 宿主与 Node.js 22+ 上均可干净运行。

## 为什么需要这个插件

Magpie 内置的同步功能支持跨机器共享用量，但要求每台机器绑定同一个同步目标，并在完整配置备份（`.magpie-backup`）与用量文件（`.magpie-usage`）之间共用同一个加密口令。

当你在多台配置彼此独立的机器上运行 Magpie —— 例如主工作站、无头服务器以及时常离线的笔记本 —— 本插件可以在完全避免以下事项的前提下，为你提供统一的 Token 用量仪表盘：

- 跨机器合并配置、提供商或同步目标；
- 暴露 Magpie 网关端口，或依赖 Tailscale、公网 IP、SSH 访问；
- 将 Magpie 的备份解密口令交给第三方插件。

## 工作原理

1. **从 Magpie 读取本地用量**：增量拉取本机自身的用量数据流，数据来自 Magpie 的回环网关 API（`GET /v1/magpie/usage/requests?computer=this&cursor=...`），同时涵盖网关流量与 Magpie 发现的原生代理会话。
2. **自动同步无头服务器**：借助 Magpie 的只读异步 `magpie.hooks`（`onResponse`，带防抖），无头 `magpie serve` 节点无需外部定时任务即可自动发布更新。
3. **原子化发布到专用私有 GitHub 仓库**：通过 Git Data API（带比较交换 ref 更新的单一原子提交），将脱敏后的每月快照与清单写入互不冲突的按设备目录，并在任何读写之前严格拒绝公共仓库。
4. **在 Magpie 内按读取聚合**：渲染合并与按设备的总量、双色每日用量条形图、可点击的设备筛选行，以及带标签页的 **Agents / Models / Providers** 明细。当远程设备故障或离线时，保留其最后一次通过哈希校验的缓存快照，并标记为缓存数据。

## 安装

通过 Magpie 的 CLI 直接从 GitHub 安装：

```bash
magpie plugin add github:haoyuqi/magpie-multi-usage
```

或从本地克隆安装：

```bash
git clone https://github.com/haoyuqi/magpie-multi-usage.git
magpie plugin add /path/to/magpie-multi-usage
```

在 Magpie 侧边栏打开 **Multi-Device Usage**（**多端用量**）——本地用量零配置自动加载。

## 多端中继配置

### 1. 创建专用私有 GitHub 仓库

新建一个仅用于存放脱敏用量统计的 **Private** GitHub 仓库（例如 `<you>/magpie-usage-stats`），并初始化其默认分支（如附带 README 的 `main`）。

> [!IMPORTANT]
> 请**不要**复用 Magpie 配置同步仓库，也**不要**使用公共仓库。本插件在每次读取和 ref 更新前都会校验 `private === true`，并拒绝公共仓库（`PUBLIC_REPO_REFUSED`）。

### 2. 创建 Fine-grained PAT（细粒度个人访问令牌）

创建一个 GitHub **Fine-grained personal access token**，并将其作用域严格限定为 **Only select repositories → 你的专用统计仓库**：

- **发布端机器**（工作站或无头服务器）：`Contents: Read and write`（GitHub 会自动附带 `Metadata: Read-only`）。
- **只读机器**（可选的只读仪表盘）：`Contents: Read-only`（并在设置中取消勾选 **Publish this machine's usage**）。

### 3. 配置每台机器

- **Magpie Desktop / `magpie web`**：
  1. 在 Magpie 侧边栏打开 **Multi-Device Usage**，点击 **Settings**（设置）齿轮图标。
  2. 填写 **Device display name**（设备显示名，可选）、**Private GitHub repository**（`owner/repo`）与 **GitHub Fine-grained PAT**。
  3. 点击 **Test connection**（测试连接），再点击 **Save and sync**（保存并同步）。
- **无头 `magpie serve` 节点**：
  1. 通过 `magpie plugin options` 设置非敏感选项（`repo`、`deviceName`、`pushEnabled`、`pushIntervalSec`）。
  2. 通过环境变量 `MAGPIE_MULTI_USAGE_GITHUB_TOKEN` 提供 GitHub PAT（或将 `{"githubToken":"..."}` 以严格权限 `0600` 存入 `<dataDir>/credentials.json`）。切勿将 PAT 以明文形式写入 `plugins.json`。

> [!NOTE]
> 无头服务器上的自动后台发布由已完成的网关请求触发。如果某台无头机器没有任何流量经过 Magpie 网关（100% 为直接的原生代理会话），请打开插件页面或手动触发刷新来发布这些会话。

## 配置参考

### 设置与插件选项

| 字段 | 默认值 | 说明 |
| --- | --- | --- |
| `lang` | `"auto"` | 界面语言（`auto`、`en` 或 `zh`），持久化于 `<dataDir>/config.json`。 |
| `deviceName` | `""` | 本机的自定义显示名称。未设置时依次回退到 Magpie 的 `usage-computer.json` 名称、操作系统主机名、设备 ID。 |
| `repo` | `""` | 专用私有 GitHub 仓库，`owner/repo` 格式。 |
| `branch` | `""` | 可选的目标分支（默认使用仓库的默认分支）。 |
| `prefix` | `"devices"` | 仓库内的文件夹前缀（`<prefix>/<device-id>/...`）。 |
| `pushEnabled` | `true` | 将本机的脱敏快照发布到中继仓库。禁用后即为只读查看模式。 |
| `pushIntervalSec` | `300` | 自动 hook 触发推送之间的最小防抖间隔（秒，`30`–`86400`）。 |
| `filterForwarded` | `true` | 排除跨 Magpie 转发的调用（`via !== ""`），避免两端同时上报时重复计数。 |
| `port` | `18792` | 本地页面服务的回环端口（`127.0.0.1`）。 |
| `dataDir` | `""` | 可选的插件隔离数据目录覆盖项。 |

### 环境变量

| 变量 | 说明 |
| --- | --- |
| `MAGPIE_MULTI_USAGE_GITHUB_TOKEN` | Fine-grained GitHub PAT（优先级高于 `<dataDir>/credentials.json`）。 |
| `MAGPIE_MULTI_USAGE_DATA_DIR` | 覆盖插件数据目录（默认：POSIX 下为 `$XDG_DATA_HOME/magpie-multi-usage` 或 `~/.local/share/magpie-multi-usage`；Windows 下为 `%LOCALAPPDATA%\magpie-multi-usage`）。 |
| `MAGPIE_ADDR` | 可选的 Magpie 网关回环地址（依次回退到只读的 `<magpieConfigDir>/settings.json`、`http://127.0.0.1:3425`）。 |
| `MAGPIE_CONFIG_DIR` | 可选的只读 Magpie 配置目录路径。 |

## 中继仓库结构

每台设备在单一原子提交中只写入自己的 `<prefix>/<device-id>/` 目录，从根源上消除跨机器的合并冲突：

```text
devices/
└── <device-id>/
    ├── manifest.json   # device metadata, coverage window, and SHA-256 hash per month
    ├── 2026-10.json    # sanitized daily & model/agent/provider aggregate counters
    └── 2026-11.json
```

仅存储聚合计数（`calls`、`errors`、`excludedForwarded`、`input`、`output`、`cacheRead`、`cacheWrite`、`cost`）与维度标签（`model`、`agent`、`provider`）——绝不存储提示词、响应、请求头、密钥或 IP 地址。

## Token 计量

- **总 Token 数**：`input + output + cacheRead + cacheWrite`（缓存 Token 不会在 `input` 中重复计入）。
- **缓存命中率**：`cacheRead / (input + cacheRead + cacheWrite)`，与 Magpie 的 `Totals.HitRate()` 保持一致。
- **转发去重**：默认排除 `via` 字段非空的调用（`filterForwarded: true`），并在 `forwarded excluded` 计数器中报告。

## 隐私与安全保证

- 绝不请求或读取 Magpie 的备份解密口令、`.magpie-backup`、`.magpie-usage`、`providers.json`、`logins.json`、`sync.json` 或 `plugin-auth.json`。
- 绝不写入 `~/.config/magpie/*`；所有插件状态、缓存与凭据均存放在 Magpie 配置目录之外的隔离数据目录中。
- 绝不上传提示词、模型响应、提供商密钥、账户邮箱或客户端 IP。
- 在读取和 ref 更新前重新校验 `private === true` 与不可变的 `repoId`，拒绝公共仓库（`PUBLIC_REPO_REFUSED`）。
- GitHub PAT 仅存储于权限为 `0600` 的 `<dataDir>/credentials.json`（POSIX 下拒绝组/其他用户可读的文件）或 `MAGPIE_MULTI_USAGE_GITHUB_TOKEN`，绝不进入 `plugins.json`、日志或 API 响应。
- 本地页面服务严格绑定 `127.0.0.1`，执行回环 `Host`/`Origin`/导航校验、限定范围的 `Origin: null` 沙箱 CORS，以及每进程随机的 `X-Multi-Usage-Token` 请求头。

## 故障排查

- **`PUBLIC_REPO_REFUSED`**：配置的仓库为公共仓库。请改用专用私有仓库。
- **Test connection 时报 `BRANCH_NOT_FOUND`**：请先在 GitHub 上初始化目标分支（例如建仓库时附带初始 README）。
- **设备名显示为主机名（如 `dev`）**：在 **Settings → Device display name** 中设置友好名称，然后点击 **Save and sync**。
- **重置本地插件状态**：删除 `<dataDir>`（默认为 `~/.local/share/magpie-multi-usage`）；`~/.config/magpie` 中的 Magpie 历史记录不受影响，下次打开时会干净地重新导入。

## 文档与开发

- 架构与文件索引：[docs/code-map.md](docs/code-map.md)
- 工程与安全规范：[docs/code-standards.md](docs/code-standards.md)

所有测试完全离线运行，基于隔离的临时目录与本地 HTTP 固定测试数据：

```bash
HOME=$(mktemp -d) node --test test/*.test.mjs
HOME=$(mktemp -d) bun test test/
```

## 许可证

MIT 许可证 —— 详见 [LICENSE](LICENSE)。
