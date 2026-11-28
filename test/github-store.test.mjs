import assert from "node:assert/strict";
import crypto from "node:crypto";
import http from "node:http";
import { describe, it } from "node:test";
import { buildDeviceManifest, buildMonthlySnapshot, normalizeFeedRow } from "../src/aggregator.mjs";
import { createGitHubRelayStore, GitHubStoreError } from "../src/github-store.mjs";

function makeFakeGitHubServer({ isPrivate = true, defaultBranch = "main", canPush = true, conflictOnce = false } = {}) {
  const files = new Map();
  const operations = [];
  let conflictTriggered = false;

  function computeBlobSha(utf8Content) {
    return crypto.createHash("sha1").update(utf8Content, "utf8").digest("hex");
  }

  function putFixtureFile(repoPath, obj) {
    const text = `${JSON.stringify(obj, null, 2)}\n`;
    const sha = computeBlobSha(text);
    const etag = `"etag-${sha.slice(0, 12)}"`;
    files.set(repoPath, { text, sha, etag });
    return { sha, etag };
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    let rawBody = "";
    for await (const chunk of req) {
      rawBody += chunk;
    }
    operations.push({ method: req.method, path: url.pathname, query: url.search });

    res.setHeader("Content-Type", "application/json");

    if (req.headers.authorization !== "Bearer ghp_test_secret_token_9999") {
      res.statusCode = 401;
      res.end(JSON.stringify({ message: "Bad credentials" }));
      return;
    }

    if (req.method === "GET" && url.pathname === "/repos/owner/stats") {
      res.end(JSON.stringify({
        full_name: "owner/stats",
        private: isPrivate,
        default_branch: defaultBranch,
        permissions: { pull: true, push: canPush },
      }));
      return;
    }

    if (req.method === "GET" && url.pathname === `/repos/owner/stats/branches/${defaultBranch}`) {
      res.end(JSON.stringify({ name: defaultBranch }));
      return;
    }

    const contentsPrefix = "/repos/owner/stats/contents/";
    if (url.pathname.startsWith(contentsPrefix)) {
      const repoPath = decodeURIComponent(url.pathname.slice(contentsPrefix.length));

      if (req.method === "GET") {
        if (files.has(repoPath)) {
          const entry = files.get(repoPath);
          if (req.headers["if-none-match"] && req.headers["if-none-match"] === entry.etag) {
            res.statusCode = 304;
            res.end();
            return;
          }
          res.setHeader("ETag", entry.etag);
          res.end(JSON.stringify({
            type: "file",
            path: repoPath,
            sha: entry.sha,
            content: Buffer.from(entry.text, "utf8").toString("base64"),
            encoding: "base64",
          }));
          return;
        }

        const dirPrefix = `${repoPath}/`;
        const childDirs = new Set();
        for (const key of files.keys()) {
          if (key.startsWith(dirPrefix)) {
            const rest = key.slice(dirPrefix.length);
            const firstSegment = rest.split("/")[0];
            if (firstSegment) {
              childDirs.add(firstSegment);
            }
          }
        }
        if (childDirs.size > 0) {
          res.end(JSON.stringify(Array.from(childDirs).sort().map((name) => ({ type: "dir", name }))));
          return;
        }

        res.statusCode = 404;
        res.end(JSON.stringify({ message: "Not Found" }));
        return;
      }

      if (req.method === "PUT") {
        if (conflictOnce && !conflictTriggered) {
          conflictTriggered = true;
          res.statusCode = 409;
          res.end(JSON.stringify({ message: "SHA conflict" }));
          return;
        }
        const body = JSON.parse(rawBody);
        const decoded = Buffer.from(body.content, "base64").toString("utf8");
        const sha = computeBlobSha(decoded);
        const etag = `"etag-${sha.slice(0, 12)}"`;
        files.set(repoPath, { text: decoded, sha, etag });
        res.statusCode = 200;
        res.end(JSON.stringify({ content: { path: repoPath, sha } }));
        return;
      }
    }

    res.statusCode = 404;
    res.end(JSON.stringify({ message: "Not Found" }));
  });

  return {
    server,
    files,
    operations,
    putFixtureFile,
    async listen() {
      await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
      return `http://127.0.0.1:${server.address().port}`;
    },
    async close() {
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

describe("github-store", () => {
  it("refuses public repositories before any write or read", async () => {
    const fake = makeFakeGitHubServer({ isPrivate: false });
    const apiBaseUrl = await fake.listen();
    try {
      const store = createGitHubRelayStore({
        repo: "owner/stats",
        token: "ghp_test_secret_token_9999",
        apiBaseUrl,
      });

      await assert.rejects(
        () => store.testConnection(),
        (err) => err instanceof GitHubStoreError && err.code === "PUBLIC_REPO_REFUSED",
      );

      await assert.rejects(
        () => store.publishDevice({
          deviceId: "1111111111111111",
          manifest: { schemaVersion: 1, deviceId: "1111111111111111", revision: 1, months: {} },
          changedMonths: [],
        }),
        (err) => err instanceof GitHubStoreError && err.code === "PUBLIC_REPO_REFUSED",
      );

      assert.equal(fake.operations.some((op) => op.method === "PUT"), false);
    } finally {
      await fake.close();
    }
  });

  it("publishes changed months before manifest, retries 409 conflicts, and supports ETag 304 pulls", async () => {
    const fake = makeFakeGitHubServer({ isPrivate: true, conflictOnce: true });
    const apiBaseUrl = await fake.listen();
    try {
      const store = createGitHubRelayStore({
        repo: "owner/stats",
        token: "ghp_test_secret_token_9999",
        apiBaseUrl,
      });

      const conn = await store.testConnection();
      assert.equal(conn.ok, true);
      assert.equal(conn.private, true);
      assert.equal(conn.branch, "main");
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

      const putPaths = fake.operations.filter((op) => op.method === "PUT").map((op) => op.path);
      assert.equal(putPaths[0].endsWith("/devices/aaaaaaaaaaaaaaaa/2026-10.json"), true);
      assert.equal(putPaths[putPaths.length - 1].endsWith("/devices/aaaaaaaaaaaaaaaa/manifest.json"), true);

      assert.deepEqual(await store.listDeviceIds(), ["aaaaaaaaaaaaaaaa"]);

      const firstManifest = await store.fetchDeviceManifest("aaaaaaaaaaaaaaaa");
      assert.equal(firstManifest.status, "ok");
      assert.ok(firstManifest.etag);

      const secondManifest = await store.fetchDeviceManifest("aaaaaaaaaaaaaaaa", { etag: firstManifest.etag });
      assert.equal(secondManifest.status, "not_modified");

      const monthRes = await store.fetchDeviceMonth("aaaaaaaaaaaaaaaa", "2026-10", {
        expectedSha256: manifest.months["2026-10"].sha256,
      });
      assert.equal(monthRes.status, "ok");
      assert.equal(monthRes.snapshot.days["2026-10-20"].input, 100);
    } finally {
      await fake.close();
    }
  });

  it("blocks writes with read-only tokens and rejects tampered month hashes", async () => {
    const fake = makeFakeGitHubServer({ isPrivate: true, canPush: false });
    const apiBaseUrl = await fake.listen();
    try {
      const store = createGitHubRelayStore({
        repo: "owner/stats",
        token: "ghp_test_secret_token_9999",
        apiBaseUrl,
      });

      assert.deepEqual(await store.listDeviceIds(), []);

      await assert.rejects(
        () => store.publishDevice({
          deviceId: "1111111111111111",
          manifest: { schemaVersion: 1, deviceId: "1111111111111111", revision: 1, months: {} },
          changedMonths: [],
        }),
        (err) => err instanceof GitHubStoreError && err.code === "GITHUB_READ_ONLY_TOKEN",
      );

      fake.putFixtureFile("devices/bbbbbbbbbbbbbbbb/2026-11.json", {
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
