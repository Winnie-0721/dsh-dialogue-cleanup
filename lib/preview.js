/**
 * CLEAN-03 删除级联影响预览（纯函数，不读写会话、不写审计、不调用官方删除）。
 *
 * 谱系规则严格对齐宿主 @deepseek-ai/dsh-workspace 的官方 collectDeletionSet：
 *   仅 origin === 'subagent' 或 origin === 'side' 且 parentSession 指向已选根（或其级联后代）
 *   的会话会被连带删除；普通 fork / rewind（origin 非 subagent/side）不会被级联删除。
 *
 * 父子同选时收缩为「极大根」：被另一有效父根覆盖的子根不重复删除，计入 skipped 说明。
 * 因此恒有 totalCount === rootCount + descendantCount。
 */

import { isValidSessionId } from "./artifacts.js";

/** 判断 header 是否属于会被官方 deleteSession 级联删除的类型。 */
export function isCascadeChild(header) {
  return header?.origin === "subagent" || header?.origin === "side";
}

function parentOf(header) {
  const p = header?.parentSession ?? header?.parentSessionId;
  return typeof p === "string" && p !== "" ? p : null;
}

// 沿每个置顶会话的级联边向上走。已走过的路径可以复用，也能截断异常的环。
export function pinnedAncestors(byId, pinned) {
  if (!pinned.known) return null;
  const ancestors = new Set();
  for (const id of pinned.ids) {
    let header = byId?.get(id);
    if (!header || header.inCorpus === false) return null;
    while (isCascadeChild(header)) {
      const parent = parentOf(header);
      // 缺失中间节点时无法判断更上层父会话，不能把断链当作普通分叉。
      if (!parent) return null;
      if (ancestors.has(parent)) break;
      ancestors.add(parent);
      header = byId.get(parent);
      if (!header || header.inCorpus === false) return null;
    }
  }
  return ancestors;
}

export const PINNED_DESCENDANT_REASON = "删除会连带移除已置顶的子会话，请先在侧栏取消子会话置顶";

export function buildDeletionPreview({
  sessionIds, byId, pinned, runningIds = new Set(), protectPinned = true, requireIdle = true,
  protectedParents = protectPinned ? pinnedAncestors(byId, pinned) : null,
}) {
  const seen = new Set();
  const uniqueRoots = [];
  const skipped = [];
  for (const raw of Array.isArray(sessionIds) ? sessionIds : []) {
    if (typeof raw !== "string" || !isValidSessionId(raw)) {
      skipped.push({ sessionId: typeof raw === "string" ? raw : null, code: "bad-request", reason: "会话 id 不合法" });
      continue;
    }
    if (seen.has(raw)) continue;
    seen.add(raw);
    uniqueRoots.push(raw);
  }

  // 级联子索引（只收 origin=subagent/side）与全部子索引（含 fork/rewind，仅用于提示不连带删除）
  const cascadeChildren = new Map();
  const allRelatedChildren = new Map();
  const pushUnique = (map, key, val) => {
    if (!map.has(key)) map.set(key, []);
    if (!map.get(key).includes(val)) map.get(key).push(val);
  };
  for (const [id, header] of byId.entries()) {
    const parent = parentOf(header);
    if (parent === null) continue;
    pushUnique(allRelatedChildren, parent, id);
    if (isCascadeChild(header)) pushUnique(cascadeChildren, parent, id);
  }

  const collectDescendants = (rootId) => {
    const out = [];
    const visited = new Set([rootId]);
    const queue = [rootId];
    for (let qi = 0; qi < queue.length; qi++) {
      for (const child of cascadeChildren.get(queue[qi]) ?? []) {
        if (visited.has(child)) continue;
        visited.add(child);
        queue.push(child);
        out.push(child);
      }
    }
    return out;
  };

  // 先剔除因保护规则不能作为根的请求项，再收缩极大根（避免被跳过的父根连坐子根）
  const eligibleRoots = [];
  for (const rootId of uniqueRoots) {
    if (!byId.has(rootId)) {
      skipped.push({ sessionId: rootId, code: "not-found", reason: "会话不存在（或已删除）" });
      continue;
    }
    if (protectPinned && pinned.known && pinned.ids.has(rootId)) {
      skipped.push({ sessionId: rootId, code: "pinned", reason: "会话已置顶，受保护不可删除（请先在侧栏取消置顶）" });
      continue;
    }
    if (protectPinned && protectedParents === null) {
      skipped.push({ sessionId: rootId, code: "pinned-unavailable", reason: "无法确认置顶状态或级联范围，已跳过删除" });
      continue;
    }
    if (protectedParents?.has(rootId)) {
      skipped.push({ sessionId: rootId, code: "pinned", reason: PINNED_DESCENDANT_REASON });
      continue;
    }
    if (requireIdle && runningIds.has(rootId)) {
      skipped.push({ sessionId: rootId, code: "refused", reason: "会话正在运行" });
      continue;
    }
    eligibleRoots.push(rootId);
  }

  const descOf = new Map();
  for (const r of eligibleRoots) descOf.set(r, collectDescendants(r));
  const coveredBy = new Map();
  for (const rootId of eligibleRoots) {
    for (const other of eligibleRoots) {
      if (other === rootId) continue;
      if ((descOf.get(other) ?? []).includes(rootId) && !coveredBy.has(rootId)) coveredBy.set(rootId, other);
    }
  }
  const finalRoots = eligibleRoots.filter((r) => !coveredBy.has(r));
  for (const rootId of eligibleRoots) {
    if (!finalRoots.includes(rootId)) {
      skipped.push({ sessionId: rootId, code: "covered-by-root", reason: `已随父会话 ${coveredBy.get(rootId)} 级联包含，不重复删除` });
    }
  }

  const expectedSet = new Set(finalRoots);
  const descendantViaRoot = new Map();
  for (const rootId of finalRoots) {
    for (const descId of descOf.get(rootId) ?? []) {
      if (!expectedSet.has(descId)) {
        expectedSet.add(descId);
        descendantViaRoot.set(descId, rootId);
      }
    }
  }

  // 收集非级联后代（普通 fork / rewind）：沿级联链向下找挂在有效根下但 origin 非 subagent/side 的后代
  const nonCascadeIds = new Set();
  for (const rootId of finalRoots) {
    const queue = [rootId];
    const visited = new Set([rootId]);
    for (let qi = 0; qi < queue.length; qi++) {
      for (const child of allRelatedChildren.get(queue[qi]) ?? []) {
        if (visited.has(child)) continue;
        visited.add(child);
        if (expectedSet.has(child)) { queue.push(child); continue; }
        nonCascadeIds.add(child);
      }
    }
  }

  const descendants = [...descendantViaRoot.entries()].map(([id, viaRoot]) => {
    const h = byId.get(id);
    return {
      sessionId: id,
      viaRoot,
      origin: typeof h?.origin === "string" ? h.origin : "subagent",
      pinned: pinned.ids.has(id),
    };
  });

  const nonCascadeChildren = [...nonCascadeIds]
    .filter((id) => !expectedSet.has(id))
    .map((id) => {
      const h = byId.get(id);
      return {
        sessionId: id,
        origin: typeof h?.origin === "string" ? h.origin : "fork",
        pinned: pinned.ids.has(id),
      };
    });

  return {
    requested: Array.isArray(sessionIds) ? sessionIds.length : 0,
    roots: finalRoots,
    rootCount: finalRoots.length,
    expectedDeletedIds: [...expectedSet],
    totalCount: expectedSet.size,
    descendantCount: descendants.length,
    descendants,
    pinnedDescendants: descendants.filter((d) => d.pinned).map((d) => d.sessionId),
    nonCascadeChildren,
    skipped,
    pinnedKnown: pinned.known,
    nonAtomic: true,
  };
}