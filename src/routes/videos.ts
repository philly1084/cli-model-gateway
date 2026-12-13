import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { VIDEO_ALLOWED_SIZES, loadVideoConfig, type VideoSize } from "../config.js";
import { resolveMediaPublicBaseUrl } from "../media/store.js";
import { VideoConcurrencyError, type VideoJobManager } from "../media/video-jobs.js";
import { ASTRA_VIDEO_MODEL_ID, GOOGLE_VEO_MODEL_ID } from "../media/video-providers.js";
import { EXECUTION_POLICY_VERSION } from "../utils/execution-policy.js";
import { videoGenerationsRequestSchema } from "../validation.js";

function sendVideoError(reply: FastifyReply, statusCode: number, message: string, type = "invalid_request_error", code: string | number = statusCode): FastifyReply {
  return reply.status(statusCode).send({ error: { message, type, code, param: null } });
}

export function validateVideoRequestCaps(input: { prompt: string; seconds?: number; size?: string; n?: number }, env = process.env): string | undefined {
  const cfg = loadVideoConfig(env);
  if (!input.prompt.trim()) return "prompt is required.";
  if (input.prompt.length > cfg.maxPromptChars) return `prompt exceeds maximum length of ${cfg.maxPromptChars} characters.`;
  if (input.seconds !== undefined && (input.seconds < 1 || input.seconds > cfg.maxSeconds)) return `seconds must be between 1 and ${cfg.maxSeconds}.`;
  if (input.size !== undefined && !(VIDEO_ALLOWED_SIZES as readonly string[]).includes(input.size)) return `Unsupported size '${input.size}'. Allowed: ${VIDEO_ALLOWED_SIZES.join(", ")}.`;
  if (input.n !== undefined && input.n !== 1) return "n must be 1.";
  return undefined;
}

export function listEnabledVideoModels(env = process.env) {
  const cfg = loadVideoConfig(env);
  const entry = (id: string, owned_by: string, description: string, provider_model: string) => ({
    id, object: "model" as const, created: 0, owned_by, description, provider_model,
    execution_policy_version: EXECUTION_POLICY_VERSION, fallback_models: undefined, capabilities: ["video_generation"], benchmark: undefined,
  });
  return [
    ...(cfg.geminiEnabled ? [entry(GOOGLE_VEO_MODEL_ID, "gemini-api", "Google Veo async video generation via Gemini predictLongRunning API", cfg.geminiModel)] : []),
    ...(cfg.astraEnabled ? [entry(ASTRA_VIDEO_MODEL_ID, "openai-video", "OpenAI-style async video generation (requires OPENAI_API_KEY; no ChatGPT sign-in path)", cfg.astraModel)] : []),
  ];
}

export function registerVideoRoutes(app: FastifyInstance, options: { videoManager: VideoJobManager; env?: NodeJS.ProcessEnv }): void {
  app.post("/videos/generations", async (request, reply) => {
    const env = options.env ?? process.env;
    const cfg = loadVideoConfig(env);
    if (!cfg.geminiEnabled && !cfg.astraEnabled) {
      return sendVideoError(reply, 503, "Video generation is disabled. No configured provider supports video generation by default; enable GEMINI_VIDEO_ENABLED or ASTRA_VIDEO_ENABLED.", "provider_error", "video_generation_disabled");
    }

    const parsed = videoGenerationsRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      return sendVideoError(reply, 400, parsed.error.issues.map((i) => `${i.path.length ? i.path.join(".") : "root"}: ${i.message}`).join("; "));
    }

    const body = parsed.data;
    const capError = validateVideoRequestCaps(body, env);
    if (capError) return sendVideoError(reply, 400, capError);

    if (body.model === GOOGLE_VEO_MODEL_ID) {
      if (!cfg.geminiEnabled) return sendVideoError(reply, 503, "Model google-veo is disabled. Set GEMINI_VIDEO_ENABLED=true to enable it.", "provider_error", "provider_disabled");
    } else if (body.model === ASTRA_VIDEO_MODEL_ID) {
      if (!cfg.astraEnabled) return sendVideoError(reply, 503, "Model astra-video is disabled. Set ASTRA_VIDEO_ENABLED=true to enable it.", "provider_error", "provider_disabled");
      if (!env.OPENAI_API_KEY?.trim()) {
        return sendVideoError(reply, 503, "Model astra-video requires OPENAI_API_KEY because no ChatGPT sign-in video generation path exists.", "provider_error", "provider_disabled");
      }
    } else {
      return sendVideoError(reply, 400, `Unknown video model '${body.model}'. Supported: ${GOOGLE_VEO_MODEL_ID}, ${ASTRA_VIDEO_MODEL_ID}.`, "invalid_request_error", "model_not_found");
    }

    try {
      const job = options.videoManager.enqueue({
        model: body.model,
        prompt: body.prompt,
        seconds: body.seconds ?? 4,
        size: (body.size ?? "1280x720") as VideoSize,
        baseUrl: resolveMediaPublicBaseUrl(request, env),
        log: request.log,
      });
      return reply.status(202).send(job);
    } catch (error) {
      if (error instanceof VideoConcurrencyError) return sendVideoError(reply, error.statusCode, error.message, "rate_limit_error", error.code);
      throw error;
    }
  });

  const handleGetVideo = async (request: FastifyRequest, reply: FastifyReply) => {
    const id = typeof (request.params as { id?: string }).id === "string" ? (request.params as { id: string }).id : "";
    const job = options.videoManager.get(id);
    return job ?? sendVideoError(reply, 404, "Video generation job not found or expired.", "not_found", "video_job_not_found");
  };

  app.get("/videos/generations/:id", handleGetVideo);
  app.get("/videos/:id", handleGetVideo);
}
