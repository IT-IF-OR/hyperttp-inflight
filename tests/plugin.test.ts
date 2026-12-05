import type { RequestContext, SendRequest, UniversalResponse } from "@hyperttp/types";
import { describe, expect, it, vi } from "vitest";
import { withInflight } from "../src/index.js";

function context(signal?: AbortSignal): RequestContext {
  return {
    requestId: "request-id",
    startTime: performance.now(),
    signal,
    meta: {},
    state: {},
  };
}

function restRequest(url: string, method = "GET", signal?: AbortSignal): SendRequest {
  return { protocol: "rest", input: { method, url }, signal };
}

const response: UniversalResponse<{ value: number }> = {
  protocol: "rest",
  ok: true,
  status: 200,
  headers: { "content-type": "application/json" },
  data: { value: 1 },
};

describe("withInflight", () => {
  it.each([
    {
      name: "request false overrides context true",
      meta: { skipInflight: true },
      metadata: { skipInflight: false },
      skip: false,
    },
    {
      name: "request undefined overrides context true",
      meta: { skipInflight: true },
      metadata: { skipInflight: undefined },
      skip: false,
    },
    {
      name: "request null overrides context true",
      meta: { skipInflight: true },
      metadata: { skipInflight: null },
      skip: false,
    },
    {
      name: "request zero overrides context true",
      meta: { skipInflight: true },
      metadata: { skipInflight: 0 },
      skip: false,
    },
    {
      name: "request empty string overrides context true",
      meta: { skipInflight: true },
      metadata: { skipInflight: "" },
      skip: false,
    },
    { name: "truthy request string", meta: {}, metadata: { skipInflight: "yes" }, skip: true },
    { name: "truthy context number", meta: { skipInflight: 1 }, metadata: {}, skip: true },
    {
      name: "request true overrides context false",
      meta: { skipInflight: false },
      metadata: { skipInflight: true },
      skip: true,
    },
    {
      name: "absent request metadata falls back to context",
      meta: { skipInflight: true },
      metadata: undefined,
      skip: true,
    },
    {
      name: "inherited request flag is ignored",
      meta: {},
      metadata: Object.create({ skipInflight: true }),
      skip: false,
    },
    {
      name: "inherited context flag is ignored",
      meta: Object.create({ skipInflight: true }),
      metadata: {},
      skip: false,
    },
    {
      name: "inherited request false does not override context",
      meta: { skipInflight: true },
      metadata: Object.create({ skipInflight: false }),
      skip: true,
    },
    {
      name: "non-enumerable request flag is ignored",
      meta: {},
      metadata: Object.defineProperty({}, "skipInflight", { value: true }),
      skip: false,
    },
    {
      name: "non-enumerable context flag is ignored",
      meta: Object.defineProperty({}, "skipInflight", { value: true }),
      metadata: {},
      skip: false,
    },
    {
      name: "non-enumerable request false does not override context",
      meta: { skipInflight: true },
      metadata: Object.defineProperty({}, "skipInflight", { value: false }),
      skip: true,
    },
    {
      name: "null-prototype metadata supports own flags",
      meta: {},
      metadata: Object.assign(Object.create(null), { skipInflight: "yes" }),
      skip: true,
    },
  ])("preserves metadata spread semantics: $name", async ({ meta, metadata, skip }) => {
    const plugin = withInflight();
    const ctx = { ...context(), meta };
    const primary = { ...restRequest("/metadata"), metadata };
    expect(plugin.onRequest?.(primary, undefined, ctx)).toBeUndefined();

    const duplicateContext = { ...context(), meta };
    const duplicate = plugin.onRequest?.({ ...primary }, undefined, duplicateContext);
    if (skip) {
      expect(duplicate).toBeUndefined();
    } else {
      expect(duplicate).toBeInstanceOf(Promise);
      plugin.onResponse?.(response, primary, undefined, ctx);
      await expect(duplicate).resolves.toEqual(response);
    }
  });

  it.each(["authorization", "proxy-authorization", "cookie", "x-api-key"])(
    "bypasses %s in every supported header representation",
    (name) => {
      const plugin = withInflight();
      const key = name.toUpperCase();
      const variants: HeadersInit[] = [
        { [key]: "secret" },
        [[key, "secret"]],
        new Headers({ [key]: "secret" }),
      ];
      for (const headers of variants) {
        const request = { protocol: "rest", input: { method: "GET", url: "/private", headers } };
        expect(plugin.onRequest?.(request)).toBeUndefined();
        expect(plugin.onRequest?.({ ...request })).toBeUndefined();
      }
    },
  );

  it("deduplicates empty header records without losing header validation", async () => {
    const plugin = withInflight();
    const primary = {
      ...restRequest("/empty-headers"),
      input: {
        method: "GET",
        url: "/empty-headers",
        headers: {},
      },
    };
    expect(plugin.onRequest?.(primary)).toBeUndefined();
    const waiting = plugin.onRequest?.({ ...primary });
    expect(waiting).toBeInstanceOf(Promise);
    plugin.onResponse?.(response, primary);
    await expect(waiting).resolves.toEqual(response);
  });

  it.each([
    { accept: "application/json" },
    { ACCEPT: " \tapplication/json\t " },
    { "x-latin": "\u00ff" },
    Object.defineProperty({ accept: "application/json" }, "authorization", { value: "hidden" }),
  ])("deduplicates valid string header records", async (headers) => {
    const plugin = withInflight();
    const primary = { protocol: "rest", input: { method: "GET", url: "/record", headers } };
    expect(plugin.onRequest?.(primary)).toBeUndefined();
    const waiting = plugin.onRequest?.({ ...primary });
    expect(waiting).toBeInstanceOf(Promise);
    plugin.onResponse?.(response, primary);
    await expect(waiting).resolves.toEqual(response);
  });

  it.each([
    { "invalid name": "value" },
    { "": "value" },
    { accept: "bad\rvalue" },
    { accept: "bad\nvalue" },
    { accept: "bad\0value" },
    { accept: "\u0100" },
  ])("bypasses invalid plain header records", (headers) => {
    const plugin = withInflight();
    const request = { protocol: "rest", input: { method: "GET", url: "/invalid", headers } };
    expect(plugin.onRequest?.(request)).toBeUndefined();
    expect(plugin.onRequest?.({ ...request })).toBeUndefined();
  });

  it("reads accessor headers once through native normalization", () => {
    const read = vi.fn(() => "secret");
    const headers = Object.defineProperty({ accept: "application/json" }, "AUTHORIZATION", {
      enumerable: true,
      get: read,
    });
    const plugin = withInflight();
    const request = { protocol: "rest", input: { method: "GET", url: "/getter", headers } };
    expect(plugin.onRequest?.(request)).toBeUndefined();
    expect(read).toHaveBeenCalledTimes(1);
    expect(plugin.onRequest?.({ ...request })).toBeUndefined();
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("coerces non-string header values once on the native path", async () => {
    const toString = vi.fn(() => "application/json");
    const headers = { accept: { toString } };
    const plugin = withInflight();
    const primary = { protocol: "rest", input: { method: "GET", url: "/coerce", headers } };
    expect(plugin.onRequest?.(primary)).toBeUndefined();
    const waiting = plugin.onRequest?.({ ...primary });
    expect(toString).toHaveBeenCalledTimes(2);
    plugin.onResponse?.(response, primary);
    await expect(waiting).resolves.toEqual(response);
  });

  it("validates non-enumerable iterators on otherwise empty header records", () => {
    const plugin = withInflight();
    const headers = Object.defineProperty({}, Symbol.iterator, {
      value: function* () {
        yield ["authorization", "secret"];
      },
    });
    const request = {
      ...restRequest("/hidden-auth"),
      input: {
        method: "GET",
        url: "/hidden-auth",
        headers,
      },
    };
    expect(plugin.onRequest?.(request)).toBeUndefined();
    expect(plugin.onRequest?.({ ...request })).toBeUndefined();
  });

  it("skips malformed headers instead of deduplicating them", async () => {
    const plugin = withInflight();
    const request = {
      protocol: "rest",
      input: { method: "GET", url: "/invalid", headers: [["invalid name", "value"]] },
    };
    expect(plugin.onRequest?.(request)).toBeUndefined();
    expect(plugin.onRequest?.({ ...request })).toBeUndefined();
  });

  it("returns synchronously before metadata inspection for ineligible default POST requests", () => {
    const metadata = new Proxy(
      {},
      {
        get() {
          throw new Error("metadata should not be read");
        },
      },
    );
    const plugin = withInflight();

    expect(
      plugin.onRequest?.({
        protocol: "rest",
        input: { method: "POST", url: "/write" },
        metadata,
      }),
    ).toBeUndefined();
  });

  it("preserves rejected-promise semantics for synchronous custom callback throws", async () => {
    const error = new Error("predicate failed");
    const plugin = withInflight({
      shouldDedupe: () => {
        throw error;
      },
    });

    const result = plugin.onRequest?.(restRequest("/throw"));
    expect(result).toBeInstanceOf(Promise);
    await expect(result).rejects.toBe(error);
  });

  it.each([false, true])(
    "bypasses authenticated requests without identity (custom key: %s)",
    async (custom) => {
      const keyExtractor = vi.fn(() => "safe-path");
      const plugin = withInflight(custom ? { keyExtractor } : {});
      const ctx = context();
      ctx.state["@hyperttp/auth.applied"] = true;
      for (let i = 0; i < 2; i++) {
        expect(await plugin.onRequest?.(restRequest("/me"), undefined, ctx)).toBeUndefined();
      }
      expect(keyExtractor).not.toHaveBeenCalled();
    },
  );

  it("bypasses default URL keys when authenticated identity is present", async () => {
    const plugin = withInflight();
    const ctx = context();
    ctx.state["@hyperttp/auth.identity"] = "user:one";
    ctx.state["@hyperttp/auth.applied"] = true;
    for (let i = 0; i < 2; i++) {
      expect(
        await plugin.onRequest?.(restRequest("/me?key=synthetic-secret"), undefined, ctx),
      ).toBeUndefined();
    }
  });

  it("bypasses manually supplied authorization headers without identity", async () => {
    const plugin = withInflight();
    for (let i = 0; i < 2; i++) {
      expect(
        await plugin.onRequest?.({
          ...restRequest("/me"),
          input: {
            method: "GET",
            url: "/me",
            headers: { authorization: "Bearer synthetic-secret" },
          },
        }),
      ).toBeUndefined();
    }
  });

  it("handles a failed primary without followers and releases its key", async () => {
    const plugin = withInflight();
    const primary = restRequest("/timeout");
    const timeout = new DOMException("The operation timed out.", "TimeoutError");
    await plugin.onRequest?.(primary);
    plugin.onError?.(timeout, primary);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(await plugin.onRequest?.(restRequest("/timeout"))).toBeUndefined();
  });

  it("preserves the original rejection for all followers", async () => {
    const plugin = withInflight();
    const primary = restRequest("/failure");
    await plugin.onRequest?.(primary);
    const followers = [
      plugin.onRequest?.(restRequest("/failure")),
      plugin.onRequest?.(restRequest("/failure")),
    ];
    const settled = Promise.allSettled(followers);
    const error = new Error("request failed");
    plugin.onError?.(error, primary);
    expect(await settled).toEqual([
      { status: "rejected", reason: error },
      { status: "rejected", reason: error },
    ]);
  });

  it("deduplicates REST GET requests by URL by default", async () => {
    const plugin = withInflight<unknown, { value: number }>();
    const primary = restRequest("https://example.test/items");
    const duplicate = restRequest("https://example.test/items");

    expect(await plugin.onRequest?.(primary)).toBeUndefined();
    const duplicateResult = plugin.onRequest?.(duplicate);
    expect(duplicateResult).toBeInstanceOf(Promise);

    plugin.onResponse?.(response, primary);
    const clonedResponse = await duplicateResult;

    expect(clonedResponse).toEqual(response);
    expect(clonedResponse).not.toBe(response);
    expect(
      clonedResponse && "headers" in clonedResponse ? clonedResponse.headers : undefined,
    ).not.toBe(response.headers);
  });

  it("does not deduplicate requests belonging to different auth identities", async () => {
    const plugin = withInflight();
    const firstContext = context();
    const secondContext = context();
    firstContext.state["@hyperttp/auth.identity"] = "user:one";
    secondContext.state["@hyperttp/auth.identity"] = "user:two";

    expect(
      await plugin.onRequest?.(restRequest("https://example.test/me"), undefined, firstContext),
    ).toBeUndefined();
    expect(
      await plugin.onRequest?.(restRequest("https://example.test/me"), undefined, secondContext),
    ).toBeUndefined();
  });

  it.each([() => "shared-key"])(
    "partitions explicit safe keys by auth identity (%s)",
    async (keyExtractor) => {
      const plugin = withInflight({ keyExtractor });
      const primary = restRequest("/me");
      const authenticated = context();
      authenticated.state["@hyperttp/auth.identity"] = "user:one";
      await plugin.onRequest?.(primary, undefined, authenticated);

      expect(await plugin.onRequest?.(restRequest("/me"), undefined, context())).toBeUndefined();
      const sameIdentity = context();
      sameIdentity.state["@hyperttp/auth.identity"] = "user:one";
      const duplicate = plugin.onRequest?.(restRequest("/me"), undefined, sameIdentity);
      plugin.onResponse?.(response, primary);
      await expect(duplicate).resolves.toEqual(response);
      expect(await plugin.onRequest?.(restRequest("/me"), undefined, sameIdentity)).toBeUndefined();
    },
  );

  it.each([undefined, null, "user:one", 42])(
    "releases and reuses explicit-key flights for identity %s",
    async (identity) => {
      const plugin = withInflight({ keyExtractor: () => "safe-key" });
      const makeContext = () => {
        const ctx = context();
        ctx.state["@hyperttp/auth.identity"] = identity;
        return ctx;
      };
      for (let round = 0; round < 2; round++) {
        const primary = restRequest("/reuse");
        const ctx = makeContext();
        expect(plugin.onRequest?.(primary, undefined, ctx)).toBeUndefined();
        const waiting = plugin.onRequest?.(restRequest("/reuse"), undefined, makeContext());
        expect(waiting).toBeInstanceOf(Promise);
        plugin.onResponse?.(response, primary, undefined, ctx);
        await expect(waiting).resolves.toEqual(response);
      }
    },
  );

  it("keeps null and undefined identity flights separate with explicit keys", async () => {
    const plugin = withInflight({ keyExtractor: () => "safe-key" });
    const anonymous = restRequest("/partition");
    const identified = restRequest("/partition");
    const ctx = context();
    ctx.state["@hyperttp/auth.identity"] = null;
    expect(plugin.onRequest?.(anonymous)).toBeUndefined();
    expect(plugin.onRequest?.(identified, undefined, ctx)).toBeUndefined();
    const anonymousFollower = plugin.onRequest?.(restRequest("/partition"));
    const identifiedFollower = plugin.onRequest?.(restRequest("/partition"), undefined, ctx);
    plugin.onResponse?.(response, anonymous);
    await expect(anonymousFollower).resolves.toEqual(response);
    const otherResponse = { ...response, status: 201 };
    plugin.onResponse?.(otherResponse, identified, undefined, ctx);
    await expect(identifiedFollower).resolves.toEqual(otherResponse);
  });

  it("does not serialize credentials or identity when partitioning custom keys", async () => {
    const plugin = withInflight({ keyExtractor: () => "safe-resource-key" });
    const requestCtx = context();
    requestCtx.state["@hyperttp/auth.identity"] = {
      toJSON() {
        throw new Error("Identity must not be serialized");
      },
    };
    const primary = restRequest("/me?api_key=secret");
    expect(plugin.onRequest?.(primary, undefined, requestCtx)).toBeUndefined();
    const duplicate = plugin.onRequest?.(restRequest("/me?api_key=rotated"), undefined, requestCtx);
    plugin.onResponse?.(response, primary);
    await expect(duplicate).resolves.toEqual(response);
  });

  it("keeps REST defaults for method, URL, metadata, and signals", async () => {
    const plugin = withInflight();
    const controller = new AbortController();

    expect(await plugin.onRequest?.(restRequest("/post", "POST"))).toBeUndefined();
    expect(
      await plugin.onRequest?.({ protocol: "rest", input: { method: "GET" } }),
    ).toBeUndefined();
    expect(
      await plugin.onRequest?.({
        ...restRequest("/skipped"),
        metadata: { skipInflight: true },
      }),
    ).toBeUndefined();
    expect(
      await plugin.onRequest?.(restRequest("/signalled", "GET", controller.signal)),
    ).toBeUndefined();
  });

  it("supports protocol-neutral predicates and keys", async () => {
    type RpcInput = { operation: string; id: number };
    const requestCtx = context();
    const shouldDedupe = vi.fn((request: SendRequest<RpcInput>, ctx?: RequestContext) => {
      expect(ctx).toBe(requestCtx);
      return request.input.operation === "lookup";
    });
    const keyExtractor = vi.fn(
      (request: SendRequest<RpcInput>, ctx?: RequestContext): PropertyKey => {
        expect(ctx).toBe(requestCtx);
        return request.input.id;
      },
    );
    const plugin = withInflight<RpcInput>({ shouldDedupe, keyExtractor });
    const primary: SendRequest<RpcInput> = {
      protocol: "rpc",
      input: { operation: "lookup", id: 7 },
    };
    const duplicate: SendRequest<RpcInput> = {
      protocol: "rpc",
      input: { operation: "lookup", id: 7 },
    };

    expect(await plugin.onRequest?.(primary, undefined, requestCtx)).toBeUndefined();
    const duplicateResult = plugin.onRequest?.(duplicate, undefined, requestCtx);
    plugin.onResponse?.({ ...response, protocol: "rpc" }, primary);

    await expect(duplicateResult).resolves.toMatchObject({ protocol: "rpc" });
    expect(shouldDedupe).toHaveBeenCalledTimes(2);
    expect(keyExtractor).toHaveBeenCalledTimes(2);
  });

  it("allows a duplicate with an AbortSignal to cancel independently when enabled", async () => {
    const primaryController = new AbortController();
    const duplicateController = new AbortController();
    const plugin = withInflight<unknown, { value: number }>({ allowAbortSignal: true });
    const primary = restRequest("/abort", "GET", primaryController.signal);
    const duplicate = restRequest("/abort", "GET", duplicateController.signal);

    await plugin.onRequest?.(primary);
    const duplicateResult = plugin.onRequest?.(duplicate);
    duplicateController.abort();

    await expect(duplicateResult).rejects.toMatchObject({ name: "AbortError" });
    plugin.onResponse?.(response, primary);
  });

  it("keeps subsequent signal followers independent and clones each successful response", async () => {
    const plugin = withInflight({ allowAbortSignal: true });
    const primary = restRequest("/multiple-signals");
    plugin.onRequest?.(primary);
    const first = new AbortController();
    const second = new AbortController();
    const third = new AbortController();
    const cancelled = plugin.onRequest?.(restRequest("/multiple-signals", "GET", first.signal));
    const waiting = plugin.onRequest?.(restRequest("/multiple-signals", "GET", second.signal));
    const alsoWaiting = plugin.onRequest?.(restRequest("/multiple-signals", "GET", third.signal));
    const firstRemove = vi.spyOn(first.signal, "removeEventListener");
    const secondRemove = vi.spyOn(second.signal, "removeEventListener");
    const thirdRemove = vi.spyOn(third.signal, "removeEventListener");
    const rejected = expect(cancelled).rejects.toMatchObject({ name: "AbortError" });
    first.abort();
    await rejected;
    expect(firstRemove).toHaveBeenCalledWith("abort", expect.any(Function));
    expect(second.signal.aborted).toBe(false);
    expect(third.signal.aborted).toBe(false);
    plugin.onResponse?.(response, primary);
    const a = await waiting;
    const b = await alsoWaiting;
    expect(a).toEqual(response);
    expect(b).toEqual(response);
    expect(a).not.toBe(response);
    expect(b).not.toBe(a);
    if (!a || !("headers" in a) || !b || !("headers" in b)) {
      throw new Error("Expected both followers to receive responses");
    }
    expect(a.headers).not.toBe(response.headers);
    expect(b.headers).not.toBe(a.headers);
    expect(secondRemove).toHaveBeenCalledTimes(1);
    expect(thirdRemove).toHaveBeenCalledTimes(1);
    second.abort();
    third.abort();
    expect(secondRemove).toHaveBeenCalledTimes(1);
    expect(thirdRemove).toHaveBeenCalledTimes(1);
    const next = restRequest("/multiple-signals");
    expect(plugin.onRequest?.(next)).toBeUndefined();
    plugin.onResponse?.(response, next);
  });

  it("removes a successful follower's abort listener", async () => {
    const plugin = withInflight({ allowAbortSignal: true });
    const primary = restRequest("/listener-cleanup");
    plugin.onRequest?.(primary);
    const controller = new AbortController();
    const remove = vi.spyOn(controller.signal, "removeEventListener");
    const waiting = plugin.onRequest?.(restRequest("/listener-cleanup", "GET", controller.signal));
    plugin.onResponse?.(response, primary);
    await expect(waiting).resolves.toEqual(response);
    expect(remove).toHaveBeenCalledWith("abort", expect.any(Function));
    controller.abort();
    expect(remove).toHaveBeenCalledTimes(1);
  });

  it("rejects a signal follower if response cloning throws", async () => {
    const plugin = withInflight({ allowAbortSignal: true });
    const primary = restRequest("/clone-error");
    plugin.onRequest?.(primary);
    const controller = new AbortController();
    const error = new Error("headers getter failed");
    const broken = Object.defineProperty({ ...response }, "headers", {
      get: () => {
        throw error;
      },
    });
    const waiting = plugin.onRequest?.(restRequest("/clone-error", "GET", controller.signal));
    const rejected = expect(waiting).rejects.toBe(error);
    plugin.onResponse?.(broken, primary);
    await rejected;
    expect(plugin.onRequest?.(primary)).toBeUndefined();
    plugin.onResponse?.(response, primary);
  });

  it("handles primary failure when signal listener setup throws", async () => {
    const plugin = withInflight({ allowAbortSignal: true });
    const primary = restRequest("/listener-error");
    plugin.onRequest?.(primary);
    const controller = new AbortController();
    const error = new Error("listener setup failed");
    vi.spyOn(controller.signal, "addEventListener").mockImplementation(() => {
      throw error;
    });
    const waiting = plugin.onRequest?.(restRequest("/listener-error", "GET", controller.signal));
    await expect(waiting).rejects.toBe(error);
    plugin.onError?.(new Error("primary failed"), primary);
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

  it("does not attach an already-aborted follower to the primary flight", async () => {
    const plugin = withInflight({ allowAbortSignal: true });
    const primary = restRequest("/aborted-follower");
    expect(plugin.onRequest?.(primary)).toBeUndefined();
    const controller = new AbortController();
    controller.abort();
    await expect(
      plugin.onRequest?.(restRequest("/aborted-follower", "GET", controller.signal)),
    ).rejects.toMatchObject({ name: "AbortError" });
    const waiting = plugin.onRequest?.(restRequest("/aborted-follower"));
    plugin.onResponse?.(response, primary);
    await expect(waiting).resolves.toEqual(response);
  });

  it("handles primary failure after its only follower aborts", async () => {
    const plugin = withInflight({ allowAbortSignal: true });
    const primary = restRequest("/abandoned");
    expect(plugin.onRequest?.(primary)).toBeUndefined();
    const controller = new AbortController();
    const waiting = plugin.onRequest?.(restRequest("/abandoned", "GET", controller.signal));
    const rejected = expect(waiting).rejects.toMatchObject({ name: "AbortError" });
    controller.abort();
    await rejected;
    plugin.onError?.(new Error("primary failed"), primary);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(plugin.onRequest?.(restRequest("/abandoned"))).toBeUndefined();
  });

  it("clears a failed flight so a subsequent request can become primary", async () => {
    const plugin = withInflight();
    const primary = restRequest("/failure");
    const duplicate = restRequest("/failure");

    await plugin.onRequest?.(primary);
    const duplicateResult = plugin.onRequest?.(duplicate);
    const error = new Error("network failed");
    plugin.onError?.(error, primary);

    await expect(duplicateResult).rejects.toBe(error);
    expect(await plugin.onRequest?.(restRequest("/failure"))).toBeUndefined();
  });
});

type Outcome = { ok: true; response: UniversalResponse } | { ok: false; error: unknown };

function lifecycleContext() {
  const callbacks: Array<(outcome: Outcome) => void> = [];
  const ctx = {
    ...context(),
    onSettled: vi.fn((callback: (outcome: Outcome) => void) => callbacks.push(callback)),
    acceptFinalResponse<T>(result: UniversalResponse<T>): UniversalResponse<T> {
      return result;
    },
  };
  vi.spyOn(ctx, "acceptFinalResponse");
  return { ctx, settle: (outcome: Outcome) => callbacks.forEach((callback) => callback(outcome)) };
}

describe("inflight settlement lifecycle", () => {
  it("shares only the final response and marks followers to skip repeated transformations", async () => {
    const plugin = withInflight();
    const primary = lifecycleContext();
    const follower = lifecycleContext();
    await plugin.onRequest?.(restRequest("/final"), undefined, primary.ctx);
    let completed = false;
    const waiting = Promise.resolve(
      plugin.onRequest?.(restRequest("/final"), undefined, follower.ctx),
    ).then((result) => {
      completed = true;
      return result;
    });
    expect(primary.ctx.onSettled).toHaveBeenCalledTimes(1);
    expect(follower.ctx.onSettled).not.toHaveBeenCalled();
    // Core may replace the request object while retaining its lifecycle context.
    plugin.onResponse?.(response, restRequest("/final"), undefined, primary.ctx);
    plugin.onError?.(new Error("intermediate"), restRequest("/final"), undefined, primary.ctx);
    await Promise.resolve();
    expect(completed).toBe(false);
    const final = { ...response, data: { value: 42 } };
    primary.settle({ ok: true, response: final });
    const result = await waiting;
    expect(result).toEqual(final);
    expect(result).not.toBe(final);
    expect(follower.ctx.acceptFinalResponse).toHaveBeenCalledExactlyOnceWith(result);
    expect(
      await plugin.onRequest?.(restRequest("/final"), undefined, lifecycleContext().ctx),
    ).toBeUndefined();
    primary.settle({ ok: false, error: new Error("duplicate settlement") });
  });

  it.each(["transport", "transform", "abort"])(
    "shares final %s failures and frees the key",
    async (kind) => {
      const plugin = withInflight();
      const primary = lifecycleContext();
      await plugin.onRequest?.(restRequest("/failure"), undefined, primary.ctx);
      const follower = lifecycleContext();
      const waiting = plugin.onRequest?.(restRequest("/failure"), undefined, follower.ctx);
      const error = kind === "abort" ? new DOMException("aborted", "AbortError") : new Error(kind);
      const rejected = expect(waiting).rejects.toBe(error);
      plugin.onResponse?.(response, restRequest("/failure"), undefined, primary.ctx);
      primary.settle({ ok: false, error });
      await rejected;
      expect(follower.ctx.acceptFinalResponse).not.toHaveBeenCalled();
      expect(
        await plugin.onRequest?.(restRequest("/failure"), undefined, lifecycleContext().ctx),
      ).toBeUndefined();
    },
  );

  it("uses a stable context for legacy hooks after request replacement", async () => {
    const plugin = withInflight();
    const ctx = context();
    await plugin.onRequest?.(restRequest("/replace"), undefined, ctx);
    const waiting = plugin.onRequest?.(restRequest("/replace"));
    plugin.onResponse?.(response, restRequest("/replace"), undefined, ctx);
    await expect(waiting).resolves.toEqual(response);
  });

  it("allows followers without acceptFinalResponse and observes unshared final failures", async () => {
    const plugin = withInflight();
    const primary = lifecycleContext();
    await plugin.onRequest?.(restRequest("/mixed"), undefined, primary.ctx);
    const waiting = plugin.onRequest?.(restRequest("/mixed"), undefined, context());
    primary.settle({ ok: true, response });
    await expect(waiting).resolves.toEqual(response);
    const failed = lifecycleContext();
    await plugin.onRequest?.(restRequest("/mixed"), undefined, failed.ctx);
    failed.settle({ ok: false, error: new Error("no followers") });
    await Promise.resolve();
    expect(await plugin.onRequest?.(restRequest("/mixed"))).toBeUndefined();
  });
});
