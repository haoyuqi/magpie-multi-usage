# magpie-multi-usage

An open-source, zero-dependency multi-device token usage dashboard plugin for [Magpie](https://github.com/yetone/magpie), using a dedicated private GitHub repository as a sanitized stats-only relay — with zero Magpie backup decryption keys and zero external cron jobs.

## Why this plugin exists

Magpie's built-in sync supports sharing usage across machines, but ties every machine to a single sync target and shares one encryption passphrase between full configuration backups (`.magpie-backup`) and usage files (`.magpie-usage`).

When you run Magpie across multiple machines with independent configurations — such as a primary workstation, headless servers, and intermittently online laptops — this plugin gives you a unified token usage dashboard without:

- Merging configs, providers, or sync targets across machines;
- Exposing Magpie gateway ports or requiring Tailscale, public IPs, or SSH access;
- Providing Magpie's backup decryption passphrase to a third-party plugin.

## How it works

1. **Reads local usage from Magpie**: Incrementally pulls your machine's own usage records from Magpie's local loopback gateway API (`GET /v1/magpie/usage/requests?computer=this&cursor=...`), reusing both gateway traffic and Magpie-discovered native agent sessions without touching Magpie's config files.
2. **Syncs headless servers automatically**: Uses Magpie's read-only async `magpie.hooks` (`onResponse`, debounced) so headless `magpie serve` nodes publish updates without external cron jobs or daemons.
3. **Relays stats via a dedicated private GitHub repository**: Publishes only sanitized daily and monthly aggregate JSON into conflict-free per-device folders (`devices/<device-id>/manifest.json` and `<YYYY-MM>.json`), refusing public repositories before any read or write.
4. **Aggregates on read inside Magpie**: Displays combined and per-device totals, daily stacked token trends, and top models/agents in a Magpie sidebar page, keeping cached remote snapshots intact when a device is offline or unreachable.

## Quick setup

### 1. Create a dedicated private GitHub repository

Create a new **Private** GitHub repository dedicated solely to sanitized usage stats (for example, `<you>/magpie-usage-stats`) and initialize its default branch (e.g., `main`).

> [!IMPORTANT]
> Do **not** reuse your Magpie configuration sync repository, and do **not** use a public repository. This plugin verifies `private === true` before reading or writing and refuses public repositories (`PUBLIC_REPO_REFUSED`).

### 2. Create a Fine-grained GitHub PAT

Create a GitHub **Fine-grained personal access token** scoped strictly to **Only select repositories → your dedicated stats repo**:

- **Publishing machine** (workstation or headless server): `Contents: Read and write` (GitHub automatically includes `Metadata: Read-only`).
- **View-only machine** (optional read-only mode): `Contents: Read-only` (disable **Publish this device's usage** in Settings).

### 3. Install the plugin in Magpie

Install `magpie-multi-usage` via Magpie's plugin installer (or from a local checkout):

```bash
magpie plugin add /path/to/magpie-multi-usage
```

### 4. Configure each machine

- **Desktop / `magpie web`**: Open **Multi-Device Usage** in the Magpie sidebar, click **Settings**, enter your `owner/repo` and Fine-grained PAT, click **Test Connection**, then **Save & Sync**.
- **Headless `magpie serve` node**: Configure non-sensitive options (`repo`, `deviceName`, `pushEnabled`, `pushIntervalSec`) in Magpie's plugin options, and provide the GitHub PAT via the environment variable `MAGPIE_MULTI_USAGE_GITHUB_TOKEN` (or write `{"githubToken":"..."}` to `<plugin-data-dir>/credentials.json` with strict mode `0600`, defaulting to `~/.local/share/magpie-multi-usage` on Linux/macOS or `%LOCALAPPDATA%\magpie-multi-usage` on Windows). Never place a PAT in plaintext `plugins.json`.

> [!NOTE]
> Automatic background publishing on headless servers is triggered after completed gateway requests. If a headless machine routes zero traffic through Magpie's gateway (100% direct native agent sessions only), open the plugin page or trigger a refresh to publish those sessions.

## Privacy and security guarantees

- Never asks for or reads Magpie's backup decryption passphrase, `.magpie-backup`, `.magpie-usage`, `providers.json`, `logins.json`, `sync.json`, or `plugin-auth.json`.
- Never writes to `~/.config/magpie/*`; all plugin state, caches, and credentials live in a dedicated data directory outside Magpie's configuration folder.
- Never uploads prompts, model responses, provider keys, account emails, or client IPs.
- Re-verifies that the target GitHub repository is private (`private === true`) before reads and ref updates, refusing public repositories (`PUBLIC_REPO_REFUSED`).
- Stores GitHub PATs only in `0600` `<dataDir>/credentials.json` (refusing group/world-readable files on POSIX) or `MAGPIE_MULTI_USAGE_GITHUB_TOKEN`, never in `plugins.json`, logs, or API responses.
- Binds the local page service strictly to `127.0.0.1` with loopback `Host`/`Origin`/navigation checks and a random per-process `X-Multi-Usage-Token` header (consistent with Magpie's own loopback gateway, this assumes a trusted single-user OS account on localhost; avoid sending PATs over unencrypted LAN links).

## Development and testing

Tests run completely offline with isolated temporary directories and local HTTP fixtures:

```bash
HOME=$(mktemp -d) node --test test/*.test.mjs
HOME=$(mktemp -d) bun test test/
```

## License

MIT License — see [LICENSE](LICENSE).
