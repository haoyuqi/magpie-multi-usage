import assert from "node:assert/strict";
import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import vm from "node:vm";
import { describe, it } from "node:test";
import plugin, { startPluginServer, stopPluginServerForTests } from "../index.mjs";
import { loadConfig, saveConfig, saveGitHubToken } from "../src/config.mjs";
import { startHttpServer, DEFAULT_PORT, PLUGIN_VERSION, TOKEN_HEADER } from "../src/http-server.mjs";
import { createSyncEngine, resetSharedSyncEngines } from "../src/sync-engine.mjs";
import { makeTempDir } from "./helpers/temp-dir.mjs";

async function withTempDir(fn) {
  const dir = await makeTempDir("magpie-multi-usage-http-");
  try {
    return await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

function rawHttpRequest({ port, method = "GET", requestPath = "/", headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        method,
        path: requestPath,
        headers,
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          resolve({
            status: res.statusCode,
            headers: res.headers,
            text: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    req.on("error", reject);
    if (body !== null) {
      req.write(body);
    }
    req.end();
  });
}

/**
 * Minimal http.Server stand-in for deterministically driving the bind backoff
 * state machine without real sockets. Each listen() call consumes the next
 * scripted step: a socket error code, "listening", or "deferred".
 */
class FakeBindServer extends EventEmitter {
  constructor({ script = ["listening"], addressValue = { port: 50000 } } = {}) {
    super();
    this.script = script;
    this.addressValue = addressValue;
    this.listenCalls = 0;
    this.pending = null;
    this.listeningState = false;
  }

  listen() {
    const step = this.script[Math.min(this.listenCalls, this.script.length - 1)];
    this.listenCalls += 1;
    if (step === "listening") {
      queueMicrotask(() => {
        this.listeningState = true;
        this.emit("listening");
      });
      return;
    }
    if (step === "deferred") {
      this.pending = {
        fail: (code) => {
          this.pending = null;
          queueMicrotask(() => this.emit("error", Object.assign(new Error(code), { code })));
        },
        succeed: () => {
          this.pending = null;
          queueMicrotask(() => {
            this.listeningState = true;
            this.emit("listening");
          });
        },
      };
      return;
    }
    queueMicrotask(() => this.emit("error", Object.assign(new Error(step), { code: step })));
  }

  address() {
    return this.addressValue;
  }

  get listening() {
    return this.listeningState;
  }

  close(callback) {
    this.listeningState = false;
    if (callback) {
      queueMicrotask(callback);
    }
  }
}

function installFakeServerFactory(fake) {
  const original = http.createServer;
  http.createServer = (handler) => {
    if (typeof handler === "function") {
      fake.on("request", handler);
    }
    return fake;
  };
  return () => {
    http.createServer = original;
  };
}

function createMockResponse() {
  return {
    statusCode: null,
    headers: null,
    body: null,
    ended: false,
    writeHead(status, headers) {
      this.statusCode = status;
      this.headers = headers;
      return this;
    },
    end(payload) {
      this.body = payload === undefined ? "" : String(payload);
      this.ended = true;
      if (this.onEnd) {
        this.onEnd();
      }
    },
  };
}

function dispatchSyntheticRequest(server, req) {
  const res = createMockResponse();
  const done = new Promise((resolve) => {
    const timer = setTimeout(() => resolve(res), 1000);
    res.onEnd = () => {
      clearTimeout(timer);
      resolve(res);
    };
  });
  server.emit("request", req, res);
  return done;
}

async function waitFor(predicate, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error("Timed out waiting for the controlled bind attempt");
    }
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

async function sendOversizedChunkedBody({ port, host, token }) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, "127.0.0.1");
    const timers = [];
    let response = "";
    let settled = false;
    const cleanup = () => {
      for (const timer of timers) {
        clearTimeout(timer);
      }
    };
    const finish = () => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      socket.destroy();
      resolve(response);
    };

    socket.setEncoding("utf8");
    socket.on("data", (chunk) => {
      response += chunk;
    });
    socket.on("error", (err) => {
      if (response) {
        finish();
      } else if (!settled) {
        settled = true;
        cleanup();
        reject(err);
      }
    });
    socket.on("close", finish);
    socket.on("connect", () => {
      const safeWrite = (text) => {
        if (socket.destroyed) {
          return;
        }
        try {
          socket.write(text);
        } catch {
          // The server may have already closed the connection after a 413.
        }
      };
      safeWrite(
        `POST /api/config HTTP/1.1\r\nHost: ${host}\r\n` +
        `${TOKEN_HEADER}: ${token}\r\n` +
        "Content-Type: application/json\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n",
      );
      const chunk = "a".repeat(180 * 1024);
      const frame = (text) => `${text.length.toString(16)}\r\n${text}\r\n`;
      safeWrite(frame(chunk));
      timers.push(setTimeout(() => {
        safeWrite(frame(chunk));
        timers.push(setTimeout(() => {
          safeWrite(frame("trailing"));
          safeWrite("0\r\n\r\n");
        }, 30));
      }, 30));
      timers.push(setTimeout(finish, 3000));
    });
  });
}

describe("http-server, launcher, and plugin lifecycle", () => {
  it("enforces Host, Origin, sandbox CORS/OPTIONS, navigation, token auth, and atomic config validation", async () => {
    await withTempDir(async (dir) => {
      const dataDir = path.join(dir, "data");
      const magpieDir = path.join(dir, "magpie");
      await fs.mkdir(magpieDir, { recursive: true });
      await fs.writeFile(
        path.join(magpieDir, "usage-computer.json"),
        JSON.stringify({ id: "a1b2c3d4e5f60708", name: "Test Node" }),
        "utf8",
      );

      const engine = createSyncEngine({
        dataDir,
        magpieConfigDir: magpieDir,
        env: {},
        fetchImpl: async () => {
          throw new Error("Unexpected network fetch in security test");
        },
      });

      const handle = await startHttpServer({
        port: 0,
        dataDir,
        magpieConfigDir: magpieDir,
        env: {},
        engine,
      });

      try {
        assert.equal(handle.listening, true);
        const port = handle.port;
        const loopbackHost = `127.0.0.1:${port}`;

        // 1. Anonymous health check succeeds with no secrets.
        const health = await rawHttpRequest({
          port,
          requestPath: "/api/health",
          headers: { Host: loopbackHost },
        });
        assert.equal(health.status, 200);
        assert.equal(JSON.parse(health.text).ok, true);
        assert.equal(health.text.includes(handle.token), false);

        // 2. Sandbox opaque (Origin: null) OPTIONS preflight & JS modules succeed with scoped CORS.
        const preflight = await rawHttpRequest({
          port,
          method: "OPTIONS",
          requestPath: "/api/summary",
          headers: { Host: loopbackHost, Origin: "null" },
        });
        assert.equal(preflight.status, 204);
        assert.equal(preflight.headers["access-control-allow-origin"], "null");
        assert.match(String(preflight.headers["access-control-allow-headers"]), /X-Multi-Usage-Token/);

        for (const jsAsset of ["/app.js", "/view-model.mjs", "/dashboard-state.mjs"]) {
          const modRes = await rawHttpRequest({
            port,
            requestPath: jsAsset,
            headers: { Host: loopbackHost, Origin: "null" },
          });
          assert.equal(modRes.status, 200);
          assert.equal(modRes.headers["access-control-allow-origin"], "null");
        }

        // 3. Non-loopback Host and cross-origin Origin are rejected with 403.
        const badHost = await rawHttpRequest({
          port,
          requestPath: "/api/health",
          headers: { Host: `evil.example.com:${port}` },
        });
        assert.equal(badHost.status, 403);

        const badOrigin = await rawHttpRequest({
          port,
          requestPath: "/api/health",
          headers: { Host: loopbackHost, Origin: "https://evil.example.com" },
        });
        assert.equal(badOrigin.status, 403);

        // 4. Unauthenticated /api/* endpoints return 401.
        for (const [method, reqPath] of [
          ["GET", "/api/summary"],
          ["GET", "/api/config"],
          ["POST", "/api/config"],
          ["POST", "/api/refresh"],
          ["POST", "/api/test-connection"],
        ]) {
          const unauth = await rawHttpRequest({
            port,
            method,
            requestPath: reqPath,
            headers: { Host: loopbackHost, Origin: "null" },
          });
          assert.equal(unauth.status, 401, `${method} ${reqPath} must require token`);
          assert.deepEqual(JSON.parse(unauth.text), {
            error: "Unauthorized",
            code: "SESSION_EXPIRED",
          });
        }

        // 5. Token-bearing GET / rejects non-navigate fetches and never sends ACAO or Set-Cookie.
        const nonNav = await rawHttpRequest({
          port,
          requestPath: "/",
          headers: { Host: loopbackHost, "Sec-Fetch-Mode": "cors" },
        });
        assert.equal(nonNav.status, 403);

        const nav = await rawHttpRequest({
          port,
          requestPath: "/",
          headers: { Host: loopbackHost, "Sec-Fetch-Mode": "navigate" },
        });
        assert.equal(nav.status, 200);
        assert.equal(nav.text.includes(handle.token), true);
        const badge = `<span class="plugin-version">v${PLUGIN_VERSION}</span>`;
        assert.equal(nav.text.split(badge).length - 1, 1);
        assert.ok(nav.text.split('class="usage-head settings-head"')[1].split("</header>")[0].includes(badge));
        assert.equal(nav.headers["set-cookie"], undefined);
        assert.equal(nav.headers["access-control-allow-origin"], undefined);
        assert.match(String(nav.headers["content-security-policy"]), /nonce-/);

        const lanNav = await rawHttpRequest({
          port,
          requestPath: "/",
          headers: { Host: loopbackHost, Accept: "text/html,application/xhtml+xml" },
        });
        assert.equal(lanNav.status, 200);

        // 6. Authenticated POST /api/config validates token before writing config (no half-saved state).
        const rawPat = "github_pat_HTTP_SECURITY_SECRET_9876";
        const authHeaders = {
          Host: loopbackHost,
          Origin: "null",
          [TOKEN_HEADER]: handle.token,
          "Content-Type": "application/json",
        };

        const badSave = await rawHttpRequest({
          port,
          method: "POST",
          requestPath: "/api/config",
          headers: authHeaders,
          body: JSON.stringify({
            repo: "owner/should-not-persist",
            githubToken: "bad\ntoken",
          }),
        });
        assert.equal(badSave.status, 400);
        assert.equal((await loadConfig(dataDir)).repo, "");

        const postCfg = await rawHttpRequest({
          port,
          method: "POST",
          requestPath: "/api/config",
          headers: authHeaders,
          body: JSON.stringify({
            deviceName: "Workstation",
            repo: "owner/private-usage",
            githubToken: rawPat,
          }),
        });
        assert.equal(postCfg.status, 200);
        assert.equal(postCfg.text.includes(rawPat), false);
        const cfg1 = JSON.parse(postCfg.text);
        assert.equal(cfg1.tokenConfigured, true);
        assert.equal(cfg1.tokenHint, "gith...9876");

        const postKeep = await rawHttpRequest({
          port,
          method: "POST",
          requestPath: "/api/config",
          headers: authHeaders,
          body: JSON.stringify({ deviceName: "Workstation Renamed", githubToken: "" }),
        });
        assert.equal(postKeep.status, 200);
        assert.equal(JSON.parse(postKeep.text).tokenConfigured, true);

        const postClear = await rawHttpRequest({
          port,
          method: "POST",
          requestPath: "/api/config",
          headers: authHeaders,
          body: JSON.stringify({ clearToken: true }),
        });
        assert.equal(postClear.status, 200);
        assert.equal(JSON.parse(postClear.text).tokenConfigured, false);

        // 7. Summary validates range parameter.
        const badRange = await rawHttpRequest({
          port,
          requestPath: "/api/summary?range=999d",
          headers: { Host: loopbackHost, [TOKEN_HEADER]: handle.token },
        });
        assert.equal(badRange.status, 400);

        const okSummary = await rawHttpRequest({
          port,
          requestPath: "/api/summary?range=7d",
          headers: { Host: loopbackHost, [TOKEN_HEADER]: handle.token },
        });
        assert.equal(okSummary.status, 200);
        assert.equal(JSON.parse(okSummary.text).devices[0].deviceId, "a1b2c3d4e5f60708");
      } finally {
        await handle.close();
      }
    });
  });

  it("recovers from EADDRINUSE and settles ready cleanly when closed during backoff", async () => {
    await withTempDir(async (dir) => {
      const blocker = http.createServer((_req, res) => res.end("old"));
      await new Promise((resolve) => blocker.listen(0, "127.0.0.1", resolve));
      const occupiedPort = blocker.address().port;

      const handle1 = await startHttpServer({
        port: occupiedPort,
        dataDir: path.join(dir, "data1"),
        magpieConfigDir: path.join(dir, "magpie"),
        env: {},
        bgInitialDelayMs: 25,
        bgMaxDelayMs: 50,
      });

      // Closing while backing off must resolve ready to null cleanly (never hang or reject).
      await handle1.close();
      assert.equal(await handle1.ready, null);

      const handle2 = await startHttpServer({
        port: occupiedPort,
        dataDir: path.join(dir, "data2"),
        magpieConfigDir: path.join(dir, "magpie"),
        env: {},
        bgInitialDelayMs: 25,
        bgMaxDelayMs: 50,
      });

      const keepAlive = setTimeout(() => {}, 5000);
      try {
        assert.equal(handle2.listening, false);
        await new Promise((resolve) => blocker.close(resolve));
        assert.equal(await handle2.ready, occupiedPort);
        assert.equal(handle2.listening, true);
      } finally {
        clearTimeout(keepAlive);
        await handle2.close();
        if (blocker.listening) {
          await new Promise((resolve) => blocker.close(resolve));
        }
      }
    });
  });

  it("opens the bridge service without waiting for fallback port options", async () => {
    const source = await fs.readFile(new URL("../page/boot.js", import.meta.url), "utf8");
    const targets = [];
    let optionReads = 0;
    const status = {};
    const timers = [];
    const context = {
      URL,
      URLSearchParams,
      setTimeout: (callback) => timers.push(callback),
      document: { getElementById: (id) => id === "status" ? status : {} },
      location: { hostname: "localhost", href: "http://localhost/launcher", replace: (target) => targets.push(target) },
    };
    const magpie = {
      ready: Promise.resolve({ dark: true, lang: "zh-CN" }),
      service: "http://127.0.0.1:18801/service?host=1#section",
      options: { get: async () => { optionReads += 1; return { port: 18800 }; } },
    };
    await vm.runInNewContext(source, { ...context, window: { magpie } });
    assert.equal(optionReads, 0);
    assert.equal(targets[0], "http://127.0.0.1:18801/service?host=1&theme=dark&lang=zh-CN#section");

    timers[0]();
    assert.match(status.textContent, /127\.0\.0\.1:18801/);

    delete magpie.service;
    await vm.runInNewContext(source, { ...context, window: { magpie } });
    assert.equal(optionReads, 1);
    assert.equal(targets[1], "http://127.0.0.1:18800/?theme=dark&lang=zh-CN");
  });

  it("enforces sandbox invariants on page/ and never writes inside Magpie input.directory", async () => {
    const repoRoot = path.resolve(import.meta.dirname, "..");
    const html = await fs.readFile(path.join(repoRoot, "page", "index.html"), "utf8");
    const bootJs = await fs.readFile(path.join(repoRoot, "page", "boot.js"), "utf8");

    assert.equal(html.includes('<script src="_magpie/bridge.js"></script>'), true);
    assert.equal(html.includes('<script src="boot.js"></script>'), true);
    const scriptTags = html.match(/<script\b[^>]*>[\s\S]*?<\/script>/gi) || [];
    for (const tag of scriptTags) {
      assert.match(tag, /src="/, "Launcher HTML must not contain inline scripts");
    }

    for (const forbidden of ["fetch(", "XMLHttpRequest", "WebSocket", "localStorage", "document.cookie"]) {
      assert.equal(bootJs.includes(forbidden), false, `boot.js must not use ${forbidden}`);
    }
    assert.equal(bootJs.includes("location.replace"), true);

    await withTempDir(async (dir) => {
      const magpieSettingsDir = path.join(dir, "fake-magpie-settings");
      const pluginDataDir = path.join(dir, "isolated-plugin-data");
      await fs.mkdir(magpieSettingsDir, { recursive: true });
      resetSharedSyncEngines();
      try {
        assert.equal(plugin.id, "magpie-multi-usage");
        const handle = await startPluginServer(
          { directory: magpieSettingsDir },
          { port: 0, dataDir: pluginDataDir },
        );
        assert.equal(handle.listening, true);

        const cfgRes = await rawHttpRequest({
          port: handle.port,
          requestPath: "/api/config",
          headers: { Host: `127.0.0.1:${handle.port}`, [TOKEN_HEADER]: handle.token },
        });
        assert.equal(cfgRes.status, 200);

        // Magpie's settings directory (input.directory) must remain 100% untouched!
        assert.deepEqual(await fs.readdir(magpieSettingsDir), []);
        const pluginEntries = await fs.readdir(pluginDataDir);
        assert.equal(pluginEntries.includes("state.json"), true);
      } finally {
        await stopPluginServerForTests();
        resetSharedSyncEngines();
      }
    });
  });

  it("rejects non-loopback, hostless, and metadata-less synthetic clients", async () => {
    await withTempDir(async (dir) => {
      const fake = new FakeBindServer({ script: ["listening"], addressValue: { port: 0 } });
      const restoreHttp = installFakeServerFactory(fake);
      try {
        const handle = await startHttpServer({
          port: 0,
          dataDir: path.join(dir, "data"),
          magpieConfigDir: path.join(dir, "magpie"),
          env: {},
        });
        const host = "127.0.0.1:0";

        // No socket at all: the loopback guard treats an empty address as local.
        const health = await dispatchSyntheticRequest(handle.server, {
          method: "GET",
          url: "/api/health",
          headers: { host },
        });
        assert.equal(health.statusCode, 200);
        assert.equal(JSON.parse(health.body).ok, true);

        // An absent Host header is rejected.
        const hostless = await dispatchSyntheticRequest(handle.server, {
          method: "GET",
          url: "/api/health",
          headers: {},
        });
        assert.equal(hostless.statusCode, 403);

        // IPv4-mapped IPv6 loopback is accepted, others are rejected.
        const mappedLoopback = await dispatchSyntheticRequest(handle.server, {
          method: "GET",
          url: "/api/health",
          headers: { host },
          socket: { remoteAddress: "::ffff:127.0.0.1" },
        });
        assert.equal(mappedLoopback.statusCode, 200);

        for (const remoteAddress of ["10.1.2.3", "::ffff:10.1.2.3"]) {
          const forbidden = await dispatchSyntheticRequest(handle.server, {
            method: "GET",
            url: "/api/health",
            headers: { host },
            socket: { remoteAddress },
          });
          assert.equal(forbidden.statusCode, 403);
          assert.equal(forbidden.body, "Forbidden");
        }

        // Missing method, URL, and navigation headers fall back safely.
        const metadataLess = await dispatchSyntheticRequest(handle.server, { headers: { host } });
        assert.equal(metadataLess.statusCode, 403);
        assert.equal(metadataLess.body, "Navigation request required");

        // An absolute non-special-scheme target parses with an empty pathname;
        // the handler must fall back to "/" and still enforce navigation.
        const emptyPathname = await dispatchSyntheticRequest(handle.server, {
          method: "GET",
          url: "sc://h",
          headers: { host, "sec-fetch-mode": "navigate" },
          socket: { remoteAddress: "127.0.0.1" },
        });
        assert.equal(emptyPathname.statusCode, 200);
        assert.match(emptyPathname.body, /window\.__MULTI_USAGE_TOKEN__/);

        // An empty presented token never authorizes a mutation.
        const emptyToken = await dispatchSyntheticRequest(handle.server, {
          method: "POST",
          url: "/api/config",
          headers: { host, [TOKEN_HEADER]: "" },
        });
        assert.equal(emptyToken.statusCode, 401);
        assert.deepEqual(JSON.parse(emptyToken.body), {
          error: "Unauthorized",
          code: "SESSION_EXPIRED",
        });

        await handle.close();
      } finally {
        restoreHttp();
      }
    });
  });

  it("accepts string request chunks and surfaces request stream errors", async () => {
    await withTempDir(async (dir) => {
      const fake = new FakeBindServer({ script: ["listening"], addressValue: { port: 50001 } });
      const restoreHttp = installFakeServerFactory(fake);
      try {
        const handle = await startHttpServer({
          port: 0,
          dataDir: path.join(dir, "data"),
          magpieConfigDir: path.join(dir, "magpie"),
          env: {},
        });
        const host = "127.0.0.1:50001";

        const chunkedReq = new EventEmitter();
        chunkedReq.method = "POST";
        chunkedReq.url = "/api/config";
        chunkedReq.headers = { host, [TOKEN_HEADER]: handle.token };
        const chunkedPending = dispatchSyntheticRequest(handle.server, chunkedReq);
        chunkedReq.emit("data", JSON.stringify({ deviceName: "Chunked Node" }));
        chunkedReq.emit("end");
        const chunkedRes = await chunkedPending;
        assert.equal(chunkedRes.statusCode, 200);
        assert.equal(JSON.parse(chunkedRes.body).deviceName, "Chunked Node");

        const failedReq = new EventEmitter();
        failedReq.method = "POST";
        failedReq.url = "/api/config";
        failedReq.headers = { host, [TOKEN_HEADER]: handle.token };
        const failedPending = dispatchSyntheticRequest(handle.server, failedReq);
        failedReq.emit("error", new Error("socket reset"));
        const failedRes = await failedPending;
        assert.equal(failedRes.statusCode, 400);
        assert.match(failedRes.body, /socket reset/);

        // Events that arrive after the body has been rejected are ignored.
        const lateReq = new EventEmitter();
        lateReq.method = "POST";
        lateReq.url = "/api/config";
        lateReq.headers = { host, [TOKEN_HEADER]: handle.token };
        lateReq.resume = () => {};
        const latePending = dispatchSyntheticRequest(handle.server, lateReq);
        lateReq.emit("data", "a".repeat(300 * 1024));
        lateReq.emit("end");
        lateReq.emit("error", new Error("late reset"));
        const lateRes = await latePending;
        assert.equal(lateRes.statusCode, 413);

        await handle.close();
      } finally {
        restoreHttp();
      }
    });
  });

  it("defends against an empty generated session token", async () => {
    await withTempDir(async (dir) => {
      const fake = new FakeBindServer({ script: ["listening"], addressValue: { port: 50002 } });
      const restoreHttp = installFakeServerFactory(fake);
      const realRandomBytes = crypto.randomBytes;
      // Failpoint: a degenerate RNG yields an empty session token.
      crypto.randomBytes = (size) => (size === 32 ? Buffer.alloc(0) : realRandomBytes(size));
      try {
        const handle = await startHttpServer({
          port: 0,
          dataDir: path.join(dir, "data"),
          magpieConfigDir: path.join(dir, "magpie"),
          env: {},
        });
        assert.equal(handle.token, "");

        const health = await dispatchSyntheticRequest(handle.server, {
          method: "GET",
          url: "/api/health",
          headers: { host: "127.0.0.1:50002" },
        });
        assert.equal(health.statusCode, 200);

        const authorized = await dispatchSyntheticRequest(handle.server, {
          method: "GET",
          url: "/api/config",
          headers: { host: "127.0.0.1:50002", [TOKEN_HEADER]: "" },
        });
        assert.equal(authorized.statusCode, 200);

        await handle.close();
      } finally {
        crypto.randomBytes = realRandomBytes;
        restoreHttp();
      }
    });
  });

  it("starts exactly one periodic timer on bind and stops it on close", async () => {
    await withTempDir(async (dir) => {
      for (const script of [["listening"], ["EADDRINUSE", "listening"]]) {
        const fake = new FakeBindServer({ script });
        const restoreHttp = installFakeServerFactory(fake);
        let timerStarts = 0;
        let timerStops = 0;
        let ticks = 0;
        const testTimer = { unref() {} };
        const realSetInterval = globalThis.setInterval;
        const realClearInterval = globalThis.clearInterval;
        let nextTick;
        globalThis.setInterval = (callback, delay) => {
          assert.equal(delay, 30_000);
          timerStarts += 1;
          nextTick = callback;
          return testTimer;
        };
        globalThis.clearInterval = (timer) => {
          if (timer === testTimer) {
            timerStops += 1;
          }
        };
        let handle;
        const keepAlive = setTimeout(() => {}, 1_000);
        try {
          handle = await startHttpServer({
            port: 0,
            engine: { dataDir: dir, runScheduledSync: () => { ticks += 1; } },
            env: {},
            bgInitialDelayMs: 1,
          });
          if (script[0] === "EADDRINUSE") {
            assert.equal(ticks, 0);
          }
          await handle.ready;
          assert.equal(timerStarts, 1);
          assert.equal(ticks, 1, "the initial tick records a baseline");
          nextTick();
          assert.equal(ticks, 2);
          await handle.close();
          handle = undefined;
          assert.equal(timerStops, 1);
        } finally {
          clearTimeout(keepAlive);
          await handle?.close();
          globalThis.setInterval = realSetInterval;
          globalThis.clearInterval = realClearInterval;
          restoreHttp();
        }
      }
    });
  });

  it("covers bind retries, exhausted retries, deferred retry failures, and close races", async () => {
    await withTempDir(async (dir) => {
      const dataDir = path.join(dir, "data");
      const magpieDir = path.join(dir, "magpie");

      // 1. A retry that succeeds binds the scripted port.
      const successFake = new FakeBindServer({
        script: ["EADDRINUSE", "listening"],
        addressValue: { port: 50011 },
      });
      const restoreSuccess = installFakeServerFactory(successFake);
      let successHandle;
      try {
        successHandle = await startHttpServer({
          port: 0,
          dataDir,
          magpieConfigDir: magpieDir,
          env: {},
          bgInitialDelayMs: 5,
          bgMaxDelayMs: 10,
        });
        // The retry timer is unref()ed in src/http-server.mjs, so an
        // otherwise-idle process can drain its loop before the retry fires.
        // Hold a ref'd keepalive while awaiting the settle (same pattern as
        // the EADDRINUSE recovery test above).
        const keepAlive1 = setTimeout(() => {}, 5000);
        try {
          assert.equal(await successHandle.ready, 50011);
        } finally {
          clearTimeout(keepAlive1);
        }
        assert.equal(successHandle.listening, true);
        assert.equal(successHandle.port, 50011);
      } finally {
        if (successHandle) {
          await successHandle.close();
        }
        restoreSuccess();
      }

      // 2. Exhausted retries reject ready with the original bind error.
      const exhaustedFake = new FakeBindServer({ script: ["EADDRINUSE"] });
      const restoreExhausted = installFakeServerFactory(exhaustedFake);
      let exhaustedHandle;
      try {
        exhaustedHandle = await startHttpServer({
          port: 0,
          dataDir,
          magpieConfigDir: magpieDir,
          env: {},
          maxBgRetries: 0,
        });
        await assert.rejects(exhaustedHandle.ready, (err) => err.code === "EADDRINUSE");
        assert.equal(exhaustedHandle.listening, false);
      } finally {
        if (exhaustedHandle) {
          await exhaustedHandle.close();
        }
        restoreExhausted();
      }

      // 3. A non-EADDRINUSE retry failure rejects ready.
      const failingFake = new FakeBindServer({ script: ["EADDRINUSE", "EACCES"] });
      const restoreFailing = installFakeServerFactory(failingFake);
      let failingHandle;
      try {
        failingHandle = await startHttpServer({
          port: 0,
          dataDir,
          magpieConfigDir: magpieDir,
          env: {},
          bgInitialDelayMs: 5,
        });
        // Keepalive for the same unref()ed-retry-timer reason as above.
        const keepAlive3 = setTimeout(() => {}, 5000);
        try {
          await assert.rejects(failingHandle.ready, (err) => err.code === "EACCES");
        } finally {
          clearTimeout(keepAlive3);
        }
      } finally {
        if (failingHandle) {
          await failingHandle.close();
        }
        restoreFailing();
      }

      // 4. Closing while a retry bind is pending resolves ready and stops retrying.
      const pendingFake = new FakeBindServer({ script: ["EADDRINUSE", "deferred"] });
      const restorePending = installFakeServerFactory(pendingFake);
      let pendingHandle;
      try {
        pendingHandle = await startHttpServer({
          port: 0,
          dataDir,
          magpieConfigDir: magpieDir,
          env: {},
          bgInitialDelayMs: 5,
        });
        await waitFor(() => pendingFake.pending !== null);
        await pendingHandle.close();
        assert.equal(await pendingHandle.ready, null);
        pendingFake.pending.fail("EADDRINUSE");
        await new Promise((resolve) => setTimeout(resolve, 10));
        assert.equal(pendingFake.listenCalls, 2);
      } finally {
        if (pendingHandle) {
          await pendingHandle.close();
        }
        restorePending();
      }

      // 5. A bind that resolves after close is shut down before becoming ready.
      const lateFake = new FakeBindServer({ script: ["EADDRINUSE", "deferred"] });
      const restoreLate = installFakeServerFactory(lateFake);
      let lateTicks = 0;
      let lateHandle;
      try {
        lateHandle = await startHttpServer({
          port: 0,
          engine: { dataDir, runScheduledSync: () => { lateTicks += 1; } },
          magpieConfigDir: magpieDir,
          env: {},
          bgInitialDelayMs: 5,
        });
        await waitFor(() => lateFake.pending !== null);
        await lateHandle.close();
        lateFake.pending.succeed();
        await new Promise((resolve) => setTimeout(resolve, 10));
        assert.equal(lateHandle.listening, false);
        assert.equal(lateTicks, 0);
        assert.equal(await lateHandle.ready, null);
      } finally {
        if (lateHandle) {
          await lateHandle.close();
        }
        restoreLate();
      }

      // 6. A queued retry that cannot be cancelled still observes close().
      const uncancellableFake = new FakeBindServer({ script: ["EADDRINUSE"] });
      const restoreUncancellable = installFakeServerFactory(uncancellableFake);
      const realSetTimeout = globalThis.setTimeout;
      let uncancellableHandle;
      try {
        globalThis.setTimeout = (fn, delay, ...args) => {
          realSetTimeout(fn, delay, ...args);
          return 0;
        };
        uncancellableHandle = await startHttpServer({
          port: 0,
          dataDir,
          magpieConfigDir: magpieDir,
          env: {},
          bgInitialDelayMs: 20,
          bgMaxDelayMs: 20,
        });
        await uncancellableHandle.close();
        await new Promise((resolve) => realSetTimeout(resolve, 60));
        assert.equal(await uncancellableHandle.ready, null);
        assert.equal(uncancellableHandle.listening, false);
      } finally {
        globalThis.setTimeout = realSetTimeout;
        if (uncancellableHandle) {
          await uncancellableHandle.close();
        }
        restoreUncancellable();
      }
    });
  });

  it("surfaces non-EADDRINUSE initial bind failures", async () => {
    await withTempDir(async (dir) => {
      const fake = new FakeBindServer({ script: ["EACCES"] });
      const restoreHttp = installFakeServerFactory(fake);
      try {
        await assert.rejects(
          () => startHttpServer({
            port: 0,
            dataDir: path.join(dir, "data"),
            magpieConfigDir: path.join(dir, "magpie"),
            env: {},
          }),
          (err) => err.code === "EACCES",
        );
        // Let the runtime report any unhandled rejection from the failed bind.
        await new Promise((resolve) => setImmediate(resolve));
        assert.equal(fake.listenCalls, 1);
        assert.equal(fake.listening, false);
      } finally {
        restoreHttp();
      }
    });
  });

  it("falls back to the default port and tolerates sockets without an address", async () => {
    await withTempDir(async (dir) => {
      const fake = new FakeBindServer({ script: ["listening"], addressValue: null });
      const restoreHttp = installFakeServerFactory(fake);
      try {
        const handle = await startHttpServer({
          port: "not-a-port",
          dataDir: path.join(dir, "data"),
          magpieConfigDir: path.join(dir, "magpie"),
          env: {},
        });
        assert.equal(await handle.ready, DEFAULT_PORT);
        assert.equal(handle.port, DEFAULT_PORT);
        await handle.close();
      } finally {
        restoreHttp();
      }
    });
  });

  it("handles empty, invalid, and oversized JSON bodies plus unknown routes", async () => {
    await withTempDir(async (dir) => {
      const handle = await startHttpServer({
        port: 0,
        dataDir: path.join(dir, "data"),
        magpieConfigDir: path.join(dir, "magpie"),
        env: {},
      });
      const host = `127.0.0.1:${handle.port}`;
      const authHeaders = {
        Host: host,
        [TOKEN_HEADER]: handle.token,
        "Content-Type": "application/json",
      };
      try {
        // Empty body resolves to an empty patch and succeeds.
        const emptyBody = await rawHttpRequest({
          port: handle.port,
          method: "POST",
          requestPath: "/api/config",
          headers: authHeaders,
        });
        assert.equal(emptyBody.status, 200);

        // Non-object JSON bodies are rejected.
        for (const body of ["[]", "null", '"text"']) {
          const nonObject = await rawHttpRequest({
            port: handle.port,
            method: "POST",
            requestPath: "/api/config",
            headers: authHeaders,
            body,
          });
          assert.equal(nonObject.status, 400, body);
          assert.match(nonObject.text, /JSON body must be an object/);
        }

        const invalidJson = await rawHttpRequest({
          port: handle.port,
          method: "POST",
          requestPath: "/api/config",
          headers: authHeaders,
          body: "{not-json",
        });
        assert.equal(invalidJson.status, 400);
        assert.match(invalidJson.text, /Invalid JSON request body/);

        // Default summary range and unknown API/static routes.
        const defaultSummary = await rawHttpRequest({
          port: handle.port,
          requestPath: "/api/summary",
          headers: { Host: host, [TOKEN_HEADER]: handle.token },
        });
        assert.equal(defaultSummary.status, 200);

        // A validated loopback Origin is echoed back verbatim in CORS headers.
        const loopbackOrigin = `http://127.0.0.1:${handle.port}`;
        const withOrigin = await rawHttpRequest({
          port: handle.port,
          requestPath: "/api/health",
          headers: { Host: host, Origin: loopbackOrigin },
        });
        assert.equal(withOrigin.status, 200);
        assert.equal(withOrigin.headers["access-control-allow-origin"], loopbackOrigin);

        const unknownApi = await rawHttpRequest({
          port: handle.port,
          method: "POST",
          requestPath: "/api/unknown",
          headers: authHeaders,
        });
        assert.equal(unknownApi.status, 404);
        assert.equal(JSON.parse(unknownApi.text).error, "Not Found");

        const unknownStatic = await rawHttpRequest({
          port: handle.port,
          requestPath: "/not-an-asset",
          headers: { Host: host },
        });
        assert.equal(unknownStatic.status, 404);
        assert.equal(unknownStatic.text, "Not Found");

        // An unconfigured connection probe returns 400 without a body.
        const emptyProbe = await rawHttpRequest({
          port: handle.port,
          method: "POST",
          requestPath: "/api/test-connection",
          headers: authHeaders,
        });
        assert.equal(emptyProbe.status, 400);

        // Whitespace-only tokens are treated as absent.
        const blankTokenProbe = await rawHttpRequest({
          port: handle.port,
          method: "POST",
          requestPath: "/api/test-connection",
          headers: authHeaders,
          body: JSON.stringify({ githubToken: "   " }),
        });
        assert.equal(blankTokenProbe.status, 400);

        // Bodies above the limit are rejected while the stream keeps draining.
        const oversized = await sendOversizedChunkedBody({
          port: handle.port,
          host,
          token: handle.token,
        });
        assert.match(oversized, /^HTTP\/1\.1 413/m);
        assert.match(oversized, /Request body exceeds maximum allowed size/);
      } finally {
        await handle.close();
      }
    });
  });

  it("serves bundled vendor logos from /icons without traversal or fallback routes", async () => {
    await withTempDir(async (dir) => {
      const uiDir = path.join(dir, "ui");
      await fs.mkdir(path.join(uiDir, "icons"), { recursive: true });
      const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><path d="M0 0h16v16z"/></svg>';
      await fs.writeFile(path.join(uiDir, "icons", "claude-color.svg"), svg, "utf8");
      await fs.writeFile(path.join(uiDir, "icons", "o3.svg"), svg, "utf8");

      const handle = await startHttpServer({
        port: 0,
        dataDir: path.join(dir, "data"),
        magpieConfigDir: path.join(dir, "magpie"),
        env: {},
        uiDir,
      });
      const host = `127.0.0.1:${handle.port}`;
      try {
        for (const key of ["claude-color", "o3"]) {
          const res = await rawHttpRequest({
            port: handle.port,
            // Canonical shape exactly as src/ui/app.js vendorIcon() requests it.
            requestPath: `/icons/${key}.svg`,
            headers: { Host: host },
          });
          assert.equal(res.status, 200, key);
          assert.equal(res.headers["content-type"], "image/svg+xml");
          assert.equal(res.headers["cache-control"], "public, max-age=31536000, immutable");
          assert.equal(res.headers["x-content-type-options"], "nosniff");
          assert.equal(res.text, svg);
        }

        const missing = await rawHttpRequest({
          port: handle.port,
          requestPath: "/icons/not-bundled.svg",
          headers: { Host: host },
        });
        assert.equal(missing.status, 404);
        assert.equal(missing.text, "Not Found");

        // Uppercase, missing or foreign extensions, extra segments, and
        // encoded traversal all miss the strict key allowlist and fall
        // through to the plain 404.
        for (const requestPath of [
          "/icons/Claude-Color.svg",
          "/icons/claude-color",
          "/icons/claude-color.png",
          "/icons/a/b",
          "/icons/..%2fclaude-color.svg",
          "/icons/%2e%2e%2fclaude-color.svg",
          "/icons/",
        ]) {
          const res = await rawHttpRequest({
            port: handle.port,
            requestPath,
            headers: { Host: host },
          });
          assert.equal(res.status, 404, requestPath);
          assert.equal(res.text, "Not Found", requestPath);
        }

        const wrongMethod = await rawHttpRequest({
          port: handle.port,
          method: "POST",
          requestPath: "/icons/claude-color.svg",
          headers: { Host: host },
        });
        assert.equal(wrongMethod.status, 404);
        assert.equal(wrongMethod.text, "Not Found");
      } finally {
        await handle.close();
      }

      // Also verify real bundled agent and provider SVGs serve from default uiDir.
      const realHandle = await startHttpServer({
        port: 0,
        dataDir: path.join(dir, "data-real"),
        magpieConfigDir: path.join(dir, "magpie"),
        env: {},
      });
      const realHost = `127.0.0.1:${realHandle.port}`;
      try {
        for (const key of ["claudecode-color", "opencode", "ollama", "vertexai-color"]) {
          const res = await rawHttpRequest({
            port: realHandle.port,
            requestPath: `/icons/${key}.svg`,
            headers: { Host: realHost },
          });
          assert.equal(res.status, 200, key);
          assert.equal(res.headers["content-type"], "image/svg+xml");
          assert.equal(res.headers["cache-control"], "public, max-age=31536000, immutable");
          assert.match(res.text, /<svg[\s>]/i);
        }
      } finally {
        await realHandle.close();
      }
    });
  });

  it("serializes an absent route result without a body", async () => {
    await withTempDir(async (dir) => {
      const dataDir = path.join(dir, "data");
      const handle = await startHttpServer({
        port: 0,
        dataDir,
        magpieConfigDir: path.join(dir, "magpie"),
        env: {},
        engine: { dataDir, getSummary: async () => undefined },
      });
      try {
        const res = await rawHttpRequest({
          port: handle.port,
          requestPath: "/api/summary",
          headers: { Host: `127.0.0.1:${handle.port}`, [TOKEN_HEADER]: handle.token },
        });
        assert.equal(res.status, 200);
        assert.equal(res.text, "");
      } finally {
        await handle.close();
      }
    });
  });

  it("returns 500 for non-validation config write failures", async () => {
    await withTempDir(async (dir) => {
      const dataDir = path.join(dir, "data");

      const handle = await startHttpServer({
        port: 0,
        dataDir,
        magpieConfigDir: path.join(dir, "magpie"),
        env: {},
      });
      const realRename = fs.rename;
      // Failpoint: an OS write failure without an error code must surface as a
      // generic 500 CONFIG_ERROR rather than a validation error.
      fs.rename = async () => {
        throw new Error("simulated disk full");
      };
      try {
        const res = await rawHttpRequest({
          port: handle.port,
          method: "POST",
          requestPath: "/api/config",
          headers: {
            Host: `127.0.0.1:${handle.port}`,
            [TOKEN_HEADER]: handle.token,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ deviceName: "Disk Full Node" }),
        });
        assert.equal(res.status, 500);
        assert.equal(JSON.parse(res.text).code, "CONFIG_ERROR");
        assert.match(JSON.parse(res.text).error, /disk full/);
      } finally {
        fs.rename = realRename;
        await handle.close();
      }
    });
  });

  it("injects the bootstrap token by fallback head insertion and returns 500 for missing UI files", async () => {
    await withTempDir(async (dir) => {
      const uiDir = path.join(dir, "ui");
      await fs.mkdir(uiDir);
      await fs.writeFile(
        path.join(uiDir, "index.html"),
        "<!doctype html><html><head><title>Custom</title></head><body></body></html>",
        "utf8",
      );

      const handle = await startHttpServer({
        port: 0,
        dataDir: path.join(dir, "data"),
        magpieConfigDir: path.join(dir, "magpie"),
        env: {},
        uiDir,
      });
      try {
        const nav = await rawHttpRequest({
          port: handle.port,
          requestPath: "/",
          headers: { Host: `127.0.0.1:${handle.port}`, "Sec-Fetch-Mode": "navigate" },
        });
        assert.equal(nav.status, 200);
        assert.match(nav.text, /<script nonce="[^"]*">window\.__MULTI_USAGE_TOKEN__=/);
        assert.ok(nav.text.indexOf("window.__MULTI_USAGE_TOKEN__") < nav.text.indexOf("</head>"));
      } finally {
        await handle.close();
      }

      const broken = await startHttpServer({
        port: 0,
        dataDir: path.join(dir, "data2"),
        magpieConfigDir: path.join(dir, "magpie"),
        env: {},
        uiDir: path.join(dir, "missing-ui"),
      });
      const realReadFile = fs.readFile;
      // Failpoint: an error with no message must fall back to the generic text.
      fs.readFile = async () => {
        throw new Error("");
      };
      try {
        const res = await rawHttpRequest({
          port: broken.port,
          requestPath: "/index.html",
          headers: { Host: `127.0.0.1:${broken.port}`, "Sec-Fetch-Mode": "navigate" },
        });
        assert.equal(res.status, 500);
        assert.equal(JSON.parse(res.text).error, "Internal server error");
      } finally {
        fs.readFile = realReadFile;
        await broken.close();
      }
    });
  });

  it("returns SESSION_EXPIRED after a service restart and issues a fresh token on _reauth navigation", async () => {
    await withTempDir(async (dir) => {
      const dataDir = path.join(dir, "data");
      const magpieDir = path.join(dir, "magpie");
      await fs.mkdir(magpieDir, { recursive: true });

      const engineOptions = {
        dataDir,
        magpieConfigDir: magpieDir,
        env: {},
        fetchImpl: async () => {
          throw new Error("Unexpected network fetch in restart recovery test");
        },
      };

      const handleA = await startHttpServer({
        port: 0,
        dataDir,
        magpieConfigDir: magpieDir,
        env: {},
        engine: createSyncEngine(engineOptions),
      });

      let handleB;
      try {
        const boundPort = handleA.port;
        const oldToken = handleA.token;
        const host = `127.0.0.1:${boundPort}`;

        const beforeRestart = await rawHttpRequest({
          port: boundPort,
          requestPath: "/api/summary?range=7d&device=all",
          headers: { Host: host, Origin: "null", Connection: "close", [TOKEN_HEADER]: oldToken },
        });
        assert.equal(beforeRestart.status, 200);

        await handleA.close();

        handleB = await startHttpServer({
          port: boundPort,
          dataDir,
          magpieConfigDir: magpieDir,
          env: {},
          engine: createSyncEngine(engineOptions),
          bgInitialDelayMs: 25,
          bgMaxDelayMs: 50,
        });
        await handleB.ready;
        assert.equal(handleB.listening, true);
        assert.equal(handleB.port, boundPort);
        assert.notEqual(handleB.token, oldToken);

        const staleApi = await rawHttpRequest({
          port: boundPort,
          requestPath: "/api/summary?range=7d&device=all",
          headers: { Host: host, Origin: "null", Connection: "close", [TOKEN_HEADER]: oldToken },
        });
        assert.equal(staleApi.status, 401);
        assert.deepEqual(JSON.parse(staleApi.text), {
          error: "Unauthorized",
          code: "SESSION_EXPIRED",
        });

        const nav = await rawHttpRequest({
          port: boundPort,
          requestPath: "/?theme=light&lang=zh&_reauth=123456",
          headers: { Host: host, Connection: "close", "Sec-Fetch-Mode": "navigate" },
        });
        assert.equal(nav.status, 200);
        assert.equal(nav.headers["set-cookie"], undefined);
        assert.equal(nav.headers["access-control-allow-origin"], undefined);
        assert.match(String(nav.headers["content-security-policy"]), /nonce-/);

        const match = nav.text.match(/window\.__MULTI_USAGE_TOKEN__=("[^"]+");/);
        assert.ok(match, "reloaded page must inject fresh session token");
        const freshToken = JSON.parse(match[1]);
        assert.equal(freshToken, handleB.token);
        assert.notEqual(freshToken, oldToken);

        const afterRestart = await rawHttpRequest({
          port: boundPort,
          requestPath: "/api/summary?range=7d&device=all",
          headers: { Host: host, Origin: "null", Connection: "close", [TOKEN_HEADER]: freshToken },
        });
        assert.equal(afterRestart.status, 200);
      } finally {
        await handleA.close();
        if (handleB) {
          await handleB.close();
        }
      }
    });
  });

  it("forwards pullIfStale and forcePush flags accurately on POST /api/refresh", async () => {
    await withTempDir(async (dir) => {
      const dataDir = path.join(dir, "data");
      const calls = [];
      const handle = await startHttpServer({
        port: 0,
        dataDir,
        magpieConfigDir: path.join(dir, "magpie"),
        env: {},
        engine: {
          dataDir,
          refresh: async (options) => {
            calls.push(options);
            return { local: { ok: true }, push: { ok: true }, pull: { ok: true }, summary: null };
          },
        },
      });
      const headers = {
        Host: `127.0.0.1:${handle.port}`,
        [TOKEN_HEADER]: handle.token,
        "Content-Type": "application/json",
      };
      try {
        for (const payload of [
          {},
          { range: "today", device: "1111111111111111", push: false, pull: false, pullIfStale: true },
          { push: false, pull: false, pullIfStale: true, ingest: false },
          { push: false, pull: true },
          { push: true, pull: false },
          { push: false, pull: false },
        ]) {
          const res = await rawHttpRequest({
            port: handle.port,
            method: "POST",
            requestPath: "/api/refresh",
            headers,
            body: JSON.stringify(payload),
          });
          assert.equal(res.status, 200);
        }
        assert.deepEqual(calls, [
          { compare: true, activity: true, range: "7d", deviceFilter: "all", ingest: true, push: true, pull: true, pullIfStale: false, forcePush: true },
          { compare: true, activity: true, range: "today", deviceFilter: "1111111111111111", ingest: true, push: false, pull: false, pullIfStale: true, forcePush: false },
          { compare: true, activity: true, range: "7d", deviceFilter: "all", ingest: false, push: false, pull: false, pullIfStale: true, forcePush: false },
          { compare: true, activity: true, range: "7d", deviceFilter: "all", ingest: true, push: false, pull: true, pullIfStale: false, forcePush: true },
          { compare: true, activity: true, range: "7d", deviceFilter: "all", ingest: true, push: true, pull: false, pullIfStale: false, forcePush: true },
          { compare: true, activity: true, range: "7d", deviceFilter: "all", ingest: true, push: false, pull: false, pullIfStale: false, forcePush: false },
        ]);
      } finally {
        await handle.close();
      }
    });
  });

  it("returns 500 CONFIG_PARTIAL_WRITE and 400 validation errors cleanly on POST /api/config", async () => {
    await withTempDir(async (dir) => {
      const dataDir = path.join(dir, "data");
      const magpieDir = path.join(dir, "magpie");
      await saveConfig(dataDir, { repo: "owner/initial" });
      await saveGitHubToken(dataDir, "github_pat_before_rollback_1");

      const partialErr = new Error("Simulated config failure after token update.");
      partialErr.code = "CONFIG_PARTIAL_WRITE";
      // Verify ConfigError("CONFIG_PARTIAL_WRITE") maps to HTTP 500 rather than 400.
      const { ConfigError } = await import("../src/config.mjs");
      const partialHandle = await startHttpServer({
        port: 0,
        dataDir,
        magpieConfigDir: magpieDir,
        env: {},
        updateConfigAndTokenImpl: async () => {
          throw new ConfigError("CONFIG_PARTIAL_WRITE", partialErr.message);
        },
      });
      try {
        const res = await rawHttpRequest({
          port: partialHandle.port,
          method: "POST",
          requestPath: "/api/config",
          headers: {
            Host: `127.0.0.1:${partialHandle.port}`,
            [TOKEN_HEADER]: partialHandle.token,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ repo: "owner/next" }),
        });
        assert.equal(res.status, 500);
        assert.equal(JSON.parse(res.text).code, "CONFIG_PARTIAL_WRITE");
      } finally {
        await partialHandle.close();
      }

      const invalidHandle = await startHttpServer({
        port: 0,
        dataDir,
        magpieConfigDir: magpieDir,
        env: {},
      });
      try {
        const res400 = await rawHttpRequest({
          port: invalidHandle.port,
          method: "POST",
          requestPath: "/api/config",
          headers: {
            Host: `127.0.0.1:${invalidHandle.port}`,
            [TOKEN_HEADER]: invalidHandle.token,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ port: 80 }),
        });
        assert.equal(res400.status, 400);
        assert.equal(JSON.parse(res400.text).code, "INVALID_PORT");
      } finally {
        await invalidHandle.close();
      }
    });
  });

  it("reports the target-pinned deviceId on GET and POST /api/config after usage-computer.json changes", async () => {
    await withTempDir(async (dir) => {
      const dataDir = path.join(dir, "data");
      const magpieDir = path.join(dir, "magpie");
      await fs.mkdir(dataDir, { recursive: true, mode: 0o700 });
      await fs.mkdir(magpieDir, { recursive: true, mode: 0o700 });

      const pinnedId = "aaaaaaaaaaaaaaaa";
      const changedMagpieId = "bbbbbbbbbbbbbbbb";
      const scopeKey = crypto.createHash("sha256").update("owner/pinned-repo||devices").digest("hex").slice(0, 24);
      await saveConfig(dataDir, { repo: "owner/pinned-repo", pushEnabled: true });
      await fs.writeFile(
        path.join(dataDir, "state.json"),
        JSON.stringify({
          fallbackDeviceId: pinnedId,
          scopeTargetMap: { [scopeKey]: "target-pinned" },
          pushedTargets: { "target-pinned": { deviceId: pinnedId, revision: 1 } },
        }),
        { mode: 0o600 },
      );
      await fs.writeFile(
        path.join(magpieDir, "usage-computer.json"),
        JSON.stringify({ id: changedMagpieId, name: "New Magpie Name" }),
        { mode: 0o600 },
      );

      const handle = await startHttpServer({
        port: 0,
        dataDir,
        magpieConfigDir: magpieDir,
        env: {},
      });
      try {
        const getRes = await rawHttpRequest({
          port: handle.port,
          method: "GET",
          requestPath: "/api/config",
          headers: {
            Host: `127.0.0.1:${handle.port}`,
            [TOKEN_HEADER]: handle.token,
          },
        });
        assert.equal(getRes.status, 200);
        assert.equal(JSON.parse(getRes.text).deviceId, pinnedId);

        const postRes = await rawHttpRequest({
          port: handle.port,
          method: "POST",
          requestPath: "/api/config",
          headers: {
            Host: `127.0.0.1:${handle.port}`,
            [TOKEN_HEADER]: handle.token,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ deviceName: "Updated Label" }),
        });
        assert.equal(postRes.status, 200);
        const postBody = JSON.parse(postRes.text);
        assert.equal(postBody.deviceId, pinnedId);
        assert.equal(postBody.deviceName, "Updated Label");
      } finally {
        await handle.close();
      }
    });
  });

  it("exposes GET/POST /api/logs, persists log config + retention, and emits redacted server/http logs", async () => {
    await withTempDir(async (dir) => {
      const dataDir = path.join(dir, "data");
      const magpieDir = path.join(dir, "magpie");
      await fs.mkdir(dataDir, { recursive: true, mode: 0o700 });
      await fs.mkdir(magpieDir, { recursive: true, mode: 0o700 });

      const { createLogger } = await import("../src/logger.mjs");
      const logger = createLogger({ dataDir, magpieConfigDir: magpieDir, env: {} });
      const handle = await startHttpServer({
        port: 0,
        dataDir,
        magpieConfigDir: magpieDir,
        env: {},
        logger,
      });
      try {
        // Default logLevel === "off": GET /api/logs is read-only and creates zero logs/ dirs
        const initLogs = await rawHttpRequest({
          port: handle.port,
          method: "GET",
          requestPath: "/api/logs",
          headers: { Host: `127.0.0.1:${handle.port}`, [TOKEN_HEADER]: handle.token },
        });
        assert.equal(initLogs.status, 200);
        assert.deepEqual(JSON.parse(initLogs.text).entries, []);

        // Enable debug logging via POST /api/config + test invalid query params + 401/403 guard logs
        const saveRes = await rawHttpRequest({
          port: handle.port,
          method: "POST",
          requestPath: "/api/config",
          headers: { Host: `127.0.0.1:${handle.port}`, [TOKEN_HEADER]: handle.token, "Content-Type": "application/json" },
          body: JSON.stringify({ logLevel: "debug", logMaxSizeMb: 2, logMaxFiles: 3 }),
        });
        assert.equal(saveRes.status, 200);
        const saveBody = JSON.parse(saveRes.text);
        assert.equal(saveBody.logLevel, "debug");
        assert.equal(saveBody.retentionApplied, true);

        const badTokenRes = await rawHttpRequest({
          port: handle.port,
          method: "GET",
          requestPath: "/api/logs?limit=10",
          headers: { Host: `127.0.0.1:${handle.port}`, [TOKEN_HEADER]: "wrong-token" },
        });
        assert.equal(badTokenRes.status, 401);

        const badHostRes = await rawHttpRequest({
          port: handle.port,
          method: "GET",
          requestPath: "/api/logs",
          headers: { Host: "evil.example:80", [TOKEN_HEADER]: handle.token },
        });
        assert.equal(badHostRes.status, 403);

        for (const badQs of ["/api/logs?limit=abc", "/api/logs?level=off"]) {
          const r = await rawHttpRequest({
            port: handle.port,
            method: "GET",
            requestPath: badQs,
            headers: { Host: `127.0.0.1:${handle.port}`, [TOKEN_HEADER]: handle.token },
          });
          assert.equal(r.status, 400, badQs);
        }

        await logger.flush();
        const logsRes = await rawHttpRequest({
          port: handle.port,
          method: "GET",
          requestPath: "/api/logs?limit=50&level=debug",
          headers: { Host: `127.0.0.1:${handle.port}`, [TOKEN_HEADER]: handle.token },
        });
        assert.equal(logsRes.status, 200);
        const parsedLogs = JSON.parse(logsRes.text);
        assert.equal(parsedLogs.entries.some((e) => e.event === "http.config_saved"), true);
        assert.equal(parsedLogs.entries.some((e) => e.event === "http.session_expired"), true);
        assert.equal(parsedLogs.entries.some((e) => e.event === "http.guard_rejected" && e.meta.reason === "FORBIDDEN_HOST"), true);

        const clearRes = await rawHttpRequest({
          port: handle.port,
          method: "POST",
          requestPath: "/api/logs/clear",
          headers: { Host: `127.0.0.1:${handle.port}`, [TOKEN_HEADER]: handle.token, "Content-Type": "application/json" },
          body: "{}",
        });
        assert.equal(clearRes.status, 200);
        assert.equal(JSON.parse(clearRes.text).removed >= 1, true);
      } finally {
        await handle.close();
      }

      const invalidTargetHandle = await startHttpServer({
        port: 0,
        dataDir,
        magpieConfigDir: magpieDir,
        env: { MAGPIE_MULTI_USAGE_LOG_FILE: "rel.jsonl" },
      });
      try {
        const badClear = await rawHttpRequest({
          port: invalidTargetHandle.port,
          method: "POST",
          requestPath: "/api/logs/clear",
          headers: {
            Host: `127.0.0.1:${invalidTargetHandle.port}`,
            [TOKEN_HEADER]: invalidTargetHandle.token,
            "Content-Type": "application/json",
          },
          body: "{}",
        });
        assert.equal(badClear.status, 400);
        assert.equal(JSON.parse(badClear.text).code, "INVALID_LOG_FILE_ENV");
      } finally {
        await invalidTargetHandle.close();
      }
    });
  });
});
