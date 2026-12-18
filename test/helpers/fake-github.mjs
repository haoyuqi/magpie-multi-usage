import crypto from "node:crypto";
import http from "node:http";

function sha1(text) {
  return crypto.createHash("sha1").update(text, "utf8").digest("hex");
}

/**
 * In-memory fake GitHub REST server supporting repository metadata, branches,
 * Contents API (GET + ETag/304 + >1MB blob fallback), and Git Data API
 * (refs, blobs, trees, commits, and CAS PATCH /git/refs with force: false).
 */
export function createFakeGitHubServer({
  repos = {},
  expectedToken = null,
} = {}) {
  const repoStates = new Map();
  const operations = [];

  function ensureRepo(fullName, config = {}) {
    const state = {
      fullName,
      id: config.id ?? Math.floor(Math.random() * 1e9),
      private: config.private !== undefined ? config.private : true,
      defaultBranch: config.defaultBranch || "main",
      empty: Boolean(config.empty),
      branchExists: config.empty ? false : (config.branchExists !== undefined ? config.branchExists : true),
      canPush: config.canPush !== undefined ? config.canPush : true,
      conflictOnce: Boolean(config.conflictOnce),
      conflictTriggered: false,
      flipPublicBeforeRefPatch: Boolean(config.flipPublicBeforeRefPatch),
      truncateTrees: Boolean(config.truncateTrees),
      omitInlineContentForPaths: new Set(config.omitInlineContentForPaths || []),
      brokenPaths: new Map(),
      files: new Map(),
      blobs: new Map(),
      trees: new Map(),
      commits: new Map(),
      headSha: sha1(`init-${fullName}`),
      baseTreeSha: sha1(`tree-init-${fullName}`),
    };
    state.trees.set(state.baseTreeSha, new Map());
    state.commits.set(state.headSha, { sha: state.headSha, tree: { sha: state.baseTreeSha }, parents: [] });
    repoStates.set(fullName, state);
    return state;
  }

  for (const [fullName, cfg] of Object.entries(repos)) {
    ensureRepo(fullName, cfg);
  }

  function seedFile(fullName, repoPath, objOrText) {
    const state = repoStates.get(fullName);
    if (!state) {
      throw new Error(`Unknown fake repo: ${fullName}`);
    }
    const text = typeof objOrText === "string" ? objOrText : `${JSON.stringify(objOrText, null, 2)}\n`;
    const blobSha = sha1(text);
    const etag = `"etag-${blobSha.slice(0, 12)}"`;
    state.blobs.set(blobSha, text);
    const fileEntry = { text, sha: blobSha, etag };
    state.files.set(repoPath, fileEntry);
    const nextTree = new Map(state.files);
    const newTreeSha = sha1(JSON.stringify(Array.from(nextTree.entries())));
    state.trees.set(newTreeSha, nextTree);
    const newCommitSha = sha1(`seed:${state.headSha}:${repoPath}:${blobSha}:${newTreeSha}`);
    state.commits.set(newCommitSha, {
      sha: newCommitSha,
      tree: { sha: newTreeSha },
      parents: state.commits.has(state.headSha) ? [{ sha: state.headSha }] : [],
    });
    state.headSha = newCommitSha;
    state.baseTreeSha = newTreeSha;
    return { sha: blobSha, etag };
  }

  function deletePrefix(fullName, prefixPath) {
    const state = repoStates.get(fullName);
    if (!state) {
      throw new Error(`Unknown fake repo: ${fullName}`);
    }
    const clean = String(prefixPath || "").replace(/^\/+|\/+$/g, "");
    const prefixWithSlash = `${clean}/`;
    const nextFiles = new Map();
    for (const [k, v] of state.files.entries()) {
      if (k !== clean && !k.startsWith(prefixWithSlash)) {
        nextFiles.set(k, v);
      }
    }
    const newTreeSha = sha1(JSON.stringify(Array.from(nextFiles.entries())));
    state.trees.set(newTreeSha, nextFiles);
    const newCommitSha = sha1(`delete:${state.headSha}:${clean}:${newTreeSha}`);
    state.commits.set(newCommitSha, {
      sha: newCommitSha,
      tree: { sha: newTreeSha },
      parents: [{ sha: state.headSha }],
    });
    state.headSha = newCommitSha;
    state.baseTreeSha = newTreeSha;
    state.files = nextFiles;
    return newCommitSha;
  }

  function filesAtContentsRef(state, requestedRef) {
    if (!requestedRef) {
      return state.files;
    }
    const commit = state.commits.get(requestedRef);
    if (commit) {
      return state.trees.get(commit.tree?.sha) || null;
    }
    // The fake models one branch: any non-SHA ref serves its current head.
    if (/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(requestedRef)) {
      return null;
    }
    return state.files;
  }

  function listTreeLevel(state, requestedSha) {
    for (const [rootTreeSha, filesMap] of state.trees.entries()) {
      const folders = new Map([["", new Map()]]);
      for (const [filePath, fileEntry] of filesMap.entries()) {
        const parts = filePath.split("/").filter(Boolean);
        for (let depth = 0; depth < parts.length; depth += 1) {
          const parentPrefix = parts.slice(0, depth).join("/");
          const childName = parts[depth];
          if (!folders.has(parentPrefix)) {
            folders.set(parentPrefix, new Map());
          }
          const bucket = folders.get(parentPrefix);
          if (depth === parts.length - 1) {
            bucket.set(childName, { path: childName, type: "blob", sha: fileEntry.sha });
          } else {
            const childPrefix = parentPrefix ? `${parentPrefix}/${childName}` : childName;
            bucket.set(childName, {
              path: childName,
              type: "tree",
              sha: sha1(`sub:${rootTreeSha}:${childPrefix}`),
            });
          }
        }
      }
      if (requestedSha === rootTreeSha) {
        return Array.from(folders.get("").values());
      }
      for (const [folderPrefix, bucket] of folders.entries()) {
        if (folderPrefix && sha1(`sub:${rootTreeSha}:${folderPrefix}`) === requestedSha) {
          return Array.from(bucket.values());
        }
      }
    }
    return null;
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    let rawBody = "";
    for await (const chunk of req) {
      rawBody += chunk;
    }
    operations.push({ method: req.method, path: url.pathname, query: url.search });
    res.setHeader("Content-Type", "application/json");

    if (expectedToken && req.headers.authorization !== `Bearer ${expectedToken}`) {
      res.statusCode = 401;
      res.end(JSON.stringify({ message: "Bad credentials" }));
      return;
    }

    const match = url.pathname.match(/^\/repos\/([^/]+)\/([^/]+)(?:\/(.*))?$/);
    if (!match) {
      res.statusCode = 404;
      res.end(JSON.stringify({ message: "Not Found" }));
      return;
    }

    const fullName = `${decodeURIComponent(match[1])}/${decodeURIComponent(match[2])}`;
    const rest = match[3] || "";
    const state = repoStates.get(fullName);
    if (!state) {
      res.statusCode = 404;
      res.end(JSON.stringify({ message: "Not Found" }));
      return;
    }

    // GET /repos/:owner/:repo
    if (req.method === "GET" && rest === "") {
      res.end(JSON.stringify({
        id: state.id,
        full_name: state.fullName,
        private: state.private,
        default_branch: state.defaultBranch,
        permissions: { pull: true, push: state.canPush },
      }));
      return;
    }

    // GET /repos/:owner/:repo/branches/:branch
    if (req.method === "GET" && rest.startsWith("branches/")) {
      const branch = decodeURIComponent(rest.slice("branches/".length));
      if (state.branchExists && branch === state.defaultBranch) {
        res.end(JSON.stringify({ name: branch }));
      } else {
        res.statusCode = 404;
        res.end(JSON.stringify({ message: "Branch not found" }));
      }
      return;
    }

    // Git Data API: GET /git/ref/heads/:branch
    if (req.method === "GET" && rest.startsWith("git/ref/heads/")) {
      const branch = decodeURIComponent(rest.slice("git/ref/heads/".length));
      if (state.empty) {
        res.statusCode = 409;
        res.end(JSON.stringify({ message: "Git Repository is empty." }));
        return;
      }
      if (!state.branchExists || branch !== state.defaultBranch) {
        res.statusCode = 404;
        res.end(JSON.stringify({ message: "Reference not found" }));
        return;
      }
      const refEtag = `"ref-${state.headSha}"`;
      res.setHeader("ETag", refEtag);
      if (req.headers["if-none-match"] && req.headers["if-none-match"] === refEtag) {
        res.statusCode = 304;
        res.end();
        return;
      }
      res.end(JSON.stringify({ ref: `refs/heads/${branch}`, object: { sha: state.headSha, type: "commit" } }));
      return;
    }

    // Git Data API: GET /git/commits/:sha
    if (req.method === "GET" && rest.startsWith("git/commits/")) {
      const commitSha = decodeURIComponent(rest.slice("git/commits/".length));
      const commit = state.commits.get(commitSha);
      if (!commit) {
        res.statusCode = 404;
        res.end(JSON.stringify({ message: "Commit not found" }));
        return;
      }
      res.end(JSON.stringify(commit));
      return;
    }

    // Git Data API: POST /git/blobs
    if (req.method === "POST" && rest === "git/blobs") {
      const parsed = JSON.parse(rawBody);
      const text = parsed.encoding === "base64"
        ? Buffer.from(parsed.content, "base64").toString("utf8")
        : String(parsed.content);
      const blobSha = sha1(text);
      state.blobs.set(blobSha, text);
      res.statusCode = 201;
      res.end(JSON.stringify({ sha: blobSha }));
      return;
    }

    // Git Data API: GET /git/blobs/:sha
    if (req.method === "GET" && rest.startsWith("git/blobs/")) {
      const blobSha = decodeURIComponent(rest.slice("git/blobs/".length));
      if (!state.blobs.has(blobSha)) {
        res.statusCode = 404;
        res.end(JSON.stringify({ message: "Blob not found" }));
        return;
      }
      const text = state.blobs.get(blobSha);
      res.end(JSON.stringify({
        sha: blobSha,
        encoding: "base64",
        content: Buffer.from(text, "utf8").toString("base64"),
      }));
      return;
    }

    // Git Data API: GET /git/trees/:sha
    if (req.method === "GET" && rest.startsWith("git/trees/")) {
      const treeSha = decodeURIComponent(rest.slice("git/trees/".length));
      const entries = listTreeLevel(state, treeSha);
      if (!entries) {
        res.statusCode = 404;
        res.end(JSON.stringify({ message: "Tree not found" }));
        return;
      }
      res.end(JSON.stringify({
        sha: treeSha,
        tree: entries,
        truncated: Boolean(state.truncateTrees),
      }));
      return;
    }

    // Git Data API: POST /git/trees
    if (req.method === "POST" && rest === "git/trees") {
      const parsed = JSON.parse(rawBody);
      const base = new Map(state.trees.get(parsed.base_tree) || state.files);
      for (const entry of parsed.tree || []) {
        if (entry.sha === null) {
          base.delete(entry.path);
        } else {
          const text = state.blobs.get(entry.sha) || "";
          base.set(entry.path, { text, sha: entry.sha, etag: `"etag-${entry.sha.slice(0, 12)}"` });
        }
      }
      const treeSha = sha1(JSON.stringify(Array.from(base.entries())));
      state.trees.set(treeSha, base);
      res.statusCode = 201;
      res.end(JSON.stringify({ sha: treeSha }));
      return;
    }

    // Git Data API: POST /git/commits
    if (req.method === "POST" && rest === "git/commits") {
      const parsed = JSON.parse(rawBody);
      const commitSha = sha1(`${parsed.tree}|${(parsed.parents || []).join(",")}|${parsed.message}|${Date.now()}`);
      state.commits.set(commitSha, {
        sha: commitSha,
        tree: { sha: parsed.tree },
        parents: (parsed.parents || []).map((sha) => ({ sha })),
      });
      if (state.flipPublicBeforeRefPatch) {
        state.private = false;
      }
      res.statusCode = 201;
      res.end(JSON.stringify({ sha: commitSha }));
      return;
    }

    // Git Data API: PATCH /git/refs/heads/:branch
    if (req.method === "PATCH" && rest.startsWith("git/refs/heads/")) {
      const parsed = JSON.parse(rawBody);
      if (state.conflictOnce && !state.conflictTriggered) {
        state.conflictTriggered = true;
        res.statusCode = 422;
        res.end(JSON.stringify({ message: "Update is not a fast forward" }));
        return;
      }
      const commit = state.commits.get(parsed.sha);
      if (!commit) {
        res.statusCode = 422;
        res.end(JSON.stringify({ message: "Invalid commit SHA" }));
        return;
      }
      state.headSha = commit.sha;
      state.baseTreeSha = commit.tree.sha;
      const committedFiles = state.trees.get(commit.tree.sha);
      if (committedFiles) {
        state.files = new Map(committedFiles);
      }
      res.end(JSON.stringify({ object: { sha: state.headSha } }));
      return;
    }

    // Contents API: PUT /contents/:path (used to initialize an empty repository)
    if (req.method === "PUT" && rest.startsWith("contents/")) {
      const repoPath = decodeURIComponent(rest.slice("contents/".length));
      const parsed = JSON.parse(rawBody);
      if (state.empty && parsed.branch) {
        res.statusCode = 404;
        res.end(JSON.stringify({ message: `Branch ${parsed.branch} not found` }));
        return;
      }
      if (!state.empty && state.files.has(repoPath) && !parsed.sha) {
        res.statusCode = 422;
        res.end(JSON.stringify({ message: 'Invalid request.\n\n"sha" wasn\'t supplied.' }));
        return;
      }
      const text = Buffer.from(String(parsed.content || ""), "base64").toString("utf8");
      const { sha } = seedFile(fullName, repoPath, text);
      state.empty = false;
      state.branchExists = true;
      res.statusCode = 201;
      res.end(JSON.stringify({ content: { path: repoPath, sha } }));
      return;
    }

    // Contents API: GET /contents/:path
    if (req.method === "GET" && rest.startsWith("contents/")) {
      const repoPath = decodeURIComponent(rest.slice("contents/".length));
      const contentsFiles = filesAtContentsRef(state, url.searchParams.get("ref"));
      if (!contentsFiles) {
        res.statusCode = 404;
        res.end(JSON.stringify({ message: "No commit found for the ref" }));
        return;
      }

      if (state.brokenPaths.has(repoPath)) {
        const mode = state.brokenPaths.get(repoPath);
        if (mode === "corrupt") {
          res.end(JSON.stringify({
            type: "file",
            path: repoPath,
            sha: "deadbeef",
            content: Buffer.from("{broken json", "utf8").toString("base64"),
          }));
          return;
        }
        if (mode === "bad-hash") {
          const entry = state.files.get(repoPath);
          const tampered = JSON.parse(entry.text);
          const firstDay = Object.keys(tampered.days)[0];
          tampered.days[firstDay].input += 999;
          res.end(JSON.stringify({
            type: "file",
            path: repoPath,
            sha: "badhashsha",
            content: Buffer.from(JSON.stringify(tampered), "utf8").toString("base64"),
          }));
          return;
        }
        res.statusCode = 500;
        res.end(JSON.stringify({ message: "Simulated GitHub error" }));
        return;
      }

      if (contentsFiles.has(repoPath)) {
        const entry = contentsFiles.get(repoPath);
        if (req.headers["if-none-match"] && req.headers["if-none-match"] === entry.etag) {
          res.statusCode = 304;
          res.end();
          return;
        }
        res.setHeader("ETag", entry.etag);
        const omitInline = state.omitInlineContentForPaths.has(repoPath);
        res.end(JSON.stringify({
          type: "file",
          path: repoPath,
          sha: entry.sha,
          content: omitInline ? "" : Buffer.from(entry.text, "utf8").toString("base64"),
          encoding: "base64",
        }));
        return;
      }

      const dirPrefix = `${repoPath}/`;
      const childDirs = new Set();
      for (const key of contentsFiles.keys()) {
        if (key.startsWith(dirPrefix)) {
          const seg = key.slice(dirPrefix.length).split("/")[0];
          if (seg) {
            childDirs.add(seg);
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

    res.statusCode = 404;
    res.end(JSON.stringify({ message: "Not Found" }));
  });

  return {
    server,
    repoStates,
    operations,
    ensureRepo,
    seedFile,
    deletePrefix,
    async listen() {
      await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
      return `http://127.0.0.1:${server.address().port}`;
    },
    async close() {
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
