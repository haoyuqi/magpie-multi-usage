import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  acquireLockFile,
  assertContainedPath,
  canonicalJson,
  isLockContention,
  readJsonStrict,
  sha256CanonicalJson,
  withFileLock,
  writeJsonAtomic,
  writeTextAtomic,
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

  it("cleans up the sibling temp file when a write fails mid-stream", async () => {
    await withTempDir(async (dir) => {
      const target = path.join(dir, "nested", "broken.json");
      // A Symbol payload is rejected by FileHandle.writeFile after the temp
      // handle has been opened, exercising the unwind path (close + unlink).
      await assert.rejects(
        () => writeTextAtomic(target, Symbol("not-writable")),
        (err) => err && err.code === "ERR_INVALID_ARG_TYPE",
      );
      assert.deepEqual(await fs.readdir(path.dirname(target)), []);
    });
  });

  it("reports non-ENOENT read failures as IO_ERROR instead of missing", async () => {
    await withTempDir(async (dir) => {
      const asDirectory = path.join(dir, "directory.json");
      await fs.mkdir(asDirectory);
      const result = await readJsonStrict(asDirectory);
      assert.equal(result.status, "error");
      assert.equal(result.code, "IO_ERROR");
      assert.ok(result.error instanceof Error);
    });
  });

  it("accepts a filesystem root as the containment boundary and rejects no target", () => {
    if (process.platform === "win32") {
      return;
    }
    const target = path.join(os.tmpdir(), "inside-root.json");
    assert.equal(assertContainedPath("/", target), path.resolve(target));
    assert.equal(assertContainedPath("/", "/"), "/");
  });

  it("ignores stale-lock unlink failures and tolerates cleanup failures", async () => {
    await withTempDir(async (dir) => {
      // A directory as the lock path yields EEXIST on open and EISDIR on
      // unlink, so the stale-lock cleanup error path runs. The directory is
      // removed shortly after so the lock is eventually acquired.
      const blockedLock = path.join(dir, ".blocked.lock");
      await fs.mkdir(blockedLock);
      const stale = new Date(Date.now() - 120_000);
      await fs.utimes(blockedLock, stale, stale);
      const removal = setTimeout(() => {
        fs.rmdir(blockedLock).catch(() => {});
      }, 5);

      try {
        const value = await withFileLock(blockedLock, async () => "acquired", {
          timeoutMs: 2000,
          staleMs: 1,
          pollMs: 1,
        });
        assert.equal(value, "acquired");
      } finally {
        clearTimeout(removal);
      }

      // If the callback replaces the lock file with a directory, the final
      // unlock failure must be swallowed rather than masking the result.
      const swappedLock = path.join(dir, ".swapped.lock");
      const value = await withFileLock(swappedLock, async () => {
        await fs.unlink(swappedLock);
        await fs.mkdir(swappedLock);
        return "finished";
      });
      assert.equal(value, "finished");
    });
  });

  it("treats Windows pending-delete and sharing-violation errors as lock contention", () => {
    // POSIX contention is EEXIST; Windows adds a transient EPERM/EBUSY window
    // while the previous holder deletes the lock file (Bun reports EPERM).
    assert.equal(isLockContention({ code: "EEXIST" }, "linux"), true);
    assert.equal(isLockContention({ code: "EEXIST" }, "win32"), true);
    assert.equal(isLockContention({ code: "EPERM" }, "win32"), true);
    assert.equal(isLockContention({ code: "EBUSY" }, "win32"), true);
    // A persistent permission failure must not be retried as contention.
    assert.equal(isLockContention({ code: "EPERM" }, "linux"), false);
    assert.equal(isLockContention({ code: "EACCES" }, "win32"), false);
    assert.equal(isLockContention(null, "win32"), false);
  });

  it("retries a transient Windows pending-delete open error and acquires", async () => {
    await withTempDir(async (dir) => {
      const lockFile = path.join(dir, "acquire.lock");
      let opens = 0;
      let sleeps = 0;
      const handle = {
        writeFile: async () => {},
        close: async () => {},
      };
      await acquireLockFile(lockFile, {
        platform: "win32",
        timeoutMs: 1000,
        open: async () => {
          opens += 1;
          if (opens === 1) {
            throw Object.assign(new Error("pending delete"), { code: "EPERM" });
          }
          return handle;
        },
        stat: async () => ({ mtimeMs: Date.now() }),
        sleep: async () => {
          sleeps += 1;
        },
      });
      assert.equal(opens, 2);
      assert.equal(sleeps, 1);
    });
  });

  it("enforces the deadline when the contended lock is already gone", async () => {
    await withTempDir(async (dir) => {
      const lockFile = path.join(dir, "gone.lock");
      await assert.rejects(
        () => acquireLockFile(lockFile, {
          platform: "win32",
          timeoutMs: 0,
          now: () => 0,
          open: async () => {
            throw Object.assign(new Error("contended"), { code: "EEXIST" });
          },
          stat: async () => {
            throw Object.assign(new Error("missing"), { code: "ENOENT" });
          },
          sleep: async () => {
            assert.fail("must not sleep past the deadline");
          },
        }),
        (err) => err.code === "LOCK_TIMEOUT",
      );
    });
  });

  it("enforces the deadline after a failed stale-lock cleanup", async () => {
    await withTempDir(async (dir) => {
      const lockFile = path.join(dir, "stale.lock");
      let unlinks = 0;
      await assert.rejects(
        () => acquireLockFile(lockFile, {
          platform: "win32",
          timeoutMs: 0,
          now: () => 0,
          open: async () => {
            throw Object.assign(new Error("contended"), { code: "EBUSY" });
          },
          stat: async () => ({ mtimeMs: -70000 }),
          unlink: async () => {
            unlinks += 1;
            throw Object.assign(new Error("denied"), { code: "EPERM" });
          },
          sleep: async () => {
            assert.fail("must not sleep past the deadline");
          },
        }),
        (err) => err.code === "LOCK_TIMEOUT",
      );
      assert.equal(unlinks, 1);
    });
  });

  it("honors the deadline while repeatedly clearing stale locks", async () => {
    await withTempDir(async (dir) => {
      const lockFile = path.join(dir, "stale-loop.lock");
      let clock = 0;
      const sleeps = [];
      let unlinks = 0;
      await assert.rejects(
        () => acquireLockFile(lockFile, {
          platform: "win32",
          timeoutMs: 25,
          pollMs: 10,
          now: () => clock,
          open: async () => {
            throw Object.assign(new Error("contended"), { code: "EPERM" });
          },
          stat: async () => ({ mtimeMs: -70000 }),
          unlink: async () => {
            unlinks += 1;
          },
          sleep: async (ms) => {
            sleeps.push(ms);
            clock += ms;
          },
        }),
        (err) => err.code === "LOCK_TIMEOUT",
      );
      assert.deepEqual(sleeps, [10, 10, 5]);
      // One cleanup attempt per loop iteration, including the final timeout.
      assert.equal(unlinks, 4);
    });
  });

  it("caps a single wait to the remaining timeout", async () => {
    await withTempDir(async (dir) => {
      const lockFile = path.join(dir, "cap.lock");
      let clock = 0;
      const sleeps = [];
      let opens = 0;
      await assert.rejects(
        () => acquireLockFile(lockFile, {
          platform: "win32",
          timeoutMs: 5,
          pollMs: 60,
          now: () => clock,
          open: async () => {
            opens += 1;
            throw Object.assign(new Error("contended"), { code: "EPERM" });
          },
          stat: async () => ({ mtimeMs: 0 }),
          sleep: async (ms) => {
            sleeps.push(ms);
            clock += ms;
          },
        }),
        (err) => err.code === "LOCK_TIMEOUT",
      );
      // Never wait a full 60 ms poll when only 5 ms remain.
      assert.deepEqual(sleeps, [5]);
      assert.equal(opens, 2);
    });
  });

  it("checks expiry and caps the wait with a single clock reading", async () => {
    await withTempDir(async (dir) => {
      const lockFile = path.join(dir, "single-reading.lock");
      // Readings: deadline (0), then stale check and expiry check for the
      // first retry (1, 4), then the wait calculation's second clock read (5).
      // On the old two-reading code that second read saw 0 ms left and passed
      // sleep(0), which the positive-delay assertion rejects; this version
      // reuses the 4 and waits 1 ms, so the next retry's readings (5, 6) are
      // past the 5 ms deadline.
      const readings = [0, 1, 4, 5, 6];
      let index = 0;
      const sleeps = [];
      await assert.rejects(
        () => acquireLockFile(lockFile, {
          platform: "win32",
          timeoutMs: 5,
          pollMs: 10,
          now: () => readings[Math.min(index++, readings.length - 1)],
          open: async () => {
            throw Object.assign(new Error("contended"), { code: "EPERM" });
          },
          stat: async () => ({ mtimeMs: 0 }),
          sleep: async (ms) => {
            // A nonpositive delay must never reach the timer.
            assert.ok(ms > 0, `sleep must be positive, got ${ms}`);
            sleeps.push(ms);
          },
        }),
        (err) => err.code === "LOCK_TIMEOUT",
      );
      assert.deepEqual(sleeps, [1]);
    });
  });

  it("propagates lock initialization failures instead of retrying them", async () => {
    await withTempDir(async (dir) => {
      const lockFile = path.join(dir, "init.lock");
      const writeError = Object.assign(new Error("cannot initialize"), { code: "EPERM" });
      let opens = 0;
      let unlinked = null;
      await assert.rejects(
        () => acquireLockFile(lockFile, {
          platform: "win32",
          timeoutMs: 1000,
          open: async () => {
            opens += 1;
            return {
              writeFile: async () => {
                throw writeError;
              },
              // Cleanup failures are swallowed so the original error wins.
              close: async () => {
                throw Object.assign(new Error("close failed"), { code: "EPERM" });
              },
            };
          },
          unlink: async (target) => {
            unlinked = target;
            throw Object.assign(new Error("unlink failed"), { code: "EPERM" });
          },
        }),
        (err) => err === writeError,
      );
      // No retry of our own half-initialized lock, and it is cleaned up.
      assert.equal(opens, 1);
      assert.equal(unlinked, lockFile);
    });
  });

  it("propagates non-EEXIST open failures and serializes JSON without indentation", async () => {
    await withTempDir(async (dir) => {
      // POSIX-only: chmod-based read-only enforcement is a no-op on Windows.
      if (process.platform !== "win32") {
        const readOnlyDir = path.join(dir, "readonly");
        await fs.mkdir(readOnlyDir);
        await fs.chmod(readOnlyDir, 0o500);
        try {
          await assert.rejects(
            () => withFileLock(path.join(readOnlyDir, ".lock"), async () => "never", { timeoutMs: 50 }),
            (err) => err && err.code === "EACCES",
          );
        } finally {
          await fs.chmod(readOnlyDir, 0o700);
        }
      }

      const target = path.join(dir, "compact.json");
      await writeJsonAtomic(target, { a: 1, b: [2, 3] }, { pretty: false, mode: 0o600 });
      assert.equal(await fs.readFile(target, "utf8"), '{"a":1,"b":[2,3]}\n');
    });
  });

  it("keeps retrying while a dangling lock symlink reports ENOENT and times out on a held lock", async () => {
    await withTempDir(async (dir) => {
      if (process.platform !== "win32") {
        const dangling = path.join(dir, ".dangling.lock");
        await fs.symlink(path.join(dir, "missing-target"), dangling);
        const removal = setTimeout(() => {
          fs.unlink(dangling).catch(() => {});
        }, 5);
        try {
          const value = await withFileLock(dangling, async () => "acquired", {
            timeoutMs: 2000,
            staleMs: 1,
            pollMs: 1,
          });
          assert.equal(value, "acquired");
        } finally {
          clearTimeout(removal);
        }
      }

      const heldLock = path.join(dir, ".held.lock");
      await fs.writeFile(heldLock, JSON.stringify({ pid: process.pid }), "utf8");
      await assert.rejects(
        () => withFileLock(heldLock, async () => "never", { timeoutMs: 60, staleMs: 60_000, pollMs: 5 }),
        { code: "LOCK_TIMEOUT" },
      );
    });
  });
});
