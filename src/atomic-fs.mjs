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
 * Recursively canonicalize JSON values with lexicographically sorted object keys.
 */
function canonicalizeValue(value) {
  if (Array.isArray(value)) {
    return value.map(canonicalizeValue);
  }
  if (value !== null && typeof value === "object") {
    const sorted = {};
    for (const key of Object.keys(value).sort()) {
      const next = value[key];
      if (next !== undefined) {
        sorted[key] = canonicalizeValue(next);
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
