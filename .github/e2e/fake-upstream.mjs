import http from "node:http";

/**
 * Deterministic zero-dependency fake LLM upstream for the platform e2e run.
 *
 * Serves the minimum surface Magpie's gateway can route to as a custom
 * provider: OpenAI models + chat completions, Anthropic messages, and a
 * basic Gemini generateContent. Every response carries a fixed usage block so
 * Magpie's usage feed records nonzero token counters without any real vendor
 * key or external network. Loopback only; never used by the offline unit
 * suite (which stubs at the module boundary instead).
 */

const MODEL_ID = "glm-e2e";
const USAGE = { input: 120, output: 45 };
export const E2E_TOKENS_PER_CALL = USAGE.input + USAGE.output;

function openAiCompletionBody(model) {
  return {
    id: "chatcmpl-e2e-0001",
    object: "chat.completion",
    created: 1760000000,
    model,
    choices: [
      {
        index: 0,
        message: { role: "assistant", content: "e2e-ok" },
        finish_reason: "stop",
      },
    ],
    usage: {
      prompt_tokens: USAGE.input,
      completion_tokens: USAGE.output,
      total_tokens: USAGE.input + USAGE.output,
    },
  };
}

function anthropicMessageBody(model) {
  return {
    id: "msg_e2e_0001",
    type: "message",
    role: "assistant",
    model,
    content: [{ type: "text", text: "e2e-ok" }],
    stop_reason: "end_turn",
    usage: {
      input_tokens: USAGE.input,
      output_tokens: USAGE.output,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0,
    },
  };
}

function geminiBody(model) {
  return {
    candidates: [
      {
        content: { role: "model", parts: [{ text: "e2e-ok" }] },
        finishReason: "STOP",
      },
    ],
    usageMetadata: {
      promptTokenCount: USAGE.input,
      candidatesTokenCount: USAGE.output,
      totalTokenCount: USAGE.input + USAGE.output,
    },
    modelVersion: model,
  };
}

function sseChunks(events) {
  return events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("");
}

export function startFakeUpstream({ port = 8088, host = "127.0.0.1" } = {}) {
  const server = http.createServer(async (req, res) => {
    let rawBody = "";
    for await (const chunk of req) {
      rawBody += chunk;
    }
    let body = {};
    try {
      body = rawBody ? JSON.parse(rawBody) : {};
    } catch {
      res.statusCode = 400;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ error: { message: "invalid JSON body" } }));
      return;
    }

    const url = new URL(req.url, `http://${host}:${port}`);
    const wantsSse = body.stream === true;

    if (req.method === "GET" && url.pathname === "/v1/models") {
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({
        object: "list",
        data: [{ id: MODEL_ID, object: "model", owned_by: "e2e" }],
      }));
      return;
    }

    if (req.method === "POST" && url.pathname === "/v1/chat/completions") {
      const model = typeof body.model === "string" && body.model ? body.model : MODEL_ID;
      if (wantsSse) {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.end(sseChunks([
          {
            id: "chatcmpl-e2e-0001",
            object: "chat.completion.chunk",
            choices: [{ index: 0, delta: { content: "e2e-ok" }, finish_reason: null }],
          },
          {
            id: "chatcmpl-e2e-0001",
            object: "chat.completion.chunk",
            choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
            usage: {
              prompt_tokens: USAGE.input,
              completion_tokens: USAGE.output,
              total_tokens: USAGE.input + USAGE.output,
            },
          },
        ]));
        return;
      }
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify(openAiCompletionBody(model)));
      return;
    }

    if (req.method === "POST" && url.pathname === "/v1/messages/count_tokens") {
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ input_tokens: USAGE.input }));
      return;
    }

    if (req.method === "POST" && url.pathname === "/v1/messages") {
      const model = typeof body.model === "string" && body.model ? body.model : MODEL_ID;
      if (wantsSse) {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.end(sseChunks([
          { type: "message_start", message: anthropicMessageBody(model) },
          { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "e2e-ok" } },
          {
            type: "message_delta",
            delta: { stop_reason: "end_turn" },
            usage: { output_tokens: USAGE.output },
          },
          { type: "message_stop" },
        ]));
        return;
      }
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify(anthropicMessageBody(model)));
      return;
    }

    const geminiMatch = url.pathname.match(/^\/v1beta\/models\/([^/:]+)(?::(generateContent|streamGenerateContent))$/);
    if (req.method === "POST" && geminiMatch) {
      const body2 = geminiBody(decodeURIComponent(geminiMatch[1]));
      if (geminiMatch[2] === "streamGenerateContent") {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.end(sseChunks([body2]));
        return;
      }
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify(body2));
      return;
    }

    res.statusCode = 404;
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ error: { message: `unsupported route: ${req.method} ${url.pathname}` } }));
  });

  return new Promise((resolve) => {
    server.listen(port, host, () => resolve(server));
  });
}
