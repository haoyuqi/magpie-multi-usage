import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  GenerationError,
  complete,
  generate,
  parseVersion,
  previousTag,
  renderNotes,
  runtimeChanges,
  validatePackageVersion,
} from "./release-notes.mjs";

describe("release-notes generator", () => {
  it("enforces strict vX.Y.Z semver ordering and package.json version parity", () => {
    assert.deepEqual(parseVersion("v0.1.0"), [0, 1, 0]);
    assert.deepEqual(parseVersion("v1.12.3"), [1, 12, 3]);
    for (const invalid of ["1.0.0", "v01.0.0", "v1.0", "v1.0.0-beta.1", "latest"]) {
      assert.throws(() => parseVersion(invalid));
    }

    assert.equal(
      previousTag("v1.2.0", ["v0.9.0", "v1.1.0", "v1.2.0", "v1.3.0", "v1.1.2", "bad-tag"]),
      "v1.1.2",
    );
    assert.equal(previousTag("v0.1.0", ["v0.1.0"]), null);

    const okGit = () => JSON.stringify({ name: "magpie-multi-usage", version: "0.1.0" });
    assert.deepEqual(validatePackageVersion("v0.1.0", "abc", okGit), {
      name: "magpie-multi-usage",
      version: "0.1.0",
    });

    const mismatchGit = () => JSON.stringify({ name: "magpie-multi-usage", version: "0.2.0" });
    assert.throws(() => validatePackageVersion("v0.1.0", "abc", mismatchGit), /does not match tag/);
  });

  it("validates schema, source coverage, and renders bilingual Markdown", () => {
    const sources = [
      { id: "pr:7", title: "feat(ui): redesign dashboard", url: "https://github.com/haoyuqi/magpie-multi-usage/pull/7" },
      {
        id: "commit:abcdef1234567890abcdef1234567890abcdef12",
        title: "fix(sync): handle stale cache",
        url: "https://github.com/haoyuqi/magpie-multi-usage/commit/abcdef1234567890abcdef1234567890abcdef12",
      },
    ];

    // Deliberate Chinese entries exercise bilingual release note rendering.
    const payload = JSON.stringify({
      entries: [
        {
          category: "Features",
          sources: ["pr:7"],
          en: "Redesign the usage dashboard in Magpie's native style.",
          zh: "按 Magpie 原生风格重构多端用量仪表盘。",
        },
        {
          category: "Fixes",
          sources: ["commit:abcdef1234567890abcdef1234567890abcdef12"],
          en: "Preserve cached remote snapshots when a device is offline.",
          zh: "设备离线时保留上次校验通过的远端缓存快照。",
        },
      ],
    });

    const rendered = renderNotes(
      payload,
      sources,
      {
        "engines.node": { before: ">=22", after: ">=24" },
      },
      "https://github.com/haoyuqi/magpie-multi-usage/compare/v0.1.0...v0.2.0",
    );

    assert.match(rendered, /### Features\n\n- Redesign the usage dashboard in Magpie's native style\. \(\[#7\]/);
    assert.match(rendered, /### Compatibility\n\n- `engines\.node` changed from `>=22` to `>=24`\./);
    assert.match(rendered, /<!-- lang:zh -->/);
    assert.match(rendered, /### 新增功能\n\n- 按 Magpie 原生风格重构多端用量仪表盘。 \(\[#7\]/);
    assert.match(rendered, /`engines\.node` 由 `>=22` 调整为 `>=24`/);
    assert.match(
      rendered,
      /\*\*Full Changelog\*\*: https:\/\/github\.com\/haoyuqi\/magpie-multi-usage\/compare\/v0\.1\.0\.\.\.v0\.2\.0\n$/,
    );
    assert.ok(!rendered.includes("README.md"));
    assert.ok(!rendered.includes("## Install"));
    assert.ok(!renderNotes(payload, sources).includes("Full Changelog"));

    assert.throws(
      () =>
        renderNotes(
          JSON.stringify({
            entries: [
              {
                category: "Features",
                sources: ["pr:7"],
                en: "Only PR.",
                zh: "只覆盖了 PR。",
              },
            ],
          }),
          sources,
        ),
      /Incomplete source coverage/,
    );

    assert.throws(
      () =>
        renderNotes(
          JSON.stringify({
            entries: [
              {
                category: "Fixes",
                sources: ["pr:7", "commit:abcdef1234567890abcdef1234567890abcdef12"],
                en: "See https://example.com",
                zh: "包含非法链接。",
              },
            ],
          }),
          sources,
        ),
      /Invalid entry text/,
    );
  });

  it("detects package.json engine and service port changes", () => {
    const files = {
      "v0.1.0:package.json": JSON.stringify({
        name: "magpie-multi-usage",
        version: "0.1.0",
        magpie: { page: { service: { port: 18792 } } },
      }),
      "v0.2.0:package.json": JSON.stringify({
        name: "magpie-multi-usage",
        version: "0.2.0",
        engines: { node: ">=22" },
        magpie: { page: { service: { port: 18792 } } },
      }),
    };
    const stubGit = (_cmd, spec) => {
      if (!(spec in files)) {
        throw new Error("missing");
      }
      return files[spec];
    };

    assert.deepEqual(runtimeChanges("v0.1.0", "v0.2.0", stubGit), {
      "engines.node": { before: null, after: ">=22" },
    });
  });

  it("enforces HTTPS, retries transient 503, stops on quota 429, and blocks secret leaks", async () => {
    const sources = [
      { id: "pr:1", title: "init", url: "https://github.com/haoyuqi/magpie-multi-usage/pull/1" },
    ];
    const validJson = JSON.stringify({
      entries: [
        {
          category: "Features",
          sources: ["pr:1"],
          en: "Add multi-device usage sync.",
          zh: "新增多端用量同步能力。",
        },
      ],
    });

    await assert.rejects(
      () =>
        generate(
          { sources, runtime_changes: {}, version_highlights: {} },
          { baseUrl: "http://ai.example.test/v1", token: "secret-tok", model: "my-model" },
        ),
      (err) => err instanceof GenerationError && err.reason === "invalid_configuration",
    );

    let calls = 0;
    const retryFetch = async (url, init) => {
      calls += 1;
      assert.equal(url, "https://ai.example.test/v1/chat/completions");
      assert.equal(init.redirect, "error");
      assert.equal(init.headers.Authorization, "Bearer secret-tok");
      assert.ok(
        !("changelogUrl" in JSON.parse(JSON.parse(init.body).messages[1].content)),
      );
      if (calls === 1) {
        return new Response("upstream busy", { status: 503 });
      }
      return new Response(
        JSON.stringify({
          choices: [{ finish_reason: "stop", message: { content: validJson } }],
        }),
        { status: 200 },
      );
    };

    const md = await generate(
      {
        changelogUrl: "https://github.com/haoyuqi/magpie-multi-usage/compare/v0.1.0...v0.2.0",
        sources,
        runtime_changes: {},
        version_highlights: {},
      },
      { baseUrl: "https://ai.example.test/v1/", token: "secret-tok", model: "my-model" },
      retryFetch,
      async () => {},
    );
    assert.equal(calls, 2);
    assert.match(md, /新增多端用量同步能力/);
    assert.match(
      md,
      /\*\*Full Changelog\*\*: https:\/\/github\.com\/haoyuqi\/magpie-multi-usage\/compare\/v0\.1\.0\.\.\.v0\.2\.0\n$/,
    );

    let quotaCalls = 0;
    await assert.rejects(
      () =>
        complete(
          {
            baseUrl: "https://ai.example.test/v1",
            token: "secret-tok",
            model: "my-model",
            system: "sys",
            user: "usr",
          },
          async () => {
            quotaCalls += 1;
            return new Response('{"error":"insufficient quota"}', { status: 429 });
          },
          async () => {},
        ),
      (err) => err instanceof GenerationError && err.reason === "http_status_429",
    );
    assert.equal(quotaCalls, 1);

    await assert.rejects(
      () =>
        generate(
          { sources, runtime_changes: {}, version_highlights: {} },
          { baseUrl: "https://ai.example.test/v1", token: "secret-tok-xyz", model: "my-model" },
          async () =>
            new Response(
              JSON.stringify({
                choices: [
                  {
                    finish_reason: "stop",
                    message: {
                      content: JSON.stringify({
                        entries: [
                          {
                            category: "Fixes",
                            sources: ["pr:1"],
                            en: "Token secret-tok-xyz leaked.",
                            zh: "泄露了密钥。",
                          },
                        ],
                      }),
                    },
                  },
                ],
              }),
              { status: 200 },
            ),
          async () => {},
        ),
      (err) => err instanceof GenerationError && err.reason === "unsafe_output",
    );
  });
});
