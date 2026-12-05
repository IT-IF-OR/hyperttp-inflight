/* oxlint-disable unicorn/no-new-array -- Preallocate sparse fixture pools outside measurement. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { withInflight } from "../dist/plugin.js";

const integer = (name, fallback) => {
  const value = Number(process.env[name]);
  return Number.isSafeInteger(value) && value > 0 ? value : fallback;
};
const count = integer("BENCH_ITERATIONS", 10000);
const rounds = integer("BENCH_ROUNDS", 3);
const batches = integer("BENCH_BATCHES", 9);
const cases = [
  "control/loop",
  "control/clone",
  "control/promise-clone",
  "register/no-headers",
  "register/empty-headers",
  "register/filled-headers",
  "register/identity",
  "register/legacy",
  "follower/no-signal",
  "follower/signal",
  "follower/next-no-signal",
  "follower/next-signal",

  "settle/no-follower",
  "settle/follower",
  "settle/signal-follower",
  "cycle/primary",
  "cycle/pair",
];
const response = Object.freeze({
  protocol: "rest",
  ok: true,
  status: 200,
  headers: Object.freeze({ "content-type": "application/json" }),
  data: { value: 1 },
});
const outcome = Object.freeze({ ok: true, response });
const clone = (value) => ({ ...value, headers: { ...value.headers } });
let sink;

// Every stage gets a fresh pool. Preparation and cleanup are outside measurement.
function fixture(name, n) {
  const plugin = withInflight({
    allowAbortSignal: true,
    ...(name === "register/identity" ? { keyExtractor: (request) => request.input.url } : {}),
  });
  const requests = new Array(n);
  const contexts = new Array(n);
  const callbacks = new Array(n);
  const results = new Array(n);
  const seededResults = [];
  const subsequent = name.startsWith("follower/next-");
  const controllers =
    name.includes("signal") && !name.includes("no-signal") ? new Array(n) : undefined;
  const followerRequests = new Array(n);
  const stage = name.split("/")[0];
  const legacy = name === "register/legacy";
  const follower =
    stage === "follower" ||
    name === "settle/follower" ||
    name === "settle/signal-follower" ||
    name === "cycle/pair";
  for (let i = 0; i < n; i++) {
    const input = { method: "GET", url: `/bench/${i}` };
    if (name === "register/empty-headers") input.headers = {};
    if (name === "register/filled-headers") input.headers = { accept: "application/json" };
    requests[i] = { protocol: "rest", input };
    contexts[i] = {
      state: name === "register/identity" ? { "@hyperttp/auth.identity": "user:one" } : {},
      meta: {},
      onSettled: (callback) => {
        callbacks[i] = callback;
      },
    };
    if (controllers) controllers[i] = new AbortController();
    followerRequests[i] = controllers
      ? { ...requests[i], signal: controllers[i].signal }
      : requests[i];
    if (stage === "follower" || stage === "settle") {
      assert.equal(plugin.onRequest(requests[i], undefined, contexts[i]), undefined);
    }
    if (subsequent) {
      const waiting = plugin.onRequest(requests[i]);
      assert.ok(waiting instanceof Promise);
      seededResults.push(waiting);
    }
    if (stage === "settle" && follower) {
      results[i] = plugin.onRequest(followerRequests[i]);
      assert.ok(results[i] instanceof Promise);
    }
  }
  const finish = (i) => (legacy ? plugin.onResponse(response, requests[i]) : callbacks[i](outcome));
  function run() {
    for (let i = 0; i < n; i++) {
      if (name === "control/loop") sink = response;
      else if (name === "control/clone") results[i] = clone(response);
      else if (name === "control/promise-clone") results[i] = Promise.resolve(response).then(clone);
      else if (stage === "register") {
        results[i] = plugin.onRequest(requests[i], undefined, legacy ? undefined : contexts[i]);
      } else if (stage === "follower") {
        results[i] = plugin.onRequest(followerRequests[i]);
      } else if (stage === "settle") finish(i);
      else {
        plugin.onRequest(requests[i], undefined, contexts[i]);
        if (follower) results[i] = plugin.onRequest(requests[i]);
        finish(i);
      }
    }
    // Include promise reactions and cloning in completed settlement/cycle controls,
    // but not in follower attachment (its primary is still pending).
    if (
      (stage === "settle" && follower) ||
      name === "cycle/pair" ||
      name === "control/promise-clone"
    )
      return Promise.resolve();
  }
  async function cleanup() {
    if (stage === "register" || stage === "follower") {
      for (let i = 0; i < n; i++) finish(i);
    }
    if (follower || name === "control/promise-clone") {
      for (const result of results) {
        const value = await result;
        assert.notEqual(value, response);
        assert.notEqual(value.headers, response.headers);
        assert.equal(value.data, response.data);
      }
    } else if (stage === "register") {
      for (const result of results) assert.equal(result, undefined);
    } else if (name === "control/clone") {
      assert.deepEqual(results[0], response);
    }

    for (const waiting of seededResults) {
      const value = await waiting;
      assert.notEqual(value, response);
      assert.notEqual(value.headers, response.headers);
      assert.equal(value.data, response.data);
    }
    // Settlement must release the key, not merely resolve its followers.
    if (!name.startsWith("control/")) {
      assert.equal(
        plugin.onRequest(requests[0], undefined, legacy ? undefined : contexts[0]),
        undefined,
      );
      finish(0);
    }
    if (name === "control/loop") assert.equal(sink, response);
    sink = results[n - 1];
  }
  return { run, cleanup };
}

const median = (values) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
async function worker(name) {
  for (let i = 0; i < 3; i++) {
    const warm = fixture(name, count);
    await warm.run();
    await warm.cleanup();
  }
  const latencies = [];
  for (let i = 0; i < batches; i++) {
    const spec = fixture(name, count);
    const start = performance.now();
    const pending = spec.run();
    if (pending) await pending;
    latencies.push(((performance.now() - start) * 1000) / count);
    await spec.cleanup();
  }
  let allocation;
  if (!process.versions.bun && !globalThis.Deno) {
    const { measureAllocations } = await import("./allocations.mjs");
    const spec = fixture(name, count);
    const synchronous = ![
      "settle/follower",
      "settle/signal-follower",
      "cycle/pair",
      "control/promise-clone",
    ].includes(name);
    allocation = await measureAllocations(spec.run, 1, { synchronous });
    await spec.cleanup();
  }
  return {
    name,
    us: median(latencies),
    bytes: allocation ? allocation.sampledBytes / count : null,
    sites: allocation?.topSites.slice(0, 5).map((site) => ({
      site: `${site.functionName} (${site.url}:${site.line})`,
      bytes: site.sampledBytes / count,
    })),
  };
}

if (process.argv[2] === "--case") {
  console.log(JSON.stringify(await worker(process.argv[3])));
} else {
  const filter = new RegExp(process.env.BENCH_FILTER ?? ".");
  const rows = [];
  const runtime = globalThis.Deno
    ? `Deno ${Deno.version.deno}`
    : process.versions.bun
      ? `Bun ${process.versions.bun}`
      : `Node ${process.version}`;
  console.log(
    `${runtime}; ${count} operations/batch; ${batches} batches; ${rounds} fresh-process rounds`,
  );
  for (const name of cases.filter((value) => filter.test(value))) {
    const samples = [];
    for (let i = 0; i < rounds; i++) {
      const args = globalThis.Deno ? ["run", "-A"] : [];
      const child = spawnSync(
        process.execPath,
        [...args, fileURLToPath(import.meta.url), "--case", name],
        {
          encoding: "utf8",
          env: process.env,
          timeout: 120000,
        },
      );
      if (child.status !== 0)
        throw new Error(`${name}: ${child.stderr || child.error || child.stdout}`);
      samples.push(JSON.parse(child.stdout.trim()));
    }
    const us = median(samples.map((sample) => sample.us));
    const bytes = samples[0].bytes === null ? null : median(samples.map((sample) => sample.bytes));
    rows.push({
      stage: name,
      "batch p50 µs/op": us.toFixed(3),
      "ops/s": Math.round(1e6 / us),
      "sampled B/op": bytes?.toFixed(1) ?? "n/a",
    });
    if (process.env.BENCH_SITES === "1") {
      console.log(name, samples.find((sample) => sample.bytes === bytes)?.sites);
    }
  }
  console.table(rows);
}
