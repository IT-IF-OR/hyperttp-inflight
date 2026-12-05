# @hyperttp/inflight

[English](https://github.com/IT-IF-OR/hyperttp-inflight) · [Русский](https://github.com/IT-IF-OR/hyperttp-inflight/blob/main/lang/ru/README.md)

Request collapsing and de-duplication plugin for Hyperttp.

## Features

- Deduplicates concurrent equivalent requests into one network request.
- Shares the resulting response with all waiting callers.
- Removes in-flight entries after completion or failure.
- Runs in `PREPARE` with no external runtime dependencies; supports Core3 final settlement and legacy response/error hooks.

## Installation

```bash
npm install @hyperttp/inflight @hyperttp/types
# or
bun add @hyperttp/inflight @hyperttp/types
```

## Usage

The current peer dependency is `@hyperttp/types ^0.5.8`. Register once on an already configured Hyperttp client/core; `client` below is application-provided. If your client installs inflight as a built-in plugin, configure that instance instead of registering it twice.

```ts
import { withInflight } from "@hyperttp/inflight";

client.use(withInflight());

const [first, second] = await Promise.all([
  client.get("https://api.example.com/data"),
  client.get("https://api.example.com/data"),
]);
```

Both callers share a single request only while their eligible keys overlap in flight. There is no completed-response cache or TTL: after settlement, the next call creates a new primary.

## Options, keys and cancellation

| `InflightOptions<TInput>` option | Default | Meaning |
| --- | --- | --- |
| `enabled` | enabled | `false` disables the plugin; core `config.inflight.enabled: false` also disables it. |
| `shouldDedupe(request, context?)` | REST with `input.method === "GET"` | Synchronous eligibility predicate; the default method comparison is case-sensitive. |
| `keyExtractor(request, context?)` | REST `input.url` | Synchronous key callback; return `undefined` to bypass. Keys use `PropertyKey` (`string`, `number`, `symbol`). |
| `allowAbortSignal` | `false` | By default, any request carrying a signal bypasses deduplication. Set `true` to allow signal-bearing primaries and followers. |

Only `enabled` is read from core configuration; pass other settings directly to `withInflight(options)`. A truthy enumerable `metadata.skipInflight` bypasses deduplication; request metadata takes precedence over `RequestContext.meta.skipInflight`.

The default URL key ignores headers and bodies: supply a custom key containing all non-secret response-varying fields, such as language, or bypass requests that cannot safely share a response. Supporting another protocol requires both `shouldDedupe` and `keyExtractor`.

With `allowAbortSignal: true`, a follower can abort its own wait with an `AbortError` without cancelling the primary. Primary cancellation/failure affects remaining followers through its outcome. There is no reference-counted cancellation of the primary when all followers leave.

Follower response objects and header records are shallow copies; `data`, metadata and nested header arrays remain shared references. Streams and other non-replayable payloads are not independently consumable: exclude those requests with `shouldDedupe` or `skipInflight`.

## Hook timing

The direct `onRequest` hook returns `undefined` for an ineligible request or a newly registered
primary flight, and returns a promise only for a follower waiting on that flight. Synchronous
errors from custom callbacks are returned as rejected promises. Core callers may continue to
`await` hooks; direct callers should not assume every hook invocation allocates or returns a
promise. The shared flight promise is created lazily when the first non-aborted
follower arrives; a primary without followers does not allocate that promise.
Absent headers skip native `Headers` construction. Plain header records with
string-valued own data properties use direct header-name and ByteString-value
validation plus case-insensitive authentication checks. Accessors, non-string
values, iterable inputs, `Headers` instances, and other unsupported shapes fall
back to native validation and normalization. Invalid headers bypass deduplication.
Signal followers attach primary rejection handling before listener setup, remove
their abort listener explicitly on cancellation or settlement, and propagate clone
errors to the caller.

## Protocol-neutral requests

The plugin uses protocol-neutral `SendRequest`, `UniversalResponse`, and `RequestContext` values.
Request data is read from protocol-specific `input` and `metadata`.

## Authentication and safe keys

All keys, including custom `keyExtractor` results, are isolated by the non-secret
`RequestContext.state["@hyperttp/auth.identity"]` value. Run authentication before
inflight deduplication and provide a stable, non-secret identity for authenticated
requests. Eligible requests without an identity share the anonymous partition. Identity is
compared directly, not serialized; use a stable string identity across requests.
The anonymous partition reuses one map per plugin instance, removing each key on
settlement. Non-anonymous identity maps are removed when their last flight settles.

The default key is the REST URL. Headers and bodies are not serialized, but a URL
can itself contain credentials (query API keys or URL userinfo). For those requests,
provide a custom `keyExtractor` returning a credential-free resource key, retaining
all non-secret parameters that affect the response. Return `undefined` or use
`metadata.skipInflight: true` when a safe key cannot be formed. Never put tokens,
passwords, API keys, or serialized request objects into custom keys. Authentication
identity isolation is applied automatically to custom keys as well.

The default key bypasses requests with any auth identity, `@hyperttp/auth.applied: true`, or standard credential headers (`Authorization`, `Proxy-Authorization`, `Cookie`, `X-API-Key`). Requests marked by auth or carrying these headers need a non-empty string identity **and** an explicit safe key; a custom key alone is insufficient.

```ts
withInflight<{ method: string; url: string; headers?: HeadersInit }>({
  keyExtractor(request, context) {
    if (request.protocol !== "rest") return undefined;
    const identity = context?.state["@hyperttp/auth.identity"];
    if (typeof identity !== "string" || !identity) return undefined;
    // This endpoint uses header credentials, not query credentials or URL userinfo.
    return JSON.stringify({
      method: request.input.method,
      url: request.input.url,
      language: new Headers(request.input.headers).get("accept-language"),
    });
  },
});
```

The identity partition is added automatically; do not put credentials in the resource key. Manually supplied query credentials, arbitrary auth headers and custom protocol fields cannot be detected universally: disable deduplication or explicitly provide a safe key and identity.

### Conservative authentication defaults

`@hyperttp/auth` marks participating requests with the non-secret
`RequestContext.state["@hyperttp/auth.applied"]` boolean, including custom adapters.
Register auth before cache/inflight. Authenticated requests bypass default cache
and inflight keys. To opt in, supply a credential-free key and a stable non-secret
identity; cache and inflight refuse requests marked by auth without identity
even with a custom key. Do not return credentials from key callbacks. Manually supplied query
or nonstandard header credentials cannot be detected universally: disable these
plugins or configure safe scoped keys explicitly.

## Final lifecycle compatibility

When Core provides optional `RequestContext.onSettled`, a primary flight remains
registered until final success or failure, including response transformations and
cancellation. Intermediate `onResponse`/`onError` hooks do not settle that flight.
The stable request context identifies the primary even if Core replaces the request.
Followers receive a shallow response/header clone of the final result and use
optional `acceptFinalResponse` to avoid applying response transformations twice.
On older Core versions, completion falls back to response/error hooks; without
`acceptFinalResponse`, followers retain the older response pipeline behavior.

## Public API

Runtime export: `withInflight<TInput = unknown, TOutput = unknown>(options?)`. Types: `InflightOptions<TInput>` and `InflightKey`.

## Testing

Install development dependencies with `bun install`. The existing `bun run test` command is unchanged.

```sh
bun run test:node
bun run test:bun
bun run test:deno
bun run test:browser
bun run test:all
```

All four commands run the full shared `tests/**/*.test.ts` suite. The browser command uses Vitest Browser Mode with Playwright in real headless Chromium, not a DOM emulator or Node API polyfills. `test:all` runs Node.js, Bun, Deno, then Chromium sequentially and stops on the first failure. The browser runner itself uses Node.js.

Prerequisites: Node.js, Bun, Deno, and Playwright Chromium with its system dependencies. After `bun install`, provision Chromium if it is not already cached:

```sh
bunx playwright install chromium
```

Vitest and `@vitest/browser-playwright` are matched at `5.1.2`. Deno runs Vitest with Node compatibility, full permissions (`-A`), and the existing manually installed `node_modules`. No tests are skipped for a runtime.

## License

[MIT](./LICENSE) © dirold2
