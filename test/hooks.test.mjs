import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import * as hooks from "../hooks.mjs";
import { resetSharedSyncEngines } from "../src/sync-engine.mjs";

describe("hooks", () => {
  it("satisfies Magpie Bun host loader contract with strict no-op onRequest and async onResponse", () => {
    assert.equal(typeof hooks.onRequest, "function");
    assert.equal(typeof hooks.onResponse, "function");
    assert.deepEqual(Object.keys(hooks).sort(), ["onRequest", "onResponse"]);

    const sampleBody = { model: "claude-sonnet-4", messages: [{ role: "user", content: "hello" }] };
    const snapshot = JSON.stringify(sampleBody);
    const result = hooks.onRequest(sampleBody, { options: {} });
    assert.equal(result, undefined);
    assert.equal(JSON.stringify(sampleBody), snapshot);
  });

  it("never throws or blocks when invoked standalone without an HTTP server", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "magpie-multi-usage-hooks-"));
    try {
      resetSharedSyncEngines();
      const result = await hooks.onResponse(
        { status: 200, model: "claude-sonnet-4" },
        { options: { dataDir: dir, pushEnabled: false } },
      );
      assert.equal(result, undefined);
    } finally {
      resetSharedSyncEngines();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
