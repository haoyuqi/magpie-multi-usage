import crypto from "node:crypto";
import fs from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  acknowledgeLegacyFallback,
  ConfigError,
  DEFAULT_CONFIG,
  getPublicConfigView,
  resolveDataDir,
  resolveMagpieConfigDir,
  updateConfigAndToken,
} from "./config.mjs";
import {
  clearLogFiles,
  DEFAULT_LOG_READ_LIMIT,
  enforceLogRetention,
  LOG_LEVEL_WEIGHT,
  mapMethodForLog,
  mapRouteForLog,
  MAX_LOG_READ_LIMIT,
  NOOP_LOGGER,
  readLogEntries,
  resolveEffectiveLogConfig,
} from "./logger.mjs";
import { createSyncEngine, resolveEffectiveDeviceIdentity } from "./sync-engine.mjs";
import { PLUGIN_VERSION } from "./version.mjs";

export const TOKEN_HEADER = "x-multi-usage-token";
export const DEFAULT_PORT = DEFAULT_CONFIG.port;
export { PLUGIN_VERSION };

const MAX_JSON_BODY_BYTES = 256 * 1024;
const ALLOWED_RANGES = new Set(["today", "7d", "30d", "all"]);
const SERVER_DIR = path.dirname(fileURLToPath(import.meta.url));
const UI_DIR = path.join(SERVER_DIR, "ui");

const STATIC_ASSETS = Object.freeze({
  "/app.css": { file: "app.css", contentType: "text/css; charset=utf-8", cors: false },
  "/app.js": { file: "app.js", contentType: "application/javascript; charset=utf-8", cors: true },
  "/dashboard-state.mjs": { file: "dashboard-state.mjs", contentType: "application/javascript; charset=utf-8", cors: true },
  "/view-model.mjs": { file: "view-model.mjs", contentType: "application/javascript; charset=utf-8", cors: true },
});

const BASE_SECURITY_HEADERS = Object.freeze({
  "Cache-Control": "no-store, no-cache, must-revalidate",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
});

function isLoopbackAddress(remoteAddress) {
  const addr = String(remoteAddress || "").trim().toLowerCase();
  if (!addr) {
    return true;
  }
  if (addr === "::1" || addr === "127.0.0.1") {
    return true;
  }
  const ipv4 = addr.startsWith("::ffff:") ? addr.slice(7) : addr;
  return /^127\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)$/.test(ipv4);
}

function timingSafeEqualString(a, b) {
  const bufA = Buffer.from(String(a || ""), "utf8");
  const bufB = Buffer.from(String(b || ""), "utf8");
  return bufA.length === bufB.length && crypto.timingSafeEqual(bufA, bufB);
}

function readJsonBody(req, maxBytes = MAX_JSON_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let done = false;

    req.on("data", (chunk) => {
      if (done) {
        return;
      }
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8");
      total += buf.length;
      if (total > maxBytes) {
        done = true;
        const err = new Error("Request body exceeds maximum allowed size.");
        err.statusCode = 413;
        reject(err);
        req.resume();
        return;
      }
      chunks.push(buf);
    });

    req.on("end", () => {
      if (done) {
        return;
      }
      done = true;
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        const parsed = JSON.parse(raw);
        if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
          const err = new Error("JSON body must be an object.");
          err.statusCode = 400;
          reject(err);
          return;
        }
        resolve(parsed);
      } catch {
        const err = new Error("Invalid JSON request body.");
        err.statusCode = 400;
        reject(err);
      }
    });

    req.on("error", (err) => {
      if (done) {
        return;
      }
      done = true;
      reject(err);
    });
  });
}

function sendResponse(res, status, contentType, body, extraHeaders = {}) {
  const payload = Buffer.isBuffer(body) ? body : Buffer.from(String(body ?? ""), "utf8");
  res.writeHead(status, {
    "Content-Type": contentType,
    "Content-Length": payload.length,
    ...BASE_SECURITY_HEADERS,
    ...extraHeaders,
  });
  res.end(payload);
}

function sendJson(res, status, value, extraHeaders = {}) {
  sendResponse(res, status, "application/json; charset=utf-8", JSON.stringify(value), extraHeaders);
}

function isNavigationRequest(req) {
  const secFetchMode = String(req.headers?.["sec-fetch-mode"] || "").trim().toLowerCase();
  if (secFetchMode === "navigate") {
    return true;
  }
  const hasOrigin = req.headers?.origin !== undefined;
  const accept = String(req.headers?.accept || "");
  return secFetchMode === "" && !hasOrigin && /\btext\/html\b/i.test(accept);
}

/**
 * Start the local loopback HTTP server for the Magpie plugin page.
 *
 * Security & sandbox invariants:
 * - Binds strictly to 127.0.0.1.
 * - Enforces loopback client address, loopback Host, and absent/null/same-origin Origin.
 * - Requires navigation semantics on token-bearing GET / and GET /index.html
 *   (never sending Access-Control-Allow-Origin or Set-Cookie on HTML).
 * - Supports Magpie's sandboxed opaque (null) origin by handling OPTIONS /api/*
 *   preflight and returning narrowly scoped CORS headers on JS modules & /api/*.
 * - Authenticates /api/* (except GET /api/health and OPTIONS preflight) via
 *   random in-memory X-Multi-Usage-Token header (timingSafeEqual).
 * - Recovers from rolling-restart EADDRINUSE asynchronously without blocking.
 */
export async function startHttpServer({
  port = DEFAULT_PORT,
  dataDir,
  magpieConfigDir,
  defaults = {},
  env = process.env,
  engine = null,
  uiDir = UI_DIR,
  updateConfigAndTokenImpl = updateConfigAndToken,
  logger = NOOP_LOGGER,
  bgInitialDelayMs = 200,
  bgMaxDelayMs = 2000,
  maxBgRetries = 60,
} = {}) {
  const requestedPort = Number.isInteger(port) && port >= 0 && port <= 65535 ? port : DEFAULT_PORT;
  const syncEngine = engine || createSyncEngine({
    dataDir,
    magpieConfigDir,
    defaults,
    env,
    pluginVersion: PLUGIN_VERSION,
  });
  const effectiveDataDir = syncEngine.dataDir;

  const sessionToken = crypto.randomBytes(32).toString("hex");
  let actualPort = requestedPort;
  let allowedHosts = new Set();
  let allowedOrigins = new Set();
  let closed = false;
  let retryTimer = null;
  let autoSyncTimer;
  let readySettled = false;

  function refreshAllowedEndpoints(boundPort) {
    actualPort = boundPort;
    allowedHosts = new Set([
      `127.0.0.1:${boundPort}`,
      `localhost:${boundPort}`,
      `[::1]:${boundPort}`,
    ]);
    allowedOrigins = new Set([
      `http://127.0.0.1:${boundPort}`,
      `http://localhost:${boundPort}`,
      `http://[::1]:${boundPort}`,
    ]);
  }
  refreshAllowedEndpoints(requestedPort);

  function isHostAllowed(req) {
    const host = String(req.headers?.host || "").trim().toLowerCase();
    return Boolean(host) && allowedHosts.has(host);
  }

  function isOriginAllowed(req) {
    const origin = req.headers?.origin;
    if (origin === undefined || origin === "null") {
      return true;
    }
    return allowedOrigins.has(String(origin).trim().toLowerCase());
  }

  function buildScopedCorsHeaders(req) {
    const origin = req.headers?.origin;
    const allowOrigin = origin === "null"
      ? "null"
      : origin && allowedOrigins.has(String(origin).trim().toLowerCase())
        ? String(origin).trim()
        : "null";
    return {
      "Access-Control-Allow-Origin": allowOrigin,
      "Access-Control-Allow-Headers": "Content-Type, X-Multi-Usage-Token",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      Vary: "Origin",
    };
  }

  async function buildPublicConfigView() {
    const [identity, logCfg] = await Promise.all([
      resolveEffectiveDeviceIdentity({
        dataDir: effectiveDataDir,
        magpieConfigDir,
        defaults,
        env,
      }),
      resolveEffectiveLogConfig({
        dataDir: effectiveDataDir,
        magpieConfigDir,
        getKnownHostDirs: syncEngine.getPluginHostDirs,
        defaults,
        env,
      }),
    ]);
    const pubView = await getPublicConfigView(effectiveDataDir, {
      deviceId: identity.deviceId,
      defaults,
      env,
    });
    return {
      ...pubView,
      logLevel: logCfg.logLevel,
      effectiveLogLevel: logCfg.effectiveLogLevel,
      logLevelSource: logCfg.logLevelSource,
      logLevelEnvWarning: logCfg.logLevelEnvWarning,
      logDisabledReason: logCfg.logDisabledReason,
      logMaxSizeMb: logCfg.logMaxSizeMb,
      logMaxFiles: logCfg.logMaxFiles,
      logFilePath: logCfg.logFilePath,
    };
  }

  async function handleApi(req, res, method, pathname, searchParams) {
    const corsHeaders = buildScopedCorsHeaders(req);

    if (method === "OPTIONS") {
      res.writeHead(204, {
        ...BASE_SECURITY_HEADERS,
        ...corsHeaders,
      });
      res.end();
      return;
    }

    if (method === "GET" && pathname === "/api/health") {
      sendJson(res, 200, { ok: true, version: PLUGIN_VERSION }, corsHeaders);
      return;
    }

    const presentedToken = req.headers?.[TOKEN_HEADER];
    if (!timingSafeEqualString(presentedToken, sessionToken)) {
      logger.warn("http.session_expired", {
        route: mapRouteForLog(pathname),
        method: mapMethodForLog(method),
      });
      sendJson(res, 401, { error: "Unauthorized", code: "SESSION_EXPIRED" }, corsHeaders);
      return;
    }

    let body = {};
    if (method === "POST") {
      try {
        body = await readJsonBody(req);
      } catch (err) {
        sendJson(res, err.statusCode || 400, { error: err.message }, corsHeaders);
        return;
      }
    }

    await syncEngine.verifyPluginStorage?.();

    if (method === "GET" && pathname === "/api/summary") {
      const range = searchParams.get("range") || "7d";
      if (!ALLOWED_RANGES.has(range)) {
        sendJson(res, 400, { error: `Invalid range "${range}". Expected today, 7d, 30d, or all.` }, corsHeaders);
        return;
      }
      const deviceFilter = searchParams.get("device") || "all";
      const summary = await syncEngine.getSummary({ range, deviceFilter, compare: true, activity: true });
      sendJson(res, 200, summary, corsHeaders);
      return;
    }

    if (method === "POST" && pathname === "/api/refresh") {
      const range = typeof body.range === "string" && ALLOWED_RANGES.has(body.range) ? body.range : "7d";
      const deviceFilter = typeof body.device === "string" && body.device.trim() ? body.device.trim() : "all";
      const push = body.push !== false;
      const pull = body.pull !== false;
      const pullIfStale = body.pullIfStale === true;
      const ingest = body.ingest !== false;
      const result = await syncEngine.refresh({
        compare: true,
        activity: true,
        range,
        deviceFilter,
        ingest,
        push,
        pull,
        pullIfStale,
        forcePush: push || pull,
      });
      sendJson(res, 200, result, corsHeaders);
      return;
    }

    if (method === "GET" && pathname === "/api/config") {
      sendJson(res, 200, await buildPublicConfigView(), corsHeaders);
      return;
    }

    if (method === "POST" && pathname === "/api/config") {
      try {
        const clearToken = body.clearToken === true;
        const tokenAction = clearToken
          ? "cleared"
          : (typeof body.githubToken === "string" && body.githubToken.trim() ? "saved" : "kept");
        const saved = await updateConfigAndTokenImpl(effectiveDataDir, {
          patch: body,
          githubToken: typeof body.githubToken === "string" ? body.githubToken : undefined,
          clearToken,
          defaults,
          afterSave: (nextConfig) => enforceLogRetention({
            dataDir: effectiveDataDir,
            magpieConfigDir,
            getKnownHostDirs: syncEngine.getPluginHostDirs,
            defaults,
            env,
            maxSizeMb: nextConfig.logMaxSizeMb,
            maxFiles: nextConfig.logMaxFiles,
          }),
        });

        await acknowledgeLegacyFallback(effectiveDataDir);
        await logger.reloadConfig();
        const view = await buildPublicConfigView();
        logger.info("http.config_saved", {
          tokenAction,
          logLevel: view.logLevel,
        });
        const retention = saved?.afterSaveResult || {
          retentionTargetPath: view.logFilePath,
          retentionApplied: true,
          retentionDeferredReason: null,
        };
        sendJson(res, 200, { ...view, ...retention }, corsHeaders);
      } catch (err) {
        if (err?.code === "CONFIG_PARTIAL_WRITE") {
          logger.error("http.config_partial_write", {
            code: err.code,
            rolledBack: Boolean(err.rolledBack),
          });
        }
        const status = err instanceof ConfigError && err.code !== "CONFIG_PARTIAL_WRITE" ? 400 : 500;
        sendJson(res, status, { error: err.message, code: err.code || "CONFIG_ERROR" }, corsHeaders);
      }
      return;
    }

    if (method === "GET" && pathname === "/api/logs") {
      const rawLimit = searchParams.get("limit");
      let limit = DEFAULT_LOG_READ_LIMIT;
      if (rawLimit !== null && rawLimit !== "") {
        if (!/^\d+$/.test(rawLimit)) {
          sendJson(res, 400, { error: "Invalid limit query parameter.", code: "INVALID_LOG_QUERY" }, corsHeaders);
          return;
        }
        limit = Math.min(MAX_LOG_READ_LIMIT, Math.max(1, Number(rawLimit)));
      }
      const rawLevel = searchParams.get("level");
      let level = null;
      if (rawLevel !== null && rawLevel !== "") {
        const normalized = rawLevel.trim().toLowerCase();
        if (!Object.hasOwn(LOG_LEVEL_WEIGHT, normalized) || normalized === "off") {
          sendJson(res, 400, { error: "Level filter must be error, warn, info, or debug.", code: "INVALID_LOG_QUERY" }, corsHeaders);
          return;
        }
        level = normalized;
      }
      const resPayload = await readLogEntries({
        dataDir: effectiveDataDir,
        magpieConfigDir,
        getKnownHostDirs: syncEngine.getPluginHostDirs,
        env,
        limit,
        level,
        extraSecrets: [sessionToken],
      });
      sendJson(res, 200, resPayload, corsHeaders);
      return;
    }

    if (method === "POST" && pathname === "/api/logs/clear") {
      try {
        const cleared = await clearLogFiles({
          dataDir: effectiveDataDir,
          magpieConfigDir,
          getKnownHostDirs: syncEngine.getPluginHostDirs,
          env,
        });
        sendJson(res, 200, cleared, corsHeaders);
      } catch (err) {
        const status = err?.code === "INVALID_LOG_FILE_ENV" || err?.code === "INSECURE_LOG_TARGET" || err?.code === "LOG_TARGET_OWNER_CONFLICT"
          ? 400
          : 500;
        sendJson(res, status, { error: err.message, code: err.code || "LOG_CLEAR_FAILED" }, corsHeaders);
      }
      return;
    }

    if (method === "POST" && pathname === "/api/test-connection") {
      const result = await syncEngine.testConnection({
        repo: typeof body.repo === "string" ? body.repo : undefined,
        branch: typeof body.branch === "string" ? body.branch : undefined,
        prefix: typeof body.prefix === "string" ? body.prefix : undefined,
        token: typeof body.githubToken === "string" && body.githubToken.trim()
          ? body.githubToken.trim()
          : undefined,
      });
      sendJson(res, result.ok ? 200 : 400, result, corsHeaders);
      return;
    }

    sendJson(res, 404, { error: "Not Found" }, corsHeaders);
  }

  const server = http.createServer(async (req, res) => {
    try {
      const parsedUrl = new URL(String(req.url || "/"), `http://127.0.0.1:${actualPort || 80}`);
      const pathname = parsedUrl.pathname || "/";
      const route = mapRouteForLog(pathname);
      if (!isLoopbackAddress(req.socket?.remoteAddress)) {
        logger.warn("http.guard_rejected", { reason: "NON_LOOPBACK", route });
        sendResponse(res, 403, "text/plain; charset=utf-8", "Forbidden");
        return;
      }
      if (!isHostAllowed(req)) {
        logger.warn("http.guard_rejected", { reason: "FORBIDDEN_HOST", route });
        sendResponse(res, 403, "text/plain; charset=utf-8", "Forbidden host or origin");
        return;
      }
      if (!isOriginAllowed(req)) {
        logger.warn("http.guard_rejected", { reason: "FORBIDDEN_ORIGIN", route });
        sendResponse(res, 403, "text/plain; charset=utf-8", "Forbidden host or origin");
        return;
      }

      const method = String(req.method || "GET").toUpperCase();

      if (pathname.startsWith("/api/")) {
        await handleApi(req, res, method, pathname, parsedUrl.searchParams);
        return;
      }

      if (method === "GET" && (pathname === "/" || pathname === "/index.html")) {
        if (!isNavigationRequest(req)) {
          logger.warn("http.guard_rejected", { reason: "NAV_REQUIRED", route });
          sendResponse(res, 403, "text/plain; charset=utf-8", "Navigation request required");
          return;
        }
        const nonce = crypto.randomBytes(16).toString("base64");
        const template = (await fs.readFile(path.join(uiDir, "index.html"), "utf8"))
          .replaceAll("<!--PLUGIN_VERSION-->", PLUGIN_VERSION.replaceAll("&", "&amp;").replaceAll("<", "&lt;"));
        const bootstrapTag = `<script nonce="${nonce}">window.__MULTI_USAGE_TOKEN__=${JSON.stringify(sessionToken)};</script>`;
        const html = template.includes("<!--MULTI_USAGE_BOOTSTRAP-->")
          ? template.replace("<!--MULTI_USAGE_BOOTSTRAP-->", bootstrapTag)
          : template.replace("</head>", `${bootstrapTag}\n</head>`);

        // WebKit can fail to match 'self' inside Magpie's opaque-origin iframe.
        const loopbackSources = `http://127.0.0.1:${actualPort} http://localhost:${actualPort}`;
        sendResponse(res, 200, "text/html; charset=utf-8", html, {
          "Content-Security-Policy": [
            `default-src 'self' ${loopbackSources}`,
            `script-src 'self' ${loopbackSources} 'nonce-${nonce}'`,
            `style-src 'self' ${loopbackSources} 'unsafe-inline'`,
            `img-src 'self' data: ${loopbackSources}`,
            `connect-src 'self' ${loopbackSources}`,
          ].join("; "),
        });
        return;
      }

      if (method === "GET" && Object.prototype.hasOwnProperty.call(STATIC_ASSETS, pathname)) {
        const asset = STATIC_ASSETS[pathname];
        const content = await fs.readFile(path.join(uiDir, asset.file));
        const extraHeaders = asset.cors
          ? {
              "Access-Control-Allow-Origin": buildScopedCorsHeaders(req)["Access-Control-Allow-Origin"],
              Vary: "Origin",
            }
          : {};
        sendResponse(res, 200, asset.contentType, content, extraHeaders);
        return;
      }

      // The dashboard requests ./icons/<key>.svg (src/ui/app.js vendorIcon);
      // the strict pattern rules out other extensions, traversal, and encoded paths.
      const iconMatch = /^\/icons\/([a-z0-9-]+)\.svg$/.exec(pathname);
      if (method === "GET" && iconMatch) {
        let content;
        try {
          content = await fs.readFile(path.join(uiDir, "icons", `${iconMatch[1]}.svg`));
        } catch {
          // Same response as any other unknown static path; the strict key
          // pattern already rules out traversal or non-SVG extensions.
          sendResponse(res, 404, "text/plain; charset=utf-8", "Not Found");
          return;
        }
        sendResponse(res, 200, "image/svg+xml", content, {
          "Cache-Control": "public, max-age=31536000, immutable",
        });
        return;
      }

      sendResponse(res, 404, "text/plain; charset=utf-8", "Not Found");
    } catch (error) {
      sendJson(res, 500, { error: error?.message || "Internal server error" });
    }
  });

  function tryBindOnce() {
    return new Promise((resolve, reject) => {
      const onError = (err) => {
        server.off("listening", onListening);
        reject(err);
      };
      const onListening = () => {
        server.off("error", onError);
        const addr = server.address();
        const boundPort = typeof addr === "object" && addr ? addr.port : requestedPort;
        refreshAllowedEndpoints(boundPort);
        resolve(boundPort);
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(requestedPort, "127.0.0.1");
    });
  }

  let resolveReady;
  let rejectReady;
  const ready = new Promise((res, rej) => {
    resolveReady = (val) => {
      if (!readySettled) {
        readySettled = true;
        res(val);
      }
    };
    rejectReady = (err) => {
      if (!readySettled) {
        readySettled = true;
        rej(err);
      }
    };
  });

  async function close() {
    closed = true;
    clearInterval(autoSyncTimer);
    if (retryTimer) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
    resolveReady(null);
    if (server.listening) {
      await new Promise((resolve) => server.close(resolve));
      logger.info("server.closed", { port: actualPort });
    }
    await logger.flush();
  }

  let listening = false;

  function markReady(boundPort) {
    listening = true;
    logger.info("server.ready", { port: boundPort });
    if (typeof syncEngine.runScheduledSync === "function") {
      const tick = () => syncEngine.runScheduledSync();
      tick();
      autoSyncTimer = setInterval(tick, 30_000);
      autoSyncTimer.unref();
    }
    resolveReady(boundPort);
  }

  logger.debug("server.starting", { port: requestedPort });
  try {
    markReady(await tryBindOnce());
  } catch (err) {
    if (err?.code !== "EADDRINUSE") {
      logger.error("server.bind_failed", { port: requestedPort, code: err?.code || "BIND_FAILED" });
      // Startup throws before handing ready to a caller, so settle it silently.
      resolveReady(null);
      throw err;
    }

    let attempt = 0;
    const scheduleRetry = () => {
      if (closed) {
        resolveReady(null);
        return;
      }
      if (attempt >= maxBgRetries) {
        logger.error("server.bind_failed", { port: requestedPort, code: err?.code || "EADDRINUSE" });
        rejectReady(err);
        return;
      }
      const delayMs = Math.min(bgMaxDelayMs, bgInitialDelayMs * (2 ** Math.min(attempt, 6)));
      attempt += 1;
      logger.warn("server.bind_retry", { port: requestedPort, attempt, delayMs });
      retryTimer = setTimeout(async () => {
        retryTimer = null;
        if (closed) {
          resolveReady(null);
          return;
        }
        try {
          const boundPort = await tryBindOnce();
          if (closed) {
            await new Promise((resolve) => server.close(resolve));
            resolveReady(null);
            return;
          }
          markReady(boundPort);
        } catch (retryErr) {
          if (retryErr?.code === "EADDRINUSE") {
            scheduleRetry();
          } else {
            rejectReady(retryErr);
          }
        }
      }, delayMs);
      if (typeof retryTimer.unref === "function") {
        retryTimer.unref();
      }
    };
    scheduleRetry();
  }

  return {
    get listening() {
      return listening;
    },
    get port() {
      return actualPort;
    },
    token: sessionToken,
    server,
    ready,
    close,
  };
}
