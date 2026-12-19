import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildDeviceManifest,
  buildMonthlySnapshot,
  computeMonthContentHash,
  computeMonthHoursHash,
  normalizeFeedRow,
} from "../src/aggregator.mjs";
import {
  createGitHubRelayStore,
  GitHubStoreError,
  isGitCommitSha,
  validateRemoteManifest,
  validateRemoteMonthSnapshot,
} from "../src/github-store.mjs";
import { createFakeGitHubServer } from "./helpers/fake-github.mjs";
import { createScriptedGitHub, encodeContentsEnvelope, repoMetadata } from "./helpers/scripted-github.mjs";

const TOKEN = "ghp_test_secret_token_9999";

describe("github-store", () => {
  it("refuses public repositories before any write, read, or mid-publish visibility flip", async () => {
    const fake = createFakeGitHubServer({
      expectedToken: TOKEN,
      repos: {
        "owner/public-stats": { private: false },
        "owner/flipped-stats": { private: true, flipPublicBeforeRefPatch: true },
      },
    });
    const apiBaseUrl = await fake.listen();
    try {
      const pubStore = createGitHubRelayStore({ repo: "owner/public-stats", token: TOKEN, apiBaseUrl });
      await assert.rejects(
        () => pubStore.testConnection(),
        (err) => err instanceof GitHubStoreError && err.code === "PUBLIC_REPO_REFUSED",
      );
      await assert.rejects(
        () => pubStore.publishDevice({
          deviceId: "1111111111111111",
          manifest: { schemaVersion: 1, deviceId: "1111111111111111", revision: 1, months: {} },
          changedMonths: [],
        }),
        (err) => err instanceof GitHubStoreError && err.code === "PUBLIC_REPO_REFUSED",
      );

      // Mid-publish flip to public must abort right before PATCH /git/refs/heads/main.
      const flipStore = createGitHubRelayStore({ repo: "owner/flipped-stats", token: TOKEN, apiBaseUrl });
      await assert.rejects(
        () => flipStore.publishDevice({
          deviceId: "1111111111111111",
          manifest: { schemaVersion: 1, deviceId: "1111111111111111", revision: 1, months: {} },
          changedMonths: [],
        }),
        (err) => err instanceof GitHubStoreError && err.code === "PUBLIC_REPO_REFUSED",
      );
      assert.equal(fake.operations.some((op) => op.method === "PATCH"), false);
    } finally {
      await fake.close();
    }
  });

  it("publishes atomically in one Git commit, retries 422 CAS conflicts, supports ETag 304 and >1MB blob fallback", async () => {
    const fake = createFakeGitHubServer({
      expectedToken: TOKEN,
      repos: {
        "owner/stats": {
          private: true,
          conflictOnce: true,
          omitInlineContentForPaths: ["devices/aaaaaaaaaaaaaaaa/2026-10.json"],
        },
        "owner/uninit": { private: true, branchExists: false },
      },
    });
    const apiBaseUrl = await fake.listen();
    try {
      // Missing branch must fail testConnection clearly rather than returning ok: true.
      const uninitStore = createGitHubRelayStore({ repo: "owner/uninit", token: TOKEN, apiBaseUrl });
      const uninitRes = await uninitStore.testConnection();
      assert.equal(uninitRes.ok, false);
      assert.equal(uninitRes.code, "BRANCH_NOT_FOUND");

      const store = createGitHubRelayStore({ repo: "owner/stats", token: TOKEN, apiBaseUrl });
      const conn = await store.testConnection();
      assert.equal(conn.ok, true);
      assert.equal(conn.private, true);
      assert.equal(conn.branchExists, true);

      const oct = buildMonthlySnapshot({
        deviceId: "aaaaaaaaaaaaaaaa",
        month: "2026-10",
        rows: [
          normalizeFeedRow({
            id: "r1",
            t: "2026-10-20T10:00:00Z",
            agent: "claude",
            provider: "anthropic",
            model: "claude-sonnet-4",
            in: 100,
            out: 50,
            cache_read: 20,
            cache_write: 5,
            cost: 0.01,
            status: 200,
          }, { timeZone: "UTC" }),
        ],
      });
      const manifest = buildDeviceManifest({
        deviceId: "aaaaaaaaaaaaaaaa",
        displayName: "Workstation",
        snapshots: [oct.snapshot],
      });

      const published = await store.publishDevice({
        deviceId: "aaaaaaaaaaaaaaaa",
        manifest,
        changedMonths: [{ month: "2026-10", snapshot: oct.snapshot }],
      });
      assert.deepEqual(published.publishedMonths, ["2026-10"]);
      assert.ok(published.commitSha);

      const patchCalls = fake.operations.filter((op) => op.method === "PATCH");
      assert.equal(patchCalls.length, 2, "Should retry once after 422 CAS conflict");

      const { deviceIds } = await store.listDeviceIds();
      assert.deepEqual(deviceIds, ["aaaaaaaaaaaaaaaa"]);

      const firstManifest = await store.fetchDeviceManifest("aaaaaaaaaaaaaaaa");
      assert.equal(firstManifest.status, "ok");
      assert.ok(firstManifest.etag);

      const secondManifest = await store.fetchDeviceManifest("aaaaaaaaaaaaaaaa", { etag: firstManifest.etag });
      assert.equal(secondManifest.status, "not_modified");

      // Month file has omitInlineContentForPaths set -> must transparently use Git Blobs API.
      const monthRes = await store.fetchDeviceMonth("aaaaaaaaaaaaaaaa", "2026-10", {
        expectedSha256: manifest.months["2026-10"].sha256,
      });
      assert.equal(monthRes.status, "ok");
      assert.equal(monthRes.snapshot.days["2026-10-20"].input, 100);
      assert.equal(fake.operations.some((op) => op.path.includes("/git/blobs/")), true);
    } finally {
      await fake.close();
    }
  });

  it("pins manifest and month reads to an explicit commit across a branch advance", async () => {
    const fake = createFakeGitHubServer({
      expectedToken: TOKEN,
      repos: { "owner/pinned-stats": { private: true } },
    });
    const apiBaseUrl = await fake.listen();
    try {
      const repo = "owner/pinned-stats";
      const deviceId = "aaaaaaaaaaaaaaaa";
      const state = fake.repoStates.get(repo);
      const v1 = buildMonthlySnapshot({
        deviceId,
        month: "2026-10",
        rows: [normalizeFeedRow({
          id: "r1",
          t: "2026-10-20T10:00:00Z",
          agent: "claude",
          provider: "anthropic",
          model: "claude-sonnet-4",
          in: 100,
          out: 50,
          cost: 0.01,
          status: 200,
        }, { timeZone: "UTC" })],
        updatedAt: "2026-11-28T00:00:00.000Z",
      }).snapshot;
      const manifestV1 = buildDeviceManifest({
        deviceId,
        displayName: "Pinned v1",
        snapshots: [v1],
        updatedAt: "2026-11-28T00:00:00.000Z",
      });
      fake.seedFile(repo, `devices/${deviceId}/2026-10.json`, v1);
      fake.seedFile(repo, `devices/${deviceId}/manifest.json`, manifestV1);
      const h1 = "a".repeat(40);
      state.trees.set("tree-h1", new Map(state.files));
      state.commits.set(h1, { sha: h1, tree: { sha: "tree-h1" }, parents: [] });
      state.headSha = h1;
      state.baseTreeSha = "tree-h1-scratch";
      state.trees.set("tree-h1-scratch", new Map(state.files));

      // Branch advances to v2 with a changed month and a second month.
      const v2 = buildMonthlySnapshot({
        deviceId,
        month: "2026-10",
        rows: [normalizeFeedRow({
          id: "r1",
          t: "2026-10-20T10:00:00Z",
          agent: "claude",
          provider: "anthropic",
          model: "claude-sonnet-4",
          in: 999,
          out: 50,
          cost: 0.01,
          status: 200,
        }, { timeZone: "UTC" })],
        updatedAt: "2026-11-29T00:00:00.000Z",
      }).snapshot;
      const v2November = buildMonthlySnapshot({
        deviceId,
        month: "2026-11",
        rows: [normalizeFeedRow({
          id: "r2",
          t: "2026-11-02T10:00:00Z",
          agent: "claude",
          provider: "anthropic",
          model: "claude-sonnet-4",
          in: 7,
          out: 3,
          cost: 0.001,
          status: 200,
        }, { timeZone: "UTC" })],
        updatedAt: "2026-11-29T00:00:00.000Z",
      }).snapshot;
      const manifestV2 = buildDeviceManifest({
        deviceId,
        displayName: "Pinned v2",
        snapshots: [v2, v2November],
        updatedAt: "2026-11-29T00:00:00.000Z",
      });
      fake.seedFile(repo, `devices/${deviceId}/2026-10.json`, v2);
      fake.seedFile(repo, `devices/${deviceId}/2026-11.json`, v2November);
      fake.seedFile(repo, `devices/${deviceId}/manifest.json`, manifestV2);
      const h2 = "b".repeat(40);
      state.trees.set("tree-h2", new Map(state.files));
      state.commits.set(h2, { sha: h2, tree: { sha: "tree-h2" }, parents: [{ sha: h1 }] });
      state.headSha = h2;
      state.baseTreeSha = "tree-h2";

      const store = createGitHubRelayStore({ repo, token: TOKEN, apiBaseUrl });

      const pinnedForecast = await store.fetchDeviceManifest(deviceId, { ref: h1 });
      assert.equal(pinnedForecast.status, "ok");
      assert.equal(pinnedForecast.manifest.displayName, "Pinned v1");
      assert.deepEqual(Object.keys(pinnedForecast.manifest.months), ["2026-10"]);

      const pinnedMonth = await store.fetchDeviceMonth(deviceId, "2026-10", {
        ref: h1,
        expectedSha256: manifestV1.months["2026-10"].sha256,
      });
      assert.equal(pinnedMonth.status, "ok");
      assert.equal(pinnedMonth.snapshot.days["2026-10-20"].input, 100);

      const branchMonth = await store.fetchDeviceMonth(deviceId, "2026-10", {
        expectedSha256: manifestV2.months["2026-10"].sha256,
      });
      assert.equal(branchMonth.status, "ok");
      assert.equal(branchMonth.snapshot.days["2026-10-20"].input, 999);

      assert.equal(
        fake.operations.some((op) => op.path.endsWith(`/${deviceId}/manifest.json`) && op.query === `?ref=${h1}`),
        true,
      );
      assert.equal(
        fake.operations.some((op) => op.path.endsWith(`/${deviceId}/2026-10.json`) && op.query === `?ref=${h1}`),
        true,
      );

      const missingRef = await store.fetchDeviceManifest(deviceId, { ref: "f".repeat(40) });
      assert.equal(missingRef.status, "missing");

      assert.equal(isGitCommitSha(h1), true);
      assert.equal(isGitCommitSha("c".repeat(64)), true);
      assert.equal(isGitCommitSha("short"), false);
      assert.equal(isGitCommitSha(null), false);
    } finally {
      await fake.close();
    }
  });

  it("blocks writes with read-only tokens, rejects file prefix targets, and rejects tampered month hashes", async () => {
    const fake = createFakeGitHubServer({
      expectedToken: TOKEN,
      repos: {
        "owner/ro-stats": { private: true, canPush: false },
      },
    });
    const apiBaseUrl = await fake.listen();
    try {
      const store = createGitHubRelayStore({ repo: "owner/ro-stats", token: TOKEN, apiBaseUrl });

      assert.deepEqual((await store.listDeviceIds()).deviceIds, []);

      await assert.rejects(
        () => store.publishDevice({
          deviceId: "1111111111111111",
          manifest: { schemaVersion: 1, deviceId: "1111111111111111", revision: 1, months: {} },
          changedMonths: [],
        }),
        (err) => err instanceof GitHubStoreError && err.code === "GITHUB_READ_ONLY_TOKEN",
      );

      // Prefix resolving to a file instead of directory must fail explicitly rather than return empty.
      fake.seedFile("owner/ro-stats", "devices", { not: "a directory" });
      await assert.rejects(
        () => store.listDeviceIds(),
        (err) => err instanceof GitHubStoreError && err.code === "GITHUB_INVALID_PREFIX_TARGET",
      );

      fake.seedFile("owner/ro-stats", "devices/bbbbbbbbbbbbbbbb/2026-11.json", {
        schemaVersion: 1,
        deviceId: "bbbbbbbbbbbbbbbb",
        month: "2026-11",
        revision: 1,
        updatedAt: "2026-11-28T00:00:00.000Z",
        days: {
          "2026-11-28": {
            calls: 1,
            errors: 0,
            excludedForwarded: 0,
            input: 10,
            output: 5,
            cacheRead: 0,
            cacheWrite: 0,
            cost: 0.001,
          },
        },
      });

      await assert.rejects(
        () => store.fetchDeviceMonth("bbbbbbbbbbbbbbbb", "2026-11", {
          expectedSha256: "0".repeat(64),
        }),
        (err) => err instanceof GitHubStoreError && err.code === "GITHUB_HASH_MISMATCH",
      );
    } finally {
      await fake.close();
    }
  });
});

function validSnapshot(deviceId = "aaaaaaaaaaaaaaaa", month = "2026-10") {
  return buildMonthlySnapshot({
    deviceId,
    month,
    rows: [normalizeFeedRow({
      id: "row_1",
      t: `${month}-20T10:00:00Z`,
      agent: "claude",
      provider: "anthropic",
      model: "claude-sonnet-4",
      in: 100,
      out: 50,
      cache_read: 20,
      cache_write: 5,
      cost: 0.01,
      status: 200,
    }, { timeZone: "UTC" })],
    updatedAt: "2026-11-28T00:00:00.000Z",
  }).snapshot;
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function publishResponders(overrides = {}) {
  return {
    meta: { status: 200, body: repoMetadata() },
    ref: { status: 200, body: { object: { sha: "head-sha" } } },
    commit: { status: 200, body: { tree: { sha: "base-tree" } } },
    blob: { status: 200, body: { sha: "blob-sha" } },
    tree: { status: 200, body: { sha: "tree-sha" } },
    newCommit: { status: 200, body: { sha: "commit-sha" } },
    patch: { status: 200, body: { object: { sha: "commit-sha" } } },
    ...overrides,
  };
}

function scriptedPublishServer(overrides = {}) {
  const responders = publishResponders(overrides);
  return createScriptedGitHub((op) => {
    if (op.method === "GET" && op.path === "/repos/owner/repo") {
      return responders.meta;
    }
    if (op.method === "GET" && op.path.startsWith("/repos/owner/repo/git/ref/heads/")) {
      return responders.ref;
    }
    if (op.method === "GET" && op.path.startsWith("/repos/owner/repo/git/commits/")) {
      return responders.commit;
    }
    if (op.method === "POST" && op.path === "/repos/owner/repo/git/blobs") {
      return responders.blob;
    }
    if (op.method === "POST" && op.path === "/repos/owner/repo/git/trees") {
      return responders.tree;
    }
    if (op.method === "POST" && op.path === "/repos/owner/repo/git/commits") {
      return responders.newCommit;
    }
    if (op.method === "PATCH" && op.path.startsWith("/repos/owner/repo/git/refs/heads/")) {
      return responders.patch;
    }
    return { status: 404, body: {} };
  });
}

async function runPublish(overrides, deviceId = "aaaaaaaaaaaaaaaa") {
  const fake = scriptedPublishServer(overrides);
  const apiBaseUrl = await fake.listen();
  try {
    const store = createGitHubRelayStore({ repo: "owner/repo", token: "ghp_publish_matrix", apiBaseUrl });
    return await store.publishDevice({
      deviceId,
      manifest: { schemaVersion: 1, deviceId, revision: 1, months: {} },
      changedMonths: [],
    });
  } finally {
    await fake.close();
  }
}

describe("github-store failpoint matrix", () => {
  it("validates construction inputs and maps network and timeout failures", async () => {
    assert.throws(
      () => createGitHubRelayStore({ token: "ghp_x" }),
      (err) => err instanceof GitHubStoreError && err.code === "GITHUB_REPO_NOT_CONFIGURED",
    );
    assert.throws(
      () => createGitHubRelayStore({ repo: "owner/repo", token: "   " }),
      (err) => err instanceof GitHubStoreError && err.code === "GITHUB_TOKEN_MISSING",
    );
    assert.throws(
      () => createGitHubRelayStore({ repo: "owner/repo", token: "ghp_x", fetchImpl: 7 }),
      (err) => err instanceof GitHubStoreError && err.code === "MISSING_FETCH",
    );

    const network = createGitHubRelayStore({
      repo: "owner/repo",
      token: "ghp_x",
      apiBaseUrl: "http://127.0.0.1:1",
      fetchImpl: async () => {
        throw new Error("offline");
      },
    });
    await assert.rejects(
      () => network.verifyPrivateRepo(),
      (err) => err instanceof GitHubStoreError
        && err.code === "GITHUB_NETWORK_ERROR"
        && err.message.includes("offline"),
    );

    const messageLess = createGitHubRelayStore({
      repo: "owner/repo",
      token: "ghp_x",
      apiBaseUrl: "http://127.0.0.1:1",
      fetchImpl: async () => {
        throw "no message";
      },
    });
    await assert.rejects(
      () => messageLess.verifyPrivateRepo(),
      (err) => err instanceof GitHubStoreError
        && err.code === "GITHUB_NETWORK_ERROR"
        && err.message.includes("request failed"),
    );

    const timeout = createGitHubRelayStore({
      repo: "owner/repo",
      token: "ghp_x",
      apiBaseUrl: "http://127.0.0.1:1",
      fetchImpl: async () => {
        const error = new Error("aborted");
        error.name = "AbortError";
        throw error;
      },
    });
    await assert.rejects(
      () => timeout.verifyPrivateRepo(),
      (err) => err instanceof GitHubStoreError && err.code === "GITHUB_TIMEOUT",
    );

    // A real in-flight request must abort through the timer, not just a pre-aborted throw.
    const slow = createGitHubRelayStore({
      repo: "owner/repo",
      token: "ghp_x",
      apiBaseUrl: "http://127.0.0.1:1",
      timeoutMs: 5,
      fetchImpl: (_url, { signal }) => new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => {
          const error = new Error("aborted by timer");
          error.name = "AbortError";
          reject(error);
        });
      }),
    });
    await assert.rejects(
      () => slow.verifyPrivateRepo(),
      (err) => err instanceof GitHubStoreError && err.code === "GITHUB_TIMEOUT",
    );
  });

  it("maps GitHub error statuses to sanitized errors and re-verifies repo identity", async () => {
    let response = { status: 200, body: repoMetadata() };
    const fake = createScriptedGitHub((op) => (op.path === "/repos/owner/repo" ? response : { status: 404, body: {} }));
    const apiBaseUrl = await fake.listen();
    try {
      const store = createGitHubRelayStore({ repo: "owner/repo", token: "ghp_status_matrix", apiBaseUrl });

      const cases = [
        [{ status: 401, body: { message: "bad credentials" } }, "GITHUB_AUTH_ERROR", /authentication failed \(401\)/],
        [{ status: 404, body: { message: "Not Found" } }, "GITHUB_REPO_NOT_FOUND", /not found \(404\)/],
        [{ status: 403, body: { message: "rate limited" } }, "GITHUB_HTTP_ERROR", /rate limited \(403\): rate limited/],
        [{ status: 403, raw: "" }, "GITHUB_HTTP_ERROR", /access denied or rate limited \(403\)\.$/],
        [{ status: 429, body: {} }, "GITHUB_HTTP_ERROR", /rate limit exceeded \(429\)/],
        [{ status: 500, raw: "oops" }, "GITHUB_HTTP_ERROR", /GitHub API error \(500\)\.$/],
        [{ status: 503, body: { message: "No server is currently available" } }, "GITHUB_HTTP_ERROR",
          /^\[verify_repo\] GitHub API error \(503\): No server is currently available$/],
      ];
      for (const [scripted, code, pattern] of cases) {
        response = scripted;
        await assert.rejects(
          () => store.verifyPrivateRepo(),
          (err) => err instanceof GitHubStoreError && err.code === code && pattern.test(err.message),
        );
      }

      response = { status: 200, raw: "{not json" };
      await assert.rejects(
        () => store.verifyPrivateRepo(),
        (err) => err instanceof GitHubStoreError && err.code === "GITHUB_INVALID_PAYLOAD",
      );

      response = { status: 200, body: { id: 7, private: false } };
      await assert.rejects(
        () => store.verifyPrivateRepo(),
        (err) => err instanceof GitHubStoreError && err.code === "PUBLIC_REPO_REFUSED",
      );

      // Fail-closed: a valid response whose private field is missing or null is unknown,
      // not private, and must be refused exactly like a confirmed public repository.
      response = { status: 200, body: { id: 7 } };
      await assert.rejects(
        () => store.verifyPrivateRepo(),
        (err) => err instanceof GitHubStoreError && err.code === "PUBLIC_REPO_REFUSED",
      );

      response = { status: 200, body: { id: 7, private: null } };
      await assert.rejects(
        () => store.verifyPrivateRepo(),
        (err) => err instanceof GitHubStoreError && err.code === "PUBLIC_REPO_REFUSED",
      );

      response = { status: 200, body: repoMetadata({ id: 7 }) };
      const first = await store.verifyPrivateRepo();
      assert.equal(first.repoId, "7");
      response = { status: 200, body: repoMetadata({ id: 8 }) };
      await assert.rejects(
        () => store.verifyPrivateRepo(),
        (err) => err instanceof GitHubStoreError && err.code === "GITHUB_REPO_IDENTITY_CHANGED",
      );

      // Missing or null repo ids fall back to the normalized owner/repo name.
      const noIdStore = createGitHubRelayStore({ repo: "owner/repo", token: "ghp_status_matrix", apiBaseUrl });
      response = { status: 200, body: { private: true, permissions: {} } };
      const noId = await noIdStore.verifyPrivateRepo();
      assert.equal(noId.repoId, "owner/repo");
      assert.equal(noId.branch, "main");
      assert.equal(noId.canPush, null);

      const nullIdStore = createGitHubRelayStore({ repo: "owner/repo", token: "ghp_status_matrix", apiBaseUrl });
      response = { status: 200, body: { id: null, private: true, default_branch: "release", permissions: { push: true } } };
      const nullId = await nullIdStore.verifyPrivateRepo();
      assert.equal(nullId.repoId, "owner/repo");
      assert.equal(nullId.branch, "release");
    } finally {
      await fake.close();
    }
  });

  it("reports branch probe failures and resolves the default branch", async () => {
    let refResponse = { status: 200, body: { ref: "refs/heads/main", object: { sha: "abc123" } } };
    let metaWithoutDefault = repoMetadata({ default_branch: undefined });
    const fake = createScriptedGitHub((op) => {
      if (op.path === "/repos/owner/repo") {
        return { status: 200, body: metaWithoutDefault };
      }
      if (op.path.startsWith("/repos/owner/repo/git/ref/heads/")) {
        return refResponse;
      }
      return { status: 404, body: {} };
    });
    const apiBaseUrl = await fake.listen();
    try {
      const store = createGitHubRelayStore({ repo: "owner/repo", token: "ghp_branch_matrix", apiBaseUrl });
      const ok = await store.testConnection();
      assert.equal(ok.ok, true);
      assert.equal(ok.branch, "main");
      assert.equal(ok.emptyRepo, false);

      // Non-empty-repo 409 responses (different message or invalid JSON) must still error.
      refResponse = { status: 409, body: { message: "Other conflict" } };
      await assert.rejects(
        () => store.testConnection(),
        (err) => err instanceof GitHubStoreError && err.code === "GITHUB_HTTP_ERROR" && err.status === 409,
      );

      refResponse = { status: 409, raw: "not-json" };
      await assert.rejects(
        () => store.testConnection(),
        (err) => err instanceof GitHubStoreError && err.code === "GITHUB_HTTP_ERROR" && err.status === 409,
      );

      refResponse = { status: 500, raw: "boom" };
      await assert.rejects(
        () => store.testConnection(),
        (err) => err instanceof GitHubStoreError && err.code === "GITHUB_HTTP_ERROR" && err.status === 500,
      );
    } finally {
      await fake.close();
    }
  });

  it("rejects invalid publish month keys and device ids before any network call", async () => {
    const store = createGitHubRelayStore({ repo: "owner/repo", token: "ghp_validate", apiBaseUrl: "http://127.0.0.1:1" });
    const manifest = { schemaVersion: 1, deviceId: "aaaaaaaaaaaaaaaa", revision: 1, months: {} };

    await assert.rejects(
      () => store.publishDevice({
        deviceId: "aaaaaaaaaaaaaaaa",
        manifest,
        changedMonths: [{ month: "2026-13", snapshot: {} }],
      }),
      (err) => err instanceof GitHubStoreError && err.code === "INVALID_MONTH",
    );
    await assert.rejects(
      () => store.publishDevice({ deviceId: "aaaaaaaaaaaaaaaa", manifest, removedMonths: ["nope"] }),
      (err) => err instanceof GitHubStoreError && err.code === "INVALID_MONTH",
    );
    await assert.rejects(
      () => store.publishDevice({ deviceId: "zzz", manifest }),
      (err) => err instanceof GitHubStoreError && err.code === "INVALID_DEVICE_ID",
    );
  });

  it("throws precise Git Data API failures during publish", async () => {
    await assert.rejects(
      () => runPublish({ ref: { status: 200, body: {} } }),
      (err) => err instanceof GitHubStoreError && err.code === "GITHUB_INVALID_PAYLOAD" && /head SHA/.test(err.message),
    );
    await assert.rejects(
      () => runPublish({ commit: { status: 200, body: {} } }),
      (err) => err instanceof GitHubStoreError && err.code === "GITHUB_INVALID_PAYLOAD" && /tree SHA/.test(err.message),
    );
    await assert.rejects(
      () => runPublish({ blob: { status: 200, body: {} } }),
      (err) => err instanceof GitHubStoreError && err.code === "GITHUB_INVALID_PAYLOAD" && /Blob creation/.test(err.message),
    );

    for (const [status, code] of [[409, "GITHUB_CONFLICT"], [422, "GITHUB_CONFLICT"], [403, "GITHUB_FORBIDDEN"], [500, "GITHUB_HTTP_ERROR"]]) {
      await assert.rejects(
        () => runPublish({ ref: { status, body: { message: "ref failed" } } }),
        (err) => err instanceof GitHubStoreError && err.code === code && err.status === status,
      );
    }

    await assert.rejects(
      () => runPublish({ ref: { status: 200, raw: "not json" } }),
      (err) => err instanceof GitHubStoreError && err.code === "GITHUB_INVALID_PAYLOAD" && /Invalid JSON response/.test(err.message),
    );

    await assert.rejects(
      () => runPublish({ patch: { status: 500, raw: "boom" } }),
      (err) => err instanceof GitHubStoreError && err.code === "GITHUB_HTTP_ERROR" && err.status === 500,
    );

    const alwaysConflict = scriptedPublishServer({ patch: { status: 409, body: { message: "conflict" } } });
    const apiBaseUrl = await alwaysConflict.listen();
    try {
      const store = createGitHubRelayStore({ repo: "owner/repo", token: "ghp_conflict", apiBaseUrl });
      await assert.rejects(
        () => store.publishDevice({
          deviceId: "aaaaaaaaaaaaaaaa",
          manifest: { schemaVersion: 1, deviceId: "aaaaaaaaaaaaaaaa", revision: 1, months: {} },
          changedMonths: [],
        }),
        (err) => err instanceof GitHubStoreError && err.code === "GITHUB_CONFLICT" && err.status === 409,
      );
      assert.equal(alwaysConflict.operations.filter((op) => op.method === "PATCH").length, 2);
    } finally {
      await alwaysConflict.close();
    }
  });

  it("rejects publish targets whose prefix contains a traversal segment", async () => {
    const store = createGitHubRelayStore({
      repo: "owner/repo",
      token: "ghp_prefix_guard",
      prefix: "stats..backup",
      apiBaseUrl: "http://127.0.0.1:1",
    });
    await assert.rejects(
      () => store.publishDevice({
        deviceId: "aaaaaaaaaaaaaaaa",
        manifest: { schemaVersion: 1, deviceId: "aaaaaaaaaaaaaaaa", revision: 1, months: {} },
      }),
      (err) => err instanceof GitHubStoreError && err.code === "PATH_OUT_OF_SCOPE",
    );
  });

  it("maps a simulated base64 decoder failure to an invalid payload error", async () => {
    const contents = {
      status: 200,
      body: { type: "file", sha: "blob-sha", encoding: "base64", content: "U0lNVUxBVEVELUJMT0I=" },
    };
    const fake = createScriptedGitHub((op) => (
      op.path === "/repos/owner/repo" ? { status: 200, body: repoMetadata() } : contents
    ));
    const apiBaseUrl = await fake.listen();
    const originalBufferFrom = Buffer.from;
    try {
      const store = createGitHubRelayStore({ repo: "owner/repo", token: "ghp_decode", apiBaseUrl });
      Buffer.from = function patchedBufferFrom(...args) {
        if (args[1] === "base64") {
          throw new Error("simulated decoder failure");
        }
        return originalBufferFrom.apply(Buffer, args);
      };

      await assert.rejects(
        () => store.fetchDeviceManifest("aaaaaaaaaaaaaaaa"),
        (err) => err instanceof GitHubStoreError
          && err.code === "GITHUB_INVALID_PAYLOAD"
          && /invalid base64/.test(err.message),
      );
      await assert.rejects(
        () => store.fetchDeviceMonth("aaaaaaaaaaaaaaaa", "2026-10"),
        (err) => err instanceof GitHubStoreError
          && err.code === "GITHUB_INVALID_PAYLOAD"
          && /invalid base64/.test(err.message),
      );
    } finally {
      Buffer.from = originalBufferFrom;
      await fake.close();
    }
  });

  it("sorts changed months and retries once on a 422 fast-forward conflict", async () => {
    let patchCalls = 0;
    const responders = publishResponders();
    const fake = createScriptedGitHub((op) => {
      if (op.method === "GET" && op.path === "/repos/owner/repo") {
        return responders.meta;
      }
      if (op.method === "GET" && op.path.startsWith("/repos/owner/repo/git/ref/heads/")) {
        return responders.ref;
      }
      if (op.method === "GET" && op.path.startsWith("/repos/owner/repo/git/commits/")) {
        return responders.commit;
      }
      if (op.method === "POST" && op.path === "/repos/owner/repo/git/blobs") {
        return responders.blob;
      }
      if (op.method === "POST" && op.path === "/repos/owner/repo/git/trees") {
        return responders.tree;
      }
      if (op.method === "POST" && op.path === "/repos/owner/repo/git/commits") {
        return responders.newCommit;
      }
      if (op.method === "PATCH" && op.path.startsWith("/repos/owner/repo/git/refs/heads/")) {
        patchCalls += 1;
        return patchCalls === 1
          ? { status: 422, body: { message: "Update is not a fast forward" } }
          : responders.patch;
      }
      return { status: 404, body: {} };
    });
    const apiBaseUrl = await fake.listen();
    try {
      const store = createGitHubRelayStore({ repo: "owner/repo", token: "ghp_multi_month", apiBaseUrl });
      const published = await store.publishDevice({
        deviceId: "aaaaaaaaaaaaaaaa",
        manifest: { schemaVersion: 1, deviceId: "aaaaaaaaaaaaaaaa", revision: 2, months: {} },
        changedMonths: [
          { month: "2026-11", snapshot: validSnapshot("aaaaaaaaaaaaaaaa", "2026-11") },
          { month: "2026-10", snapshot: validSnapshot("aaaaaaaaaaaaaaaa", "2026-10") },
        ],
      });
      assert.deepEqual(published.publishedMonths, ["2026-10", "2026-11"]);
      assert.equal(patchCalls, 2);
    } finally {
      await fake.close();
    }
  });

  it("publishes deletions and prunes removed months through the Git tree", async () => {
    const fake = createFakeGitHubServer({ repos: { "owner/repo": { private: true } } });
    const apiBaseUrl = await fake.listen();
    try {
      const store = createGitHubRelayStore({ repo: "owner/repo", token: "ghp_delete", apiBaseUrl });
      const snapshot = validSnapshot();
      const manifest = buildDeviceManifest({ deviceId: "aaaaaaaaaaaaaaaa", displayName: "Deleter", snapshots: [snapshot] });
      await store.publishDevice({
        deviceId: "aaaaaaaaaaaaaaaa",
        manifest,
        changedMonths: [{ month: "2026-10", snapshot }],
      });
      assert.equal(fake.repoStates.get("owner/repo").files.has("devices/aaaaaaaaaaaaaaaa/2026-10.json"), true);

      const removed = await store.publishDevice({
        deviceId: "aaaaaaaaaaaaaaaa",
        manifest: { ...manifest, revision: 2 },
        changedMonths: [],
        removedMonths: ["2026-10"],
      });
      assert.deepEqual(removed.removedMonths, ["2026-10"]);
      assert.equal(fake.repoStates.get("owner/repo").files.has("devices/aaaaaaaaaaaaaaaa/2026-10.json"), false);
    } finally {
      await fake.close();
    }
  });

  it("maps directory listing errors and filters device ids", async () => {
    let response = { status: 200, body: [] };
    const fake = createScriptedGitHub((op) => {
      if (op.path === "/repos/owner/repo") {
        return { status: 200, body: repoMetadata() };
      }
      if (op.path.startsWith("/repos/owner/repo/contents/")) {
        return response;
      }
      return { status: 404, body: {} };
    });
    const apiBaseUrl = await fake.listen();
    try {
      const store = createGitHubRelayStore({ repo: "owner/repo", token: "ghp_list", apiBaseUrl, prefix: "devices" });

      response = { status: 401, body: { message: "bad" } };
      await assert.rejects(
        () => store.listDeviceIds(),
        (err) => err instanceof GitHubStoreError && err.code === "GITHUB_AUTH_ERROR",
      );

      response = { status: 500, raw: "" };
      await assert.rejects(
        () => store.listDeviceIds(),
        (err) => err instanceof GitHubStoreError && err.code === "GITHUB_HTTP_ERROR",
      );

      response = { status: 200, raw: "{" };
      await assert.rejects(
        () => store.listDeviceIds(),
        (err) => err instanceof GitHubStoreError && err.code === "GITHUB_INVALID_PAYLOAD",
      );

      response = {
        status: 200,
        body: [
          { type: "dir", name: "aaaaaaaaaaaaaaaa" },
          { type: "dir", name: "zzz" },
          { type: "file", name: "bbbbbbbbbbbbbbbb" },
          null,
          { type: "dir", name: 42 },
        ],
      };
      const listed = await store.listDeviceIds();
      assert.deepEqual(listed.deviceIds, ["aaaaaaaaaaaaaaaa"]);
      assert.equal(listed.target.private, true);

      response = { status: 404, body: { message: "Not Found" } };
      assert.deepEqual((await store.listDeviceIds()).deviceIds, []);
    } finally {
      await fake.close();
    }
  });

  it("rejects invalid manifests with every documented validation error", async () => {
    let contents = { status: 404, body: { message: "Not Found" } };
    let blobResponse = { status: 200, body: { content: Buffer.from(JSON.stringify(repoMetadata())).toString("base64") } };
    const fake = createScriptedGitHub((op) => {
      if (op.path === "/repos/owner/repo") {
        return { status: 200, body: repoMetadata() };
      }
      if (op.path.startsWith("/repos/owner/repo/git/blobs/")) {
        return blobResponse;
      }
      if (op.path.startsWith("/repos/owner/repo/contents/")) {
        return contents;
      }
      return { status: 404, body: {} };
    });
    const apiBaseUrl = await fake.listen();
    try {
      const store = createGitHubRelayStore({ repo: "owner/repo", token: "ghp_manifest", apiBaseUrl });

      await assert.rejects(
        () => store.fetchDeviceManifest("zzz"),
        (err) => err instanceof GitHubStoreError && err.code === "INVALID_DEVICE_ID",
      );

      assert.equal((await store.fetchDeviceManifest("aaaaaaaaaaaaaaaa")).status, "missing");

      contents = { status: 401, body: { message: "bad" } };
      await assert.rejects(
        () => store.fetchDeviceManifest("aaaaaaaaaaaaaaaa"),
        (err) => err instanceof GitHubStoreError && err.code === "GITHUB_AUTH_ERROR",
      );

      contents = { status: 500, raw: "boom" };
      await assert.rejects(
        () => store.fetchDeviceManifest("aaaaaaaaaaaaaaaa"),
        (err) => err instanceof GitHubStoreError && err.code === "GITHUB_HTTP_ERROR",
      );

      contents = { status: 200, raw: "{" };
      await assert.rejects(
        () => store.fetchDeviceManifest("aaaaaaaaaaaaaaaa"),
        (err) => err instanceof GitHubStoreError && err.code === "GITHUB_INVALID_PAYLOAD",
      );

      // Envelope without content or blob SHA.
      contents = { status: 200, body: {} };
      await assert.rejects(
        () => store.fetchDeviceManifest("aaaaaaaaaaaaaaaa"),
        (err) => err instanceof GitHubStoreError && err.code === "GITHUB_INVALID_PAYLOAD",
      );

      // Blob fallback without a base64 content field.
      contents = { status: 200, body: { sha: "blob-sha" } };
      blobResponse = { status: 200, body: {} };
      await assert.rejects(
        () => store.fetchDeviceManifest("aaaaaaaaaaaaaaaa"),
        (err) => err instanceof GitHubStoreError && err.code === "GITHUB_INVALID_PAYLOAD",
      );

      // Inline content that decodes to invalid JSON.
      contents = { status: 200, body: encodeContentsEnvelope("{not json") };
      await assert.rejects(
        () => store.fetchDeviceManifest("aaaaaaaaaaaaaaaa"),
        (err) => err instanceof GitHubStoreError && err.code === "GITHUB_INVALID_PAYLOAD",
      );

      const manifestCases = [
        [[], "GITHUB_INVALID_PAYLOAD"],
        [{ schemaVersion: 2, deviceId: "aaaaaaaaaaaaaaaa", months: {} }, "GITHUB_UNSUPPORTED_SCHEMA"],
        [{ schemaVersion: 1, deviceId: "bbbbbbbbbbbbbbbb", months: {} }, "GITHUB_DEVICE_MISMATCH"],
        [{ schemaVersion: 1, deviceId: "aaaaaaaaaaaaaaaa", displayName: 5, months: {} }, "GITHUB_INVALID_PAYLOAD"],
        [{ schemaVersion: 1, deviceId: "aaaaaaaaaaaaaaaa", months: [] }, "GITHUB_INVALID_PAYLOAD"],
        [{ schemaVersion: 1, deviceId: "aaaaaaaaaaaaaaaa", months: { "2026-13": { sha256: "a".repeat(64) } } }, "GITHUB_INVALID_PAYLOAD"],
        [{ schemaVersion: 1, deviceId: "aaaaaaaaaaaaaaaa", months: { "2026-10": { sha256: "nope" } } }, "GITHUB_INVALID_PAYLOAD"],
      ];
      for (const [payload, code] of manifestCases) {
        contents = { status: 200, body: encodeContentsEnvelope(payload) };
        await assert.rejects(
          () => store.fetchDeviceManifest("aaaaaaaaaaaaaaaa"),
          (err) => err instanceof GitHubStoreError && err.code === code,
        );
      }

      // Happy path with an ETag-header-bearing response.
      contents = {
        status: 200,
        headers: { ETag: '"manifest-etag"' },
        body: encodeContentsEnvelope({ schemaVersion: 1, deviceId: "aaaaaaaaaaaaaaaa", months: {} }),
      };
      const ok = await store.fetchDeviceManifest("aaaaaaaaaaaaaaaa");
      assert.equal(ok.status, "ok");
      assert.equal(ok.etag, '"manifest-etag"');

      // Envelope without a blob sha and a response without an ETag header.
      contents = {
        status: 200,
        body: {
          type: "file",
          content: Buffer.from(JSON.stringify({ schemaVersion: 1, deviceId: "aaaaaaaaaaaaaaaa", months: {} }), "utf8").toString("base64"),
        },
      };
      const plain = await store.fetchDeviceManifest("aaaaaaaaaaaaaaaa");
      assert.equal(plain.etag, null);
      assert.equal(plain.sha, null);
    } finally {
      await fake.close();
    }
  });

  it("rejects invalid month snapshots with every documented validation error", async () => {
    let contents = { status: 200, body: encodeContentsEnvelope(validSnapshot()) };
    const fake = createScriptedGitHub((op) => {
      if (op.path === "/repos/owner/repo") {
        return { status: 200, body: repoMetadata() };
      }
      if (op.path.startsWith("/repos/owner/repo/contents/")) {
        return contents;
      }
      return { status: 404, body: {} };
    });
    const apiBaseUrl = await fake.listen();
    try {
      const store = createGitHubRelayStore({ repo: "owner/repo", token: "ghp_month", apiBaseUrl });

      await assert.rejects(
        () => store.fetchDeviceMonth("zzz", "2026-10"),
        (err) => err instanceof GitHubStoreError && err.code === "INVALID_DEVICE_ID",
      );
      await assert.rejects(
        () => store.fetchDeviceMonth("aaaaaaaaaaaaaaaa", "2026-13"),
        (err) => err instanceof GitHubStoreError && err.code === "INVALID_MONTH",
      );

      // ETag match returns 304 without reading a body.
      contents = { status: 304 };
      const notModified = await store.fetchDeviceMonth("aaaaaaaaaaaaaaaa", "2026-10", { etag: '"month-etag"' });
      assert.equal(notModified.status, "not_modified");

      contents = { status: 401, body: { message: "bad" } };
      await assert.rejects(
        () => store.fetchDeviceMonth("aaaaaaaaaaaaaaaa", "2026-10"),
        (err) => err instanceof GitHubStoreError && err.code === "GITHUB_AUTH_ERROR",
      );

      contents = { status: 500, raw: "boom" };
      await assert.rejects(
        () => store.fetchDeviceMonth("aaaaaaaaaaaaaaaa", "2026-10"),
        (err) => err instanceof GitHubStoreError && err.code === "GITHUB_HTTP_ERROR",
      );

      contents = { status: 200, raw: "{" };
      await assert.rejects(
        () => store.fetchDeviceMonth("aaaaaaaaaaaaaaaa", "2026-10"),
        (err) => err instanceof GitHubStoreError && err.code === "GITHUB_INVALID_PAYLOAD",
      );

      const base = validSnapshot();
      const day = "2026-10-20";
      const variant = (mutator) => {
        const copy = clone(base);
        mutator(copy);
        return copy;
      };

      const cases = [
        [[], "GITHUB_INVALID_PAYLOAD"],
        [{ ...clone(base), schemaVersion: 2 }, "GITHUB_UNSUPPORTED_SCHEMA"],
        [{ ...clone(base), deviceId: "bbbbbbbbbbbbbbbb" }, "GITHUB_DEVICE_MISMATCH"],
        [{ ...clone(base), month: "2026-11" }, "GITHUB_MONTH_MISMATCH"],
        [variant((snap) => { snap.days = []; }), "GITHUB_INVALID_PAYLOAD"],
        [variant((snap) => { snap.days["2026-13-01"] = clone(snap.days[day]); }), "GITHUB_INVALID_PAYLOAD"],
        [variant((snap) => { snap.days[day] = null; }), "GITHUB_INVALID_PAYLOAD"],
        [variant((snap) => { snap.days[day].input = -1; }), "GITHUB_INVALID_PAYLOAD"],
        [variant((snap) => { snap.days[day].byModel = []; }), "GITHUB_INVALID_PAYLOAD"],
        [variant((snap) => { snap.days[day].byModel = { model_a: null }; }), "GITHUB_INVALID_PAYLOAD"],
        [variant((snap) => { snap.days[day].byModel = { model_a: { calls: -1 } }; }), "GITHUB_INVALID_PAYLOAD"],
      ];
      for (const [payload, code] of cases) {
        contents = { status: 200, body: encodeContentsEnvelope(payload) };
        await assert.rejects(
          () => store.fetchDeviceMonth("aaaaaaaaaaaaaaaa", "2026-10"),
          (err) => err instanceof GitHubStoreError && err.code === code,
        );
      }

      contents = { status: 200, body: encodeContentsEnvelope(base) };
      const ok = await store.fetchDeviceMonth("aaaaaaaaaaaaaaaa", "2026-10");
      assert.equal(ok.status, "ok");
      assert.equal(ok.snapshot.days[day].input, 100);

      // Envelope without a blob sha and a response without an ETag header.
      contents = {
        status: 200,
        body: { type: "file", content: Buffer.from(JSON.stringify(base), "utf8").toString("base64") },
      };
      const plain = await store.fetchDeviceMonth("aaaaaaaaaaaaaaaa", "2026-10");
      assert.equal(plain.etag, null);
      assert.equal(plain.sha, null);
    } finally {
      await fake.close();
    }
  });

  it("accepts an empty private repo on its default branch and auto-initializes on first publish", async () => {
    const fake = createFakeGitHubServer({
      expectedToken: TOKEN,
      repos: {
        "owner/empty-stats": { private: true, empty: true, defaultBranch: "main" },
      },
    });
    const apiBaseUrl = await fake.listen();
    try {
      const customBranchStore = createGitHubRelayStore({
        repo: "owner/empty-stats",
        branch: "dev",
        token: TOKEN,
        apiBaseUrl,
      });
      const customConn = await customBranchStore.testConnection();
      assert.equal(customConn.ok, false);
      assert.equal(customConn.code, "BRANCH_NOT_FOUND");
      assert.equal(customConn.emptyRepo, true);

      const oct = buildMonthlySnapshot({
        deviceId: "aaaaaaaaaaaaaaaa",
        month: "2026-10",
        rows: [
          normalizeFeedRow({
            id: "r1",
            t: "2026-10-20T10:00:00Z",
            agent: "claude",
            provider: "anthropic",
            model: "claude-sonnet-4",
            in: 100,
            out: 50,
            cache_read: 0,
            cache_write: 0,
            cost: 0.01,
            status: 200,
          }, { timeZone: "UTC" }),
        ],
      });
      const manifest = buildDeviceManifest({
        deviceId: "aaaaaaaaaaaaaaaa",
        displayName: "Fresh Machine",
        snapshots: [oct.snapshot],
      });

      await assert.rejects(
        () => customBranchStore.publishDevice({
          deviceId: "aaaaaaaaaaaaaaaa",
          manifest,
          changedMonths: [{ month: "2026-10", snapshot: oct.snapshot }],
        }),
        (err) => err instanceof GitHubStoreError && err.code === "BRANCH_NOT_FOUND",
      );
      assert.equal(fake.operations.some((op) => op.method === "PUT"), false);

      // Default branch on empty repo passes testConnection without mutating the repo.
      const store = createGitHubRelayStore({ repo: "owner/empty-stats", token: TOKEN, apiBaseUrl });
      const connBefore = await store.testConnection();
      assert.equal(connBefore.ok, true);
      assert.equal(connBefore.branch, "main");
      assert.equal(connBefore.branchExists, false);
      assert.equal(connBefore.emptyRepo, true);
      assert.equal(fake.operations.some((op) => op.method === "PUT"), false);

      // Listing devices on an empty repo returns empty rather than failing.
      const listedBefore = await store.listDeviceIds();
      assert.deepEqual(listedBefore.deviceIds, []);

      // First publish initializes via Contents API (omitting branch), then commits atomically.
      const published = await store.publishDevice({
        deviceId: "aaaaaaaaaaaaaaaa",
        manifest,
        changedMonths: [{ month: "2026-10", snapshot: oct.snapshot }],
      });
      assert.deepEqual(published.publishedMonths, ["2026-10"]);
      assert.ok(published.commitSha);
      assert.equal(
        fake.operations.some((op) => op.method === "PUT" && op.path === "/repos/owner/empty-stats/contents/devices/README.md"),
        true,
      );

      const connAfter = await store.testConnection();
      assert.equal(connAfter.ok, true);
      assert.equal(connAfter.branchExists, true);
      assert.equal(connAfter.emptyRepo, false);

      const listedAfter = await store.listDeviceIds();
      assert.deepEqual(listedAfter.deviceIds, ["aaaaaaaaaaaaaaaa"]);
    } finally {
      await fake.close();
    }
  });

  it("handles concurrent empty-repo initialization races and surfaces init write errors", async () => {
    let refCalls = 0;
    let initStatus = 409;
    let initBody = { message: "Conflict" };
    const fake = createScriptedGitHub((op) => {
      if (op.path === "/repos/owner/repo") {
        return { status: 200, body: repoMetadata() };
      }
      if (op.method === "GET" && op.path === "/repos/owner/repo/git/ref/heads/main") {
        refCalls += 1;
        if (refCalls === 1) {
          return { status: 409, body: { message: "Git Repository is empty." } };
        }
        return { status: 200, body: { object: { sha: "head-after-race" } } };
      }
      if (op.method === "PUT" && op.path === "/repos/owner/repo/contents/devices/README.md") {
        assert.equal(JSON.parse(op.rawBody).branch, undefined, "PUT /contents must omit branch when initializing an empty repo");
        return { status: initStatus, body: initBody };
      }
      if (op.method === "GET" && op.path === "/repos/owner/repo/git/commits/head-after-race") {
        return { status: 200, body: { tree: { sha: "tree-after-race" } } };
      }
      if (op.method === "POST" && op.path === "/repos/owner/repo/git/blobs") {
        return { status: 201, body: { sha: "blob-sha" } };
      }
      if (op.method === "POST" && op.path === "/repos/owner/repo/git/trees") {
        return { status: 201, body: { sha: "new-tree" } };
      }
      if (op.method === "POST" && op.path === "/repos/owner/repo/git/commits") {
        return { status: 201, body: { sha: "new-commit" } };
      }
      if (op.method === "PATCH" && op.path === "/repos/owner/repo/git/refs/heads/main") {
        return { status: 200, body: { object: { sha: "new-commit" } } };
      }
      return { status: 404, body: {} };
    });
    const apiBaseUrl = await fake.listen();
    try {
      const store = createGitHubRelayStore({ repo: "owner/repo", token: "ghp_race", apiBaseUrl });
      const manifest = { schemaVersion: 1, deviceId: "aaaaaaaaaaaaaaaa", revision: 1, months: {} };

      // 409/422 from concurrent initialization should fall through to Git Data API publish.
      const raced409 = await store.publishDevice({ deviceId: "aaaaaaaaaaaaaaaa", manifest });
      assert.equal(raced409.commitSha, "new-commit");

      refCalls = 0;
      initStatus = 422;
      initBody = { message: 'Invalid request.\n\n"sha" wasn\'t supplied.' };
      const raced422 = await store.publishDevice({ deviceId: "aaaaaaaaaaaaaaaa", manifest });
      assert.equal(raced422.commitSha, "new-commit");

      // 403 and 500 during initialization must fail explicitly.
      refCalls = 0;
      initStatus = 403;
      initBody = { message: "Resource not accessible by personal access token" };
      await assert.rejects(
        () => store.publishDevice({ deviceId: "aaaaaaaaaaaaaaaa", manifest }),
        (err) => err instanceof GitHubStoreError && err.code === "GITHUB_FORBIDDEN" && err.status === 403,
      );

      refCalls = 0;
      initStatus = 500;
      initBody = { message: "Internal Server Error" };
      await assert.rejects(
        () => store.publishDevice({ deviceId: "aaaaaaaaaaaaaaaa", manifest }),
        (err) => err instanceof GitHubStoreError && err.code === "GITHUB_HTTP_ERROR" && err.status === 500,
      );
    } finally {
      await fake.close();
    }
  });

  it("enumerates device IDs authoritatively from Git trees and fails closed on truncation or invalid payloads", async () => {
    const fake = createFakeGitHubServer({
      expectedToken: TOKEN,
      repos: {
        "owner/multi-prefix": { private: true, defaultBranch: "main" },
        "owner/empty-repo": { private: true, empty: true, defaultBranch: "main" },
        "owner/missing-branch": { private: true, branchExists: false, defaultBranch: "main" },
        "owner/truncated": { private: true, truncateTrees: true, defaultBranch: "main" },
        "owner/file-prefix": { private: true, defaultBranch: "main" },
      },
    });
    fake.seedFile("owner/multi-prefix", "team/sub/devices/aaaaaaaaaaaaaaaa/manifest.json", { schemaVersion: 1 });
    fake.seedFile("owner/multi-prefix", "team/sub/devices/bbbbbbbbbbbbbbbb/manifest.json", { schemaVersion: 1 });
    fake.seedFile("owner/multi-prefix", "team/sub/devices/README.md", "note");
    fake.seedFile("owner/file-prefix", "devices", "not-a-directory");
    fake.seedFile("owner/truncated", "devices/cccccccccccccccc/manifest.json", { schemaVersion: 1 });

    const apiBaseUrl = await fake.listen();
    try {
      const store = createGitHubRelayStore({
        repo: "owner/multi-prefix",
        prefix: "team/sub/devices",
        token: TOKEN,
        apiBaseUrl,
      });
      const res = await store.listAuthoritativeDeviceIds();
      assert.equal(res.authoritative, true);
      assert.equal(res.emptyRepo, false);
      assert.deepEqual(res.deviceIds, ["aaaaaaaaaaaaaaaa", "bbbbbbbbbbbbbbbb"]);

      const absentPrefix = createGitHubRelayStore({
        repo: "owner/multi-prefix",
        prefix: "other/missing",
        token: TOKEN,
        apiBaseUrl,
      });
      const emptyPrefixRes = await absentPrefix.listAuthoritativeDeviceIds();
      assert.equal(emptyPrefixRes.authoritative, true);
      assert.deepEqual(emptyPrefixRes.deviceIds, []);

      const emptyStore = createGitHubRelayStore({ repo: "owner/empty-repo", token: TOKEN, apiBaseUrl });
      const emptyRes = await emptyStore.listAuthoritativeDeviceIds();
      assert.equal(emptyRes.authoritative, false);
      assert.equal(emptyRes.emptyRepo, true);
      assert.deepEqual(emptyRes.deviceIds, []);

      const missingBranch = createGitHubRelayStore({ repo: "owner/missing-branch", token: TOKEN, apiBaseUrl });
      await assert.rejects(
        () => missingBranch.listAuthoritativeDeviceIds(),
        { code: "BRANCH_NOT_FOUND" },
      );

      const filePrefix = createGitHubRelayStore({ repo: "owner/file-prefix", prefix: "devices", token: TOKEN, apiBaseUrl });
      await assert.rejects(
        () => filePrefix.listAuthoritativeDeviceIds(),
        { code: "GITHUB_INVALID_PREFIX_TARGET" },
      );

      const truncatedStore = createGitHubRelayStore({ repo: "owner/truncated", prefix: "devices", token: TOKEN, apiBaseUrl });
      await assert.rejects(
        () => truncatedStore.listAuthoritativeDeviceIds(),
        { code: "GITHUB_TREE_TRUNCATED" },
      );
    } finally {
      await fake.close();
    }

    let badRefMode = "missing-sha";
    const scripted = createScriptedGitHub((op) => {
      if (op.path === "/repos/owner/bad") {
        return { status: 200, body: repoMetadata() };
      }
      if (op.path === "/repos/owner/bad/git/ref/heads/main") {
        return badRefMode === "missing-sha"
          ? { status: 200, body: { object: {} } }
          : { status: 200, body: { object: { sha: "commit-1" } } };
      }
      if (op.path === "/repos/owner/bad/git/commits/commit-1") {
        return badRefMode === "missing-tree"
          ? { status: 200, body: { tree: {} } }
          : { status: 200, body: { tree: { sha: "tree-1" } } };
      }
      if (op.path === "/repos/owner/bad/git/trees/tree-1") {
        return { status: 200, body: { truncated: false, tree: "not-array" } };
      }
      return { status: 404, body: {} };
    });
    const badBase = await scripted.listen();
    try {
      const store = createGitHubRelayStore({ repo: "owner/bad", token: TOKEN, apiBaseUrl: badBase });
      await assert.rejects(() => store.listAuthoritativeDeviceIds(), { code: "GITHUB_INVALID_PAYLOAD" });
      badRefMode = "missing-tree";
      await assert.rejects(() => store.listAuthoritativeDeviceIds(), { code: "GITHUB_INVALID_PAYLOAD" });
      badRefMode = "bad-tree";
      await assert.rejects(() => store.listAuthoritativeDeviceIds(), { code: "GITHUB_INVALID_PAYLOAD" });
    } finally {
      await scripted.close();
    }
  });

  it("attaches allowlisted stage metadata to GitHubStoreError across all relay flows", async () => {
    const baseErr = new GitHubStoreError("GITHUB_HTTP_ERROR", "fail");
    assert.equal(baseErr.status, null);
    assert.equal(baseErr.stage, null);

    // Pre-network validation stage
    const offlineStore = createGitHubRelayStore({
      repo: "owner/repo",
      token: "ghp_stage_validate",
      apiBaseUrl: "http://127.0.0.1:1",
    });
    await assert.rejects(
      () => offlineStore.publishDevice({
        deviceId: "aaaaaaaaaaaaaaaa",
        manifest: { schemaVersion: 1, deviceId: "aaaaaaaaaaaaaaaa", revision: 1, months: {} },
        changedMonths: [{ month: "2026-99", snapshot: {} }],
      }),
      (err) => err instanceof GitHubStoreError && err.code === "INVALID_MONTH" && err.stage === "validate",
    );

    // Publish pipeline stages: get_ref, get_commit, create_blob, create_tree, create_commit, update_ref
    await assert.rejects(
      () => runPublish({ meta: { status: 403, body: { message: "forbidden" } } }),
      (err) => err instanceof GitHubStoreError && err.stage === "verify_repo" && err.status === 403,
    );
    await assert.rejects(
      () => runPublish({ ref: { status: 500, body: { message: "ref err" } } }),
      (err) => err instanceof GitHubStoreError && err.stage === "get_ref" && err.status === 500,
    );
    await assert.rejects(
      () => runPublish({ commit: { status: 500, body: { message: "commit err" } } }),
      (err) => err instanceof GitHubStoreError && err.stage === "get_commit" && err.status === 500,
    );
    await assert.rejects(
      () => runPublish({ blob: { status: 500, body: { message: "blob err" } } }),
      (err) => err instanceof GitHubStoreError && err.stage === "create_blob" && err.status === 500,
    );
    await assert.rejects(
      () => runPublish({ tree: { status: 500, body: { message: "tree err" } } }),
      (err) => err instanceof GitHubStoreError && err.stage === "create_tree" && err.status === 500,
    );
    await assert.rejects(
      () => runPublish({ newCommit: { status: 500, body: { message: "new commit err" } } }),
      (err) => err instanceof GitHubStoreError && err.stage === "create_commit" && err.status === 500,
    );
    await assert.rejects(
      () => runPublish({ patch: { status: 500, body: { message: "patch err" } } }),
      (err) => err instanceof GitHubStoreError && err.stage === "update_ref" && err.status === 500,
    );

    // Read/list/fetch/init_repo/fetch_blob stages
    let mode = "init_repo";
    const fake = createScriptedGitHub((op) => {
      if (op.path === "/repos/owner/repo") {
        return { status: 200, body: repoMetadata() };
      }
      if (op.method === "GET" && op.path === "/repos/owner/repo/git/ref/heads/main") {
        if (mode === "init_repo") {
          return { status: 409, body: { message: "Git Repository is empty." } };
        }
        return { status: 200, body: { object: { sha: "commit-1" } } };
      }
      if (op.method === "PUT" && op.path === "/repos/owner/repo/contents/devices/README.md") {
        return { status: 403, body: { message: "denied" } };
      }
      if (op.method === "GET" && op.path === "/repos/owner/repo/git/commits/commit-1") {
        return { status: 200, body: { tree: { sha: "tree-1" } } };
      }
      if (op.method === "GET" && op.path === "/repos/owner/repo/git/trees/tree-1") {
        return { status: 502, body: { message: "bad gateway" } };
      }
      if (op.method === "GET" && op.path === "/repos/owner/repo/contents/devices") {
        return { status: 503, body: { message: "unavailable" } };
      }
      if (op.method === "GET" && op.path === "/repos/owner/repo/contents/devices/aaaaaaaaaaaaaaaa/manifest.json") {
        return { status: 403, body: { message: "forbidden" } };
      }
      if (op.method === "GET" && op.path === "/repos/owner/repo/contents/devices/aaaaaaaaaaaaaaaa/2026-10.json") {
        if (mode === "fetch_blob") {
          return { status: 200, body: { sha: "blob-123" } };
        }
        return { status: 500, body: { message: "month err" } };
      }
      if (op.method === "GET" && op.path === "/repos/owner/repo/git/blobs/blob-123") {
        return { status: 500, body: { message: "blob err" } };
      }
      return { status: 404, body: {} };
    });
    const apiBaseUrl = await fake.listen();
    try {
      const store = createGitHubRelayStore({ repo: "owner/repo", token: "ghp_stages", apiBaseUrl });

      await assert.rejects(
        () => store.publishDevice({
          deviceId: "aaaaaaaaaaaaaaaa",
          manifest: { schemaVersion: 1, deviceId: "aaaaaaaaaaaaaaaa", revision: 1, months: {} },
        }),
        (err) => err instanceof GitHubStoreError && err.code === "GITHUB_FORBIDDEN" && err.status === 403 && err.stage === "init_repo",
      );

      mode = "other";
      await assert.rejects(
        () => store.listAuthoritativeDeviceIds(),
        (err) => err instanceof GitHubStoreError && err.code === "GITHUB_HTTP_ERROR" && err.status === 502 && err.stage === "get_tree",
      );
      await assert.rejects(
        () => store.listDeviceIds(),
        (err) => err instanceof GitHubStoreError && err.code === "GITHUB_HTTP_ERROR" && err.status === 503 && err.stage === "list_devices",
      );
      await assert.rejects(
        () => store.fetchDeviceManifest("aaaaaaaaaaaaaaaa"),
        (err) => err instanceof GitHubStoreError && err.code === "GITHUB_HTTP_ERROR" && err.status === 403 && err.stage === "fetch_manifest",
      );
      await assert.rejects(
        () => store.fetchDeviceMonth("aaaaaaaaaaaaaaaa", "2026-10"),
        (err) => err instanceof GitHubStoreError && err.code === "GITHUB_HTTP_ERROR" && err.status === 500 && err.stage === "fetch_month",
      );

      mode = "fetch_blob";
      await assert.rejects(
        () => store.fetchDeviceMonth("aaaaaaaaaaaaaaaa", "2026-10"),
        (err) => err instanceof GitHubStoreError && err.code === "GITHUB_HTTP_ERROR" && err.status === 500 && err.stage === "fetch_blob",
      );
    } finally {
      await fake.close();
    }
  });

  it("validates manifest hoursSha256 and snapshot hours with backward-compatible content hashing", async () => {
    const deviceId = "aaaaaaaaaaaaaaaa";
    const month = "2026-10";
    const snapWithHours = buildMonthlySnapshot({
      deviceId,
      month,
      rows: [normalizeFeedRow({
        id: "hr_1",
        t: "2026-10-20T10:00:00Z",
        agent: "claude",
        provider: "anthropic",
        model: "claude-sonnet-4",
        in: 100,
        out: 50,
        cache_read: 20,
        cache_write: 5,
        cost: 0.01,
        status: 200,
      }, { timeZone: "UTC" })],
      updatedAt: "2026-10-20T10:05:00.000Z",
    }).snapshot;
    const legacySnap = buildMonthlySnapshot({
      deviceId,
      month,
      rows: [normalizeFeedRow({
        id: "hr_1",
        t: "2026-10-20T10:00:00Z",
        agent: "claude",
        provider: "anthropic",
        model: "claude-sonnet-4",
        in: 100,
        out: 50,
        cache_read: 20,
        cache_write: 5,
        cost: 0.01,
        status: 200,
      }, { timeZone: "UTC" })],
      updatedAt: "2026-10-20T10:05:00.000Z",
      includeHours: false,
    }).snapshot;

    const sha256 = computeMonthContentHash(snapWithHours);
    const hoursSha256 = computeMonthHoursHash(snapWithHours);
    assert.equal(sha256, computeMonthContentHash(legacySnap));
    assert.match(hoursSha256, /^[0-9a-f]{64}$/);

    // Manifest accepts both legacy (no hoursSha256) and new (with valid hoursSha256).
    const legacyManifest = { schemaVersion: 1, deviceId, months: { [month]: { sha256, days: 1, calls: 1 } } };
    assert.equal(validateRemoteManifest(legacyManifest, deviceId), legacyManifest);
    const newManifest = buildDeviceManifest({ deviceId, snapshots: [snapWithHours] });
    assert.equal(validateRemoteManifest(newManifest, deviceId), newManifest);

    for (const badHoursHash of [null, 123, "short", "z".repeat(64)]) {
      assert.throws(
        () => validateRemoteManifest({
          schemaVersion: 1,
          deviceId,
          months: { [month]: { sha256, hoursSha256: badHoursHash } },
        }, deviceId),
        { code: "GITHUB_INVALID_PAYLOAD" },
      );
    }

    // Legacy 0.5.7 reader (expectedSha256 only) accepts snapshots containing hours.
    assert.equal(validateRemoteMonthSnapshot(snapWithHours, deviceId, month, sha256), snapWithHours);
    // New reader checks both sha256 and hoursSha256, and allows days: {} when hours is populated.
    assert.equal(validateRemoteMonthSnapshot(snapWithHours, deviceId, month, sha256, hoursSha256), snapWithHours);
    const hoursOnlySnap = { ...clone(snapWithHours), days: {} };
    assert.equal(
      validateRemoteMonthSnapshot(hoursOnlySnap, deviceId, month, computeMonthContentHash(hoursOnlySnap), hoursSha256),
      hoursOnlySnap,
    );

    // Rejects tampered hours or missing hours when expectedHoursSha256 is given.
    const tamperedHours = clone(snapWithHours);
    tamperedHours.hours["2026-10-20T10"].input = 9999;
    assert.throws(
      () => validateRemoteMonthSnapshot(tamperedHours, deviceId, month, sha256, hoursSha256),
      { code: "GITHUB_HASH_MISMATCH" },
    );
    assert.throws(
      () => validateRemoteMonthSnapshot(legacySnap, deviceId, month, sha256, hoursSha256),
      { code: "GITHUB_HASH_MISMATCH" },
    );

    // Rejects malformed hours keys, buckets, metrics, and breakdowns.
    const badHourVariants = [
      { ...clone(snapWithHours), hours: null },
      { ...clone(snapWithHours), hours: [] },
      { ...clone(snapWithHours), hours: { "2026-10-20T24": clone(snapWithHours.hours["2026-10-20T10"]) } },
      { ...clone(snapWithHours), hours: { "2026-02-31T10": clone(snapWithHours.hours["2026-10-20T10"]) } },
      { ...clone(snapWithHours), hours: { "2026-11-01T10": clone(snapWithHours.hours["2026-10-20T10"]) } },
      { ...clone(snapWithHours), hours: { "2026-10-20T10": null } },
      {
        ...clone(snapWithHours),
        hours: { "2026-10-20T10": { ...clone(snapWithHours.hours["2026-10-20T10"]), input: -5 } },
      },
      {
        ...clone(snapWithHours),
        hours: { "2026-10-20T10": { ...clone(snapWithHours.hours["2026-10-20T10"]), byModel: [] } },
      },
    ];
    for (const badSnap of badHourVariants) {
      assert.throws(
        () => validateRemoteMonthSnapshot(badSnap, deviceId, month),
        { code: "GITHUB_INVALID_PAYLOAD" },
      );
    }

    // End-to-end fetchDeviceMonth enforces expectedHoursSha256 over HTTP.
    let contents = { status: 200, body: encodeContentsEnvelope(tamperedHours) };
    const fake = createScriptedGitHub((op) => {
      if (op.path === "/repos/owner/repo") {
        return { status: 200, body: repoMetadata() };
      }
      if (op.path.startsWith("/repos/owner/repo/contents/")) {
        return contents;
      }
      return { status: 404, body: {} };
    });
    const apiBaseUrl = await fake.listen();
    try {
      const store = createGitHubRelayStore({ repo: "owner/repo", token: "ghp_hours", apiBaseUrl });
      await assert.rejects(
        () => store.fetchDeviceMonth(deviceId, month, { expectedSha256: sha256, expectedHoursSha256: hoursSha256 }),
        { code: "GITHUB_HASH_MISMATCH" },
      );
      contents = { status: 200, body: encodeContentsEnvelope(snapWithHours) };
      const fetched = await store.fetchDeviceMonth(deviceId, month, {
        expectedSha256: sha256,
        expectedHoursSha256: hoursSha256,
      });
      assert.equal(fetched.status, "ok");
      assert.equal(fetched.snapshot.hours["2026-10-20T10"].input, 100);
    } finally {
      await fake.close();
    }
  });

  it("reuses pre-verified target on attempt 0, creates blobs concurrently in deterministic tree order, and re-verifies on CAS retry", async () => {
    let metaCalls = 0;
    let patchCalls = 0;
    let treeBody = null;
    let inFlightBlobs = 0;
    let maxConcurrentBlobs = 0;
    const pendingBlobs = [];
    const responders = publishResponders();

    const fake = createScriptedGitHub(async (op) => {
      if (op.method === "GET" && op.path === "/repos/owner/repo") {
        metaCalls += 1;
        return responders.meta;
      }
      if (op.method === "GET" && op.path.startsWith("/repos/owner/repo/git/ref/heads/")) {
        return responders.ref;
      }
      if (op.method === "GET" && op.path.startsWith("/repos/owner/repo/git/commits/")) {
        return responders.commit;
      }
      if (op.method === "POST" && op.path === "/repos/owner/repo/git/blobs") {
        inFlightBlobs += 1;
        maxConcurrentBlobs = Math.max(maxConcurrentBlobs, inFlightBlobs);
        const decoded = JSON.parse(Buffer.from(JSON.parse(op.rawBody).content, "base64").toString("utf8"));
        const name = decoded.month || "manifest";
        await new Promise((resolve) => {
          const timer = setTimeout(() => {
            const idx = pendingBlobs.findIndex((item) => item.name === name);
            if (idx >= 0) {
              pendingBlobs.splice(idx, 1);
            }
            resolve();
          }, 30);
          pendingBlobs.push({
            name,
            resolve: () => {
              clearTimeout(timer);
              resolve();
            },
          });
          if (pendingBlobs.length === 3) {
            // Resolve out of order: manifest first, then 2026-11, then 2026-10.
            const order = ["manifest", "2026-11", "2026-10"];
            for (const targetName of order) {
              const idx = pendingBlobs.findIndex((item) => item.name === targetName);
              if (idx >= 0) {
                const [item] = pendingBlobs.splice(idx, 1);
                item.resolve();
              }
            }
          }
        });
        inFlightBlobs -= 1;
        return { status: 201, body: { sha: `blob-${name}` } };
      }
      if (op.method === "POST" && op.path === "/repos/owner/repo/git/trees") {
        treeBody = JSON.parse(op.rawBody);
        return responders.tree;
      }
      if (op.method === "POST" && op.path === "/repos/owner/repo/git/commits") {
        return responders.newCommit;
      }
      if (op.method === "PATCH" && op.path.startsWith("/repos/owner/repo/git/refs/heads/")) {
        patchCalls += 1;
        return patchCalls === 1
          ? { status: 422, body: { message: "Update is not a fast forward" } }
          : responders.patch;
      }
      return { status: 404, body: {} };
    });
    const apiBaseUrl = await fake.listen();
    try {
      const store = createGitHubRelayStore({ repo: "owner/repo", token: TOKEN, apiBaseUrl });
      const verified = await store.verifyPrivateRepo({ requirePush: true });
      metaCalls = 0;

      const snapOct = validSnapshot("aaaaaaaaaaaaaaaa", "2026-10");
      const snapNov = validSnapshot("aaaaaaaaaaaaaaaa", "2026-11");
      const manifest = buildDeviceManifest({
        deviceId: "aaaaaaaaaaaaaaaa",
        displayName: "Parallel",
        snapshots: [snapOct, snapNov],
      });

      const published = await store.publishDevice({
        deviceId: "aaaaaaaaaaaaaaaa",
        manifest,
        changedMonths: [
          { month: "2026-11", snapshot: snapNov },
          { month: "2026-10", snapshot: snapOct },
        ],
        removedMonths: ["2026-09"],
        verified,
      });

      assert.equal(published.commitSha, "commit-sha");
      assert.equal(maxConcurrentBlobs, 3, "blobs must upload concurrently");
      assert.deepEqual(
        treeBody.tree.map((entry) => ({ path: entry.path, sha: entry.sha })),
        [
          { path: "devices/aaaaaaaaaaaaaaaa/2026-10.json", sha: "blob-2026-10" },
          { path: "devices/aaaaaaaaaaaaaaaa/2026-11.json", sha: "blob-2026-11" },
          { path: "devices/aaaaaaaaaaaaaaaa/manifest.json", sha: "blob-manifest" },
          { path: "devices/aaaaaaaaaaaaaaaa/2026-09.json", sha: null },
        ],
      );
      // Attempt 0 skips initial verify (reuses `verified`) + runs pre-PATCH verify (1),
      // Attempt 1 (CAS retry) runs initial verify (1) + pre-PATCH verify (1) = 3 total.
      assert.equal(metaCalls, 3);
    } finally {
      await fake.close();
    }
  });

  it("short-circuits listAuthoritativeDeviceIds on 304 and matching headCommitSha while preserving private-repo gate", async () => {
    const fake = createFakeGitHubServer({
      expectedToken: TOKEN,
      repos: {
        "owner/short-circuit": { private: true, defaultBranch: "main" },
      },
    });
    fake.seedFile("owner/short-circuit", "devices/aaaaaaaaaaaaaaaa/manifest.json", { schemaVersion: 1 });

    const apiBaseUrl = await fake.listen();
    try {
      const store = createGitHubRelayStore({ repo: "owner/short-circuit", token: TOKEN, apiBaseUrl });
      const initial = await store.listAuthoritativeDeviceIds();
      assert.equal(initial.authoritative, true);
      assert.equal(initial.unchanged, false);
      assert.equal(initial.emptyRepo, false);
      assert.equal(isGitCommitSha(initial.headCommitSha), true);
      assert.equal(typeof initial.refEtag, "string");
      assert.ok(initial.refEtag.length > 0);
      assert.deepEqual(initial.deviceIds, ["aaaaaaaaaaaaaaaa"]);

      // 304 Not Modified via refEtag + knownHeadCommitSha skips commit and tree fetches.
      fake.operations.length = 0;
      const hit304 = await store.listAuthoritativeDeviceIds({
        knownHeadCommitSha: initial.headCommitSha,
        refEtag: initial.refEtag,
      });
      assert.equal(hit304.authoritative, true);
      assert.equal(hit304.unchanged, true);
      assert.equal(hit304.emptyRepo, false);
      assert.equal(hit304.headCommitSha, initial.headCommitSha);
      assert.equal(hit304.refEtag, initial.refEtag);
      assert.equal(hit304.deviceIds, null);
      assert.deepEqual(
        fake.operations.map((op) => op.path),
        [
          "/repos/owner/short-circuit",
          "/repos/owner/short-circuit/git/ref/heads/main",
        ],
      );

      // 200 OK with same headCommitSha (no refEtag) also short-circuits before commit/tree fetches.
      fake.operations.length = 0;
      const hitSameSha = await store.listAuthoritativeDeviceIds({
        knownHeadCommitSha: initial.headCommitSha,
      });
      assert.equal(hitSameSha.authoritative, true);
      assert.equal(hitSameSha.unchanged, true);
      assert.equal(hitSameSha.headCommitSha, initial.headCommitSha);
      assert.equal(hitSameSha.refEtag, initial.refEtag);
      assert.equal(hitSameSha.deviceIds, null);
      assert.deepEqual(
        fake.operations.map((op) => op.path),
        [
          "/repos/owner/short-circuit",
          "/repos/owner/short-circuit/git/ref/heads/main",
        ],
      );

      // Invalid knownHeadCommitSha must never short-circuit or send If-None-Match.
      fake.operations.length = 0;
      const invalidKnown = await store.listAuthoritativeDeviceIds({
        knownHeadCommitSha: "not-a-sha",
        refEtag: initial.refEtag,
      });
      assert.equal(invalidKnown.unchanged, false);
      assert.deepEqual(invalidKnown.deviceIds, ["aaaaaaaaaaaaaaaa"]);

      // Advancing HEAD invalidates the old ETag and walks the updated tree.
      fake.seedFile("owner/short-circuit", "devices/bbbbbbbbbbbbbbbb/manifest.json", { schemaVersion: 1 });
      const advanced = await store.listAuthoritativeDeviceIds({
        knownHeadCommitSha: initial.headCommitSha,
        refEtag: initial.refEtag,
      });
      assert.equal(advanced.authoritative, true);
      assert.equal(advanced.unchanged, false);
      assert.notEqual(advanced.headCommitSha, initial.headCommitSha);
      assert.notEqual(advanced.refEtag, initial.refEtag);
      assert.deepEqual(advanced.deviceIds, ["aaaaaaaaaaaaaaaa", "bbbbbbbbbbbbbbbb"]);

      // Strict private-repo gate must still fail closed before any ref check.
      fake.repoStates.get("owner/short-circuit").private = false;
      await assert.rejects(
        () => store.listAuthoritativeDeviceIds({
          knownHeadCommitSha: advanced.headCommitSha,
          refEtag: advanced.refEtag,
        }),
        { code: "PUBLIC_REPO_REFUSED" },
      );
    } finally {
      await fake.close();
    }

    // Scripted fallback coverage: 304 without ETag header preserves passed refEtag (or null),
    // and 200 without ETag header returns refEtag: null.
    const sha = "d".repeat(40);
    let refReply = { status: 304 };
    const scripted = createScriptedGitHub((op) => {
      if (op.path === "/repos/owner/scripted") {
        return { status: 200, body: repoMetadata() };
      }
      if (op.path === "/repos/owner/scripted/git/ref/heads/main") {
        return refReply;
      }
      return { status: 404, body: {} };
    });
    const scriptedBase = await scripted.listen();
    try {
      const store = createGitHubRelayStore({ repo: "owner/scripted", token: TOKEN, apiBaseUrl: scriptedBase });
      const withPassedEtag = await store.listAuthoritativeDeviceIds({ knownHeadCommitSha: sha, refEtag: '"kept"' });
      assert.equal(withPassedEtag.unchanged, true);
      assert.equal(withPassedEtag.refEtag, '"kept"');

      const withoutPassedEtag = await store.listAuthoritativeDeviceIds({ knownHeadCommitSha: sha });
      assert.equal(withoutPassedEtag.unchanged, true);
      assert.equal(withoutPassedEtag.refEtag, null);

      refReply = { status: 200, body: { object: { sha } } };
      const okNoEtag = await store.listAuthoritativeDeviceIds({ knownHeadCommitSha: sha });
      assert.equal(okNoEtag.unchanged, true);
      assert.equal(okNoEtag.refEtag, null);
    } finally {
      await scripted.close();
    }
  });
});
