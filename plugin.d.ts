import type { HyperPlugin, RequestContext, SendRequest } from "@hyperttp/types";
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
export declare function withInflight<TInput = unknown, TOutput = unknown>(options?: InflightOptions<TInput>): HyperPlugin<TInput, TOutput>;
//# sourceMappingURL=plugin.d.ts.map