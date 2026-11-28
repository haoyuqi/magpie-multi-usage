# magpie-multi-usage

An open-source, zero-dependency multi-device token usage dashboard plugin for [Magpie](https://github.com/yetone/magpie), using a dedicated private GitHub repository as a sanitized stats-only relay — with zero Magpie backup decryption keys and zero external cron jobs.

> [!NOTE]
> **Status**: Project scaffold initialized. Implementation is in progress.

## Why this plugin exists

Magpie's built-in sync supports sharing usage across machines, but ties every machine to a single sync target and shares one encryption passphrase between full configuration backups (`.magpie-backup`) and usage files (`.magpie-usage`).

When you run Magpie across multiple machines with independent configurations — such as a workstation, headless servers, and intermittently online laptops — this plugin gives you a unified token usage view without:

- Merging configs, providers, or sync targets across machines;
- Exposing Magpie gateway ports or requiring Tailscale, public IPs, or SSH access;
- Providing Magpie's backup decryption passphrase to a third-party plugin.

## How it works

1. **Reads local usage from Magpie**: Pulls your machine's own usage records from Magpie's local loopback gateway API (covering both gateway traffic and Magpie-discovered native agent sessions) without touching Magpie's config files.
2. **Syncs headless servers automatically**: Uses Magpie's read-only async response hook with debouncing so headless `magpie serve` nodes publish updates without external cron jobs or daemons.
3. **Relays stats via a dedicated private GitHub repo**: Stores only sanitized daily and monthly aggregate JSON in per-device folders, verifying that the repository is private before any write.
4. **Aggregates on read inside Magpie**: Displays combined and per-device totals, trends, and model/agent breakdowns in a Magpie sidebar page, keeping cached remote snapshots intact when a device is offline or unreachable.

## Privacy and security guarantees

- Never asks for or reads Magpie's backup decryption passphrase, `.magpie-backup`, `.magpie-usage`, `providers.json`, `logins.json`, or `sync.json`.
- Never writes to Magpie's configuration or usage files.
- Never uploads prompts, model responses, provider keys, account emails, or client IPs.
- Refuses public GitHub repositories before any write and supports read-only viewer tokens (`Contents: Read-only`).

## License

MIT License — see [LICENSE](LICENSE).
