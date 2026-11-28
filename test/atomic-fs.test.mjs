import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  assertContainedPath,
  canonicalJson,
  readJsonStrict,
  sha256CanonicalJson,
  withFileLock,
  writeJsonAtomic,
} from "../src/atomic-fs.mjs";

async function withTempDir(fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "magpie-multi-usage-fs-"));
  try {
    return await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

describe("atomic-fs", () => {
  it("writes JSON atomically with requested mode and leaves no temp files", async () => {
    await withTempDir(async (dir) => {
      const target = path.join(dir, "nested", "secret.json");
      await writeJsonAtomic(target, { ok: true, n: 1 }, { mode: 0o600 });
      await writeJsonAtomic(target, { ok: true, n: 2 }, { mode: 0o600 });

      const read = await readJsonStrict(target);
      assert.equal(read.status, "ok");
      assert.deepEqual(read.value, { ok: true, n: 2 });

      if (process.platform !== "win32") {
        const stat = await fs.stat(target);
        assert.equal(stat.mode & 0o777, 0o600);
      }

      const entries = await fs.readdir(path.dirname(target));
      assert.deepEqual(entries, ["secret.json"]);
    });
  });

  it("distinguishes missing files from corrupted JSON", async () => {
    await withTempDir(async (dir) => {
      const missing = await readJsonStrict(path.join(dir, "does-not-exist.json"));
      assert.equal(missing.status, "missing");

      const corruptPath = path.join(dir, "corrupt.json");
      await fs.writeFile(corruptPath, "{not valid json", "utf8");
      const corrupt = await readJsonStrict(corruptPath);
      assert.equal(corrupt.status, "error");
      assert.equal(corrupt.code, "PARSE_ERROR");
    });
  });

  it("produces deterministic canonical JSON and preserves reserved __proto__ keys", () => {
    const a = { b: 1, a: { y: [2, 1], x: "hello" } };
    const b = { a: { x: "hello", y: [2, 1] }, b: 1 };
    const c = { a: { x: "hello", y: [1, 2] }, b: 1 };

    assert.equal(canonicalJson(a), canonicalJson(b));
    assert.equal(sha256CanonicalJson(a), sha256CanonicalJson(b));
    assert.notEqual(sha256CanonicalJson(a), sha256CanonicalJson(c));

    const withProto = JSON.parse('{"__proto__":{"calls":5},"normal":{"calls":1}}');
    const withoutProto = JSON.parse('{"normal":{"calls":1}}');
    assert.equal(canonicalJson(withProto).includes('"__proto__"'), true);
    assert.notEqual(sha256CanonicalJson(withProto), sha256CanonicalJson(withoutProto));
  });

  it("enforces path containment and serializes concurrent file locks", async () => {
    await withTempDir(async (dir) => {
      const ok = assertContainedPath(dir, path.join(dir, "sub", "file.json"));
      assert.equal(ok, path.resolve(dir, "sub", "file.json"));
      assert.throws(() => assertContainedPath(dir, path.join(dir, "..", "outside.json")), {
        code: "PATH_TRAVERSAL",
      });

      const lockFile = path.join(dir, ".test.lock");
      const trace = [];
      await Promise.all([
        withFileLock(lockFile, async () => {
          trace.push("start-1");
          await new Promise((r) => setTimeout(r, 40));
          trace.push("end-1");
        }, { pollMs: 5 }),
        withFileLock(lockFile, async () => {
          trace.push("start-2");
          await new Promise((r) => setTimeout(r, 10));
          trace.push("end-2");
        }, { pollMs: 5 }),
      ]);
      assert.equal(
        (trace[0] === "start-1" && trace[1] === "end-1" && trace[2] === "start-2") ||
        (trace[0] === "start-2" && trace[1] === "end-2" && trace[2] === "start-1"),
        true,
      );
    });
  });
});
