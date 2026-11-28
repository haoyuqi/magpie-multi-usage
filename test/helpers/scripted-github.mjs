import http from "node:http";

const CONTENT_TYPE = "content-type";

/**
 * Minimal scriptable stand-in for the GitHub REST API.
 *
 * The shared fake-github helper models a well-behaved server; this helper is
 * intentionally dumb so tests can script exact status codes, raw (including
 * invalid) JSON bodies, missing fields, and repository identity changes for
 * every failure branch of src/github-store.mjs. Offline loopback only.
 */
export function createScriptedGitHub(handler = () => ({ status: 404, body: {} })) {
  const operations = [];

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    let rawBody = "";
    for await (const chunk of req) {
      rawBody += chunk;
    }
    const operation = {
      method: req.method,
      path: decodeURIComponent(url.pathname),
      query: url.searchParams,
      headers: req.headers,
      rawBody,
    };
    operations.push(operation);

    let result;
    try {
      result = await handler(operation);
    } catch (error) {
      result = { status: 500, raw: JSON.stringify({ message: error?.message || "handler failed" }) };
    }
    result = result || { status: 404, body: {} };

    const status = result.status ?? 200;
    res.statusCode = status;
    const extraHeaders = result.headers || {};
    const hasContentType = Object.keys(extraHeaders).some((key) => key.toLowerCase() === CONTENT_TYPE);
    if (!hasContentType) {
      res.setHeader("Content-Type", "application/json");
    }
    for (const [key, value] of Object.entries(extraHeaders)) {
      res.setHeader(key, value);
    }
    if (status === 204 || status === 304) {
      res.end();
      return;
    }
    const text = Object.prototype.hasOwnProperty.call(result, "raw")
      ? result.raw
      : JSON.stringify(result.body ?? {});
    res.end(text);
  });

  return {
    server,
    operations,
    async listen() {
      await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
      return `http://127.0.0.1:${server.address().port}`;
    },
    async close() {
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

export function encodeContentsEnvelope(value) {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return {
    type: "file",
    path: "seeded.json",
    sha: "seeded-blob-sha",
    encoding: "base64",
    content: Buffer.from(text, "utf8").toString("base64"),
  };
}

export function repoMetadata(overrides = {}) {
  return {
    id: 4242,
    private: true,
    default_branch: "main",
    permissions: { pull: true, push: true },
    ...overrides,
  };
}
