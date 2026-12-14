import { reviewerRouteAllowed, validateReviewerMessages } from "../utils/scene-review-input.js";
import { hasImageInput, imageProviderEnabled, IMAGE_INPUT_FLAG } from "../utils/image-input.js";
import { confirmedReasoningEffort, rawReasoningEffort } from "../utils/reasoning.js";
import { requestVaultProvider, type VaultRequestIdentity } from './vault-transport.js';
import { readOutputLimit, copyChatOutputLimit } from "../utils/output-limit.js";
import { prepareProfileRequest, resolveProviderProfile } from "../provider-profiles.js";
import { strictToolCalls, migrateToolHistory, validateToolHistory, validateToolResult, requireOfferedTool, ToolContractError } from "../utils/tool-contract.js";
import { createHash } from "node:crypto";
import { RequestCapabilityError } from "../utils/request-capability.js";
import { parseOpenAiStream } from "../utils/openai-stream";
import type { JobManager } from "../jobs/job-manager";
import type {
  AuthStatusResult,
  LoginJobSummary,
  OpenAiCompatibleProviderConfig,
  ProviderModelConfig,
  ProviderRateLimits,
  ProviderResult,
  ProviderStreamEvent,
  ProviderToolCall,
  UnifiedRequest,
} from "../types";
import { normalizeNativeAssistantResult } from "../utils/assistant-output";
import { extractTextContent } from "../utils/prompt";
import type { Provider } from "./provider";
import { normalizeProviderUsage } from "../utils/usage";
import { UpstreamError, hasUpstreamError } from "../utils/upstream-error.js";
import { ProviderFailure, rejectTruncatedPayload } from "../utils/provider-failure.js";
import { isFetchTimeoutError, withLongFetchTimeout } from "../utils/http-timeouts.js";
import { mapProviderFinishReason } from "../utils/finish-reason.js";

const DEFAULT_TIMEOUT_MS = 240000;
const DEFAULT_KIMI_CODE_MAX_TOKENS = 32768;
const DEEPSEEK_DEFAULT_OUTPUT_LIMIT = 65536;
const DEEPSEEK_LEGACY_CHAT_OUTPUT_LIMIT = 8192;
const DEFAULT_DISCOVERY_EXCLUDES = [
  "*whisper*",
  "*transcribe*",
  "*transcription*",
  "*speech*",
  "*tts*",
  "*guard*",
];
const REMOTE_SESSION_METADATA_KEYS = [
  "session_id",
  "sessionId",
  "conversation_id",
  "conversationId",
  "thread_id",
  "threadId",
  "previous_response_id",
  "previousResponseId",
  "response_id",
  "responseId",
] as const;
const REMOTE_STRING_METADATA_KEYS = [
  ...REMOTE_SESSION_METADATA_KEYS,
  "clientSurface",
  "taskType",
  "stickyRemote",
  "lastRemoteObjective",
] as const;
const REMOTE_BOOLEAN_METADATA_KEYS = [
  "remoteBuildAutonomyApproved",
  "frontendRemoteBuildAutonomyApproved",
] as const;

type ApiMessage = {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null;
  tool_call_id?: string;
  reasoning_content?: unknown;
  tool_calls?: Array<{
    id?: string;
    type: "function";
    extra_content?: { google: { thought_signature: string } };
    function: {
      name: string;
      arguments: string;
    };
  }>;
};

type ProviderRequestInit = {
  method: string;
  body?: string;
  headers?: Record<string, string>;
};

type AnthropicMessage = {
  role: "user" | "assistant";
  content: string | Array<Record<string, unknown>>;
};

export class OpenAiCompatibleProvider implements Provider {
  readonly id: string;
  readonly description?: string;
  readonly config: OpenAiCompatibleProviderConfig;
  readonly models: ProviderModelConfig[];
  private readonly toolSignatures = new Map<string, { signature: string; name: string; argumentsHash: string; expires: number }>();
  private signatureBytes = 0;
  private signatureKey(model: string, messages: UnifiedRequest["messages"], id: string): string {
    return createHash("sha256").update(JSON.stringify([model, messages, id])).digest("hex");
  }
  private pruneSignatures(): void {
    for (const [key, entry] of this.toolSignatures) if (entry.expires <= Date.now()) {
      this.signatureBytes -= Buffer.byteLength(entry.signature); this.toolSignatures.delete(key);
    }
  }
  private rememberSignature(model: string, messages: UnifiedRequest["messages"], call: ProviderToolCall, signature: string): void {
    this.pruneSignatures();
    const key = this.signatureKey(model, messages, call.id), old = this.toolSignatures.get(key);
    if (old) { this.signatureBytes -= Buffer.byteLength(old.signature); this.toolSignatures.delete(key); }
    this.toolSignatures.set(key, { signature, name: call.name, argumentsHash: createHash("sha256").update(call.arguments).digest("hex"), expires: Date.now() + 300000 });
    this.signatureBytes += Buffer.byteLength(signature);
    while (this.toolSignatures.size > 128 || this.signatureBytes > 1048576) {
      const oldest = this.toolSignatures.entries().next().value!;
      this.signatureBytes -= Buffer.byteLength(oldest[1].signature); this.toolSignatures.delete(oldest[0]);
    }
  }

  private constructor(config: OpenAiCompatibleProviderConfig, models: ProviderModelConfig[]) {
    this.id = config.id;
    this.description = config.description;
    this.config = config;
    this.models = models;
  }

  static async create(
    config: OpenAiCompatibleProviderConfig,
  ): Promise<OpenAiCompatibleProvider> {
    if (Boolean(config.apiKeyEnv) === Boolean(config.credentialBroker)) throw Error('Exactly one provider credential source is required.');
    if (config.credentialBroker && (config.profile ? resolveProviderProfile(config)!.stream_format === 'anthropic-json' : isKimiCodeApiBaseUrl(config.baseUrl) || isAnthropicApiBaseUrl(config.baseUrl))) throw Error('Vault provider transport requires the OpenAI chat protocol.');
    const models = await resolveProviderModels(config);
    if (models.length === 0) {
      throw new Error(`Provider ${config.id} resolved zero models.`);
    }
    return new OpenAiCompatibleProvider(config, models);
  }

  async run(request: UnifiedRequest): Promise<ProviderResult> {
    request = prepareProfileRequest(this.config, request);
    request = {...request,messages:migrateToolHistory(request.messages)};
    validateToolHistory(request.messages);
    const modelConfig = this.models.find((model) => model.id === request.model);
    if (!modelConfig) {
      throw new Error(`Provider ${this.id} does not expose model ${request.model}.`);
    }

    if(request.metadata?.brain_scene_review!==undefined)validateReviewerMessages(request.messages,request.metadata.brain_scene_review);
    const providerModel = modelConfig.providerModel || request.providerModel;
    if (hasImageInput(request.messages) && !this.admitsImageInput(request)) throw Error("IMAGE_ROUTE_UNSUPPORTED");
    if (request.requestKind === "images_generations") {
      if (this.config.credentialBroker) throw new RequestCapabilityError('Vault provider image transport is not configured.');
      return await this.runImageGeneration(providerModel, request);
    }
    if (this.config.profile ? resolveProviderProfile(this.config)!.stream_format === "anthropic-json" : isKimiCodeApiBaseUrl(this.config.baseUrl) || isAnthropicApiBaseUrl(this.config.baseUrl)) {
      const anthropic = await this.runKimiCodeAnthropicMessages(providerModel, request);
      return { ...validateToolResult(anthropic, request), reasoningEffortForwarded: anthropic.reasoningEffortForwarded ?? null };
    }

    const body = this.buildChatBody(providerModel, request);
    const metadata = request.metadata;

    request.signal?.throwIfAborted(); request.execution?.dispatch();
    const response = await this.requestJson(
      this.config.profile ? resolveProviderProfile(this.config)!.endpoint! : "/chat/completions",
      {
        method: "POST",
        body: JSON.stringify(body),
      },
      readPositiveIntegerMetadata(metadata, "gateway_benchmark_timeout_ms"),
      request.signal,
      { requestId: request.requestId, taskId: request.requestId, session: 'gateway-inference' },
      request.model,
    );

    const result = parseChatCompletionResponse(response);
    rememberGoogleThoughtSignatures((call, signature) => this.rememberSignature(providerModel, request.messages, call, signature), response, result.toolCalls);
    return { ...validateToolResult(result, request),
      reasoningEffortForwarded: typeof body.reasoning_effort === "string" ? body.reasoning_effort : null,
      reasoningEffortApplied: confirmedReasoningEffort(response, body.reasoning_effort as string | undefined) };
  }

  private admitsImageInput(request: UnifiedRequest): boolean {
    if (this.id === "anthropic-api") return isAnthropicApiBaseUrl(this.config.baseUrl) && imageProviderEnabled(this.id);
    return (process.env[IMAGE_INPUT_FLAG] === "1" || Boolean(request.metadata?.brain_scene_review && reviewerRouteAllowed(this.id, request.model)))
      && this.id === "kimi-code-api" && isKimiCodeApiBaseUrl(this.config.baseUrl);
  }

  private buildChatBody(providerModel: string, request: UnifiedRequest): Record<string, unknown> {
    request = {...request,messages:migrateToolHistory(request.messages)};
    validateToolHistory(request.messages);
    const suppressGroqLocalToolCalling = shouldSuppressGroqLocalToolCalling(
      this.config.baseUrl,
      providerModel,
    );
    if (shouldRejectGroqToolTurn(this.config.baseUrl, providerModel, request)) {
      throw new RequestCapabilityError(
        `Model ${providerModel} does not reliably support gateway-managed tool calling. Retry with a fallback model.`,
      );
    }
    if (shouldRejectMalformedDeepSeekToolContinuation(this.config.baseUrl, request)) {
      throw new ProviderFailure("reasoning_content_required");
    }
    const deepSeekProvider = isDeepSeekBaseUrl(this.config.baseUrl);
    const body: Record<string, unknown> = {
      model: providerModel,
      messages: buildApiMessages(request.messages, {
        suppressLocalToolCalling: suppressGroqLocalToolCalling,
        preserveReasoningContent:
          deepSeekProvider || isKimiK2ProviderModel(this.config.baseUrl, providerModel),
        requireAssistantContent: deepSeekProvider,
      }),
      stream: false,
    };

    this.pruneSignatures();
    request.messages.forEach((message, index) => {
      if (message.role !== "assistant") return;
      for (const call of ({content:message.content,toolCalls:strictToolCalls(message.toolCalls)}).toolCalls) {
        const entry = this.toolSignatures.get(this.signatureKey(providerModel, request.messages.slice(0, index), call.id));
        if (!entry) continue;
        if (entry.name !== call.name || entry.argumentsHash !== createHash("sha256").update(call.arguments).digest("hex")) throw Error("Tool continuation differs from signed provider turn");
        for (const api of body.messages as ApiMessage[]) for (const tool of api.tool_calls ?? []) {
          if (tool.id === call.id) tool.extra_content = { google: { thought_signature: entry.signature } };
        }
      }
    });

    const metadata = request.metadata;
    if (isKimiK2ProviderModel(this.config.baseUrl, providerModel)) {
      copyKimiK2Metadata(body, metadata, providerModel);
    } else {
      copyNumberMetadata(body, metadata, "temperature");
      copyNumberMetadata(body, metadata, "top_p");
      copyNumberMetadata(body, metadata, "presence_penalty");
      copyNumberMetadata(body, metadata, "frequency_penalty");
      copyChatOutputLimit(body, metadata);
    }
    copyStringMetadata(body, metadata, "user");
    if (this.config.profile && metadata?.response_format) body.response_format = metadata.response_format;
    copyProviderReasoningMetadata(body, metadata, this.config.baseUrl, providerModel);
    if (request.reasoningEffort && !isGroqBaseUrl(this.config.baseUrl)
      && !isDeepSeekBaseUrl(this.config.baseUrl) && !isKimiK2ProviderModel(this.config.baseUrl, providerModel)) {
      body.reasoning_effort = request.reasoningEffort;
    }

    if (shouldForwardRemoteMetadata(this.config.baseUrl)) {
      copyStringMetadataKeys(body, metadata, REMOTE_STRING_METADATA_KEYS);
      const forwardedMetadata = extractForwardedMetadata(metadata);
      if (forwardedMetadata) {
        body.metadata = forwardedMetadata;
      }
    }

    const groqReasoningEffort = normalizeGroqReasoningEffort(
      this.config.baseUrl,
      providerModel,
      request.reasoningEffort,
    );
    if (groqReasoningEffort) {
      body.reasoning_effort = groqReasoningEffort;
    }

    const deepSeekReasoningEffort = normalizeDeepSeekReasoningEffort(
      this.config.baseUrl,
      readMetadataValue(metadata, "thinking"),
      request.reasoningEffort,
    );
    if (deepSeekReasoningEffort) {
      body.reasoning_effort = deepSeekReasoningEffort;
    }

    const toolChoice = metadata && "tool_choice" in metadata ? metadata.tool_choice : undefined;
    if (request.tools.length > 0 && !suppressGroqLocalToolCalling) {
      body.tools = request.tools;
      const providerToolChoice = normalizeToolChoiceForProvider(
        toolChoice,
        this.config.baseUrl,
        providerModel,
        readMetadataValue(metadata, "thinking"),
      );
      if (providerToolChoice !== undefined) {
        body.tool_choice = providerToolChoice;
      }
    }

    applyGemini4ChatBody(body, this.config.baseUrl, providerModel, request);
    applyDeepSeekOutputLimit(body, this.config.baseUrl, providerModel, metadata);
    return body;
  }

  supportsStreaming(): boolean { return !this.config.credentialBroker && (this.config.profile ? resolveProviderProfile(this.config)!.stream_format === "openai-sse" : !isKimiCodeApiBaseUrl(this.config.baseUrl) && !isAnthropicApiBaseUrl(this.config.baseUrl)); }

  async *runStream(request: UnifiedRequest): AsyncGenerator<ProviderStreamEvent> {
    request = prepareProfileRequest(this.config, request);
    if (!this.supportsStreaming() || request.requestKind === "images_generations") throw Error("Native streaming unsupported for this provider request");
    const model = this.models.find(m => m.id === request.model);
    if (!model) throw Error("Unknown provider model");
    const body = this.buildChatBody(model.providerModel || request.providerModel, request);
    const reasoningEffortForwarded = typeof body.reasoning_effort === "string" ? body.reasoning_effort : null;
    body.stream = true;
    const key = this.getApiKey();
    if (!key) throw Error("Provider credential unavailable");
    const controller = new AbortController();
    const signal = request.signal ? AbortSignal.any([request.signal, controller.signal]) : controller.signal;
    const totalTimeoutMs = readPositiveIntegerMetadata(request.metadata, "gateway_benchmark_timeout_ms") ?? this.config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const profile = this.config.profile ? resolveProviderProfile(this.config) : undefined;
    const firstTokenTimeoutMs = profile?.quirks.timeouts.first_token;
    let firstTokenTimedOut = false;
    const timer = setTimeout(() => controller.abort(), totalTimeoutMs);
    const firstTokenTimer = firstTokenTimeoutMs
      ? setTimeout(() => { firstTokenTimedOut = true; controller.abort(); }, firstTokenTimeoutMs)
      : undefined;
    try {
      signal.throwIfAborted();
      request.execution?.dispatch();
      const response = await fetch(
        buildProviderUrl(this.config.baseUrl, this.config.profile ? resolveProviderProfile(this.config)!.endpoint! : "/chat/completions"),
        withLongFetchTimeout(
          { method: "POST", headers: buildRequestHeaders(key), body: JSON.stringify(body), signal },
          totalTimeoutMs,
        ),
      ).catch(error => { throw Object.assign(error, { uncertain: true }); });
      if (!response.ok) throw new UpstreamError(response.status, tryParseJson(await response.text()), profile?.quirks.json_array_errors, response.headers.get("retry-after"));
      if (response.headers.get("content-type")?.includes("application/json")) {
        const payload = tryParseJson(await response.text());
        if (hasUpstreamError(payload)) throw new UpstreamError(undefined, payload, profile?.quirks.json_array_errors, response.headers.get("retry-after"));
        const parsed = parseChatCompletionResponse(payload);
        rememberGoogleThoughtSignatures((call, signature) => this.rememberSignature(model.providerModel || request.providerModel, request.messages, call, signature), payload, parsed.toolCalls);
        const result = validateToolResult(parsed, request);
        for (const call of result.toolCalls) yield { type: "tool_call", toolCall: call, resolvedModel: result.resolvedModel, reasoningEffortForwarded, reasoningEffortApplied: confirmedReasoningEffort(payload, reasoningEffortForwarded) };
        yield { type: "done", ...result, reasoningEffortForwarded, reasoningEffortApplied: confirmedReasoningEffort(payload, reasoningEffortForwarded) };
        return;
      }
      // No implicit retry: remote tools/session metadata can have side effects even before text.
      let servedModel: string | undefined;
      let reasoningEffortApplied: ProviderResult["reasoningEffortApplied"] = "unconfirmed";
      const offered = new Set(request.tools.map(t => t.function.name));
      const toolEvents: ProviderStreamEvent[] = [];
      for await (const event of parseOpenAiStream(response, signal, (call, signature) => this.rememberSignature(model.providerModel || request.providerModel, request.messages, call, signature), profile?.quirks, model => { servedModel = model; }, effort => { reasoningEffortApplied = effort === reasoningEffortForwarded; })) {
        clearTimeout(firstTokenTimer);
        if (event.type === "tool_call") { requireOfferedTool(event.toolCall, offered); toolEvents.push(event); continue; }
        if (event.type === "done") for (const tool of toolEvents) yield { ...tool, resolvedModel: servedModel, reasoningEffortForwarded, reasoningEffortApplied };
        yield { ...event, resolvedModel: servedModel, reasoningEffortForwarded, reasoningEffortApplied };
      }
    } catch (error) {
      if (controller.signal.aborted || isFetchTimeoutError(error)) {
        throw new ProviderFailure("upstream_timeout", {
          uncertain: true,
          model: request.model,
          timeoutMs: firstTokenTimedOut ? firstTokenTimeoutMs : totalTimeoutMs,
        });
      }
      if (error instanceof TypeError || (error instanceof Error && error.name === "AbortError")) throw new ProviderFailure("upstream_transport", { uncertain: true });
      throw error;
    } finally { clearTimeout(firstTokenTimer); clearTimeout(timer); controller.abort(); }
  }

  private async runKimiCodeAnthropicMessages(
    providerModel: string,
    request: UnifiedRequest,
  ): Promise<ProviderResult> {
    const anthropicApi = isAnthropicApiBaseUrl(this.config.baseUrl);
    const { system, messages } = buildAnthropicMessages(request.messages, anthropicApi);
    const body: Record<string, unknown> = {
      model: providerModel,
      max_tokens: readKimiCodeMaxTokens(request.metadata),
      messages,
    };
    if (system) {
      body.system = system;
    }
    const toolChoice = request.metadata && "tool_choice" in request.metadata ? request.metadata.tool_choice : undefined;
    if (request.tools.length > 0) {
      body.tools = request.tools.map((tool) => ({
        name: tool.function.name,
        description: tool.function.description,
        input_schema: tool.function.parameters || { type: "object" },
      }));
      const normalizedToolChoice = normalizeAnthropicToolChoice(toolChoice);
      if (normalizedToolChoice) {
        body.tool_choice = normalizedToolChoice;
      }
    }
    const fable = isClaudeFable52(this.config.baseUrl, providerModel);
    if (fable) applyClaudeFableBody(body, request, toolChoice);
    if (anthropicApi) applyAnthropicOutputFormat(body, request.metadata);

    request.signal?.throwIfAborted(); request.execution?.dispatch();
    const response = await this.requestJson(
      this.config.profile ? resolveProviderProfile(this.config)!.endpoint! : "/messages",
      {
        method: "POST",
        headers: {
          "anthropic-version": anthropicApi ? ANTHROPIC_API_VERSION : "2023-06-01",
          ...(anthropicApi ? { "x-api-key": this.getApiKey() } : {}),
        },
        body: JSON.stringify(body),
      },
      readPositiveIntegerMetadata(request.metadata, "gateway_benchmark_timeout_ms"),
      request.signal,
      undefined,
      request.model,
    );

    return { ...parseAnthropicMessagesResponse(response), reasoningEffortForwarded: fableEffortForwarded(body) };
  }

  private async runImageGeneration(
    providerModel: string,
    request: UnifiedRequest,
  ): Promise<ProviderResult> {
    const prompt = buildImageGenerationPrompt(request);
    if (!prompt) {
      throw new Error("Image generation prompt is required.");
    }

    const body: Record<string, unknown> = {
      model: providerModel,
      prompt,
    };

    copyIntegerMetadata(body, request.metadata, "n");
    copyStringMetadata(body, request.metadata, "size");
    copyStringMetadata(body, request.metadata, "quality");
    copyStringMetadata(body, request.metadata, "style");
    copyStringMetadata(body, request.metadata, "background");
    copyStringMetadata(body, request.metadata, "output_format");
    copyStringMetadata(body, request.metadata, "response_format");
    copyStringMetadata(body, request.metadata, "user");

    request.signal?.throwIfAborted(); request.execution?.dispatch();
    const response = await this.requestJson(
      "/images/generations",
      {
        method: "POST",
        body: JSON.stringify(body),
      },
      readPositiveIntegerMetadata(request.metadata, "gateway_benchmark_timeout_ms"),
      request.signal,
      undefined,
      request.model,
    );

    return {
      outputText: "",
      toolCalls: [],
      finishReason: "stop",
      raw: response,
    };
  }

  async startLoginJob(_jobManager: JobManager): Promise<LoginJobSummary> {
    if (this.config.credentialBroker) throw Error('Manage this provider credential through the Brain vault owner flow. CLI login is not supported.');
    throw new Error(
      `Provider ${this.id} uses API keys and does not support login jobs. Set ${this.config.apiKeyEnv} in the environment.`,
    );
  }

  async checkAuthStatus(): Promise<AuthStatusResult> {
    const apiKey = this.getApiKey();
    if (!apiKey && !this.config.credentialBroker) {
      return {
        ok: false,
        exitCode: 1,
        stdout: "",
        stderr: `${this.config.apiKeyEnv} is not set`,
      };
    }

    try {
      await this.requestJson("/models", { method: "GET" });
      return {
        ok: true,
        exitCode: 0,
        stdout: "ok",
        stderr: "",
      };
    } catch (error) {
      return {
        ok: false,
        exitCode: 1,
        stdout: "",
        stderr: error instanceof Error ? error.message : String(error),
      };
    }
  }

  async checkRateLimits(): Promise<ProviderRateLimits> {
    return {
      providerId: this.id,
      providerDescription: this.description,
      status: "unknown",
      limits: [],
      lastCheckedAt: new Date().toISOString(),
    };
  }

  private getApiKey(): string {
    return this.config.apiKeyEnv ? process.env[this.config.apiKeyEnv]?.trim() || "" : "";
  }

  private async requestJson(
    pathname: string,
    init: ProviderRequestInit,
    timeoutMsOverride?: number,
    signal?: AbortSignal,
    identity?: VaultRequestIdentity,
    model?: string,
  ): Promise<unknown> {
    return await requestProviderJson(this.config, pathname, init, timeoutMsOverride, signal, identity, model);
  }
}

async function resolveProviderModels(
  config: OpenAiCompatibleProviderConfig,
): Promise<ProviderModelConfig[]> {
  const configuredModels = config.models ?? [];
  const shouldDiscover = config.discovery?.enabled ?? configuredModels.length === 0;
  if (!shouldDiscover) {
    return configuredModels;
  }

  try {
    const discoveredModels = await fetchDiscoveredModelIds(config);
    return mergeConfiguredAndDiscoveredModels(configuredModels, discoveredModels);
  } catch (error) {
    if (configuredModels.length > 0) {
      return configuredModels;
    }
    throw new Error(
      `Provider ${config.id} model discovery failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

async function fetchDiscoveredModelIds(
  config: OpenAiCompatibleProviderConfig,
): Promise<string[]> {
  const payload = await requestProviderJson(config, "/models", { method: "GET" });
  const data = extractModelList(payload);
  const includePatterns = config.discovery?.include ?? [];
  const excludePatterns =
    config.discovery?.exclude && config.discovery.exclude.length > 0
      ? config.discovery.exclude
      : DEFAULT_DISCOVERY_EXCLUDES;

  const discovered: string[] = [];
  // Google's OpenAI catalog uses resource names; completion requests use model IDs.
  const googleCatalog = new URL(config.baseUrl).hostname === "generativelanguage.googleapis.com";
  for (const item of data) {
    const rawId = typeof item.id === "string" ? item.id.trim() : "";
    const id = googleCatalog ? rawId.replace(/^models\//, "") : rawId;
    if (!id) {
      continue;
    }

    if (item.active === false) {
      continue;
    }

    if (includePatterns.length > 0 && !includePatterns.some((pattern) => matchesPattern(id, pattern))) {
      continue;
    }

    if (excludePatterns.some((pattern) => matchesPattern(id, pattern))) {
      continue;
    }

    if (!discovered.includes(id)) {
      discovered.push(id);
    }
  }

  return discovered;
}

function mergeConfiguredAndDiscoveredModels(
  configuredModels: ProviderModelConfig[],
  discoveredModelIds: string[],
): ProviderModelConfig[] {
  const configuredByProviderModel = new Map<string, ProviderModelConfig>();
  const configuredById = new Map<string, ProviderModelConfig>();

  for (const model of configuredModels) {
    configuredByProviderModel.set(model.providerModel || model.id, model);
    configuredById.set(model.id, model);
  }

  const merged: ProviderModelConfig[] = [];
  const usedConfigured = new Set<ProviderModelConfig>();

  for (const discoveredId of discoveredModelIds) {
    const configured =
      configuredByProviderModel.get(discoveredId) ?? configuredById.get(discoveredId);
    if (configured) {
      merged.push(configured);
      usedConfigured.add(configured);
      continue;
    }

    merged.push({
      id: discoveredId,
      providerModel: discoveredId,
    });
  }

  for (const model of configuredModels) {
    if (!usedConfigured.has(model)) {
      merged.push(model);
    }
  }

  return merged;
}

function extractModelList(payload: unknown): Array<{ id?: unknown; active?: unknown }> {
  if (!payload || typeof payload !== "object") {
    throw new Error("Provider /models response must be an object.");
  }

  const data = (payload as { data?: unknown }).data;
  if (!Array.isArray(data)) {
    throw new Error("Provider /models response is missing a data array.");
  }

  return data
    .filter((item): item is { id?: unknown; active?: unknown } => Boolean(item && typeof item === "object"));
}

function buildApiMessages(
  messages: UnifiedRequest["messages"],
  options?: {
    preserveReasoningContent?: boolean;
    requireAssistantContent?: boolean;
    suppressLocalToolCalling?: boolean;
  },
): ApiMessage[] {
  const preserveReasoningContent = Boolean(options?.preserveReasoningContent);
  const requireAssistantContent = Boolean(options?.requireAssistantContent);
  const suppressLocalToolCalling = Boolean(options?.suppressLocalToolCalling);
  return messages.flatMap((message) => {
    if (message.role === "assistant") {
      const parsed = ({content:message.content,toolCalls:strictToolCalls(message.toolCalls)});
      if (!suppressLocalToolCalling && parsed.toolCalls.length > 0) {
        const apiMessage: ApiMessage = {
          role: "assistant",
          content: parsed.content || (requireAssistantContent ? "" : null),
          tool_calls: parsed.toolCalls.map((call) => ({
            id: call.id,
            type: "function",
            function: {
              name: call.name,
              arguments: call.arguments,
            },
          })),
        };
        if (preserveReasoningContent && message.reasoningContent !== undefined) {
          apiMessage.reasoning_content = message.reasoningContent;
        }
        return apiMessage;
      }

      const apiMessage: ApiMessage = {
        role: "assistant",
        content: parsed.content || message.content || (requireAssistantContent ? "" : null),
      };
      if (preserveReasoningContent && message.reasoningContent !== undefined) {
        apiMessage.reasoning_content = message.reasoningContent;
      }
      return apiMessage;
    }

    if (message.role === "tool") {
      if (suppressLocalToolCalling) {
        const toolResult = message.content.trim();
        if (!toolResult) {
          return [];
        }
        return {
          role: "user",
          content: `Context from a previous tool result:\n${toolResult}`,
        };
      }

      return {
        role: "tool",
        content: message.content,
        tool_call_id: message.tool_call_id,
      };
    }

    return {
      role: message.role,
      content: message.content,
    };
  });
}


function parseChatCompletionResponse(payload: unknown): ProviderResult {
  rejectTruncatedPayload(payload);
  if (!payload || typeof payload !== "object") {
    throw new Error("Provider API returned a non-object response.");
  }

  const choices = (payload as { choices?: unknown }).choices;
  if (!Array.isArray(choices) || choices.length === 0) {
    throw new Error("Provider API returned no choices.");
  }

  const firstChoice = choices[0];
  if (!firstChoice || typeof firstChoice !== "object") {
    throw new Error("Provider API choice is invalid.");
  }

  const choice = firstChoice as Record<string, unknown>;
  const message = choice.message && typeof choice.message === "object"
    ? (choice.message as Record<string, unknown>)
    : undefined;

  const toolCalls = normalizeApiToolCalls(message?.tool_calls);
  const finishReason = normalizeFinishReason(
    choice.finish_reason ?? choice.finishReason,
    toolCalls.length > 0,
  );
  const reasoningContent = extractResponseReasoningContent(payload, choice, message);

  return normalizeNativeAssistantResult({
    outputText: extractMessageText(payload, choice, message),
    reasoningText: extractReasoningText(reasoningContent),
    reasoningContent,
    toolCalls,
    finishReason,
    usage: normalizeProviderUsage((payload as Record<string, unknown>).usage, "provider"),
    resolvedModel: extractResponseModel(payload),
    raw: omitGoogleThoughtSignatures(payload),
  });
}

function omitGoogleThoughtSignatures(payload: unknown): unknown {
  return JSON.parse(JSON.stringify(payload), (key, value) => key === "thought_signature" ? undefined : value);
}

function shouldSuppressGroqLocalToolCalling(baseUrl: string, providerModel: string): boolean {
  if (!isGroqBaseUrl(baseUrl)) {
    return false;
  }

  return /^groq\/compound(?:-mini)?$/i.test(providerModel.trim());
}

function shouldRejectGroqToolTurn(
  baseUrl: string,
  providerModel: string,
  request: UnifiedRequest,
): boolean {
  if (!isGroqBaseUrl(baseUrl)) {
    return false;
  }

  // Compound systems use Groq-hosted tools. Keep gateway-managed local tool
  // orchestration on ordinary chat models or let the registry pick a fallback.
  return request.tools.length > 0 && shouldSuppressGroqLocalToolCalling(baseUrl, providerModel);
}

function isGroqBaseUrl(baseUrl: string): boolean {
  return /api\.groq\.com/i.test(baseUrl);
}

function isDeepSeekBaseUrl(baseUrl: string): boolean {
  return /api\.deepseek\.com/i.test(baseUrl);
}

function isLegacyDeepSeekChatModel(providerModel: string): boolean {
  const normalized = providerModel.trim().toLowerCase();
  return normalized === "deepseek-chat" || normalized === "deepseek-coder";
}

function applyDeepSeekOutputLimit(
  body: Record<string, unknown>,
  baseUrl: string,
  providerModel: string,
  metadata: UnifiedRequest["metadata"],
): void {
  if (!isDeepSeekBaseUrl(baseUrl)) return;
  // DeepSeek's API expects `max_tokens` (not `max_completion_tokens`) and falls
  // back to a low server-side default (4096) when omitted.
  const requested = readOutputLimit(metadata);
  delete body.max_completion_tokens;
  delete body.max_output_tokens;
  if (requested !== undefined) {
    body.max_tokens = requested;
    return;
  }
  body.max_tokens = isLegacyDeepSeekChatModel(providerModel)
    ? DEEPSEEK_LEGACY_CHAT_OUTPUT_LIMIT
    : DEEPSEEK_DEFAULT_OUTPUT_LIMIT;
}

const GEMINI4_SYNC_OUTPUT_LIMIT = 65536;
const GEMINI4_THINKING_LEVELS = ["low", "medium", "high", "xhigh"] as const;
const GEMINI4_EFFORT_ALIASES: Record<string, (typeof GEMINI4_THINKING_LEVELS)[number]> = {
  none: "low",
  minimal: "low",
  max: "xhigh",
};

const ANTHROPIC_API_VERSION = "2026-10-21";
const FABLE_SYNC_OUTPUT_LIMIT = 128000;
const FABLE_EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
const FABLE_EFFORT_ALIASES: Record<string, (typeof FABLE_EFFORTS)[number]> = {
  none: "low",
  minimal: "low",
};

function isGeminiApiBaseUrl(baseUrl: string): boolean {
  return /generativelanguage\.googleapis\.com/i.test(baseUrl);
}

function isAnthropicApiBaseUrl(baseUrl: string): boolean {
  return /api\.anthropic\.com/i.test(baseUrl);
}

function isClaudeFable52(baseUrl: string, providerModel: string): boolean {
  return isAnthropicApiBaseUrl(baseUrl) && providerModel.trim() === "claude-fable-5-2";
}

function normalizeClaudeFableEffort(request: UnifiedRequest): (typeof FABLE_EFFORTS)[number] | undefined {
  const raw = rawReasoningEffort(request.metadata);
  const source = typeof raw === "string" && raw.trim() ? raw.trim().toLowerCase() : request.reasoningEffort;
  if (!source) return undefined;
  const normalized = FABLE_EFFORT_ALIASES[source] ?? source;
  if (!(FABLE_EFFORTS as readonly string[]).includes(normalized)) {
    throw Object.assign(new Error("MODEL_EFFORT_UNSUPPORTED"), { code: "MODEL_EFFORT_UNSUPPORTED", statusCode: 400 });
  }
  return normalized as (typeof FABLE_EFFORTS)[number];
}

function assertClaudeFableThinking(metadata: UnifiedRequest["metadata"]): void {
  const thinking = readMetadataValue(metadata, "thinking");
  if (thinking === undefined) return;
  if (thinking && typeof thinking === "object" && (thinking as { type?: unknown }).type === "adaptive") return;
  throw Object.assign(new Error("ADAPTIVE_THINKING_REQUIRED"), { code: "ADAPTIVE_THINKING_REQUIRED", statusCode: 400 });
}

function assertClaudeFableToolChoice(value: unknown): void {
  if (value === undefined || value === null) return;
  const type = typeof value === "string"
    ? value.trim().toLowerCase()
    : value && typeof value === "object" && typeof (value as { type?: unknown }).type === "string"
      ? (value as { type: string }).type.trim().toLowerCase()
      : undefined;
  if (type === "auto" || type === "none") return;
  throw new RequestCapabilityError("Claude Fable 5.2 rejects forced tool_choice; use auto or none.");
}

function applyClaudeFableBody(body: Record<string, unknown>, request: UnifiedRequest, toolChoice: unknown): void {
  // Adaptive thinking is always on. enabled/disabled and budget_tokens return HTTP 400.
  // temperature, top_p and top_k also return HTTP 400. Effort is output_config.effort.
  assertClaudeFableThinking(request.metadata);
  assertClaudeFableToolChoice(toolChoice);
  delete body.temperature;
  delete body.top_p;
  delete body.top_k;
  delete body.thinking;
  const effort = normalizeClaudeFableEffort(request);
  if (effort) body.output_config = { effort };
  else delete body.output_config;
  const requested = readOutputLimit(request.metadata);
  if (requested === undefined) {
    body.max_tokens = FABLE_SYNC_OUTPUT_LIMIT;
    return;
  }
  body.max_tokens = requested > FABLE_SYNC_OUTPUT_LIMIT && request.metadata?.background !== true
    ? FABLE_SYNC_OUTPUT_LIMIT
    : requested;
}

/**
 * Anthropic structured outputs take a JSON schema in output_config.format.
 * OpenAI sends it as response_format.json_schema.schema (Chat Completions)
 * or text.format.schema (Responses). json_object has no schema and no equivalent.
 */
function applyAnthropicOutputFormat(body: Record<string, unknown>, metadata: UnifiedRequest["metadata"]): void {
  const text = readMetadataValue(metadata, "text");
  const format = readMetadataValue(metadata, "response_format")
    ?? (text && typeof text === "object" ? (text as { format?: unknown }).format : undefined);
  if (format === undefined || format === null) return;
  if (typeof format !== "object" || Array.isArray(format)) throw new RequestCapabilityError("response_format must be an object.");
  const record = format as { type?: unknown; schema?: unknown; json_schema?: unknown };
  if (record.type === "text") return;
  if (record.type !== "json_schema") {
    throw new RequestCapabilityError(record.type === "json_object"
      ? "Anthropic structured outputs require a JSON schema. Send response_format type json_schema instead of json_object."
      : "Unsupported response_format type for Anthropic structured outputs. Use text or json_schema.");
  }
  const nested = record.json_schema && typeof record.json_schema === "object" && !Array.isArray(record.json_schema)
    ? (record.json_schema as { schema?: unknown }).schema
    : record.schema;
  if (!nested || typeof nested !== "object" || Array.isArray(nested)) {
    throw new RequestCapabilityError("response_format json_schema requires a schema object.");
  }
  body.output_config = { ...(body.output_config as Record<string, unknown> | undefined), format: { type: "json_schema", schema: nested } };
}

function fableEffortForwarded(body: Record<string, unknown>): string | null {
  const effort = (body.output_config as { effort?: unknown } | undefined)?.effort;
  return typeof effort === "string" ? effort : null;
}

function isGemini4ProviderModel(providerModel: string): boolean {
  return /^gemini-4(?:[.-]|$)/i.test(providerModel.trim());
}

function isGemini4ApiModel(baseUrl: string, providerModel: string): boolean {
  return isGeminiApiBaseUrl(baseUrl) && isGemini4ProviderModel(providerModel);
}

function normalizeGemini4ReasoningEffort(
  reasoningEffort: UnifiedRequest["reasoningEffort"],
): (typeof GEMINI4_THINKING_LEVELS)[number] | undefined {
  if (!reasoningEffort) return undefined;
  const normalized = GEMINI4_EFFORT_ALIASES[reasoningEffort] ?? reasoningEffort;
  if (!(GEMINI4_THINKING_LEVELS as readonly string[]).includes(normalized)) {
    throw Object.assign(new Error("MODEL_EFFORT_UNSUPPORTED"), { code: "MODEL_EFFORT_UNSUPPORTED", statusCode: 400 });
  }
  return normalized as (typeof GEMINI4_THINKING_LEVELS)[number];
}

function applyGemini4ChatBody(
  body: Record<string, unknown>,
  baseUrl: string,
  providerModel: string,
  request: UnifiedRequest,
): void {
  if (!isGemini4ApiModel(baseUrl, providerModel)) return;
  // Gemini 4 ignores temperature, top_p and top_k. frequency_penalty,
  // presence_penalty and thinking_budget return HTTP 400. reasoning_effort on
  // the OpenAI-compatible endpoint maps to thinking_level.
  delete body.temperature;
  delete body.top_p;
  delete body.top_k;
  delete body.presence_penalty;
  delete body.frequency_penalty;
  const effort = normalizeGemini4ReasoningEffort(request.reasoningEffort);
  if (effort) body.reasoning_effort = effort;
  else delete body.reasoning_effort;
  const limitKeys = ["max_tokens", "max_completion_tokens", "max_output_tokens"] as const;
  const current = limitKeys.find((key) => typeof body[key] === "number");
  if (!current) {
    body.max_tokens = GEMINI4_SYNC_OUTPUT_LIMIT;
    return;
  }
  if ((body[current] as number) > GEMINI4_SYNC_OUTPUT_LIMIT && request.metadata?.background !== true) {
    body[current] = GEMINI4_SYNC_OUTPUT_LIMIT;
  }
}

function rememberGoogleThoughtSignatures(
  remember: (call: ProviderToolCall, signature: string) => void,
  payload: unknown,
  toolCalls: ProviderToolCall[],
): void {
  if (!payload || typeof payload !== "object") return;
  const choices = (payload as { choices?: unknown }).choices;
  if (!Array.isArray(choices) || !choices[0] || typeof choices[0] !== "object") return;
  const message = (choices[0] as { message?: { tool_calls?: unknown } }).message;
  const rawCalls = message?.tool_calls;
  if (!Array.isArray(rawCalls)) return;
  for (const call of toolCalls) {
    const raw = rawCalls.find((item) => item && typeof item === "object" && (item as { id?: unknown }).id === call.id) as
      | { extra_content?: { google?: { thought_signature?: unknown } } }
      | undefined;
    const signature = raw?.extra_content?.google?.thought_signature;
    if (typeof signature === "string" && signature && signature.length <= 65536) remember(call, signature);
  }
}

function shouldRejectMalformedDeepSeekToolContinuation(
  baseUrl: string,
  request: UnifiedRequest,
): boolean {
  if (
    request.tools.length === 0 ||
    !isDeepSeekBaseUrl(baseUrl) ||
    normalizeThinkingMetadata(readMetadataValue(request.metadata, "thinking"))?.type === "disabled"
  ) {
    return false;
  }

  return request.messages.some(
    (message) =>
      message.role === "assistant" &&
      ({content:message.content,toolCalls:strictToolCalls(message.toolCalls)}).toolCalls.length > 0 &&
      (typeof message.reasoningContent !== "string" || !message.reasoningContent.trim()),
  );
}

function normalizeDeepSeekReasoningEffort(
  baseUrl: string,
  thinkingMetadata: unknown,
  reasoningEffort: UnifiedRequest["reasoningEffort"],
): "high" | "max" | undefined {
  if (
    !isDeepSeekBaseUrl(baseUrl) ||
    normalizeThinkingMetadata(thinkingMetadata)?.type === "disabled"
  ) {
    return undefined;
  }
  if (reasoningEffort === "xhigh") {
    return "max";
  }
  if (reasoningEffort) {
    return "high";
  }
  return undefined;
}

function isKimiBaseUrl(baseUrl: string): boolean {
  return /(?:api\.)?(?:moonshot|kimi)\.(?:ai|cn|com)/i.test(baseUrl);
}

function isKimiCodeApiBaseUrl(baseUrl: string): boolean {
  return /api\.kimi\.com\/coding\/v1\/?$/i.test(baseUrl.trim());
}

function isKimiK2Model(providerModel: string): boolean {
  return /^kimi-k2(?:[.-]|$)/i.test(providerModel.trim());
}

function isKimiK27CodeModel(providerModel: string): boolean {
  return /^kimi-k2\.7-code(?:-highspeed)?$/i.test(providerModel.trim());
}

function isKimiK2ProviderModel(baseUrl: string, providerModel: string): boolean {
  return isKimiBaseUrl(baseUrl) && isKimiK2Model(providerModel);
}

function normalizeApiToolCalls(raw: unknown): ProviderToolCall[] { return strictToolCalls(raw); }

function buildAnthropicMessages(
  messages: UnifiedRequest["messages"],
  imagesFirst = false,
): { system?: string; messages: AnthropicMessage[] } {
  const systemParts: string[] = [];
  const out: AnthropicMessage[] = [];

  for (const message of messages) {
    if (message.role === "system") {
      if (message.content.trim()) {
        systemParts.push(message.content.trim());
      }
      continue;
    }

    if (message.role === "tool") {
      const result = {type:"tool_result",tool_use_id:message.tool_call_id,content:message.content};
      const previous = out.at(-1);
      if (previous?.role === "user" && Array.isArray(previous.content) && previous.content.every(part => part.type === "tool_result")) previous.content.push(result);
      else out.push({role:"user",content:[result]});
      continue;
    }

    if (message.role === "assistant") {
      const parsed = ({content:message.content,toolCalls:strictToolCalls(message.toolCalls)});
      const content: Array<Record<string, unknown>> = [];
      if (parsed.content) {
        content.push({ type: "text", text: parsed.content });
      }
      for (const call of parsed.toolCalls) {
        content.push({
          type: "tool_use",
          id: call.id,
          name: call.name,
          input: JSON.parse(call.arguments),
        });
      }
      out.push({
        role: "assistant",
        content: content.length > 0 ? content : message.content,
      });
      continue;
    }

    const text = message.content ? [{ type: "text", text: message.content }] : [];
    const images = (message.inputImages ?? []).map(image => ({ type: "image", source: { type: "base64", media_type: image.mediaType, data: image.data } }));
    out.push({
      role: "user",
      // Anthropic recommends image-then-text. The Kimi binding keeps its existing order.
      content: images.length ? (imagesFirst ? [...images, ...text] : [...text, ...images]) : message.content,
    });
  }

  return {
    system: systemParts.length > 0 ? systemParts.join("\n\n") : undefined,
    messages: out.length > 0 ? out : [{ role: "user", content: "" }],
  };
}

function parseAnthropicMessagesResponse(payload: unknown): ProviderResult {
  rejectTruncatedPayload(payload);
  if (!payload || typeof payload !== "object") {
    throw new Error("Provider API returned a non-object response.");
  }

  const record = payload as Record<string, unknown>;
  const content = Array.isArray(record.content) ? record.content : [];
  const textParts: string[] = [];
  const toolCalls: ProviderToolCall[] = [];
  const reasoningParts: string[] = [];

  for (const item of content) {
    if (!item || typeof item !== "object") {
      continue;
    }
    const part = item as Record<string, unknown>;
    const type = typeof part.type === "string" ? part.type : "";
    if (type === "text" && typeof part.text === "string") {
      textParts.push(part.text);
      continue;
    }
    if (type === "tool_use") {
      toolCalls.push(...strictToolCalls([{ id: part.id, name: part.name, arguments: part.input }]));
      continue;
    }
    if (type.includes("thinking") || type.includes("reasoning")) {
      const reasoning = typeof part.thinking === "string" ? part.thinking : part.text;
      if (typeof reasoning === "string") {
        reasoningParts.push(reasoning);
      }
    }
  }

  if (toolCalls.length && record.stop_reason !== "tool_use") throw new ToolContractError("anthropic_tool_stop_mismatch", record.stop_reason);
  return normalizeNativeAssistantResult({
    outputText: textParts.join("\n\n").trim(),
    reasoningText: reasoningParts.join("\n\n").trim() || undefined,
    toolCalls,
    finishReason: normalizeAnthropicStopReason(record.stop_reason, toolCalls.length > 0),
    usage: normalizeProviderUsage(record.usage, "provider"),
    resolvedModel: typeof record.model === "string" ? record.model : undefined,
    raw: payload,
  });
}

function normalizeAnthropicStopReason(
  value: unknown,
  hasToolCalls: boolean,
): ProviderResult["finishReason"] {
  const mapped = mapProviderFinishReason(value);
  if (mapped === "tool_calls" || mapped === "length" || mapped === "content_filter" || mapped === "error") {
    return mapped;
  }
  return hasToolCalls ? "tool_calls" : "stop";
}

function normalizeAnthropicToolChoice(value: unknown): unknown {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value === "string") {
    const normalized = value.trim().toLowerCase();
    if (normalized === "auto" || normalized === "none") {
      return { type: normalized };
    }
  }
  return undefined;
}

function readKimiCodeMaxTokens(metadata: UnifiedRequest["metadata"]): number {
  return readOutputLimit(metadata) ?? DEFAULT_KIMI_CODE_MAX_TOKENS;
}

function extractMessageText(
  payload: unknown,
  choice: Record<string, unknown>,
  message?: Record<string, unknown>,
): string {
  const directCandidates = [
    message?.content,
    message?.text,
    message?.output_text,
    message?.refusal,
    choice.text,
    choice.output_text,
    payload && typeof payload === "object"
      ? (payload as Record<string, unknown>).output_text
      : undefined,
  ];

  for (const candidate of directCandidates) {
    const extracted = extractTextCandidate(candidate);
    if (extracted) {
      return extracted;
    }
  }

  return "";
}

function extractTextCandidate(content: unknown): string {
  return extractTextCandidateRecursive(content, 0);
}

function extractReasoningText(content: unknown): string | undefined {
  const extracted = extractTextCandidate(content).trim();
  return extracted || undefined;
}

function extractResponseReasoningText(
  payload: unknown,
  choice: Record<string, unknown>,
  message?: Record<string, unknown>,
): string | undefined {
  return extractReasoningText(extractResponseReasoningContent(payload, choice, message));
}

function extractResponseReasoningContent(
  payload: unknown,
  choice: Record<string, unknown>,
  message?: Record<string, unknown>,
): unknown {
  for (const candidate of [
    ...extractReasoningCandidates(message),
    ...extractReasoningCandidates(choice),
    ...(payload && typeof payload === "object"
      ? extractReasoningCandidates(payload as Record<string, unknown>)
      : []),
  ]) {
    const extracted = extractReasoningText(candidate);
    if (extracted) {
      return candidate;
    }
  }

  return extractReasoningTextFromContentParts(message?.content);
}

function extractReasoningCandidates(record?: Record<string, unknown>): unknown[] {
  if (!record) {
    return [];
  }

  return [
    record.reasoning,
    record.reasoning_content,
    record.reasoningContent,
    record.reasoning_text,
    record.reasoningText,
    record.summary,
    record.summary_text,
    record.summaryText,
  ];
}

function extractReasoningTextFromContentParts(content: unknown): string | undefined {
  if (!Array.isArray(content)) {
    return undefined;
  }

  const parts = content
    .map((item) => {
      if (!item || typeof item !== "object") {
        return "";
      }

      const record = item as Record<string, unknown>;
      const partType = typeof record.type === "string" ? record.type.toLowerCase() : "";
      if (
        !partType.includes("reason") &&
        !partType.includes("summary") &&
        !partType.includes("thinking")
      ) {
        return "";
      }

      return extractTextCandidate(item);
    })
    .filter(Boolean);

  const joined = parts.join("\n\n").trim();
  return joined || undefined;
}

function extractTextCandidateRecursive(content: unknown, depth: number): string {
  if (depth > 8 || content === null || content === undefined) {
    return "";
  }

  if (typeof content === "string") {
    return content.trim();
  }

  const directText = extractTextContent(content).trim();
  if (directText) {
    return directText;
  }

  if (Array.isArray(content)) {
    const parts = content
      .map((item) => extractTextCandidateRecursive(item, depth + 1))
      .filter(Boolean);
    return parts.join("\n\n").trim();
  }

  if (!content || typeof content !== "object") {
    return "";
  }

  const record = content as Record<string, unknown>;
  if (typeof record.refusal === "string" && record.refusal.trim()) {
    return record.refusal.trim();
  }

  for (const candidate of [record.message, record.response]) {
    const extracted = extractTextCandidateRecursive(candidate, depth + 1);
    if (extracted) {
      return extracted;
    }
  }

  return "";
}

function normalizeFinishReason(
  value: unknown,
  hasToolCalls: boolean,
): ProviderResult["finishReason"] {
  const mapped = mapProviderFinishReason(value);
  if (mapped) {
    return mapped === "stop" && hasToolCalls ? "tool_calls" : mapped;
  }

  return hasToolCalls ? "tool_calls" : "stop";
}

function extractResponseModel(payload: unknown): string | undefined {
  if (!payload || typeof payload !== "object") {
    return undefined;
  }

  const model = (payload as Record<string, unknown>).model;
  return typeof model === "string" && model.trim() ? model.trim() : undefined;
}

function normalizeToolArguments(value: unknown): string {
  if (typeof value === "string") {
    return value;
  }

  try {
    return JSON.stringify(value ?? {});
  } catch {
    return "{}";
  }
}

function readPositiveIntegerMetadata(
  metadata: UnifiedRequest["metadata"],
  key: string,
): number | undefined {
  if (!metadata || typeof metadata !== "object") {
    return undefined;
  }
  const value = metadata[key];
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : undefined;
}

async function requestProviderJson(
  config: OpenAiCompatibleProviderConfig,
  pathname: string,
  init: ProviderRequestInit,
  timeoutMsOverride?: number,
  signal?: AbortSignal,
  identity?: VaultRequestIdentity,
  model?: string,
): Promise<unknown> {
  if (config.credentialBroker) return requestVaultProvider(config.credentialBroker, pathname, init, timeoutMsOverride ?? config.timeoutMs ?? DEFAULT_TIMEOUT_MS, signal, identity);
  const apiKey = config.apiKeyEnv ? process.env[config.apiKeyEnv]?.trim() : undefined;
  if (!apiKey) {
    throw new Error(`${config.apiKeyEnv} is not set.`);
  }

  const controller = new AbortController();
  const timeoutMs = timeoutMsOverride ?? config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  let responseComplete = false;
  try {
    const response = await fetch(
      buildProviderUrl(config.baseUrl, pathname),
      withLongFetchTimeout(
        {
          ...init,
          headers: buildRequestHeaders(apiKey, init.headers),
          signal: signal ? AbortSignal.any([signal, controller.signal]) : controller.signal,
        },
        timeoutMs,
      ),
    );

    const text = await response.text();
    responseComplete = true;
    const payload = tryParseJson(text);

    if (!response.ok) {
      throw new UpstreamError(response.status, payload, config.profile ? resolveProviderProfile(config)!.quirks.json_array_errors : true, response.headers.get("retry-after"));
    }

    if (payload === null) {
      throw new Error("Provider API returned invalid JSON.");
    }

    if (hasUpstreamError(payload)) throw new UpstreamError(undefined, payload, config.profile ? resolveProviderProfile(config)!.quirks.json_array_errors : true, response.headers.get("retry-after"));

    return payload;
  } catch (error) {
    if (controller.signal.aborted || isFetchTimeoutError(error)) {
      throw new ProviderFailure("upstream_timeout", { uncertain: true, model, timeoutMs });
    }
    if (!responseComplete) throw new ProviderFailure("upstream_transport", { uncertain: true });
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

function buildProviderUrl(baseUrl: string, pathname: string): string {
  const normalizedBaseUrl = baseUrl.replace(/\/+$/, "");
  const normalizedPath = pathname.startsWith("/") ? pathname : `/${pathname}`;
  return `${normalizedBaseUrl}${normalizedPath}`;
}

function buildRequestHeaders(
  apiKey: string,
  headers?: Record<string, string>,
): Record<string, string> {
  const merged: Record<string, string> = {
    Authorization: `Bearer ${apiKey}`,
    "Content-Type": "application/json",
  };

  for (const [key, value] of Object.entries(headers ?? {})) {
    merged[key] = value;
  }
  // Anthropic's Messages API authenticates with x-api-key. A Bearer header is not part of that contract.
  if (merged["x-api-key"]) delete merged.Authorization;

  return merged;
}

function copyNumberMetadata(
  target: Record<string, unknown>,
  metadata: UnifiedRequest["metadata"],
  key: string,
): void {
  const value = readMetadataValue(metadata, key);
  if (typeof value === "number") {
    target[key] = value;
  }
}

function copyIntegerMetadata(
  target: Record<string, unknown>,
  metadata: UnifiedRequest["metadata"],
  key: string,
): void {
  const value = readMetadataValue(metadata, key);
  if (typeof value === "number" && Number.isInteger(value)) {
    target[key] = value;
  }
}

function copyKimiK2Metadata(
  target: Record<string, unknown>,
  metadata: UnifiedRequest["metadata"],
  providerModel: string,
): void {
  copyChatOutputLimit(target, metadata);

  if (isKimiK27CodeModel(providerModel)) {
    return;
  }

  const thinking = normalizeThinkingMetadata(
    firstDefined(
      readMetadataValue(metadata, "thinking"),
      readMetadataValue(metadata, "kimi_thinking"),
      readMetadataValue(metadata, "moonshot_thinking"),
    ),
  );
  if (thinking) {
    target.thinking = thinking;
  }
}

function normalizeThinkingMetadata(value: unknown): { type: "enabled" | "disabled" } | undefined {
  if (typeof value === "boolean") {
    return { type: value ? "enabled" : "disabled" };
  }

  if (typeof value === "string") {
    const normalized = value.trim().toLowerCase();
    if (normalized === "enabled" || normalized === "disabled") {
      return { type: normalized };
    }
    return undefined;
  }

  if (!value || typeof value !== "object") {
    return undefined;
  }

  const type = (value as Record<string, unknown>).type;
  if (typeof type !== "string") {
    return undefined;
  }

  const normalized = type.trim().toLowerCase();
  if (normalized === "enabled" || normalized === "disabled") {
    return { type: normalized };
  }

  return undefined;
}

function firstDefined(...values: unknown[]): unknown {
  return values.find((value) => value !== undefined);
}

function normalizeToolChoiceForProvider(
  toolChoice: unknown,
  baseUrl: string,
  providerModel: string,
  thinkingMetadata?: unknown,
): unknown {
  if (toolChoice === undefined) {
    return undefined;
  }

  if (isDeepSeekBaseUrl(baseUrl)) {
    const thinking = normalizeThinkingMetadata(thinkingMetadata);
    return thinking?.type === "disabled" ? toolChoice : undefined;
  }

  if (!isKimiK2ProviderModel(baseUrl, providerModel)) {
    return toolChoice;
  }

  if (typeof toolChoice === "string") {
    const normalized = toolChoice.trim().toLowerCase();
    if (normalized === "auto" || normalized === "none") {
      return normalized;
    }
  }

  // Kimi K2 thinking mode rejects forced tool choices; preserve tool use by
  // letting the provider choose rather than failing the whole request.
  return "auto";
}

function copyStringMetadata(
  target: Record<string, unknown>,
  metadata: UnifiedRequest["metadata"],
  key: string,
): void {
  const value = readMetadataValue(metadata, key);
  if (typeof value === "string" && value.trim()) {
    target[key] = value;
  }
}

function copyBooleanMetadata(
  target: Record<string, unknown>,
  metadata: UnifiedRequest["metadata"],
  key: string,
): void {
  const value = readMetadataValue(metadata, key);
  if (typeof value === "boolean") {
    target[key] = value;
  }
}

function copyProviderReasoningMetadata(
  target: Record<string, unknown>,
  metadata: UnifiedRequest["metadata"],
  baseUrl: string,
  providerModel: string,
): void {
  if (isDeepSeekBaseUrl(baseUrl)) {
    const thinking = normalizeThinkingMetadata(readMetadataValue(metadata, "thinking"));
    if (thinking) {
      target.thinking = thinking;
    }
    return;
  }

  if (isKimiK2ProviderModel(baseUrl, providerModel)) {
    return;
  }

  const includeReasoning = readMetadataValue(metadata, "include_reasoning");
  const reasoningFormat = readMetadataValue(metadata, "reasoning_format");

  if (isGroqBaseUrl(baseUrl) && isGroqGptOssModel(providerModel)) {
    if (typeof includeReasoning === "boolean") {
      target.include_reasoning = includeReasoning;
    }
    return;
  }

  if (typeof reasoningFormat === "string" && reasoningFormat.trim()) {
    target.reasoning_format = reasoningFormat.trim();
    return;
  }

  if (typeof includeReasoning === "boolean") {
    target.include_reasoning = includeReasoning;
  }
}

function copyStringMetadataKeys(
  target: Record<string, unknown>,
  metadata: UnifiedRequest["metadata"],
  keys: readonly string[],
): void {
  for (const key of keys) {
    copyStringMetadata(target, metadata, key);
  }
}

function extractForwardedMetadata(
  metadata: UnifiedRequest["metadata"],
): Record<string, unknown> | undefined {
  const out: Record<string, unknown> = {};

  for (const key of REMOTE_STRING_METADATA_KEYS) {
    const value = readMetadataValue(metadata, key);
    if (typeof value === "string" && value.trim()) {
      out[key] = value.trim();
    }
  }

  for (const key of REMOTE_BOOLEAN_METADATA_KEYS) {
    const value = readMetadataValue(metadata, key);
    if (typeof value === "boolean") {
      out[key] = value;
    }
  }

  return Object.keys(out).length > 0 ? out : undefined;
}

function shouldForwardRemoteMetadata(baseUrl: string): boolean {
  return !isGroqBaseUrl(baseUrl) && !isDeepSeekBaseUrl(baseUrl);
}

function buildImageGenerationPrompt(request: UnifiedRequest): string {
  const promptFromMetadata = extractTextContent(readMetadataValue(request.metadata, "prompt")).trim();
  if (promptFromMetadata) {
    return promptFromMetadata;
  }

  return request.messages
    .map((message) => message.content.trim())
    .filter(Boolean)
    .join("\n\n")
    .trim();
}

function readMetadataValue(
  metadata: UnifiedRequest["metadata"],
  key: string,
): unknown {
  if (!metadata || typeof metadata !== "object") {
    return undefined;
  }

  if (key in metadata) {
    return metadata[key];
  }

  const nestedMetadata = getNestedMetadata(metadata);
  if (nestedMetadata && key in nestedMetadata) {
    return nestedMetadata[key];
  }

  return undefined;
}

function getNestedMetadata(
  metadata: UnifiedRequest["metadata"],
): Record<string, unknown> | undefined {
  if (!metadata || typeof metadata !== "object") {
    return undefined;
  }

  const nested = metadata.metadata;
  if (!nested || typeof nested !== "object") {
    return undefined;
  }

  return nested as Record<string, unknown>;
}

function normalizeGroqReasoningEffort(
  baseUrl: string,
  providerModel: string,
  reasoningEffort: UnifiedRequest["reasoningEffort"],
): "none" | "default" | "low" | "medium" | "high" | undefined {
  if (!reasoningEffort) {
    return undefined;
  }

  if (!isGroqBaseUrl(baseUrl)) {
    return undefined;
  }

  if (isGroqQwen3Model(providerModel)) {
    return reasoningEffort === "none" ||
      reasoningEffort === "minimal" ||
      reasoningEffort === "low"
      ? "none"
      : "default";
  }

  if (!isGroqGptOssModel(providerModel)) {
    return undefined;
  }

  if (reasoningEffort === "none" || reasoningEffort === "minimal") {
    return "low";
  }

  if (reasoningEffort === "xhigh") {
    return "high";
  }

  return reasoningEffort === "low" || reasoningEffort === "medium" || reasoningEffort === "high"
    ? reasoningEffort
    : undefined;
}

function isGroqGptOssModel(providerModel: string): boolean {
  return /^openai\/gpt-oss-(20b|120b)$/i.test(providerModel.trim());
}

function isGroqQwen3Model(providerModel: string): boolean {
  return /(^|\/)qwen3[-/]/i.test(providerModel.trim()) ||
    /(^|\/)qwen\/qwen3[-/]/i.test(providerModel.trim());
}

function tryParseJson(value: string): unknown | null {
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

function matchesPattern(value: string, pattern: string): boolean {
  const escaped = escapeRegExp(pattern).replace(/\\\*/g, ".*");
  return new RegExp(`^${escaped}$`, "i").test(value);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
