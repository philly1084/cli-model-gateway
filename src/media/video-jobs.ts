import { loadVideoConfig, type VideoSize } from "../config.js";
import { makeId } from "../utils/ids.js";
import { UpstreamError } from "../utils/upstream-error.js";
import type { MediaStore } from "./store.js";
import { ASTRA_VIDEO_MODEL_ID, GOOGLE_VEO_MODEL_ID, generateAstraVideo, generateGoogleVeoVideo } from "./video-providers.js";

export type VideoJobStatus = "queued" | "in_progress" | "completed" | "failed";
export interface VideoJobItem { url: string; mime: string; seconds: number; }
export interface VideoJobError { code: string; message: string; }
export interface VideoJobLogger { info(obj: Record<string, unknown>, msg: string): void; warn(obj: Record<string, unknown>, msg: string): void; }
export interface VideoJobResponse {
  id: string;
  object: "video.generation";
  status: VideoJobStatus;
  model: string;
  created_at: number;
  progress?: number;
  error?: VideoJobError;
  data?: VideoJobItem[];
}

interface StoredVideoJob {
  id: string;
  model: string;
  seconds: number;
  size: VideoSize;
  status: VideoJobStatus;
  createdAt: number;
  expiresAtMs: number;
  progress?: number;
  error?: VideoJobError;
  data?: VideoJobItem[];
}

export class VideoConcurrencyError extends Error {
  readonly code = "video_concurrency_limit";
  readonly statusCode = 429;
  constructor(maxConcurrent: number) { super(`Maximum concurrent video jobs (${maxConcurrent}) reached. Try again later.`); }
}

export interface VideoJobManagerOptions {
  mediaStore: MediaStore;
  fetchFn?: typeof fetch;
  now?: () => number;
  sweepIntervalMs?: number;
  pollIntervalMs?: number;
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
}

export class VideoJobManager {
  readonly ttlMs: number;
  private readonly opts: VideoJobManagerOptions;
  private readonly now: () => number;
  private readonly jobs = new Map<string, StoredVideoJob>();
  private readonly controllers = new Map<string, AbortController>();
  private timer?: ReturnType<typeof setInterval>;

  constructor(opts: VideoJobManagerOptions) {
    this.opts = opts;
    this.ttlMs = opts.mediaStore.ttlMs;
    this.now = opts.now ?? (() => Date.now());
    const interval = opts.sweepIntervalMs ?? 900_000;
    if (interval > 0) { this.timer = setInterval(() => { this.sweep(); }, interval); this.timer.unref(); }
  }

  activeCount(): number {
    this.sweep();
    let count = 0;
    for (const job of this.jobs.values()) if (job.status === "queued" || job.status === "in_progress") count += 1;
    return count;
  }

  enqueue(input: { model: string; prompt: string; seconds: number; size: VideoSize; baseUrl: string; log?: VideoJobLogger }): VideoJobResponse {
    const cfg = loadVideoConfig(this.opts.env ?? process.env);
    if (this.activeCount() >= cfg.maxConcurrent) throw new VideoConcurrencyError(cfg.maxConcurrent);
    const nowMs = this.now();
    const job: StoredVideoJob = {
      id: makeId("vid"),
      model: input.model,
      seconds: input.seconds,
      size: input.size,
      status: "queued",
      createdAt: Math.floor(nowMs / 1000),
      expiresAtMs: nowMs + this.ttlMs,
    };
    this.jobs.set(job.id, job);
    const controller = new AbortController();
    this.controllers.set(job.id, controller);
    input.log?.info({ jobId: job.id, model: job.model, seconds: job.seconds, size: job.size, promptLength: input.prompt.length, status: "queued" }, "Video generation queued.");
    queueMicrotask(() => { void this.runJob(job, input.prompt, input.baseUrl, controller, input.log); });
    return { id: job.id, object: "video.generation", status: "queued", model: job.model, created_at: job.createdAt };
  }

  get(id: string): VideoJobResponse | null {
    const job = this.jobs.get(id);
    if (!job) return null;
    if (job.expiresAtMs <= this.now()) { this.evict(id); return null; }
    return {
      id: job.id,
      object: "video.generation",
      status: job.status,
      model: job.model,
      created_at: job.createdAt,
      ...(job.progress !== undefined ? { progress: job.progress } : {}),
      ...(job.error ? { error: job.error } : {}),
      ...(job.data ? { data: job.data } : {}),
    };
  }

  sweep(): number {
    const current = this.now();
    let removed = 0;
    for (const [id, job] of this.jobs.entries()) if (job.expiresAtMs <= current) { this.evict(id); removed += 1; }
    return removed;
  }

  close(): void {
    if (this.timer) { clearInterval(this.timer); this.timer = undefined; }
    for (const controller of this.controllers.values()) controller.abort();
    this.controllers.clear();
  }

  private evict(id: string): void {
    this.jobs.delete(id);
    this.controllers.get(id)?.abort();
    this.controllers.delete(id);
  }

  private async runJob(job: StoredVideoJob, prompt: string, baseUrl: string, controller: AbortController, log?: VideoJobLogger): Promise<void> {
    if (!this.jobs.has(job.id) || controller.signal.aborted) return;
    job.status = "in_progress";
    const startedAt = this.now();
    try {
      const providerInput = {
        prompt, maxBytes: this.opts.mediaStore.maxBytes, seconds: job.seconds, size: job.size, signal: controller.signal,
        onProgress: (p: number) => { if (this.jobs.has(job.id)) job.progress = p; },
        fetchFn: this.opts.fetchFn, pollIntervalMs: this.opts.pollIntervalMs, timeoutMs: this.opts.timeoutMs, env: this.opts.env ?? process.env,
      };
      const out = job.model === GOOGLE_VEO_MODEL_ID ? await generateGoogleVeoVideo(providerInput)
        : job.model === ASTRA_VIDEO_MODEL_ID ? await generateAstraVideo(providerInput)
        : (() => { throw new UpstreamError(400, null, true, null, `Unsupported video model: ${job.model}`); })();

      if (controller.signal.aborted || !this.jobs.has(job.id)) return;
      const stored = await this.opts.mediaStore.save(out.data, out.mime);
      if (controller.signal.aborted || !this.jobs.has(job.id)) return;
      job.status = "completed";
      job.progress = 100;
      job.data = [{ url: `${baseUrl}/v1/media/${stored.id}`, mime: stored.mime, seconds: out.seconds }];
      job.expiresAtMs = stored.expiresAt;
      log?.info({ jobId: job.id, model: job.model, durationMs: this.now() - startedAt, bytes: stored.bytes, seconds: out.seconds, status: "completed" }, "Video generation completed.");
    } catch (error) {
      if (!this.jobs.has(job.id)) return;
      // Raw transport errors can echo prompts, signed URLs or credentials.
      const timeout = error instanceof Error && error.name === "TimeoutError";
      const code = error instanceof UpstreamError ? error.code : timeout ? "video_timeout"
        : (error as { code?: unknown })?.code === "media_too_large" ? "media_too_large" : "video_generation_failed";
      job.status = "failed";
      job.error = { code, message: error instanceof UpstreamError ? error.message
        : timeout ? "Video generation timed out." : code === "media_too_large" ? "Video exceeds the media size limit." : "Video generation failed." };
      job.expiresAtMs = Math.max(job.expiresAtMs, this.now() + this.ttlMs);
      log?.warn({ jobId: job.id, model: job.model, durationMs: this.now() - startedAt, code, status: "failed" }, "Video generation failed.");
    } finally {
      this.controllers.delete(job.id);
    }
  }
}
