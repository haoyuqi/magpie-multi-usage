import { getPluginSyncEngine } from "./src/sync-engine.mjs";

/**
 * Strict no-op pass-through request hook.
 *
 * Magpie's Bun plugin host requires magpie.hooks modules to export onRequest
 * (or onSignIn) in order to load the plugin and register it for onResponse
 * notifications. Returning undefined preserves the request untouched with zero
 * mutation and zero added latency.
 */
export function onRequest() {
  return undefined;
}

/**
 * Read-only asynchronous Magpie gateway hook for headless auto-sync.
 *
 * Triggers a debounced background push via the shared SyncEngine without
 * requiring the local HTTP server to have been started. Never throws or blocks.
 */
export async function onResponse(_completedReply, ctx = {}) {
  void scheduleBackgroundPush(ctx);
}

async function scheduleBackgroundPush(ctx) {
  try {
    const engine = await getPluginSyncEngine({
      // The Bun plugin host starts in settings.Dir(). The request cwd can differ.
      directory: process.cwd(),
      optionDataDir: ctx?.options?.dataDir,
      defaults: ctx?.options || {},
    });
    engine.scheduleDebouncedPush();
  } catch {
    // Never throw from a read-only response hook.
  }
}
