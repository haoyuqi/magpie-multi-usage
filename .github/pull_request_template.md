## Summary

<!-- Describe what this PR changes, why, and the observable before/after behavior.
Keep this aligned with the final code. -->

- Related issue: Closes # / Refs #

## Documentation updates

- [ ] Updated `docs/code-map.md` (modules, routes, or runtime paths)
- [ ] Updated `docs/code-standards.md` (conventions, security boundaries, or testing rules)
- [ ] Updated `docs/configuration.md` and `docs/configuration.zh-CN.md` (settings, plugin options, or environment variables), or `N/A`:
- [ ] Updated `README.md` or other docs, or `N/A` (explain why):

## Verification

<!-- List exact commands run, observed results, red-before-fix proof if applicable,
and any checks explicitly not run. -->

- Automated tests (`node --test` / `bun test`):
- Manual checks (Magpie Desktop / `magpie web` / headless `magpie serve`):
- Not run:

## Safety checklist

- [ ] No Magpie decryption keys, backup files, or `~/.config/magpie/*` writes introduced.
- [ ] Public GitHub repositories are refused before writes, and no PATs/secrets are written to `plugins.json`, logs, or API responses.
- [ ] Automated tests are fully offline and isolated from real `HOME` and live GitHub.
- [ ] Local service and sandbox guards (`127.0.0.1`, `Host`, `Origin`, `Sec-Fetch-Mode`, header token, relative `./` paths) remain intact.
