import { DEFAULT_CONFIG, resolveDataDir } from "./src/config.mjs";
import { DEFAULT_PORT, startHttpServer } from "./src/http-server.mjs";
import { getSharedSyncEngine } from "./src/sync-engine.mjs";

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
 */
export function startPluginServer(input = {}, options = {}) {
  if (!startedPromise) {
    startedPromise = (async () => {
      const dataDir = resolveDataDir({
        inputDirectory: input?.directory || "",
        optionDataDir: options?.dataDir || "",
      });
      const engine = getSharedSyncEngine({
        dataDir,
        defaults: { ...DEFAULT_CONFIG, ...(options || {}) },
      });
      const port = resolveServicePort(options);
      const handle = await startHttpServer({
        port,
        dataDir,
        defaults: { ...DEFAULT_CONFIG, ...(options || {}) },
        engine,
      });
      activeHandle = handle;
      return handle;
    })().catch((err) => {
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
