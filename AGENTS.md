# Project agent guide

This guide supplements global instructions. Follow the user's requirements for the environment, safety, and authorization.

## Reading order

- [README.md](README.md): user-facing overview, setup, and usage.
- [docs/configuration.md](docs/configuration.md) / [docs/configuration.zh-CN.md](docs/configuration.zh-CN.md): user-facing configuration guide, GitHub PAT setup, Settings UI walkthrough, plugin options, data directory, and environment variables.
- [docs/cli.md](docs/cli.md) / [docs/cli.zh-CN.md](docs/cli.zh-CN.md): headless CLI subcommands, exit codes, JSON contracts, and logging/diagnostics usage.
- [docs/code-map.md](docs/code-map.md): locate features, modules, routes, schemas, and runtime paths.
- [docs/code-standards.md](docs/code-standards.md): runtime, security, coding style, error-handling, and testing rules.

Read the owning reference and verify it against the source before changing code. **Every code change must synchronously update the corresponding documentation** (`docs/code-map.md`, `docs/code-standards.md`, both `docs/configuration.md` and `docs/configuration.zh-CN.md` whenever settings, plugin options, or environment variables change, and both `docs/cli.md` and `docs/cli.zh-CN.md` whenever CLI flags or behavior change) in the same change or PR. If no documentation update is needed, state why (`N/A`) explicitly. Keep each fact in one place.

Update `README.md` and `README.zh-CN.md` together only to introduce a major feature or correct outdated or misleading content.

## Boundaries

- Never read or decrypt Magpie backup passphrases, backups, or credential/config files (`providers.json`, `logins.json`, `sync.json`, `plugin-auth.json`), and never write to `~/.config/magpie/*`.
- Never upload prompts, responses, or secrets to any GitHub repository.
- Never store GitHub PATs in `plugins.json` (`magpie.options`), logs, or API responses.
- Keep `hooks.mjs` strictly read-only and non-blocking: export a pure no-op pass-through `onRequest()` returning `undefined` (required by Magpie's Bun host loader to invoke `onResponse`) and an async debounced `onResponse()`.
- A read, parse, hash, or remote failure means unknown, never empty; preserve the last good cache.
- Automated tests never call live GitHub or touch real `HOME` or `~/.config/magpie`.

## Verification

Run applicable offline checks (`node --test test/*.test.mjs`, `node .github/scripts/coverage-gate.mjs`, and `bun test test/`) against isolated temporary directories (e.g., `HOME=$(mktemp -d)`) and local fixtures, and close every server or timer started by tests. Report what ran, observed results, and what remained unverified.

## Delivery

- Branch from `main` as `<type>/<issue-number>-<kebab-case-description>`, or `<type>/<kebab-case-description>` when there is no issue. Supported types: `feat`, `fix`, `docs`, `style`, `refactor`, `perf`, `test`, `chore`.
- Commit messages and pull request titles use `<type>(<scope>): <imperative summary>` in lowercase English, without a trailing period, within 72 characters.
- Keep commits focused on one goal, describe observable behavior, and record verification checks in the body.
- Do not commit, push, or open or merge pull requests without explicit user authorization.
