import { DEFAULT_CONFIG } from "./src/config.mjs";
import { DEFAULT_PORT, startHttpServer } from "./src/http-server.mjs";
import { createLogger } from "./src/logger.mjs";
import { getPluginSyncEngine } from "./src/sync-engine.mjs";

let startedPromise = null;
let activeHandle = null;

function resolveServicePort(options) {
  const candidate = Number(options?.port);
  if (Number.isInteger(candidate) && candidate >= 0 && candidate <= 65535) {
    return candidate;
  }
  return DEFAULT_PORT;
}

/**
 * Lazily start the local loopback HTTP service once when invoked by Magpie's
 * plugin host. Importing this module never opens a listening socket.
 *
 * Note: Magpie passes settings.Dir() (e.g. ~/.config/magpie) as input.directory.
 * We treat input.directory strictly as read-only magpieConfigDir and keep all
 * plugin writes inside the dedicated isolated dataDir shared with hooks.mjs.
 */
export function startPluginServer(input = {}, options = {}) {
  if (!startedPromise) {
    startedPromise = (async () => {
      const magpieConfigDir = typeof input?.directory === "string" && input.directory.trim()
        ? input.directory.trim()
        : undefined;
      const port = resolveServicePort(options);
      const { port: _optPort, dataDir: optionDataDir, ...nonServiceOptions } = options || {};
      const mergedDefaults = {
        ...DEFAULT_CONFIG,
        ...nonServiceOptions,
        ...(port >= 1024 && port <= 65535 ? { port } : {}),
      };
      const engine = await getPluginSyncEngine({
        directory: magpieConfigDir,
        optionDataDir,
        defaults: mergedDefaults,
      });
      await engine.verifyPluginStorage();
      const { dataDir } = engine;
      const logger = createLogger({
        dataDir,
        magpieConfigDir,
        getKnownHostDirs: engine.getPluginHostDirs,
        defaults: mergedDefaults,
        verifyStorage: engine.verifyPluginStorage,
      });
      engine.setLogger(logger);
      const handle = await startHttpServer({
        port,
        dataDir,
        magpieConfigDir,
        defaults: mergedDefaults,
        engine,
        logger,
      });
      activeHandle = handle;

      // Observe terminal background bind failures so they never become
      // unhandled rejections and never leave a dead singleton handle cached.
      handle.ready.then(
        (boundPort) => {
          if (boundPort === null && activeHandle === handle) {
            activeHandle = null;
            startedPromise = null;
          }
        },
        () => {
          if (activeHandle === handle) {
            activeHandle = null;
            startedPromise = null;
          }
        },
      );

      return handle;
    })().catch((err) => {
      activeHandle = null;
      startedPromise = null;
      throw err;
    });
  }
  return startedPromise;
}

/**
 * Stop any active plugin HTTP server (used by tests for clean teardown).
 */
export async function stopPluginServerForTests() {
  const handle = activeHandle;
  activeHandle = null;
  startedPromise = null;
  if (handle) {
    await handle.close();
  }
}

export default {
  id: "magpie-multi-usage",
  server: async (input = {}, options = {}) => {
    try {
      await startPluginServer(input, options);
    } catch {
      // Never crash Magpie plugin host on startup failure.
    }
    return {};
  },
};
