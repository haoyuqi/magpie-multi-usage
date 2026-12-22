# Configuration Guide

**English** | [简体中文](configuration.zh-CN.md)

[← Back to README](../README.md) · [CLI Reference →](cli.md)

`magpie-multi-usage` works out of the box for local usage with zero configuration. When multiple machines use **separate Magpie configurations** (instead of syncing the same config — e.g. separate work and personal setups, or standalone headless `magpie serve` nodes), configure a dedicated private GitHub repository to aggregate their sanitized usage without merging your Magpie configs or modifying Magpie's own usage files.

## 1. Create a dedicated private GitHub repository

1. On GitHub, create a new repository solely for sanitized usage statistics (for example, `<you>/magpie-usage-stats`).
2. Set visibility to **Private**.
3. You can leave the repository completely empty (no README, `.gitignore`, or license required). When **Branch (optional)** is left blank — or set to the repository's default branch (such as `main`) — the first sync automatically initializes the default branch with `<prefix>/README.md` before committing your device snapshot.

> [!IMPORTANT]
> Do **not** reuse your Magpie configuration sync repository, and do **not** use a public repository. This plugin verifies `private === true` directly against GitHub metadata before every read and ref update, and refuses public repositories with `PUBLIC_REPO_REFUSED`.

## 2. Create a GitHub Fine-grained PAT

Create a GitHub **Fine-grained personal access token** scoped strictly to your dedicated stats repository:

1. Sign in to GitHub and click your profile avatar in the top-right corner → **Settings**.
2. In the left sidebar, scroll down and open **Developer settings** → **Personal access tokens** → **Fine-grained tokens**.
3. Click **Generate new token**.
4. Fill in **Token name** (for example, `magpie-usage-workstation` or `magpie-usage-viewer`) and choose an **Expiration**.
5. Under **Resource owner**, select the account or organization that owns your dedicated stats repository.
6. Under **Repository access**, select **Only select repositories** and choose only your dedicated private stats repository (for example, `<you>/magpie-usage-stats`).
7. Under **Permissions** → **Repository permissions**, find **Contents** and choose access based on the machine's role:
   - **Publishing machines** (workstations, laptops, headless nodes that upload their own usage): **Read and write** (`Contents: Read and write`).
   - **Viewer-only machines** (dashboards that only read combined stats): **Read-only** (`Contents: Read-only`). Also uncheck **Publish this machine's usage** in Settings.
   - Leave all other repository and account permissions set to **No access** (GitHub automatically includes `Metadata: Read-only`).
8. Click **Generate token** and copy the token immediately (`github_pat_...`) — GitHub displays it only once.

### Where to add the token

- **Magpie Desktop / `magpie web`**: open **Multi-Device Usage** → select **Settings** directly below **Details** in the sidebar or in the bottom navigation (or **Configure** in the banner) → open **Sync Repository** → paste the token into **GitHub Fine-grained PAT** → click **Test connection** → click **Save and sync**. The token is written locally to `<dataDir>/credentials.json` with `0600` permissions.
- **Headless `magpie serve` nodes**: configure settings via the [Headless CLI](cli.md) (`magpie-multi-usage config set ...` and `config set-token --stdin`), pass `MAGPIE_MULTI_USAGE_GITHUB_TOKEN`, or place the token in a `0600`-mode `<dataDir>/credentials.json` file. See [Headless `magpie serve` setup](#5-headless-magpie-serve-setup) below.

> [!CAUTION]
> Never put a GitHub PAT in Magpie's `plugins.json` (`magpie.options`). The plugin strips secret keys from `config.json` and only reads PATs from `MAGPIE_MULTI_USAGE_GITHUB_TOKEN` or `0600`-mode `<dataDir>/credentials.json`.

## 3. Settings page walkthrough

Open **Multi-Device Usage → Settings**. Use the toolbar next to the version number to switch between **General** and **Sync Repository**. Both tabs use the same **Save and sync** action. The controls become editable after the saved settings load.

### General

| UI Field | Config Key | Default | Description |
| --- | --- | --- | --- |
| **Language** | `lang` | `"auto"` | UI language: **Follow system** (`auto`), **English** (`en`), or **中文** (`zh`). Changing it switches the UI immediately and persists to `<dataDir>/config.json`. |
| **Persistent device ID** | *(read-only)* | *(auto)* | Determines this machine's `<prefix>/<device-id>/` folder in the relay repo. The plugin uses Magpie's ID from `usage-computer.json` when available, then a saved fallback from `<dataDir>/state.json`. If neither is available, the plugin generates and saves a 32-character hexadecimal fallback ID. Existing IDs and their usage history require no migration. |
| **Device display name** | `deviceName` | `""` | Optional friendly label (up to 80 characters). When blank, falls back to Magpie's `usage-computer.json` name, then OS hostname, then device ID. |
| **Exclude forwarded requests** | `filterForwarded` | `true` | Exclude calls with a non-empty `via` field so requests forwarded between two Magpie nodes are not double-counted when both machines report. |
| **Automatic sync interval** | `autoSyncIntervalMin` | `3` | Choose **Manual**, **3**, **15**, **30**, or **60 minutes**. See [Scheduled sync](#scheduled-sync). |

### Logging

Expand **Logging** at the bottom of **Settings → General** to capture redacted local JSONL diagnostics under `<dataDir>/logs/plugin.jsonl`:

| UI Field | Config Key | Default | Description |
| --- | --- | --- | --- |
| **Log level** | `logLevel` | `"off"` | Diagnostic verbosity: **Off**, **Error**, **Warning**, **Info**, or **Debug**. Disabled by default (no log directory or files created until enabled). |
| **Max size per file** | `logMaxSizeMb` | `2` | Maximum active/archive size in MiB before rotation (`1`, `2`, `5`, or `10`). Disabled live when effective logging is off. |
| **Retained files** | `logMaxFiles` | `3` | Total log files retained including the active file and `.1..N` archives (`1`, `3`, `5`, or `10`). Disabled live when effective logging is off. |
| **Log file path** | *(read-only)* | `<dataDir>/logs/plugin.jsonl` | Active validated log target (displays **Disabled** if an override path is unsafe or conflicting), with **View recent logs** and **Clear logs** actions. |

**Clear logs** invalidates any running preview request and disables **View recent logs** until the clear finishes. If rotation keeps the preview from obtaining a consistent read, Settings asks you to retry. If settings are saved but log retention is deferred, the Settings page stays open and shows the reason.

### Sync Repository

| UI Field | Config Key | Default | Description |
| --- | --- | --- | --- |
| **Private GitHub repository** | `repo` | `""` | Dedicated private repository in `owner/repo` format (for example, `owner/magpie-usage-stats`). Leave blank for local-only mode. |
| **Branch (optional)** | `branch` | `""` | Optional target branch name. Leave blank to use the repository's default branch. Custom branches must already exist on GitHub. |
| **Folder prefix** | `prefix` | `"devices"` | Folder prefix inside the repository (`<prefix>/<device-id>/...`). Forward-slash separated path segments; leading/trailing slashes are trimmed. |
| **GitHub Fine-grained PAT** | *(credentials)* | *(none)* | Paste a Fine-grained PAT to store it in `0600` `<dataDir>/credentials.json`. Leave blank to keep an already saved token. When configured, a masked hint (e.g., `gith...abcd`) is shown below the input; if supplied by `MAGPIE_MULTI_USAGE_GITHUB_TOKEN`, an env-var notice is shown instead. |
| **Clear token** | *(action)* | — | Shown when a token is saved in `credentials.json`. Click **Clear token**, then **Save and sync** to delete `<dataDir>/credentials.json`. |
| **Publish this machine's usage** | `pushEnabled` | `true` | Upload this machine's sanitized monthly snapshots to the relay repo. Uncheck for read-only viewer mode. |
| **Auto-push cooldown (seconds)** | `pushIntervalSec` | `300` | In **Advanced options**. Limits automatic publishes (both gateway request-triggered and scheduled sync) to once every `30`–`86400` seconds, according to the configured value. |

### Scheduled sync

With a configured repository and token, each scheduled cycle pulls other devices' usage and publishes this device's usage when **Publish this machine's usage** is enabled (subject to **Auto-push cooldown**, `pushIntervalSec`, shared with request-triggered pushes). The interval starts when the plugin service binds, which may happen when opening the plugin page, and continues while the service runs.

Opening the dashboard renders cached data, refreshes local usage once, and then pulls in the background when the configured relay is due; that background pull does not read local usage again. Returning to a visible dashboard tab (subject to a 15-second resume cooldown) refreshes local usage and pulls in the same request. Pull freshness is tracked separately for each repository, branch, prefix, and API base. Dashboard pulls do not delay scheduled publishing. Switching date ranges or device tabs never triggers remote sync. **Manual** pauses scheduled sync, automatic boot/resume remote pulls, and request-triggered publishing. **Sync now** and **Save and sync** remain available.

The Settings title shows the running plugin version. A GitHub 503 warning includes the failed step in brackets, such as `verify_repo` (repository check) or `update_ref` (branch update). A check with no changes can leave an earlier push warning visible.

The dashboard footer displays separate **Local**, **Pulled**, and (when publishing is enabled) **Pushed** timestamps, and warning banners surface remote pull or publish failures even before remote devices are cached.

### Actions

- **Test connection**: Performs a non-mutating check against GitHub using the current form values (falling back to the saved or environment token if the PAT field is blank). Verifies that the repository is private, checks branch reachability (noting `empty repo, will initialize on first sync` for an empty repo targeting its default branch), and reports detected token permissions (`read/write token` or `read-only token`).
- **Save and sync**: Validates all settings and the token upfront, saves `<dataDir>/config.json` (and updates or clears `<dataDir>/credentials.json`), then immediately runs local ingest, optional push, and remote pull. Pressing `Enter` inside a form input also triggers **Save and sync**.

### Model chart colors

Set `modelPalette` in the existing `<dataDir>/config.json` to customize model bars and curves in every range. Give `light` and `dark` arrays of the same length with four or seven six-digit hex colors each. A four-color override replaces slots 1–4. Reload the dashboard after saving.

```json
{
  "modelPalette": {"light":["#1e40af","#b45309","#047857","#be185d"],"dark":["#93c5fd","#fcd34d","#6ee7b7","#f9a8d4"]}
}
```

Omit the key or set it to `null` to use Magpie’s default usage chart colors in all seven slots.

## 4. Configuration reference

### Plugin options (`magpie plugin options`)

Use **Settings** in Multi-Device Usage for normal setup. The plugin supplies no JSON example, so Magpie hides **Options** unless host options are already saved. You can still read and write them with `magpie plugin options`.

Options configured via `magpie plugin options` act as defaults; values saved in `<dataDir>/config.json` override them.
CLI writes preserve this precedence by saving only the requested override and retaining existing file overrides. If an earlier CLI write already saved unintended overrides, restore the intended settings through Settings or `config set`.

| Option | Default | Constraints / Notes |
| --- | --- | --- |
| `port` | `18792` | Loopback port for the local page service on `127.0.0.1` (`1024`–`65535`). |
| `dataDir` | `""` | Optional override for the plugin's isolated data directory (overridden by `MAGPIE_MULTI_USAGE_DATA_DIR`). |
| `deviceName` | `""` | Custom label for this machine (max 80 chars). Falls back to `usage-computer.json` name, OS hostname, then device ID. |
| `repo` | `""` | Dedicated private GitHub repository in `owner/repo` format. |
| `branch` | `""` | Optional target branch (defaults to the repository's default branch). |
| `prefix` | `"devices"` | Folder prefix inside the repository (`<prefix>/<device-id>/...`). |
| `pushEnabled` | `true` | Publish this machine's sanitized snapshots to the relay repo. Set `false` for viewer-only mode. |
| `autoSyncIntervalMin` | `3` | [Scheduled sync](#scheduled-sync) in minutes. Use `0` for Manual, or `3`, `15`, `30`, or `60`. |
| `pushIntervalSec` | `300` | Minimum debounce interval in seconds (`30`–`86400`) between automatic pushes (both hook-triggered and scheduled). |
| `filterForwarded` | `true` | Exclude cross-Magpie forwarded calls (`via !== ""`) to prevent double-counting. |
| `logLevel` | `"off"` | Structured diagnostic log level (`off`, `error`, `warn`, `info`, or `debug`). Creates zero log files when `off`. |
| `logMaxSizeMb` | `2` | Per-file log size cap in MiB before rotation (`1`, `2`, `5`, or `10`). |
| `logMaxFiles` | `3` | Total log files retained including active `plugin.jsonl` (`1`, `3`, `5`, or `10`). |
| `lang` *(config.json)* | `"auto"` | UI language (`auto`, `en`, or `zh`), persisted in `<dataDir>/config.json`. |

### Data directory (`<dataDir>`)

Plugin state lives inside an isolated `<dataDir>`. The plugin service, hooks, and CLI use this precedence order:

1. Environment variable: `MAGPIE_MULTI_USAGE_DATA_DIR`
2. Plugin option: `options.dataDir`
3. OS default:
   - **macOS**: `$XDG_DATA_HOME/magpie-multi-usage` when `XDG_DATA_HOME` is set; otherwise preserves an existing trusted `~/.local/share/magpie-multi-usage`, or uses `~/Library/Application Support/magpie-multi-usage` (falling back to `~/.magpie-multi-usage` if needed) for fresh installs or when `~/.local/share` fails ancestor permission/symlink checks.
   - **Linux**: `$XDG_DATA_HOME/magpie-multi-usage` when `XDG_DATA_HOME` is set; otherwise `~/.local/share/magpie-multi-usage`, falling back to `~/.magpie-multi-usage` when `~/.local/share` fails ancestor permission/symlink checks (for example `0775` under `umask 0002` or `0777`).
   - **Windows**: `%LOCALAPPDATA%\magpie-multi-usage` (falls back to `%USERPROFILE%\AppData\Local\magpie-multi-usage`)

The service, gateway hooks, and CLI share the same resolver and check `<dataDir>` against the Magpie host directory when available, the effective `MAGPIE_CONFIG_DIR`, `$XDG_CONFIG_HOME/magpie`, and `~/.config/magpie` before using plugin storage. Explicit `MAGPIE_MULTI_USAGE_DATA_DIR`, `options.dataDir`, and `XDG_DATA_HOME` paths never fall back and require a trusted path without symlinks. When fallback storage is activated while a legacy `~/.local/share/magpie-multi-usage` directory exists under an untrusted parent, legacy data is not auto-imported and automatic publishing pauses until you confirm settings in the UI or CLI.

Key paths inside `<dataDir>`:
- `config.json` (`0600`) — non-sensitive persisted settings
- `credentials.json` (`0600`) — GitHub PAT when stored locally
- `state.json` (`0600`) — fallback device ID, feed cursor, and sync state
- `logs/plugin.jsonl` (`0600`) — default log file (created only when logging is enabled)
- `local-months/`, `remote-cache/` — monthly local ledgers and cached remote device snapshots

### Environment variables

| Variable | Description |
| --- | --- |
| `MAGPIE_MULTI_USAGE_GITHUB_TOKEN` | Fine-grained GitHub PAT. Takes precedence over `<dataDir>/credentials.json`. |
| `MAGPIE_MULTI_USAGE_DATA_DIR` | Override `<dataDir>` outside `~/.config/magpie`. See [Data directory](#data-directory-datadir). |
| `MAGPIE_MULTI_USAGE_GITHUB_API_BASE` | Optional GitHub Enterprise Server REST API base URL (must be an absolute `http://` or `https://` URL with no userinfo, query, or fragment; defaults to `https://api.github.com`). |
| `MAGPIE_MULTI_USAGE_LOG_LEVEL` | Optional runtime log level override (`off`, `error`, `warn`, `info`, `debug`), taking precedence over `config.json` `logLevel`. |
| `MAGPIE_MULTI_USAGE_LOG_FILE` | Optional absolute path override for the structured JSONL log file. Use a fresh path or one with a matching `<logFile>.owner` for the active `<dataDir>`. An existing active file or numbered archive without that marker prevents use of the target. The path must stay outside Magpie config directories and avoid plugin storage paths and reserved suffixes. |
| `MAGPIE_ADDR` | Optional loopback Magpie gateway address (falls back to read-only `<magpieConfigDir>/settings.json`, then `http://127.0.0.1:3425`). |
| `MAGPIE_CONFIG_DIR` | Optional read-only Magpie configuration directory path (falls back to `$XDG_CONFIG_HOME/magpie`, then `~/.config/magpie`). |

### Token accounting

- **Total tokens**: `input + output + cacheRead + cacheWrite` (cache tokens are never double-counted inside `input`).
- **Cache hit rate**: `cacheRead / (input + cacheRead + cacheWrite)`, matching Magpie's `Totals.HitRate()`.
- **Forwarding deduplication**: Calls with a non-empty `via` field are excluded by default (`filterForwarded: true`) to prevent double-counting forwarded requests across two Magpie nodes.

### Multi-device timezone alignment

- **UTC hourly buckets**: Monthly relay snapshots (`schemaVersion: 1`) include an additive `hours` map keyed by UTC hour (`YYYY-MM-DDTHH`) alongside `days`, with a separate `hoursSha256` manifest digest so older `0.5.7` clients remain compatible. On the first sync after upgrading, existing historical months are automatically backfilled with `hours` in one commit without modifying `local-months/*.json`.
- **Viewer timezone projection**: When reading summaries, remote UTC `hours` buckets are projected into the local viewer's timezone so devices in different zones (for example, an `Etc/UTC` headless node and an `Asia/Shanghai` laptop) align to the same local calendar day and contribute to Today's 24-hour chart. Older remote devices that have not upgraded yet fall back to daily totals (`dailyOnly`).
- **Half-hour and partial-hour timezone boundary note**: Each whole UTC hour bucket is projected from its hour start (`YYYY-MM-DDTHH:00:00Z`). In half-hour or 45-minute offset zones (such as `Asia/Kolkata`, `Australia/Lord_Howe`, or `Pacific/Chatham`) and across partial-hour DST transitions, activity occurring in the second half of a UTC hour near local midnight or a DST boundary is attributed to that UTC hour's projected local slot.

## 5. Headless `magpie serve` setup

On servers without a desktop UI, you can either manage settings directly with the [Headless CLI](cli.md) or configure `magpie plugin options` + credentials manually:

1. Configure non-sensitive options via `magpie-multi-usage config set <key> <value>` or `magpie plugin options` (for example, `repo`, `deviceName`, `pushEnabled`, `autoSyncIntervalMin`, `pushIntervalSec`).
2. Supply the Fine-grained PAT using one of two secure methods:
   - **Environment variable (recommended for systemd/Docker)**: set `MAGPIE_MULTI_USAGE_GITHUB_TOKEN=github_pat_...` in the service environment.
   - **CLI / credentials file**: pipe the PAT via `printf '%s\n' "$GITHUB_PAT" | magpie-multi-usage config set-token --stdin` (or create `<dataDir>/credentials.json` with mode `0600`):
     ```bash
     mkdir -p ~/.local/share/magpie-multi-usage
     chmod 700 ~/.local/share/magpie-multi-usage
     printf '{"githubToken":"github_pat_..."}\n' > ~/.local/share/magpie-multi-usage/credentials.json
     chmod 600 ~/.local/share/magpie-multi-usage/credentials.json
     ```
3. Restart `magpie serve`.

> [!NOTE]
> With automatic sync enabled, the read-only request hook can publish after completed gateway requests even before the page service starts. For a node that has no gateway traffic, start its plugin service by opening the page in Magpie Web or trigger a manual sync to publish local usage.

## 6. Troubleshooting

- **`PUBLIC_REPO_REFUSED`**: The configured repository is public (or GitHub did not confirm `private === true`). Switch to a dedicated private repository.
- **`BRANCH_NOT_FOUND` on Test connection**: The configured custom branch does not exist yet, or the repository is empty and a non-default branch was specified. Leave **Branch (optional)** blank to use and auto-initialize the default branch, or create the custom branch on GitHub first.
- **`CREDENTIALS_INSECURE_PERMISSIONS`**: On Linux/macOS, `<dataDir>/credentials.json` is readable by group or others. Restrict permissions with `chmod 600 <dataDir>/credentials.json`.
- **Rotating or clearing a token**:
  - **Rotate**: generate a new Fine-grained PAT on GitHub, paste it into **GitHub Fine-grained PAT** in Settings, click **Test connection**, then **Save and sync** (or update `MAGPIE_MULTI_USAGE_GITHUB_TOKEN` and restart Magpie).
  - **Clear**: in **Sync Repository**, click **Clear token**, then **Save and sync** to delete `<dataDir>/credentials.json`. If the token comes from `MAGPIE_MULTI_USAGE_GITHUB_TOKEN`, unset the variable and restart Magpie.
- **Device name shows the hostname or device ID**: Set a friendly label in **Settings → General → Device display name**, then click **Save and sync**.
- **Diagnostic logging (`INVALID_LOG_FILE_ENV`, `INSECURE_LOG_TARGET`, `LOG_TARGET_OWNER_CONFLICT`)**:
  - Logging defaults to `"off"` and writes nothing until enabled in **Settings → General → Logging** or `magpie-multi-usage config set logLevel debug` (inspect via `magpie-multi-usage logs` and clear with `magpie-multi-usage logs --clear` or **Clear logs**).
  - If `MAGPIE_MULTI_USAGE_LOG_FILE` is rejected, check the [path and ownership rules](#environment-variables) and private POSIX permissions (`0700` for directories and `0600` for files).
- **Resetting local plugin state**: Remove `<dataDir>` (default `~/.local/share/magpie-multi-usage` on POSIX or `%LOCALAPPDATA%\magpie-multi-usage` on Windows). Magpie's own data in `~/.config/magpie` is never modified and re-ingests cleanly on next open.
