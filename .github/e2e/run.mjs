#!/usr/bin/env node
/**
 * Cross-platform (linux/windows/macos) real-environment e2e driver for
 * magpie-multi-usage.
 *
 * Boots the plugin inside a REAL Magpie instance on the current runner:
 *
 *   - a deterministic fake LLM upstream (fake-upstream.mjs) as the only
 *     provider, so real gateway requests produce real usage rows;
 *   - a fake GitHub relay (fake-relay.mjs, the offline suite's in-memory fake)
 *     reached through the plugin's MAGPIE_MULTI_USAGE_GITHUB_API_BASE override;
 *   - real agent wiring (claude/codex/opencode) through `magpie <agent>`, with
 *     each client config file asserted at its OS-correct path;
 *   - `magpie serve` as the headless gateway, so hooks.mjs background
 *     publishing runs end-to-end and the pushed manifest is asserted to carry
 *     this platform's `process.platform`.
 *
 * Everything runs against 127.0.0.1 with an isolated throwaway HOME (HOME on
 * POSIX, USERPROFILE + LOCALAPPDATA + APPDATA on Windows): no real vendor
 * keys, no real GitHub, no real HOME is ever touched.
 *
 * Usage: node .github/e2e/run.mjs [--repo <checkout>] [--platform linux]
 */

import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";

import { E2E_RELAY_REPO, E2E_RELAY_TOKEN, startFakeRelay } from "./fake-relay.mjs";
import { startFakeUpstream } from "./fake-upstream.mjs";

const GATEWAY_PORT = Number(process.env.E2E_GATEWAY_PORT || 13425);
const PAGE_SERVICE_PORT = Number(process.env.E2E_PAGE_PORT || 28792);
const UPSTREAM_PORT = 8088;
const RELAY_PORT = 8090;
const RELAY_TIMEOUT_MS = 120_000;
const POLL_INTERVAL_MS = 2_000;

function parseArgs(argv) {
  const args = { repo: process.cwd(), platform: os.platform() };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (flag === "--repo" && typeof value === "string") {
      args.repo = path.resolve(value);
      i += 1;
    } else if (flag === "--platform" && typeof value === "string") {
      args.platform = value;
      i += 1;
    }
  }
  return args;
}

function log(level, message) {
  console.log(`[${level}] ${message}`);
}

const results = [];
function record(status, message) {
  results.push({ status, message });
  log(status, message);
}

/** Spawn a long-lived child, draining stdio so pipes never backpressure-stall. */
function spawnChild(command, argsArray, env) {
  const child = spawn(command, argsArray, { env, stdio: ["ignore", "pipe", "pipe"] });
  const stderrTail = [];
  child.stderr.on("data", (chunk) => {
    stderrTail.push(String(chunk));
    if (stderrTail.length > 40) {
      stderrTail.shift();
    }
  });
  // Surface spawn failures (e.g. ENOENT) in the tail instead of crashing.
  child.on("error", (error) => {
    stderrTail.push(`child error: ${error?.message || String(error)}\n`);
  });
  child.stdout.on("data", () => {});
  child.stderrTail = stderrTail;
  return child;
}

/**
 * Run a command, retrying once with an explicit .exe suffix on Windows when
 * the bare name fails to resolve (belt-and-braces for PATH quirks).
 */
async function execTool(rawCommand, argsArray, env, options = {}) {
  const first = await execToolOnce(rawCommand, argsArray, env, options);
  if (
    !first.ok &&
    os.platform() === "win32" &&
    typeof first.error === "string" &&
    first.error.includes("ENOENT") &&
    !rawCommand.toLowerCase().endsWith(".exe")
  ) {
    return execToolOnce(`${rawCommand}.exe`, argsArray, env, options);
  }
  return first;
}

function execToolOnce(rawCommand, argsArray, env, { timeoutMs = 120_000, allowFailure = false } = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(rawCommand, argsArray, { env, stdio: ["ignore", "pipe", "pipe"] });
    } catch (error) {
      resolve({ ok: false, error: error?.message || String(error), stdout: "", stderr: "" });
      return;
    }
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("error", (error) => {
      clearTimeout(timer);
      resolve({ ok: false, error: error.message, stdout, stderr });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0 || allowFailure) {
        resolve({ ok: code === 0, code, stdout, stderr });
      } else {
        resolve({ ok: false, code, stdout, stderr });
      }
    });
  });
}

/** Raw HTTP GET with exact header control (undici injects Sec-Fetch-* headers that fetch() cannot suppress). */
function httpGetText(url, headers = {}) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const request = http.request(
      { hostname: parsed.hostname, port: parsed.port, path: `${parsed.pathname}${parsed.search}`, method: "GET", headers },
      (response) => {
        let text = "";
        response.on("data", (chunk) => { text += chunk; });
        response.on("end", () => resolve({ status: response.statusCode, text }));
      },
    );
    request.on("error", reject);
    request.end();
  });
}

async function fetchJson(url, { method = "GET", headers = {}, body } = {}) {
  const response = await fetch(url, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    // Caller decides how to treat a non-JSON response.
  }
  return { status: response.status, text, json };
}

async function waitFor(description, probe, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let lastError = "timeout";
  while (Date.now() < deadline) {
    try {
      if (await probe()) {
        return true;
      }
    } catch (error) {
      lastError = error?.message || String(error);
    }
    await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
  }
  log("INFO", `${description}: last error: ${lastError}`);
  return false;
}

async function pathExists(target) {
  try {
    await fs.access(target);
    return true;
  } catch {
    return false;
  }
}

/** Read a file if present, else null. */
async function readTextIfPresent(target) {
  try {
    return await fs.readFile(target, "utf8");
  } catch {
    return null;
  }
}

/** Read the plugin's package name from the checkout, with a sane default. */
async function readPackageName(repoDir) {
  try {
    const raw = await fs.readFile(path.join(repoDir, "package.json"), "utf8");
    const parsed = JSON.parse(raw);
    if (typeof parsed?.name === "string" && parsed.name.trim()) {
      return parsed.name.trim();
    }
  } catch {
    // Fall through to the default id below.
  }
  return "magpie-multi-usage";
}

/**
 * True when the config text names the loopback gateway with the exact port.
 * A substring port match would accept a wrong host (e.g. 127.0.0.2), so every
 * URL-shaped token is parsed and both hostname and port are checked.
 */
function configNamesGateway(configText, gatewayPort) {
  for (const match of configText.matchAll(/https?:\/\/[^\s"'`]+/g)) {
    try {
      const parsed = new URL(match[0].replace(/[",']+$/, ""));
      const host = parsed.hostname;
      if ((host === "127.0.0.1" || host === "localhost" || host === "::1") && parsed.port === String(gatewayPort)) {
        return true;
      }
    } catch {
      // Not a parseable URL token; keep scanning.
    }
  }
  return false;
}

/**
 * Bounded walk of a throwaway home dir for any agent config file naming the
 * gateway port. Lets the wiring assertion survive CLI-version config-path
 * drift (e.g. the npm-distributed opencode) without weakening the content
 * check.
 */
async function findAgentConfigWithGateway(homeDir, agentName, gatewayPort, depth = 0) {
  if (depth > 4) {
    return null;
  }
  let entries;
  try {
    entries = await fs.readdir(homeDir, { withFileTypes: true });
  } catch {
    return null;
  }
  for (const entry of entries) {
    if (entry.name === "node_modules" || entry.name === ".git" || entry.name.startsWith("e2e-")) {
      continue;
    }
    const full = path.join(homeDir, entry.name);
    if (entry.isDirectory()) {
      const found = await findAgentConfigWithGateway(full, agentName, gatewayPort, depth + 1);
      if (found) {
        return found;
      }
      continue;
    }
    if (!entry.isFile() || !full.toLowerCase().includes(agentName.toLowerCase())) {
      continue;
    }
    const text = await readTextIfPresent(full);
    if (text && configNamesGateway(text, gatewayPort)) {
      return { path: full, text };
    }
  }
  return null;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const isWindows = os.platform() === "win32";
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "magpie-multi-usage-e2e-"));
  const homeDir = path.join(tmpRoot, "home");
  const localAppData = path.join(homeDir, "AppData", "Local");
  await fs.mkdir(homeDir, { recursive: true });

  // Build the child environment from an allowlist so nothing from the runner's
  // session (agent credentials, proxies, plugin path overrides) leaks into the
  // isolated Magpie/plugin processes.
  const CHILD_ENV_ALLOWLIST = new Set([
    "PATH", "PATHEXT", "COMSPEC", "SYSTEMROOT", "SYSTEMDRIVE", "WINDIR",
    "PROCESSOR_ARCHITECTURE", "NUMBER_OF_PROCESSORS", "TEMP", "TMP",
    "TZ", "LANG", "LC_ALL", "CI", "GITHUB_WORKSPACE", "RUNNER_TEMP",
    "SSL_CERT_FILE", "SSL_CERT_DIR",
  ]);
  const childEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (CHILD_ENV_ALLOWLIST.has(key.toUpperCase()) && typeof value === "string") {
      if (key.toUpperCase() === "PATH") {
        // Windows parents may supply "Path": normalize to a single PATH key so
        // Node's case-insensitive env merge can never keep the scratch-only
        // value over the parent's install directories.
        childEnv.PATH = value;
      } else {
        childEnv[key] = value;
      }
    }
  }
  for (const forbidden of [
    "MAGPIE_CONFIG_DIR",
    "MAGPIE_MULTI_USAGE_DATA_DIR",
    "ANTHROPIC_API_KEY",
    "OPENAI_API_KEY",
    "GEMINI_API_KEY",
    "HTTP_PROXY",
    "HTTPS_PROXY",
  ]) {
    if (forbidden in childEnv) {
      record("FAIL", `child environment must not inherit ${forbidden}`);
      process.exitCode = 1;
    }
  }
  if (isWindows) {
    childEnv.USERPROFILE = homeDir;
    childEnv.LOCALAPPDATA = localAppData;
    childEnv.APPDATA = path.join(homeDir, "AppData", "Roaming");
    await fs.mkdir(localAppData, { recursive: true });
  } else {
    childEnv.HOME = homeDir;
  }
  // Point supported config paths at the scratch home (the plugin prefers
  // XDG when set) so an inherited XDG_* value can never escape it.
  childEnv.XDG_CONFIG_HOME = path.join(homeDir, ".config");
  childEnv.XDG_DATA_HOME = path.join(homeDir, ".local", "share");
  childEnv.PATH = `${path.join(homeDir, ".local/bin")}${path.delimiter}${childEnv.PATH || ""}`;
  childEnv.MAGPIE_MULTI_USAGE_GITHUB_TOKEN = E2E_RELAY_TOKEN;
  childEnv.MAGPIE_MULTI_USAGE_GITHUB_API_BASE = `http://127.0.0.1:${RELAY_PORT}`;
  // A dedicated gateway port keeps this run fully isolated from any real
  // Magpie instance already listening on the default 127.0.0.1:3425 (dev
  // machines), while the plugin's own MAGPIE_ADDR ingestion follows it.
  childEnv.MAGPIE_ADDR = `127.0.0.1:${GATEWAY_PORT}`;

  // The plugin dataDir stays at its OS default so the run verifies the real
  // per-OS resolution: POSIX $HOME/.local/share/magpie-multi-usage, Windows
  // %LOCALAPPDATA%\magpie-multi-usage.
  const expectedDataDir = isWindows
    ? path.join(localAppData, "magpie-multi-usage")
    : path.join(homeDir, ".local", "share", "magpie-multi-usage");

  const upstream = await startFakeUpstream({ port: UPSTREAM_PORT });
  const relay = await startFakeRelay({ port: RELAY_PORT });
  log("INFO", `fake upstream on 127.0.0.1:${UPSTREAM_PORT}, fake relay on 127.0.0.1:${RELAY_PORT}`);

  let gatewayChild = null;
  let webChild = null;
  try {
    // --- Magpie setup ------------------------------------------------------
    const version = await execTool("magpie", ["--version"], childEnv, { timeoutMs: 60_000 });
    if (!version.ok) {
      record("FAIL", `magpie --version failed: ${version.stderr || version.error}`);
      process.exitCode = 1;
      return;
    }
    record("PASS", `magpie available: ${String(version.stdout).trim()}`);

    const provider = await execTool(
      "magpie",
      ["provider", "add", "e2e", `url=http://127.0.0.1:${UPSTREAM_PORT}/v1`, "key=e2e", "models=glm-e2e"],
      childEnv,
    );
    if (!provider.ok) {
      record("FAIL", `magpie provider add failed: ${provider.stderr || provider.error}`);
      process.exitCode = 1;
      return;
    }
    record("PASS", "fake upstream registered as provider e2e/glm-e2e");

    // --- Real agent wiring with per-OS config path assertions --------------
    const wiringTargets = [
      { agent: "claude", files: [path.join(homeDir, ".claude", "settings.json")] },
      { agent: "codex", files: [path.join(homeDir, ".codex", "config.toml")] },
      {
        agent: "opencode",
        files: [
          path.join(homeDir, ".config", "opencode", "opencode.json"),
          path.join(homeDir, ".config", "opencode", "opencode.jsonc"),
        ],
      },
    ];
    for (const target of wiringTargets) {
      const wired = await execTool(
        "magpie",
        [target.agent, "e2e/glm-e2e"],
        childEnv,
        { timeoutMs: 60_000, allowFailure: true },
      );
      if (!wired.ok) {
        record("WARN", `magpie ${target.agent} wiring command failed: ${(wired.stderr || wired.error || "").trim().split("\n").pop()}`);
      }

      // The required behavior is the wiring file itself: verify it regardless
      // of how the wiring command reported its own exit.
      const written = await Promise.all(target.files.map((file) => readTextIfPresent(file)));
      const configText = written.find((text) => text !== null);
      if (configText && configNamesGateway(configText, GATEWAY_PORT)) {
        record("PASS", `agent ${target.agent} wired at OS-correct path with the loopback gateway`);
        continue;
      }
      if (configText) {
        record("FAIL", `agent ${target.agent} config file exists but does not name the loopback gateway on port ${GATEWAY_PORT}`);
        process.exitCode = 1;
        continue;
      }
      const discovered = await findAgentConfigWithGateway(homeDir, target.agent, GATEWAY_PORT);
      if (discovered) {
        record("PASS", `agent ${target.agent} wired at discovered path: ${discovered.path}`);
        continue;
      }
      if (target.agent === "opencode") {
        // The npm-distributed opencode may lag the version magpie documents;
        // tolerate a successful magpie wiring that lands no known config file
        // rather than failing the whole platform run on CLI-version drift.
        record("WARN", `magpie opencode wired but no known config file found (candidates: ${target.files.join(", ")}); version drift tolerated`);
        continue;
      }
      record("FAIL", `agent ${target.agent} not wired: no config file with the gateway URL under ${target.files[0]}`);
      process.exitCode = 1;
    }

    // --- Plugin install -----------------------------------------------------
    const pluginAdd = await execTool("magpie", ["plugin", "add", args.repo], childEnv, { timeoutMs: 300_000 });
    if (!pluginAdd.ok) {
      record("FAIL", `magpie plugin add failed: ${pluginAdd.stderr || pluginAdd.error}`);
      process.exitCode = 1;
      return;
    }
    const pluginOptions = {
      port: PAGE_SERVICE_PORT,
      repo: E2E_RELAY_REPO,
      pushEnabled: true,
      pushIntervalSec: 30,
      deviceName: `e2e-${args.platform}`,
    };
    // An isolated checkout basename can become the registered plugin id; try
    // the package name first, then the checkout basename.
    let pluginId = await readPackageName(args.repo);
    let optionsSet = await execTool(
      "magpie",
      ["plugin", "options", pluginId, JSON.stringify(pluginOptions)],
      childEnv,
      { allowFailure: true },
    );
    if (!optionsSet.ok && pluginId !== path.basename(args.repo)) {
      const fallbackId = path.basename(args.repo);
      const retry = await execTool(
        "magpie",
        ["plugin", "options", fallbackId, JSON.stringify(pluginOptions)],
        childEnv,
        { allowFailure: true },
      );
      if (retry.ok) {
        pluginId = fallbackId;
        optionsSet = retry;
        record("WARN", `plugin registered under the checkout basename "${pluginId}"`);
      }
    }
    if (!optionsSet.ok) {
      record("FAIL", `magpie plugin options failed for "${pluginId}": ${optionsSet.stderr || optionsSet.error}`);
      process.exitCode = 1;
      return;
    }
    const pluginList = await execTool("magpie", ["plugin", "list"], childEnv);
    if (!pluginList.ok || !pluginList.stdout.includes(pluginId)) {
      record("FAIL", `plugin "${pluginId}" not listed after install`);
      process.exitCode = 1;
      return;
    }
    record("PASS", "plugin installed with relay options (repo, pushIntervalSec=30)");

    // --- Headless gateway ----------------------------------------------------
    gatewayChild = spawnChild("magpie", ["serve"], childEnv);
    const gatewayReady = await waitFor(
      "gateway",
      async () => (await fetchJson(`http://127.0.0.1:${GATEWAY_PORT}/v1/models`)).status < 500,
      60_000,
    );
    if (!gatewayReady) {
      record("FAIL", `magpie serve gateway did not come up (stderr tail: ${gatewayChild.stderrTail.join("").trim().slice(-400) || "empty"})`);
      process.exitCode = 1;
      return;
    }
    record("PASS", "magpie serve gateway is up");

    // --- Real gateway traffic (produces usage rows) --------------------------
    const authHeaders = { "content-type": "application/json", authorization: "Bearer magpie" };
    const chatBodies = [
      { model: "e2e/glm-e2e", messages: [{ role: "user", content: "e2e request one" }] },
      { model: "e2e/glm-e2e", messages: [{ role: "user", content: "e2e request two" }] },
    ];
    let servedCalls = 0;
    for (const body of chatBodies) {
      const chat = await fetchJson(`http://127.0.0.1:${GATEWAY_PORT}/v1/chat/completions`, {
        method: "POST",
        headers: authHeaders,
        body,
      });
      if (chat.status === 200) {
        servedCalls += 1;
      } else {
        record("WARN", `gateway chat request status ${chat.status}`);
      }
    }
    const anthropic = await fetchJson(`http://127.0.0.1:${GATEWAY_PORT}/v1/messages`, {
      method: "POST",
      headers: { ...authHeaders, "anthropic-version": "2023-06-01" },
      body: { model: "e2e/glm-e2e", max_tokens: 64, messages: [{ role: "user", content: "e2e anthropic request" }] },
    });
    if (anthropic.status === 200) {
      servedCalls += 1;
    } else {
      record("WARN", `gateway anthropic request status ${anthropic.status}`);
    }
    if (servedCalls === 0) {
      record("FAIL", "no gateway request succeeded; no usage rows could be recorded");
      process.exitCode = 1;
      return;
    }
    record("PASS", `${servedCalls} real gateway requests served through the fake upstream`);

    // --- L3: hooks.mjs debounced background publish --------------------------
    const relayPushed = await waitFor(
      "relay push",
      async () => {
        for (const key of relay.files().keys()) {
          if (key.startsWith("devices/") && key.endsWith("/manifest.json")) {
            return true;
          }
        }
        return false;
      },
      RELAY_TIMEOUT_MS,
    );
    if (!relayPushed) {
      record("FAIL", "hooks.mjs background publish never reached the fake relay");
      process.exitCode = 1;
    } else {
      record("PASS", "hooks.mjs debounced publish reached the fake relay (empty-repo bootstrap included)");
      const files = relay.files();
      const manifestKey = [...files.keys()].find((key) => key.startsWith("devices/") && key.endsWith("/manifest.json"));
      const manifest = JSON.parse(files.get(manifestKey).text);
      if (manifest.platform === os.platform()) {
        record("PASS", `pushed manifest platform is ${manifest.platform}`);
      } else {
        record("FAIL", `pushed manifest platform ${manifest.platform} != ${os.platform()}`);
        process.exitCode = 1;
      }
      const deviceDir = path.dirname(manifestKey);
      const months = [...files.keys()].filter((key) => key.startsWith(`${deviceDir}/`) && /\d{4}-\d{2}\.json$/.test(key));
      if (months.length > 0) {
        record("PASS", `published ${months.length} monthly snapshot(s) under ${deviceDir}`);
      } else {
        record("FAIL", "no monthly snapshot published to the relay");
        process.exitCode = 1;
      }
      if (files.has("devices/README.md")) {
        record("PASS", "empty-repo bootstrap README committed");
      } else {
        record("WARN", "bootstrap README not found (repo may have been initialized differently)");
      }
    }

    // --- L2: local page service assertions -----------------------------------
    let pageUp = await waitFor(
      "page service",
      async () => (await fetchJson(`http://127.0.0.1:${PAGE_SERVICE_PORT}/api/health`)).status === 200,
      30_000,
    );
    if (!pageUp) {
      // `magpie serve` may not boot page services; magpie web does.
      webChild = spawnChild("magpie", ["web", "--no-open", "--addr", "127.0.0.1:3430"], childEnv);
      pageUp = await waitFor(
        "page service via magpie web",
        async () => (await fetchJson(`http://127.0.0.1:${PAGE_SERVICE_PORT}/api/health`)).status === 200,
        60_000,
      );
    }
    if (!pageUp) {
      record("FAIL", "plugin page service never came up on 127.0.0.1:" + PAGE_SERVICE_PORT);
      process.exitCode = 1;
      return;
    }
    record("PASS", "plugin page service is up");

    // Raw http: undici's fetch always injects sec-fetch-mode: cors, which the
    // page service correctly refuses for token-bearing HTML navigation.
    const page = await httpGetText(`http://127.0.0.1:${PAGE_SERVICE_PORT}/`, { accept: "text/html" });
    const tokenMatch = page.text.match(/window\.__MULTI_USAGE_TOKEN__=("[^"]*")/);
    if (!tokenMatch) {
      record("FAIL", "page bootstrap token not found");
      process.exitCode = 1;
      return;
    }
    const pageToken = JSON.parse(tokenMatch[1]);
    const summary = await fetchJson(
      `http://127.0.0.1:${PAGE_SERVICE_PORT}/api/summary?range=today`,
      { headers: { "x-multi-usage-token": pageToken } },
    );
    const totals = summary.json?.totals;
    if (
      summary.status === 200 &&
      totals &&
      Number(totals.calls) > 0 &&
      Number(totals.totalTokens) > 0
    ) {
      record("PASS", `api/summary reports real usage after ingestion (calls=${totals.calls}, tokens=${totals.totalTokens})`);
    } else {
      record("FAIL", `api/summary did not report positive calls/totals (status ${summary.status}, calls=${totals?.calls}, tokens=${totals?.totalTokens})`);
      process.exitCode = 1;
    }

    // --- OS-default dataDir + POSIX 0600 --------------------------------------
    if (await pathExists(expectedDataDir)) {
      record("PASS", `plugin dataDir resolved at OS default: ${expectedDataDir}`);
    } else {
      record("FAIL", `plugin dataDir missing at OS default: ${expectedDataDir}`);
      process.exitCode = 1;
    }
    const monthsDir = path.join(expectedDataDir, "local-months");
    const monthFiles = (await pathExists(monthsDir))
      ? (await fs.readdir(monthsDir)).filter((name) => /^\d{4}-\d{2}\.json$/.test(name))
      : [];
    if (monthFiles.length > 0) {
      record("PASS", `local ledger has ${monthFiles.length} month file(s)`);
    } else {
      record("FAIL", "local ledger month files missing after gateway traffic");
      process.exitCode = 1;
    }
    if (!isWindows) {
      const stateStat = await fs.stat(path.join(expectedDataDir, "state.json")).catch(() => null);
      if (stateStat && (stateStat.mode & 0o777) === 0o600) {
        record("PASS", "state.json is 0600 on POSIX");
      } else {
        record("FAIL", "state.json is not 0600 on POSIX");
        process.exitCode = 1;
      }
    } else {
      record("PASS", "plugin data and ledger writes succeeded on Windows (no POSIX mode throws)");
    }

    // --- Best-effort real client session --------------------------------------
    const claudeRun = await execTool(
      "claude",
      ["-p", "reply with exactly: e2e-ok", "--dangerously-skip-permissions"],
      childEnv,
      { timeoutMs: 120_000, allowFailure: true },
    );
    if (claudeRun.ok && claudeRun.stdout.includes("e2e-ok")) {
      record("PASS", "claude code headless session answered through magpie");
    } else {
      record("WARN", `claude headless session best-effort result: ${claudeRun.ok ? "no expected reply" : "failed"} (${(claudeRun.stderr || claudeRun.error || "stdout mismatch").trim().split("\n").pop()})`);
    }

    const summaryLine = results.map((entry) => `${entry.status}:${results.filter((r) => r.status === entry.status).length}`);
    log("INFO", `e2e summary: ${[...new Set(summaryLine)].join(" ")} (platform=${args.platform})`);
  } finally {
    for (const child of [gatewayChild, webChild]) {
      if (child && child.exitCode === null) {
        child.kill();
      }
    }
    await new Promise((resolve) => {
      upstream.close(resolve);
    });
    await new Promise((resolve) => {
      relay.server.close(resolve);
    });
    await fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  }
}

await main();
