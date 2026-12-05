import type {
  HyperClientOptions,
  HyperPlugin,
  RequestContext,
  RequestOutcome,
  SendRequest,
  UniversalResponse,
} from "@hyperttp/types";

type HttpInput = { method?: string; url?: string };

const AUTH_IDENTITY_STATE_KEY = "@hyperttp/auth.identity";

/**
 * @ru Ключ, по которому запросы объединяются в один inflight-полёт.
 * @en Key used to collapse requests into one inflight flight.
 */
export type InflightKey = PropertyKey;

/**
 * @ru Настройки объединения одинаковых исходящих запросов.
 * @en Options for collapsing equivalent outgoing requests.
 */
export interface InflightOptions<TInput = unknown> {
  /**
   * @ru Отключает плагин для его экземпляра.
   * @en Disables this plugin instance.
   */
  enabled?: boolean;
  /**
   * @ru Определяет, можно ли объединять запрос.
   * @en Determines whether a request may be deduplicated.
   * @param request - Request being evaluated.
   * @param ctx - Optional request lifecycle context.
   * @returns Whether the request may join or create a flight.
   */
  shouldDedupe?: (request: SendRequest<TInput>, ctx?: RequestContext) => boolean;
  /**
   * @ru Создаёт безопасный ключ объединения или исключает запрос при undefined.
   * @en Creates a safe deduplication key, or excludes the request when undefined.
   * @param request - Request for which to extract a key.
   * @param ctx - Optional request lifecycle context.
   * @returns A key, or undefined to bypass deduplication.
   */
  keyExtractor?: (request: SendRequest<TInput>, ctx?: RequestContext) => InflightKey | undefined;
  /**
   * @ru Разрешает независимую отмену дубликатов через AbortSignal.
   * @en Allows followers to cancel independently through AbortSignal.
   */
  allowAbortSignal?: boolean;
}

/**
 * @ru Хранит состояние основного запроса и ожидающих его дубликатов.
 * @en Stores primary-request state and its waiting followers.
 */
interface InflightEntry<TOutput> {
  promise: Promise<UniversalResponse<TOutput>> | undefined;
  resolve: ((response: UniversalResponse<TOutput>) => void) | undefined;
  reject: ((error: unknown) => void) | undefined;
  key: InflightKey;
  identity: unknown;
  usesSettlement: boolean;
}

/**
 * @ru Извлекает HTTP-поля из protocol-neutral запроса без предположений о форме input.
 * @en Extracts HTTP fields from a protocol-neutral request without assuming the input shape.
 * @typeParam TInput - Request input type.
 * @param request - Request to inspect.
 * @returns HTTP fields when the input is an object, otherwise an empty object.
 */
function httpInput<TInput>(request: SendRequest<TInput>): HttpInput {
  return request.input !== null && typeof request.input === "object"
    ? (request.input as HttpInput)
    : {};
}

/**
 * @ru Определяет флаг пропуска с приоритетом enumerable-свойства metadata запроса.
 * @en Determines the skip flag, prioritizing an enumerable request metadata property.
 * @typeParam TInput - Request input type.
 * @param request - Request carrying optional metadata.
 * @param ctx - Optional lifecycle context carrying fallback metadata.
 * @returns Whether deduplication must be skipped.
 */
function shouldSkipInflight<TInput>(request: SendRequest<TInput>, ctx?: RequestContext): boolean {
  const metadata = request.metadata;
  if (metadata != null && Object.prototype.propertyIsEnumerable.call(metadata, "skipInflight")) {
    return Boolean(metadata.skipInflight);
  }
  const meta = ctx?.meta;
  return meta != null && Object.prototype.propertyIsEnumerable.call(meta, "skipInflight")
    ? Boolean(meta.skipInflight)
    : false;
}

/**
 * @ru Применяет стандартное правило: объединять только REST GET-запросы.
 * @en Applies the default rule: deduplicate only REST GET requests.
 * @typeParam TInput - Request input type.
 * @param request - Request to evaluate.
 * @returns Whether the request is an eligible REST GET request.
 */
function defaultShouldDedupe<TInput>(request: SendRequest<TInput>): boolean {
  return request.protocol === "rest" && httpInput(request).method === "GET";
}

/**
 * @ru Возвращает URL REST-запроса как стандартный ключ.
 * @en Returns a REST request URL as the default key.
 * @typeParam TInput - Request input type.
 * @param request - Request from which to extract a URL.
 * @returns The URL, or undefined when none is available.
 */
function defaultKeyExtractor<TInput>(request: SendRequest<TInput>): InflightKey | undefined {
  if (request.protocol !== "rest") return;

  const url = httpInput(request).url;
  if (!url) return;

  return url;
}

const HEADER_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const INVALID_HEADER_VALUE = /[\0\r\n\u0100-\uffff]/;

/**
 * @ru Безопасно проверяет обычную запись заголовков на признаки аутентификации.
 * @en Safely checks a plain header record for authentication indicators.
 * @param headers - Header input to inspect.
 * @returns Whether authentication is present, or undefined when native normalization is required.
 */
function recordAuthentication(headers: HeadersInit): boolean | undefined {
  if (Object.getPrototypeOf(headers) !== Object.prototype || Symbol.iterator in headers) return;
  let authenticated = false;
  for (const key of Reflect.ownKeys(headers)) {
    const descriptor = Object.getOwnPropertyDescriptor(headers, key);
    if (!descriptor?.enumerable) continue;
    if (typeof key !== "string" || !HEADER_NAME.test(key) || !("value" in descriptor)) return;
    const value: unknown = descriptor.value;
    if (typeof value !== "string" || INVALID_HEADER_VALUE.test(value)) return;
    const name = key.toLowerCase();
    authenticated ||=
      name === "authorization" ||
      name === "proxy-authorization" ||
      name === "cookie" ||
      name === "x-api-key";
  }
  return authenticated;
}

/**
 * @ru Создаёт стандартную ошибку отмены для дубликата.
 * @en Creates the standard cancellation error for a follower.
 * @returns An AbortError DOMException.
 */
function abortError(): DOMException {
  return new DOMException("The user aborted a request.", "AbortError");
}

/**
 * @ru Клонирует финальный ответ для дубликата и передаёт его lifecycle-обработчику при наличии.
 * @en Clones a final response for a follower and passes it to a lifecycle handler when available.
 * @typeParam TOutput - Response data type.
 * @param response - Final primary response.
 * @param entry - Flight state describing settlement behavior.
 * @param ctx - Follower lifecycle context.
 * @returns A cloned response, optionally accepted by the lifecycle context.
 */
function followerResponse<TOutput>(
  response: UniversalResponse<TOutput>,
  entry: InflightEntry<TOutput>,
  ctx: RequestContext | undefined,
): UniversalResponse<TOutput> {
  const cloned = { ...response, headers: { ...response.headers } };
  return entry.usesSettlement && typeof ctx?.acceptFinalResponse === "function"
    ? ctx.acceptFinalResponse(cloned)
    : cloned;
}

/**
 * @ru Возвращает Promise дубликата и при необходимости создаёт общее ожидание основного запроса.
 * @en Returns a follower promise and creates shared primary waiting state when necessary.
 * @typeParam TOutput - Response data type.
 * @param entry - Flight to await.
 * @param signal - Optional follower cancellation signal.
 * @param ctx - Optional follower lifecycle context.
 * @returns A promise for an isolated follower response.
 */
function waitForEntry<TOutput>(
  entry: InflightEntry<TOutput>,
  signal: AbortSignal | undefined,
  ctx: RequestContext | undefined,
): Promise<UniversalResponse<TOutput>> {
  if (signal?.aborted) return Promise.reject(abortError());

  let promise = entry.promise;
  if (!promise) {
    promise = new Promise<UniversalResponse<TOutput>>((resolve, reject) => {
      entry.resolve = resolve;
      entry.reject = reject;
    });
    entry.promise = promise;
  }
  if (!signal) return promise.then((response) => followerResponse(response, entry, ctx));

  return new Promise((resolve, reject) => {
    const onAbort = (): void => {
      signal.removeEventListener("abort", onAbort);
      reject(abortError());
    };

    // Attach rejection handling before listener setup, which can throw.
    promise.then(
      (response) => {
        try {
          signal.removeEventListener("abort", onAbort);
          resolve(followerResponse(response, entry, ctx));
        } catch (error) {
          reject(error);
        }
      },
      (error: unknown) => {
        try {
          signal.removeEventListener("abort", onAbort);
        } catch {
          // Preserve the primary failure even if a nonstandard signal throws.
        }
        reject(error);
      },
    );
    signal.addEventListener("abort", onAbort);
  });
}

declare module "@hyperttp/types" {
  interface HyperClientOptions {
    inflight?: InflightOptions;
  }
}

/**
 * @ru Создаёт PREPARE-плагин, объединяющий эквивалентные исходящие запросы.
 * @en Creates a PREPARE-phase plugin that collapses equivalent outgoing requests.
 * @typeParam TInput - Request input type.
 * @typeParam TOutput - Response data type.
 * @param options - Deduplication, keying, and cancellation configuration.
 * @returns An inflight HyperTTP plugin.
 */
export function withInflight<TInput = unknown, TOutput = unknown>(
  options: InflightOptions<TInput> = {},
): HyperPlugin<TInput, TOutput> {
  const anonymousFlights = new Map<InflightKey, InflightEntry<TOutput>>();
  const inflight = new Map<unknown, Map<InflightKey, InflightEntry<TOutput>>>();
  const primaryFlights = new WeakMap<object, InflightEntry<TOutput>>();
  // Older callers may omit the context when invoking response/error hooks.
  const legacyKeys = new WeakMap<object, object>();
  /**
   * @ru Завершает основной полёт, уведомляет ожидающих дубликатов и освобождает ключ.
   * @en Settles a primary flight, notifies waiting followers, and releases its key.
   * @param key - Stable object identifying the primary request context.
   * @param entry - Flight state to settle.
   * @param outcome - Final request outcome.
   * @returns Nothing.
   */
  const settle = (key: object, entry: InflightEntry<TOutput>, outcome: RequestOutcome): void => {
    if (primaryFlights.get(key) !== entry) return;
    if (outcome.ok) entry.resolve?.(outcome.response as UniversalResponse<TOutput>);
    else entry.reject?.(outcome.error);

    primaryFlights.delete(key);
    const flights = entry.identity === undefined ? anonymousFlights : inflight.get(entry.identity);
    if (flights?.get(entry.key) === entry) flights.delete(entry.key);
    // Retain only the anonymous map; completed auth identities must not accumulate.
    if (entry.identity !== undefined && flights?.size === 0) inflight.delete(entry.identity);
  };
  const shouldDedupe: NonNullable<InflightOptions<TInput>["shouldDedupe"]> =
    options.shouldDedupe ?? ((request) => defaultShouldDedupe(request));
  const keyExtractor: NonNullable<InflightOptions<TInput>["keyExtractor"]> =
    options.keyExtractor ?? ((request) => defaultKeyExtractor(request));

  return {
    name: "hyperttp-inflight",
    phase: "PREPARE",
    enabled: (config: HyperClientOptions): boolean => {
      if (options.enabled === false) return false;
      return config.inflight?.enabled !== false;
    },
    onRequest(request, _pluginCtx, requestCtx) {
      try {
        const usesDefaultShouldDedupe = options.shouldDedupe === undefined;
        if (usesDefaultShouldDedupe && !defaultShouldDedupe(request)) return;
        if (shouldSkipInflight(request, requestCtx)) return;

        const signal = request.signal ?? requestCtx?.signal;
        if (signal && !options.allowAbortSignal) return;
        if (!usesDefaultShouldDedupe && !shouldDedupe(request, requestCtx)) return;

        const identity = requestCtx?.state[AUTH_IDENTITY_STATE_KEY];
        let authenticated = requestCtx?.state["@hyperttp/auth.applied"] === true;
        try {
          const input = request.input as { headers?: HeadersInit } | null;
          const rawHeaders = input?.headers;
          if (rawHeaders != null) {
            const recordAuth = recordAuthentication(rawHeaders);
            if (recordAuth !== undefined) authenticated ||= recordAuth;
            else {
              const headers = new Headers(rawHeaders);
              authenticated ||=
                headers.has("authorization") ||
                headers.has("proxy-authorization") ||
                headers.has("cookie") ||
                headers.has("x-api-key");
            }
          }
        } catch {
          // Unknown header representations cannot safely participate in deduplication.
          return;
        }
        if (authenticated && (typeof identity !== "string" || !identity)) return;
        // Default URL keys may contain query credentials. Auth requires an explicit safe key.
        if ((authenticated || identity !== undefined) && !options.keyExtractor) return;

        const key = keyExtractor(request, requestCtx);
        if (key === undefined) return;

        let flights = identity === undefined ? anonymousFlights : inflight.get(identity);
        const existing = flights?.get(key);
        const lifecycleCtx = requestCtx;
        if (existing) {
          return waitForEntry(existing, signal, lifecycleCtx);
        }

        const usesSettlement = typeof lifecycleCtx?.onSettled === "function";
        const entry: InflightEntry<TOutput> = {
          promise: undefined,
          resolve: undefined,
          reject: undefined,
          key,
          identity,
          usesSettlement,
        };
        if (!flights) {
          flights = new Map();
          inflight.set(identity, flights);
        }
        flights.set(key, entry);
        const primaryKey = requestCtx ?? request;
        primaryFlights.set(primaryKey, entry);
        if (usesSettlement) {
          lifecycleCtx?.onSettled?.((outcome) => settle(primaryKey, entry, outcome));
        } else {
          legacyKeys.set(request, primaryKey);
        }
      } catch (error) {
        return Promise.reject(error);
      }
    },
    onResponse(response, request, _pluginCtx, requestCtx): void {
      const key = requestCtx ?? (request && (legacyKeys.get(request) ?? request));
      const entry = key && primaryFlights.get(key);
      if (!key || !entry || entry.usesSettlement) return;
      settle(key, entry, { ok: true, response });
    },
    onError(error, request, _pluginCtx, requestCtx): void {
      const key = requestCtx ?? (request && (legacyKeys.get(request) ?? request));
      const entry = key && primaryFlights.get(key);
      if (!key || !entry || entry.usesSettlement) return;
      settle(key, entry, { ok: false, error });
    },
  };
}
