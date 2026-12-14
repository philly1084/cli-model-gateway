import type { ProviderResult } from "../types.js";

export type CanonicalFinishReason = ProviderResult["finishReason"];

const FINISH_REASON_MAP: Record<string, CanonicalFinishReason> = {
  // Normal stop
  stop: "stop",
  end_turn: "stop",
  stop_sequence: "stop",
  eos: "stop",
  complete: "stop",
  completed: "stop",

  // Output token / length truncation across OpenAI, Anthropic, Gemini, Ollama, llama.cpp, agy
  length: "length",
  max_tokens: "length",
  max_token: "length",
  max_output_tokens: "length",
  model_length: "length",
  model_context_window_exceeded: "length",
  token_limit: "length",
  max_tokens_reached: "length",
  truncated: "length",
  incomplete: "length",

  // Tool calls
  tool_calls: "tool_calls",
  tool_use: "tool_calls",
  function_call: "tool_calls",
  function_calls: "tool_calls",

  // Safety / content filter
  content_filter: "content_filter",
  safety: "content_filter",
  recitation: "content_filter",
  blocklist: "content_filter",
  prohibited_content: "content_filter",
  spii: "content_filter",
  refusal: "content_filter",

  // Provider error
  error: "error",
  failed: "error",
  malformed_function_call: "error",
};

/**
 * Map a provider-specific finish/stop/done reason onto the canonical gateway
 * finishReason union. Returns undefined for unknown or non-string values so
 * strict protocol parsers can reject invalid values while permissive callers
 * can fall back explicitly.
 */
export function mapProviderFinishReason(value: unknown): CanonicalFinishReason | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const normalized = value.trim().toLowerCase().replace(/[\s-]+/g, "_");
  if (!normalized) {
    return undefined;
  }
  return FINISH_REASON_MAP[normalized];
}

export function isLengthFinishReason(value: unknown): boolean {
  return mapProviderFinishReason(value) === "length";
}
