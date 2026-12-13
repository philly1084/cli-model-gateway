import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import Fastify from "fastify";
import { ProviderRegistry } from "../providers/registry.js";
import { openAiRoutes } from "../routes/openai.js";
import { MediaStore } from "../media/store.js";
import { generateGoogleVeoVideo, generateAstraVideo } from "../media/video-providers.js";
import { VideoJobManager } from "../media/video-jobs.js";

const FAKE_MP4 = Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32]);
const HDR = { authorization: "Bearer vid-k", host: "gw.local" };

function withEnv<T>(patch: Record<string, string | undefined>, fn: () => Promise<T>): Promise<T> {
  const prev: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(patch)) {
    prev[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  return fn().finally(() => {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
}

async function createTestApp(opts: { fetchFn?: typeof fetch; ttlMs?: number; timeoutMs?: number; now?: () => number; logChunks?: string[] } = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "gateway-video-test-"));
  const store = new MediaStore({ dir, ttlMs: opts.ttlMs ?? 5000, maxBytes: 1024 * 1024, sweepIntervalMs: 0, now: opts.now });
  const videoManager = new VideoJobManager({
    mediaStore: store,
    fetchFn: opts.fetchFn,
    now: opts.now,
    sweepIntervalMs: 0,
    pollIntervalMs: 5,
    timeoutMs: opts.timeoutMs ?? 5000,
  });
  const registry = await ProviderRegistry.create([{
    id: "dummy",
    type: "cli",
    models: [{ id: "dummy-chat", providerModel: "dummy-chat", capabilities: ["chat"] }],
    responseCommand: { executable: "node", args: ["-e", ""], input: "request_json_stdin", output: "json_contract", timeoutMs: 1000 },
  }]);
  const app = opts.logChunks
    ? Fastify({ logger: { level: "info", stream: { write(chunk: string) { opts.logChunks!.push(chunk); } } } })
    : Fastify();
  await app.register(openAiRoutes, {
    prefix: "/v1",
    registry,
    n8nApiKeys: new Set(["vid-k"]),
    mediaStore: store,
    videoManager,
  });
  return {
    app,
    store,
    videoManager,
    cleanup: async () => {
      videoManager.close();
      store.close();
      await app.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

async function waitForStatus(app: ReturnType<typeof Fastify>, url: string, wanted: Set<string>, tries = 80) {
  for (let i = 0; i < tries; i += 1) {
    const res = await app.inject({ method: "GET", url, headers: HDR });
    const body = res.json();
    if (res.statusCode === 200 && wanted.has(body.status)) return body;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`Timed out waiting for status ${[...wanted].join("|")}`);
}

test("video endpoints ship disabled by default (503 video_generation_disabled, models unlisted, auth enforced)", async () => {
  await withEnv({ GEMINI_VIDEO_ENABLED: undefined, ASTRA_VIDEO_ENABLED: undefined }, async () => {
    const ctx = await createTestApp();
    try {
      assert.equal((await ctx.app.inject({ method: "POST", url: "/v1/videos/generations", payload: { model: "google-veo", prompt: "cat" } })).statusCode, 401);
      assert.equal((await ctx.app.inject({ method: "GET", url: "/v1/videos/vid_missing" })).statusCode, 401);

      const modelsRes = await ctx.app.inject({ method: "GET", url: "/v1/models", headers: HDR });
      const ids = modelsRes.json().data.map((m: { id: string }) => m.id);
      assert.equal(ids.includes("google-veo"), false);
      assert.equal(ids.includes("astra-video"), false);

      const postRes = await ctx.app.inject({
        method: "POST",
        url: "/v1/videos/generations",
        headers: HDR,
        payload: { model: "google-veo", prompt: "A serene ocean wave" },
      });
      assert.equal(postRes.statusCode, 503);
      assert.equal(postRes.json().error.code, "video_generation_disabled");
    } finally {
      await ctx.cleanup();
    }
  });
});

test("google-veo job lifecycle queued->in_progress->completed, polling alias, media auth, and TTL expiry", async () => {
  let now = 2_000_000;
  let releaseFinalPoll!: () => void;
  const finalPollGate = new Promise<void>((r) => { releaseFinalPoll = r; });
  let pollCalls = 0;
  const seenUrls: string[] = [];

  const mockFetch = (async (url, init) => {
    const u = String(url);
    seenUrls.push(u);
    if (u.includes(":predictLongRunning")) {
      const headers = new Headers(init?.headers);
      assert.equal(headers.get("x-goog-api-key"), "gem-secret-key");
      const reqBody = JSON.parse(String(init?.body));
      assert.equal(reqBody.parameters.aspectRatio, "16:9");
      assert.equal(reqBody.parameters.durationSeconds, 4);
      return new Response(JSON.stringify({ name: "operations/veo-op-1", done: false, metadata: { progressPercent: 35 } }), { status: 200 });
    }
    if (u.endsWith("/operations/veo-op-1")) {
      pollCalls += 1;
      if (pollCalls === 1) {
        await finalPollGate;
      }
      return new Response(JSON.stringify({
        name: "operations/veo-op-1",
        done: true,
        response: {
          generateVideoResponse: {
            generatedSamples: [{ video: { uri: "https://generativelanguage.googleapis.com/v1beta/files/veo-1", mimeType: "video/mp4" } }],
          },
        },
      }), { status: 200 });
    }
    if (u === "https://generativelanguage.googleapis.com/v1beta/files/veo-1") {
      assert.equal(init?.redirect, "manual");
      return Response.redirect("https://storage.googleapis.com/media-test/object", 302);
    }
    if (u === "https://storage.googleapis.com/media-test/object") {
      assert.equal(new Headers(init?.headers).has("x-goog-api-key"), false);
      return new Response(FAKE_MP4, { status: 200, headers: { "content-type": "video/mp4" } });
    }
    throw new Error(`Unexpected fetch URL: ${u}`);
  }) as typeof fetch;

  await withEnv({ GEMINI_VIDEO_ENABLED: "true", GEMINI_API_KEY: "gem-secret-key", ASTRA_VIDEO_ENABLED: undefined }, async () => {
    const ctx = await createTestApp({ fetchFn: mockFetch, ttlMs: 1000, now: () => now });
    try {
      const models = (await ctx.app.inject({ method: "GET", url: "/v1/models", headers: HDR })).json().data;
      const veo = models.find((m: { id: string }) => m.id === "google-veo");
      assert.ok(veo);
      assert.equal(veo.provider_model, "veo-3.1-fast-generate-preview");

      const created = await ctx.app.inject({
        method: "POST",
        url: "/v1/videos/generations",
        headers: HDR,
        payload: { model: "google-veo", prompt: "Sunset over mountains" },
      });
      assert.equal(created.statusCode, 202);
      const createdBody = created.json();
      assert.equal(createdBody.object, "video.generation");
      assert.equal(createdBody.status, "queued");
      assert.equal(createdBody.model, "google-veo");
      assert.equal(typeof createdBody.created_at, "number");

      const mid = await waitForStatus(ctx.app, `/v1/videos/generations/${createdBody.id}`, new Set(["in_progress"]));
      assert.equal(mid.progress, 35);

      releaseFinalPoll();
      const done = await waitForStatus(ctx.app, `/v1/videos/generations/${createdBody.id}`, new Set(["completed"]));
      assert.equal(done.data.length, 1);
      assert.equal(done.data[0].mime, "video/mp4");
      assert.equal(done.data[0].seconds, 4);

      const aliasRes = await ctx.app.inject({ method: "GET", url: `/v1/videos/${createdBody.id}`, headers: HDR });
      assert.equal(aliasRes.statusCode, 200);
      assert.deepEqual(aliasRes.json(), done);

      const mediaUrl = new URL(done.data[0].url);
      assert.equal(mediaUrl.origin, "http://gw.local");
      assert.equal((await ctx.app.inject({ method: "GET", url: mediaUrl.pathname })).statusCode, 401);
      const mediaRes = await ctx.app.inject({ method: "GET", url: mediaUrl.pathname, headers: HDR });
      assert.equal(mediaRes.statusCode, 200);
      assert.equal(mediaRes.headers["content-type"], "video/mp4");
      assert.deepEqual(mediaRes.rawPayload, FAKE_MP4);
      assert.ok(seenUrls.some((u) => u.includes("veo-3.1-fast-generate-preview:predictLongRunning")));

      now += 2000;
      assert.equal((await ctx.app.inject({ method: "GET", url: `/v1/videos/generations/${createdBody.id}`, headers: HDR })).statusCode, 404);
      assert.equal((await ctx.app.inject({ method: "GET", url: `/v1/videos/${createdBody.id}`, headers: HDR })).statusCode, 404);
      assert.equal((await ctx.app.inject({ method: "GET", url: mediaUrl.pathname, headers: HDR })).statusCode, 404);
    } finally {
      await ctx.cleanup();
    }
  });
});

test("failed video operation transitions to failed with redacted error and never logs prompt/keys", async () => {
  const bearer = "fake" + "-bearer-for-redaction-test";
  const apiKey = "fake" + "-key-for-redaction-test";
  const mockFetch = (async () => new Response(JSON.stringify({
    name: "operations/veo-fail",
    done: true,
    error: { code: 500, message: "Upstream rejected TOP_SECRET_PROMPT_TEXT Bearer " + bearer + " ?key=" + apiKey },
  }), { status: 200 })) as typeof fetch;

  await withEnv({ GEMINI_VIDEO_ENABLED: "true", GEMINI_API_KEY: apiKey }, async () => {
    const logChunks: string[] = [];
    const ctx = await createTestApp({ fetchFn: mockFetch, logChunks });
    try {
      const created = await ctx.app.inject({
        method: "POST",
        url: "/v1/videos/generations",
        headers: HDR,
        payload: { model: "google-veo", prompt: "TOP_SECRET_PROMPT_TEXT" },
      });
      assert.equal(created.statusCode, 202);
      const failed = await waitForStatus(ctx.app, `/v1/videos/${created.json().id}`, new Set(["failed"]));
      assert.equal(failed.status, "failed");
      assert.equal(failed.data, undefined);
      assert.ok(failed.error?.code);
      assert.equal(failed.error.message, "Gemini Veo video generation failed.");
      const allLogs = logChunks.join("\n");
      assert.ok(allLogs.includes("Video generation queued."));
      for (const marker of [apiKey, bearer, "TOP_SECRET_PROMPT_TEXT", "vid-k"]) {
        assert.ok(!failed.error.message.includes(marker) && !allLogs.includes(marker));
      }
    } finally {
      await ctx.cleanup();
    }
  });
});

test("astra-video requires OPENAI_API_KEY (503 provider_disabled without it) and polls OpenAI /v1/videos when set", async () => {
  let stage = 0;
  const mockFetch = (async (url, init) => {
    const u = String(url);
    assert.equal(new Headers(init?.headers).get("authorization"), "Bearer fake-astra-test-value");
    if (u.endsWith("/videos") && init?.method === "POST") {
      return new Response(JSON.stringify({ id: "video_99", status: "queued" }), { status: 200 });
    }
    if (u.endsWith("/videos/video_99") && init?.method === "GET") {
      stage += 1;
      return new Response(JSON.stringify(stage === 1 ? { id: "video_99", status: "in_progress", progress: 60 } : { id: "video_99", status: "completed", progress: 100 }), { status: 200 });
    }
    if (u.endsWith("/videos/video_99/content")) {
      return new Response(FAKE_MP4, { status: 200, headers: { "content-type": "video/mp4" } });
    }
    throw new Error(`Unexpected URL: ${u}`);
  }) as typeof fetch;

  await withEnv({ ASTRA_VIDEO_ENABLED: "true", GEMINI_VIDEO_ENABLED: undefined, OPENAI_API_KEY: undefined }, async () => {
    const ctx = await createTestApp({ fetchFn: mockFetch });
    try {
      const noKey = await ctx.app.inject({
        method: "POST",
        url: "/v1/videos/generations",
        headers: HDR,
        payload: { model: "astra-video", prompt: "City skyline", size: "720x1280", seconds: 6 },
      });
      assert.equal(noKey.statusCode, 503);
      assert.equal(noKey.json().error.code, "provider_disabled");
      assert.match(noKey.json().error.message, /OPENAI_API_KEY/);

      process.env.OPENAI_API_KEY = "fake-astra-test-value";
      const ok = await ctx.app.inject({
        method: "POST",
        url: "/v1/videos/generations",
        headers: HDR,
        payload: { model: "astra-video", prompt: "City skyline", size: "720x1280", seconds: 6 },
      });
      assert.equal(ok.statusCode, 202);
      const done = await waitForStatus(ctx.app, `/v1/videos/${ok.json().id}`, new Set(["completed"]));
      assert.equal(done.data[0].seconds, 6);
      assert.equal(done.data[0].mime, "video/mp4");
    } finally {
      await ctx.cleanup();
    }
  });
});

test("video validation caps and max concurrency limit are enforced", async () => {
  const gates: Array<() => void> = [];
  const mockFetch = (async () => {
    await new Promise<void>((r) => gates.push(r));
    return new Response(JSON.stringify({
      name: "operations/veo-cap",
      done: true,
      response: { generateVideoResponse: { generatedSamples: [{ video: { bytesBase64Encoded: FAKE_MP4.toString("base64"), mimeType: "video/mp4" } }] } },
    }), { status: 200 });
  }) as typeof fetch;

  await withEnv({
    GEMINI_VIDEO_ENABLED: "true",
    GEMINI_API_KEY: "gem-k",
    ASTRA_VIDEO_ENABLED: undefined,
    GATEWAY_VIDEO_MAX_SECONDS: "8",
    GATEWAY_VIDEO_MAX_CONCURRENT: "2",
  }, async () => {
    const ctx = await createTestApp({ fetchFn: mockFetch });
    try {
      assert.equal((await ctx.app.inject({ method: "POST", url: "/v1/videos/generations", headers: HDR, payload: { model: "google-veo", prompt: "x", seconds: 9 } })).statusCode, 400);
      assert.equal((await ctx.app.inject({ method: "POST", url: "/v1/videos/generations", headers: HDR, payload: { model: "google-veo", prompt: "x", seconds: 0 } })).statusCode, 400);
      assert.equal((await ctx.app.inject({ method: "POST", url: "/v1/videos/generations", headers: HDR, payload: { model: "google-veo", prompt: "x", size: "640x480" } })).statusCode, 400);
      assert.equal((await ctx.app.inject({ method: "POST", url: "/v1/videos/generations", headers: HDR, payload: { model: "google-veo", prompt: "x", n: 2 } })).statusCode, 400);
      assert.equal((await ctx.app.inject({ method: "POST", url: "/v1/videos/generations", headers: HDR, payload: { model: "google-veo", prompt: "   " } })).statusCode, 400);
      assert.equal((await ctx.app.inject({ method: "POST", url: "/v1/videos/generations", headers: HDR, payload: { model: "google-veo", prompt: "a".repeat(4001) } })).statusCode, 400);
      assert.equal((await ctx.app.inject({ method: "POST", url: "/v1/videos/generations", headers: HDR, payload: { model: "unknown-vid", prompt: "x" } })).statusCode, 400);

      process.env.GATEWAY_VIDEO_MAX_SECONDS = "3";
      assert.equal((await ctx.app.inject({ method: "POST", url: "/v1/videos/generations", headers: HDR, payload: { model: "google-veo", prompt: "x" } })).statusCode, 400);
      process.env.GATEWAY_VIDEO_MAX_SECONDS = "8";
      const disabledAstra = await ctx.app.inject({ method: "POST", url: "/v1/videos/generations", headers: HDR, payload: { model: "astra-video", prompt: "x" } });
      assert.equal(disabledAstra.statusCode, 503);
      assert.equal(disabledAstra.json().error.code, "provider_disabled");

      const j1 = await ctx.app.inject({ method: "POST", url: "/v1/videos/generations", headers: HDR, payload: { model: "google-veo", prompt: "one", size: "1024x1024" } });
      const j2 = await ctx.app.inject({ method: "POST", url: "/v1/videos/generations", headers: HDR, payload: { model: "google-veo", prompt: "two" } });
      assert.equal(j1.statusCode, 202);
      assert.equal(j2.statusCode, 202);

      const j3 = await ctx.app.inject({ method: "POST", url: "/v1/videos/generations", headers: HDR, payload: { model: "google-veo", prompt: "three" } });
      assert.equal(j3.statusCode, 429);
      assert.equal(j3.json().error.code, "video_concurrency_limit");

      while (gates.length < 2) await new Promise((r) => setTimeout(r, 5));
      gates.shift()!();
      await waitForStatus(ctx.app, `/v1/videos/${j1.json().id}`, new Set(["completed"]));

      const j4 = await ctx.app.inject({ method: "POST", url: "/v1/videos/generations", headers: HDR, payload: { model: "google-veo", prompt: "four" } });
      assert.equal(j4.statusCode, 202);
      while (gates.length < 2) await new Promise((r) => setTimeout(r, 5));
      gates.splice(0).forEach((release) => release());
      await waitForStatus(ctx.app, `/v1/videos/${j2.json().id}`, new Set(["completed"]));
      await waitForStatus(ctx.app, `/v1/videos/${j4.json().id}`, new Set(["completed"]));
    } finally {
      await ctx.cleanup();
    }
  });
});

test("a stalled video request aborts and frees the job slot without exposing transport details", async () => {
  await withEnv({ ASTRA_VIDEO_ENABLED: "true", OPENAI_API_KEY: "fake", GATEWAY_VIDEO_MAX_CONCURRENT: "1" }, async () => {
    let calls = 0;
    const fetchFn: typeof fetch = async (_url, init) => {
      if (++calls > 1) throw Object.assign(new Error("private transport details"), { code: "private" });
      return new Promise<Response>((_resolve, reject) => {
        init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason), { once: true });
      });
    };
    const ctx = await createTestApp({ fetchFn, timeoutMs: 50 });
    try {
      for (const code of ["video_timeout", "video_generation_failed"]) {
        const post = await ctx.app.inject({ method: "POST", url: "/v1/videos/generations", headers: HDR, payload: { model: "astra-video", prompt: "test" } });
        assert.equal(post.statusCode, 202);
        const failed = await waitForStatus(ctx.app, "/v1/videos/" + post.json().id, new Set(["failed"]));
        assert.equal(failed.error.code, code);
        assert.doesNotMatch(failed.error.message, /private/);
        assert.equal(ctx.videoManager.activeCount(), 0);
      }
    } finally { await ctx.cleanup(); }
  });
});

test("Veo rejects unrelated download destinations and oversized inline media", async () => {
  for (const video of [{ uri: "https://unrelated.invalid/video" }, { bytesBase64Encoded: FAKE_MP4.toString("base64") }]) {
    let calls = 0;
    await assert.rejects(generateGoogleVeoVideo({
      prompt: "test", size: "1280x720", seconds: 4, maxBytes: 5, env: { GEMINI_API_KEY: "fake" },
      fetchFn: async () => {
        calls++;
        return Response.json({ done: true, response: { generatedVideos: [{ video }] } });
      },
    }), video.uri ? /untrusted/ : /size limit/);
    assert.equal(calls, 1);
  }
});

test("large video downloads cancel before the remaining response is buffered", async () => {
  let cancelled = false;
  await assert.rejects(generateAstraVideo({
    prompt: "test", size: "1280x720", seconds: 4, maxBytes: 5, env: { OPENAI_API_KEY: "fake" },
    fetchFn: async (_url, init) => init?.method === "POST"
      ? Response.json({ id: "fake", status: "completed" })
      : new Response(new ReadableStream({ start(controller) { controller.enqueue(FAKE_MP4); }, cancel() { cancelled = true; } })),
  }), /size limit/);
  assert.equal(cancelled, true);
});
