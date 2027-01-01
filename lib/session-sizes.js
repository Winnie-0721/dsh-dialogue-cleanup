import { getService } from "./host.js";

const SNAPSHOT_TTL_MS = 15_000;
const STAT_CONCURRENCY = 16;
export const SIZE_READ_TIMEOUT_MS = 1500;

function readBytes(snapshot) {
  const bytes = snapshot?.sizeBytes;
  return Number.isSafeInteger(bytes) && bytes >= 0 ? bytes : null;
}

// list() 一次返回全库元数据。单条缺字段时也允许走 stat()。
async function readBatch(persistence, byId, signal) {
  if (typeof persistence?.list !== "function") return;
  try {
    const snapshots = await persistence.list({ signal });
    if (signal.aborted || !Array.isArray(snapshots)) return;
    for (const snapshot of snapshots) {
      const id = snapshot?.header?.id;
      const bytes = readBytes(snapshot);
      if (typeof id === "string" && bytes !== null) byId.set(id, bytes);
    }
  } catch {
    // 部分后端仅支持 stat，不能让大小读取失败阻断会话列表。
  }
}

async function readStat(persistence, id, signal) {
  try {
    return readBytes(await persistence.stat(id, { signal }));
  } catch {
    return null;
  }
}

function createSnapshot(persistence, timeoutMs) {
  const controller = new AbortController();
  const { signal } = controller;
  const byId = new Map();
  const pending = new Map();
  const canStat = typeof persistence?.stat === "function";
  let batch;

  async function collect(rows, deadline) {
    batch ??= readBatch(persistence, byId, signal);
    await batch;
    if (signal.aborted) return;
    if (canStat) {
      // 多个视图并发打开时，每条未命中的日志只查一次。null 也缓存到本轮过期。
      const iterator = rows.values();
      async function worker() {
        for (const { sessionId: id } of iterator) {
          // 多个页面同时加载时，也共用这 16 个名额。
          if (signal.aborted) return;
          while (!byId.has(id) && !pending.has(id) && pending.size >= STAT_CONCURRENCY) {
            await Promise.race(pending.values());
            if (signal.aborted) return;
          }
          if (byId.has(id)) continue;
          // 连续立即完成的 stat 可能让定时器无法及时运行。
          if (performance.now() >= deadline) return controller.abort();
          if (!pending.has(id)) {
            pending.set(id, readStat(persistence, id, signal).then((bytes) => {
              if (!signal.aborted) byId.set(id, bytes);
              pending.delete(id);
            }));
          }
          await pending.get(id);
        }
      }
      await Promise.all(Array.from({ length: Math.min(STAT_CONCURRENCY, rows.length) }, worker));
    }
  }

  // list、等待并发名额和全部 stat 共用一次预算。即便后端忽略取消，也要让所有等待读取返回。
  async function read(rows) {
    const deadline = performance.now() + timeoutMs;
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let onAbort;
    const stopped = new Promise((resolve) => { onAbort = resolve; });
    signal.addEventListener("abort", onAbort, { once: true });
    try {
      await Promise.race([collect(rows, deadline), stopped]);
      const supported = canStat || byId.size > 0;
      return { byId, supported: signal.aborted && !supported ? null : supported, timedOut: signal.aborted };
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
    }
  }
  return { read, signal, expires: Date.now() + SNAPSHOT_TTL_MS };
}

export function createSizeReader(ctx, timeoutMs = SIZE_READ_TIMEOUT_MS) {
  let snapshot = null;
  function invalidate() {
    snapshot = null;
  }
  function read(rows) {
    if (!rows.length) return { byId: new Map(), supported: null };
    // 先发布新快照再等待 I/O。刷新、删除后旧请求只能写回自己的快照。
    if (!snapshot || snapshot.signal.aborted || Date.now() >= snapshot.expires) {
      snapshot = createSnapshot(getService(ctx, "sessionPersistence"), timeoutMs);
    }
    return snapshot.read(rows);
  }
  return { read, invalidate };
}

export function summarizeSizes(rows, sizes) {
  let measuredCount = 0;
  let knownTotalBytes = 0;
  if (sizes) {
    for (const { sizeBytes } of rows) {
      if (sizeBytes === null) continue;
      measuredCount++;
      knownTotalBytes += sizeBytes;
    }
  }
  return {
    requested: sizes !== null,
    supported: sizes?.supported ?? null,
    ...(sizes?.timedOut ? { timedOut: true } : {}),
    measuredCount,
    unknownCount: sizes ? rows.length - measuredCount : 0,
    knownTotalBytes,
  };
}
