/** 会话查询。实例只保留标题缓存和未完成的读取，筛选和统计按请求隔离。 */
import { pinnedAncestors, PINNED_DESCENDANT_REASON } from "./preview.js";
import { DEFAULTS } from "./config.js";
import { getService, readArchivedSessionIds, readPinnedSessionIds } from "./host.js";
import { expandPreset, matchesPresetRules, PRESET_META, lastActivityMs } from "./presets.js";
import { createSizeReader, summarizeSizes } from "./session-sizes.js";

// 保留 POSIX 大小写，Windows 下统一路径分隔符和大小写。
export function projectKey(value, platform = process.platform) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (trimmed === "") return null;
  let key = platform === "win32" ? trimmed.replace(/\\/g, "/").toLowerCase() : trimmed;
  if (key.length > 1) key = key.replace(/\/+$/, "");
  return key === "" ? "/" : key;
}

// 按毫秒排序，只有当前页需要 ISO 字符串。超出 Date 可表示范围的时间视为缺失。
function timestampMs(value) {
  return Number.isFinite(value) && Math.abs(value) <= 8.64e15 ? Math.trunc(value) : null;
}

export function createSessionList(ctx, config) {
  const log = ctx?.logger;
  const { titleCacheTtlMs: titleTtl, titleFetchConcurrency: concurrency, titleLimit, titleSearchLimit } = {
    ...DEFAULTS,
    ...config,
  };
  const titleCache = new Map();

  // 同一分片共用一个 Promise，每个请求只取自己需要的 id。
  const titleInFlight = new Map();

  function invalidateTitle(id) {
    titleCache.delete(id);
    titleInFlight.delete(id);
  }

  let listSnapshotCache = null;
  const sizeReader = createSizeReader(ctx);
  function invalidateListCache() {
    listSnapshotCache = null;
    sizeReader.invalidate();
  }
  if (typeof ctx?.on === "function") {
    const disposers = [];
    try {
      const d1 = ctx.on("session/event", (session, event) => {
        if (event?.type === "session/title" && typeof session?.id === "string") {
          invalidateTitle(session.id);
          invalidateListCache();
        }
      });
      if (typeof d1 === "function") disposers.push(d1);
      const d2 = ctx.on("workspace/session-deleted", () => invalidateListCache());
      if (typeof d2 === "function") disposers.push(d2);
    } catch (error) {
      log?.warn?.(`dialogue-cleanup: cache listener registration failed: ${error}`);
    }
    if (disposers.length && typeof ctx.effect === "function") {
      ctx.effect(() => () => {
        for (const dispose of disposers) {
          try { dispose(); } catch (error) {
            log?.warn?.(`dialogue-cleanup: cache listener cleanup failed: ${error}`);
          }
        }
      }, "dialogue-cleanup: cache listeners");
    }
  }

  // 单个分片只解析一次。未返回、被拒绝的 id 不写缓存，成功但无标题则缓存 null。
  function startTitleBatch(sessionQuery, ids) {
    const promise = Promise.resolve().then(async () => {
      const titles = new Map();
      try {
        const results = await sessionQuery.readTitleSnapshots(ids);
        if (Array.isArray(results)) {
          for (const result of results) {
            const id = result?.sessionId;
            if (result?.status !== "fulfilled" || titleInFlight.get(id) !== promise || titles.has(id)) continue;
            const title = result.value?.title?.title;
            titles.set(id, typeof title === "string" && title !== "" ? title : null);
          }
        }
      } catch {
        // 这批未确认的标题按 id 计为失败，下一次查询可重试。
      } finally {
        const at = Date.now();
        for (const id of ids) {
          // 读取期间发生了改名或删除，旧任务不能回填缓存或清掉新任务。
          if (titleInFlight.get(id) !== promise) continue;
          if (titleTtl > 0 && titles.has(id)) titleCache.set(id, { title: titles.get(id), at });
          titleInFlight.delete(id);
        }
      }
      return titles;
    });
    for (const id of ids) titleInFlight.set(id, promise);
  }

  /** 【PERF-03 A-02】查询关联 ID 的自增序号（仅用于日志关联，无业务含义）。 */
  let perfSeq = 0;

  // 仅做「在途 Promise 合并」：并发请求共享一次拉取，settle 后立即清空，不跨请求缓存旧快照。
  // 这样并发请求省掉重复全量读取，而外部新建/归档/改标题后下一次查询永远读到最新状态。
  function fetchCorpusSnapshot(bypass = false) {
    if (!bypass && listSnapshotCache !== null) return listSnapshotCache.promise;
    const promise = buildCorpusSnapshot(ctx);
    listSnapshotCache = { promise };
    const clear = () => { if (listSnapshotCache?.promise === promise) listSnapshotCache = null; };
    promise.then(clear, clear);
    return promise;
  }

  function createTitleReader(sessionQuery, perf) {
    const titleStat = { requested: 0, cached: 0, fetched: 0, failed: 0, truncated: 0, skipped: false };
    // 两趟共用本次查询的读取记录，即使关闭跨请求缓存也不会重读。
    // string = 有标题，null = 确认无标题，undefined = 读取失败，缺少键 = 尚未尝试。
    const titles = new Map();
    /**
     * @param {Array} target 要补标题的行
     * @param {number} limit 本趟的标题预算（搜索用 titleSearchLimit，当前页用 titleLimit）
     */
    async function ensureTitles(target, limit = titleLimit) {
      // 【PERF-03 A-02】累计两趟标题耗时（搜索趟 + 当前页趟）。
      const perfTitleT0 = performance.now();
      try {
        await ensureTitlesInner(target, limit);
      } finally {
        perf.titlesMs += performance.now() - perfTitleT0;
      }
    }

    async function ensureTitlesInner(target, limit = titleLimit) {
      if (target.length === 0) return;
      const now = Date.now();
      const canRead = limit > 0 && typeof sessionQuery?.readTitleSnapshots === "function";
      const wanted = [];
      let truncated = 0;
      // 语料快照已按 id 去重，搜索与分页都只遍历它的子集。
      for (const { sessionId: id } of target) {
        if (titles.has(id)) continue;
        const hit = titleCache.get(id);
        if (hit && now - hit.at < titleTtl) {
          titles.set(id, hit.title);
          titleStat.cached += 1;
        } else {
          if (hit) titleCache.delete(id);
          if (canRead && wanted.length < limit) wanted.push(id);
          else truncated += 1;
        }
      }

      // 分页只会再访问搜索候选的子集。搜索没读到的标题仍影响匹配完整性，
      // 即使显示本页时补读了它，也不能扣减搜索截断数。
      titleStat.truncated = Math.max(titleStat.truncated, truncated);
      if (limit === 0) titleStat.skipped = true;
      if (wanted.length === 0) return;

      // 只给尚未在途的 id 分片。先登记所有分片再等待，重叠查询可按 id 复用。
      const fresh = wanted.filter((id) => !titleInFlight.has(id));
      const groups = Array.from({ length: Math.min(concurrency, fresh.length) }, () => []);
      fresh.forEach((id, i) => groups[i % groups.length].push(id));
      for (const group of groups) startTitleBatch(sessionQuery, group);

      await Promise.all(wanted.map(async (id) => {
        const batch = await titleInFlight.get(id);
        const title = batch.get(id);
        titles.set(id, title);
        if (title === undefined) titleStat.failed += 1;
        else titleStat.fetched += 1;
      }));

      // 插入顺序即写入顺序，遇到第一条未过期记录即可停止扫描。
      if (titleCache.size > 5000) {
        for (const [key, entry] of titleCache) {
          if (now - entry.at < titleTtl) break;
          titleCache.delete(key);
        }
      }
    }

    return { ensureTitles, titleStat, titles };
  }

  async function listSessions(request = {}) {
    // 【PERF-03 A-02】阶段耗时指标。用 performance.now()（单调时钟）——
    // Date.now() 会被系统时间跳变影响，算 duration 可能得出负数或离谱值。
    // 每个请求一条结构化摘要，只记计数与耗时，**不记**标题文本/正文/cwd 路径。
    const perfT0 = performance.now();
    const perf = {
      titlesMs: 0,
      filterSortPageMs: 0,
      serializeMs: 0,
    };
    const reqId = `list-${(perfSeq += 1).toString(36)}-${Math.floor(perfT0).toString(36)}`;
    const sessionQuery = getService(ctx, "sessionQuery");
    if (request?.refresh === true) sizeReader.invalidate();
    const snap = await fetchCorpusSnapshot(request?.refresh === true);
    if (snap.emptyUnavailable) {
      return {
        ok: false,
        error: {
          code: "cleanup-unavailable",
          message: "宿主缺少列出会话所需的服务",
          hint: "当前运行时既没有 sessionQuery.listSessions()，也没有 sessionController.list()。",
        },
      };
    }
    const { allRows, corpusSource, summarySource, archivedKnown, totals } = snap;
    const { mainTotal, subagentTotal, unknownTotal, archivedTotal, archivedAgentTotal, blankTotal } = totals;

    // CLEAN-01 快捷预设：展开为下拉框参数覆盖 + 额外安全规则，只影响候选视图，不触发任何勾选或删除。
    const activePreset = expandPreset(request.preset, request, Date.now());
    const effectiveRequest = activePreset ? { ...request, ...activePreset.overrides } : request;

    const perfFilterT0 = performance.now();
    const pinnedForFilter = readPinnedSessionIds(ctx);
    const wantSizes = request.includeSize === true || request.sort === "size";
    const { items, blankHiddenInView, archivedFilter, kindFilter, blankFilter, presetFilteredOut } =
      filterRows(allRows, effectiveRequest, pinnedForFilter, activePreset?.rules ?? null);
    const query = typeof request?.query === "string" ? request.query.trim().toLowerCase() : "";
    // 搜索预算按最近活动优先。大小排序只在匹配集上执行，避免为无关会话逐条查询。
    if (request.sort !== "size" || query) sortRows(items, request.sort);
    perf.filterSortPageMs = performance.now() - perfFilterT0;

    const { ensureTitles, titleStat, titles } = createTitleReader(sessionQuery, perf);
    if (query !== "") {
      await ensureTitles(items, titleSearchLimit);
    }
    const perfPageT0 = performance.now();
    const matches = query === "" ? items : items.filter((row) =>
      row.sessionId.toLowerCase().includes(query) ||
      String(titles.get(row.sessionId) ?? "").toLowerCase().includes(query) ||
      String(row.project ?? "").toLowerCase().includes(query) ||
      String(row.workspaceTitle ?? "").toLowerCase().includes(query)
    );
    let sizes = null;
    if (request.sort === "size") {
      sizes = await sizeReader.read(matches);
      sortRows(matches, "size", sizes.byId);
    }
    const { total, page, pageSize, pages, slice } = paginate(matches, request);
    perf.filterSortPageMs += performance.now() - perfPageT0;

    // 仅显示占用时不更改顺序，逐条查询限制在本页，并与标题读取并行。
    if (wantSizes && !sizes) {
      [sizes] = await Promise.all([sizeReader.read(slice), ensureTitles(slice)]);
    } else {
      await ensureTitles(slice);
    }
    titleStat.requested = titles.size;

    const pinnedRead = readPinnedSessionIds(ctx);
    const pinnedProtection = config.protectPinned !== false;
    const protectedParents = pinnedProtection ? pinnedAncestors(snap.rowsById, pinnedRead) : null;
    const perfSerializeT0 = performance.now();
    const out = slice.map((row) =>
      serializeRow(row, titles.get(row.sessionId), config.requireIdleSession !== false, pinnedRead, pinnedProtection, protectedParents, sizes?.byId),
    );
    const sizeSummary = summarizeSizes(out, sizes);
    perf.serializeMs = performance.now() - perfSerializeT0;
    perf.totalMs = performance.now() - perfT0;
    log?.debug?.(
      `dialogue-cleanup: list ${reqId} ` +
        `total=${perf.totalMs.toFixed(1)}ms ` +
        `sessions=${snap.perf.sessionsMs.toFixed(1)}ms ` +
        `runningState=${snap.perf.runningStateMs.toFixed(1)}ms ` +
        `titles=${perf.titlesMs.toFixed(1)}ms ` +
        `filterSortPage=${perf.filterSortPageMs.toFixed(1)}ms ` +
        `serialize=${perf.serializeMs.toFixed(1)}ms ` +
        `| titles req=${titleStat.requested} hit=${titleStat.cached} ` +
        `fetched=${titleStat.fetched} failed=${titleStat.failed} truncated=${titleStat.truncated} ` +
        `| result=${total} candidates=${allRows.length} page=${page}/${pages}`,
    );

    return {
      ok: true,
      value: {
        total,
        page: { page, pageSize, pages },
        items: out,
        // 项目选项来自**全库**（不受当前筛选影响），与修复前的作用域一致 ——
        // 避免切换筛选时下拉框选项跟着抖动。每个选项都保证至少对应一条会话。
        projects: snap.projects.slice(),
        sources: { corpus: corpusSource, summary: summarySource },
        // 归档三选一的回显 + 全库归档计数（未受筛选影响，便于界面提示）。
        archived: {
          filter: archivedFilter,
          total: archivedTotal,
          known: archivedKnown,
          subagentTotal: archivedAgentTotal,
        },
        kind: {
          filter: kindFilter,
          mainTotal,
          subagentTotal,
          unknownTotal,
        },
        blank: {
          filter: blankFilter,
          total: blankTotal,
          hiddenInView: blankHiddenInView,
        },
        preset: activePreset
          ? { key: activePreset.key, label: PRESET_META[activePreset.key].labelZh, filteredOut: presetFilteredOut, notice: activePreset.key === "project-archived" && !activePreset.overrides.project ? "select-project" : null }
          : null,
        pinned: {
          known: pinnedRead.known,
          protection: pinnedProtection,
          total: pinnedRead.known ? pinnedRead.ids.size : 0,
        },
        sizes: sizeSummary,
        // 取标题的成本明细：界面可据此说明「为什么这次快/慢」。
        titles: titleStat,
        tookMs: Math.round(perf.totalMs),
      },
    };
  }

  return {
    listSessions,
    invalidateTitle,
    invalidateListCache,
  };
}

function filterRows(allRows, request, pinnedRead, presetRules = null) {
  const wantProject =
    typeof request?.project === "string" && request.project !== "" ? request.project : null;
  const wantRunning = typeof request?.running === "boolean" ? request.running : null;

  const archivedFilter =
    request?.archived === "only" || request?.archived === "default" ? request.archived : "show";
  const wantPinned = typeof request?.pinned === "boolean" ? request.pinned : null;

  const kindFilter =
    request?.kind === "subagent" || request?.kind === "all" || request?.kind === "unknown"
      ? request.kind
      : "main";

  const blankFilter =
    request?.blank === "show" || request?.blank === "only" ? request.blank : "hide";

  // 可选的显式活动时间窗口（毫秒时间戳，含上下界）：只接受有限数字
  const rawBefore = request?.lastActivityBefore;
  const rawAfter = request?.lastActivityAfter;
  const lastActivityBefore = typeof rawBefore === "number" && Number.isFinite(rawBefore) ? rawBefore : null;
  const lastActivityAfter = typeof rawAfter === "number" && Number.isFinite(rawAfter) ? rawAfter : null;

  const wantProjectKey = projectKey(wantProject);
  // 预设时 kind 放开到 all（由 matchesPresetRules 自行排除 unknown），避免子代理/主会话预设漏掉非 main 的安全候选
  const effectiveKindFilter = presetRules ? "all" : kindFilter;
  const presetCtx = { pinnedIds: pinnedRead?.ids ?? new Set(), pinnedKnown: pinnedRead?.known !== false, wantProjectKey };
  let blankHiddenInView = 0;
  let presetFilteredOut = 0;
  const items = allRows.filter((row) => {
    if (wantProjectKey !== null && row.projectKey !== wantProjectKey) return false;
    // 预设模式下：置顶与运行态排除交给 matchesPresetRules 独立判定（避免下拉预过滤吃掉第二道防线，让防线失效且不可测）
    if (wantRunning !== null && row.running !== wantRunning && !presetRules) return false;
    if (effectiveKindFilter !== "all" && row.classification !== effectiveKindFilter) return false;
    if (wantPinned !== null && (pinnedRead?.ids?.has(row.sessionId) === true) !== wantPinned && !presetRules) return false;
    if (!presetRules) {
      if (archivedFilter === "default" && row.archived) return false;
      if (archivedFilter === "only" && !row.archived) return false;
    }
    if (lastActivityBefore !== null || lastActivityAfter !== null) {
      const at = lastActivityMs(row);
      if (at === null) return false; // 缺失活动时间在区间筛选中同样排除
      if (lastActivityAfter !== null && at < lastActivityAfter) return false;
      if (lastActivityBefore !== null && at > lastActivityBefore) return false;
    }
    if (presetRules && !matchesPresetRules(row, presetRules, presetCtx)) {
      presetFilteredOut += 1;
      return false;
    }
    if (!presetRules) {
      if (blankFilter === "hide" && row.blank) {
        blankHiddenInView += 1;
        return false;
      }
      return blankFilter !== "only" || row.blank;
    }
    // 预设模式下空会话过滤交给 presetRules.blankOnly 决定，避免 hide 默认把空会话预设过滤光
    return true;
  });

  return { items, blankHiddenInView, archivedFilter, kindFilter, blankFilter, presetFilteredOut };
}

function sortRows(items, sort, sizeMap = null) {
  const byCreated = sort === "created";
  const sortKey = (row) => (byCreated ? row.createdAt : row.updatedAt ?? row.createdAt) ?? -Infinity;
  items.sort((a, b) => {
    if (sizeMap) {
      // 已知大小非负，因此 -1 能将未知排在真实 0 B 之后。
      const sa = sizeMap.get(a.sessionId) ?? -1;
      const sb = sizeMap.get(b.sessionId) ?? -1;
      if (sa !== sb) return sb - sa;
    }
    const ka = sortKey(a);
    const kb = sortKey(b);
    return ka === kb ? 0 : ka < kb ? 1 : -1;
  });
}

function paginate(items, request) {
  const total = items.length;
  const pageSizeRaw = Number.isInteger(request?.pageSize) ? request.pageSize : 50;
  const pageSize = Math.min(Math.max(pageSizeRaw, 1), 200);
  const pages = Math.max(1, Math.ceil(total / pageSize));
  const pageRaw = Number.isInteger(request?.page) ? request.page : 1;
  const page = Math.min(Math.max(pageRaw, 1), pages);
  const slice = items.slice((page - 1) * pageSize, page * pageSize);
  return { total, page, pageSize, pages, slice };
}

function serializeRow(row, title, requireIdle, pinnedRead, pinnedProtection, protectedParents, sizeMap = null) {
  const pinnedStateKnown = pinnedRead?.known !== false || pinnedProtection === false;
  const isPinned = pinnedRead?.ids?.has(row.sessionId) === true;
  let blockedReason = null;
  if (requireIdle && row.running) blockedReason = "会话正在运行，请先停止再删除";
  else if (pinnedProtection && protectedParents === null) blockedReason = "无法确认置顶状态或级联范围，已禁止删除";
  else if (pinnedProtection && isPinned) blockedReason = "会话已置顶，受保护不可删除（请先在侧栏取消置顶）";
  else if (protectedParents?.has(row.sessionId)) blockedReason = PINNED_DESCENDANT_REASON;
  return {
    sizeBytes: sizeMap?.get(row.sessionId) ?? null,
    pinned: pinnedRead?.known === true ? isPinned : (row.pinned === true),
    origin: row.origin ?? row.summaryOrigin ?? null,
    sidechat: row.origin === "side" || row.summaryOrigin === "side",
    forkLineage: row.forkLineage === true,
    sessionId: row.sessionId,
    title: title ?? null,
    titleState:
      typeof title === "string"
        ? "ready"
        : row.blank === true
          ? "blank"
          : title === null
            ? "empty"
            : "unread",
    project: row.project,
    workspaceTitle: row.workspaceTitle,
    running: row.running,
    blank: row.blank,
    live: row.live,
    persisted: row.persisted,
    archived: row.archived === true,
    classification: row.classification,
    classificationSource: row.classificationSource,
    subagent: row.classification === "subagent",
    delegationDepth: row.delegationDepth ?? null,
    parentSessionId: row.parentSessionId ?? null,
    createdAt: row.createdAt === null ? null : new Date(row.createdAt).toISOString(),
    updatedAt: row.updatedAt === null ? null : new Date(row.updatedAt).toISOString(),
    deletable: blockedReason === null && pinnedStateKnown,
    blockedReason,
  };
}

async function buildCorpusSnapshot(ctx) {
  const sessionQuery = getService(ctx, "sessionQuery");
  const sessionController = getService(ctx, "sessionController");
  const registry = getService(ctx, "workspaceRegistry");
  const perf = { sessionsMs: 0, runningStateMs: 0 };
  // 两个来源并行读取，单侧失败仍可使用另一侧的记录。
  const [corpusResult, summaryResult] = await Promise.all([
    (async () => {
      if (typeof sessionQuery?.listSessions !== "function") return null;
      const t = performance.now();
      try {
        return await sessionQuery.listSessions();
      } catch {
        return null; // 落到 sessionController
      } finally {
        perf.sessionsMs = performance.now() - t;
      }
    })(),
    (async () => {
      if (typeof sessionController?.list !== "function") return null;
      const t = performance.now();
      try {
        return await sessionController.list({}, undefined);
      } catch {
        return null; // 摘要缺失时 running 不可知；删除时 Host 会再判一次
      } finally {
        perf.runningStateMs = performance.now() - t;
      }
    })(),
  ]);

  // ── 1. 主干：完整逻辑语料 ──
  const rows = new Map(); // sessionId → row
  const corpusRecords = Array.isArray(corpusResult) ? corpusResult : null;
  const corpusSource = corpusRecords === null ? "none" : "sessionQuery.listSessions";
  if (corpusRecords !== null) {
    for (const record of corpusRecords) {
      const id = record?.header?.id;
      if (typeof id !== "string") continue;
      rows.set(id, {
        sessionId: id,
        cwd: typeof record?.header?.cwd === "string" ? record.header.cwd : null,
        live: record?.live === true,
        persisted: record?.persisted === true,
        running: false,
        blank: false,
        origin: typeof record?.header?.origin === "string" ? record.header.origin : null,
        // 来源标记：这一行在权威语料里存在。
        inCorpus: true,
        // 摘要侧证据（若同一 id 也出现在 sessionController.list() 里，下面第 2 步填）。
        summaryOrigin: null,
        summaryParent: null,
        delegationDepth:
          typeof record?.header?.delegationDepth === "number"
            ? record.header.delegationDepth
            : null,
        parentSessionId:
          typeof record?.header?.parentSession === "string"
            ? record.header.parentSession
            : null,
        createdAt: timestampMs(record.header.createdAt),
        updatedAt: null,
      });
    }
  }

  // ── 2. 可见行摘要：running / blank / updatedAt ──
  // 数据已在上面的 Promise.all 里并行取好（summaryResult）。
  const summaryItems = Array.isArray(summaryResult?.items) ? summaryResult.items : null;
  const summarySource = summaryItems === null ? "none" : "sessionController.list";
  if (summaryItems !== null) {
    for (const item of summaryItems) {
      const id = item?.sessionId;
      if (typeof id !== "string") continue;
      const running = item?.running === true;
      const blank = item?.blank === true;
      const updatedAt = timestampMs(item.updatedAt);
      const existing = rows.get(id);
      const summaryOrigin = typeof item?.origin === "string" ? item.origin : null;
      const summaryParent =
        typeof item?.parentSessionId === "string" && item.parentSessionId !== ""
          ? item.parentSessionId
          : null;
      if (existing !== undefined) {
        existing.running = running;
        existing.blank = blank;
        existing.updatedAt = updatedAt;
        existing.summaryOrigin = summaryOrigin;
        existing.summaryParent = summaryParent;
        if (existing.cwd === null && typeof item?.cwd === "string") existing.cwd = item.cwd;
      } else {
        // 仅有摘要时仍保留该行，缺少子代理证据则归为 unknown。
        rows.set(id, {
          sessionId: id,
          cwd: typeof item?.cwd === "string" ? item.cwd : null,
          live: true,
          persisted: false,
          running,
          blank,
          createdAt: null,
          updatedAt,
          // 没有语料 header 就没有 version/isSeeded/cwd 这样的完整身份，
          // 因此 origin / parentSession 一栏只能来自摘要本身。
          origin: summaryOrigin,
          inCorpus: false,
          summaryOrigin,
          summaryParent,
          delegationDepth: null,
          parentSessionId: summaryParent,
        });
      }
    }
  }

  if (rows.size === 0 && corpusSource === "none" && summarySource === "none") return { emptyUnavailable: true, corpusSource, summarySource };

  // ── 3. 工作区归属（可选增强，用于项目分组显示） ──
  const wsBySession = new Map();
  try {
    for (const ws of registry?.list?.() ?? []) {
      const info = { title: ws?.title ?? null, path: ws?.path ?? null };
      // 同一个会话可能被**多个工作区**列在 sessionIds 里（历史上复制过工作区就会出现）。
      // 归属关系只用于显示工作区标题，取「首个声明者」让结果有确定规则，
      // 而不是被最后一次赋值悄悄覆盖。项目身份不依赖这条归属关系 —— 见下面的 projectKey。
      for (const id of Array.from(ws?.sessionIds ?? [])) {
        if (!wsBySession.has(id)) wsBySession.set(id, info);
      }
    }
  } catch {
    /* 可选信息 */
  }

  // 与筛选无关的派生字段在快照内只计算一次。标题按各请求的预算单独读取。
  const allRows = Array.from(rows.values());
  const archivedRead = readArchivedSessionIds(ctx);
  classifyRows(allRows);
  const projects = assignProjects(allRows, wsBySession);
  const totals = finalizeRows(allRows, archivedRead.ids);
  return {
    rowsById: rows,
    allRows: Object.freeze(allRows),
    projects,
    archivedKnown: archivedRead.known,
    totals,
    corpusSource,
    summarySource,
    perf,
  };
}

function classifyRows(allRows) {
  // CLEAN-03 口径对齐官方 collectDeletionSet：只有 origin === 'subagent' 或 'side' 会被级联删除。
  // 普通 fork（parentSession 非空但 origin 非 subagent/side）与 rewind 不会被连带删除，不能误标为子代理。
  const hasSubagentEvidence = (origin) => origin === "subagent" || origin === "side";

  for (const row of allRows) {
    row.forkLineage =
      row.origin !== "subagent" && row.origin !== "side" &&
      ((typeof row.parentSessionId === "string" && row.parentSessionId !== "") ||
        (typeof row.delegationDepth === "number" && row.delegationDepth > 0) ||
        (row.summaryOrigin === undefined && typeof row.summaryParent === "string" && row.summaryParent !== ""));
    const corpusEvidence = row.inCorpus && hasSubagentEvidence(row.origin);
    const summaryEvidence = hasSubagentEvidence(row.summaryOrigin);
    if (corpusEvidence || summaryEvidence) {
      row.classification = "subagent";
      row.classificationSource =
        corpusEvidence && summaryEvidence
          ? "corpus+summary"
          : corpusEvidence
            ? "corpus"
            : "summary";
    } else if (row.inCorpus) {
      row.classification = "main";
      row.classificationSource = "corpus";
    } else {
      row.classification = "unknown";
      row.classificationSource = "summary";
    }
  }
}

function assignProjects(allRows, wsBySession) {
  // 优先使用会话 cwd，缺失时用首个工作区路径。筛选和显示共用同一项目键。
  const rawProjectOf = (row) => {
    const cwd = row.cwd?.trim();
    if (cwd) return cwd;
    const path = wsBySession.get(row.sessionId)?.path;
    return typeof path === "string" ? path.trim() || null : null;
  };

  // 规范键 → 该项目的显示值（首个出现的原始写法胜出）
  const projectDisplayByKey = new Map();
  for (const row of allRows) {
    const raw = rawProjectOf(row);
    row.projectKey = projectKey(raw);
    if (row.projectKey !== null && !projectDisplayByKey.has(row.projectKey)) {
      projectDisplayByKey.set(row.projectKey, raw);
    }
    row.project = row.projectKey === null ? null : projectDisplayByKey.get(row.projectKey);
    row.workspaceTitle = wsBySession.get(row.sessionId)?.title ?? null;
  }
  return Array.from(projectDisplayByKey.values()).sort();
}

function finalizeRows(allRows, archivedIds) {
  // 归档计数 / 三类会话计数：都基于**全库** allRows（未受当前筛选影响），
  // 供界面显示「已归档 N」「主会话 N / 子代理 N / 未分类 N」并让四选一有明确语义。
  let archivedTotal = 0;
  let mainTotal = 0;
  let subagentTotal = 0;
  let unknownTotal = 0;
  let archivedAgentTotal = 0;
  // 空会话总数（全库）：界面据此说明「已隐藏 N 条空会话」，避免用户以为会话丢了。
  let blankTotal = 0;
  for (const row of allRows) {
    row.archived = archivedIds.has(row.sessionId);
    Object.freeze(row);
    if (row.archived === true) archivedTotal += 1;
    if (row.blank === true) blankTotal += 1;
    if (row.classification === "subagent") {
      subagentTotal += 1;
      if (row.archived === true) archivedAgentTotal += 1;
    } else if (row.classification === "main") {
      mainTotal += 1;
    } else {
      unknownTotal += 1;
    }
  }

  return { mainTotal, subagentTotal, unknownTotal, archivedTotal, archivedAgentTotal, blankTotal };
}
