import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import http from "node:http";
import { test } from "node:test";
import { startHttpServer } from "../src/http-server.mjs";

test("allows dashboard resources and API calls from an opaque WebKit iframe", async () => {
  const port = 18792;
  const server = new EventEmitter();
  server.address = () => ({ port });
  server.listen = () => queueMicrotask(() => server.emit("listening"));
  server.close = (callback) => callback();

  const originalCreateServer = http.createServer;
  http.createServer = (handler) => server.on("request", handler);
  try {
    const handle = await startHttpServer({ port, engine: {} });
    try {
      await handle.ready;
      for (const host of [`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`]) {
        const response = await new Promise((resolve) => {
          const res = {
            writeHead(status, headers) {
              this.status = status;
              this.headers = headers;
            },
            end(body) {
              resolve({ status: this.status, headers: this.headers, body: body.toString("utf8") });
            },
          };
          server.emit("request", {
            method: "GET",
            url: "/?lang=zh",
            socket: { remoteAddress: "127.0.0.1" },
            headers: { host, "sec-fetch-mode": "navigate" },
          }, res);
        });

        assert.equal(response.status, 200);
        const policy = response.headers["Content-Security-Policy"];
        const directives = new Map(policy.split("; ").map((directive) => {
          const [name, ...sources] = directive.split(" ");
          return [name, sources];
        }));
        const origin = `http://${host}`;
        const nonce = response.body.match(/<script nonce="([^"]+)">/)?.[1];
        assert.ok(nonce);
        assert.deepEqual(directives.get("script-src"), ["'self'", origin, `'nonce-${nonce}'`]);
        assert.deepEqual(directives.get("style-src"), ["'self'", origin, "'unsafe-inline'"]);
        assert.deepEqual(directives.get("connect-src"), ["'self'", origin]);
        assert.equal(response.headers["Access-Control-Allow-Origin"], undefined);
      }
    } finally {
      await handle.close();
    }
  } finally {
    http.createServer = originalCreateServer;
  }
});
