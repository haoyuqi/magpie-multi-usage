import { getSharedSyncEngine } from "./src/sync-engine.mjs";

/**
 * Read-only asynchronous Magpie gateway hook for headless auto-sync.
 *
 * Strictly exports onResponse only (never onRequest): never mutates,
 * intercepts, or delays model inference. Triggers a debounced background push
 * via the shared SyncEngine without requiring the local HTTP server to have
 * been started.
 */
export async function onResponse(_completedReply, ctx = {}) {
  try {
    const engine = getSharedSyncEngine({
      inputDirectory: ctx?.directory || "",
      optionDataDir: ctx?.options?.dataDir || "",
      defaults: ctx?.options || {},
    });
    engine.scheduleDebouncedPush();
  } catch {
    // Never throw from a read-only response hook.
  }
}
