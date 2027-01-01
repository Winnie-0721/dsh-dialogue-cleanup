/** 批量删除只负责编排和汇总。每条会话仍由 service.deleteSession 判定并删除。 */

const REFUSED = new Set(["refused", "origin-refused", "release-timeout", "session-owned", "pinned", "pinned-unavailable"]);
const BLOCKED = new Set(["bad-request", "unsupported-backend", "not-found"]);
// pinned / pinned-unavailable 不通过重删解决：用户需先取消置顶或等宿主状态可读。
const NON_RETRYABLE = new Set([...BLOCKED, "cleanup-unavailable", "origin-refused", "pinned", "pinned-unavailable"]);

function toOutcome(sessionId, result) {
  if (!result.ok) {
    const { error } = result;
    const code = error.code;
    return {
      sessionId,
      ok: false,
      outcome: REFUSED.has(code) ? "refused" : BLOCKED.has(code) ? "blocked" : "failed",
      retryable: !NON_RETRYABLE.has(code),
      error,
    };
  }

  const { value } = result;
  return {
    sessionId,
    ok: true,
    outcome: value.nothingDeleted ? "noop" : "deleted",
    degraded: value.partial,
    complete: value.complete,
    retryable: !value.nothingDeleted && value.partial,
    value,
  };
}

function summarize(requested, outcomes, deletedCount, cache) {
  const degradations = [];
  const retry = [];
  let ok = 0;
  let complete = 0;
  let degraded = 0;
  let noop = 0;

  // 缓存清理发生在逐条删除之后。先确定最终状态，再计算所有汇总字段。
  for (const row of outcomes) {
    if (row.ok) {
      ok += 1;
      if (row.outcome === "noop") noop += 1;
      for (const detail of row.value.degradations) {
        degradations.push({ sessionId: row.sessionId, ...detail });
      }
      if (row.outcome === "deleted" && cache.degradations.length > 0) {
        row.complete = false;
        row.degraded = true;
        row.retryable = false; // 重删已消失的会话无法修复缓存。
        row.value = { ...row.value, complete: false, partial: true };
      }
      if (row.complete) complete += 1;
      if (row.degraded) degraded += 1;
    }
    if (row.retryable) retry.push(row.sessionId);
  }
  // 批级错误只记录一次，避免把整批错误文本复制到每个会话。
  for (const { step, reason } of cache.degradations) {
    degradations.push({ step, reason, batch: true });
  }

  const total = outcomes.length;
  return {
    deletedCount,
    cacheFiles: cache.count,
    requested,
    duplicates: requested - total,
    total,
    ok,
    fail: total - ok,
    partial: degraded,
    complete,
    degraded,
    noop,
    allComplete: total > 0 && complete === total && noop === 0,
    degradations,
    retry,
    outcomes,
  };
}

export async function deleteBatch(service, batch, actor) {
  // 严格模式由每条删除自行探测。其它模式仅在本批次内共享新快照。
  const runningSnapshot = service.probeTtlMs === 0 ? undefined : await service.freshRunningSnapshotForBatch();
  const seen = new Set();
  const deleted = new Set();
  const outcomes = [];

  for (const sessionId of batch) {
    // 仅对字符串去重，非法类型逐项交给删除服务返回 bad-request。
    if (typeof sessionId === "string") {
      if (seen.has(sessionId)) continue;
      seen.add(sessionId);
    }
    const result = await service.deleteSession(sessionId, actor, { runningSnapshot, skipCacheCleanup: true });
    if (result.ok) {
      for (const id of result.value.deletedIds) deleted.add(id);
    }
    outcomes.push(toOutcome(sessionId, result));
  }

  const cache = deleted.size > 0
    ? await service.cleanupDeletedProjectionCaches([...deleted])
    : { count: 0, degradations: [] };
  return summarize(batch.length, outcomes, deleted.size, cache);
}
