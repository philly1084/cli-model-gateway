import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import Fastify from "fastify";
import { ProviderRegistry } from "../providers/registry.js";
import { openAiRoutes } from "../routes/openai.js";
import { MediaStore } from "../media/store.js";
import { generateGeminiImage, parseGeminiGenerateContentImage } from "../media/gemini-image.js";
import { DEFAULT_CODEX_IMAGE_TURN_MODEL, isChatGptCodexLatestUnsupportedError, parseImageTurnModel, resolveCodexAppServerTurnModel } from "../scripts/codex-appserver-bridge.js";
import { completeRequest, loadAgySubscriptionConfig, type SpawnFn } from "../scripts/agy-subscription-bridge.js";
import { createAgySubscriptionWorker } from "../scripts/agy-subscription-worker.js";
import { UpstreamError, cliModelErrorDetector } from "../utils/upstream-error.js";
import type { CliProviderConfig } from "../types.js";

const TINY_PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=", "base64");
const TINY_PNG_B64 = TINY_PNG.toString("base64");

function mockSpawn(handler: (cwd: string | undefined, child: EventEmitter & { stdout: EventEmitter; stderr: EventEmitter; kill: (sig?: string) => boolean }) => void): SpawnFn {
  return ((_cmd, _args, opts) => {
    const child = Object.assign(new EventEmitter(), {
      stdout: Object.assign(new EventEmitter(), { setEncoding() {} }),
      stderr: Object.assign(new EventEmitter(), { setEncoding() {} }),
      kill: () => { setImmediate(() => child.emit("close", 143)); return true; },
    });
    setImmediate(() => handler(typeof opts.cwd === "string" ? opts.cwd : undefined, child));
    return child as unknown as ReturnType<SpawnFn>;
  }) as SpawnFn;
}

test("ChatGPT usage-limit responses classify as 429 rate_limited with retry time, not model_unavailable_for_plan", async () => {
  const err = cliModelErrorDetector()("stderr", "You've hit your usage limit for Codex. Try again at 6:13 PM.\n");
  assert.ok(err instanceof UpstreamError);
  assert.equal(err.status, 429);
  assert.equal(err.code, "rate_limited");
  assert.match(err.message, /6:13 PM/);

  const plan = "Model codex-latest is not supported by your ChatGPT plan. Check your usage limit.";
  assert.equal(cliModelErrorDetector()("stderr", plan)?.code, "model_unavailable");
  assert.equal(isChatGptCodexLatestUnsupportedError(plan), true);
  assert.equal(cliModelErrorDetector()("stderr", JSON.stringify({status: 403, error: {message: "You hit your usage limit"}})), undefined);
  const script = `process.stderr.write("You've hit your usage limit. Upgrade to Pro or try again at 6:13 PM.\\n"); process.exit(1);`;
  const codexCfg: CliProviderConfig = {
    id: "codex-cli", type: "cli",
    models: [{ id: "gpt-image-2", providerModel: "codex-latest", capabilities: ["image_generation"] }],
    responseCommand: { executable: process.execPath, args: ["-e", script], input: "request_json_stdin", output: "json_contract", timeoutMs: 10000 },
  };
  const app = Fastify();
  await app.register(openAiRoutes, { prefix: "/v1", registry: await ProviderRegistry.create([codexCfg]), n8nApiKeys: new Set(["k"]) });
  try {
    const res = await app.inject({ method: "POST", url: "/v1/images/generations", headers: { authorization: "Bearer k" }, payload: { model: "gpt-image-2", prompt: "A red bike" } });
    assert.equal(res.statusCode, 429);
    assert.equal(res.json().error.code, "rate_limited");
    assert.match(res.json().error.message, /6:13 PM/);
  } finally { await app.close(); }
});

test("image-turn model selection defaults to gpt-6.3-astra, honors env override, and aliases astra-image", async () => {
  assert.equal(parseImageTurnModel({}), DEFAULT_CODEX_IMAGE_TURN_MODEL);
  assert.equal(parseImageTurnModel({ CODEX_IMAGE_TURN_MODEL: "gpt-6.4-astra" }), "gpt-6.4-astra");
  assert.equal(resolveCodexAppServerTurnModel("codex-latest", "images_generations"), "gpt-6.3-astra");
  assert.equal(resolveCodexAppServerTurnModel("astra-image", "images_generations", "gpt-6.3-astra"), "gpt-6.3-astra");
  assert.equal(isChatGptCodexLatestUnsupportedError(new Error("codex-latest is not supported for this account")), true);
  assert.equal(isChatGptCodexLatestUnsupportedError(new Error("You've hit your usage limit for codex-latest")), false);

  const registry = await ProviderRegistry.create([{
    id: "codex-cli", type: "cli",
    models: [{ id: "gpt-image-2", providerModel: "codex-latest", capabilities: ["image_generation"] }],
    responseCommand: { executable: "node", args: ["dist/scripts/codex-appserver-bridge.js"], input: "request_json_stdin", output: "json_contract", timeoutMs: 1000 },
  }]);
  assert.equal(registry.resolvePreferredImageGenerationModel("astra-image"), "gpt-image-2");
  assert.equal(registry.listModels().some((m) => m.id === "astra-image"), false);
});

test("agy worker POST /v1/images handles auth, happy path, no-image, timeout, and always deletes temp dirs", async () => {
  const baseDir = mkdtempSync(path.join(os.tmpdir(), "agy-worker-test-"));
  const runCase = async (spawnFn: SpawnFn, timeoutMs = 5000, imageEnabled = true) => {
    const server = createAgySubscriptionWorker({ bind: "127.0.0.1", port: 0, token: "tok", executable: "agy", imageEnabled, printTimeout: "10m" }, { spawnFn, timeoutMs, tempBaseDir: baseDir });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const { port } = server.address() as AddressInfo;
    try {
      assert.equal((await fetch(`http://127.0.0.1:${port}/v1/images`, { method: "POST", body: JSON.stringify({ prompt: "bike" }) })).status, 401);
      return await fetch(`http://127.0.0.1:${port}/v1/images`, {
        method: "POST", headers: { authorization: "Bearer tok", "content-type": "application/json" },
        body: JSON.stringify({ prompt: "A red bike", size: "1024x1024" }),
      });
    } finally { await new Promise<void>((r) => server.close(() => r())); }
  };
  try {
    assert.equal((await runCase(mockSpawn(() => assert.fail("disabled")), 5000, false)).status, 503);
    const failed = await runCase(mockSpawn((_cwd, child) => { child.stderr.emit("data", "private prompt"); child.emit("close", 1); }));
    assert.doesNotMatch(await failed.text(), /private prompt/);
    const okRes = await runCase(mockSpawn((cwd, child) => { writeFileSync(path.join(cwd!, "bike.png"), TINY_PNG); child.emit("close", 0); }));
    assert.equal(okRes.status, 200);
    assert.deepEqual(await okRes.json(), { b64_json: TINY_PNG_B64, mime: "image/png" });
    assert.deepEqual(readdirSync(baseDir), []);

    assert.equal((await runCase(mockSpawn((_cwd, child) => { child.emit("close", 0); }))).status, 502);
    assert.deepEqual(readdirSync(baseDir), []);

    let killed = false;
    assert.equal((await runCase(mockSpawn((_dir, child) => { child.kill = () => { killed = true; return false; }; }), 50)).status, 504);
    assert.equal(killed, true);
    assert.deepEqual(readdirSync(baseDir), []);
  } finally { rmSync(baseDir, { recursive: true, force: true }); }
});

test("agy bridge maps images_generations in http and local modes and respects AGY_IMAGE_ENABLED", async () => {
  await assert.rejects(completeRequest(loadAgySubscriptionConfig({ AGY_SUBSCRIPTION_MODE: "http" }), "google-nano-banana", { requestKind: "images_generations", prompt: "cat" }), /disabled/i);
  let seenUrl = "";
  const httpOut = await completeRequest(
    loadAgySubscriptionConfig({ AGY_IMAGE_ENABLED: "true", AGY_SUBSCRIPTION_MODE: "http", AGY_SUBSCRIPTION_URL: "http://127.0.0.1:8787", AGY_SUBSCRIPTION_TOKEN: "sec" }),
    "google-nano-banana",
    { requestKind: "images_generations", prompt: "cat", metadata: { size: "1024x1024" } },
    { fetchFn: (async (url) => { seenUrl = String(url); return new Response(JSON.stringify({ b64_json: TINY_PNG_B64, mime: "image/png" }), { status: 200 }); }) as typeof fetch },
  );
  assert.equal(seenUrl, "http://127.0.0.1:8787/v1/images");
  assert.equal(JSON.parse(httpOut.output_text).data[0].b64_json, TINY_PNG_B64);

  const localOut = await completeRequest(
    loadAgySubscriptionConfig({ AGY_IMAGE_ENABLED: "true", AGY_SUBSCRIPTION_MODE: "local", AGY_SUBSCRIPTION_EXECUTABLE: "agy" }),
    "google-nano-banana",
    { requestKind: "images_generations", prompt: "cat" },
    { spawnFn: mockSpawn((cwd, child) => { writeFileSync(path.join(cwd!, "out.png"), TINY_PNG); child.emit("close", 0); }) },
  );
  assert.equal(JSON.parse(localOut.output_text).data[0].b64_json, TINY_PNG_B64);
});

test("gemini image parses inlineData, falls back to 2.5-flash-image, and maps 429 quota clearly", async () => {
  assert.deepEqual(parseGeminiGenerateContentImage({ candidates: [{ content: { parts: [{ inlineData: { mimeType: "image/png", data: TINY_PNG_B64 } }] } }] }), { b64_json: TINY_PNG_B64, mime: "image/png" });
  const called: string[] = [];
  const ok = await generateGeminiImage({
    prompt: "sunset", apiKey: "test-key",
    fetchFn: (async (url, init) => {
      called.push(String(url));
      assert.deepEqual(JSON.parse(String(init?.body)).generationConfig.responseModalities, ["IMAGE"]);
      if (called.length === 1) return new Response(JSON.stringify({ error: { code: 404 } }), { status: 404 });
      return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ inline_data: { mime_type: "image/png", data: TINY_PNG_B64 } }] } }] }), { status: 200 });
    }) as typeof fetch,
  });
  assert.equal(ok.model, "gemini-2.5-flash-image");
  assert.match(called[0]!, /gemini-3\.1-flash-image:generateContent/);

  await assert.rejects(
    generateGeminiImage({ prompt: "sunset", apiKey: "test-key", fetchFn: (async () => new Response(JSON.stringify({ error: { status: "RESOURCE_EXHAUSTED" } }), { status: 429 })) as typeof fetch }),
    (e: unknown) => e instanceof UpstreamError && e.status === 429 && e.code === "rate_limited" && /quota exhausted/i.test(e.message),
  );
});

test("MediaStore TTL expiry, GET /v1/media auth, response_format=url, caps, and feature flags", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "gateway-media-test-"));
  let now = 1_000_000;
  const store = new MediaStore({ dir, ttlMs: 1000, maxBytes: 1024, sweepIntervalMs: 0, now: () => now });
  const registry = await ProviderRegistry.create([
    { id: "codex-cli", type: "cli", models: [{ id: "gpt-image-2", providerModel: "codex-latest", capabilities: ["image_generation"] }], responseCommand: { executable: "node", args: ["-e", ""], input: "request_json_stdin", output: "json_contract", timeoutMs: 1000 } },
    { id: "agy-subscription", type: "cli", models: [{ id: "google-nano-banana", providerModel: "google-nano-banana", capabilities: ["image_generation"], manualOnly: true, autoEligible: false }], responseCommand: { executable: "node", args: ["-e", ""], input: "request_json_stdin", output: "json_contract", timeoutMs: 1000 } },
  ]);
  registry.getProvider("codex-cli")!.run = async () => ({ outputText: JSON.stringify({ data: [{ b64_json: TINY_PNG_B64 }] }), toolCalls: [], finishReason: "stop" });

  const prev = { agy: process.env.AGY_IMAGE_ENABLED, gem: process.env.GEMINI_IMAGE_ENABLED, key: process.env.GEMINI_API_KEY, maxBytes: process.env.GATEWAY_MEDIA_MAX_BYTES };
  delete process.env.AGY_IMAGE_ENABLED;
  delete process.env.GEMINI_IMAGE_ENABLED;
  let geminiCalls = 0;
  const app = Fastify();
  await app.register(openAiRoutes, {
    prefix: "/v1", registry, n8nApiKeys: new Set(["api-k"]), mediaStore: store,
    geminiImageFetch: (async () => ++geminiCalls === 1 ? new Response("{}", { status: 404 }) : new Response(JSON.stringify({ candidates: [{ content: { parts: [{ inlineData: { mimeType: "image/png", data: TINY_PNG_B64 } }] } }] }), { status: 200 })) as typeof fetch,
  });
  const hdr = { authorization: "Bearer api-k" };
  try {
    assert.equal(registry.resolvePreferredImageGenerationModel("google-nano-banana"), "gpt-image-2");
    writeFileSync(path.join(dir, "unrelated.json"), "{}");
    assert.equal(await store.sweep(), 0);
    assert.ok(existsSync(path.join(dir, "unrelated.json")));
    for (const id of ["..%2Ffoo", "..%5Cfoo", "img_bad.json"]) {
      assert.equal((await app.inject({ method: "GET", url: "/v1/media/" + id, headers: hdr })).statusCode, 404);
    }
    const idsOff = (await app.inject({ method: "GET", url: "/v1/models", headers: hdr })).json().data.map((m: { id: string }) => m.id);
    assert.ok(idsOff.includes("gpt-image-2") && !idsOff.includes("google-nano-banana") && !idsOff.includes("gemini-flash-image"));
    for (const model of ["google-nano-banana", "gemini-flash-image"]) {
      const r = await app.inject({ method: "POST", url: "/v1/images/generations", headers: hdr, payload: { model, prompt: "cat" } });
      assert.equal(r.statusCode, 503);
      assert.equal(r.json().error.code, "provider_disabled");
    }

    assert.equal((await app.inject({ method: "POST", url: "/v1/images/generations", headers: hdr, payload: { model: "gpt-image-2", prompt: "cat", n: 3 } })).statusCode, 400);
    assert.equal((await app.inject({ method: "POST", url: "/v1/images/generations", headers: hdr, payload: { model: "gpt-image-2", prompt: "cat", size: "999x999" } })).statusCode, 400);
    assert.equal((await app.inject({ method: "POST", url: "/v1/images/generations", headers: hdr, payload: { model: "gpt-image-2", prompt: "x".repeat(4001) } })).statusCode, 400);
    process.env.GATEWAY_MEDIA_MAX_BYTES = "10";
    assert.equal((await app.inject({ method: "POST", url: "/v1/images/generations", headers: hdr, payload: { model: "gpt-image-2", prompt: "cat" } })).statusCode, 502);
    delete process.env.GATEWAY_MEDIA_MAX_BYTES;

    const gen = await app.inject({ method: "POST", url: "/v1/images/generations", headers: { ...hdr, host: "gw.local" }, payload: { model: "astra-image", prompt: "cat", response_format: "url" } });
    assert.equal(gen.statusCode, 200);
    const mediaUrl = new URL(gen.json().data[0].url);
    assert.equal(mediaUrl.origin, "http://gw.local");
    assert.equal((await app.inject({ method: "GET", url: mediaUrl.pathname })).statusCode, 401);
    const got = await app.inject({ method: "GET", url: mediaUrl.pathname, headers: { "x-api-key": "api-k" } });
    assert.equal(got.statusCode, 200);
    assert.equal(got.headers["content-type"], "image/png");
    assert.deepEqual(got.rawPayload, TINY_PNG);

    now += 2000;
    assert.equal((await app.inject({ method: "GET", url: mediaUrl.pathname, headers: hdr })).statusCode, 404);
    assert.equal(existsSync(path.join(dir, `${mediaUrl.pathname.split("/").pop()}.bin`)), false);

    process.env.AGY_IMAGE_ENABLED = "true";
    process.env.GEMINI_IMAGE_ENABLED = "true";
    process.env.GEMINI_API_KEY = "k";
    const idsOn = (await app.inject({ method: "GET", url: "/v1/models", headers: hdr })).json().data.map((m: { id: string }) => m.id);
    assert.ok(idsOn.includes("google-nano-banana") && idsOn.includes("gemini-flash-image"));
    const gemGen = await app.inject({ method: "POST", url: "/v1/images/generations", headers: hdr, payload: { model: "gemini-flash-image", prompt: "cat" } });
    assert.equal(gemGen.statusCode, 200);
    assert.equal(gemGen.json().provider_call_count, 2);
    assert.equal(gemGen.json().data[0].b64_json, TINY_PNG_B64);
  } finally {
    if (prev.agy === undefined) delete process.env.AGY_IMAGE_ENABLED; else process.env.AGY_IMAGE_ENABLED = prev.agy;
    if (prev.gem === undefined) delete process.env.GEMINI_IMAGE_ENABLED; else process.env.GEMINI_IMAGE_ENABLED = prev.gem;
    if (prev.key === undefined) delete process.env.GEMINI_API_KEY; else process.env.GEMINI_API_KEY = prev.key;
    if (prev.maxBytes === undefined) delete process.env.GATEWAY_MEDIA_MAX_BYTES; else process.env.GATEWAY_MEDIA_MAX_BYTES = prev.maxBytes;
    store.close();
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Codex 0.177.4 image events survive the CLI, registry and route without leaking diagnostics", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "image-rpc-"));
  const fixture = path.join(dir, "app-server.cjs");
  // Preload a local stdio double so even executable fallback cannot contact Codex.
  writeFileSync(fixture, `
    const { PassThrough } = require("node:stream");
    require("node:child_process").spawn = () => {
      const child = Object.assign(new (require("node:events").EventEmitter)(), {
        stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill() {}
      });
      const send = value => child.stdout.write(JSON.stringify(value) + "\\n");
      const emit = (method, item, turnId = "turn") => send({method, params:{threadId:"thread", turnId, item}});
      child.stdin.on("data", chunk => {
        const {id,method,params} = JSON.parse(chunk);
        if (method === "initialize") send({id,result:{}});
        if (method === "thread/start") send({id,result:{thread:{id:"thread"}}});
        if (method !== "turn/start") return;
        send({id,result:{turn:{id:"turn"}}});
        child.stderr.write("private diagnostic");
        const name = params.input[0].text.includes("unexpected") ? "other" : "exec";
        emit("rawResponseItem/completed", {type:"custom_tool_call",name,status:"completed",call_id:"call",input:"redacted free text"});
        emit("item/completed", {type:"imageGeneration",status:"completed",result:"a".repeat(120)}, "other");
        emit("item/completed", {type:"imageGeneration",status:"completed",result:"${TINY_PNG_B64}",savedPath:"redacted",revisedPrompt:"private revision"});
        emit("rawResponseItem/completed", {type:"custom_tool_call_output",call_id:"call",output:[{type:"input_image",image_url:"data:image/png;base64,${TINY_PNG_B64}"}]});
        send({method:"turn/completed",params:{turn:{id:"turn",status:"completed"}}});
      });
      return child;
    };
  `);
  let logs = "";
  const app = Fastify({ logger: { stream: { write(line: string) { logs += line; } } } });
  try {
    const registry = await ProviderRegistry.create([{
      id: "codex-cli", type: "cli",
      models: [{ id: "gpt-image-2", providerModel: "codex-latest", capabilities: ["image_generation"] }],
      responseCommand: {
        executable: process.execPath, args: ["--require", fixture, "dist/scripts/codex-appserver-bridge.js", "--model", "{{provider_model}}"],
        input: "request_json_stdin", output: "json_contract", timeoutMs: 10000,
      },
    }]);
    await app.register(openAiRoutes, { prefix: "/v1", registry, n8nApiKeys: new Set(["k"]) });
    const post = (prompt: string) => app.inject({ method: "POST", url: "/v1/images/generations", headers: { "x-api-key": "k" }, payload: { model: "gpt-image-2", prompt } });
    const response = await post("private prompt");
    assert.equal(response.statusCode, 200);
    assert.equal(response.json().provider_call_count, 1);
    assert.equal(response.json().data[0].b64_json, TINY_PNG_B64);
    const bad = await post("unexpected");
    assert.equal(bad.statusCode, 502);
    assert.equal(bad.json().error.code, "custom_tool_input_unmappable");
    assert.match(logs, /"providerCallCount":1/);
    assert.match(logs, /"returnedCount":1/);
    assert.doesNotMatch(logs, /private|iVBOR|redacted free text/);
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
