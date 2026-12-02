# magpie-multi-usage

[English](README.md) | **简体中文**

一个面向 [Magpie](https://github.com/yetone/magpie) 的开源、零依赖多端 Token 用量仪表盘插件。适用于在多台配置彼此独立的机器上运行 Magpie 的场景——主工作站、无头服务器、时常离线的笔记本：每台设备将脱敏后的用量计数发布到专用私有 GitHub 仓库，任意一台机器都能查看合并仪表盘，且无需合并配置、暴露网关端口，也不必将 Magpie 的备份解密口令交给第三方插件。

## 特性亮点

- **开箱即用**：无需任何配置即可展示本机用量（包括网关请求，以及 Magpie 发现的 Claude Code、OpenCode、Codex 与 Antigravity 会话）。
- **独立多端聚合**：工作站、笔记本与无头 `magpie serve` 节点借助 Magpie 只读钩子自动发布，无需外部定时任务。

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

Magpie 桌面端和 Web 端的模型与供应商标签页均支持加载内置厂商图标。

## 多端中继配置

### 1. 创建专用私有 GitHub 仓库

新建一个仅用于存放脱敏用量统计的 **Private** 仓库（例如 `<you>/magpie-usage-stats`）。空仓库即可，无需手动创建初始提交——只要**分支**留空或填写默认分支（如 `main`），首次同步会自动初始化。

> [!IMPORTANT]
> 请**不要**复用 Magpie 配置同步仓库，也**不要**使用公共仓库。本插件在每次读取和 ref 更新前都会校验 `private === true`，并拒绝公共仓库（`PUBLIC_REPO_REFUSED`）。

### 2. 创建 Fine-grained PAT

创建 GitHub **细粒度个人访问令牌**，作用域严格限定为 **Only select repositories → 你的专用统计仓库**，权限按用途选择：

- 要上报本机用量的机器：`Contents: Read and write`。
- 只看汇总、不上报的机器：`Contents: Read-only`，并在设置中关闭 **发布本机用量**。

### 3. 配置每台机器

- **Magpie 桌面 / `magpie web`**：打开 **多端用量** → **设置**齿轮 → 填写 **设备显示名**（可选）、**私有 GitHub 仓库**（`owner/repo`）与 **PAT** → **测试连接** → **保存并同步**（保存与同步成功后设置窗口会自动关闭）。
- **无头 `magpie serve` 节点**：通过 `magpie plugin options` 设置非敏感项（`repo`、`deviceName`、`pushEnabled`、`pushIntervalSec`），PAT 通过环境变量 `MAGPIE_MULTI_USAGE_GITHUB_TOKEN`（或 `0600` 权限的 `<dataDir>/credentials.json`）提供——绝不写入明文 `plugins.json`。

> [!NOTE]
> 无头服务器的后台发布由完成的网关请求触发。若某节点没有任何流量经过网关，打开插件页面或手动刷新一次即可发布这些会话。

## 工作原理

1. 每台设备增量拉取自身用量（Magpie 回环 API），并将脱敏后的每月快照发布到仓库中自己的 `<prefix>/<device-id>/` 目录——每设备一次原子提交，互不冲突。
2. 任意机器按读取聚合：合并与按设备总量、双色 Token 柱状图（**今日**按实际小时分桶，**7/30 天**为连续日期槽位，**全部**按有数据的日期）、可点击的设备筛选、**Agents / Models / Providers** 标签页明细。今日的本机用量按上报时区的自然小时分桶；远端设备只上报每日合计，因此其数据单独显示为“无小时明细的当日合计”，不会伪造小时分布。今日保留全部 24 个小时柱，横轴每两小时标注一次（窄屏使用紧凑标签）。悬停柱体，或聚焦图表后使用方向键，可查看相同的单桶明细。离线设备保留最后一次通过哈希校验的缓存快照并标记为缓存，不可用来源绝不会显示成错误的零值。已识别的模型与供应商还会在明细列表中显示真实的厂商 Logo——随插件内置、离线提供，不发起任何外部请求——其余则回退为中性图标。

## 配置参考

### 设置与插件选项

| 字段 | 默认值 | 说明 |
| --- | --- | --- |
| `lang` | `"auto"` | 界面语言（`auto`、`en` 或 `zh`），持久化于 `<dataDir>/config.json`。 |
| `deviceName` | `""` | 本机自定义标签。缺省时依次回退到 Magpie `usage-computer.json` 的名称、OS 主机名、设备 ID。 |
| `repo` | `""` | 专用私有 GitHub 仓库，`owner/repo` 格式。 |
| `branch` | `""` | 可选目标分支（默认为仓库默认分支）。 |
| `prefix` | `"devices"` | 仓库内目录前缀（`<prefix>/<device-id>/...`）。 |
| `pushEnabled` | `true` | 将本机脱敏快照发布到中继仓库。关闭即为只读查看模式。 |
| `pushIntervalSec` | `300` | 钩子触发的自动推送之间的最小防抖间隔（秒，`30`–`86400`）。 |
| `filterForwarded` | `true` | 排除跨 Magpie 转发的调用（`via !== ""`），防止双端同时上报时重复计数。 |
| `port` | `18792` | 本地页面服务的回环端口（`127.0.0.1`）。 |
| `dataDir` | `""` | 可选：覆盖插件独立数据目录。 |

### 环境变量

| 变量 | 说明 |
| --- | --- |
| `MAGPIE_MULTI_USAGE_GITHUB_TOKEN` | 细粒度 GitHub PAT（优先级高于 `<dataDir>/credentials.json`）。 |
| `MAGPIE_MULTI_USAGE_DATA_DIR` | 覆盖插件数据目录（默认：POSIX 为 `$XDG_DATA_HOME/magpie-multi-usage` 或 `~/.local/share/magpie-multi-usage`；Windows 为 `%LOCALAPPDATA%\magpie-multi-usage`）。 |
| `MAGPIE_ADDR` | 可选的回环 Magpie 网关地址（缺省时依次读取只读的 `<magpieConfigDir>/settings.json`，再回退 `http://127.0.0.1:3425`）。 |
| `MAGPIE_CONFIG_DIR` | 可选的只读 Magpie 配置目录路径。 |

## 中继仓库布局

每台设备只写入自己专属的 `<prefix>/<device-id>/` 目录（单一原子提交），互不冲突：

```text
devices/
└── <device-id>/
    ├── manifest.json   # 设备元数据、覆盖窗口与每月 SHA-256 哈希
    ├── 2026-10.json    # 脱敏后的每日与 model/agent/provider 聚合计数
    └── 2026-11.json
```

仅存储聚合计数（`calls`、`errors`、`excludedForwarded`、`input`、`output`、`cacheRead`、`cacheWrite`、`cost`）与维度标签（`model`、`agent`、`provider`）——绝不存储提示词、响应、请求头、密钥或 IP。

## Token 计算

- **总 Token**：`input + output + cacheRead + cacheWrite`（缓存 Token 不会在 `input` 中重复计入）。
- **缓存命中率**：`cacheRead / (input + cacheRead + cacheWrite)`，与 Magpie 的 `Totals.HitRate()` 一致。
- **转发去重**：默认排除 `via` 字段非空的调用（`filterForwarded: true`），并在 `forwarded excluded` 计数中体现。

## 隐私与安全

- 不读取、也不索要 Magpie 的备份解密口令或任何凭据，不写 `~/.config/magpie`；插件数据存放在独立目录。
- 中继仓库只存聚合计数与维度标签，不含提示词、响应、密钥、邮箱或 IP。
- PAT 只存于环境变量或 `0600` 权限的 `credentials.json`；本地页面仅监听 `127.0.0.1`。

## 常见问题

- **提示 `PUBLIC_REPO_REFUSED`**：配置的是公共仓库，请改用专用私有仓库。
- **测试连接提示 `BRANCH_NOT_FOUND`**：填写的自定义分支不存在（或空仓库指定了非默认分支）；可将**分支**留空以使用仓库默认分支，或先在 GitHub 上创建该分支。
- **设备名显示成主机名**：在 **设置 → 设备显示名** 里填一个名字，再保存并同步。
- **想清空插件本地数据重来**：删除 `<dataDir>`（默认 `~/.local/share/magpie-multi-usage`）即可，Magpie 自身数据不受影响。

## 文档与开发

- 架构与文件索引：[docs/code-map.md](docs/code-map.md)
- 工程与安全规范：[docs/code-standards.md](docs/code-standards.md)

所有测试完全离线运行，基于隔离的临时目录与本地 HTTP fixtures：

```bash
HOME=$(mktemp -d) node --test test/*.test.mjs
HOME=$(mktemp -d) bun test test/
```

## 许可证

内置的厂商 Logo 为各自所有者的商标，仅用于识别。

MIT 许可证——见 [LICENSE](LICENSE)。
