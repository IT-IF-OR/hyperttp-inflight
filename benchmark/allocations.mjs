import { Session } from "node:inspector";
import { writeFile } from "node:fs/promises";

function post(session, method, params = {}) {
  return new Promise((resolve, reject) => {
    session.post(method, params, (error, result) => {
      if (error) reject(error);
      else resolve(result);
    });
  });
}

function summarizeProfile(root, limit = 20) {
  const sites = new Map();
  const pending = [root];
  let sampledBytes = 0;

  while (pending.length > 0) {
    const node = pending.pop();
    if (!node) continue;

    const size = typeof node.selfSize === "number" && node.selfSize > 0 ? node.selfSize : 0;

    if (size > 0) {
      sampledBytes += size;

      const frame = node.callFrame ?? {};
      const functionName = frame.functionName || "(anonymous)";
      const url = frame.url || "";
      const line = typeof frame.lineNumber === "number" ? frame.lineNumber + 1 : 0;

      const key = `${url}:${line}:${functionName}`;
      const existing = sites.get(key);

      if (existing) {
        existing.sampledBytes += size;
      } else {
        sites.set(key, {
          functionName,
          url,
          line,
          sampledBytes: size,
        });
      }
    }

    if (node.children) {
      for (const child of node.children) {
        pending.push(child);
      }
    }
  }

  const topSites = [...sites.values()]
    .sort((a, b) => b.sampledBytes - a.sampledBytes)
    .slice(0, limit);

  return { sampledBytes, topSites };
}

export async function measureAllocations(
  operation,
  iterations,
  { synchronous = false, profilePath } = {},
) {
  const session = new Session();
  session.connect();

  try {
    await post(session, "HeapProfiler.enable");
    await post(session, "HeapProfiler.startSampling", {
      samplingInterval: 1024,
      includeObjectsCollectedByMajorGC: true,
      includeObjectsCollectedByMinorGC: true,
    });

    if (synchronous) {
      for (let i = 0; i < iterations; i++) {
        operation();
      }
    } else {
      for (let i = 0; i < iterations; i++) {
        await operation();
      }
    }

    const result = await post(session, "HeapProfiler.stopSampling");
    const summary = summarizeProfile(result.profile.head);
    // Persist after sampling stops so profile I/O is not counted in B/op.
    if (profilePath) await writeFile(profilePath, JSON.stringify(result.profile));

    return {
      mode: "v8-sampling",
      iterations,
      sampledBytes: summary.sampledBytes,
      bytesPerOperation: summary.sampledBytes / iterations,
      topSites: summary.topSites,
    };
  } finally {
    try {
      await post(session, "HeapProfiler.disable");
    } catch {
      // Profiler may already be detached.
    }

    session.disconnect();
  }
}
