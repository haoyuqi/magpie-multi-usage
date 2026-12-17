import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

function ignoreError() {}

function returnNull() {
  return null;
}

async function safeCloseHandle(handle) {
  if (handle) {
    await handle.close().catch(ignoreError);
  }
}

function formatOctalMode(mode) {
  return `0${(mode & 0o7777).toString(8).padStart(3, "0")}`;
}

function createInsecurePathError(targetPath, cause, details = null) {
  const err = new Error(`Unsafe or symlinked path rejected: ${targetPath}`, cause ? { cause } : undefined);
  err.code = "INSECURE_PATH";
  err.failedPath = targetPath;
  if (details?.reason) {
    err.reason = details.reason;
  }
  if (details?.mode !== undefined) {
    err.mode = details.mode;
  }
  return err;
}

/**
 * Verify every existing ancestor from the filesystem root down to targetPath
 * is non-symlinked and non-replaceable by untrusted principals.
 *
 * POSIX relies on ancestor ownership/mode verification (plus root sticky dir
 * followed by a 0700 self-owned child) because Node's fs module does not expose
 * directory-fd openat/unlinkat syscalls.
 */
export async function verifyTrustedAncestors(
  targetPath,
  {
    platform = process.platform,
    getuid = process.getuid,
    lstatImpl = fs.lstat,
    realpathImpl = fs.realpath,
    requirePrivateLeaf = false,
  } = {},
) {
  const resolved = path.resolve(targetPath);
  const parsed = path.parse(resolved);
  const segments = resolved.slice(parsed.root.length).split(path.sep).filter(Boolean);
  const prefixes = [parsed.root];
  for (const segment of segments) {
    prefixes.push(path.join(prefixes[prefixes.length - 1], segment));
  }

  let deepestExisting = parsed.root;
  let prevStickyRoot = false;
  let inPrivateSubtree = false;

  for (let i = 0; i < prefixes.length; i += 1) {
    const current = prefixes[i];
    let st;
    try {
      st = await lstatImpl(current);
    } catch (err) {
      if (err?.code === "ENOENT") {
        break;
      }
      throw createInsecurePathError(current, err, { reason: "STAT_ERROR" });
    }

    if (st.isSymbolicLink()) {
      throw createInsecurePathError(current, undefined, { reason: "SYMLINK" });
    }
    if (!st.isDirectory()) {
      throw createInsecurePathError(current, undefined, { reason: "NOT_A_DIRECTORY" });
    }

    if (platform !== "win32") {
      if (typeof getuid !== "function") {
        throw createInsecurePathError(current, undefined, { reason: "UID_UNAVAILABLE" });
      }
      const selfUid = getuid();
      const mode = st.mode & 0o7777;
      const octalMode = formatOctalMode(mode);
      const isStickyRoot = st.uid === 0 && (mode & 0o1000) !== 0 && (mode & 0o022) !== 0;
      const isPrivateSelf = st.uid === selfUid && (mode & 0o077) === 0;
      const isTrustedOwner = (st.uid === 0 || st.uid === selfUid) && (mode & 0o022) === 0;

      if (prevStickyRoot && !isPrivateSelf) {
        throw createInsecurePathError(current, undefined, { reason: "STICKY_CHILD_NOT_PRIVATE", mode: octalMode });
      }
      if (inPrivateSubtree) {
        if (st.uid !== selfUid) {
          throw createInsecurePathError(current, undefined, { reason: "UNEXPECTED_OWNER", mode: octalMode });
        }
      } else if (!isTrustedOwner && !isStickyRoot) {
        const reason = st.uid !== 0 && st.uid !== selfUid
          ? "UNEXPECTED_OWNER"
          : (mode & 0o002) !== 0
            ? "WORLD_WRITABLE_ANCESTOR"
            : "GROUP_WRITABLE_ANCESTOR";
        throw createInsecurePathError(current, undefined, { reason, mode: octalMode });
      }
      if (requirePrivateLeaf && i === prefixes.length - 1 && !isPrivateSelf) {
        throw createInsecurePathError(current, undefined, { reason: "LEAF_NOT_PRIVATE", mode: octalMode });
      }
      inPrivateSubtree = inPrivateSubtree || isPrivateSelf;
      prevStickyRoot = isStickyRoot;
    }

    deepestExisting = current;
  }

  const canonicalDeepest = await realpathImpl(deepestExisting);
  const matchesCanonical = platform === "win32"
    ? canonicalDeepest.toLowerCase() === deepestExisting.toLowerCase()
    : canonicalDeepest === deepestExisting;
  if (!matchesCanonical) {
    throw createInsecurePathError(deepestExisting, undefined, { reason: "CANONICAL_MISMATCH" });
  }

  const rel = path.relative(deepestExisting, resolved);
  return {
    canonicalPath: rel ? path.join(canonicalDeepest, rel) : canonicalDeepest,
    deepestExisting,
    exists: deepestExisting === resolved,
  };
}

/**
 * Open a regular singly-linked file without following symlinks or blocking on
 * special files (FIFOs), verify ownership and permissions on the opened handle,
 * and return `{ handle, stat }`. Never passes O_TRUNC.
 */
export async function openVerifiedFileHandle(
  filePath,
  {
    platform = process.platform,
    getuid = process.getuid,
    allowRootOwner = false,
    requirePrivateMode = false,
    mode = "r",
    openImpl = fs.open,
    lstatImpl = fs.lstat,
    constants = fs.constants,
  } = {},
) {
  let flags = mode;
  let selfUid = null;
  if (platform !== "win32") {
    if (typeof getuid !== "function" || !constants?.O_NOFOLLOW || !constants?.O_NONBLOCK) {
      throw createInsecurePathError(filePath);
    }
    selfUid = getuid();
    const baseFlag = mode === "r+"
      ? constants.O_RDWR
      : mode === "a"
        ? (constants.O_WRONLY | constants.O_APPEND)
        : constants.O_RDONLY;
    flags = baseFlag | constants.O_NOFOLLOW | constants.O_NONBLOCK;
  }

  let handle;
  try {
    handle = await openImpl(filePath, flags);
  } catch (err) {
    if (err?.code === "ELOOP" || err?.code === "ENXIO") {
      throw createInsecurePathError(filePath, err);
    }
    throw err;
  }

  try {
    const st = await handle.stat();
    if (!st.isFile() || st.nlink !== 1) {
      throw createInsecurePathError(filePath);
    }
    if (platform !== "win32") {
      const ownerAllowed = st.uid === selfUid || (allowRootOwner && st.uid === 0);
      if (!ownerAllowed || (requirePrivateMode && (st.mode & 0o077) !== 0)) {
        throw createInsecurePathError(filePath);
      }
    }
    const lst = await lstatImpl(filePath);
    if (lst.isSymbolicLink() || lst.dev !== st.dev || lst.ino !== st.ino) {
      throw createInsecurePathError(filePath);
    }
    return { handle, stat: st };
  } catch (err) {
    await safeCloseHandle(handle);
    throw err;
  }
}

/**
 * Open a verified regular file read-only and return its UTF-8 contents.
 */
export async function openVerifiedRegularFile(filePath, options = {}) {
  const { handle } = await openVerifiedFileHandle(filePath, { ...options, mode: "r" });
  try {
    return await handle.readFile("utf8");
  } finally {
    await safeCloseHandle(handle);
  }
}

/**
 * Verify ancestors and read + parse JSON strictly through the verified handle.
 */
export async function readJsonVerified(filePath, options = {}) {
  let raw;
  try {
    if (!options.skipAncestorCheck) {
      await verifyTrustedAncestors(path.dirname(path.resolve(filePath)), options);
    }
    raw = await openVerifiedRegularFile(filePath, options);
  } catch (error) {
    if (error?.code === "ENOENT") {
      return { status: "missing" };
    }
    if (error?.code === "INSECURE_PATH") {
      return { status: "error", code: "INSECURE_PATH", error };
    }
    return { status: "error", code: "IO_ERROR", error };
  }

  try {
    const value = JSON.parse(raw);
    return options.includeRawSha256
      ? { status: "ok", value, rawSha256: sha256Hex(raw) }
      : { status: "ok", value };
  } catch (error) {
    return { status: "error", code: "PARSE_ERROR", error };
  }
}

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

async function walkAndRemoveDir(currentDir) {
  const entries = await fs.readdir(currentDir, { withFileTypes: true });
  for (const entry of entries) {
    const entryPath = path.join(currentDir, entry.name);
    if (entry.isSymbolicLink()) {
      throw createInsecurePathError(entryPath);
    }
    if (entry.isDirectory()) {
      await walkAndRemoveDir(entryPath);
    } else {
      await fs.unlink(entryPath);
    }
  }
  await fs.rmdir(currentDir);
}

/**
 * Safely remove a directory strictly contained within rootDir without
 * following symlinks or accepting untrusted ancestor directories.
 */
export async function removeDirSafe(rootDir, targetDir, options = {}) {
  const resolvedRoot = path.resolve(rootDir);
  const resolvedTarget = assertContainedPath(resolvedRoot, targetDir);
  if (resolvedTarget === resolvedRoot) {
    throw createInsecurePathError(resolvedTarget);
  }

  let targetStat;
  try {
    targetStat = await fs.lstat(resolvedTarget);
  } catch (err) {
    if (err?.code === "ENOENT") {
      return { removed: false };
    }
    throw err;
  }
  if (targetStat.isSymbolicLink() || !targetStat.isDirectory()) {
    throw createInsecurePathError(resolvedTarget);
  }

  await verifyTrustedAncestors(resolvedTarget, options);
  await walkAndRemoveDir(resolvedTarget);
  return { removed: true };
}

/**
 * Atomically write UTF-8 text via a unique sibling temp file and rename.
 */
export async function writeTextAtomic(filePath, content, { mode = 0o644, platform = process.platform } = {}) {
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

    if (platform !== "win32") {
      await fs.chmod(tmpPath, mode);
    }

    for (let waitMs = 20; ; waitMs *= 2) {
      try {
        await fs.rename(tmpPath, filePath);
        break;
      } catch (error) {
        const transient = error?.code === "EPERM" || error?.code === "EBUSY" || error?.code === "EACCES";
        if (platform !== "win32" || !transient || waitMs > 320) {
          throw error;
        }
        await delay(waitMs);
      }
    }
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

function isPidDead(pid, killImpl = process.kill) {
  try {
    killImpl(pid, 0);
    return false;
  } catch (err) {
    return err?.code === "ESRCH";
  }
}

function parseLockMetadata(rawText) {
  try {
    const parsed = JSON.parse(rawText);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    const acquiredAt = typeof parsed.acquiredAt === "number"
      ? parsed.acquiredAt
      : Date.parse(parsed.acquiredAt);
    const legacy = !Object.hasOwn(parsed, "nonce") && typeof parsed.acquiredAt === "string";
    if (
      !Number.isInteger(parsed.pid)
      || parsed.pid <= 0
      || (!legacy && (typeof parsed.nonce !== "string" || !parsed.nonce))
      || !Number.isFinite(acquiredAt)
    ) {
      return null;
    }
    return { pid: parsed.pid, nonce: legacy ? null : parsed.nonce, acquiredAt };
  } catch {
    return null;
  }
}

async function readLockHandleNonBlocking(lockPath, { platform, openImpl = fs.open, constants = fs.constants } = {}) {
  const flags = platform !== "win32" && constants?.O_NOFOLLOW && constants?.O_NONBLOCK
    ? constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
    : "r";
  const handle = await openImpl(lockPath, flags);
  try {
    const st = await handle.stat();
    if (!st.isFile()) {
      return { valid: false, st, meta: null };
    }
    if (st.nlink === 2) {
      const raw = await handle.readFile("utf8");
      const meta = parseLockMetadata(raw);
      if (!meta?.nonce) {
        return { valid: false, st, meta: null };
      }
      const matchedTmp = `${lockPath}.tmp.${meta.pid}.${meta.nonce}`;
      const tmpStat = await fs.lstat(matchedTmp).catch(returnNull);
      if (!tmpStat || tmpStat.dev !== st.dev || tmpStat.ino !== st.ino) {
        return { valid: false, st, meta: null };
      }
      return { valid: true, st, meta, leftoverTmp: matchedTmp };
    }
    if (st.nlink !== 1) {
      return { valid: false, st, meta: null };
    }
    const raw = await handle.readFile("utf8");
    const meta = parseLockMetadata(raw);
    return { valid: Boolean(meta), st, meta, leftoverTmp: null };
  } finally {
    await safeCloseHandle(handle);
  }
}

async function tryReclaimDeadRealLock(lockPath, { now, staleMs, platform, killImpl }) {
  const inspect = await readLockHandleNonBlocking(lockPath, { platform }).catch(returnNull);
  if (!inspect || !inspect.valid || !inspect.meta) {
    return;
  }
  const { meta, st, leftoverTmp } = inspect;
  if (now() - meta.acquiredAt <= staleMs || !isPidDead(meta.pid, killImpl)) {
    return;
  }

  const reclaimPath = `${lockPath}.reclaim.${meta.nonce ?? "legacy"}`;
  let reclaimHandle;
  try {
    reclaimHandle = await fs.open(reclaimPath, "wx", 0o600);
    await reclaimHandle.writeFile(
      JSON.stringify({ pid: process.pid, targetNonce: meta.nonce, acquiredAt: now() }),
      "utf8",
    );
    await reclaimHandle.close();
    reclaimHandle = null;
  } catch {
    await safeCloseHandle(reclaimHandle);
    return;
  }

  try {
    const recheck = await readLockHandleNonBlocking(lockPath, { platform }).catch(returnNull);
    if (
      recheck
      && recheck.valid
      && recheck.st.dev === st.dev
      && recheck.st.ino === st.ino
      && recheck.meta?.nonce === meta.nonce
      && recheck.meta.pid === meta.pid
      && recheck.meta.acquiredAt === meta.acquiredAt
    ) {
      if (leftoverTmp) {
        await fs.unlink(leftoverTmp).catch(ignoreError);
      }
      await fs.unlink(lockPath).catch(ignoreError);
    }
  } finally {
    await fs.unlink(reclaimPath).catch(ignoreError);
  }
}

async function releaseOwnedLock(lockPath, owner, { platform, unlink = fs.unlink } = {}) {
  if (!owner || typeof owner.nonce !== "string") {
    await unlink(lockPath).catch(ignoreError);
    return;
  }
  let verified = false;
  try {
    const current = await readLockHandleNonBlocking(lockPath, { platform });
    if (
      current.valid
      && current.meta?.pid === owner.pid
      && current.meta?.nonce === owner.nonce
      && (owner.dev === undefined || (current.st.dev === owner.dev && current.st.ino === owner.ino))
    ) {
      verified = true;
    }
  } catch {
    // Missing or unreadable lock means we must not unlink another owner's file.
  }
  if (verified) {
    await unlink(lockPath).catch(ignoreError);
  }
}

async function acquireCustomMockLock(
  lockPath,
  { deadline, staleMs, pollMs, platform, now, open, stat, unlink, sleep },
) {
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
          await unlink(lockPath).catch(ignoreError);
        }
      } catch {
        // Missing lock disappears between contention and stat.
      }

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
      await safeCloseHandle(handle);
      await unlink(lockPath).catch(ignoreError);
      throw err;
    }
    return null;
  }
}

/**
 * Acquire the exclusive lock file, retrying contention until the deadline.
 *
 * When using real OS primitives, publishes `{ pid, nonce, acquiredAt }`
 * atomically via a private temp file + hardlink (falling back to exclusive open
 * where hardlinks are unsupported), verifies ownership before release, and
 * reclaims confirmed-dead stale locks via a nonce-scoped claim without ever
 * breaking ambiguous or live locks by age alone.
 */
/**
 * Atomically create a private file using O_CREAT | O_EXCL (plus O_NOFOLLOW |
 * O_NONBLOCK on POSIX) without ever following symlinks or blocking on FIFOs.
 */
export async function createExclusiveWithPayload(targetPath, payload, mode = 0o600, { platform = process.platform } = {}) {
  const flags = platform !== "win32" && fs.constants?.O_NOFOLLOW && fs.constants?.O_NONBLOCK
    ? (fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
    : "wx";
  let handle;
  try {
    handle = await fs.open(targetPath, flags, mode);
    await handle.writeFile(payload, "utf8");
    const st = await handle.stat();
    await handle.close();
    handle = null;
    return st;
  } catch (err) {
    if (handle) {
      await safeCloseHandle(handle);
      await fs.unlink(targetPath).catch(ignoreError);
    }
    throw err;
  }
}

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
    link = fs.link,
    kill = process.kill,
    sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  } = {},
) {
  await ensureDir(path.dirname(lockPath), 0o700);
  const deadline = now() + timeoutMs;

  if (open !== fs.open) {
    return acquireCustomMockLock(lockPath, {
      deadline,
      staleMs,
      pollMs,
      platform,
      now,
      open,
      stat,
      unlink,
      sleep,
    });
  }

  while (true) {
    const nonce = crypto.randomBytes(16).toString("hex");
    const acquiredAt = now();
    const payload = JSON.stringify({ pid: process.pid, nonce, acquiredAt });
    const tmpPath = `${lockPath}.tmp.${process.pid}.${nonce}`;

    const tmpStat = await createExclusiveWithPayload(tmpPath, payload);
    try {
      await link(tmpPath, lockPath);
      await fs.unlink(tmpPath).catch(ignoreError);
      return { pid: process.pid, nonce, dev: tmpStat.dev, ino: tmpStat.ino };
    } catch (linkErr) {
      await fs.unlink(tmpPath).catch(ignoreError);
      if (linkErr?.code === "EXDEV" || linkErr?.code === "EPERM" || linkErr?.code === "ENOTSUP") {
        try {
          const directStat = await createExclusiveWithPayload(lockPath, payload);
          return { pid: process.pid, nonce, dev: directStat.dev, ino: directStat.ino };
        } catch (directErr) {
          if (!isLockContention(directErr, platform)) {
            throw directErr;
          }
        }
      } else if (!isLockContention(linkErr, platform)) {
        throw linkErr;
      }
    }

    await tryReclaimDeadRealLock(lockPath, { now, staleMs, platform, killImpl: kill });

    const remainingMs = deadline - now();
    if (remainingMs <= 0) {
      throw lockTimeoutError(lockPath);
    }
    await sleep(Math.min(pollMs, remainingMs));
  }
}

/**
 * Run `fn` under a cooperative cross-process lockfile so ledger and state
 * mutations from concurrent hosts, hooks, and refreshes are serialized.
 */
export async function withFileLock(lockPath, fn, options = {}) {
  const owner = await acquireLockFile(lockPath, options);
  try {
    return await fn();
  } finally {
    await releaseOwnedLock(lockPath, owner, options);
  }
}

const SAFE_JSON_KEY_RE = /^[A-Za-z0-9_./-]+$/;

function serializeCanonical(value) {
  if (value === null) {
    return "null";
  }
  const type = typeof value;
  if (type === "number") {
    return Number.isFinite(value) ? String(value) : "null";
  }
  if (type === "boolean") {
    return value ? "true" : "false";
  }
  if (type !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    const parts = new Array(value.length);
    for (let i = 0; i < value.length; i += 1) {
      parts[i] = serializeCanonical(value[i]) ?? "null";
    }
    return `[${parts.join(",")}]`;
  }
  const keys = Object.keys(value);
  for (let i = 1; i < keys.length; i += 1) {
    if (keys[i - 1] > keys[i]) {
      keys.sort();
      break;
    }
  }
  const parts = [];
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i];
    const encoded = serializeCanonical(value[key]);
    if (encoded !== undefined) {
      const encodedKey = SAFE_JSON_KEY_RE.test(key) ? `"${key}"` : JSON.stringify(key);
      parts.push(`${encodedKey}:${encoded}`);
    }
  }
  return `{${parts.join(",")}}`;
}

/**
 * Produce deterministic JSON string output independent of object key order,
 * preserving reserved own keys such as "__proto__".
 */
export function canonicalJson(value) {
  return serializeCanonical(value);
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
