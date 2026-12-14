import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import Fastify from "fastify";
import { Writable } from "node:stream";
import { CliProvider, MAX_CLI_STREAM_BYTES } from "../providers/cli-provider.js";
import { OpenAiCompatibleProvider } from "../providers/openai-compatible-provider.js";
import { ProviderRegistry } from "../providers/registry.js";
import { openAiRoutes } from "../routes/openai.js";
import { parseAgyJsonOutput } from "../scripts/agy-subscription-bridge.js";
import { parseGeminiStreamJsonOutput } from "../scripts/gemini-cli-bridge.js";
import { buildOllamaChatRequest, parseOllamaChatResponse } from "../scripts/ollama-api-bridge.js";
import { mapProviderFinishReason } from "../utils/finish-reason.js";
import {
  MAX_OPENAI_STREAM_BYTES,
  MAX_OPENAI_STREAM_REASONING_CHARS,
  MAX_OPENAI_STREAM_TEXT_CHARS,
  parseOpenAiStream,
} from "../utils/openai-stream.js";
import { ContentNormalizer } from "../utils/output-normalization.js";
import { installRequestCompletionLogging } from "../utils/request-completion.js";
import type { ProviderConfig, UnifiedRequest } from "../types.js";

const sse = (value: unknown) => `data: ${typeof value === "string" ? value : JSON.stringify(value)}\n\n`;

test("mapProviderFinishReason faithfully maps length/max_tokens aliases across providers", () => {
  for (const raw of [
    "length",
    "LENGTH",
    "max_tokens",
    "MAX_TOKENS",
    "max_output_tokens",
    "model_length",
    "model_context_window_exceeded",
    "token_limit",
    "truncated",
    "incomplete",
  ]) {
    assert.equal(mapProviderFinishReason(raw), "length", `expected ${raw} -> length`);
  }
  assert.equal(mapProviderFinishReason("STOP"), "stop");
  assert.equal(mapProviderFinishReason("end_turn"), "stop");
  assert.equal(mapProviderFinishReason("stop_sequence"), "stop");
  assert.equal(mapProviderFinishReason("tool_use"), "tool_calls");
  assert.equal(mapProviderFinishReason("SAFETY"), "content_filter");
  assert.equal(mapProviderFinishReason("RECITATION"), "content_filter");
  assert.equal(mapProviderFinishReason("error"), "error");
  assert.equal(mapProviderFinishReason("completely_unknown"), undefined);
});

test("DeepSeek defaults site-size max_tokens (64K for V4, 8K for legacy chat) and normalizes aliases without low caps", async () => {
  const originalFetch = globalThis.fetch;
  const prevKey = process.env.TRUNC_TEST_KEY;
  process.env.TRUNC_TEST_KEY = "synthetic";
  const bodies: Record<string, unknown>[] = [];
  globalThis.fetch = (async (_url, init) => {
    bodies.push(JSON.parse(String(init?.body ?? "{}")));
    return Response.json({
      choices: [{ message: { role: "assistant", content: "<html>ok</html>" }, finish_reason: "stop" }],
    });
  }) as typeof fetch;

  try {
    const provider = await OpenAiCompatibleProvider.create({
      id: "deepseek-api",
      type: "openai",
      profile: "deepseek",
      baseUrl: "https://api.deepseek.com",
      apiKeyEnv: "TRUNC_TEST_KEY",
      discovery: { enabled: false },
      models: [
        { id: "deepseek-v4-pro", providerModel: "deepseek-v4-pro" },
        { id: "deepseek-v4-flash", providerModel: "deepseek-flash" },
        { id: "deepseek-chat", providerModel: "deepseek-chat" },
      ],
    });

    const baseReq = (model: string, providerModel: string, metadata?: Record<string, unknown>): UnifiedRequest => ({
      requestId: "req_ds",
      model,
      providerModel,
      messages: [{ role: "user", content: "Build a complete landing page" }],
      tools: [],
      metadata,
    });

    await provider.run(baseReq("deepseek-v4-pro", "deepseek-v4-pro"));
    assert.equal(bodies.at(-1)?.max_tokens, 65536);

    await provider.run(baseReq("deepseek-v4-flash", "deepseek-flash"));
    assert.equal(bodies.at(-1)?.max_tokens, 65536);

    await provider.run(baseReq("deepseek-chat", "deepseek-chat"));
    assert.equal(bodies.at(-1)?.max_tokens, 8192);

    // Explicit caller max_completion_tokens / max_output_tokens normalize to max_tokens uncapped
    await provider.run(baseReq("deepseek-v4-pro", "deepseek-v4-pro", { max_completion_tokens: 49152 }));
    assert.equal(bodies.at(-1)?.max_tokens, 49152);
    assert.equal(bodies.at(-1)?.max_completion_tokens, undefined);

    await provider.run(baseReq("deepseek-v4-pro", "deepseek-v4-pro", { max_output_tokens: 32768 }));
    assert.equal(bodies.at(-1)?.max_tokens, 32768);
    assert.equal(bodies.at(-1)?.max_output_tokens, undefined);
  } finally {
    globalThis.fetch = originalFetch;
    if (prevKey === undefined) delete process.env.TRUNC_TEST_KEY;
    else process.env.TRUNC_TEST_KEY = prevKey;
  }
});

test("local llama.cpp / Qwen OpenAI route and Ollama bridge pass site-size token budgets without low caps", async () => {
  const originalFetch = globalThis.fetch;
  const prevKey = process.env.TRUNC_QWEN_KEY;
  process.env.TRUNC_QWEN_KEY = "synthetic";
  const bodies: Record<string, unknown>[] = [];
  globalThis.fetch = (async (_url, init) => {
    bodies.push(JSON.parse(String(init?.body ?? "{}")));
    return Response.json({
      choices: [{ message: { role: "assistant", content: "<html>ok</html>" }, finish_reason: "stop" }],
    });
  }) as typeof fetch;

  try {
    const provider = await OpenAiCompatibleProvider.create({
      id: "local-qwen-llamacpp",
      type: "openai",
      baseUrl: "http://127.0.0.1:18787/v1",
      apiKeyEnv: "TRUNC_QWEN_KEY",
      discovery: { enabled: false },
      models: [{ id: "qwen3-coder", providerModel: "qwen3-coder" }],
    });

    // Omitting max_tokens leaves llama.cpp server default (-1 / unlimited) untouched
    await provider.run({
      requestId: "req_qwen_1",
      model: "qwen3-coder",
      providerModel: "qwen3-coder",
      messages: [{ role: "user", content: "Build site" }],
      tools: [],
    });
    assert.equal(bodies.at(-1)?.max_tokens, undefined);

    // Site-size budgets pass straight through uncapped
    await provider.run({
      requestId: "req_qwen_2",
      model: "qwen3-coder",
      providerModel: "qwen3-coder",
      messages: [{ role: "user", content: "Build site" }],
      tools: [],
      metadata: { max_tokens: 65536 },
    });
    assert.equal(bodies.at(-1)?.max_tokens, 65536);

    await provider.run({
      requestId: "req_qwen_3",
      model: "qwen3-coder",
      providerModel: "qwen3-coder",
      messages: [{ role: "user", content: "Build site" }],
      tools: [],
      metadata: { max_output_tokens: 32768 },
    });
    assert.equal(bodies.at(-1)?.max_tokens, 32768);
  } finally {
    globalThis.fetch = originalFetch;
    if (prevKey === undefined) delete process.env.TRUNC_QWEN_KEY;
    else process.env.TRUNC_QWEN_KEY = prevKey;
  }

  // Ollama bridge maps max_output_tokens and max_completion_tokens into options.num_predict
  const fromOutput = buildOllamaChatRequest(
    { messages: [{ role: "user", content: "Build site" }], metadata: { max_output_tokens: 32768 } },
    "qwen2.5",
  );
  assert.equal((fromOutput.options as Record<string, unknown>).num_predict, 32768);

  const fromCompletion = buildOllamaChatRequest(
    { messages: [{ role: "user", content: "Build site" }], metadata: { max_completion_tokens: 24576 } },
    "qwen2.5",
  );
  assert.equal((fromCompletion.options as Record<string, unknown>).num_predict, 24576);

  // Example config no longer caps gemini-flash-free at 2048 tokens
  const exampleYaml = readFileSync(path.resolve("config/providers.example.yaml"), "utf8");
  assert.doesNotMatch(exampleYaml, /"maxOutputTokens"\s*:\s*2048/);
  assert.match(exampleYaml, /"maxOutputTokens"\s*:\s*65536/);
});

test("agy buffered JSON faithfully maps finish_reason including length/MAX_TOKENS and noisy preambles", () => {
  assert.deepEqual(
    parseAgyJsonOutput(JSON.stringify({ status: "SUCCESS", response: "<html>cut", finish_reason: "length" })),
    { output_text: "<html>cut", finish_reason: "length" },
  );
  assert.deepEqual(
    parseAgyJsonOutput(JSON.stringify({ status: "SUCCESS", response: "<html>cut", finishReason: "MAX_TOKENS" })),
    { output_text: "<html>cut", finish_reason: "length" },
  );
  assert.deepEqual(
    parseAgyJsonOutput(JSON.stringify({ status: "SUCCESS", response: "<html>cut", stop_reason: "max_tokens" })),
    { output_text: "<html>cut", finish_reason: "length" },
  );
  assert.deepEqual(
    parseAgyJsonOutput(JSON.stringify({
      status: "SUCCESS",
      response: "<html>cut",
      candidates: [{ finishReason: "MAX_TOKENS" }],
    })),
    { output_text: "<html>cut", finish_reason: "length" },
  );
  assert.deepEqual(
    parseAgyJsonOutput(JSON.stringify({ status: "MAX_TOKENS", response: "<html>cut" })),
    { output_text: "<html>cut", finish_reason: "length" },
  );
  assert.deepEqual(
    parseAgyJsonOutput(JSON.stringify({
      status: "SUCCESS",
      response: "filtered",
      finishReason: "SAFETY",
    })),
    { output_text: "filtered", finish_reason: "content_filter" },
  );
  // Pre-envelope debug JSON on an earlier line must not break parsing of the trailing envelope
  const noisy = `{"debug":"init"}\n${JSON.stringify({ status: "SUCCESS", response: "<html>ok</html>", finish_reason: "length" })}\n`;
  assert.deepEqual(parseAgyJsonOutput(noisy), { output_text: "<html>ok</html>", finish_reason: "length" });
});

test("Ollama and Gemini CLI bridges faithfully preserve length/MAX_TOKENS finish reasons", () => {
  const ollamaLen = parseOllamaChatResponse(
    { message: { content: "<html>partial" }, done_reason: "length" },
    [],
  );
  assert.equal(ollamaLen.finish_reason, "length");

  const ollamaMax = parseOllamaChatResponse(
    {
      message: {
        content: "",
        tool_calls: [{ function: { name: "write_file", arguments: { path: "index.html" } } }],
      },
      done_reason: "max_tokens",
    },
    [{ type: "function", function: { name: "write_file" } }],
  );
  assert.equal(ollamaMax.finish_reason, "length");

  const geminiMax = parseGeminiStreamJsonOutput(
    JSON.stringify({
      candidates: [{ content: { parts: [{ text: "<html>partial" }] }, finishReason: "MAX_TOKENS" }],
    }),
    [],
  );
  assert.equal(geminiMax.finish_reason, "length");
});

test("end-to-end agy-subscription, DeepSeek, and Qwen/llama.cpp length/max_tokens surface faithfully on chat and responses routes", async () => {
  const originalFetch = globalThis.fetch;
  const prevKey = process.env.TRUNC_ROUTE_KEY;
  process.env.TRUNC_ROUTE_KEY = "synthetic";

  let upstreamFinish = "max_tokens";
  globalThis.fetch = (async (_url, init) => {
    const body = JSON.parse(String(init?.body ?? "{}"));
    if (body.stream) {
      const payload =
        sse({ model: body.model, choices: [{ index: 0, delta: { content: "<html><body>cut" }, finish_reason: null }] }) +
        sse({
          model: body.model,
          choices: [{ index: 0, delta: {}, finish_reason: upstreamFinish }],
          usage: { prompt_tokens: 100, completion_tokens: 16384, total_tokens: 16484 },
        }) +
        sse("[DONE]");
      return new Response(payload, { headers: { "content-type": "text/event-stream" } });
    }
    return Response.json({
      model: body.model,
      choices: [{ message: { role: "assistant", content: "<html><body>cut" }, finish_reason: upstreamFinish }],
      usage: { prompt_tokens: 100, completion_tokens: 16384, total_tokens: 16484 },
    });
  }) as typeof fetch;

  const agyTruncatedProvider: ProviderConfig = {
    id: "agy-subscription",
    type: "cli",
    models: [{ id: "agy-gemini-4-neon", providerModel: "gemini-4-neon" }],
    responseCommand: {
      executable: process.execPath,
      args: [
        "-e",
        `setTimeout(() => { process.stdout.write(JSON.stringify({ output_text: "<html>cut", finish_reason: "MAX_TOKENS" })); }, 70);`,
      ],
      input: "request_json_stdin",
      output: "json_contract",
      timeoutMs: 5000,
    },
  };

  const registry = await ProviderRegistry.create([
    agyTruncatedProvider,
    {
      id: "local-qwen-llamacpp",
      type: "openai",
      baseUrl: "http://127.0.0.1:18787/v1",
      apiKeyEnv: "TRUNC_ROUTE_KEY",
      discovery: { enabled: false },
      models: [{ id: "qwen3-coder", providerModel: "qwen3-coder" }],
    },
  ]);

  const logs: Record<string, unknown>[] = [];
  const app = Fastify({
    disableRequestLogging: true,
    logger: {
      stream: new Writable({
        write(data, _enc, next) {
          logs.push(JSON.parse(String(data)));
          next();
        },
      }),
    },
  });
  installRequestCompletionLogging(app);
  await app.register(openAiRoutes, {
    prefix: "/v1",
    registry,
    n8nApiKeys: new Set(["fixture"]),
    sseKeepaliveIntervalMs: 25,
  });

  try {
    // 1. agy buffered JSON with MAX_TOKENS -> non-streaming 502 output_truncated (never false 200 stop)
    const agyNonStream = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: { authorization: "Bearer fixture" },
      payload: {
        model: "agy-gemini-4-neon",
        stream: false,
        messages: [{ role: "user", content: "Build site" }],
      },
    });
    assert.equal(agyNonStream.statusCode, 502, agyNonStream.body);
    assert.equal(agyNonStream.json().error.code, "output_truncated");
    assert.equal(logs.at(-1)?.finish_reason, "length");

    // 2. agy buffered SSE after keepalive -> emits finish_reason:"length" chunk + output_truncated error + [DONE]
    const agyStream = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: { authorization: "Bearer fixture" },
      payload: {
        model: "agy-gemini-4-neon",
        stream: true,
        messages: [{ role: "user", content: "Build site" }],
      },
    });
    assert.equal(agyStream.statusCode, 200);
    assert.match(agyStream.body, /"finish_reason":"length"/);
    assert.match(agyStream.body, /"code":"output_truncated"/);
    assert.match(agyStream.body, /data: \[DONE\]\n\n$/);

    // 3. OpenAI-compatible (Qwen / llama.cpp / Gemini) returning finish_reason:"max_tokens" or "MAX_TOKENS"
    for (const reason of ["max_tokens", "MAX_TOKENS", "length"]) {
      upstreamFinish = reason;
      const bufferedRes = await app.inject({
        method: "POST",
        url: "/v1/chat/completions",
        headers: { authorization: "Bearer fixture" },
        payload: {
          model: "qwen3-coder",
          stream: false,
          messages: [{ role: "user", content: "Build site" }],
        },
      });
      assert.equal(bufferedRes.statusCode, 502, `${reason}: ${bufferedRes.body}`);
      assert.equal(bufferedRes.json().error.code, "output_truncated");

      const streamRes = await app.inject({
        method: "POST",
        url: "/v1/chat/completions",
        headers: { authorization: "Bearer fixture" },
        payload: {
          model: "qwen3-coder",
          stream: true,
          messages: [{ role: "user", content: "Build site" }],
        },
      });
      assert.equal(streamRes.statusCode, 200);
      assert.match(streamRes.body, /"finish_reason":"length"/, `missing finish_reason=length for ${reason}`);
      assert.match(streamRes.body, /"code":"output_truncated"/);
      assert.match(streamRes.body, /data: \[DONE\]\n\n$/);

      const responsesStream = await app.inject({
        method: "POST",
        url: "/v1/responses",
        headers: { authorization: "Bearer fixture" },
        payload: {
          model: "qwen3-coder",
          stream: true,
          input: "Build site",
        },
      });
      assert.equal(responsesStream.statusCode, 200);
      assert.match(responsesStream.body, /"type":"response\.incomplete"/);
      assert.match(responsesStream.body, /"reason":"max_output_tokens"/);
      assert.match(responsesStream.body, /"code":"output_truncated"/);
      assert.match(responsesStream.body, /data: \[DONE\]\n\n$/);
    }
  } finally {
    await app.close();
    globalThis.fetch = originalFetch;
    if (prevKey === undefined) delete process.env.TRUNC_ROUTE_KEY;
    else process.env.TRUNC_ROUTE_KEY = prevKey;
  }
});

test("site-size HTML SSE stream (>3 MiB wire bytes, >300 KiB HTML + >300 KiB reasoning) preserves tail without aborting", async () => {
  assert.ok(MAX_OPENAI_STREAM_BYTES >= 32 * 1024 * 1024);
  assert.ok(MAX_OPENAI_STREAM_TEXT_CHARS >= 2 * 1024 * 1024);
  assert.ok(MAX_OPENAI_STREAM_REASONING_CHARS >= 2 * 1024 * 1024);

  // Build >3 MiB of realistic token-sized SSE JSON envelopes (>300 KiB reasoning + >300 KiB HTML)
  const reasoningChunkText = "Planning layout section and grid tokens. "; // 41 chars
  const htmlChunkText = "<section class=\"card\"><p>Content block</p></section>"; // 52 chars
  const reasoningCount = 9000; // ~369 KiB reasoning text, ~1.9 MiB SSE wire bytes
  const htmlCount = 7500; // ~390 KiB HTML text, ~1.7 MiB SSE wire bytes
  const tailMarker = "<!-- SITE_TAIL_INTACT --></body></html>";

  const encoder = new TextEncoder();
  let totalWireBytes = 0;
  let phase = 0;
  let index = 0;

  const response = new Response(
    new ReadableStream({
      pull(controller) {
        const batch: string[] = [];
        for (let i = 0; i < 64; i += 1) {
          if (phase === 0) {
            if (index < reasoningCount) {
              batch.push(
                sse({
                  id: "chatcmpl-big-site",
                  object: "chat.completion.chunk",
                  model: "deepseek-v4-pro",
                  choices: [{ index: 0, delta: { reasoning_content: reasoningChunkText }, finish_reason: null }],
                }),
              );
              index += 1;
              continue;
            }
            phase = 1;
            index = 0;
          }
          if (phase === 1) {
            if (index < htmlCount) {
              batch.push(
                sse({
                  id: "chatcmpl-big-site",
                  object: "chat.completion.chunk",
                  model: "deepseek-v4-pro",
                  choices: [{ index: 0, delta: { content: htmlChunkText }, finish_reason: null }],
                }),
              );
              index += 1;
              continue;
            }
            batch.push(
              sse({
                id: "chatcmpl-big-site",
                object: "chat.completion.chunk",
                model: "deepseek-v4-pro",
                choices: [{ index: 0, delta: { content: tailMarker }, finish_reason: "stop" }],
              }),
            );
            batch.push(sse("[DONE]"));
            phase = 2;
            break;
          }
          break;
        }
        if (batch.length > 0) {
          const bytes = encoder.encode(batch.join(""));
          totalWireBytes += bytes.byteLength;
          controller.enqueue(bytes);
        }
        if (phase === 2) {
          controller.close();
        }
      },
    }),
    { headers: { "content-type": "text/event-stream" } },
  );

  let streamedHtml = "";
  let doneEvent: { outputText?: string; reasoningText?: string; finishReason: string } | undefined;
  for await (const event of parseOpenAiStream(response, new AbortController().signal)) {
    if (event.type === "output_text_delta") {
      streamedHtml += event.delta;
    } else if (event.type === "done") {
      doneEvent = event;
    }
  }

  assert.ok(totalWireBytes > 3 * 1024 * 1024, `expected >3 MiB SSE wire bytes, got ${totalWireBytes}`);
  assert.ok(streamedHtml.length > 300_000, `expected >300 KiB HTML, got ${streamedHtml.length}`);
  assert.ok(streamedHtml.endsWith(tailMarker), "HTML tail marker must remain intact");
  assert.equal(doneEvent?.finishReason, "stop");
  assert.ok((doneEvent?.reasoningText?.length ?? 0) > 300_000);
  assert.equal(doneEvent?.outputText, streamedHtml);
});

test("CLI JSONL stream supports >2 MiB site-size output without stream_oversized truncation", async () => {
  assert.ok(MAX_CLI_STREAM_BYTES >= 32 * 1024 * 1024);
  const script = `
    const chunk = "<div class='row'>" + "x".repeat(200) + "</div>";
    let full = "<!doctype html><html><body>";
    process.stdout.write(JSON.stringify({ type: "output_text_delta", delta: full }) + "\\n");
    for (let i = 0; i < 6000; i++) {
      full += chunk;
      process.stdout.write(JSON.stringify({ type: "output_text_delta", delta: chunk }) + "\\n");
    }
    const tail = "<!-- CLI_TAIL_OK --></body></html>";
    full += tail;
    process.stdout.write(JSON.stringify({ type: "output_text_delta", delta: tail }) + "\\n");
    process.stdout.write(JSON.stringify({ type: "done", output_text: full, finish_reason: "stop" }) + "\\n");
  `;
  const provider = new CliProvider({
    id: "codex-cli",
    type: "cli",
    models: [{ id: "gpt-6-luna", providerModel: "gpt-6-luna" }],
    responseCommand: {
      executable: process.execPath,
      args: ["-e", script],
      input: "request_json_stdin",
      output: "json_contract",
      timeoutMs: 15_000,
    },
  });
  provider.supportsStreaming = () => true;

  let collected = "";
  let doneFinish = "";
  for await (const event of provider.runStream({
    requestId: "cli_big_html",
    model: "gpt-6-luna",
    providerModel: "gpt-6-luna",
    messages: [{ role: "user", content: "Build site" }],
    tools: [],
  })) {
    if (event.type === "output_text_delta") collected += event.delta;
    if (event.type === "done") doneFinish = event.finishReason;
  }

  // Raw JSONL output is >2.6 MiB (deltas + final done payload), well over the old 2 MiB cap
  assert.ok(collected.length > 1_200_000, `expected >1.2 MiB HTML, got ${collected.length}`);
  assert.ok(collected.endsWith("<!-- CLI_TAIL_OK --></body></html>"));
  assert.equal(doneFinish, "stop");
});

test("ContentNormalizer preserves trailing </html> across arbitrary chunk splits", () => {
  const html = "<!doctype html><html><body><p>Hello</p></body></html>";
  for (let split = 0; split <= html.length; split += 1) {
    const normalizer = new ContentNormalizer({ strip_think: true, strip_fence: false });
    const out =
      normalizer.push(html.slice(0, split)) +
      normalizer.push(html.slice(split)) +
      normalizer.push("", true);
    assert.equal(out, html, `tail lost when split at index ${split}`);
  }
});
