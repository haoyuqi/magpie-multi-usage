# magpie-multi-usage

[English](README.md) | **简体中文**

公司电脑、家里电脑、无头服务器各自用着独立的 [Magpie](https://github.com/yetone/magpie)？不用合并账号配置、不用交出备份口令、也不暴露本地端口，在一个看板里看清所有设备的 Token 用量、缓存命中率与预估费用。

装上即可**零配置**查看本机 Claude Code、Codex、OpenCode、Antigravity、Gemini CLI 等 Agent 的分时与历史用量，并附带无头命令行工具（CLI）。需要把未共享同一份 Magpie 云同步的多台设备汇总到一起时，只需 1 分钟绑定你自己的私有 GitHub 仓库——每台设备仅提交脱敏后的每日聚合计数，绝不触碰提示词、响应内容或密钥。

![Magpie 多端用量看板的 30 天模型折线图，使用示例数据](docs/images/overview-zh-dark.png)

> [!NOTE]
> Magpie 自带的云同步（WebDAV / S3 / Azure / GitHub）只在多台设备同步**同一份配置**时合并用量。如果你的所有设备本来就在共享同一份 Magpie 配置，直接开启原生用量同步即可。

## 功能特性

- **本机用量开箱即用**：无需任何配置即可查看本机网关请求及 Magpie 发现的会话（Claude Code、OpenCode、Codex、Antigravity），支持 **今日** 按小时分布图与 **7 天 / 30 天 / 全部** 趋势图。
- **用量分类**：Agents 分别显示 Antigravity 和 Antigravity CLI。对于从会话文件读取且无法确认供应商的调用，Providers 显示英文名称“Local session”。将鼠标悬停在名称上可查看原始 ID。
- **不同配置也能汇总，互不冲突**：每台设备只写入私有仓库里自己的目录。定时发布独立于仪表盘刷新，自动拉取按中继分别计算刷新间隔，离线时仍可读取通过校验的缓存。详见[定时同步](docs/configuration.zh-CN.md#定时同步)。
- **无头命令行（CLI）**：在终端或无头服务器上直接完成 `magpie-multi-usage` 配置、权限校验、同步、汇总统计、重复身份审计、环境体检与日志查看。
- **可选诊断日志**：日志默认关闭（`"off"`），开启前不会创建任何日志目录或文件；可在设置页或 CLI 中按需开关、查看与清空。
- **隐私优先、严格隔离**：绝不读取 Magpie 备份口令或凭据，绝不写入 `~/.config/magpie`；GitHub PAT 仅保存在环境变量或 `0600` 权限的本地凭据文件中。

将鼠标悬停在时间点上，或用键盘聚焦时间点，即可在图下查看汇总数据和各模型的 Token 用量。折线图用细线标记当前时间点。

## 安装

`magpie-multi-usage` 已注册到 Magpie 官方[插件注册表（`magpie-community/plugins`）](https://github.com/magpie-community/plugins)，并发布至 npm。

- **Magpie 桌面端 / `magpie web`（推荐）**：打开 **Plugins → Discover**（**插件 → 发现**），搜索 **Multi-Device Usage**（`magpie-multi-usage`），点击 **Install**（安装）即可。
- **Magpie CLI**：

  ```bash
  magpie plugin add magpie-multi-usage
  ```

- **从 GitHub 或本地源码安装（可选）**：

  ```bash
  magpie plugin add github:haoyuqi/magpie-multi-usage
  # 或从本地克隆路径安装：
  magpie plugin add /path/to/magpie-multi-usage
  ```

安装后在 Magpie 侧边栏打开 **Multi-Device Usage**（**多端用量**）——本机用量零配置自动加载。

## 多端汇总配置

如需把使用不同 Magpie 配置的多台设备汇总到一个视图中：

1. 新建一个专用的 **Private** GitHub 仓库（保持空仓库即可，切勿复用 Magpie 配置同步仓库或使用公共仓库）。
2. 创建一个仅授权该仓库的 GitHub **Fine-grained PAT**（上报设备选 `Contents: Read and write`，仅查看设备选 `Contents: Read-only`）。
3. 打开 **多端用量 → 设置 → 同步仓库**，填写仓库与 PAT，点击 **测试连接** 后点击 **保存并同步**。

完整的 PAT 创建教程、设置页说明、插件选项与环境变量、无头 `magpie serve` 部署及常见问题排查，请参阅 **[配置指南](docs/configuration.zh-CN.md)**。

## 无头命令行（CLI）

无需打开网页界面即可在终端（Node 22+ 或 Bun）管理无头节点与自动化同步：

```bash
magpie-multi-usage status
magpie-multi-usage config set repo owner/magpie-usage-stats
printf '%s\n' "$GITHUB_PAT" | magpie-multi-usage config set-token --stdin
magpie-multi-usage test --require-write
magpie-multi-usage sync --if-stale
magpie-multi-usage doctor --strict
```

结构化诊断日志（`<dataDir>/logs/plugin.jsonl`）默认关闭，可在 **设置 → 常规 → 日志记录** 开启，或执行 `magpie-multi-usage config set logLevel info` 后通过 `magpie-multi-usage logs` 查看。`logs --follow` 以增量方式读取且不会重放旧历史；日志保留策略延迟应用时，设置对话框会保持打开并显示原因。完整命令、参数、`--json` 输出格式与退出码请参阅 **[无头命令行（CLI）指南](docs/cli.zh-CN.md)**。

每次执行 `config set` 只保存指定项，其余配置仍可继承 Magpie 插件选项。

## 隐私与数据模型

- **严格目录隔离**：插件服务和钩子会校验插件存储与 Magpie 宿主目录及配置目录的隔离。GitHub PAT 仅存于 `MAGPIE_MULTI_USAGE_GITHUB_TOKEN` 或 `0600` 权限的 `<dataDir>/credentials.json`，本地页面服务仅监听 `127.0.0.1`。详见[数据目录规则](docs/configuration.zh-CN.md#数据目录datadir)。
- **只读网关钩子**：Magpie 会在每次网关响应时调用 `hooks.mjs`；钩子直接忽略响应内容本身，仅用于触发防抖后台用量同步。
- **仓库仅存脱敏统计**：每个设备仅向自己的 `<prefix>/<device-id>/` 目录提交聚合计数（`calls`、`errors`、`excludedForwarded`、`input`、`output`、`cacheRead`、`cacheWrite`、`cost`）与维度标签（`model`、`agent`、`provider`）——绝不含提示词、响应、请求头、密钥或 IP：

```text
devices/
└── <device-id>/
    ├── manifest.json   # 设备元数据、覆盖窗口与每月 SHA-256 哈希
    └── 2026-11.json    # 脱敏后的每日与 model/agent/provider 聚合计数
```

- **Token 统计口径**：总 Token = `input + output + cacheRead + cacheWrite`，缓存命中率与 Magpie 一致（`cacheRead / (input + cacheRead + cacheWrite)`），默认排除跨节点转发调用（`filterForwarded: true`）。详见[配置指南 · Token 计算](docs/configuration.zh-CN.md#token-计算)。

## 文档与开发

- [配置指南](docs/configuration.zh-CN.md) — GitHub PAT 配置、设置页面、选项与环境变量、`<dataDir>` 目录说明及[故障排查](docs/configuration.zh-CN.md#6-故障排查)
- [无头命令行（CLI）指南](docs/cli.zh-CN.md) — 子命令参数、退出码、无头工作流与 `logs` 用法
- [架构与代码索引](https://github.com/haoyuqi/magpie-multi-usage/blob/main/docs/code-map.md) — 模块职责、HTTP API 路由与运行时文件布局
- [工程与安全规范](https://github.com/haoyuqi/magpie-multi-usage/blob/main/docs/code-standards.md) — 数据一致性、安全边界与测试要求

所有自动化测试完全离线运行，基于临时目录与本地夹具：

```bash
HOME=$(mktemp -d) node --test test/*.test.mjs
HOME=$(mktemp -d) bun test test/
```

## 许可证

内置的厂商 Logo 为各自所有者的商标，仅用于识别展示。

MIT 许可证——见 [LICENSE](LICENSE)。
