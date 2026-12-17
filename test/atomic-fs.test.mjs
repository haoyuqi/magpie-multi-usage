import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { promisify } from "node:util";
import {
  acquireLockFile,
  assertContainedPath,
  canonicalJson,
  createExclusiveWithPayload,
  isLockContention,
  openVerifiedFileHandle,
  openVerifiedRegularFile,
  readJsonStrict,
  readJsonVerified,
  removeDirSafe,
  sha256CanonicalJson,
  verifyTrustedAncestors,
  withFileLock,
  writeJsonAtomic,
  writeTextAtomic,
} from "../src/atomic-fs.mjs";
import { makeTempDir } from "./helpers/temp-dir.mjs";

const execFileAsync = promisify(execFile);

async function withTempDir(fn) {
  const dir = await makeTempDir("magpie-multi-usage-fs-");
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

    assert.equal(canonicalJson(null), "null");
    assert.equal(canonicalJson(undefined), undefined);
    assert.equal(canonicalJson(Number.NaN), "null");
    assert.equal(canonicalJson(true), "true");
    assert.equal(canonicalJson(false), "false");
    assert.equal(canonicalJson([1, undefined, "x"]), '[1,null,"x"]');
    assert.equal(canonicalJson({ 'a"b': 1, drop: undefined }), '{"a\\"b":1}');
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

  it("retries Windows rename contention while preserving the previous file", async () => {
    await withTempDir(async (dir) => {
      const target = path.join(dir, "settings.json");
      await fs.writeFile(target, "previous");
      const originalRename = fs.rename;
      let attempts = 0;
      let permitted = true;
      let nonRetryableCode;
      fs.rename = async (source, destination) => {
        assert.equal(destination, target);
        assert.equal(await fs.readFile(target, "utf8"), permitted ? "previous" : "updated");
        attempts += 1;
        if (!permitted || attempts <= 3) {
          const codes = ["EPERM", "EBUSY", "EACCES"];
          throw Object.assign(new Error("Fixture rename blocked"), { code: nonRetryableCode ?? codes[(attempts - 1) % codes.length] });
        }
        return originalRename(source, destination);
      };
      try {
        await writeTextAtomic(target, "updated", { platform: "win32" });
        assert.equal(attempts, 4);
        permitted = false;
        attempts = 0;
        await assert.rejects(() => writeTextAtomic(target, "discard", { platform: "win32" }), { code: "EACCES" });
        assert.equal(attempts, 6);
        attempts = 0;
        nonRetryableCode = "EINVAL";
        await assert.rejects(() => writeTextAtomic(target, "discard", { platform: "win32" }), { code: "EINVAL" });
        assert.equal(attempts, 1);
        attempts = 0;
        nonRetryableCode = "EPERM";
        await assert.rejects(() => writeTextAtomic(target, "discard", { platform: "linux" }), { code: "EPERM" });
        assert.equal(attempts, 1);
        assert.equal(await fs.readFile(target, "utf8"), "updated");
        assert.deepEqual(await fs.readdir(dir), ["settings.json"]);
      } finally {
        fs.rename = originalRename;
      }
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

  it("verifies trusted ancestors, detects symlinks and unsafe permissions, and enforces canonical paths", async () => {
    await withTempDir(async (dir) => {
      const privateLeaf = path.join(dir, "private");
      await fs.mkdir(privateLeaf, { mode: 0o700 });
      await fs.chmod(privateLeaf, 0o700);
      const trusted = await verifyTrustedAncestors(path.join(privateLeaf, "missing-child"), {
        requirePrivateLeaf: false,
      });
      assert.equal(trusted.deepestExisting, privateLeaf);
      assert.equal(trusted.exists, false);

      const okLeaf = await verifyTrustedAncestors(privateLeaf, { requirePrivateLeaf: true });
      assert.equal(okLeaf.exists, true);
      assert.equal(okLeaf.canonicalPath, privateLeaf);

      if (process.platform !== "win32") {
        const symDir = path.join(dir, "sym-dir");
        await fs.symlink(privateLeaf, symDir);
        await assert.rejects(
          () => verifyTrustedAncestors(path.join(symDir, "nested")),
          { code: "INSECURE_PATH" },
        );

        const openLeaf = path.join(dir, "open-leaf");
        await fs.mkdir(openLeaf, { mode: 0o755 });
        await fs.chmod(openLeaf, 0o755);
        await assert.rejects(
          () => verifyTrustedAncestors(openLeaf, { requirePrivateLeaf: true }),
          { code: "INSECURE_PATH" },
        );

        const rootSticky = path.resolve("/tmp");
        const fakeWorldWritable = path.resolve("/fake/parent/child");
        await assert.rejects(
          () => verifyTrustedAncestors(fakeWorldWritable, {
            platform: "linux",
            getuid: () => 1000,
            lstatImpl: async (p) => {
              if (p === "/") return { isSymbolicLink: () => false, isDirectory: () => true, uid: 0, mode: 0o040755 };
              if (p === "/fake") return { isSymbolicLink: () => false, isDirectory: () => true, uid: 1000, mode: 0o040777 };
              return { isSymbolicLink: () => false, isDirectory: () => true, uid: 1000, mode: 0o040700 };
            },
            realpathImpl: async (p) => p,
          }),
          { code: "INSECURE_PATH" },
        );

        await assert.rejects(
          () => verifyTrustedAncestors(path.join(rootSticky, "bad-child"), {
            platform: "linux",
            getuid: () => 1000,
            lstatImpl: async (p) => {
              if (p === "/") return { isSymbolicLink: () => false, isDirectory: () => true, uid: 0, mode: 0o040755 };
              if (p === "/tmp") return { isSymbolicLink: () => false, isDirectory: () => true, uid: 0, mode: 0o041777 };
              return { isSymbolicLink: () => false, isDirectory: () => true, uid: 1000, mode: 0o040755 };
            },
            realpathImpl: async (p) => p,
          }),
          { code: "INSECURE_PATH" },
        );

        await assert.rejects(
          () => verifyTrustedAncestors("/private/other-uid", {
            platform: "linux",
            getuid: () => 1000,
            lstatImpl: async (p) => {
              if (p === "/") return { isSymbolicLink: () => false, isDirectory: () => true, uid: 0, mode: 0o040755 };
              if (p === "/private") return { isSymbolicLink: () => false, isDirectory: () => true, uid: 1000, mode: 0o040700 };
              return { isSymbolicLink: () => false, isDirectory: () => true, uid: 2000, mode: 0o040700 };
            },
            realpathImpl: async (p) => p,
          }),
          { code: "INSECURE_PATH" },
        );

        await assert.rejects(
          () => verifyTrustedAncestors(privateLeaf, { platform: "linux", getuid: null }),
          { code: "INSECURE_PATH" },
        );

        // Structured INSECURE_PATH reason and mode diagnostics
        await assert.rejects(
          () => verifyTrustedAncestors("/fake/world/child", {
            platform: "linux",
            getuid: () => 1000,
            lstatImpl: async (p) => {
              if (p === "/") return { isSymbolicLink: () => false, isDirectory: () => true, uid: 0, mode: 0o040755 };
              if (p === "/fake") return { isSymbolicLink: () => false, isDirectory: () => true, uid: 1000, mode: 0o040750 };
              if (p === "/fake/world") return { isSymbolicLink: () => false, isDirectory: () => true, uid: 1000, mode: 0o040777 };
              return { isSymbolicLink: () => false, isDirectory: () => true, uid: 1000, mode: 0o040700 };
            },
            realpathImpl: async (p) => p,
          }),
          (err) => err.code === "INSECURE_PATH"
            && err.reason === "WORLD_WRITABLE_ANCESTOR"
            && err.mode === "0777"
            && err.failedPath === "/fake/world",
        );

        await assert.rejects(
          () => verifyTrustedAncestors("/fake/group/child", {
            platform: "linux",
            getuid: () => 1000,
            lstatImpl: async (p) => {
              if (p === "/") return { isSymbolicLink: () => false, isDirectory: () => true, uid: 0, mode: 0o040755 };
              if (p === "/fake") return { isSymbolicLink: () => false, isDirectory: () => true, uid: 1000, mode: 0o040750 };
              if (p === "/fake/group") return { isSymbolicLink: () => false, isDirectory: () => true, uid: 1000, mode: 0o040775 };
              return { isSymbolicLink: () => false, isDirectory: () => true, uid: 1000, mode: 0o040700 };
            },
            realpathImpl: async (p) => p,
          }),
          (err) => err.code === "INSECURE_PATH"
            && err.reason === "GROUP_WRITABLE_ANCESTOR"
            && err.mode === "0775"
            && err.failedPath === "/fake/group",
        );

        await assert.rejects(
          () => verifyTrustedAncestors("/fake/other/child", {
            platform: "linux",
            getuid: () => 1000,
            lstatImpl: async (p) => {
              if (p === "/") return { isSymbolicLink: () => false, isDirectory: () => true, uid: 0, mode: 0o040755 };
              if (p === "/fake") return { isSymbolicLink: () => false, isDirectory: () => true, uid: 2000, mode: 0o040755 };
              return { isSymbolicLink: () => false, isDirectory: () => true, uid: 1000, mode: 0o040700 };
            },
            realpathImpl: async (p) => p,
          }),
          (err) => err.code === "INSECURE_PATH"
            && err.reason === "UNEXPECTED_OWNER"
            && err.failedPath === "/fake",
        );

        await assert.rejects(
          () => verifyTrustedAncestors("/fake/file/child", {
            platform: "linux",
            getuid: () => 1000,
            lstatImpl: async (p) => {
              if (p === "/") return { isSymbolicLink: () => false, isDirectory: () => true, uid: 0, mode: 0o040755 };
              return { isSymbolicLink: () => false, isDirectory: () => false, uid: 1000, mode: 0o100600 };
            },
            realpathImpl: async (p) => p,
          }),
          (err) => err.code === "INSECURE_PATH" && err.reason === "NOT_A_DIRECTORY",
        );
      }

      await assert.rejects(
        () => verifyTrustedAncestors("/eperm", {
          platform: "linux",
          getuid: () => 1000,
          lstatImpl: async (p) => {
            if (p === "/") return { isSymbolicLink: () => false, isDirectory: () => true, uid: 0, mode: 0o040755 };
            const err = new Error("perm");
            err.code = "EPERM";
            throw err;
          },
        }),
        { code: "INSECURE_PATH" },
      );

      await assert.rejects(
        () => verifyTrustedAncestors(privateLeaf, {
          platform: "win32",
          lstatImpl: async () => ({ isSymbolicLink: () => false, isDirectory: () => true }),
          realpathImpl: async () => `${privateLeaf}-canonical-mismatch`,
        }),
        { code: "INSECURE_PATH" },
      );

      const winOk = await verifyTrustedAncestors(privateLeaf, {
        platform: "win32",
        lstatImpl: async () => ({ isSymbolicLink: () => false, isDirectory: () => true }),
        realpathImpl: async (p) => p.toUpperCase(),
      });
      assert.equal(winOk.exists, true);
    });
  });

  it("opens verified regular files safely and surfaces typed statuses from readJsonVerified", async () => {
    await withTempDir(async (dir) => {
      const regular = path.join(dir, "ok.json");
      await fs.writeFile(regular, JSON.stringify({ hello: "world" }), { mode: 0o600 });
      await fs.chmod(regular, 0o600);
      assert.deepEqual(await readJsonVerified(regular, { requirePrivateMode: true }), {
        status: "ok",
        value: { hello: "world" },
      });

      assert.deepEqual(await readJsonVerified(path.join(dir, "absent.json")), {
        status: "missing",
      });

      const invalidJson = path.join(dir, "bad.json");
      await fs.writeFile(invalidJson, "{not-json", { mode: 0o600 });
      const badParsed = await readJsonVerified(invalidJson);
      assert.equal(badParsed.status, "error");
      assert.equal(badParsed.code, "PARSE_ERROR");

      const asDir = path.join(dir, "as-dir.json");
      await fs.mkdir(asDir, { mode: 0o700 });
      const dirRes = await readJsonVerified(asDir);
      assert.equal(dirRes.status, "error");
      assert.equal(dirRes.code, "INSECURE_PATH");

      if (process.platform !== "win32") {
        const hardLink = path.join(dir, "hardlink.json");
        await fs.link(regular, hardLink);
        const linkRes = await readJsonVerified(hardLink);
        assert.equal(linkRes.status, "error");
        assert.equal(linkRes.code, "INSECURE_PATH");
        await fs.unlink(hardLink);

        const symFile = path.join(dir, "sym.json");
        await fs.symlink(regular, symFile);
        const symRes = await readJsonVerified(symFile);
        assert.equal(symRes.status, "error");
        assert.equal(symRes.code, "INSECURE_PATH");

        const worldFile = path.join(dir, "world.json");
        await fs.writeFile(worldFile, "{}", { mode: 0o644 });
        await fs.chmod(worldFile, 0o644);
        await assert.rejects(
          () => openVerifiedRegularFile(worldFile, { requirePrivateMode: true }),
          { code: "INSECURE_PATH" },
        );

        await assert.rejects(
          () => openVerifiedRegularFile(regular, { getuid: () => 99999, allowRootOwner: false }),
          { code: "INSECURE_PATH" },
        );

        await assert.rejects(
          () => openVerifiedRegularFile(regular, { platform: "linux", constants: {} }),
          { code: "INSECURE_PATH" },
        );

        await assert.rejects(
          () => openVerifiedRegularFile(regular, {
            platform: "linux",
            lstatImpl: async () => ({ isSymbolicLink: () => false, dev: 999, ino: 999 }),
          }),
          { code: "INSECURE_PATH" },
        );

        const fifoPath = path.join(dir, "pipe.json");
        await execFileAsync("mkfifo", [fifoPath]).catch(() => {});
        const fifoExists = await fs.lstat(fifoPath).then(() => true, () => false);
        if (fifoExists) {
          await assert.rejects(
            () => openVerifiedRegularFile(fifoPath),
            { code: "INSECURE_PATH" },
          );
        }
      }

      const ioErr = await readJsonVerified(regular, {
        platform: "win32",
        lstatImpl: async () => ({ isSymbolicLink: () => false, isDirectory: () => true }),
        realpathImpl: async (p) => p,
        openImpl: async () => {
          const err = new Error("boom");
          err.code = "EIO";
          throw err;
        },
      });
      assert.equal(ioErr.status, "error");
      assert.equal(ioErr.code, "IO_ERROR");
    });
  });

  it("reclaims stale v0.4.0 locks only when their holder is confirmed dead", async () => {
    await withTempDir(async (dir) => {
      const lockPath = path.join(dir, ".sync.lock");
      const payload = JSON.stringify({ pid: 12345, acquiredAt: "2026-11-28T00:00:00.000Z" });
      await fs.writeFile(lockPath, payload, { mode: 0o600 });
      const options = { timeoutMs: 20, pollMs: 5, staleMs: 1 };
      const reportDead = () => {
        throw Object.assign(new Error("No such process"), { code: "ESRCH" });
      };
      await assert.rejects(() => withFileLock(lockPath, assert.fail, { ...options, kill: () => {} }), { code: "LOCK_TIMEOUT" });
      assert.equal(await fs.readFile(lockPath, "utf8"), payload);
      assert.equal(await withFileLock(lockPath, () => "acquired", { ...options, timeoutMs: 1000, kill: reportDead }), "acquired");
      assert.deepEqual(await fs.readdir(dir), []);
    });
  });

  it("reclaims confirmed-dead real lock files with nlink=2 recovery, skips corrupt locks, and supports EXDEV fallback", async () => {
    await withTempDir(async (dir) => {
      let nowMs = 1_000_000;
      const lockPath = path.join(dir, ".real.lock");
      const deadNonce = "deadnonce1234";
      const tmpPath = `${lockPath}.tmp.999999.${deadNonce}`;
      const stalePayload = JSON.stringify({ pid: 999999, nonce: deadNonce, acquiredAt: nowMs - 120_000 });
      await fs.writeFile(tmpPath, stalePayload, { mode: 0o600 });
      await fs.link(tmpPath, lockPath);

      const ranDeadReclaim = await withFileLock(
        lockPath,
        async () => {
          await assert.rejects(() => fs.lstat(tmpPath), { code: "ENOENT" });
          return "reclaimed";
        },
        {
          now: () => nowMs,
          staleMs: 60_000,
          pollMs: 2,
          timeoutMs: 1000,
          kill: () => {
            const err = new Error("no such process");
            err.code = "ESRCH";
            throw err;
          },
        },
      );
      assert.equal(ranDeadReclaim, "reclaimed");

      const exdevResult = await withFileLock(
        lockPath,
        async () => "exdev-ok",
        {
          link: async () => {
            const err = new Error("cross-device");
            err.code = "EXDEV";
            throw err;
          },
        },
      );
      assert.equal(exdevResult, "exdev-ok");

      // Exercise malformed JSON, non-object JSON ("[]"), live-lock EXDEV timeout,
      // custom-mock release/error, and lock disappeared mid-flight.
      await fs.writeFile(lockPath, "{corrupt", { mode: 0o600 });
      await assert.rejects(
        () => withFileLock(lockPath, async () => "never", {
          now: () => nowMs,
          staleMs: 1,
          pollMs: 5,
          timeoutMs: 15,
          sleep: async (ms) => {
            nowMs += ms;
          },
        }),
        { code: "LOCK_TIMEOUT" },
      );

      await fs.writeFile(lockPath, "[]", { mode: 0o600 });
      await assert.rejects(
        () => withFileLock(lockPath, async () => "never", {
          now: () => nowMs,
          staleMs: 1,
          pollMs: 5,
          timeoutMs: 25,
          sleep: async (ms) => {
            nowMs += ms;
          },
        }),
        { code: "LOCK_TIMEOUT" },
      );

      // Dead lock whose .reclaim.<nonce> is already claimed must fail closed without unlinking.
      await fs.writeFile(lockPath, JSON.stringify({ pid: 999999, nonce: "claimed1", acquiredAt: nowMs - 120_000 }), { mode: 0o600 });
      const reclaimClaim = `${lockPath}.reclaim.claimed1`;
      await fs.writeFile(reclaimClaim, "claimed", { mode: 0o600 });
      await assert.rejects(
        () => withFileLock(lockPath, async () => "never", {
          now: () => nowMs,
          staleMs: 60_000,
          pollMs: 5,
          timeoutMs: 20,
          sleep: async (ms) => {
            nowMs += ms;
          },
          kill: () => {
            const err = new Error("esrch");
            err.code = "ESRCH";
            throw err;
          },
        }),
        { code: "LOCK_TIMEOUT" },
      );
      await fs.unlink(reclaimClaim);

      // Stray hardlink (nlink === 2 without matching .tmp.) and nlink === 3 fail metadata inspection.
      const extraLink = `${lockPath}.stray`;
      await fs.link(lockPath, extraLink);
      await assert.rejects(
        () => withFileLock(lockPath, async () => "never", {
          now: () => nowMs,
          staleMs: 60_000,
          pollMs: 5,
          timeoutMs: 15,
          sleep: async (ms) => {
            nowMs += ms;
          },
        }),
        { code: "LOCK_TIMEOUT" },
      );
      const extraLink2 = `${lockPath}.stray2`;
      await fs.link(lockPath, extraLink2);
      await assert.rejects(
        () => withFileLock(lockPath, async () => "never", {
          now: () => nowMs,
          staleMs: 60_000,
          pollMs: 5,
          timeoutMs: 15,
          sleep: async (ms) => {
            nowMs += ms;
          },
        }),
        { code: "LOCK_TIMEOUT" },
      );
      await fs.unlink(extraLink2);
      await fs.unlink(extraLink);

      // Non-contention errors from link() and EXDEV direct fallback propagate immediately.
      await assert.rejects(
        () => withFileLock(path.join(dir, ".eacces.lock"), async () => "never", {
          link: async () => {
            const err = new Error("link permission");
            err.code = "EACCES";
            throw err;
          },
        }),
        { code: "EACCES" },
      );
      await fs.writeFile(lockPath, JSON.stringify({ pid: process.pid, nonce: "live1", acquiredAt: nowMs }), { mode: 0o600 });
      await assert.rejects(
        () => withFileLock(lockPath, async () => "never", {
          now: () => nowMs,
          staleMs: 60_000,
          pollMs: 5,
          timeoutMs: 20,
          sleep: async (ms) => {
            nowMs += ms;
          },
          link: async () => {
            const err = new Error("exdev");
            err.code = "EXDEV";
            throw err;
          },
        }),
        (err) => err.code === "LOCK_TIMEOUT" || err.code === "EEXIST",
      );

      // Clean up the lock before verifying unowned-lock release and disappearing lock behavior.
      await fs.unlink(lockPath);
      await withFileLock(lockPath, async () => {
        await fs.unlink(lockPath);
      });

      const customResult = await withFileLock(path.join(dir, ".custom-mock.lock"), async () => "custom-ok", {
        open: async () => ({ writeFile: async () => {}, close: async () => {} }),
        stat: async () => ({}),
        unlink: async () => {},
      });
      assert.equal(customResult, "custom-ok");
      await assert.rejects(
        () => withFileLock(path.join(dir, ".custom-err.lock"), async () => "never", {
          open: async () => {
            const err = new Error("open permission denied");
            err.code = "EACCES";
            throw err;
          },
          stat: async () => ({}),
          unlink: async () => {},
        }),
        { code: "EACCES" },
      );
      const foreignLockContent = JSON.stringify({ pid: process.pid, nonce: "foreign", acquiredAt: nowMs });
      await withFileLock(lockPath, async () => {
        // Simulate losing ownership mid-flight; release must not unlink another owner's file.
        await fs.writeFile(lockPath, foreignLockContent, { mode: 0o600 });
      });
      assert.equal(await fs.readFile(lockPath, "utf8"), foreignLockContent);
    });
  });

  it("removes contained directory trees safely while rejecting symlinks, non-dirs, and root deletion", async () => {
    await withTempDir(async (dir) => {
      const rootDir = path.join(dir, "cache-root");
      const targetDir = path.join(rootDir, "dev1");
      await fs.mkdir(path.join(targetDir, "generations", "g1"), { recursive: true, mode: 0o700 });
      await fs.writeFile(path.join(targetDir, "current.json"), "{}", { mode: 0o600 });
      await fs.writeFile(path.join(targetDir, "generations", "g1", "manifest.json"), "{}", { mode: 0o600 });

      assert.deepEqual(await removeDirSafe(rootDir, targetDir), { removed: true });
      await assert.rejects(() => fs.lstat(targetDir), { code: "ENOENT" });
      assert.deepEqual(await removeDirSafe(rootDir, targetDir), { removed: false });

      await assert.rejects(() => removeDirSafe(rootDir, rootDir), { code: "INSECURE_PATH" });
      await assert.rejects(() => removeDirSafe(rootDir, path.join(dir, "outside")), { code: "PATH_TRAVERSAL" });

      const fileTarget = path.join(rootDir, "not-a-dir");
      await fs.writeFile(fileTarget, "x", { mode: 0o600 });
      await assert.rejects(() => removeDirSafe(rootDir, fileTarget), { code: "INSECURE_PATH" });
      // POSIX reports ENOTDIR below a file. Windows can report ENOENT instead.
      if (process.platform !== "win32") {
        await assert.rejects(() => removeDirSafe(fileTarget, path.join(fileTarget, "child")), { code: "ENOTDIR" });
      }

      const outsideDir = path.join(dir, "outside-secret");
      await fs.mkdir(outsideDir, { recursive: true, mode: 0o700 });
      await fs.writeFile(path.join(outsideDir, "keep.txt"), "keep", { mode: 0o600 });

      const symTarget = path.join(rootDir, "sym-dev");
      await fs.symlink(outsideDir, symTarget, "junction");
      await assert.rejects(() => removeDirSafe(rootDir, symTarget), { code: "INSECURE_PATH" });
      await assert.doesNotReject(() => fs.stat(path.join(outsideDir, "keep.txt")));

      const nestedWithSym = path.join(rootDir, "nested-sym");
      await fs.mkdir(nestedWithSym, { recursive: true, mode: 0o700 });
      await fs.symlink(outsideDir, path.join(nestedWithSym, "inner-sym"), "junction");
      await assert.rejects(() => removeDirSafe(rootDir, nestedWithSym), { code: "INSECURE_PATH" });
      await assert.doesNotReject(() => fs.stat(path.join(outsideDir, "keep.txt")));

      // openVerifiedFileHandle (r+, a, win32 mode) and createExclusiveWithPayload (O_EXCL + close on write err)
      const logTarget = path.join(dir, "verified-handle.txt");
      await createExclusiveWithPayload(logTarget, "line1\n", 0o600);
      await assert.rejects(() => createExclusiveWithPayload(logTarget, "dup", 0o600), { code: "EEXIST" });
      const { handle: appendFh } = await openVerifiedFileHandle(logTarget, { mode: "a", requirePrivateMode: true });
      await appendFh.writeFile("line2\n", "utf8");
      await appendFh.close();
      const { handle: rwFh } = await openVerifiedFileHandle(logTarget, { mode: "r+", requirePrivateMode: true });
      assert.equal(await rwFh.readFile("utf8"), "line1\nline2\n");
      await rwFh.truncate(0);
      await rwFh.close();
      const { handle: winFh } = await openVerifiedFileHandle(logTarget, {
        platform: "win32",
        mode: "r",
        lstatImpl: async () => ({ isSymbolicLink: () => false, dev: 1, ino: 2 }),
        openImpl: async () => ({
          stat: async () => ({ isFile: () => true, nlink: 1, dev: 1, ino: 2 }),
          close: async () => {},
        }),
      });
      await winFh.close();
    });
  });
});
