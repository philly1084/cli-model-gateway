import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import path from "node:path";
import Fastify from "fastify";
import { loadAppConfig, loadProvidersFile } from "../config.js";
import { loadProviderProfiles } from "../provider-profiles.js";
import { ProviderRegistry } from "../providers/registry.js";
import { openAiRoutes } from "../routes/openai.js";
import { gatewayPolicySchema } from "../utils/execution-policy.js";
import {
  getLongTimeoutFetchDispatcher,
  isFetchTimeoutError,
  parseDurationMs,
} from "../utils/http-timeouts.js";
import type { ProviderConfig } from "../types.js";

const sse = (value: unknown) => `data: ${typeof value === "string" ? value : JSON.stringify(value)}\n\n`;
const chunk = (delta: unknown, finish_reason: string | null = null) => ({
  model: "deepseek-v4-pro",
  choices: [{ index: 0, delta, finish_reason }],
});

test("default router, provider profile, example config, and policy timeouts support 15-minute builds", () => {
  const prevN8n = process.env.N8N_API_KEY;
  const prevAdmin = process.env.ADMIN_API_KEY;
  const prevReqTimeout = process.env.REQUEST_TIMEOUT_MS;
  const prevKeepalive = process.env.SSE_KEEPALIVE_INTERVAL_MS;
  try {
    process.env.N8N_API_KEY = "test-n8n";
    process.env.ADMIN_API_KEY = "test-admin";
    delete process.env.REQUEST_TIMEOUT_MS;
    delete process.env.SSE_KEEPALIVE_INTERVAL_MS;

    const appConfig = loadAppConfig();
    assert.equal(appConfig.requestTimeoutMs, 1_200_000);
    assert.equal(appConfig.sseKeepaliveIntervalMs, 15_000);
  } finally {
    if (prevN8n === undefined) delete process.env.N8N_API_KEY; else process.env.N8N_API_KEY = prevN8n;
    if (prevAdmin === undefined) delete process.env.ADMIN_API_KEY; else process.env.ADMIN_API_KEY = prevAdmin;
    if (prevReqTimeout === undefined) delete process.env.REQUEST_TIMEOUT_MS; else process.env.REQUEST_TIMEOUT_MS = prevReqTimeout;
    if (prevKeepalive === undefined) delete process.env.SSE_KEEPALIVE_INTERVAL_MS; else process.env.SSE_KEEPALIVE_INTERVAL_MS = prevKeepalive;
  }

  const profiles = loadProviderProfiles();
  assert.equal(profiles.get("deepseek")?.quirks.timeouts.total, 1_200_000);
  assert.equal(profiles.get("deepseek")?.quirks.timeouts.first_token, 180_000);
  assert.equal(profiles.get("agy-subscription")?.quirks.timeouts.total, 1_200_000);
  assert.equal(profiles.get("agy-subscription")?.quirks.timeouts.first_token, 180_000);

  const example = loadProvidersFile(path.resolve("config/providers.example.yaml"));
  const agy = example.providers.find((p) => p.id === "agy-subscription");
  const deepseek = example.providers.find((p) => p.id === "deepseek-api");
  assert.ok(agy?.type === "cli");
  assert.equal(agy.responseCommand.timeoutMs, 1_200_000);
  assert.ok(deepseek?.type === "openai");
  assert.equal(deepseek.timeoutMs, 1_200_000);

  // 15-minute (900s) and 20-minute (1200s) gateway policies are accepted
  const parsed = gatewayPolicySchema.parse({
    operationId: "html-build-15m",
    allowFallback: false,
    maxAttempts: 1,
    maxLatencyMs: 900_000,
  });
  assert.equal(parsed.maxLatencyMs, 900_000);
});

test("DeepSeek active reasoning_delta clears first-token timer and completes long HTML build", async () => {
  const originalFetch = globalThis.fetch;
  const originalSetTimeout = globalThis.setTimeout;
  const prevKey = process.env.DEEPSEEK_TIMEOUT_TEST_KEY;
  process.env.DEEPSEEK_TIMEOUT_TEST_KEY = "synthetic-key";
  // Shorten deepseek's 180_000 first-token timer to 40ms to simulate >first_token reasoning phase
  globalThis.setTimeout = ((callback: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) =>
    originalSetTimeout(callback, delay === 180_000 ? 40 : delay, ...args)) as typeof setTimeout;

  globalThis.fetch = (async () => {
    const encoder = new TextEncoder();
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode(sse(chunk({ role: "assistant", reasoning_content: "Planning HTML layout..." }))));
        originalSetTimeout(() => {
          controller.enqueue(encoder.encode(sse(chunk({ reasoning_content: " Writing CSS and sections..." }))));
        }, 45);
        originalSetTimeout(() => {
          controller.enqueue(encoder.encode(sse(chunk({ content: "<!doctype html><html><body>OK</body></html>" }, "stop"))));
          controller.enqueue(encoder.encode(sse("[DONE]")));
          controller.close();
        }, 160);
      },
    });
    return new Response(stream, { headers: { "content-type": "text/event-stream" } });
  }) as typeof fetch;

  const registry = await ProviderRegistry.create([
    {
      id: "deepseek-api",
      type: "openai",
      profile: "deepseek",
      baseUrl: "https://api.deepseek.com",
      apiKeyEnv: "DEEPSEEK_TIMEOUT_TEST_KEY",
      timeoutMs: 1_200_000,
      discovery: { enabled: false },
      models: [{ id: "deepseek-v4-pro", providerModel: "deepseek-v4-pro" }],
    },
  ]);
  const app = Fastify();
  await app.register(openAiRoutes, {
    prefix: "/v1",
    registry,
    n8nApiKeys: new Set(["fixture"]),
    sseKeepaliveIntervalMs: 30,
  });

  try {
    const response = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: { authorization: "Bearer fixture" },
      payload: {
        model: "deepseek-v4-pro",
        stream: true,
        messages: [{ role: "user", content: "Build an HTML site" }],
      },
    });
    assert.equal(response.statusCode, 200, response.body);
    assert.match(response.body, /: keepalive\n\n/, "expected SSE keepalive during silent reasoning");
    assert.match(response.body, /<!doctype html>/);
    assert.match(response.body, /data: \[DONE\]\n\n$/);
  } finally {
    await app.close();
    globalThis.fetch = originalFetch;
    globalThis.setTimeout = originalSetTimeout;
    if (prevKey === undefined) delete process.env.DEEPSEEK_TIMEOUT_TEST_KEY;
    else process.env.DEEPSEEK_TIMEOUT_TEST_KEY = prevKey;
  }
});

test("buffered SSE streams (e.g. agy-gemini-4-neon) send keepalives while waiting and preserve short-chat behavior", async () => {
  const delayConfig = (delayMs: number): ProviderConfig => ({
    id: "agy-subscription",
    type: "cli",
    models: [{ id: "agy-gemini-4-neon", providerModel: "gemini-4-neon" }],
    responseCommand: {
      executable: process.execPath,
      args: [
        "-e",
        `setTimeout(() => { process.stdout.write(JSON.stringify({ output_text: "<html>done</html>", finish_reason: "stop" })); }, ${delayMs});`,
      ],
      input: "request_json_stdin",
      output: "json_contract",
      timeoutMs: 5000,
    },
  });

  // 1. Long buffered stream emits : keepalive comments while waiting (chat + responses)
  for (const endpoint of ["/v1/chat/completions", "/v1/responses"] as const) {
    const registry = await ProviderRegistry.create([delayConfig(140)]);
    const app = Fastify();
    await app.register(openAiRoutes, {
      prefix: "/v1",
      registry,
      n8nApiKeys: new Set(["fixture"]),
      sseKeepaliveIntervalMs: 35,
    });
    try {
      const payload =
        endpoint === "/v1/responses"
          ? { model: "agy-gemini-4-neon", stream: true, input: "Build an HTML site" }
          : { model: "agy-gemini-4-neon", stream: true, messages: [{ role: "user", content: "Build an HTML site" }] };
      const response = await app.inject({
        method: "POST",
        url: endpoint,
        headers: { authorization: "Bearer fixture" },
        payload,
      });
      assert.equal(response.statusCode, 200, response.body);
      assert.match(response.body, /: stream-open\n\n/);
      assert.match(response.body, /: keepalive\n\n/);
      assert.match(response.body, /<html>done<\/html>/);
      assert.match(response.body, /data: \[DONE\]\n\n$/);
    } finally {
      await app.close();
    }
  }

  // 2. Short chat finishes well before keepalive interval: no : keepalive, exact normal headers
  const fastRegistry = await ProviderRegistry.create([delayConfig(5)]);
  const fastApp = Fastify();
  await fastApp.register(openAiRoutes, {
    prefix: "/v1",
    registry: fastRegistry,
    n8nApiKeys: new Set(["fixture"]),
    sseKeepaliveIntervalMs: 15_000,
  });
  try {
    const response = await fastApp.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: { authorization: "Bearer fixture" },
      payload: {
        model: "agy-gemini-4-neon",
        stream: true,
        messages: [{ role: "user", content: "Hi" }],
      },
    });
    assert.equal(response.statusCode, 200, response.body);
    assert.equal(response.headers["x-gateway-served-model"], "agy-gemini-4-neon");
    assert.equal(response.headers["x-gateway-fallback"], "false");
    assert.doesNotMatch(response.body, /: keepalive/);
    assert.match(response.body, /<html>done<\/html>/);
  } finally {
    await fastApp.close();
  }
});

test("CLI and HTTP provider timeouts return clear 504 / SSE error naming the model", async () => {
  // 1. CLI provider (agy-gemini-4-neon) timeout: non-streaming returns HTTP 504 naming model
  const slowCliProvider: ProviderConfig = {
    id: "agy-subscription",
    type: "cli",
    models: [{ id: "agy-gemini-4-neon", providerModel: "gemini-4-neon" }],
    responseCommand: {
      executable: process.execPath,
      args: ["-e", "setTimeout(() => {}, 5000)"],
      input: "request_json_stdin",
      output: "json_contract",
      timeoutMs: 120,
    },
  };
  const cliRegistry = await ProviderRegistry.create([slowCliProvider]);
  const cliApp = Fastify();
  await cliApp.register(openAiRoutes, {
    prefix: "/v1",
    registry: cliRegistry,
    n8nApiKeys: new Set(["fixture"]),
    sseKeepaliveIntervalMs: 35,
  });
  try {
    const nonStream = await cliApp.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: { authorization: "Bearer fixture" },
      payload: {
        model: "agy-gemini-4-neon",
        stream: false,
        messages: [{ role: "user", content: "Build a site" }],
      },
    });
    assert.equal(nonStream.statusCode, 504, nonStream.body);
    assert.equal(nonStream.json().error.code, "upstream_timeout");
    assert.match(nonStream.json().error.message, /agy-gemini-4-neon/);

    // Streaming after keepalive already opened SSE emits clear SSE error naming model + [DONE]
    const streamed = await cliApp.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: { authorization: "Bearer fixture" },
      payload: {
        model: "agy-gemini-4-neon",
        stream: true,
        messages: [{ role: "user", content: "Build a site" }],
      },
    });
    assert.equal(streamed.statusCode, 200, streamed.body);
    assert.match(streamed.body, /: keepalive\n\n/);
    assert.match(streamed.body, /"code":"upstream_timeout"/);
    assert.match(streamed.body, /agy-gemini-4-neon/);
    assert.match(streamed.body, /data: \[DONE\]\n\n$/);

    // /v1/responses streaming after keepalive emits SSE error naming model + [DONE]
    const streamedResponses = await cliApp.inject({
      method: "POST",
      url: "/v1/responses",
      headers: { authorization: "Bearer fixture" },
      payload: {
        model: "agy-gemini-4-neon",
        stream: true,
        input: "Build a site",
      },
    });
    assert.equal(streamedResponses.statusCode, 200, streamedResponses.body);
    assert.match(streamedResponses.body, /: keepalive\n\n/);
    assert.match(streamedResponses.body, /"code":"upstream_timeout"/);
    assert.match(streamedResponses.body, /agy-gemini-4-neon/);
    assert.match(streamedResponses.body, /data: \[DONE\]\n\n$/);
  } finally {
    await cliApp.close();
  }

  // 2. OpenAI-compatible provider (deepseek-v4-pro) timeout names model in HTTP 504
  const originalFetch = globalThis.fetch;
  const prevKey = process.env.DEEPSEEK_TIMEOUT_TEST_KEY;
  process.env.DEEPSEEK_TIMEOUT_TEST_KEY = "synthetic-key";
  globalThis.fetch = (async (_url, init) =>
    new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
    })) as typeof fetch;

  const dsRegistry = await ProviderRegistry.create([
    {
      id: "deepseek-api",
      type: "openai",
      baseUrl: "https://api.deepseek.com",
      apiKeyEnv: "DEEPSEEK_TIMEOUT_TEST_KEY",
      timeoutMs: 60,
      discovery: { enabled: false },
      models: [{ id: "deepseek-v4-pro", providerModel: "deepseek-v4-pro" }],
    },
  ]);
  const dsApp = Fastify();
  await dsApp.register(openAiRoutes, {
    prefix: "/v1",
    registry: dsRegistry,
    n8nApiKeys: new Set(["fixture"]),
    sseKeepaliveIntervalMs: 15_000,
  });
  try {
    const response = await dsApp.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: { authorization: "Bearer fixture" },
      payload: {
        model: "deepseek-v4-pro",
        stream: false,
        messages: [{ role: "user", content: "Build a site" }],
      },
    });
    assert.equal(response.statusCode, 504, response.body);
    assert.equal(response.json().error.code, "upstream_timeout");
    assert.match(response.json().error.message, /deepseek-v4-pro/);
  } finally {
    await dsApp.close();
    globalThis.fetch = originalFetch;
    if (prevKey === undefined) delete process.env.DEEPSEEK_TIMEOUT_TEST_KEY;
    else process.env.DEEPSEEK_TIMEOUT_TEST_KEY = prevKey;
  }
});

test("http-timeouts parses durations, detects undici timeout errors, and builds extended fetch dispatcher", async () => {
  assert.equal(parseDurationMs("18m", 1000), 1_080_000);
  assert.equal(parseDurationMs("900s", 1000), 900_000);
  assert.equal(parseDurationMs("1h", 1000), 3_600_000);
  assert.equal(parseDurationMs("1200000ms", 1000), 1_200_000);
  assert.equal(parseDurationMs("invalid", 5000), 5000);

  const undiciErr = new TypeError("fetch failed", {
    cause: Object.assign(new Error("Headers Timeout Error"), { code: "UND_ERR_HEADERS_TIMEOUT" }),
  });
  assert.equal(isFetchTimeoutError(undiciErr), true);
  assert.equal(isFetchTimeoutError(new Error("connection refused")), false);

  const server = http.createServer((_req, res) => {
    setTimeout(() => {
      if (!res.destroyed) {
        res.writeHead(200, { "content-type": "text/plain" });
        res.end("ok");
      }
    }, 150);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const url = `http://127.0.0.1:${address.port}`;
  try {
    const shortDispatcher = getLongTimeoutFetchDispatcher(40, { force: true });
    assert.ok(shortDispatcher, "expected Undici Agent dispatcher on Node 20+");
    await assert.rejects(
      fetch(url, { dispatcher: shortDispatcher } as RequestInit),
      (err: unknown) => isFetchTimeoutError(err),
    );
    const longDispatcher = getLongTimeoutFetchDispatcher(2000, { force: true });
    const okRes = await fetch(url, { dispatcher: longDispatcher } as RequestInit);
    assert.equal(okRes.status, 200);
    assert.equal(await okRes.text(), "ok");
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
