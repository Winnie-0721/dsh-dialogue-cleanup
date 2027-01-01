/** 宿主服务访问、运行态探测与能力检测。 */

export function getService(ctx, name) {
  if (ctx === null || ctx === undefined) return undefined;
  if (typeof ctx.get === "function") {
    try {
      const value = ctx.get(name);
      if (value !== undefined) return value;
    } catch {
      /* 未注入 / 已卸载 —— 视为不可用 */
    }
  }
  // 兜底：某些测试替身或老版本可能只提供属性。属性访问包在 try 里，
  // 以免重现上面「未注入服务抛错」的问题。
  try {
    return ctx[name];
  } catch {
    return undefined;
  }
}

export async function fetchRunningSnapshot(sessionController, signal) {
  if (typeof sessionController?.list !== "function") {
    return { available: false, byId: new Map(), source: "agents.get(fallback)" };
  }
  try {
    const value = await sessionController.list({}, signal);
    const items = Array.isArray(value?.items) ? value.items : [];
    const byId = new Map();
    for (const item of items) {
      if (typeof item?.sessionId === "string") byId.set(item.sessionId, item);
    }
    return { available: true, byId, source: "sessionController.list" };
  } catch {
    return { available: false, byId: new Map(), source: "agents.get(fallback)" };
  }
}

/**
 * 从一份快照判定某个会话的运行状态（**纯函数**，无 IO）。
 *
 * @param {{available: boolean, byId: Map<string, object>, source: string}} snapshot
 * @param {any} agents
 * @param {string} sessionId
 * @returns {{available: boolean, running: boolean, hasAgent: boolean, source: string, blank?: boolean, updatedAt?: number|null}}
 */
export function judgeRunning(snapshot, agents, sessionId) {
  const hasAgent = typeof agents?.get === "function" ? agents.get(sessionId) !== undefined : false;

  if (snapshot !== null && snapshot.available === true) {
    const row = snapshot.byId.get(sessionId);
    if (row !== undefined) {
      return {
        available: true,
        running: row.running === true,
        hasAgent,
        source: snapshot.source,
        blank: row.blank === true,
        updatedAt: typeof row.updatedAt === "number" ? row.updatedAt : null,
      };
    }
    // 列表里没有它 —— 说明不是活动会话；但若仍有活动 agent，保守按占用处理。
    return { available: true, running: hasAgent, hasAgent, source: snapshot.source };
  }

  return { available: false, running: hasAgent, hasAgent, source: "agents.get(fallback)" };
}

/**
 * 「这个会话是否正在跑」的公开判定。
 *
 * 优先 `sessionController.list()` 的 `SessionSummary.running`（公开、权威）；
 * 退化时用 `agents.get(id) !== undefined`（有活动 agent ≈ 占用中）并标记为不可靠。
 *
 * @returns {Promise<{available: boolean, running: boolean, hasAgent: boolean, source: string}>}
 */
export async function inspectRunning(sessionController, agents, sessionId, signal) {
  const snapshot = await fetchRunningSnapshot(sessionController, signal);
  return judgeRunning(snapshot, agents, sessionId);
}

// 优先使用宿主公开的归档集合，其次借用已打开的 workspace 存储域。
// known=false 表示来源不可读，与确实没有归档的空集合区分。
export function readArchivedSessionIds(ctx) {
  const registry = getService(ctx, "workspaceRegistry");
  try {
    const archived = registry?.archivedSessionIds;
    const ids = Array.isArray(archived)
      ? archived
      : getService(ctx, "storageDomain")?.get?.("workspace")?.global?.get?.()?.archivedSessionIds;
    if (!Array.isArray(ids)) return { ids: new Set(), known: false };
    return { ids: new Set(ids.filter((id) => typeof id === "string" && id !== "")), known: true };
  } catch {
    return { ids: new Set(), known: false }; // 领域未打开 / 结构变化
  }
}

export function capabilities(ctx) {
  const sessionController = getService(ctx, "sessionController");
  const registry = getService(ctx, "workspaceRegistry");
  const officialDelete = typeof registry?.deleteSession === "function";
  return {
    officialDeleteSession: officialDelete,
    detachLive: officialDelete,
    detachLiveEntry: officialDelete,
    // 不再手工 rm 会话历史目录；只保留派生投影缓存补删。
    removeArtifacts: false,
    removeProjectionCache: true,
    listSessions: typeof sessionController?.list === "function" || typeof getService(ctx, "sessionQuery")?.listSessions === "function",
    titles: typeof getService(ctx, "sessionQuery")?.readTitleSnapshots === "function",
    archivedFilter: readArchivedSessionIds(ctx).known,
    runningProbe: typeof sessionController?.list === "function" ? "sessionController.list" : "agents.get",
    publicStopIdleAgent: false,
    // 官方删除协议内建 reserveDeletion 跨进程写锁预留。
    publicSessionLock: officialDelete,
    // 侧栏事件由官方 session/disposed 与 workspace/session-deleted 链路发出，插件不伪造。
  };
}
