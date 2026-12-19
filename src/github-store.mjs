import {
  computeMonthContentHash,
  computeMonthHoursHash,
  isValidCalendarDay,
  isValidCalendarMonth,
  isValidUtcHourKey,
  SCHEMA_VERSION,
} from "./aggregator.mjs";
import { DEFAULT_GITHUB_API_BASE_URL, normalizeBranch, normalizePrefix, normalizeRepo } from "./config.mjs";
import { DEVICE_ID_PATTERN } from "./magpie-client.mjs";
import { PLUGIN_VERSION } from "./version.mjs";

const DAY_NUMERIC_FIELDS = [
  "calls",
  "errors",
  "excludedForwarded",
  "input",
  "output",
  "cacheRead",
  "cacheWrite",
  "cost",
];

export class GitHubStoreError extends Error {
  constructor(code, message, { status = null, stage = null, cause } = {}) {
    super(status === 503 && stage ? `[${stage}] ${message}` : message, cause ? { cause } : undefined);
    this.name = "GitHubStoreError";
    this.code = code;
    this.status = status;
    this.stage = stage;
  }
}

const COMMIT_SHA_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const BLOB_UPLOAD_CONCURRENCY = 4;

async function mapWithConcurrency(items, concurrency, worker) {
  const results = new Array(items.length);
  let cursor = 0;

  async function next() {
    while (cursor < items.length) {
      const index = cursor;
      cursor += 1;
      results[index] = await worker(items[index], index);
    }
  }

  const runners = Array.from({ length: Math.min(concurrency, items.length) }, () => next());
  await Promise.all(runners);
  return results;
}

/**
 * A full Git object SHA that can pin Contents API reads to one commit.
 */
export function isGitCommitSha(value) {
  return typeof value === "string" && COMMIT_SHA_PATTERN.test(value);
}

function encodeRepoPath(relativePath) {
  return relativePath
    .split("/")
    .filter(Boolean)
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}

function decodeBase64Json(base64Content, label, stage) {
  if (typeof base64Content !== "string") {
    throw new GitHubStoreError("GITHUB_INVALID_PAYLOAD", `${label} is missing base64 content.`, { stage });
  }
  const normalized = base64Content.replace(/\s+/g, "");
  let text;
  try {
    text = Buffer.from(normalized, "base64").toString("utf8");
  } catch (error) {
    throw new GitHubStoreError("GITHUB_INVALID_PAYLOAD", `${label} contains invalid base64.`, {
      stage,
      cause: error,
    });
  }
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new GitHubStoreError("GITHUB_INVALID_PAYLOAD", `${label} contains invalid JSON.`, {
      stage,
      cause: error,
    });
  }
}

function isNonNegativeFinite(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function validateBreakdownMap(map, label) {
  if (map === undefined) {
    return;
  }
  if (map === null || typeof map !== "object" || Array.isArray(map)) {
    throw new GitHubStoreError("GITHUB_INVALID_PAYLOAD", `${label} must be an object.`, { stage: "fetch_month" });
  }
  for (const key of Object.keys(map)) {
    const bucket = map[key];
    if (bucket === null || typeof bucket !== "object" || Array.isArray(bucket)) {
      throw new GitHubStoreError("GITHUB_INVALID_PAYLOAD", `${label}.${key} must be an object.`, {
        stage: "fetch_month",
      });
    }
    for (const field of ["calls", "errors", "input", "output", "cacheRead", "cacheWrite", "cost"]) {
      if (bucket[field] !== undefined && !isNonNegativeFinite(bucket[field])) {
        throw new GitHubStoreError(
          "GITHUB_INVALID_PAYLOAD",
          `${label}.${key}.${field} must be a non-negative finite number.`,
          { stage: "fetch_month" },
        );
      }
    }
  }
}

export function validateRemoteManifest(manifest, expectedDeviceId) {
  if (manifest === null || typeof manifest !== "object" || Array.isArray(manifest)) {
    throw new GitHubStoreError("GITHUB_INVALID_PAYLOAD", "Remote manifest must be a JSON object.", {
      stage: "fetch_manifest",
    });
  }
  if (manifest.schemaVersion !== SCHEMA_VERSION) {
    throw new GitHubStoreError(
      "GITHUB_UNSUPPORTED_SCHEMA",
      `Unsupported remote manifest schemaVersion: ${String(manifest.schemaVersion)}.`,
      { stage: "fetch_manifest" },
    );
  }
  if (manifest.deviceId !== expectedDeviceId) {
    throw new GitHubStoreError(
      "GITHUB_DEVICE_MISMATCH",
      `Remote manifest deviceId (${String(manifest.deviceId)}) does not match directory (${expectedDeviceId}).`,
      { stage: "fetch_manifest" },
    );
  }
  if (manifest.displayName !== undefined && typeof manifest.displayName !== "string") {
    throw new GitHubStoreError("GITHUB_INVALID_PAYLOAD", "Remote manifest displayName must be a string.", {
      stage: "fetch_manifest",
    });
  }
  if (manifest.months === null || typeof manifest.months !== "object" || Array.isArray(manifest.months)) {
    throw new GitHubStoreError("GITHUB_INVALID_PAYLOAD", "Remote manifest months must be an object.", {
      stage: "fetch_manifest",
    });
  }
  for (const monthKey of Object.keys(manifest.months)) {
    const entry = manifest.months[monthKey];
    if (!isValidCalendarMonth(monthKey)) {
      throw new GitHubStoreError("GITHUB_INVALID_PAYLOAD", `Invalid month key in manifest: ${monthKey}.`, {
        stage: "fetch_manifest",
      });
    }
    if (
      entry === null ||
      typeof entry !== "object" ||
      typeof entry.sha256 !== "string" ||
      !/^[0-9a-f]{64}$/.test(entry.sha256)
    ) {
      throw new GitHubStoreError("GITHUB_INVALID_PAYLOAD", `Invalid month metadata for ${monthKey}.`, {
        stage: "fetch_manifest",
      });
    }
    if (
      entry.hoursSha256 !== undefined &&
      (typeof entry.hoursSha256 !== "string" || !/^[0-9a-f]{64}$/.test(entry.hoursSha256))
    ) {
      throw new GitHubStoreError("GITHUB_INVALID_PAYLOAD", `Invalid month hoursSha256 metadata for ${monthKey}.`, {
        stage: "fetch_manifest",
      });
    }
  }
  return manifest;
}

function validateUsageBucket(bucket, label) {
  if (bucket === null || typeof bucket !== "object" || Array.isArray(bucket)) {
    throw new GitHubStoreError("GITHUB_INVALID_PAYLOAD", `Invalid bucket at ${label}.`, {
      stage: "fetch_month",
    });
  }
  for (const field of DAY_NUMERIC_FIELDS) {
    if (bucket[field] !== undefined && !isNonNegativeFinite(bucket[field])) {
      throw new GitHubStoreError(
        "GITHUB_INVALID_PAYLOAD",
        `Invalid numeric value at ${label}.${field}.`,
        { stage: "fetch_month" },
      );
    }
  }
  validateBreakdownMap(bucket.byModel, `${label}.byModel`);
  validateBreakdownMap(bucket.byAgent, `${label}.byAgent`);
  validateBreakdownMap(bucket.byProvider, `${label}.byProvider`);
}

export function validateRemoteMonthSnapshot(
  snapshot,
  expectedDeviceId,
  expectedMonth,
  expectedSha256 = "",
  expectedHoursSha256 = "",
) {
  if (snapshot === null || typeof snapshot !== "object" || Array.isArray(snapshot)) {
    throw new GitHubStoreError("GITHUB_INVALID_PAYLOAD", "Remote month snapshot must be a JSON object.", {
      stage: "fetch_month",
    });
  }
  if (snapshot.schemaVersion !== SCHEMA_VERSION) {
    throw new GitHubStoreError(
      "GITHUB_UNSUPPORTED_SCHEMA",
      `Unsupported remote snapshot schemaVersion: ${String(snapshot.schemaVersion)}.`,
      { stage: "fetch_month" },
    );
  }
  if (snapshot.deviceId !== expectedDeviceId) {
    throw new GitHubStoreError(
      "GITHUB_DEVICE_MISMATCH",
      `Remote snapshot deviceId (${String(snapshot.deviceId)}) does not match ${expectedDeviceId}.`,
      { stage: "fetch_month" },
    );
  }
  if (snapshot.month !== expectedMonth || !isValidCalendarMonth(snapshot.month)) {
    throw new GitHubStoreError(
      "GITHUB_MONTH_MISMATCH",
      `Remote snapshot month (${String(snapshot.month)}) does not match ${expectedMonth}.`,
      { stage: "fetch_month" },
    );
  }
  if (snapshot.days === null || typeof snapshot.days !== "object" || Array.isArray(snapshot.days)) {
    throw new GitHubStoreError("GITHUB_INVALID_PAYLOAD", "Remote snapshot days must be an object.", {
      stage: "fetch_month",
    });
  }
  for (const dayKey of Object.keys(snapshot.days)) {
    if (!isValidCalendarDay(dayKey) || dayKey.slice(0, 7) !== expectedMonth) {
      throw new GitHubStoreError("GITHUB_INVALID_PAYLOAD", `Invalid day key in snapshot: ${dayKey}.`, {
        stage: "fetch_month",
      });
    }
    validateUsageBucket(snapshot.days[dayKey], `days.${dayKey}`);
  }

  if (snapshot.hours !== undefined) {
    if (snapshot.hours === null || typeof snapshot.hours !== "object" || Array.isArray(snapshot.hours)) {
      throw new GitHubStoreError("GITHUB_INVALID_PAYLOAD", "Remote snapshot hours must be an object.", {
        stage: "fetch_month",
      });
    }
    for (const hourKey of Object.keys(snapshot.hours)) {
      if (!isValidUtcHourKey(hourKey) || hourKey.slice(0, 7) !== expectedMonth) {
        throw new GitHubStoreError("GITHUB_INVALID_PAYLOAD", `Invalid hour key in snapshot: ${hourKey}.`, {
          stage: "fetch_month",
        });
      }
      validateUsageBucket(snapshot.hours[hourKey], `hours.${hourKey}`);
    }
  }

  if (expectedSha256) {
    const actualHash = computeMonthContentHash(snapshot);
    if (actualHash !== expectedSha256) {
      throw new GitHubStoreError(
        "GITHUB_HASH_MISMATCH",
        `Content hash mismatch for ${expectedDeviceId}/${expectedMonth}.json.`,
        { stage: "fetch_month" },
      );
    }
  }

  if (expectedHoursSha256) {
    const actualHoursHash = computeMonthHoursHash(snapshot);
    if (!actualHoursHash || actualHoursHash !== expectedHoursSha256) {
      throw new GitHubStoreError(
        "GITHUB_HASH_MISMATCH",
        `Hours hash mismatch for ${expectedDeviceId}/${expectedMonth}.json.`,
        { stage: "fetch_month" },
      );
    }
  }

  return snapshot;
}

function isEmptyRepoResponse(status, bodyText) {
  if (status !== 409 || !bodyText) {
    return false;
  }
  try {
    const parsed = JSON.parse(bodyText);
    return parsed?.message === "Git Repository is empty.";
  } catch {
    return false;
  }
}

function sanitizeGitHubErrorMessage(status, bodyText) {
  let detail = "";
  if (bodyText) {
    try {
      const parsed = JSON.parse(bodyText);
      if (typeof parsed?.message === "string") {
        detail = parsed.message.trim();
      }
    } catch {
      // Ignore non-JSON body.
    }
  }
  if (status === 401) {
    return "GitHub authentication failed (401). Check your Fine-grained PAT.";
  }
  if (status === 403) {
    return detail
      ? `GitHub access denied or rate limited (403): ${detail}`
      : "GitHub access denied or rate limited (403).";
  }
  if (status === 404) {
    return "GitHub repository or resource not found (404).";
  }
  if (status === 429) {
    return "GitHub API rate limit exceeded (429).";
  }
  return detail ? `GitHub API error (${status}): ${detail}` : `GitHub API error (${status}).`;
}

/**
 * Create a pluggable GitHub relay store for a single dedicated private repo.
 *
 * Uses Git Data API single-commit atomic publishing with compare-and-swap
 * (force: false) branch ref updates so multi-month publishes never leave
 * manifest/month hash mismatches, and re-verifies repo.private === true +
 * immutable repo ID immediately before every write/ref-update.
 */
export function createGitHubRelayStore({
  repo,
  branch = "",
  prefix = "devices",
  token,
  apiBaseUrl = DEFAULT_GITHUB_API_BASE_URL,
  fetchImpl = globalThis.fetch,
  timeoutMs = 15000,
  pluginVersion = PLUGIN_VERSION,
} = {}) {
  const normalizedRepo = normalizeRepo(repo);
  if (!normalizedRepo) {
    throw new GitHubStoreError("GITHUB_REPO_NOT_CONFIGURED", "GitHub repository is not configured.", {
      stage: "validate",
    });
  }
  if (typeof token !== "string" || !token.trim()) {
    throw new GitHubStoreError("GITHUB_TOKEN_MISSING", "GitHub token is not configured.", { stage: "validate" });
  }
  if (typeof fetchImpl !== "function") {
    throw new GitHubStoreError("MISSING_FETCH", "A fetch implementation is required.", { stage: "validate" });
  }

  const [owner, repoName] = normalizedRepo.split("/");
  const configuredBranch = normalizeBranch(branch);
  const normalizedPrefix = normalizePrefix(prefix);
  const cleanToken = token.trim();
  const baseUrl = apiBaseUrl.replace(/\/+$/, "");

  let verifiedRepoId = null;

  async function request(method, apiPath, { body, etag, stage } = {}) {
    const url = `${baseUrl}${apiPath}`;
    const headers = {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${cleanToken}`,
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": `magpie-multi-usage/${pluginVersion}`,
    };
    if (etag) {
      headers["If-None-Match"] = etag;
    }
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const response = await fetchImpl(url, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: controller.signal,
      });
      const responseText = response.status === 304 ? "" : await response.text();
      return {
        status: response.status,
        ok: response.ok,
        headers: response.headers,
        text: responseText,
      };
    } catch (error) {
      throw new GitHubStoreError(
        error?.name === "AbortError" ? "GITHUB_TIMEOUT" : "GITHUB_NETWORK_ERROR",
        error?.name === "AbortError"
          ? "GitHub API request timed out."
          : `GitHub API network error: ${error?.message || "request failed"}`,
        { stage },
      );
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Always verify repo.private === true and immutable repo ID directly against
   * GitHub metadata before reads and immediately before every write/ref update.
   */
  async function verifyPrivateRepo({ requirePush = false } = {}) {
    const res = await request("GET", `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repoName)}`, {
      stage: "verify_repo",
    });
    if (!res.ok) {
      throw new GitHubStoreError(
        res.status === 401 ? "GITHUB_AUTH_ERROR" : res.status === 404 ? "GITHUB_REPO_NOT_FOUND" : "GITHUB_HTTP_ERROR",
        sanitizeGitHubErrorMessage(res.status, res.text),
        { status: res.status, stage: "verify_repo" },
      );
    }

    let meta;
    try {
      meta = JSON.parse(res.text);
    } catch (error) {
      throw new GitHubStoreError("GITHUB_INVALID_PAYLOAD", "Repository metadata response was not valid JSON.", {
        stage: "verify_repo",
        cause: error,
      });
    }

    if (meta?.private !== true) {
      throw new GitHubStoreError(
        "PUBLIC_REPO_REFUSED",
        `Refusing to use public repository "${normalizedRepo}". Use a dedicated private GitHub repository.`,
        { status: 403, stage: "verify_repo" },
      );
    }

    const repoId = meta?.id !== undefined && meta?.id !== null ? String(meta.id) : normalizedRepo;
    if (verifiedRepoId !== null && verifiedRepoId !== repoId) {
      throw new GitHubStoreError(
        "GITHUB_REPO_IDENTITY_CHANGED",
        `Repository identity changed mid-session for "${normalizedRepo}".`,
        { status: 409, stage: "verify_repo" },
      );
    }
    verifiedRepoId = repoId;

    const defaultBranch = (typeof meta.default_branch === "string" && meta.default_branch.trim()) || "main";
    const resolvedBranch = configuredBranch || defaultBranch;
    const canPush = typeof meta?.permissions?.push === "boolean" ? meta.permissions.push : null;

    if (requirePush && canPush === false) {
      throw new GitHubStoreError(
        "GITHUB_READ_ONLY_TOKEN",
        "GitHub token does not have write permission for this repository.",
        { status: 403, stage: "verify_repo" },
      );
    }

    return {
      repo: normalizedRepo,
      repoId,
      private: true,
      branch: resolvedBranch,
      defaultBranch,
      prefix: normalizedPrefix,
      canPush,
    };
  }

  function assertOwnDevicePath(deviceId, relativePath) {
    if (!DEVICE_ID_PATTERN.test(deviceId)) {
      throw new GitHubStoreError("INVALID_DEVICE_ID", `Invalid deviceId: ${String(deviceId)}`, { stage: "validate" });
    }
    const allowedPrefix = `${normalizedPrefix}/${deviceId}/`;
    if (!relativePath.startsWith(allowedPrefix) || relativePath.includes("..")) {
      throw new GitHubStoreError("PATH_OUT_OF_SCOPE", `Refusing write outside ${allowedPrefix}.`, {
        stage: "validate",
      });
    }
  }

  function parseJsonResponseOrThrow(res, label, stage) {
    if (!res.ok) {
      throw new GitHubStoreError(
        res.status === 409 || res.status === 422 ? "GITHUB_CONFLICT" : res.status === 403 ? "GITHUB_FORBIDDEN" : "GITHUB_HTTP_ERROR",
        sanitizeGitHubErrorMessage(res.status, res.text),
        { status: res.status, stage },
      );
    }
    try {
      return JSON.parse(res.text);
    } catch (error) {
      throw new GitHubStoreError("GITHUB_INVALID_PAYLOAD", `Invalid JSON response for ${label}.`, {
        stage,
        cause: error,
      });
    }
  }

  async function requestJsonOrThrow(method, apiPath, { body, label, stage }) {
    const res = await request(method, apiPath, { body, stage });
    return parseJsonResponseOrThrow(res, label, stage);
  }

  async function initializeEmptyRepo(verified) {
    if (verified.branch !== verified.defaultBranch) {
      throw new GitHubStoreError(
        "BRANCH_NOT_FOUND",
        `Repository ${verified.repo} is empty; leave branch blank or use its default branch "${verified.defaultBranch}" for the first sync.`,
        { status: 409, stage: "init_repo" },
      );
    }
    const readmePath = `${normalizedPrefix}/README.md`;
    const note = "This folder holds magpie-multi-usage sanitized usage snapshots.\n";
    // Omitting `branch` lets GitHub Contents API create the default branch's initial commit.
    const initRes = await request(
      "PUT",
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repoName)}/contents/${encodeRepoPath(readmePath)}`,
      {
        stage: "init_repo",
        body: {
          message: "chore(usage): initialize relay repository",
          content: Buffer.from(note, "utf8").toString("base64"),
        },
      },
    );
    if (initRes.ok || initRes.status === 409 || initRes.status === 422) {
      return;
    }
    throw new GitHubStoreError(
      initRes.status === 403 ? "GITHUB_FORBIDDEN" : "GITHUB_HTTP_ERROR",
      sanitizeGitHubErrorMessage(initRes.status, initRes.text),
      { status: initRes.status, stage: "init_repo" },
    );
  }

  async function fetchBlobJson(sha, label) {
    const blob = await requestJsonOrThrow(
      "GET",
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repoName)}/git/blobs/${encodeURIComponent(sha)}`,
      { label, stage: "fetch_blob" },
    );
    return decodeBase64Json(blob?.content, label, "fetch_blob");
  }

  async function fetchTreeEntries(treeSha) {
    const payload = await requestJsonOrThrow(
      "GET",
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repoName)}/git/trees/${encodeURIComponent(treeSha)}`,
      { label: `tree ${treeSha}`, stage: "get_tree" },
    );
    if (payload?.truncated === true) {
      throw new GitHubStoreError(
        "GITHUB_TREE_TRUNCATED",
        "GitHub tree response was truncated; refusing authoritative cache pruning.",
        { stage: "get_tree" },
      );
    }
    if (payload?.truncated !== false || !Array.isArray(payload.tree)) {
      throw new GitHubStoreError("GITHUB_INVALID_PAYLOAD", "Git tree response was malformed.", { stage: "get_tree" });
    }
    return payload.tree;
  }

  /**
   * Pin Contents API reads to an explicit commit SHA (or any git ref) when the
   * caller supplies one; otherwise keep the branch-relative default.
   */
  function contentsRefSuffix(target, ref) {
    const resolvedRef = typeof ref === "string" && ref.trim() !== "" ? ref.trim() : target?.branch;
    return typeof resolvedRef === "string" && resolvedRef !== "" ? `?ref=${encodeURIComponent(resolvedRef)}` : "";
  }

  async function decodeContentsEnvelope(envelope, label, stage) {
    if (typeof envelope?.content === "string" && envelope.content.trim() !== "") {
      return decodeBase64Json(envelope.content, label, stage);
    }
    // GitHub Contents API omits inline content for files > 1 MB; fall back to Git Blobs API.
    if (typeof envelope?.sha === "string" && envelope.sha.trim() !== "") {
      return fetchBlobJson(envelope.sha, label);
    }
    throw new GitHubStoreError("GITHUB_INVALID_PAYLOAD", `${label} is missing content and blob SHA.`, { stage });
  }

  return {
    type: "github",
    repo: normalizedRepo,
    prefix: normalizedPrefix,

    verifyPrivateRepo,

    async testConnection() {
      const verified = await verifyPrivateRepo({ requirePush: false });
      const refRes = await request(
        "GET",
        `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repoName)}/git/ref/heads/${encodeRepoPath(verified.branch)}`,
        { stage: "get_ref" },
      );
      if (isEmptyRepoResponse(refRes.status, refRes.text)) {
        if (verified.branch !== verified.defaultBranch) {
          return {
            ok: false,
            code: "BRANCH_NOT_FOUND",
            error: `Repository ${verified.repo} is empty; leave branch blank or use its default branch "${verified.defaultBranch}" for the first sync.`,
            repo: verified.repo,
            repoId: verified.repoId,
            private: true,
            branch: verified.branch,
            branchExists: false,
            emptyRepo: true,
            canPush: verified.canPush,
          };
        }
        return {
          ok: true,
          repo: verified.repo,
          repoId: verified.repoId,
          private: true,
          branch: verified.branch,
          branchExists: false,
          emptyRepo: true,
          canPush: verified.canPush,
        };
      }
      if (refRes.status === 404) {
        return {
          ok: false,
          code: "BRANCH_NOT_FOUND",
          error: `Branch "${verified.branch}" does not exist yet in ${verified.repo}. Create the branch first or leave branch blank to use "${verified.defaultBranch}".`,
          repo: verified.repo,
          repoId: verified.repoId,
          private: true,
          branch: verified.branch,
          branchExists: false,
          emptyRepo: false,
          canPush: verified.canPush,
        };
      }
      if (!refRes.ok) {
        throw new GitHubStoreError(
          "GITHUB_HTTP_ERROR",
          sanitizeGitHubErrorMessage(refRes.status, refRes.text),
          { status: refRes.status, stage: "get_ref" },
        );
      }

      return {
        ok: true,
        repo: verified.repo,
        repoId: verified.repoId,
        private: true,
        branch: verified.branch,
        branchExists: true,
        emptyRepo: false,
        canPush: verified.canPush,
      };
    },

    /**
     * Atomic single-commit publish scoped strictly to <prefix>/<deviceId>/:
     * creates blobs for every changed month and manifest, builds a tree on the
     * current branch head, re-verifies repo.private === true, and advances the
     * branch ref with force: false (CAS), retrying once on fast-forward conflict.
     */
    async publishDevice({ deviceId, manifest, changedMonths = [], removedMonths = [], verified: preverified = null }) {
      const repoApiBase = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repoName)}`;
      const sortedMonths = [...changedMonths].sort((a, b) => a.month.localeCompare(b.month));
      const sortedRemoved = [...removedMonths].sort();

      // Validate all target paths before making any Git object calls.
      const filesToWrite = [];
      for (const item of sortedMonths) {
        if (!isValidCalendarMonth(item.month)) {
          throw new GitHubStoreError("INVALID_MONTH", `Invalid month key: ${item.month}`, { stage: "validate" });
        }
        const monthPath = `${normalizedPrefix}/${deviceId}/${item.month}.json`;
        assertOwnDevicePath(deviceId, monthPath);
        filesToWrite.push({
          month: item.month,
          path: monthPath,
          text: `${JSON.stringify(item.snapshot, null, 2)}\n`,
        });
      }

      const pathsToDelete = [];
      for (const month of sortedRemoved) {
        if (!isValidCalendarMonth(month)) {
          throw new GitHubStoreError("INVALID_MONTH", `Invalid removed month key: ${month}`, { stage: "validate" });
        }
        const monthPath = `${normalizedPrefix}/${deviceId}/${month}.json`;
        assertOwnDevicePath(deviceId, monthPath);
        pathsToDelete.push(monthPath);
      }

      const manifestPath = `${normalizedPrefix}/${deviceId}/manifest.json`;
      assertOwnDevicePath(deviceId, manifestPath);
      filesToWrite.push({
        month: null,
        path: manifestPath,
        text: `${JSON.stringify(manifest, null, 2)}\n`,
      });

      for (let attempt = 0; attempt < 2; attempt += 1) {
        // Reuse pre-verified repo metadata on attempt 0; CAS retries and the
        // pre-PATCH guard below always re-verify directly against GitHub.
        const verified = attempt === 0 && preverified ? preverified : await verifyPrivateRepo({ requirePush: true });
        const refPath = `${repoApiBase}/git/ref/heads/${encodeRepoPath(verified.branch)}`;
        let refRes = await request("GET", refPath, { stage: "get_ref" });
        if (isEmptyRepoResponse(refRes.status, refRes.text)) {
          await initializeEmptyRepo(verified);
          refRes = await request("GET", refPath, { stage: "get_ref" });
        }
        const refObj = parseJsonResponseOrThrow(refRes, `ref heads/${verified.branch}`, "get_ref");
        const headSha = refObj?.object?.sha;
        if (typeof headSha !== "string" || !headSha) {
          throw new GitHubStoreError("GITHUB_INVALID_PAYLOAD", "Branch reference response is missing head SHA.", {
            stage: "get_ref",
          });
        }

        const headCommit = await requestJsonOrThrow("GET", `${repoApiBase}/git/commits/${encodeURIComponent(headSha)}`, {
          label: `commit ${headSha}`,
          stage: "get_commit",
        });
        const baseTreeSha = headCommit?.tree?.sha;
        if (typeof baseTreeSha !== "string" || !baseTreeSha) {
          throw new GitHubStoreError("GITHUB_INVALID_PAYLOAD", "Head commit response is missing tree SHA.", {
            stage: "get_commit",
          });
        }

        const blobEntries = await mapWithConcurrency(filesToWrite, BLOB_UPLOAD_CONCURRENCY, async (file) => {
          const blob = await requestJsonOrThrow("POST", `${repoApiBase}/git/blobs`, {
            body: {
              content: Buffer.from(file.text, "utf8").toString("base64"),
              encoding: "base64",
            },
            label: `blob ${file.path}`,
            stage: "create_blob",
          });
          if (typeof blob?.sha !== "string" || !blob.sha) {
            throw new GitHubStoreError("GITHUB_INVALID_PAYLOAD", `Blob creation returned no SHA for ${file.path}.`, {
              stage: "create_blob",
            });
          }
          return {
            path: file.path,
            mode: "100644",
            type: "blob",
            sha: blob.sha,
          };
        });

        const treeEntries = [
          ...blobEntries,
          ...pathsToDelete.map((delPath) => ({
            path: delPath,
            mode: "100644",
            type: "blob",
            sha: null,
          })),
        ];

        const tree = await requestJsonOrThrow("POST", `${repoApiBase}/git/trees`, {
          body: {
            base_tree: baseTreeSha,
            tree: treeEntries,
          },
          label: "create git tree",
          stage: "create_tree",
        });

        const commit = await requestJsonOrThrow("POST", `${repoApiBase}/git/commits`, {
          body: {
            message: `chore(usage): publish ${deviceId} r${manifest.revision}`,
            tree: tree.sha,
            parents: [headSha],
          },
          label: "create git commit",
          stage: "create_commit",
        });

        // Re-verify private visibility and repo identity right before advancing the ref.
        await verifyPrivateRepo({ requirePush: true });

        const patchRes = await request("PATCH", `${repoApiBase}/git/refs/heads/${encodeRepoPath(verified.branch)}`, {
          stage: "update_ref",
          body: {
            sha: commit.sha,
            force: false,
          },
        });

        if (patchRes.ok) {
          return {
            repoId: verified.repoId,
            branch: verified.branch,
            commitSha: commit.sha,
            publishedMonths: sortedMonths.map((m) => m.month),
            removedMonths: sortedRemoved,
          };
        }

        if ((patchRes.status === 409 || patchRes.status === 422) && attempt === 0) {
          continue;
        }

        throw new GitHubStoreError(
          patchRes.status === 409 || patchRes.status === 422 ? "GITHUB_CONFLICT" : "GITHUB_HTTP_ERROR",
          sanitizeGitHubErrorMessage(patchRes.status, patchRes.text),
          { status: patchRes.status, stage: "update_ref" },
        );
      }

      throw new GitHubStoreError("GITHUB_CONFLICT", "Failed to advance branch ref due to concurrent writes.", {
        status: 422,
        stage: "update_ref",
      });
    },

    async listDeviceIds({ verified } = {}) {
      const target = verified || await verifyPrivateRepo({ requirePush: false });
      const res = await request(
        "GET",
        `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repoName)}/contents/${encodeRepoPath(normalizedPrefix)}?ref=${encodeURIComponent(target.branch)}`,
        { stage: "list_devices" },
      );
      if (res.status === 404) {
        return { deviceIds: [], target };
      }
      if (!res.ok) {
        throw new GitHubStoreError(
          res.status === 401 ? "GITHUB_AUTH_ERROR" : "GITHUB_HTTP_ERROR",
          sanitizeGitHubErrorMessage(res.status, res.text),
          { status: res.status, stage: "list_devices" },
        );
      }

      let entries;
      try {
        entries = JSON.parse(res.text);
      } catch (error) {
        throw new GitHubStoreError("GITHUB_INVALID_PAYLOAD", "Directory listing response was not valid JSON.", {
          stage: "list_devices",
          cause: error,
        });
      }
      if (!Array.isArray(entries)) {
        throw new GitHubStoreError(
          "GITHUB_INVALID_PREFIX_TARGET",
          `Configured prefix "${normalizedPrefix}" resolved to a file rather than a directory.`,
          { stage: "list_devices" },
        );
      }

      const deviceIds = entries
        .filter((entry) => entry && entry.type === "dir" && typeof entry.name === "string" && DEVICE_ID_PATTERN.test(entry.name))
        .map((entry) => entry.name)
        .sort();

      return { deviceIds, target };
    },

    /**
     * Authoritatively enumerate device directories under <prefix>/ by walking
     * ref -> commit -> prefix subtree without recursive tree truncation.
     */
    async listAuthoritativeDeviceIds({ verified, knownHeadCommitSha = null, refEtag = null } = {}) {
      const target = verified || await verifyPrivateRepo({ requirePush: false });
      const repoApiBase = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repoName)}`;
      const validKnownSha = isGitCommitSha(knownHeadCommitSha);
      const sendEtag = validKnownSha && typeof refEtag === "string" && refEtag ? refEtag : undefined;
      const refRes = await request("GET", `${repoApiBase}/git/ref/heads/${encodeRepoPath(target.branch)}`, {
        etag: sendEtag,
        stage: "get_ref",
      });
      if (refRes.status === 304 && validKnownSha) {
        return {
          authoritative: true,
          unchanged: true,
          emptyRepo: false,
          headCommitSha: knownHeadCommitSha,
          refEtag: refRes.headers?.get?.("etag") || refEtag || null,
          deviceIds: null,
          target,
        };
      }
      if (isEmptyRepoResponse(refRes.status, refRes.text)) {
        return {
          authoritative: false,
          unchanged: false,
          emptyRepo: true,
          headCommitSha: null,
          refEtag: null,
          deviceIds: [],
          target,
        };
      }
      if (refRes.status === 404) {
        throw new GitHubStoreError(
          "BRANCH_NOT_FOUND",
          `Branch "${target.branch}" does not exist in "${target.repo}".`,
          { status: 404, stage: "get_ref" },
        );
      }

      const refResponseEtag = refRes.headers?.get?.("etag") || null;
      const refPayload = parseJsonResponseOrThrow(refRes, "git ref", "get_ref");
      const headCommitSha = refPayload?.object?.sha;
      if (typeof headCommitSha !== "string" || !headCommitSha) {
        throw new GitHubStoreError("GITHUB_INVALID_PAYLOAD", "Branch reference response is missing head SHA.", {
          stage: "get_ref",
        });
      }

      if (validKnownSha && headCommitSha === knownHeadCommitSha) {
        return {
          authoritative: true,
          unchanged: true,
          emptyRepo: false,
          headCommitSha,
          refEtag: refResponseEtag,
          deviceIds: null,
          target,
        };
      }

      const commitPayload = await requestJsonOrThrow(
        "GET",
        `${repoApiBase}/git/commits/${encodeURIComponent(headCommitSha)}`,
        { label: `commit ${headCommitSha}`, stage: "get_commit" },
      );
      let treeSha = commitPayload?.tree?.sha;
      if (typeof treeSha !== "string" || !treeSha) {
        throw new GitHubStoreError("GITHUB_INVALID_PAYLOAD", "Head commit response is missing tree SHA.", {
          stage: "get_commit",
        });
      }

      const segments = normalizedPrefix.split("/").filter(Boolean);
      for (const segment of segments) {
        const entries = await fetchTreeEntries(treeSha);
        const match = entries.find((entry) => entry && entry.path === segment);
        if (!match) {
          return {
            authoritative: true,
            unchanged: false,
            emptyRepo: false,
            headCommitSha,
            refEtag: refResponseEtag,
            deviceIds: [],
            target,
          };
        }
        if (match.type !== "tree" || typeof match.sha !== "string" || !match.sha) {
          throw new GitHubStoreError(
            "GITHUB_INVALID_PREFIX_TARGET",
            `Configured prefix "${normalizedPrefix}" resolved to a file rather than a directory.`,
            { stage: "get_tree" },
          );
        }
        treeSha = match.sha;
      }

      const prefixEntries = await fetchTreeEntries(treeSha);
      const deviceIds = prefixEntries
        .filter((entry) => entry && entry.type === "tree" && typeof entry.path === "string" && DEVICE_ID_PATTERN.test(entry.path))
        .map((entry) => entry.path)
        .sort();

      return {
        authoritative: true,
        unchanged: false,
        emptyRepo: false,
        headCommitSha,
        refEtag: refResponseEtag,
        deviceIds,
        target,
      };
    },

    async fetchDeviceManifest(deviceId, { etag = null, verified, ref } = {}) {
      if (!DEVICE_ID_PATTERN.test(deviceId)) {
        throw new GitHubStoreError("INVALID_DEVICE_ID", `Invalid deviceId: ${String(deviceId)}`, {
          stage: "fetch_manifest",
        });
      }
      const target = verified || await verifyPrivateRepo({ requirePush: false });
      const manifestPath = `${normalizedPrefix}/${deviceId}/manifest.json`;
      const res = await request(
        "GET",
        `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repoName)}/contents/${encodeRepoPath(manifestPath)}${contentsRefSuffix(target, ref)}`,
        { etag, stage: "fetch_manifest" },
      );

      if (res.status === 304) {
        return { status: "not_modified", etag };
      }
      if (res.status === 404) {
        return { status: "missing" };
      }
      if (!res.ok) {
        throw new GitHubStoreError(
          res.status === 401 ? "GITHUB_AUTH_ERROR" : "GITHUB_HTTP_ERROR",
          sanitizeGitHubErrorMessage(res.status, res.text),
          { status: res.status, stage: "fetch_manifest" },
        );
      }

      let envelope;
      try {
        envelope = JSON.parse(res.text);
      } catch (error) {
        throw new GitHubStoreError("GITHUB_INVALID_PAYLOAD", `Invalid manifest envelope for ${deviceId}.`, {
          stage: "fetch_manifest",
          cause: error,
        });
      }

      const rawManifest = await decodeContentsEnvelope(envelope, `${deviceId}/manifest.json`, "fetch_manifest");
      const manifest = validateRemoteManifest(rawManifest, deviceId);

      return {
        status: "ok",
        manifest,
        etag: res.headers?.get?.("etag") || null,
        sha: typeof envelope?.sha === "string" ? envelope.sha : null,
      };
    },

    async fetchDeviceMonth(
      deviceId,
      month,
      { etag = null, expectedSha256 = "", expectedHoursSha256 = "", verified, ref } = {},
    ) {
      if (!DEVICE_ID_PATTERN.test(deviceId)) {
        throw new GitHubStoreError("INVALID_DEVICE_ID", `Invalid deviceId: ${String(deviceId)}`, {
          stage: "fetch_month",
        });
      }
      if (!isValidCalendarMonth(month)) {
        throw new GitHubStoreError("INVALID_MONTH", `Invalid month key: ${String(month)}`, { stage: "fetch_month" });
      }
      const target = verified || await verifyPrivateRepo({ requirePush: false });
      const monthPath = `${normalizedPrefix}/${deviceId}/${month}.json`;
      const res = await request(
        "GET",
        `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repoName)}/contents/${encodeRepoPath(monthPath)}${contentsRefSuffix(target, ref)}`,
        { etag, stage: "fetch_month" },
      );

      if (res.status === 304) {
        return { status: "not_modified", etag };
      }
      if (!res.ok) {
        throw new GitHubStoreError(
          res.status === 401 ? "GITHUB_AUTH_ERROR" : "GITHUB_HTTP_ERROR",
          sanitizeGitHubErrorMessage(res.status, res.text),
          { status: res.status, stage: "fetch_month" },
        );
      }

      let envelope;
      try {
        envelope = JSON.parse(res.text);
      } catch (error) {
        throw new GitHubStoreError("GITHUB_INVALID_PAYLOAD", `Invalid month envelope for ${deviceId}/${month}.json.`, {
          stage: "fetch_month",
          cause: error,
        });
      }

      const rawSnapshot = await decodeContentsEnvelope(envelope, `${deviceId}/${month}.json`, "fetch_month");
      const snapshot = validateRemoteMonthSnapshot(
        rawSnapshot,
        deviceId,
        month,
        expectedSha256,
        expectedHoursSha256,
      );

      return {
        status: "ok",
        snapshot,
        etag: res.headers?.get?.("etag") || null,
        sha: typeof envelope?.sha === "string" ? envelope.sha : null,
      };
    },
  };
}
