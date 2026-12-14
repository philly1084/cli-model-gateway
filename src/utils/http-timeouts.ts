const UNDICI_GLOBAL_DISPATCHER_SYMBOL = Symbol.for("undici.globalDispatcher.1");
export const UNDICI_DEFAULT_TIMEOUT_MS = 300_000;
const NATIVE_FETCH = globalThis.fetch;

type UndiciAgentCtor = new (options: { headersTimeout: number; bodyTimeout: number }) => unknown;

const cachedDispatchers = new Map<number, unknown>();

/**
 * Parse a Go-style or millisecond duration string (e.g. "18m", "900s", "1200000ms", "1200000").
 */
export function parseDurationMs(value: string | undefined, fallbackMs: number): number {
  const trimmed = value?.trim();
  if (!trimmed) {
    return fallbackMs;
  }
  const match = /^(\d+(?:\.\d+)?)\s*(ms|s|m|h)?$/i.exec(trimmed);
  if (!match || !match[1]) {
    return fallbackMs;
  }
  const amount = Number(match[1]);
  if (!Number.isFinite(amount) || amount <= 0) {
    return fallbackMs;
  }
  const unit = (match[2] ?? "ms").toLowerCase();
  const multiplier =
    unit === "h" ? 3_600_000 : unit === "m" ? 60_000 : unit === "s" ? 1_000 : 1;
  return Math.max(1, Math.round(amount * multiplier));
}

export function isFetchTimeoutError(error: unknown): boolean {
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (current && typeof current === "object" && !seen.has(current)) {
    seen.add(current);
    const record = current as { code?: unknown; name?: unknown; message?: unknown; cause?: unknown };
    const code = typeof record.code === "string" ? record.code : "";
    if (
      code === "UND_ERR_HEADERS_TIMEOUT" ||
      code === "UND_ERR_BODY_TIMEOUT" ||
      code === "UND_ERR_CONNECT_TIMEOUT" ||
      code === "ETIMEDOUT"
    ) {
      return true;
    }
    const name = typeof record.name === "string" ? record.name : "";
    if (name === "TimeoutError" || name === "HeadersTimeoutError" || name === "BodyTimeoutError") {
      return true;
    }
    current = record.cause;
  }
  return false;
}

function getUndiciAgentConstructor(): UndiciAgentCtor | undefined {
  const record = globalThis as Record<symbol, unknown>;
  let existing = record[UNDICI_GLOBAL_DISPATCHER_SYMBOL];
  if (!existing && typeof NATIVE_FETCH === "function") {
    try {
      void NATIVE_FETCH("http://127.0.0.1:0", { signal: AbortSignal.abort() }).catch(() => {});
      existing = record[UNDICI_GLOBAL_DISPATCHER_SYMBOL];
    } catch {
      // Ignore if native fetch cannot be primed in this runtime.
    }
  }
  if (existing && typeof existing === "object" && typeof existing.constructor === "function") {
    return existing.constructor as UndiciAgentCtor;
  }
  return undefined;
}

export function getLongTimeoutFetchDispatcher(
  timeoutMs: number,
  options: { force?: boolean } = {},
): unknown | undefined {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return undefined;
  }
  if (!options.force && timeoutMs <= UNDICI_DEFAULT_TIMEOUT_MS) {
    return undefined;
  }
  const normalizedMs = Math.ceil(timeoutMs);
  const existing = cachedDispatchers.get(normalizedMs);
  if (existing) {
    return existing;
  }
  const AgentCtor = getUndiciAgentConstructor();
  if (!AgentCtor) {
    return undefined;
  }
  try {
    const dispatcher = new AgentCtor({
      headersTimeout: normalizedMs,
      bodyTimeout: normalizedMs,
    });
    cachedDispatchers.set(normalizedMs, dispatcher);
    return dispatcher;
  } catch {
    return undefined;
  }
}

export function configureGlobalUndiciTimeouts(timeoutMs: number): boolean {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= UNDICI_DEFAULT_TIMEOUT_MS) {
    return false;
  }
  const dispatcher = getLongTimeoutFetchDispatcher(timeoutMs);
  if (!dispatcher) {
    return false;
  }
  (globalThis as Record<symbol, unknown>)[UNDICI_GLOBAL_DISPATCHER_SYMBOL] = dispatcher;
  return true;
}

/**
 * Attach an Undici dispatcher with extended headersTimeout/bodyTimeout when using
 * Node's built-in fetch for requests whose configured timeout exceeds Undici's
 * 300s default. Leaves mocked globalThis.fetch tests untouched.
 */
export function withLongFetchTimeout(init: RequestInit, timeoutMs: number): RequestInit {
  if (globalThis.fetch !== NATIVE_FETCH || timeoutMs <= UNDICI_DEFAULT_TIMEOUT_MS) {
    return init;
  }
  const dispatcher = getLongTimeoutFetchDispatcher(timeoutMs);
  if (!dispatcher) {
    return init;
  }
  return { ...init, dispatcher } as RequestInit;
}
