import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import * as hooks from "../hooks.mjs";
import { resetSharedSyncEngines } from "../src/sync-engine.mjs";

describe("hooks", () => {
  it("exports read-only onResponse only and never exports onRequest", () => {
    assert.equal(typeof hooks.onResponse, "function");
    assert.equal("onRequest" in hooks, false);
    assert.deepEqual(Object.keys(hooks), ["onResponse"]);
  });

  it("never throws or blocks even when invoked standalone without an HTTP server", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "magpie-multi-usage-hooks-"));
    try {
      resetSharedSyncEngines();
      const result = await hooks.onResponse(
        { status: 200, model: "claude-sonnet-4" },
        { directory: dir, options: { pushEnabled: false } },
      );
      assert.equal(result, undefined);
    } finally {
      resetSharedSyncEngines();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
