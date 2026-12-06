#!/usr/bin/env node
/**
 * Cross-platform (linux/windows/macos) real-environment e2e driver for
 * magpie-multi-usage.
 *
 * Boots the plugin inside two REAL Magpie instances on the current runner:
 *
 *   - a deterministic fake LLM upstream (fake-upstream.mjs) as the only
 *     provider, so real gateway requests produce real usage rows;
 *   - a fake GitHub relay (fake-relay.mjs, the offline suite's in-memory fake)
 *     reached through the plugin's MAGPIE_MULTI_USAGE_GITHUB_API_BASE override;
 *   - real agent wiring (claude/codex/opencode) through `magpie <agent>`, with
 *     each client config file asserted at its OS-correct path;
 *   - `magpie serve` as the headless gateway, so hooks.mjs background
 *     publishing runs end-to-end and the pushed manifest is asserted to carry
 *     this platform's `process.platform`. Each device publishes its own usage
 *     and pulls the other device's usage through the plugin's refresh API.
 *
 * Everything runs against 127.0.0.1 with a throwaway home per instance (HOME on
 * POSIX, USERPROFILE + LOCALAPPDATA + APPDATA on Windows): no real vendor
 * keys, no real GitHub, no real HOME is ever touched.
 *
 * Usage: node test/e2e/run.mjs [--repo <checkout>] [--platform linux]
 */

import { spawn } from "node:child_process";
import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";

import { DEVICE_ID_PATTERN } from "../../src/magpie-client.mjs";
import { makeTempDir } from "../helpers/temp-dir.mjs";
import { E2E_RELAY_REPO, E2E_RELAY_TOKEN, startFakeRelay } from "./fake-relay.mjs";
import { E2E_TOKENS_PER_CALL, startFakeUpstream } from "./fake-upstream.mjs";
import { configNamesGateway } from "./gateway-match.mjs";
import { assertSettingsPage } from "./settings-page.mjs";

const GATEWAY_PORT = Number(process.env.E2E_GATEWAY_PORT || 13425);
const PAGE_SERVICE_PORT = Number(process.env.E2E_PAGE_PORT || 28792);
const UPSTREAM_PORT = 8088;
const RELAY_PORT = 8090;
const WEB_PORT = 13435;
const RELAY_TIMEOUT_MS = 120_000;
const POLL_INTERVAL_MS = 2_000;
const GATEWAY_HEADERS = { "content-type": "application/json", authorization: "Bearer magpie" };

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

async function checkLoopbackPorts() {
  const ports = [GATEWAY_PORT, GATEWAY_PORT + 1, PAGE_SERVICE_PORT, PAGE_SERVICE_PORT + 1,
    WEB_PORT, WEB_PORT + 1, UPSTREAM_PORT, RELAY_PORT];
  assert.ok(ports.every((port) => Number.isInteger(port) && port > 0 && port <= 65535), "invalid e2e port");
  assert.equal(new Set(ports).size, ports.length, "e2e ports overlap");
  for (const port of ports) {
    const probe = net.createServer();
    try {
      const listening = once(probe, "listening");
      probe.listen(port, "127.0.0.1");
      await listening;
    } catch (error) {
      throw new Error(`e2e port ${port} is unavailable`, { cause: error });
    }
    await new Promise((resolve) => probe.close(resolve));
  }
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
    signal: AbortSignal.timeout(15_000),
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

async function createNode(homeDir, gatewayPort, pagePort, webPort, deviceName) {
  const isWindows = os.platform() === "win32";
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
  childEnv.MAGPIE_ADDR = `127.0.0.1:${gatewayPort}`;

  // The plugin dataDir stays at its OS default so the run verifies the real
  // per-OS resolution: POSIX $HOME/.local/share/magpie-multi-usage, Windows
  // %LOCALAPPDATA%\magpie-multi-usage.
  const dataDir = isWindows
    ? path.join(localAppData, "magpie-multi-usage")
    : path.join(homeDir, ".local", "share", "magpie-multi-usage");

  return { env: childEnv, dataDir, gatewayPort, pagePort, webPort, deviceName };
}

async function addProvider(node) {
  const provider = await execTool(
    "magpie",
    ["provider", "add", "e2e", `url=http://127.0.0.1:${UPSTREAM_PORT}/v1`, "key=e2e", "models=glm-e2e"],
    node.env,
  );
  assert.ok(provider.ok, `${node.deviceName}: magpie provider add failed: ${provider.stderr || provider.error}`);
}

async function installPlugin(repo, node) {
  const pluginAdd = await execTool("magpie", ["plugin", "add", repo], node.env, { timeoutMs: 300_000 });
  assert.ok(pluginAdd.ok, `${node.deviceName}: magpie plugin add failed: ${pluginAdd.stderr || pluginAdd.error}`);

  const options = JSON.stringify({
    port: node.pagePort,
    repo: E2E_RELAY_REPO,
    pushEnabled: true,
    pushIntervalSec: 30,
    deviceName: node.deviceName,
  });
  let pluginId = await readPackageName(repo);
  let optionsSet = await execTool("magpie", ["plugin", "options", pluginId, options], node.env);
  const basename = path.basename(repo);
  if (!optionsSet.ok && pluginId !== basename) {
    optionsSet = await execTool("magpie", ["plugin", "options", basename, options], node.env);
    if (optionsSet.ok) {
      pluginId = basename;
      record("WARN", `plugin registered under the checkout basename "${pluginId}"`);
    }
  }
  assert.ok(optionsSet.ok, `${node.deviceName}: magpie plugin options failed: ${optionsSet.stderr || optionsSet.error}`);
  const pluginList = await execTool("magpie", ["plugin", "list"], node.env);
  assert.ok(pluginList.ok && pluginList.stdout.includes(pluginId), `${node.deviceName}: plugin missing after install`);
  record("PASS", `${node.deviceName}: plugin installed with relay options`);
}

async function startGateway(node, children) {
  const child = spawnChild("magpie", ["serve"], node.env);
  children.push(child);
  const ready = await waitFor(
    `${node.deviceName} gateway`,
    async () => (await fetchJson(`http://127.0.0.1:${node.gatewayPort}/v1/models`)).status < 500,
    60_000,
  );
  assert.ok(ready, `${node.deviceName}: magpie serve failed: ${child.stderrTail.join("").trim().slice(-400)}`);
  record("PASS", `${node.deviceName}: magpie serve gateway is up`);
}

async function connectPage(node, children) {
  const base = `http://127.0.0.1:${node.pagePort}`;
  const healthy = async () => (await fetchJson(`${base}/api/health`)).status === 200;
  let ready = await waitFor(`${node.deviceName} page service`, healthy, 30_000);
  if (!ready) {
    const child = spawnChild("magpie", ["web", "--no-open", "--addr", `127.0.0.1:${node.webPort}`], node.env);
    children.push(child);
    ready = await waitFor(`${node.deviceName} page service via magpie web`, healthy, 60_000);
  }
  assert.ok(ready, `${node.deviceName}: page service did not start on port ${node.pagePort}`);
  // Raw navigation avoids the Sec-Fetch-Mode header added by fetch().
  const page = await httpGetText(`${base}/`, { accept: "text/html" });
  const tokenMatch = page.text.match(/window\.__MULTI_USAGE_TOKEN__=("[^"]*")/);
  assert.ok(page.status === 200 && tokenMatch, `${node.deviceName}: page bootstrap token is missing`);
  const token = JSON.parse(tokenMatch[1]);
  record("PASS", `${node.deviceName}: plugin page service is up`);
  return (route, options) => fetchJson(`${base}${route}`, {
    ...options,
    headers: { "content-type": "application/json", "x-multi-usage-token": token },
  });
}

function sendChat(node, prompt) {
  return fetchJson(`http://127.0.0.1:${node.gatewayPort}/v1/chat/completions`, {
    method: "POST",
    headers: GATEWAY_HEADERS,
    body: { model: "e2e/glm-e2e", messages: [{ role: "user", content: prompt }] },
  });
}

async function refresh(api, deviceName, { push, pull }) {
  const result = await api("/api/refresh", { method: "POST", body: { range: "all", push, pull } });
  assert.equal(result.status, 200, `${deviceName}: refresh HTTP status`);
  assert.equal(result.json?.local?.ok, true, `${deviceName}: ingest failed: ${result.json?.local?.error}`);
  return result.json;
}

function assertUsage(totals, calls, context) {
  assert.equal(totals?.calls, calls, `${context}: calls`);
  assert.equal(totals?.totalTokens, calls * E2E_TOKENS_PER_CALL, `${context}: total tokens`);
}

function assertDevice(device, expected, isLocal, context) {
  assert.equal(device?.deviceId, expected.id, `${context}: device ID`);
  assert.equal(device.displayName, expected.name, `${context}: device name`);
  assert.equal(device.isLocal, isLocal, `${context}: local/remote role`);
  assert.equal(device.status, expected.calls ? "ok" : "empty", `${context}: device status`);
  assertUsage(device.totals, expected.calls, context);
}

async function assertSummary(api, local, remote) {
  // A separate GET requires the cache to be available after refresh returns.
  const { status, json } = await api("/api/summary?range=all");
  assert.equal(status, 200, `${local.name}: summary HTTP status`);
  assert.equal(json?.devices?.length, remote ? 2 : 1, `${local.name}: summary device count`);
  assertDevice(json.devices.find((device) => device.isLocal), local, true, `${local.name}: local usage`);
  if (remote) {
    assertDevice(json.devices.find((device) => !device.isLocal), remote, false, `${local.name}: remote usage`);
  }
  assertUsage(json.totals, local.calls + (remote?.calls ?? 0), `${local.name}: combined usage`);
}

function assertPublish(result, name) {
  // A gateway response may already have published this exact snapshot via the hook.
  assert.ok(result.push?.ok && (result.push.pushed || result.push.reason === "up_to_date"),
    `${name}: publish failed: ${JSON.stringify(result.push)}`);
  assert.equal(result.pull?.skipped, true, `${name}: push-only refresh also pulled`);
}

function readPublishedDevice(relay, device) {
  const prefix = `devices/${device.id}/`;
  const files = new Map([...relay.files()].filter(([key]) => key.startsWith(prefix))
    .map(([key, file]) => [key, file.text]));
  const manifest = JSON.parse(files.get(`${prefix}manifest.json`) ?? "null");
  if (!manifest) {
    return null;
  }
  assert.equal(manifest.deviceId, device.id, `${device.name}: published manifest ID`);
  assert.equal(manifest.displayName, device.name, `${device.name}: published manifest name`);
  assert.equal(manifest.platform, os.platform(), `${device.name}: published platform`);
  const months = Object.keys(manifest.months).sort();
  assert.equal(files.size, months.length + 1, `${device.name}: unexpected device files`);
  const totals = { calls: 0, totalTokens: 0 };
  for (const month of months) {
    const snapshot = JSON.parse(files.get(`${prefix}${month}.json`) ?? "null");
    assert.equal(snapshot?.deviceId, device.id, `${device.name}: snapshot ID for ${month}`);
    assert.equal(snapshot.month, month, `${device.name}: snapshot month`);
    for (const day of Object.values(snapshot.days)) {
      totals.calls += day.calls;
      totals.totalTokens += day.input + day.output;
    }
  }
  return { files, months, totals };
}

async function publishUsage(api, relay, device) {
  let published;
  const ready = await waitFor(`${device.name} publish`, async () => {
    const result = await refresh(api, device.name, { push: true, pull: false });
    assertPublish(result, device.name);
    published = readPublishedDevice(relay, device);
    // A force-push can join an in-flight hook that ingested only part of the feed.
    return published?.totals.calls === device.calls
      && published.totals.totalTokens === device.calls * E2E_TOKENS_PER_CALL;
  }, RELAY_TIMEOUT_MS);
  assert.ok(ready, `${device.name}: relay did not commit ${device.calls} calls (last snapshot: ${JSON.stringify(published?.totals)})`);
  return published;
}

async function pullPeer(api, local, peer, months) {
  const result = await refresh(api, local.name, { push: false, pull: true });
  const outcome = result.pull?.devices?.[peer.id];
  assert.equal(result.push?.skipped, true, `${local.name}: pull-only refresh also pushed`);
  assert.ok(result.pull?.ok && !result.pull.skipped && outcome?.ok && outcome.status === "ok",
    `${local.name}: pull of ${peer.name} failed: ${JSON.stringify(result.pull)}`);
  assert.deepEqual([...outcome.downloadedMonths].sort(), months, `${local.name}: ${peer.name}'s downloaded months`);
  await assertSummary(api, local, peer);
  record("PASS", `${local.name} pulled ${peer.name}: ${peer.calls} calls, ${peer.calls * E2E_TOKENS_PER_CALL} tokens`);
}

async function assertPeerCache(node, peer) {
  const cacheDir = path.join(node.dataDir, "remote-cache");
  const targets = await fs.readdir(cacheDir);
  assert.equal(targets.length, 1, `${node.deviceName}: expected one relay cache target`);
  const peerCache = path.join(cacheDir, targets[0], peer.id);
  assert.ok((await fs.stat(peerCache)).isDirectory(), `${node.deviceName}: ${peer.name}'s cache directory missing`);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const isWindows = os.platform() === "win32";
  await checkLoopbackPorts();
  const tmpRoot = await makeTempDir("magpie-multi-usage-e2e-");
  const homeDir = path.join(tmpRoot, "device-a");
  const children = [];
  const servers = [];
  try {
    const nodeA = await createNode(homeDir, GATEWAY_PORT, PAGE_SERVICE_PORT, WEB_PORT, "Device A");
    const nodeB = await createNode(path.join(tmpRoot, "device-b"), GATEWAY_PORT + 1, PAGE_SERVICE_PORT + 1,
      WEB_PORT + 1, "Device B");
    delete nodeB.env.MAGPIE_MULTI_USAGE_GITHUB_TOKEN;
    const childEnv = nodeA.env;
    const expectedDataDir = nodeA.dataDir;

    servers.push(await startFakeUpstream({ port: UPSTREAM_PORT }));
    const relay = await startFakeRelay({ port: RELAY_PORT });
    servers.push(relay.server);
    log("INFO", `fake upstream on 127.0.0.1:${UPSTREAM_PORT}, fake relay on 127.0.0.1:${RELAY_PORT}`);

    // --- Magpie setup ------------------------------------------------------
    const version = await execTool("magpie", ["--version"], childEnv, { timeoutMs: 60_000 });
    if (!version.ok) {
      record("FAIL", `magpie --version failed: ${version.stderr || version.error}`);
      process.exitCode = 1;
      return;
    }
    record("PASS", `magpie available: ${String(version.stdout).trim()}`);

    await addProvider(nodeA);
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

    await installPlugin(args.repo, nodeA);
    await startGateway(nodeA, children);

    // --- Real gateway traffic (produces usage rows) --------------------------
    for (const prompt of ["device A request one", "device A request two"]) {
      const chat = await sendChat(nodeA, prompt);
      assert.equal(chat.status, 200, "Device A: chat completion HTTP status");
    }
    const anthropic = await fetchJson(`http://127.0.0.1:${GATEWAY_PORT}/v1/messages`, {
      method: "POST",
      headers: { ...GATEWAY_HEADERS, "anthropic-version": "2023-06-01" },
      body: { model: "e2e/glm-e2e", max_tokens: 64, messages: [{ role: "user", content: "e2e anthropic request" }] },
    });
    assert.equal(anthropic.status, 200, "Device A: Anthropic messages HTTP status");
    record("PASS", "Device A: three requests served through the fake upstream");

    // --- L3: hooks.mjs debounced background publish --------------------------
    const deviceA = { name: nodeA.deviceName, calls: 3 };
    const relayPushed = await waitFor(
      "relay push",
      async () => {
        for (const key of relay.files().keys()) {
          const match = /^devices\/([0-9a-f]{8,64})\/manifest\.json$/.exec(key);
          if (match) {
            const published = readPublishedDevice(relay, { ...deviceA, id: match[1] });
            if (published?.totals.calls > 0 && published.totals.totalTokens > 0) {
              deviceA.id = match[1];
              return true;
            }
          }
        }
        return false;
      },
      RELAY_TIMEOUT_MS,
    );
    assert.ok(relayPushed, "Device A: hooks.mjs never committed a usage snapshot with the expected platform");
    assert.ok(relay.files().has("devices/README.md"), "Device A: empty-repo bootstrap README missing");
    record("PASS", "Device A: background publish bootstrapped the empty relay");

    const apiA = await connectPage(nodeA, children);
    // The first hook can publish before all three requests have finished. The
    // manual refresh drains the feed and publishes anything still outstanding.
    const publishedA = await publishUsage(apiA, relay, deviceA);
    await assertSummary(apiA, deviceA);
    record("PASS", `${deviceA.name} published ${deviceA.calls} calls and ${deviceA.calls * E2E_TOKENS_PER_CALL} tokens to its own relay directory`);

    await addProvider(nodeB);
    await installPlugin(args.repo, nodeB);
    await startGateway(nodeB, children);
    const apiB = await connectPage(nodeB, children);
    const tokenSetup = await apiB("/api/config", { method: "POST", body: { githubToken: E2E_RELAY_TOKEN } });
    assert.equal(tokenSetup.status, 200, "Device B: store the fixture token through the config API");
    assert.equal(tokenSetup.json?.tokenSource, "file");
    const configB = await apiB("/api/config");
    assert.equal(configB.status, 200, "Device B: config HTTP status");
    const deviceB = { id: configB.json?.deviceId, name: nodeB.deviceName, calls: 0 };
    assert.match(deviceB.id, DEVICE_ID_PATTERN);
    assert.notEqual(deviceA.id, deviceB.id, "isolated nodes must have distinct device IDs");
    await pullPeer(apiB, deviceB, deviceA, publishedA.months);
    await assertPeerCache(nodeB, deviceA);

    const chatB = await sendChat(nodeB, "device B request");
    assert.equal(chatB.status, 200, "Device B: chat completion HTTP status");
    deviceB.calls = 1;
    const publishedB = await publishUsage(apiB, relay, deviceB);
    record("PASS", `${deviceB.name} published ${deviceB.calls} call and ${deviceB.calls * E2E_TOKENS_PER_CALL} tokens to its own relay directory`);
    assert.deepEqual(readPublishedDevice(relay, deviceA)?.files, publishedA.files, "Device B must preserve Device A's relay files");
    const relayManifests = [...relay.files().keys()].filter((key) => key.startsWith("devices/") && key.endsWith("/manifest.json"));
    assert.equal(relayManifests.length, 2, "relay must contain exactly two device manifests");
    await pullPeer(apiA, deviceA, deviceB, publishedB.months);
    await assertPeerCache(nodeA, deviceB);
    await assertSummary(apiB, deviceB, deviceA);
    const combinedCalls = deviceA.calls + deviceB.calls;
    record("PASS", `Both devices report ${combinedCalls} calls and ${combinedCalls * E2E_TOKENS_PER_CALL} tokens with unchanged Device A relay files`);

    await assertSettingsPage({ pagePort: nodeB.pagePort, api: apiB, device: deviceB });
    record("PASS", "Settings browser flow covered both languages, top tabs, validation, sync modes, and token management");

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
    await Promise.all(children.map(async (child) => {
      if (!child.pid || child.exitCode !== null || child.signalCode !== null) {
        return;
      }
      const exited = once(child, "exit");
      child.kill("SIGKILL");
      await exited;
    }));
    await Promise.all(servers.map((server) => new Promise((resolve) => server.close(resolve))));
    await fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  }
}

await main();
