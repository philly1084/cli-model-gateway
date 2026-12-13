import { randomBytes } from "node:crypto";
import { mkdir, readdir, readFile, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export const AGY_IMAGE_MODEL_ID = "google-nano-banana";
export const GEMINI_IMAGE_MODEL_ID = "gemini-flash-image";
export const ASTRA_IMAGE_ALIAS_ID = "astra-image";
export const DEFAULT_MEDIA_MAX_BYTES = 10 * 1024 * 1024;
export const DEFAULT_IMAGE_ALLOWED_SIZES = ["256x256", "512x512", "1024x1024", "1024x1536", "1536x1024", "auto"] as const;
const VALID_MEDIA_ID = /^[A-Za-z0-9_-]{8,80}$/;

export const isTruthyFlag = (v: string | undefined): boolean => /^(1|true|yes|on)$/i.test(v?.trim() ?? "");
export const isAgyImageEnabled = (env = process.env): boolean => isTruthyFlag(env.AGY_IMAGE_ENABLED);
export const isGeminiImageEnabled = (env = process.env): boolean => isTruthyFlag(env.GEMINI_IMAGE_ENABLED);

const posInt = (raw: string | undefined, fb: number) => { const n = Number(raw?.trim()); return Number.isInteger(n) && n > 0 ? n : fb; };
const posNum = (raw: string | undefined, fb: number) => { const n = Number(raw?.trim()); return Number.isFinite(n) && n > 0 ? n : fb; };

export function loadImageCaps(env = process.env) {
  const sizes = env.GATEWAY_IMAGE_ALLOWED_SIZES?.split(",").map((s) => s.trim()).filter(Boolean);
  return {
    maxN: posInt(env.GATEWAY_IMAGE_MAX_N, 2),
    allowedSizes: new Set(sizes?.length ? sizes : DEFAULT_IMAGE_ALLOWED_SIZES),
    maxPromptChars: posInt(env.GATEWAY_IMAGE_MAX_PROMPT_CHARS, 4000),
    maxBytes: posInt(env.GATEWAY_MEDIA_MAX_BYTES, DEFAULT_MEDIA_MAX_BYTES),
  };
}

export function validateImageRequestCaps(input: { prompt: string; n?: number; size?: string }, env = process.env): string | undefined {
  const caps = loadImageCaps(env);
  if (input.prompt.length > caps.maxPromptChars) return `prompt exceeds maximum length of ${caps.maxPromptChars} characters.`;
  if (input.n !== undefined && (input.n < 1 || input.n > caps.maxN)) return `n must be between 1 and ${caps.maxN}.`;
  if (input.size?.trim() && !caps.allowedSizes.has(input.size.trim())) return `Unsupported size '${input.size}'. Allowed: ${[...caps.allowedSizes].join(", ")}.`;
  return undefined;
}

export function detectImageMime(b: Buffer): string | undefined {
  if (b.length >= 4 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return "image/png";
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (b.length >= 12 && b.subarray(0, 4).toString("ascii") === "RIFF" && b.subarray(8, 12).toString("ascii") === "WEBP") return "image/webp";
  if (b.length >= 4 && b.subarray(0, 4).toString("ascii") === "GIF8") return "image/gif";
  return undefined;
}

export function resolveMediaPublicBaseUrl(req: { protocol?: string; headers: Record<string, unknown> }, env = process.env): string {
  const configured = env.GATEWAY_PUBLIC_BASE_URL?.trim();
  if (configured) return configured.replace(/\/+$/, "");
  const h = (k: string) => { const v = Array.isArray(req.headers[k]) ? req.headers[k][0] : req.headers[k]; return typeof v === "string" ? v.split(",")[0]?.trim() || undefined : undefined; };
  const fp = h("x-forwarded-proto");
  const proto = fp === "https" || fp === "http" ? fp : req.protocol === "https" ? "https" : "http";
  return `${proto}://${h("x-forwarded-host") || h("host") || "localhost"}`;
}

export interface StoredMediaMeta { id: string; mime: string; bytes: number; createdAt: number; expiresAt: number; }
export interface StoredMediaItem extends StoredMediaMeta { data: Buffer; }

export class MediaStore {
  readonly dir: string;
  readonly ttlMs: number;
  readonly maxBytes: number;
  private readonly now: () => number;
  private timer?: ReturnType<typeof setInterval>;

  constructor(opts: { dir?: string; ttlMs?: number; maxBytes?: number; sweepIntervalMs?: number; now?: () => number; env?: NodeJS.ProcessEnv } = {}) {
    const env = opts.env ?? process.env;
    this.dir = opts.dir ?? (env.GATEWAY_MEDIA_DIR?.trim() || path.join(os.tmpdir(), "gateway-media"));
    this.ttlMs = opts.ttlMs ?? Math.round(posNum(env.GATEWAY_MEDIA_TTL_HOURS, 24) * 3_600_000);
    this.maxBytes = opts.maxBytes ?? posInt(env.GATEWAY_MEDIA_MAX_BYTES, DEFAULT_MEDIA_MAX_BYTES);
    this.now = opts.now ?? (() => Date.now());
    const interval = opts.sweepIntervalMs ?? 900_000;
    if (interval > 0) { this.timer = setInterval(() => { void this.sweep().catch(() => {}); }, interval); this.timer.unref(); }
  }

  async save(data: Buffer, mime?: string): Promise<StoredMediaMeta> {
    if (!data.length) throw Object.assign(new Error("Image payload is empty."), { code: "empty_media" });
    if (data.length > this.maxBytes) throw Object.assign(new Error(`Generated image exceeds maximum allowed size of ${this.maxBytes} bytes.`), { code: "media_too_large" });
    await this.sweep().catch(() => {});
    await mkdir(this.dir, { recursive: true });
    const id = `img_${randomBytes(16).toString("hex")}`;
    const createdAt = this.now();
    const meta: StoredMediaMeta = { id, mime: mime?.trim() || detectImageMime(data) || "image/png", bytes: data.length, createdAt, expiresAt: createdAt + this.ttlMs };
    await writeFile(path.join(this.dir, `${id}.bin`), data);
    await writeFile(path.join(this.dir, `${id}.json`), JSON.stringify(meta), "utf8");
    return meta;
  }

  async get(id: string): Promise<StoredMediaItem | null> {
    if (!VALID_MEDIA_ID.test(id)) return null;
    const meta = await this.readMeta(id);
    if (!meta) return null;
    if (meta.expiresAt <= this.now()) { await this.remove(id); return null; }
    try { return { ...meta, data: await readFile(path.join(this.dir, `${id}.bin`)) }; } catch { return null; }
  }

  async sweep(): Promise<number> {
    let entries: string[];
    try { entries = await readdir(this.dir); } catch { return 0; }
    let removed = 0;
    const current = this.now();
    for (const entry of entries) {
      if (!entry.endsWith(".json")) continue;
      const id = entry.slice(0, -5);
      if (!VALID_MEDIA_ID.test(id)) continue;
      const meta = await this.readMeta(id);
      if (!meta || meta.expiresAt <= current) { await this.remove(id); removed += 1; }
    }
    return removed;
  }

  close(): void { if (this.timer) { clearInterval(this.timer); this.timer = undefined; } }

  private async readMeta(id: string): Promise<StoredMediaMeta | null> {
    try {
      const m = JSON.parse(await readFile(path.join(this.dir, `${id}.json`), "utf8")) as Partial<StoredMediaMeta>;
      return typeof m.id === "string" && typeof m.mime === "string" && typeof m.bytes === "number" && typeof m.expiresAt === "number" ? (m as StoredMediaMeta) : null;
    } catch { return null; }
  }

  private async remove(id: string): Promise<void> {
    await Promise.all([unlink(path.join(this.dir, `${id}.json`)).catch(() => {}), unlink(path.join(this.dir, `${id}.bin`)).catch(() => {})]);
  }
}
