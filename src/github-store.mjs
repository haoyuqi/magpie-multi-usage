import { computeMonthContentHash, SCHEMA_VERSION } from "./aggregator.mjs";
import { sha256Hex } from "./atomic-fs.mjs";
import { normalizeBranch, normalizePrefix, normalizeRepo } from "./config.mjs";
import { DEVICE_ID_PATTERN } from "./magpie-client.mjs";

const DEFAULT_API_BASE_URL = "https://api.github.com";
const MONTH_PATTERN = /^\d{4}-\d{2}$/;
const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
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
  constructor(code, message, { status = null, cause } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = "GitHubStoreError";
    this.code = code;
    this.status = status;
  }
}

function encodeRepoPath(relativePath) {
  return relativePath
    .split("/")
    .filter(Boolean)
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}

function decodeBase64Json(base64Content, label) {
  if (typeof base64Content !== "string") {
    throw new GitHubStoreError("GITHUB_INVALID_PAYLOAD", `${label} is missing base64 content.`);
  }
  const normalized = base64Content.replace(/\s+/g, "");
  let text;
  try {
    text = Buffer.from(normalized, "base64").toString("utf8");
  } catch (error) {
    throw new GitHubStoreError("GITHUB_INVALID_PAYLOAD", `${label} contains invalid base64.`, { cause: error });
  }
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new GitHubStoreError("GITHUB_INVALID_PAYLOAD", `${label} contains invalid JSON.`, { cause: error });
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
    throw new GitHubStoreError("GITHUB_INVALID_PAYLOAD", `${label} must be an object.`);
  }
  for (const [key, bucket] of Object.entries(map)) {
    if (bucket === null || typeof bucket !== "object" || Array.isArray(bucket)) {
      throw new GitHubStoreError("GITHUB_INVALID_PAYLOAD", `${label}.${key} must be an object.`);
    }
    for (const field of ["calls", "errors", "input", "output", "cacheRead", "cacheWrite", "cost"]) {
      if (bucket[field] !== undefined && !isNonNegativeFinite(bucket[field])) {
        throw new GitHubStoreError(
          "GITHUB_INVALID_PAYLOAD",
          `${label}.${key}.${field} must be a non-negative finite number.`,
        );
      }
    }
  }
}

export function validateRemoteManifest(manifest, expectedDeviceId) {
  if (manifest === null || typeof manifest !== "object" || Array.isArray(manifest)) {
    throw new GitHubStoreError("GITHUB_INVALID_PAYLOAD", "Remote manifest must be a JSON object.");
  }
  if (manifest.schemaVersion !== SCHEMA_VERSION) {
    throw new GitHubStoreError(
      "GITHUB_UNSUPPORTED_SCHEMA",
      `Unsupported remote manifest schemaVersion: ${String(manifest.schemaVersion)}.`,
    );
  }
  if (manifest.deviceId !== expectedDeviceId) {
    throw new GitHubStoreError(
      "GITHUB_DEVICE_MISMATCH",
      `Remote manifest deviceId (${String(manifest.deviceId)}) does not match directory (${expectedDeviceId}).`,
    );
  }
  if (manifest.months === null || typeof manifest.months !== "object" || Array.isArray(manifest.months)) {
    throw new GitHubStoreError("GITHUB_INVALID_PAYLOAD", "Remote manifest months must be an object.");
  }
  for (const [monthKey, entry] of Object.entries(manifest.months)) {
    if (!MONTH_PATTERN.test(monthKey)) {
      throw new GitHubStoreError("GITHUB_INVALID_PAYLOAD", `Invalid month key in manifest: ${monthKey}.`);
    }
    if (
      entry === null ||
      typeof entry !== "object" ||
      typeof entry.sha256 !== "string" ||
      !/^[0-9a-f]{64}$/.test(entry.sha256)
    ) {
      throw new GitHubStoreError("GITHUB_INVALID_PAYLOAD", `Invalid month metadata for ${monthKey}.`);
    }
  }
  return manifest;
}

export function validateRemoteMonthSnapshot(snapshot, expectedDeviceId, expectedMonth, expectedSha256 = "") {
  if (snapshot === null || typeof snapshot !== "object" || Array.isArray(snapshot)) {
    throw new GitHubStoreError("GITHUB_INVALID_PAYLOAD", "Remote month snapshot must be a JSON object.");
  }
  if (snapshot.schemaVersion !== SCHEMA_VERSION) {
    throw new GitHubStoreError(
      "GITHUB_UNSUPPORTED_SCHEMA",
      `Unsupported remote snapshot schemaVersion: ${String(snapshot.schemaVersion)}.`,
    );
  }
  if (snapshot.deviceId !== expectedDeviceId) {
    throw new GitHubStoreError(
      "GITHUB_DEVICE_MISMATCH",
      `Remote snapshot deviceId (${String(snapshot.deviceId)}) does not match ${expectedDeviceId}.`,
    );
  }
  if (snapshot.month !== expectedMonth) {
    throw new GitHubStoreError(
      "GITHUB_MONTH_MISMATCH",
      `Remote snapshot month (${String(snapshot.month)}) does not match ${expectedMonth}.`,
    );
  }
  if (snapshot.days === null || typeof snapshot.days !== "object" || Array.isArray(snapshot.days)) {
    throw new GitHubStoreError("GITHUB_INVALID_PAYLOAD", "Remote snapshot days must be an object.");
  }
  for (const [dayKey, bucket] of Object.entries(snapshot.days)) {
    if (!DAY_PATTERN.test(dayKey)) {
      throw new GitHubStoreError("GITHUB_INVALID_PAYLOAD", `Invalid day key in snapshot: ${dayKey}.`);
    }
    if (bucket === null || typeof bucket !== "object" || Array.isArray(bucket)) {
      throw new GitHubStoreError("GITHUB_INVALID_PAYLOAD", `Invalid day bucket for ${dayKey}.`);
    }
    for (const field of DAY_NUMERIC_FIELDS) {
      if (bucket[field] !== undefined && !isNonNegativeFinite(bucket[field])) {
        throw new GitHubStoreError(
          "GITHUB_INVALID_PAYLOAD",
          `Invalid numeric value at days.${dayKey}.${field}.`,
        );
      }
    }
    validateBreakdownMap(bucket.byModel, `days.${dayKey}.byModel`);
    validateBreakdownMap(bucket.byAgent, `days.${dayKey}.byAgent`);
    validateBreakdownMap(bucket.byProvider, `days.${dayKey}.byProvider`);
  }

  if (expectedSha256) {
    const actualHash = computeMonthContentHash(snapshot);
    if (actualHash !== expectedSha256) {
      throw new GitHubStoreError(
        "GITHUB_HASH_MISMATCH",
        `Content hash mismatch for ${expectedDeviceId}/${expectedMonth}.json.`,
      );
    }
  }

  return snapshot;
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
 * Create a pluggable GitHub Contents API relay store for a single dedicated
 * private repository.
 */
export function createGitHubRelayStore({
  repo,
  branch = "",
  prefix = "devices",
  token,
  apiBaseUrl = DEFAULT_API_BASE_URL,
  fetchImpl = globalThis.fetch,
  timeoutMs = 15000,
  pluginVersion = "0.1.0",
} = {}) {
  const normalizedRepo = normalizeRepo(repo);
  if (!normalizedRepo) {
    throw new GitHubStoreError("GITHUB_REPO_NOT_CONFIGURED", "GitHub repository is not configured.");
  }
  if (typeof token !== "string" || !token.trim()) {
    throw new GitHubStoreError("GITHUB_TOKEN_MISSING", "GitHub token is not configured.");
  }
  if (typeof fetchImpl !== "function") {
    throw new GitHubStoreError("MISSING_FETCH", "A fetch implementation is required.");
  }

  const [owner, repoName] = normalizedRepo.split("/");
  const configuredBranch = normalizeBranch(branch);
  const normalizedPrefix = normalizePrefix(prefix);
  const cleanToken = token.trim();
  const baseUrl = apiBaseUrl.replace(/\/+$/, "");
  const verificationKey = `${baseUrl}|${normalizedRepo}|${sha256Hex(cleanToken)}`;

  let cachedVerification = null;

  async function request(method, apiPath, { body, etag } = {}) {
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
      );
    } finally {
      clearTimeout(timer);
    }
  }

  async function verifyPrivateRepo({ requirePush = false, force = false } = {}) {
    if (!force && cachedVerification && cachedVerification.key === verificationKey) {
      if (requirePush && cachedVerification.canPush === false) {
        throw new GitHubStoreError(
          "GITHUB_READ_ONLY_TOKEN",
          "GitHub token does not have write permission for this repository.",
          { status: 403 },
        );
      }
      return cachedVerification;
    }

    const res = await request("GET", `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repoName)}`);
    if (!res.ok) {
      throw new GitHubStoreError(
        res.status === 401 ? "GITHUB_AUTH_ERROR" : res.status === 404 ? "GITHUB_REPO_NOT_FOUND" : "GITHUB_HTTP_ERROR",
        sanitizeGitHubErrorMessage(res.status, res.text),
        { status: res.status },
      );
    }

    let meta;
    try {
      meta = JSON.parse(res.text);
    } catch (error) {
      throw new GitHubStoreError("GITHUB_INVALID_PAYLOAD", "Repository metadata response was not valid JSON.", {
        cause: error,
      });
    }

    if (meta?.private !== true) {
      throw new GitHubStoreError(
        "PUBLIC_REPO_REFUSED",
        `Refusing to use public repository "${normalizedRepo}". Use a dedicated private GitHub repository.`,
        { status: 403 },
      );
    }

    const resolvedBranch = configuredBranch || (typeof meta.default_branch === "string" && meta.default_branch.trim()) || "main";
    const canPush = typeof meta?.permissions?.push === "boolean" ? meta.permissions.push : null;

    cachedVerification = {
      key: verificationKey,
      repo: normalizedRepo,
      private: true,
      branch: resolvedBranch,
      canPush,
    };

    if (requirePush && canPush === false) {
      throw new GitHubStoreError(
        "GITHUB_READ_ONLY_TOKEN",
        "GitHub token does not have write permission for this repository.",
        { status: 403 },
      );
    }

    return cachedVerification;
  }

  async function getFileSha(relativePath, resolvedBranch) {
    const res = await request(
      "GET",
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repoName)}/contents/${encodeRepoPath(relativePath)}?ref=${encodeURIComponent(resolvedBranch)}`,
    );
    if (res.status === 404) {
      return null;
    }
    if (!res.ok) {
      throw new GitHubStoreError("GITHUB_HTTP_ERROR", sanitizeGitHubErrorMessage(res.status, res.text), {
        status: res.status,
      });
    }
    try {
      const parsed = JSON.parse(res.text);
      return typeof parsed?.sha === "string" ? parsed.sha : null;
    } catch (error) {
      throw new GitHubStoreError("GITHUB_INVALID_PAYLOAD", `Invalid contents response for ${relativePath}.`, {
        cause: error,
      });
    }
  }

  async function putJsonFile(relativePath, payloadObj, { message, knownSha = null, resolvedBranch }) {
    const encodedContent = Buffer.from(`${JSON.stringify(payloadObj, null, 2)}\n`, "utf8").toString("base64");
    const apiPath = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repoName)}/contents/${encodeRepoPath(relativePath)}`;

    let sha = knownSha;
    if (!sha) {
      sha = await getFileSha(relativePath, resolvedBranch);
    }

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const body = {
        message,
        content: encodedContent,
        branch: resolvedBranch,
        ...(sha ? { sha } : {}),
      };
      const res = await request("PUT", apiPath, { body });

      if (res.ok) {
        let parsed;
        try {
          parsed = JSON.parse(res.text);
        } catch (error) {
          throw new GitHubStoreError("GITHUB_INVALID_PAYLOAD", `Invalid PUT response for ${relativePath}.`, {
            cause: error,
          });
        }
        return {
          path: relativePath,
          sha: typeof parsed?.content?.sha === "string" ? parsed.content.sha : null,
        };
      }

      if ((res.status === 409 || res.status === 422) && attempt === 0) {
        sha = await getFileSha(relativePath, resolvedBranch);
        continue;
      }

      throw new GitHubStoreError(
        res.status === 409 ? "GITHUB_CONFLICT" : res.status === 403 ? "GITHUB_FORBIDDEN" : "GITHUB_HTTP_ERROR",
        sanitizeGitHubErrorMessage(res.status, res.text),
        { status: res.status },
      );
    }

    throw new GitHubStoreError("GITHUB_CONFLICT", `Conflict writing ${relativePath}.`, { status: 409 });
  }

  function assertOwnDevicePath(deviceId, relativePath) {
    if (!DEVICE_ID_PATTERN.test(deviceId)) {
      throw new GitHubStoreError("INVALID_DEVICE_ID", `Invalid deviceId: ${String(deviceId)}`);
    }
    const allowedPrefix = `${normalizedPrefix}/${deviceId}/`;
    if (!relativePath.startsWith(allowedPrefix) || relativePath.includes("..")) {
      throw new GitHubStoreError("PATH_OUT_OF_SCOPE", `Refusing write outside ${allowedPrefix}.`);
    }
  }

  return {
    type: "github",
    repo: normalizedRepo,
    prefix: normalizedPrefix,

    verifyPrivateRepo,

    async testConnection() {
      const verified = await verifyPrivateRepo({ requirePush: false, force: true });
      const branchRes = await request(
        "GET",
        `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repoName)}/branches/${encodeURIComponent(verified.branch)}`,
      );
      let branchExists = false;
      if (branchRes.ok) {
        branchExists = true;
      } else if (branchRes.status !== 404) {
        throw new GitHubStoreError(
          "GITHUB_HTTP_ERROR",
          sanitizeGitHubErrorMessage(branchRes.status, branchRes.text),
          { status: branchRes.status },
        );
      }

      return {
        ok: true,
        repo: verified.repo,
        private: true,
        branch: verified.branch,
        branchExists,
        canPush: verified.canPush,
      };
    },

    /**
     * Two-phase atomic publish scoped strictly to <prefix>/<deviceId>/:
     * 1. Upload every changed <YYYY-MM>.json snapshot first.
     * 2. Upload manifest.json last so readers never observe dangling hashes.
     */
    async publishDevice({ deviceId, manifest, changedMonths = [], fileShaCache = {} }) {
      const verified = await verifyPrivateRepo({ requirePush: true });
      const nextShaCache = { ...fileShaCache };
      const publishedMonths = [];

      const sortedMonths = [...changedMonths].sort((a, b) => a.month.localeCompare(b.month));
      for (const item of sortedMonths) {
        if (!MONTH_PATTERN.test(item.month)) {
          throw new GitHubStoreError("INVALID_MONTH", `Invalid month key: ${item.month}`);
        }
        const monthPath = `${normalizedPrefix}/${deviceId}/${item.month}.json`;
        assertOwnDevicePath(deviceId, monthPath);

        const result = await putJsonFile(monthPath, item.snapshot, {
          message: `chore(usage): update ${deviceId} ${item.month}`,
          knownSha: nextShaCache[monthPath] || null,
          resolvedBranch: verified.branch,
        });
        if (result.sha) {
          nextShaCache[monthPath] = result.sha;
        }
        publishedMonths.push(item.month);
      }

      const manifestPath = `${normalizedPrefix}/${deviceId}/manifest.json`;
      assertOwnDevicePath(deviceId, manifestPath);
      const manifestResult = await putJsonFile(manifestPath, manifest, {
        message: `chore(usage): update ${deviceId} manifest r${manifest.revision}`,
        knownSha: nextShaCache[manifestPath] || null,
        resolvedBranch: verified.branch,
      });
      if (manifestResult.sha) {
        nextShaCache[manifestPath] = manifestResult.sha;
      }

      return {
        branch: verified.branch,
        publishedMonths,
        manifestSha: manifestResult.sha,
        fileShaCache: nextShaCache,
      };
    },

    async listDeviceIds() {
      const verified = await verifyPrivateRepo({ requirePush: false });
      const res = await request(
        "GET",
        `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repoName)}/contents/${encodeRepoPath(normalizedPrefix)}?ref=${encodeURIComponent(verified.branch)}`,
      );
      if (res.status === 404) {
        return [];
      }
      if (!res.ok) {
        throw new GitHubStoreError(
          res.status === 401 ? "GITHUB_AUTH_ERROR" : "GITHUB_HTTP_ERROR",
          sanitizeGitHubErrorMessage(res.status, res.text),
          { status: res.status },
        );
      }

      let entries;
      try {
        entries = JSON.parse(res.text);
      } catch (error) {
        throw new GitHubStoreError("GITHUB_INVALID_PAYLOAD", "Directory listing response was not valid JSON.", {
          cause: error,
        });
      }
      if (!Array.isArray(entries)) {
        return [];
      }

      return entries
        .filter((entry) => entry && entry.type === "dir" && typeof entry.name === "string" && DEVICE_ID_PATTERN.test(entry.name))
        .map((entry) => entry.name)
        .sort();
    },

    async fetchDeviceManifest(deviceId, { etag = null } = {}) {
      if (!DEVICE_ID_PATTERN.test(deviceId)) {
        throw new GitHubStoreError("INVALID_DEVICE_ID", `Invalid deviceId: ${String(deviceId)}`);
      }
      const verified = await verifyPrivateRepo({ requirePush: false });
      const manifestPath = `${normalizedPrefix}/${deviceId}/manifest.json`;
      const res = await request(
        "GET",
        `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repoName)}/contents/${encodeRepoPath(manifestPath)}?ref=${encodeURIComponent(verified.branch)}`,
        { etag },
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
          { status: res.status },
        );
      }

      let envelope;
      try {
        envelope = JSON.parse(res.text);
      } catch (error) {
        throw new GitHubStoreError("GITHUB_INVALID_PAYLOAD", `Invalid manifest envelope for ${deviceId}.`, {
          cause: error,
        });
      }

      const manifest = validateRemoteManifest(
        decodeBase64Json(envelope?.content, `${deviceId}/manifest.json`),
        deviceId,
      );

      return {
        status: "ok",
        manifest,
        etag: res.headers?.get?.("etag") || null,
        sha: typeof envelope?.sha === "string" ? envelope.sha : null,
      };
    },

    async fetchDeviceMonth(deviceId, month, { etag = null, expectedSha256 = "" } = {}) {
      if (!DEVICE_ID_PATTERN.test(deviceId)) {
        throw new GitHubStoreError("INVALID_DEVICE_ID", `Invalid deviceId: ${String(deviceId)}`);
      }
      if (!MONTH_PATTERN.test(month)) {
        throw new GitHubStoreError("INVALID_MONTH", `Invalid month key: ${String(month)}`);
      }
      const verified = await verifyPrivateRepo({ requirePush: false });
      const monthPath = `${normalizedPrefix}/${deviceId}/${month}.json`;
      const res = await request(
        "GET",
        `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repoName)}/contents/${encodeRepoPath(monthPath)}?ref=${encodeURIComponent(verified.branch)}`,
        { etag },
      );

      if (res.status === 304) {
        return { status: "not_modified", etag };
      }
      if (!res.ok) {
        throw new GitHubStoreError(
          res.status === 401 ? "GITHUB_AUTH_ERROR" : "GITHUB_HTTP_ERROR",
          sanitizeGitHubErrorMessage(res.status, res.text),
          { status: res.status },
        );
      }

      let envelope;
      try {
        envelope = JSON.parse(res.text);
      } catch (error) {
        throw new GitHubStoreError("GITHUB_INVALID_PAYLOAD", `Invalid month envelope for ${deviceId}/${month}.json.`, {
          cause: error,
        });
      }

      const snapshot = validateRemoteMonthSnapshot(
        decodeBase64Json(envelope?.content, `${deviceId}/${month}.json`),
        deviceId,
        month,
        expectedSha256,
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
