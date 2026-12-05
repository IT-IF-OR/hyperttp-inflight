# Internal inflight benchmark

Build first, then run the stage benchmark against the published JavaScript shape:

```sh
bun run bench
BENCH_SITES=1 node benchmark/stages.bench.mjs
BENCH_FILTER='register/|follower/' node benchmark/stages.bench.mjs
bun benchmark/stages.bench.mjs
deno run -A benchmark/stages.bench.mjs
```

No core, transport, network, or `Promise.all` is involved. Production code is not
instrumented or replaced. The benchmark exercises public plugin hooks directly.

## Stages

- `control/loop`: loop and result-sink overhead.
- `control/clone`: shallow response and headers copies, matching the follower copy shape.
- `control/promise-clone`: resolved Promise plus `.then(clone)`, including its reaction.
- `register/*`: primary registration only. Missing, empty, and filled headers,
  a shared non-anonymous identity with a custom key, and legacy context-free hooks.
- `follower/*`: first follower attachment to an already registered primary,
  without or with a distinct live AbortSignal. `follower/next-*` attaches another
  follower after one signal-free follower has already created the shared Promise
  outside measurement. Does not include settlement or cloning.
- `settle/*`: settlement of already registered primaries, without followers or with
  one follower. Includes Promise reactions and response cloning where applicable.
- `cycle/primary`: primary registration and final settlement.
- `cycle/pair`: primary registration, first follower attachment, final settlement,
  Promise reaction, and follower clone. One operation means one complete pair.

Requests, URLs, contexts, callbacks that capture settlement listeners, result
arrays, and AbortControllers are prepared outside measurement. Each fixture uses
one plugin and 10,000 distinct URLs by default. Registration stages grow the active
map; cycle stages insert/delete each flight immediately. Consequently their map
capacity, GC, and JIT conditions differ: **stage figures are not additive**.
Follower contexts are omitted; the benchmark does not measure core
`acceptFinalResponse` handling. Metadata containers are prebuilt empty objects.
Cleanup verifies clones and key release outside measurement. Signal cases test
successful completion, not abort delivery.

## Measurements

Each case runs in three fresh-process rounds. Each round warms up three batches,
then measures nine batches. The reported `batch p50 µs/op` is the median batch
elapsed time divided by batch size, followed by the median across rounds. It is
**not the p50 latency of individual requests**. `ops/s` is the reciprocal of that
batched latency, not a separate sustained-throughput measurement. Completion
stages drain their Promise reactions inside the timed region.

Node additionally runs a separate V8 allocation-sampling pass, with a 1024-byte
sampling interval and collected-object sampling enabled. `sampled B/op` is a
statistical average, not retained heap, exact bytes, or a per-request percentile.
Setup and cleanup are outside profiling. Minor profiler harness overhead remains;
use the control cases to assess it. Bun and Deno report `n/a` for allocations.
`BENCH_SITES=1` prints the five largest self-allocation sites from the round with
median total sampled bytes. Built output is minified, so some sites share a line.
Allocation attribution is not a CPU profile.

| Variable           | Default | Meaning                                  |
| ------------------ | ------: | ---------------------------------------- |
| `BENCH_ITERATIONS` |   10000 | Operations per batch and allocation pass |
| `BENCH_ROUNDS`     |       3 | Fresh-process rounds per case            |
| `BENCH_BATCHES`    |       9 | Timed batches after warmup               |
| `BENCH_FILTER`     |     `.` | Regular expression selecting stages      |
| `BENCH_SITES`      |   unset | Set to `1` for allocation sites          |

Repeat without competing workloads. These minimal-hook results cannot be
subtracted directly from the core integration benchmark to attribute all remaining
bytes to the core: fixture shape, concurrency, lifecycle, and harness differ.

## Baseline run (before header and signal optimizations)

Node v26.13.1, three rounds, 10,000 operations per batch, nine timed batches
(2026-12-03). These are observations, not performance guarantees.

| Stage                        | Batch p50 µs/op | Sampled B/op |
| ---------------------------- | --------------: | -----------: |
| Clone control                |           0.042 |         94.2 |
| Promise + clone control      |           0.198 |        240.6 |
| Register, no headers         |           0.554 |        336.5 |
| Register, empty headers      |           0.618 |        369.3 |
| Register, filled headers     |           1.878 |       1469.7 |
| Attach follower, no signal   |           0.176 |        487.4 |
| Attach follower, live signal |           1.050 |       1713.3 |
| Settle, no follower          |           0.201 |         72.5 |
| Settle, one follower         |           0.416 |        167.9 |
| Settle, signal follower      |           0.952 |        320.6 |
| Complete primary cycle       |           0.608 |        340.1 |
| Complete pair cycle          |           0.928 |        941.3 |

At baseline, the largest measured optional costs were native header normalization
for populated records and AbortSignal listener/Promise machinery. The signal-free follower
still allocates its shared Promise, resolving functions, chained Promise, and
clone callback. Clone-only cost is much smaller. Allocation attributed to `delete`
reflects runtime collection bookkeeping and must not be interpreted as a JavaScript
object allocated explicitly at each source-level deletion.

## Optimized targeted run

Node v26.13.1, the same three-round configuration (2026-12-03), after direct
validation of plain string-valued header records and the signal-listener changes:

| Stage                        | Baseline µs/op | Updated µs/op | Baseline B/op | Updated B/op |
| ---------------------------- | -------------: | ------------: | ------------: | -----------: |
| Register, filled headers     |          1.878 |         0.971 |        1469.7 |        861.1 |
| Attach follower, live signal |          1.050 |         1.001 |        1713.3 |       1360.2 |
| Settle, signal follower      |          0.952 |         0.752 |         320.6 |        319.3 |
| Complete pair cycle          |          0.928 |         1.061 |         941.3 |        933.3 |

Plain-record registration used about 41% fewer sampled bytes and took about 48%
less time in this run. Signal attachment used about 21% fewer sampled bytes;
its timing varied substantially between runs, so no stable speedup is claimed.
The signal-free complete pair cycle did not improve in this comparison: it does
not exercise either populated headers or a signal. These historical measurements
are not an interleaved A/B experiment and do not establish a cycle-time regression
or improvement.

The updated populated-header profile attributes most sampled bytes to registration,
Map insertion, and property descriptors rather than native `Headers` construction.
Signal attachment still pays for Promise reactions and runtime EventTarget listener
machinery. Nonstandard header inputs continue to use native validation.

## First versus subsequent followers

A follow-up refactor passes the entry and lifecycle context directly to the
response-copy helper instead of creating a separate clone callback for signal
followers. Node v26.13.1, three fresh-process rounds per case:

| Stage                          | Before µs/op | After µs/op | Before B/op | After B/op |
| ------------------------------ | -----------: | ----------: | ----------: | ---------: |
| First follower, no signal      |        0.167 |       0.143 |       485.4 |      467.3 |
| First follower, live signal    |        1.071 |       1.073 |      1379.8 |     1299.8 |
| Subsequent follower, no signal |        0.138 |       0.135 |       297.5 |      278.3 |
| Subsequent follower, signal    |        0.503 |       0.385 |      1177.5 |     1098.1 |

A separate post-change run measured 1309.5 and 1105.9 B/op for first and
subsequent signal followers. Allocation reduction was repeatable; first-signal
attachment latency did not improve consistently. The difference between first
and subsequent attachment is consistent with the lazy shared Promise cost, but
is not an exact isolated measurement of that Promise's allocation.

Post-change batch timings (µs/op), without cross-runtime allocation estimates:

| Stage                          | Bun 1.4.5 | Deno 2.9.8 |
| ------------------------------ | --------: | ---------: |
| First follower, no signal      |     0.183 |      0.161 |
| First follower, live signal    |     0.590 |      1.229 |
| Subsequent follower, no signal |     0.183 |      0.151 |
| Subsequent follower, signal    |     0.631 |      0.405 |

These are sequential measurements, not interleaved A/B trials. Subsequent
followers are not universally faster across runtimes.

