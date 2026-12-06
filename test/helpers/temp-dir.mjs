import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export async function makeTempDir(prefix) {
  // The host temp path can contain /var on macOS or a short name on Windows.
  const parent = await fs.realpath(os.tmpdir());
  return fs.mkdtemp(path.join(parent, prefix));
}
