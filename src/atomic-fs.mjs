import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

/**
 * Create a directory tree if it does not already exist.
 */
export async function ensureDir(dirPath, mode = 0o700) {
  await fs.mkdir(dirPath, { recursive: true, mode });
}

/**
 * Assert that targetPath stays strictly contained within rootDir.
 */
export function assertContainedPath(rootDir, targetPath) {
  const resolvedRoot = path.resolve(rootDir);
  const resolvedTarget = path.resolve(targetPath);
  const prefix = resolvedRoot.endsWith(path.sep) ? resolvedRoot : `${resolvedRoot}${path.sep}`;
  if (resolvedTarget !== resolvedRoot && !resolvedTarget.startsWith(prefix)) {
    const err = new Error(`Path escapes allowed directory: ${targetPath}`);
    err.code = "PATH_TRAVERSAL";
    throw err;
  }
  return resolvedTarget;
}

/**
 * Atomically write UTF-8 text via a unique sibling temp file and rename.
 */
export async function writeTextAtomic(filePath, content, { mode = 0o644 } = {}) {
  const dir = path.dirname(filePath);
  await ensureDir(dir, 0o700);

  const tmpPath = path.join(
    dir,
    `.${path.basename(filePath)}.tmp.${process.pid}.${crypto.randomBytes(6).toString("hex")}`,
  );

  let handle = null;
  try {
    handle = await fs.open(tmpPath, "wx", mode);
    await handle.writeFile(content, "utf8");
    await handle.sync();
    await handle.close();
    handle = null;

    if (process.platform !== "win32") {
      await fs.chmod(tmpPath, mode);
    }

    await fs.rename(tmpPath, filePath);
  } catch (err) {
    if (handle) {
      try {
        await handle.close();
      } catch {
        // Ignore close error while unwinding.
      }
    }
    try {
      await fs.unlink(tmpPath);
    } catch {
      // Ignore cleanup error if temp file was not created.
    }
    throw err;
  }
}

/**
 * Atomically write a JSON document with a trailing newline.
 */
export async function writeJsonAtomic(filePath, value, { mode = 0o644, pretty = true } = {}) {
  const serialized = `${JSON.stringify(value, null, pretty ? 2 : 0)}\n`;
  await writeTextAtomic(filePath, serialized, { mode });
}

/**
 * Strictly read and parse a JSON file.
 *
 * Returns a discriminated union so callers never confuse missing files with
 * unreadable or corrupted JSON:
 * - { status: "ok", value }
 * - { status: "missing" }
 * - { status: "error", code: "IO_ERROR" | "PARSE_ERROR", error }
 */
export async function readJsonStrict(filePath) {
  let raw;
  try {
    raw = await fs.readFile(filePath, "utf8");
  } catch (error) {
    if (error && error.code === "ENOENT") {
      return { status: "missing" };
    }
    return { status: "error", code: "IO_ERROR", error };
  }

  try {
    const value = JSON.parse(raw);
    return { status: "ok", value };
  } catch (error) {
    return { status: "error", code: "PARSE_ERROR", error };
  }
}

/**
 * True when a failed exclusive open means another process holds (or is in the
 * middle of deleting) the lock file, so the caller should keep waiting.
 *
 * POSIX reports plain contention as EEXIST. Windows additionally reports a
 * pending-delete or sharing-violation window as EPERM or EBUSY (Bun surfaces
 * the same condition as EPERM), so those codes are contention only there; a
 * persistent permission failure still has to surface as a hard error.
 */
export function isLockContention(err, platform = process.platform) {
  const code = err?.code;
  if (code === "EEXIST") {
    return true;
  }
  return platform === "win32" && (code === "EPERM" || code === "EBUSY");
}

function lockTimeoutError(lockPath) {
  const err = new Error(`Timed out waiting for lock ${lockPath}`);
  err.code = "LOCK_TIMEOUT";
  return err;
}

/**
 * Acquire the exclusive lock file, retrying contention until the deadline.
 *
 * Only the exclusive `open` is treated as contention: once the open succeeds,
 * an initialization failure (metadata write or close) is propagated and the
 * half-written lock is removed, so a genuine error is never masked by
 * retrying our own lock. Every retry path — missing lock, stale lock, failed
 * stale cleanup — re-checks the deadline, so a permanently inaccessible path
 * cannot loop past `timeoutMs`.
 */
export async function acquireLockFile(
  lockPath,
  {
    timeoutMs = 15000,
    staleMs = 60000,
    pollMs = 20,
    platform = process.platform,
    now = Date.now,
    open = fs.open,
    stat = fs.stat,
    unlink = fs.unlink,
    sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  } = {},
) {
  await ensureDir(path.dirname(lockPath), 0o700);
  const deadline = now() + timeoutMs;

  while (true) {
    let handle;
    try {
      handle = await open(lockPath, "wx", 0o600);
    } catch (err) {
      if (!isLockContention(err, platform)) {
        throw err;
      }

      try {
        const info = await stat(lockPath);
        if (now() - info.mtimeMs > staleMs) {
          await unlink(lockPath).catch(() => {});
        }
      } catch {
        // A missing lock means the holder just released it; the deadline
        // below still bounds the retry either way.
      }

      // One clock reading for both the expiry check and the wait cap: two
      // readings could pass the check and then pass a nonpositive delay.
      const remainingMs = deadline - now();
      if (remainingMs <= 0) {
        throw lockTimeoutError(lockPath);
      }
      await sleep(Math.min(pollMs, remainingMs));
      continue;
    }

    try {
      await handle.writeFile(
        JSON.stringify({ pid: process.pid, acquiredAt: new Date().toISOString() }),
        "utf8",
      );
      await handle.close();
    } catch (err) {
      await handle.close().catch(() => {});
      await unlink(lockPath).catch(() => {});
      throw err;
    }
    return;
  }
}

/**
 * Run `fn` under a cooperative cross-process lockfile so ledger and state
 * mutations from concurrent hosts, hooks, and refreshes are serialized.
 */
export async function withFileLock(lockPath, fn, options = {}) {
  await acquireLockFile(lockPath, options);
  try {
    return await fn();
  } finally {
    await fs.unlink(lockPath).catch(() => {});
  }
}

/**
 * Recursively canonicalize JSON values with lexicographically sorted object keys,
 * preserving reserved own keys such as "__proto__" without prototype mutation.
 */
function canonicalizeValue(value) {
  if (Array.isArray(value)) {
    return value.map(canonicalizeValue);
  }
  if (value !== null && typeof value === "object") {
    const sorted = Object.create(null);
    for (const key of Object.keys(value).sort()) {
      const next = value[key];
      if (next !== undefined) {
        Object.defineProperty(sorted, key, {
          value: canonicalizeValue(next),
          enumerable: true,
          configurable: true,
          writable: true,
        });
      }
    }
    return sorted;
  }
  return value;
}

/**
 * Produce deterministic JSON string output independent of object key order.
 */
export function canonicalJson(value) {
  return JSON.stringify(canonicalizeValue(value));
}

/**
 * Compute lowercase hex SHA-256 over a UTF-8 string or Buffer.
 */
export function sha256Hex(input) {
  return crypto.createHash("sha256").update(input, "utf8").digest("hex");
}

/**
 * Compute deterministic lowercase hex SHA-256 over canonical JSON.
 */
export function sha256CanonicalJson(value) {
  return sha256Hex(canonicalJson(value));
}
