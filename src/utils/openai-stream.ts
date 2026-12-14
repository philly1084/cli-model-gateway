import { returnedReasoningEffort } from "./reasoning.js";
import type { ProviderProfile } from "../provider-profiles.js";
import type { ProviderStreamEvent, ProviderToolCall, ProviderResult } from "../types";
import { mapProviderFinishReason } from "./finish-reason.js";
import { normalizeProviderUsage } from "./usage";
import { UpstreamError } from "./upstream-error.js";

// Site-size HTML generations with extended reasoning can easily produce 30k-100k
// single-token SSE JSON envelopes (~300 bytes/token -> 10-30 MiB on the wire) and
// >256 KiB of HTML text. Keep stream decoding bounded while accommodating full builds.
export const MAX_OPENAI_STREAM_TEXT_CHARS = 2 * 1024 * 1024;
export const MAX_OPENAI_STREAM_REASONING_CHARS = 2 * 1024 * 1024;
export const MAX_OPENAI_STREAM_LINE_CHARS = 2 * 1024 * 1024;
export const MAX_OPENAI_STREAM_BYTES = 32 * 1024 * 1024;

const object = (value: unknown): Record<string, unknown> => {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw Error("Invalid provider stream object");
  return value as Record<string, unknown>;
};

// Pull-based, bounded SSE decoding. Tools are released only after a complete valid turn.
export async function* parseOpenAiStream(response: Response, signal: AbortSignal, onToolSignature?: (call: ProviderToolCall, signature: string) => void, quirks?: ProviderProfile["quirks"], onModel?: (model: string) => void, onReasoningEffort?: (effort: string) => void): AsyncGenerator<ProviderStreamEvent> {
  if (!response.body || !response.headers.get("content-type")?.includes("text/event-stream")) throw Error("Provider did not return an SSE stream");
  const reader = response.body.getReader();
  const abort = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener("abort", abort, { once: true });
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let pending = "", data: string[] = [], bytes = 0, text = "", reasoning = "", model = "", eventType = "";
  let finish: ProviderResult["finishReason"] | undefined, done = false, usage: ProviderResult["usage"];
  const calls: ProviderToolCall[] = [];
  const signatures = new Map<number, string>();
  function* event(payload: string): Generator<ProviderStreamEvent> {
    if (done) throw Error("Data after provider completion");
    if (payload === "[DONE]") { if (!finish) throw Error("Provider stream missing finish reason"); done = true; return; }
    if (eventType === "error") throw new UpstreamError(undefined, JSON.parse(payload), quirks?.json_array_errors);
    const parsed: unknown = JSON.parse(payload);
    if (Array.isArray(parsed) && parsed.some(item => item?.error)) throw new UpstreamError(undefined, parsed, quirks?.json_array_errors);
    const chunk = object(parsed);
    if (chunk.error) throw new UpstreamError(undefined, chunk);
    const returnedEffort = returnedReasoningEffort(chunk);
    if (returnedEffort !== undefined) onReasoningEffort?.(returnedEffort);
    if (typeof chunk.model === "string") { if (model && model !== chunk.model) throw Error("Provider model changed mid-stream"); model = chunk.model; onModel?.(model); }
    if (chunk.usage) usage = normalizeProviderUsage(chunk.usage, "provider");
    if (chunk.choices === undefined && chunk.usage) return;
    if (!Array.isArray(chunk.choices)) throw Error("Invalid provider choices");
    if (chunk.choices.length === 0) return;
    if (chunk.choices.length !== 1) throw Error("Unexpected provider choice");
    const choice = object(chunk.choices[0]);
    if (choice.index !== undefined && choice.index !== 0) throw Error("Multiple provider choices unsupported");
    const delta = object(choice.delta ?? {});
    const rawFinishReason = choice.finish_reason ?? choice.finishReason;
    if (finish) {
      if (quirks?.duplicate_finish_trailer === false) throw Error("Duplicate provider finish");
      // OpenRouter repeats the terminal choice on its usage trailer. Accept only
      // an identical finish with no additional output or tool fragments.
      const mappedRepeated = mapProviderFinishReason(rawFinishReason);
      const repeatedFinish = mappedRepeated === "stop" && calls.length ? "tool_calls" : mappedRepeated;
      if (repeatedFinish !== finish || Object.entries(delta).some(([key, value]) =>
        key === "role" ? value !== "assistant" : value != null && value !== "")) {
        throw Error("Unexpected provider data after finish");
      }
      return;
    }
    if (delta.content != null) {
      if (typeof delta.content !== "string" || text.length + delta.content.length > MAX_OPENAI_STREAM_TEXT_CHARS) throw Error("Invalid or oversized provider text");
      text += delta.content; if (delta.content) yield { type: "output_text_delta", delta: delta.content };
    }
    // Preserve DeepSeek's established reasoning_content contract; vendor reasoning
    // and reasoning_details are opaque extensions, not assistant content.
    const thought = delta.reasoning_content;
    if (thought != null) {
      if (typeof thought !== "string" || reasoning.length + thought.length > MAX_OPENAI_STREAM_REASONING_CHARS) throw Error("Invalid or oversized provider reasoning");
      reasoning += thought; if (thought) yield { type: "reasoning_delta", delta: thought };
    }
    if (delta.tool_calls !== undefined) {
      if (!Array.isArray(delta.tool_calls)) throw Error("Invalid provider tool calls");
      for (const item of delta.tool_calls) {
        const part = object(item); let index = part.index;
        // Gemini's OpenAI endpoint emits complete calls without an index. Only a
        // self-contained, uniquely identified call is safe to normalize this way.
        if (index === undefined) {
          const fn = object(part.function);
          if (typeof part.id !== "string" || !part.id || calls.some(c => c.id === part.id)
            || typeof fn.name !== "string" || !fn.name || typeof fn.arguments !== "string") throw Error("Unindexed provider tool fragment is ambiguous");
          object(JSON.parse(fn.arguments)); index = calls.length;
        }
        if (typeof index !== "number" || !Number.isInteger(index) || index < 0 || index > calls.length || index >= 32) throw Error("Invalid provider tool index");
        if (part.type !== undefined && part.type !== "function") throw Error("Unsupported provider tool type");
        const call = calls[index] ??= { id: "", name: "", arguments: "" };
        if (part.id !== undefined) {
          if (typeof part.id !== "string" || (call.id && call.id !== part.id)) throw Error("Provider tool identity changed");
          call.id = part.id;
        }
        if (part.function !== undefined) {
          const fn = object(part.function);
          for (const key of ["name", "arguments"] as const) if (fn[key] !== undefined) {
            if (typeof fn[key] !== "string") throw Error("Invalid provider tool fragment");
            call[key] += fn[key];
          }
        }
        if (part.extra_content !== undefined) {
          const extra = object(part.extra_content);
          if (extra.google !== undefined) {
            const google = object(extra.google);
            if (google.thought_signature !== undefined) {
              const signature = google.thought_signature;
              if (typeof signature !== "string" || !signature || signature.length > 65536
                || (signatures.has(index) && signatures.get(index) !== signature)) throw Error("Invalid provider tool signature");
              signatures.set(index, signature);
            }
          }
        }
        if (call.id.length > 128 || call.name.length > 128 || call.arguments.length > 65536) throw Error("Provider tool exceeds limit");
      }
    }
    if (rawFinishReason != null) {
      const mappedFinish = mapProviderFinishReason(rawFinishReason);
      if (mappedFinish === "error") throw new UpstreamError();
      if (!mappedFinish) throw Error("Provider stream failed");
      finish = mappedFinish === "stop" && calls.length ? "tool_calls" : mappedFinish;
      if (calls.length && finish !== "tool_calls") throw Error("Incomplete provider tool call");
      if (!calls.length && finish === "tool_calls") throw Error("Missing provider tool call");
    }
  }
  try {
    while (true) {
      signal.throwIfAborted();
      const chunk = await reader.read(); signal.throwIfAborted();
      if (chunk.done) {
        pending += decoder.decode();
        if (pending.startsWith("data:")) data.push(pending.slice(5).replace(/^ /, "").replace(/\r$/, ""));
        if (data.length) yield* event(data.join("\n"));
        break;
      }
      bytes += chunk.value.byteLength; if (bytes > MAX_OPENAI_STREAM_BYTES) throw Error("Provider stream exceeds limit");
      pending += decoder.decode(chunk.value, { stream: true });
      let at: number;
      while ((at = pending.indexOf("\n")) >= 0) {
        const line = pending.slice(0, at).replace(/\r$/, ""); pending = pending.slice(at + 1);
        if (!line) { if (data.length) { yield* event(data.join("\n")); data = []; } eventType = ""; }
        else if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
        else if (line.startsWith("event:")) eventType = line.slice(6).trim();
      }
      if (pending.length > MAX_OPENAI_STREAM_LINE_CHARS) throw Error("Provider SSE line exceeds limit");
      if (done) break;
    }
    if (!done || !finish) throw Error("Incomplete provider stream");
    const ids = new Set<string>();
    for (const call of calls) {
      if (!call.id || !call.name || ids.has(call.id)) throw Error("Invalid provider tool identity");
      object(JSON.parse(call.arguments)); ids.add(call.id);
    }
    signal.throwIfAborted();
    for (const [index, call] of calls.entries()) {
      const signature = signatures.get(index); if (signature) onToolSignature?.(call, signature);
      yield { type: "tool_call", toolCall: call };
    }
    yield { type: "done", finishReason: finish, outputText: text, reasoningText: reasoning || undefined, usage };
  } finally {
    signal.removeEventListener("abort", abort);
    await reader.cancel().catch(() => {}); reader.releaseLock();
  }
}
