import { UpstreamError } from "../utils/upstream-error.js";

export const GEMINI_IMAGE_PRIMARY_MODEL = "gemini-3.1-flash-image";
export const GEMINI_IMAGE_FALLBACK_MODEL = "gemini-2.5-flash-image";
const GEMINI_BASE = "https://generativelanguage.googleapis.com/v1beta/models";

export interface GeminiImageResult { b64_json: string; mime: string; model: string; revised_prompt?: string; }

export function parseGeminiGenerateContentImage(payload: unknown): { b64_json: string; mime: string } {
  const candidates = payload && typeof payload === "object" ? (payload as { candidates?: unknown }).candidates : undefined;
  if (!Array.isArray(candidates)) throw new Error("Gemini image generation returned no candidates.");
  for (const candidate of candidates) {
    const parts = (candidate as { content?: { parts?: unknown } } | null)?.content?.parts;
    if (!Array.isArray(parts)) continue;
    for (const part of parts) {
      const rec = part && typeof part === "object" ? (part as Record<string, unknown>) : undefined;
      const inline = (rec?.inlineData ?? rec?.inline_data) as Record<string, unknown> | undefined;
      const data = typeof inline?.data === "string" ? inline.data.replace(/\s/g, "") : "";
      if (!data) continue;
      const mime = (typeof inline?.mimeType === "string" && inline.mimeType.trim()) ||
        (typeof inline?.mime_type === "string" && inline.mime_type.trim()) || "image/png";
      return { b64_json: data, mime };
    }
  }
  throw new Error("Gemini image generation returned no image data.");
}

async function callModel(model: string, prompt: string, apiKey: string, timeoutMs: number, fetchFn: typeof fetch): Promise<GeminiImageResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchFn(`${GEMINI_BASE}/${encodeURIComponent(model)}:generateContent`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": apiKey },
      body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: prompt }] }], generationConfig: { responseModalities: ["IMAGE"] } }),
      signal: controller.signal,
    });
    const text = await res.text();
    let payload: unknown = null;
    try { payload = text ? JSON.parse(text) : null; } catch { payload = null; }
    if (!res.ok) {
      const msg = res.status === 429 ? `Gemini API image quota exhausted for ${model} (HTTP 429). Free-tier keys have limit 0 for image generation; enable billing or retry later.` : undefined;
      throw new UpstreamError(res.status, payload, true, res.headers.get("retry-after"), msg);
    }
    return { ...parseGeminiGenerateContentImage(payload), model };
  } finally { clearTimeout(timer); }
}

export async function generateGeminiImage(opts: { prompt: string; apiKey?: string; primaryModel?: string; fallbackModel?: string; timeoutMs?: number; fetchFn?: typeof fetch }): Promise<GeminiImageResult> {
  const apiKey = opts.apiKey?.trim() || process.env.GEMINI_API_KEY?.trim() || "";
  if (!apiKey) throw new UpstreamError(401, { error: { code: "UNAUTHENTICATED" } }, true, null, "GEMINI_API_KEY is not set.");
  const fetchFn = opts.fetchFn ?? fetch, timeoutMs = opts.timeoutMs ?? 120_000;
  const primary = opts.primaryModel?.trim() || GEMINI_IMAGE_PRIMARY_MODEL;
  const fallback = opts.fallbackModel?.trim() || GEMINI_IMAGE_FALLBACK_MODEL;
  try { return await callModel(primary, opts.prompt, apiKey, timeoutMs, fetchFn); }
  catch (error) {
    if (!fallback || fallback === primary || (error instanceof UpstreamError && error.code === "auth")) throw error;
    return await callModel(fallback, opts.prompt, apiKey, timeoutMs, fetchFn);
  }
}
