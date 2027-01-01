/**
 * 会话清理核心服务（一个操作只实现一次，单条与批量删除共用 deleteSession）。
 *
 * 删除主链路统一走宿主官方协议 `workspaceRegistry.deleteSession(sessionId)`：
 * 由官方完成谱系保护、后端能力检查、子代理/侧边对话后代收集、`workspace/session-stop`
 * 停止代理与任务、`reserveDeletion` 跨进程写锁预留、先删后代再删根，以及注册表/归属清理。
 * 本插件不操作私有 live store、不手工 rm 会话历史目录、不伪造 api-session/removed 事件；
 * 仅在官方删除成功后补删投影缓存域中的缓存记录（优先用域表 `deleteMany`），并写审计日志。
 */

import { isValidSessionId, removeProjectionCache, alternateIdSpelling } from "./artifacts.js";
import { DEFAULTS } from "./config.js";
import { getService, fetchRunningSnapshot, judgeRunning, isSnapshotFresh, capabilities, readPinnedSessionIds } from "./host.js";
import { buildDeletionPreview, pinnedAncestors, PINNED_DESCENDANT_REASON } from "./preview.js";
import { createSessionList } from "./session-list.js";

export { getService, fetchRunningSnapshot, judgeRunning, isSnapshotFresh, inspectRunning, readArchivedSessionIds, readPinnedSessionIds } from "./host.js";
export { projectKey } from "./session-list.js";

/** 统一信封的失败构造。 */
function fail(code, message, hint) {
  const error = { code, message };
  if (hint !== undefined) error.hint = hint;
  return { ok: false, error };
}

/** 批量共享快照的最长保鲜期（毫秒）：长批次中途启动的会话必须重新探测，不能一直吃批前旧快照。 */
export const BATCH_SNAPSHOT_MAX_AGE_MS = 2000;

export function createService(ctx, config, audit) {
  const log = ctx?.logger;

  const { listSessions, invalidateTitle, invalidateListCache } = createSessionList(ctx, config);

  // 删除请求只在同一宿主实例内合并，不在请求之间保留运行态快照。
  const inFlight = new Map();
  const probeTtl = Number.isInteger(config.runningProbeTtlMs) ? Math.max(config.runningProbeTtlMs, 0) : DEFAULTS.runningProbeTtlMs;
  const freshRunningSnapshot = () => fetchRunningSnapshot(getService(ctx, "sessionController"));

  async function recordAudit(entry) {
    try {
      const receipt = await audit.record(entry);
      return {
        ok: receipt?.ok === true,
        path: receipt?.path ?? null,
        ...(receipt?.error ? { error: receipt.error } : {}),
      };
    } catch (error) {
      return { ok: false, path: null, error: String(error?.message ?? error) };
    }
  }

  // 已确认删除和幂等重删共用同一回执。审计失败不会撤销宿主已完成的操作。
  async function finishDeletion({ actor, sessionId, startedAt }, ids, cache) {
    const degradations = [...cache.degradations];
    const deleted = ids.length > 0;
    const value = {
      sessionId,
      deletedIds: ids,
      detached: deleted,
      detach: deleted ? "detached" : "absent",
      deletedCount: ids.length,
      cacheFiles: cache.count,
      cachePaths: cache.paths,
      skipped: cache.skipped,
      skippedDetails: cache.skippedDetails,
      failures: cache.failures,
      degradations,
      partial: degradations.length > 0,
      nothingDeleted: !deleted,
      deletionProtocol: "workspaceRegistry.deleteSession",
      tookMs: Date.now() - startedAt,
      complete: degradations.length === 0,
    };
    value.audit = await recordAudit({ actor, sessionId, result: { ok: true, ...value } });
    if (!value.audit.ok) {
      value.degradations = [...degradations, { step: "audit", reason: value.audit.error ?? "audit write failed" }];
      value.partial = true;
      value.complete = false;
    }
    return { ok: true, value };
  }

  async function handleDeleteError(error, context) {
    const { actor, sessionId } = context;
    const name = error?.name;
    const message = String(error?.message ?? error);
    if (name === "WorkspaceUnknownSessionError") {
      invalidateListCache();
      return finishDeletion(context, [], emptyCacheSummary());
    }

    let code = "delete-failed";
    let hint = "官方删除未完成，请查看宿主日志后重试。";
    if (name === "WorkspaceSessionDeleteOriginError") {
      code = "origin-refused";
      hint = "父会话仍在，子代理会话不能单独删除；请先删除父会话。";
    } else if (name === "WorkspaceSessionDeleteUnsupportedError") {
      code = "unsupported-backend";
      hint = "当前会话持久化后端不支持删除（如 SQLite 共享历史段）。";
    } else if (name === "WorkspaceSessionReleaseTimeoutError") {
      code = "release-timeout";
      hint = "等待会话停止超时，稍后重试。";
    } else if (name === "SessionAlreadyOwnedError" || name === "WorkspaceSessionOwnedError" || /already owned|SESSION_ALREADY_OWNED/i.test(message)) {
      code = "session-owned";
      hint = "另一个进程正持有该会话写锁，关闭后再重试。";
    }
    log?.warn?.(`dialogue-cleanup: official delete failed (${name || code}): ${message}`);
    await recordAudit({
      actor, sessionId, phase: "official-delete-failed",
      result: { ok: false, code, name, message },
    });
    return fail(code, message, hint);
  }

  // 删除保护只信任完整谱系。控制器摘要可能缺少已归档或未加载的子会话。
  async function readLineage() {
    try {
      const records = await getService(ctx, "sessionQuery")?.listSessions?.();
      if (!Array.isArray(records)) return null;
      const byId = new Map();
      for (const record of records) {
        const header = record?.header;
        if (typeof header?.id !== "string" || !header.id || byId.has(header.id)) return null;
        byId.set(header.id, header);
      }
      return byId;
    } catch {
      return null;
    }
  }

  async function performDeletion(context, options) {
    const { actor, sessionId } = context;
    const registry = getService(ctx, "workspaceRegistry");
    if (typeof registry?.deleteSession !== "function") {
      return fail(
        "cleanup-unavailable",
        "当前宿主不支持官方会话删除协议（缺少 workspaceRegistry.deleteSession）",
        "需要 DeepSeek Harness >=0.4.0-0；请升级宿主后重试。",
      );
    }

    const reuseBatch = probeTtl > 0 && options.runningSnapshot !== undefined;
    const snapshot = reuseBatch ? options.runningSnapshot : await freshRunningSnapshot();
    let probe = judgeRunning(snapshot, getService(ctx, "agents"), sessionId);
    // 长批次里批前快照超过保鲜期（或状态不可知）时重新探测一次，不用过时 idle 结论放行。
    if (config.requireIdleSession !== false && reuseBatch && !probe.running && !isSnapshotFresh(snapshot, BATCH_SNAPSHOT_MAX_AGE_MS)) {
      probe = judgeRunning(await freshRunningSnapshot(), getService(ctx, "agents"), sessionId);
    }
    if (config.requireIdleSession !== false && (probe.running || probe.unknown === true)) {
      const unknown = probe.unknown === true;
      await recordAudit({
        actor, sessionId, phase: unknown ? "refused-unknown" : "refused", reason: probe.source,
        result: { ok: false, code: "refused" },
      });
      return unknown
        ? fail("probe-unavailable", "无法确认会话运行状态，已保守拒绝删除", "会话列表与 agents 状态均不可读；请稍后重试，或显式关闭 requireIdleSession 交由官方释放协议处理。")
        : fail("refused", "会话正在运行，请先停止再删除", "在会话里停止当前回复，或关闭该会话，然后重试删除。");
    }

    // 运行态探测后再取置顶集合。没有置顶项时避免全库查询，有置顶项时逐根实时复检。
    if (config.protectPinned !== false) {
      let pinned = readPinnedSessionIds(ctx);
      let lineage = null;
      if (pinned.known && pinned.ids.size && !pinned.ids.has(sessionId)) {
        lineage = await readLineage();
        pinned = readPinnedSessionIds(ctx);
      }
      if (pinned.ids.has(sessionId)) {
        await recordAudit({ actor, sessionId, phase: "refused-pinned", result: { ok: false, code: "pinned" } });
        return fail("pinned", "会话已置顶，受保护不可删除", "请先在侧栏取消置顶，再重新选择删除。");
      }
      const protectedParents = pinnedAncestors(lineage, pinned);
      if (protectedParents === null) {
        await recordAudit({ actor, sessionId, phase: "refused-pinned-unknown", result: { ok: false, code: "pinned-unavailable" } });
        return fail("pinned-unavailable", "无法确认置顶状态或级联范围，已保守拒绝删除", "请刷新会话列表后重试。");
      }
      if (protectedParents.has(sessionId)) {
        await recordAudit({ actor, sessionId, phase: "refused-pinned-descendant", result: { ok: false, code: "pinned" } });
        return fail("pinned", PINNED_DESCENDANT_REASON);
      }
    }

    invalidateTitle(sessionId);
    const alt = alternateIdSpelling(sessionId);
    if (alt !== null) invalidateTitle(alt);

    let deletedIds;
    try {
      deletedIds = await registry.deleteSession(sessionId);
    } catch (error) {
      return handleDeleteError(error, context);
    }

    // 失效范围包含级联后代，但只有目标 id 也在回执里才算删除成功。
    const ids = Array.isArray(deletedIds) ? deletedIds : [];
    for (const id of ids) invalidateTitle(id);
    if (ids.length > 0) invalidateListCache();
    if (!ids.includes(sessionId)) {
      await recordAudit({
        actor, sessionId, phase: "official-delete-incomplete",
        result: { ok: false, code: "delete-failed", deletedIds: ids },
      });
      return fail("delete-failed", "官方删除未确认目标会话已消失", "宿主返回的结果不含该会话，请检查持久化后端与写锁占用后重试。");
    }

    const cache = options.skipCacheCleanup ? emptyCacheSummary() : await cleanupDeletedProjectionCaches(ids);
    return finishDeletion(context, ids, cache);
  }

  /** @param {{runningSnapshot?: object, skipCacheCleanup?: boolean}} [options] */
  async function deleteSession(sessionId, actor = { kind: "unknown" }, options = {}) {
    if (!isValidSessionId(sessionId)) {
      return fail("bad-request", "会话 id 不合法", "只接受字母、数字与连字符，长度 1–128，且以字母或数字开头。");
    }
    if (inFlight.has(sessionId)) return inFlight.get(sessionId);

    const context = { sessionId, actor, startedAt: Date.now() };
    const task = performDeletion(context, options).catch(async (error) => {
      const message = String(error?.message ?? error);
      log?.warn?.(`dialogue-cleanup: delete failed: ${message}`);
      await recordAudit({ actor, sessionId, result: { ok: false, code: "internal", message } });
      return fail("internal", message, "查看宿主日志里 dialogue-cleanup 的记录，然后重试。");
    });
    inFlight.set(sessionId, task);
    try {
      return await task;
    } finally {
      inFlight.delete(sessionId);
    }
  }

  // 只有确认替代拼写不属于其它会话时才允许补删，文件和域表使用同一个判断。
  async function getKnownSessionProbe() {
    const query = getService(ctx, "sessionQuery");
    if (typeof query?.listSessions !== "function") return null;
    const persisted = new Set();
    try {
      const records = await query.listSessions();
      if (!Array.isArray(records)) return null;
      for (const record of records) {
        if (typeof record?.header?.id === "string") persisted.add(record.header.id);
      }
    } catch {
      return null;
    }

    const agents = getService(ctx, "agents");
    return (id) => {
      if (persisted.has(id)) return true;
      try {
        return agents?.get?.(id) !== undefined;
      } catch {
        return true; // 无法排除活跃会话，保留这条缓存。
      }
    };
  }

  function projectionTable() {
    try {
      const domain = getService(ctx, "storageDomain")?.get?.("session_projcache");
      const table = domain?.table?.("sessions");
      return typeof table?.deleteMany === "function" ? table : null;
    } catch {
      return null;
    }
  }

  async function cleanTable(table, ids, summary) {
    const keys = new Set(ids);
    if (config.matchAlternateIdSpelling && typeof table.get === "function") {
      const candidates = [];
      for (const id of ids) {
        const alt = alternateIdSpelling(id);
        if (alt === null || keys.has(alt)) continue;
        try {
          if (table.get(alt) !== undefined) candidates.push(alt);
        } catch {
          // 未确认存在的替代拼写不进入删除集合。
        }
      }
      // 只有域表里存在歧义键时才读取全量语料。
      if (candidates.length) {
        const known = await getKnownSessionProbe();
        if (known) {
          for (const id of candidates) if (!known(id)) keys.add(id);
        }
      }
    }

    const allKeys = [...keys];
    const chunkSize = 100;
    for (let i = 0; i < allKeys.length; i += chunkSize) {
      const chunk = allKeys.slice(i, i + chunkSize);
      try {
        summary.count += Number(await table.deleteMany(chunk)) || 0;
      } catch (error) {
        const reason = String(error?.message ?? error);
        summary.failures.push(...chunk.map((key) => `${key} :: ${reason}`));
        summary.degradations.push({ step: "projectionCache", reason });
      }
    }
  }

  async function cleanFiles(ids, summary) {
    const matchAlternateIdSpelling = config.matchAlternateIdSpelling === true;
    const isKnownSession = matchAlternateIdSpelling ? await getKnownSessionProbe() : null;
    for (const id of ids) {
      const result = await removeProjectionCache(id, { matchAlternateIdSpelling, isKnownSession });
      summary.count += result.count;
      summary.paths.push(...result.paths);
      summary.skipped.push(...result.skipped);
      summary.skippedDetails.push(...result.skippedDetails);
      summary.failures.push(...result.failures);
      if (result.error) {
        summary.degradations.push({ step: "projectionCache", reason: result.error, failures: result.failures });
      }
    }
  }

  function emptyCacheSummary() {
    return { count: 0, paths: [], skipped: [], skippedDetails: [], failures: [], error: null, degradations: [] };
  }

  async function cleanupDeletedProjectionCaches(deletedIds) {
    const summary = emptyCacheSummary();
    if (!config.removeProjectionCache || !Array.isArray(deletedIds)) return summary;
    const ids = [...new Set(deletedIds.filter(isValidSessionId))];
    if (!ids.length) return summary;
    try {
      const table = projectionTable();
      if (table) await cleanTable(table, ids, summary);
      else await cleanFiles(ids, summary);
    } catch (error) {
      // 宿主已确认删除，后续清理异常只能作为降级上报。
      const reason = String(error?.message ?? error);
      summary.failures.push(reason);
      summary.degradations.push({ step: "projectionCache", reason });
    }
    if (summary.failures.length) summary.error = summary.failures.join("; ");
    return summary;
  }

  /**
   * CLEAN-03 只读级联影响预览：不写审计、不调官方 deleteSession。
   * 语料来源优先 sessionQuery.listSessions()（含完整 header.origin / parentSession），
   * 不可用时退回 sessionController.list() 的摘要字段。
   */
  async function previewSession(request = {}) {
    const sessionController = getService(ctx, "sessionController");
    const lineage = await readLineage();
    const corpusReady = lineage !== null;
    const byId = lineage ?? new Map();
    const items = typeof sessionController?.list === "function"
      ? (await sessionController.list({}, undefined))?.items
      : null;
    const pinned = readPinnedSessionIds(ctx);
    // 在摘要补齐展示字段前核实保护范围，避免摘要掩盖缺失的中间节点。
    const protectedParents = config.protectPinned !== false ? pinnedAncestors(lineage, pinned) : null;
    const runningIds = new Set();
    if (Array.isArray(items)) {
      for (const item of items) {
        if (typeof item?.sessionId !== "string") continue;
        if (item.running === true) runningIds.add(item.sessionId);
        if (!byId.has(item.sessionId)) {
          byId.set(item.sessionId, { id: item.sessionId, origin: item.origin, parentSession: item.parentSessionId });
        }
      }
    }

    const preview = buildDeletionPreview({
      sessionIds: request.sessionIds,
      byId,
      pinned,
      protectedParents,
      runningIds,
      protectPinned: config.protectPinned !== false,
      requireIdle: config.requireIdleSession !== false,
    });
    return {
      ok: true,
      value: {
        ...preview,
        corpusReady,
        pinnedProtection: config.protectPinned !== false,
        estimatedDescendants: preview.descendantCount,
      },
    };
  }

  return {
    deleteSession,
    listSessions,
    previewSession,
    cleanupDeletedProjectionCaches,
    capabilities: () => capabilities(ctx),
    freshRunningSnapshotForBatch: freshRunningSnapshot,
    probeTtlMs: probeTtl,
  };
}
