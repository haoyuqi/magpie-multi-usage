# magpie-multi-usage

[English](README.md) | **简体中文**

一个面向 [Magpie](https://github.com/yetone/magpie) 的开源、零依赖多端 Token 用量仪表盘插件。适用于在多台配置彼此独立的机器上运行 Magpie 的场景——主工作站、无头服务器、时常离线的笔记本：每台设备将脱敏后的用量计数发布到专用私有 GitHub 仓库，任意一台机器都能查看合并仪表盘，且无需合并配置、暴露网关端口，也不必将 Magpie 的备份解密口令交给第三方插件。

## 特性亮点

- **开箱即用**：无需任何配置即可展示本机用量（包括网关请求，以及 Magpie 发现的 Claude Code、OpenCode、Codex 与 Antigravity 会话）。
- **独立多端聚合**：插件服务运行时会[定时同步](docs/configuration.zh-CN.md#定时同步)，打开或切回仪表盘时也会在后台自动拉取已过期的远端更新（设为 **手动** 时除外）。无头 `magpie serve` 节点也能在网关请求完成后触发上报。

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

Magpie 桌面端和 Web 端的 Agents、模型与供应商标签页均支持加载内置图标。

## 多端中继配置

如需在多台设备间汇总用量：

1. 新建一个专用的 **Private** GitHub 仓库（保持空仓库即可，切勿复用 Magpie 配置同步仓库或使用公共仓库）。
2. 创建一个作用域严格限定到该仓库的 GitHub **Fine-grained PAT**（上报设备选 `Contents: Read and write`，仅查看设备选 `Contents: Read-only`）。
3. 打开 **多端用量 → 设置 → 同步仓库**，填写仓库与 PAT，点击 **测试连接** 后点击 **保存并同步**（无头 `magpie serve` 节点可通过 `magpie plugin options` + `MAGPIE_MULTI_USAGE_GITHUB_TOKEN` 配置）。

完整的 GitHub PAT 创建步骤、设置页面字段说明、插件选项与环境变量参考、无头 `magpie serve` 配置以及故障排查，请参阅 **[配置指南](docs/configuration.zh-CN.md)**。

## 无头命令行（CLI）

无需打开网页界面，直接在终端完成配置、校验仓库读写权限、触发同步、查看用量汇总、审计重复身份与运行只读诊断：

```bash
magpie-multi-usage status
magpie-multi-usage config set repo owner/magpie-usage-stats
printf '%s\n' "$GITHUB_PAT" | magpie-multi-usage config set-token --stdin
magpie-multi-usage test --require-write
magpie-multi-usage sync --if-stale
magpie-multi-usage logs
magpie-multi-usage doctor --strict
```

`<dataDir>/logs/plugin.jsonl` 下的结构化诊断日志默认关闭（`logLevel: "off"`），如需排查问题可在 **设置 → 常规 → 日志记录** 中开启，或运行 `magpie-multi-usage config set logLevel info`。

兼容 Node 22+（`magpie-multi-usage` / `node bin/cli.mjs`）与 Bun（`bun bin/cli.mjs`）。完整命令参数、`--json` 输出约定、退出码与安全边界请参阅 **[无头命令行（CLI）指南](docs/cli.zh-CN.md)**。

## 工作原理

1. 每台设备增量拉取自身用量（Magpie 回环 API），并将脱敏后的每月快照发布到仓库中自己的 `<prefix>/<device-id>/` 目录——每设备一次原子提交，互不冲突。
2. 任意机器按读取聚合：合并与按设备总量、双色 Token 柱状图（**今日**按实际小时分桶，**7/30 天**为连续日期槽位，**全部**按有数据的日期）、可点击的设备筛选、**Agents / Models / Providers** 标签页明细。今日的本机用量按上报时区的自然小时分桶；远端设备只上报每日合计，因此其数据单独显示为“无小时明细的当日合计”，不会伪造小时分布。今日保留全部 24 个小时柱，横轴每两小时标注一次（窄屏使用紧凑标签）。悬停柱体，或聚焦图表后使用方向键，可查看相同的单桶明细。离线设备保留最后一次通过哈希校验的缓存快照并标记为缓存，不可用来源绝不会显示成错误的零值；页脚分别展示 **本地 / 拉取 / 推送** 时间戳，拉取或推送失败也会通过警告横幅提示。已识别的 Agent、模型与供应商还会在明细列表中显示真实 Logo——随插件内置、离线提供，不发起任何外部请求——其余则回退为中性图标。

## 中继仓库布局

每台设备通过[持久设备 ID](docs/configuration.zh-CN.md#3-设置页面说明)只写入自己专属的 `<prefix>/<device-id>/` 目录（单一原子提交），互不冲突：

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
- **设备名显示成主机名**：在 **设置 → 本机名称** 里填一个名字，再保存并同步。
- **想清空插件本地数据重来**：删除 `<dataDir>`（默认 `~/.local/share/magpie-multi-usage`）即可，Magpie 自身数据不受影响。

更多配置与令牌问题请见 [配置指南 · 故障排查](docs/configuration.zh-CN.md#6-故障排查)。

## 文档与开发

- 配置指南与 GitHub PAT 设置：[docs/configuration.zh-CN.md](docs/configuration.zh-CN.md)
- 无头命令行（CLI）指南：[docs/cli.zh-CN.md](docs/cli.zh-CN.md)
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
