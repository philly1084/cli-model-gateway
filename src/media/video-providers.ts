import { loadVideoConfig, type VideoSize } from "../config.js";
import { DEFAULT_MEDIA_MAX_BYTES } from "./store.js";
import { UpstreamError } from "../utils/upstream-error.js";

export const GOOGLE_VEO_MODEL_ID = "google-veo";
export const ASTRA_VIDEO_MODEL_ID = "astra-video";

const GEMINI_API_BASE = "https://generativelanguage.googleapis.com/v1beta";
const OPENAI_API_BASE = "https://api.openai.com/v1";
const ASPECT_RATIO: Record<VideoSize, string> = { "1280x720": "16:9", "720x1280": "9:16", "1024x1024": "1:1" };

export interface VideoProviderInput {
  prompt: string;
  seconds: number;
  size: VideoSize;
  signal?: AbortSignal;
  onProgress?: (progress: number) => void;
  fetchFn?: typeof fetch;
  pollIntervalMs?: number;
  timeoutMs?: number;
  maxBytes?: number;
  env?: NodeJS.ProcessEnv;
}

export interface VideoProviderOutput { data: Buffer; mime: string; seconds: number; }

function videoSignal(input: VideoProviderInput, defaultMs: number): AbortSignal {
  const timeout = AbortSignal.timeout(input.timeoutMs ?? defaultMs);
  return input.signal ? AbortSignal.any([input.signal, timeout]) : timeout;
}

async function readLimited(response: Response, maxBytes: number): Promise<Buffer> {
  const reader = response.body?.getReader();
  if (!reader) return Buffer.alloc(0);
  const chunks: Uint8Array[] = [];
  let length = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return Buffer.concat(chunks, length);
    length += value.byteLength;
    if (length > maxBytes) {
      await reader.cancel().catch(() => {});
      throw Object.assign(new Error("Video exceeds the media size limit."), { code: "media_too_large" });
    }
    chunks.push(value);
  }
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(signal?.reason); return; }
    const onAbort = () => { clearTimeout(timer); reject(signal?.reason); };
    const timer = setTimeout(() => { signal?.removeEventListener("abort", onAbort); resolve(); }, ms);
    timer.unref?.();
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

async function fetchJson(fetchFn: typeof fetch, url: string, init: RequestInit, maxBytes: number): Promise<Record<string, unknown>> {
  const res = await fetchFn(url, { ...init, redirect: "error" });
  // Veo may embed base64 video in the operation JSON.
  const text = (await readLimited(res, 4 * Math.ceil(maxBytes / 3) + 65536)).toString("utf8");
  let payload: unknown = null;
  try { payload = text ? JSON.parse(text) : null; } catch { payload = null; }
  if (!res.ok) throw new UpstreamError(res.status, payload, true, res.headers.get("retry-after"));
  return (payload && typeof payload === "object" ? payload : {}) as Record<string, unknown>;
}

const normalizeMime = (raw: string | null | undefined): string => {
  const clean = raw?.split(";")[0]?.trim().toLowerCase();
  return clean?.startsWith("video/") ? clean : "video/mp4";
};

function extractGeminiVideo(response?: Record<string, unknown>): { b64?: string; uri?: string; mime?: string } | undefined {
  const gvr = response?.generateVideoResponse as { generatedSamples?: Array<{ video?: Record<string, unknown> }> } | undefined;
  const gen = response?.generatedVideos as Array<{ video?: Record<string, unknown> }> | undefined;
  const vids = response?.videos as Array<Record<string, unknown>> | undefined;
  const video = gvr?.generatedSamples?.[0]?.video ?? gen?.[0]?.video ?? vids?.[0];
  if (!video || typeof video !== "object") return undefined;
  return {
    b64: typeof video.bytesBase64Encoded === "string" ? video.bytesBase64Encoded : undefined,
    uri: typeof video.uri === "string" ? video.uri : undefined,
    mime: typeof video.mimeType === "string" ? video.mimeType : undefined,
  };
}

export async function generateGoogleVeoVideo(input: VideoProviderInput): Promise<VideoProviderOutput> {
  const env = input.env ?? process.env;
  const cfg = loadVideoConfig(env);
  const apiKey = env.GEMINI_API_KEY?.trim() || "";
  if (!apiKey) throw new UpstreamError(401, { error: { code: "UNAUTHENTICATED" } }, true, null, "GEMINI_API_KEY is not set.");

  const fetchFn = input.fetchFn ?? fetch;
  const pollMs = input.pollIntervalMs ?? cfg.pollIntervalMs;
  const signal = videoSignal(input, cfg.timeoutMs);
  const maxBytes = input.maxBytes ?? DEFAULT_MEDIA_MAX_BYTES;
  const keyHeaders = { "x-goog-api-key": apiKey };

  let op = await fetchJson(fetchFn, `${GEMINI_API_BASE}/models/${encodeURIComponent(cfg.geminiModel)}:predictLongRunning`, {
    method: "POST",
    headers: { "content-type": "application/json", ...keyHeaders },
    body: JSON.stringify({ instances: [{ prompt: input.prompt }], parameters: { aspectRatio: ASPECT_RATIO[input.size], durationSeconds: input.seconds } }),
    signal,
  }, maxBytes);

  while (!op.done) {
    const meta = op.metadata && typeof op.metadata === "object" ? (op.metadata as Record<string, unknown>) : undefined;
    const pct = typeof meta?.progressPercent === "number" ? meta.progressPercent : typeof meta?.progress === "number" ? meta.progress : undefined;
    if (pct !== undefined && Number.isFinite(pct)) input.onProgress?.(Math.max(0, Math.min(99, Math.round(pct))));
    const opName = typeof op.name === "string" ? op.name.replace(/^\/+/, "") : "";
    if (!opName || opName.includes("..") || opName.includes("://") || /\s/.test(opName)) {
      throw new UpstreamError(502, null, true, null, "Gemini Veo returned an invalid operation name.");
    }
    await sleep(pollMs, signal);
    signal.throwIfAborted();
    op = await fetchJson(fetchFn, `${GEMINI_API_BASE}/${opName}`, { method: "GET", headers: keyHeaders, signal }, maxBytes);
  }

  if (op.error && typeof op.error === "object") {
    const err = op.error as Record<string, unknown>;
    throw new UpstreamError(typeof err.code === "number" ? err.code : 502, { error: err }, true, null, "Gemini Veo video generation failed.");
  }

  const video = extractGeminiVideo(op.response && typeof op.response === "object" ? (op.response as Record<string, unknown>) : undefined);
  if (!video?.b64 && !video?.uri) throw new UpstreamError(502, null, true, null, "Gemini Veo operation completed without video data.");
  if (video.b64) {
    const data = Buffer.from(video.b64, "base64");
    if (data.length > maxBytes) throw Object.assign(new Error("Video exceeds the media size limit."), { code: "media_too_large" });
    return { data, mime: normalizeMime(video.mime), seconds: input.seconds };
  }

  let uri: URL;
  try { uri = new URL(video.uri!); } catch { throw new UpstreamError(502, null, true, null, "Gemini Veo returned an invalid video URI."); }
  // Never forward the Google API key to a signed storage URL or a redirect target.
  for (let redirects = 0; redirects <= 3; redirects++) {
    const isApi = uri.origin === new URL(GEMINI_API_BASE).origin;
    const isStorage = uri.hostname === "storage.googleapis.com" || uri.hostname.endsWith(".storage.googleapis.com");
    if (uri.protocol !== "https:" || uri.port || uri.username || uri.password || (!isApi && !isStorage)) {
      throw new UpstreamError(502, null, true, null, "Gemini Veo returned an untrusted video URI.");
    }
    const res = await fetchFn(uri.href, { method: "GET", headers: isApi ? keyHeaders : {}, signal, redirect: "manual" });
    const location = res.headers.get("location");
    if (res.status >= 300 && res.status < 400 && location) {
      await res.body?.cancel();
      uri = new URL(location, uri);
      continue;
    }
    if (!res.ok) throw new UpstreamError(res.status, null, true, res.headers.get("retry-after"));
    return { data: await readLimited(res, maxBytes), mime: normalizeMime(video.mime ?? res.headers.get("content-type")), seconds: input.seconds };
  }
  throw new UpstreamError(502, null, true, null, "Gemini Veo returned too many redirects.");
}

export async function generateAstraVideo(input: VideoProviderInput): Promise<VideoProviderOutput> {
  const env = input.env ?? process.env;
  const cfg = loadVideoConfig(env);
  const apiKey = env.OPENAI_API_KEY?.trim() || "";
  if (!apiKey) throw new UpstreamError(503, null, true, null, "astra-video requires OPENAI_API_KEY because no ChatGPT sign-in video generation path exists.");

  const fetchFn = input.fetchFn ?? fetch;
  const baseUrl = (env.OPENAI_BASE_URL?.trim() || OPENAI_API_BASE).replace(/\/+$/, "");
  const pollMs = input.pollIntervalMs ?? cfg.pollIntervalMs;
  const signal = videoSignal(input, cfg.timeoutMs);
  const maxBytes = input.maxBytes ?? DEFAULT_MEDIA_MAX_BYTES;
  const auth = { authorization: `Bearer ${apiKey}` };

  let job = await fetchJson(fetchFn, `${baseUrl}/videos`, {
    method: "POST",
    headers: { "content-type": "application/json", ...auth },
    body: JSON.stringify({ model: cfg.astraModel, prompt: input.prompt, seconds: String(input.seconds), size: input.size }),
    signal,
  }, maxBytes);
  const remoteId = typeof job.id === "string" ? job.id.trim() : "";
  if (!remoteId) throw new UpstreamError(502, null, true, null, "Astra video API returned no job id.");

  while (job.status === "queued" || job.status === "in_progress") {
    if (typeof job.progress === "number" && Number.isFinite(job.progress)) input.onProgress?.(Math.max(0, Math.min(99, Math.round(job.progress))));
    await sleep(pollMs, signal);
    signal.throwIfAborted();
    job = await fetchJson(fetchFn, `${baseUrl}/videos/${encodeURIComponent(remoteId)}`, { method: "GET", headers: auth, signal }, maxBytes);
  }

  if (job.status !== "completed") {
    const err = job.error && typeof job.error === "object" ? (job.error as Record<string, unknown>) : undefined;
    throw new UpstreamError(502, err ? { error: err } : null, true, null, "Astra video generation failed.");
  }

  const contentRes = await fetchFn(`${baseUrl}/videos/${encodeURIComponent(remoteId)}/content`, { method: "GET", headers: auth, signal });
  if (!contentRes.ok) throw new UpstreamError(contentRes.status, null, true, contentRes.headers.get("retry-after"));
  return { data: await readLimited(contentRes, maxBytes), mime: normalizeMime(contentRes.headers.get("content-type")), seconds: input.seconds };
}
