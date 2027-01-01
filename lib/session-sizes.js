import { getService } from "./host.js";

const SNAPSHOT_TTL_MS = 15_000;
const STAT_CONCURRENCY = 16;

function readBytes(snapshot) {
  const bytes = snapshot?.sizeBytes;
  return Number.isSafeInteger(bytes) && bytes >= 0 ? bytes : null;
}

// list() 一次返回全库元数据。单条缺字段时也允许走 stat()。
async function readBatch(persistence) {
  const byId = new Map();
  if (typeof persistence?.list !== "function") return byId;
  try {
    const snapshots = await persistence.list();
    if (!Array.isArray(snapshots)) return byId;
    for (const snapshot of snapshots) {
      const id = snapshot?.header?.id;
      const bytes = readBytes(snapshot);
      if (typeof id === "string" && bytes !== null) byId.set(id, bytes);
    }
  } catch {
    // 部分后端仅支持 stat，不能让大小读取失败阻断会话列表。
  }
  return byId;
}

async function readStat(persistence, id) {
  try {
    return readBytes(await persistence.stat(id));
  } catch {
    return null;
  }
}

function createSnapshot(persistence) {
  const batch = readBatch(persistence);
  const pending = new Map();
  const canStat = typeof persistence?.stat === "function";

  async function read(rows) {
    const byId = await batch;
    if (canStat) {
      // 多个视图并发打开时，每条未命中的日志只查一次。null 也缓存到本轮过期。
      const iterator = rows.values();
      async function worker() {
        for (const { sessionId: id } of iterator) {
          // 多个页面同时加载时，也共用这 16 个名额。
          while (!byId.has(id) && !pending.has(id) && pending.size >= STAT_CONCURRENCY) {
            await Promise.race(pending.values());
          }
          if (byId.has(id)) continue;
          if (!pending.has(id)) {
            pending.set(id, readStat(persistence, id).then((bytes) => {
              byId.set(id, bytes);
              pending.delete(id);
            }));
          }
          await pending.get(id);
        }
      }
      await Promise.all(Array.from({ length: Math.min(STAT_CONCURRENCY, rows.length) }, worker));
    }
    return { byId, supported: canStat || byId.size > 0 };
  }
  return { read, expires: Date.now() + SNAPSHOT_TTL_MS };
}

export function createSizeReader(ctx) {
  let snapshot = null;
  function invalidate() {
    snapshot = null;
  }
  function read(rows) {
    if (!rows.length) return { byId: new Map(), supported: null };
    // 先发布新快照再等待 I/O。刷新、删除后旧请求只能写回自己的快照。
    if (!snapshot || Date.now() >= snapshot.expires) {
      snapshot = createSnapshot(getService(ctx, "sessionPersistence"));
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
    measuredCount,
    unknownCount: sizes ? rows.length - measuredCount : 0,
    knownTotalBytes,
  };
}
