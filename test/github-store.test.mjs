import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildDeviceManifest, buildMonthlySnapshot, normalizeFeedRow } from "../src/aggregator.mjs";
import { createGitHubRelayStore, GitHubStoreError } from "../src/github-store.mjs";
import { createFakeGitHubServer } from "./helpers/fake-github.mjs";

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
