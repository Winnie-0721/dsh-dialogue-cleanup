/**
 * 会话清理核心服务（一个操作只实现一次，单条与批量删除共用 deleteSession）。
 *
 * 删除主链路统一走宿主官方协议 `workspaceRegistry.deleteSession(sessionId)`：
 * 由官方完成谱系保护、后端能力检查、子代理/侧边对话后代收集、`workspace/session-stop`
 * 停止代理与任务、`reserveDeletion` 跨进程写锁预留、先删后代再删根，以及注册表/归属清理。
 * 本插件不操作私有 live store、不手工 rm 会话历史目录、不伪造 api-session/removed 事件；
 * 仅在官方删除成功后补删投影缓存域中的缓存记录（优先用域表 `deleteMany`），并写审计日志。
 */

import {
  isValidSessionId,
  isInside,
  removeProjectionCache,
  sessionsRoot,
  dshHome,
  alternateIdSpelling,
} from "./artifacts.js";

/** 同一 sessionId 的单飞锁（上游没有：并发时 detachWorkspaces 会重复计数）。 */
const inFlight = new Map();

/** 测试用：清空单飞表。 */
export function __resetInFlight() {
  inFlight.clear();
}

/** 统一信封的失败构造。 */
function fail(code, message, hint) {
  const error = { code, message };
  if (hint !== undefined) error.hint = hint;
  return { ok: false, error };
}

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

/**
 * 读取「已归档会话集合」。
 *
 * ─── 为什么是这条路径（实测取证，不是猜）────────────────────────────────────
 * 归档状态**不在** `sessionController` / `sessionQuery` 的公开契约里：
 *   `SessionSummary { agentAvailable, sessionId, updatedAt, running, blank, parentSessionId, origin, cwd, projections }`
 * —— **没有 `archived` 字段**；`workspaceRegistry` 的公开面（create/list/get/delete/
 * insertBefore/archiveSession/unarchiveSession/pin/unpin/resolveByPath）也**没有**归档集合读取器。
 *
 * 官方把它放在 workspace 存储领域的**全局状态**里：
 *   `@deepseek-ai/dsh-workspace` README：「注册表打开 `workspace` 领域（版本 2）：
 *    一张以 WorkspaceId 为键的 workspaces 表，加上一个持有 workspaceIds、**archivedSessionIds**、
 *    pinnedSessionIds…的全局状态」。
 *
 * 官方客户端从 `useWorkspaces(state => state.archivedSessionIds)` 拿它（客户端快照）；
 * 本插件是 Host 半，走同一份数据的 Host 入口：`storageDomain.get('workspace').global`。
 * 注意**不能** `open('workspace')`（领域已被 dsh-workspace 打开，重复 open 会抛
 * `already-open`），只能用 `get()` 取已打开的实例。
 *
 * 【如实声明】`storageDomain.get()` 的契约描述把它称为「诊断面（Diagnostic surface）」，
 * 而 Host 侧**没有**其它读取归档集合的公开入口。这里用它并**明确区分**「读到空集合」
 * 与「读不到」，避免把「不可知」谎报成「没有归档」。
 *
 * @returns {{ids: Set<string>, known: boolean}} known=false 表示领域不可读（不可知）
 */
export function readArchivedSessionIds(ctx) {
  const registry = getService(ctx, "workspaceRegistry");
  if (Array.isArray(registry?.archivedSessionIds)) {
    return { ids: new Set(registry.archivedSessionIds.filter((id) => typeof id === "string" && id !== "")), known: true };
  }
  const domain = getService(ctx, "storageDomain");
  if (typeof domain?.get !== "function") return { ids: new Set(), known: false };
  try {
    const handle = domain.get("workspace");
    const value = handle?.global?.get?.();
    if (value === null || value === undefined || typeof value !== "object") {
      return { ids: new Set(), known: false };
    }
    const ids = value.archivedSessionIds;
    // 字段**存在**但为空数组 = 确实没有归档（known=true）；
    // 字段缺失/类型不对 = 不可知（known=false），不假装成「没有」。
    if (!Array.isArray(ids)) return { ids: new Set(), known: false };
    return { ids: new Set(ids.filter((id) => typeof id === "string" && id !== "")), known: true };
  } catch {
    return { ids: new Set(), known: false }; // 领域未打开 / 结构变化
  }
}

/**
 * 唯一的删除实现。HTTP 路由与 slot UI 都调它。
 *
 * 事务顺序（官方删除协议版）：
 *   1. 校验 sessionId 格式 + 幂等单飞合并
 *   2. 可选本地安全阀 requireIdleSession（probeTtl=0 时逐条新鲜探测运行态）
 *   3. 调用官方 workspaceRegistry.deleteSession，检查返回数组确实包含目标 sessionId
 *   4. 清理已确认删除 ID（含级联后代）的投影缓存域记录
 *   5. 写审计日志并返回真实 deletedIds / cacheFiles
 *
 * 【为什么 5 在 6/7 之前 · 2026-10 修正】
 * 官方侧栏 `groupByWorkspace`（dsh-client-ui-workspace/lib/client.js）把
 * 「在会话列表里、却不被任何 workspace 认领」的行收进 `stray`，渲染成「未分组」。
 * 旧顺序先摘归属、后删工件 → 那段中间态正是用户看到的「删了又出现在未分组」。
 * 现在把顺序倒过来，并给 6/7 加上「确已不在内存」这一条件（见内层详细说明）。
 *
 * @returns {Promise<{ok:true,value:object}|{ok:false,error:object}>}
 */
/**
 * 项目身份的**规范比较键**（TASK-POST-1.1.2 · 任务一）。
 *
 * 【为什么需要它】
 * `/list` 的 `request.project` 是界面把一个字符串原样传回来的，而同一个项目在不同
 * 会话/不同机器上可能写成 `E:\Code\Proj`、`e:/code/proj`、`E:\Code\Proj\`。用 `===`
 * 直接比较会让「看着是同一个项目」的两个值筛出不同结果 —— Windows 的文件系统本身
 * 就不区分大小写、也不区分 `\` 与 `/`，所以比较口径必须与之一致。
 *
 * 【规则】
 *  · Windows：`\` → `/`，统一小写（FS 不区分大小写）；
 *  · POSIX：**保持大小写敏感**（`/home/u/A` 与 `/home/u/a` 是两个目录），并且
 *    **不把 `\` 当分隔符**（它在 POSIX 上是合法文件名字符）；
 *  · 两端都去掉尾部多余分隔符（`E:\a\` 与 `E:\a` 是同一个目录）；
 *  · 非字符串 / 空白 → `null`，表示「没有项目身份」。绝不能伪造成一个项目名，
 *    否则下拉框里会出现一个选不中任何会话的空选项。
 *
 * `platform` 参数只为让测试能显式验证两种平台的规则，生产调用一律用默认值。
 */
export function projectKey(value, platform = process.platform) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (trimmed === "") return null;
  let key = platform === "win32" ? trimmed.replace(/\\/g, "/").toLowerCase() : trimmed;
  if (key.length > 1) key = key.replace(/\/+$/, "");
  return key === "" ? "/" : key;
}

export function createService(ctx, config, audit) {
  const log = ctx?.logger;

  /**
   * 标题折叠缓存：sessionId → { title: string|null, at: number }。
   *
   * `null` 是**有意义的负结果**（这个会话日志里确实没有标题事件）—— 也缓存，
   * 否则每次刷新都要为它重复付 65 ms。实例级（每次 apply 新建），不跨插件重载泄漏。
   */
  const titleCache = new Map();

  const LIST_SNAPSHOT_TTL_MS = 1500;
  let listSnapshotCache = null;
  function invalidateListCache() { listSnapshotCache = null; }
  if (typeof ctx?.on === "function") {
    const disposers = [];
    try {
      const d1 = ctx.on("session/event", (session, event) => { if (event?.type === "session/title" && typeof session?.id === "string") { titleCache.delete(session.id); invalidateListCache(); } });
      if (typeof d1 === "function") disposers.push(d1);
      const d2 = ctx.on("workspace/session-deleted", () => invalidateListCache());
      if (typeof d2 === "function") disposers.push(d2);
    } catch {}
    if (disposers.length > 0 && typeof ctx?.effect === "function") ctx.effect(() => () => { for (const d of disposers) { try { d(); } catch {} } }, "dialogue-cleanup: cache listeners");
  }

  /**
   * 【PERF-03 B-01】标题读取的 single-flight 表：`sessionId → Promise<result>`。
   *
   * ── 为什么需要（实测证据，不是推测）──
   * `scripts/bench-list.mjs` 8 并发查询：**读了 400 条标题，实际只需要 50 条**
   * （8 × 50 完全重复）。因为每个请求各自判断缓存未命中、各自发起同一批读取，
   * 彼此不知道对方在读。标题 65 ms/条时这是数倍的浪费。
   *
   * ── 语义边界（必须遵守）──
   *   · **只共享「正在读取中」的那一次**，读完立刻从表里删除；
   *   · **失败不驻留**：Promise reject 或结果非 fulfilled 都立即清掉，
   *     下一个请求会重新尝试 —— 绝不把失败永久缓存成「没标题」；
   *   · 不认识 TTL：TTL 仍由 `titleCache` 负责，本表只活一次读取周期。
   * 这样「并发的重复读取」被合并成一次，而顺序请求的行为完全不变。
   */
  const titleInFlight = new Map();

  /** 【PERF-03 A-02】查询关联 ID 的自增序号（仅用于日志关联，无业务含义）。 */
  let perfSeq = 0;

  /**
   * 运行状态探测的**短时快照**（批量删除的性能修复，见 `runningProbeTtlMs`）。
   *
   * 【为什么需要】批量删除是逐条调 `deleteSession` 的，而每条都要问一次
   * `sessionController.list()`（全量会话列表）与 `sessions.list()`。实测探测次数：
   *
   *   N=1    sessionController.list ×1     4 ms
   *   N=10   sessionController.list ×10   13 ms
   *   N=50   sessionController.list ×50   47 ms
   *   N=200  sessionController.list ×200 165 ms
   *                     （纯探测；live 上 `list()` 有约 100 ms 底噪，折算约 20 s）
   *
   * 即 O(N) 次全量列表调用 —— 纯粹是浪费，同一批里的会话状态不需要问 N 遍。
   * 这里在 TTL 内复用同一份快照，把批量摊成 O(1) 次。
   *
   * 【安全性代价 · 必须说清楚】TTL 内「谁在跑」的判定用的是同一份快照，因此
   * **一个在批量进行中途才刚开始运行的会话，可能不被拦下**。
   * 这是有意的性能/安全折衷，不是疏忽：
   *   - 默认 TTL 只有 1 s，批量通常在一个窗口内跑完，暴露窗口极小；
   *   - UI 侧本就不让运行中的行可勾选（`deletable` 由 Host 判定）；
   *   - 想回到「每条都重新探测」的严格语义，把 `runningProbeTtlMs` 设为 0 即可。
   */
  // 【自查修正】只缓存**运行状态**快照，**不**缓存 live id 集合。
  //
  // 两者的风险方向完全不同：
  //   - running 快照只影响「是否拒绝删除」——缓存偏保守，最多多拒一个，安全；
  //   - live id 集合喂给 `isKnownSession` **破坏性守卫**（决定要不要删「另一种拼写」）。
  //     缓存它会让守卫**更可能说 false**，也就是更可能去删一个其实存在的会话 ——
  //     方向正好违背本插件「宁可不删，不可误删」的原则。
  // 而 `sessions.list()` 是同步内存读取（不像 `sessionController.list()` 有 ~100 ms 底噪），
  // 省它几乎没有收益却要承担误删风险，因此**不缓存**。
  const probeCache = { runningAt: 0, running: null };

  const probeTtl = Number.isInteger(config.runningProbeTtlMs) ? Math.max(config.runningProbeTtlMs, 0) : 1000;

  /** 取「谁在跑」的快照；TTL 内复用，避免批量时 O(N) 次全量列表。 */
  async function runningSnapshot() {
    const now = Date.now();
    // ttl=0 表示每次都重新探测（严格语义，退回旧行为）。
    if (probeTtl > 0 && probeCache.running !== null && now - probeCache.runningAt < probeTtl) {
      return probeCache.running;
    }
    const snapshot = await fetchRunningSnapshot(getService(ctx, "sessionController"));
    probeCache.running = snapshot;
    probeCache.runningAt = Date.now();
    return snapshot;
  }

  /**
   * 强制**重新探测**（绕过 TTL 缓存），并顺带刷新缓存。
   *
   * 【P1 修复 · 2026-10-18】任务书 P1-2：列表查询可以用缓存，但**实际删除前
   * 必须重新验证目标会话状态**。原来的删除路径直接吃 `runningSnapshot()` 的
   * TTL 缓存 —— 而那个缓存是**实例级**的，可能来自**上一次删除请求**，
   * 于是「刚在 1 秒窗口内开始运行的会话」可能拿着过期快照被判为 idle 而删掉。
   *
   * 现在的语义：
   *   · 列表（listSessions）继续用缓存 —— 它只影响界面上的 deletable 标记，无破坏性；
   *   · 删除（deleteSession）**默认走本函数**，用一个刚刚取到的快照做准入判定；
   *   · 批量仍然只付 **O(1)** 次探测：HTTP 层在整批开始前取一次新鲜快照，
   *     传给批内每一条复用（见 index.js）—— 既新鲜又不退化成功率。
   */
  async function freshRunningSnapshot() {
    const snapshot = await fetchRunningSnapshot(getService(ctx, "sessionController"));
    probeCache.running = snapshot;
    probeCache.runningAt = Date.now();
    return snapshot;
  }

  /**
   * 该 id 是否对应一个**真实存在**的会话（用于「另一种拼写」的存在性守卫）。
   *
   * @param {Set<string>} liveIds 本次事务开始时读到的 live 会话 id 集合。
   *   由调用方读**一次**后复用 —— 这里再用它回答两个问题：
   *     ①「另一种拼写」的存在性守卫（绝不能拿过期数据放行破坏性删除）；
   *     ② 会话是否仍在宿主内存里（决定能不能安全摘工作区归属）。
   *   两者是同一次读取的同一份事实，重复读只会白白多付 N 次内存遍历。
   */
  /**
   * 该 id 是否对应一个**真实存在**的会话（用于「另一种拼写」的存在性守卫）。
   *
   * 【P0 修复 · 2026-10-18 实测复现 · 这是数据丢失级缺陷】
   * 旧实现只看两类证据：live 集合 + `agents.get()`。于是**已持久化但当前不 live**
   * 的会话（用户关掉的会话、宿主重启后的会话）全部被判为「不存在」，
   * 于是被当成「我这个 id 的另一种拼写」而 `rm -rf`。
   * 实测复现（两个真实目录 `p/<uuid>` 与 `q/session-<uuid>` 并存，live 为空）：
   *   `deleteSession(uuid)` → `{ok:true, files:2}`，**两个目录都被删掉**。
   * 更能说明问题的是「重试安全」：第一次因兄弟是 live 而正确跳过（skipped 里有它），
   * 用户关掉那个会话后**重试同一个请求** → 兄弟目录消失。
   * 也就是说：守卫生效与否取决于「兄弟恰好是不是 live」，这对一个**不可逆**操作
   * 完全不可接受 —— 注释承诺的是「确认它不是另一个真实会话」，而实现只确认了
   * 「它不是另一个**在线**会话」。
   *
   * 现在把**持久语料**（`sessionQuery.listSessions()`）也纳入判据：那才是
   * 「有哪些会话真实存在」的权威全量来源（与 listSessions 用的是同一份数据）。
   * 代价：一次 listSessions 调用（仅在本事务确实要探测对偶拼写时才需要，
   * 由调用方按需注入 —— 见 deleteSession 里的 `knownSessionIds`）。
   *
   * @param {Set<string>} liveIds 本次事务开始时读到的 live 会话 id 集合。
   * @param {Set<string>|null} persistedIds 持久语料里的会话 id 集合（权威全量；null = 不可知）。
   */
  function makeKnownSessionProbe(liveIds, persistedIds) {
    const agents = getService(ctx, "agents");
    return (id) => {
      if (liveIds.has(id)) return true;
      // 持久语料里存在 = 它也是一个真实会话，绝不能当「我的另一种拼写」删掉。
      // 拿不到语料时（null）**不放行**：宁可不删，不可误删。
      if (persistedIds !== null && persistedIds !== undefined && persistedIds.has(id)) return true;
      try {
        if (typeof agents?.get === "function" && agents.get(id) !== undefined) return true;
      } catch {
        /* 忽略 */
      }
      return false;
    };
  }

  /**
   * 读一次持久语料的会话 id 集合（用于对偶拼写守卫）。
   * 读不到时返回 null —— 调用方据此**收紧**守卫（宁可不删）。
   */
  async function readPersistedSessionIds() {
    const detailed = await readPersistedSessionIdsDetailed();
    return detailed.ids;
  }

  /**
   * 同 `readPersistedSessionIds`，但**如实带出失败原因**（P1 §4.2）。
   *
   * 原来失败一律返回 `null`（方向正确：守卫收紧为不删对偶拼写），但**静默** ——
   * 用户会以为「我没有另一个拼写」，而实际是「守卫这次不可用，歧义候选被保守跳过」。
   * 现在把原因带出去进 degradations，使「保守跳过」这个事实可诊断。
   *
   * @returns {Promise<{ids: Set<string>|null, error: string|null}>}
   *   `ids === null` 表示不可知（fail-closed）；`error` 为 null 仅当确实读到了语料，
   *   或该服务未注入（能力缺失，不算失败）。
   */
  async function readPersistedSessionIdsDetailed() {
    const sessionQuery = getService(ctx, "sessionQuery");
    if (typeof sessionQuery?.listSessions !== "function") {
      // 能力缺失（宿主没装 session-query 后端）——不是失败，不制造噪音。
      return { ids: null, error: null };
    }
    try {
      const records = await sessionQuery.listSessions();
      if (!Array.isArray(records)) {
        return { ids: null, error: `sessionQuery.listSessions() 返回 ${typeof records}，期望数组` };
      }
      const ids = new Set();
      for (const record of records) {
        const id = record?.header?.id;
        if (typeof id === "string") ids.add(id);
      }
      return { ids, error: null };
    } catch (cause) {
      return { ids: null, error: `sessionQuery.listSessions() 抛错: ${String(cause?.message ?? cause)}` };
    }
  }

  /**
   * @param {string} sessionId
   * @param {object} [actor]
   * @param {{runningSnapshot?: object}} [options]
   *        `runningSnapshot` —— 由调用方（批量路径）预先取好的**新鲜**快照，批内复用。
   *        不传时本函数自己取一份新鲜快照（单条删除路径）。
   */
  async function deleteSession(sessionId, actor = { kind: "unknown" }, options = {}) {
    if (!isValidSessionId(sessionId)) {
      return fail("bad-request", "会话 id 不合法", "只接受字母、数字与连字符，长度 1–128，且以字母或数字开头。");
    }

    const existing = inFlight.get(sessionId);
    if (existing !== undefined) return existing; // 幂等：复用进行中的同一次请求

    const startedAt = Date.now();

    const officialRegistry = getService(ctx, "workspaceRegistry");
    const hasOfficialDelete = typeof officialRegistry?.deleteSession === "function";

    const task = (async () => {
      try {
        // 官方删除协议（DSH >= 0.4.0-0）：排队串行化、子代理谱系保护、后端能力检查、
        // 后代级联、workspace/session-stop 通知、跨进程写锁预留、只抹掉确认消失的 ID。
        if (!hasOfficialDelete) {
          return fail(
            "cleanup-unavailable",
            "当前宿主不支持官方会话删除协议（缺少 workspaceRegistry.deleteSession）",
            "需要 DeepSeek Harness >=0.4.0-0；请升级宿主后重试。",
          );
        }
        {
          const snapshot = probeTtl === 0 ? await freshRunningSnapshot() : (options.runningSnapshot !== undefined ? options.runningSnapshot : await freshRunningSnapshot());
          const probe = judgeRunning(snapshot, getService(ctx, "agents"), sessionId);
          if (config.requireIdleSession !== false && probe.running) {
            await audit.record({
              actor,
              sessionId,
              phase: "refused",
              reason: probe.source,
              result: { ok: false, code: "refused" },
            });
            return fail("refused", "会话正在运行，请先停止再删除", "在会话里停止当前回复，或关闭该会话，然后重试删除。");
          }

          titleCache.delete(sessionId);
          const alt = alternateIdSpelling(sessionId);
          if (alt !== null) titleCache.delete(alt);

          try {
            // 返回值是已确认消失的 ID 数组（含后代），不是布尔值；空数组也是真值。
            const deletedIds = await officialRegistry.deleteSession(sessionId);
            const ids = Array.isArray(deletedIds) ? deletedIds : [];
            if (!ids.includes(sessionId)) {
              await audit.record({
                actor,
                sessionId,
                phase: "official-delete-incomplete",
                result: { ok: false, code: "delete-failed", deletedIds: ids },
              }).catch(() => {});
              return fail("delete-failed", "官方删除未确认目标会话已消失", "宿主返回的结果不含该会话，请检查持久化后端与写锁占用后重试。");
            }

            const cache = options.skipCacheCleanup === true ? { count: 0, paths: [], skipped: [], skippedDetails: [], failures: [], error: null, degradations: [] } : await cleanupDeletedProjectionCaches(ids);
            const degradations = [...(cache.degradations ?? [])];
            invalidateListCache();
            const value = {
              sessionId,
              deletedIds: ids,
              detached: true,
              detach: "detached",
              deletedCount: ids.length,
              keptWorkspaceMembership: false,
              removedPaths: [],
              cacheFiles: cache.count,
              cachePaths: cache.paths,
              skipped: cache.skipped,
              skippedDetails: cache.skippedDetails ?? [],
              failures: cache.failures ?? [],
              degradations,
              partial: degradations.length > 0,
              nothingDeleted: false,
              runtime: {
                home: dshHome(),
                sessionsRoot: sessionsRoot(),
                isInsideGuard: isInside(sessionsRoot(), sessionsRoot()),
                runningProbe: probe.source,
                runningProbeAvailable: probe.available,
                runningProbeFresh: options.runningSnapshot === undefined,
                deletionProtocol: "workspaceRegistry.deleteSession",
              },
              tookMs: Date.now() - startedAt,
              complete: degradations.length === 0,
            };
            const auditResult = await audit.record({ actor, sessionId, result: { ok: true, ...value } });
            value.audit = { ok: auditResult.ok, path: auditResult.path, ...(auditResult.error ? { error: auditResult.error } : {}) };
            if (auditResult.ok !== true) {
              value.degradations.push({ step: "audit", reason: auditResult.error ?? "audit write failed" });
              value.partial = true;
              value.complete = false;
            }
            return { ok: true, value };
          } catch (error) {
            const message = String(error?.message ?? error);
            const name = typeof error?.name === "string" ? error.name : "";
            if (name === "WorkspaceUnknownSessionError") {
              // 幂等重删：不存在的目标按 noop 处理（HTTP 200、批量 outcome='noop'、不重试）。
              const value = {
                sessionId,
                deletedIds: [],
                detached: false,
                detach: "absent",
                deletedCount: 0,
                keptWorkspaceMembership: false,
                removedPaths: [],
                cacheFiles: 0,
                cachePaths: [],
                skipped: [],
                skippedDetails: [],
                failures: [],
                degradations: [],
                partial: false,
                nothingDeleted: true,
                runtime: { deletionProtocol: "workspaceRegistry.deleteSession" },
                tookMs: Date.now() - startedAt,
                complete: true,
              };
              invalidateListCache();
              let noopAudit;
              try { noopAudit = await audit.record({ actor, sessionId, result: { ok: true, ...value } }); } catch (e) { noopAudit = { ok: false, path: null, error: String(e?.message ?? e) }; }
              value.audit = noopAudit ? { ok: noopAudit.ok !== false, path: noopAudit.path ?? null, ...(noopAudit.error ? { error: noopAudit.error } : {}) } : { ok: true, path: null };
              if (value.audit.ok === false) { value.degradations.push({ step: "audit", reason: value.audit.error ?? "audit write failed" }); value.partial = true; value.complete = false; }
              return { ok: true, value };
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
            await audit.record({
              actor,
              sessionId,
              phase: "official-delete-failed",
              result: { ok: false, code, name, message },
            }).catch(() => {});
            return fail(code, message, hint);
          }
        }
      } catch (error) {
        const message = String(error?.message ?? error);
        log?.warn?.(`dialogue-cleanup: delete failed: ${message}`);
        await audit.record({ actor, sessionId, result: { ok: false, code: "internal", message } }).catch(() => {});
        return fail("internal", message, "查看宿主日志里 dialogue-cleanup 的记录，然后重试。");
      }
    })();
    // 在 set 之后注册清理，防止 try 内无 await 同步返回时 finally 先跑导致条目永久残留。
    task.then(() => { if (inFlight.get(sessionId) === task) inFlight.delete(sessionId); }, () => {
      if (inFlight.get(sessionId) === task) inFlight.delete(sessionId);
    });
    inFlight.set(sessionId, task);
    return task;
  }

  /**
   * 会话清单（给 slot 面板用；契约 §5.3.2）。
   *
   * 数据来源按权威性合并，缺哪个降级哪个：
   *   1. `sessionQuery.listSessions()` —— **完整逻辑语料**（含已归档 / 非活动的持久会话），
   *      返回 `SessionRecord { header, live, persisted }`，newest-first。这是清单主干。
   *   2. `sessionController.list()` —— 「可见行」的 `SessionSummary`，是 `running` / `blank` /
   *      `updatedAt` 的**唯一公开来源**。
   *   3. `sessionQuery.readTitleSnapshots(ids)` —— **一次调用批量取标题**（避免 N 次 RPC）；
   *      只对**当前页**取，读取量随页大小有界。
   *
   * 与上游的差别：上游让客户端自己 `POST /api/session.list` 拉目录、再按标题建 Map 猜 id
   * （同名标题就跳过，功能缺失）。这里由 Host 判定 `deletable` / `blockedReason`，UI 不猜。
   *
   * @param {object} [request] { query?, project?, running?, page?, pageSize?, sort? }
   */
  async function listSessions(request = {}) {
    const listStartedAt = Date.now();
    // 【PERF-03 A-02】阶段耗时指标。用 performance.now()（单调时钟）——
    // Date.now() 会被系统时间跳变影响，算 duration 可能得出负数或离谱值。
    // 每个请求一条结构化摘要，只记计数与耗时，**不记**标题文本/正文/cwd 路径。
    const perfT0 = performance.now();
    const perf = {
      sessionsMs: 0,
      runningStateMs: 0,
      titlesMs: 0,
      filterSortPageMs: 0,
      serializeMs: 0,
    };
    const reqId = `list-${(perfSeq += 1).toString(36)}-${Math.floor(perfT0).toString(36)}`;
    const sessionQuery = getService(ctx, "sessionQuery");
    const sessionController = getService(ctx, "sessionController");
    const registry = getService(ctx, "workspaceRegistry");

    const snap = await fetchCorpusSnapshot(request?.refresh === true);
    if (snap.emptyUnavailable) {
      return fail("cleanup-unavailable", "宿主缺少列出会话所需的服务", "当前运行时既没有 sessionQuery.listSessions()，也没有 sessionController.list()。");
    }
    const corpusSource = snap.corpusSource;
    const summarySource = snap.summarySource;
    const wsBySession = snap.wsBySession;
    const rows = new Map(snap.baseRows.map((base) => [base.sessionId, { ...base }]));

    // ── 4. 过滤 ──
    const query = typeof request?.query === "string" ? request.query.trim().toLowerCase() : "";
    const wantProject =
      typeof request?.project === "string" && request.project !== "" ? request.project : null;
    const wantRunning = typeof request?.running === "boolean" ? request.running : null;

    // 归档集合（见 readArchivedSessionIds 的取证说明）——读一次，供本页所有行复用。
    const archivedRead = readArchivedSessionIds(ctx);
    const archivedIds = archivedRead.ids;

    /**
     * 归档可见性 —— 取值照官方语义（`archivedFilter: 'default' | 'show' | 'only'`），
     * 但**默认值刻意与官方不同**。
     *
     * 官方 README 原文：视图选项「以一组显式三选一控制显隐：**隐藏已归档**（默认项）
     * 隐藏已归档 Session，**全部对话（显示已归档）**将其纳入列表，**仅显示已归档**
     * 则隐藏普通 Session」。
     *
     * 【为什么默认取 show 而不是官方的 default】
     * 本插件的用途是**清理磁盘**。归档 ≠ 删除 —— 归档会话仍完整占着磁盘，
     * 恰恰是需要被看见、被清理的对象。沿用官方「默认隐藏已归档」，
     * 会让用户看不到本该能删掉的会话（面板上那一栏还会显示「隐藏已归档」，
     * 用户得先手动切一下才能看到全部）。用户明确要求「默认显示已归档」。
     *
     * 与客户端的默认值保持一致（client.js 里 `archived: "show"`），
     * 违约会被 test/contract.test.mjs 的「两端默认值必须一致」断言拦下 ——
     * 避免出现「界面切换了但接口没切」这类只在特定路径复现的偏差。
     *
     * 归档行仍带 `archived: true`，UI 会打「已归档」徽标，与普通会话可区分。
     */
    const archivedFilter =
      request?.archived === "only" || request?.archived === "default" ? request.archived : "show";

    /**
     * 子代理可见性（`kind: 'all' | 'subagent' | 'main'`）。
     *
     * 【会话逻辑修正 · 这是「会话逻辑不对」的根因】
     * 官方 README 原文：「**侧边栏隐藏持久化摘要中带有 `origin: 'subagent'` 的行。**」
     * 依据：`SessionHeader { … origin?: 'subagent'; delegationDepth?: number }`
     * —— 子代理（subagent / teammate）会话在官方侧栏里**根本不出现在普通列表中**。
     *
     * 实测本机 39 条里 17 条 `origin === 'subagent'`（44%）：旧实现把它们全列出来，
     * 面板就被「You are doing a READ-ONLY…」「You are doing an adversarial…」这类
     * 子代理会话淹没，用户看到的清单与侧栏完全对不上。
     *
     * 但**完全隐藏也不行**：这些会话同样占磁盘、同样可能想清理，
     * 而且删除子代理会话正是本插件的用途之一。所以做成三选一，默认与官方一致：
     *   - `main`（默认）：只显示主会话 —— 与官方侧栏一致；
     *   - `subagent`：只看子代理会话 —— 本插件特有，便于批量清理它们；
     *   - `unknown`：只看**身份未知**的会话（摘要兜底行、两来源矛盾的行）——
     *     绝不把它们塞进主会话视图，也不假装它们是子代理，让用户自己判断；
     *   - `all`：全部显示 —— 排障/彻底清理用。
     */
    const kindFilter =
      request?.kind === "subagent" || request?.kind === "all" || request?.kind === "unknown"
        ? request.kind
        : "main";

    /**
     * 空会话可见性（`blank: 'hide' | 'show' | 'only'`）。
     *
     * 【这是「面板一屏（无标题）」的真正根因 —— 与标题读取无关】
     * 用户反复反馈「无标题还没解决」。取证结论：标题其实读得好好的
     * （55 条非空会话 55/55 都有标题），真正占满首屏的是**空会话** ——
     * 从未收到过任何用户消息的会话，日志只有 5 行初始化事件
     * （`session` / `permission/preset` / `sandbox/mode` / `approval/policy` /
     *  `subagent/model-selection-policy`，约 588 字节），既没有 `user/message`
     * 也没有 `session/title`。它们本来就不该有标题，但数量远比真会话多
     * （实测 254 条里 199 条），一行一条就把列表刷成一片「（无标题）」。
     *
     * 【官方语义（契约依据，非猜测）】
     * `@deepseek-ai/dsh-client-ui-workspace/lib/client.js` 的 `sessionVisible()`：
     *     `if (session.blank && session.id !== current) return false;`
     * 其上方注释原文：「Ordinary sessions are visible; among blank sessions,
     * only the current one is visible.」—— 官方侧栏默认**隐藏所有空会话**，
     * 只留当前选中的那一条（就是「新会话」占位行）。所以旧面板把 13 条空会话
     * 全列出来，与用户在自己侧栏里看到的东西完全对不上。
     *
     * 【为什么不照抄「只留当前那一条」】
     * 官方只留当前一条，是因为侧栏里空会话只是「新会话占位符」，没有清理价值。
     * 但本插件的用途是**清理磁盘**：空会话虽然小，同样是可删对象，用户明确
     * 想批量清掉它们。所以做成三选一，默认与官方一致（隐藏），另给显式出口：
     *   - `hide`（默认）：隐藏空会话 —— 与官方侧栏一致，首屏全是真会话；
     *   - `show`：与普通会话一起列 —— 排查/彻底清理用；
     *   - `only`：只看空会话 —— 专门批量删它们。
     * 默认值必须与客户端 `params.blank` 的默认值一致，否则会出现
     * 「界面切了但接口没切」的偏差（有测试钉住两端默认值）。
     */
    const blankFilter =
      request?.blank === "show" || request?.blank === "only" ? request.blank : "hide";

    // 【性能自查】一次性物化全库行，后面所有用途（筛选、计数、项目集合）都复用它。
    //
    // 原实现这里调用 `Array.from(rows.values())` 共 **3 次**（筛选 1 次 + 归档计数 1 次 +
    // 子代理计数 1 次），每次都为同一份 Map 重新分配一个数组。1000 行时是 3×1000 个引用的
    // 无谓分配；实测 Host 侧 CPU 很小（1000 行约 2 ms），所以这是**整洁性修复**而非关键提速，
    // 但顺手消掉不会让正确性变复杂：
    //   · `allRows` 保持**未过滤**（`items` 后续会被 filter 重新赋值成新数组，不会污染它，
    //     计数语义仍与之前完全一致 —— 都基于全库而非当前页）；
    //   · 用一次 for 循环取代三次 filter，三遍扫描合成一遍。
    const allRows = Array.from(rows.values());
    for (const row of allRows) row.archived = archivedIds.has(row.sessionId);

    /**
     * ── 3a. 会话分类：`main` / `subagent` / `unknown` ──
     *
     * 【缺陷】修复前只有两态：`row.subagent === true` 是子代理，其余**一律当主会话**。
     * 而摘要兜底分支（见第 2 步 else 分支）的会话没有身份证据，于是身份未知的行
     * 被静默归入主会话 —— 这正是「未分类会话混入主会话列表」。
     *
     * 【判定依据（DSH 契约，非猜测）】
     *  · `SessionHeader` 里 `delegationDepth` 是**必需**字段（非负安全整数），
     *    `origin` 仅在子代理会话上取 `'subagent'`，`parentSession` 指向直接父级；
     *    ——见 @deepseek-ai/dsh-session-format-v4 README 的「逻辑 header」表，
     *      以及官方侧栏语义「侧边栏隐藏持久化摘要中带有 `origin: 'subagent'` 的行」。
     *  · 因此**三项证据任一成立 ⇒ 子代理**：`origin==='subagent'`、`parentSession` 非空、
     *    `delegationDepth > 0`。
     *  · 反过来，「语料里存在且三项证据都不成立」⇒ 主会话：语料是**完整 header**，
     *    字段缺失即「没有该属性」，这是契约能明确判断的方向。
     *  · 「只见于摘要」⇒ **unknown**：摘要不透出 `delegationDepth`
     *    （`listFields()` 只有 parentSessionId / origin / cwd），缺一个证据字段就
     *    不能声称「全部证据都不存在」。**宁可标未知，也不猜成主会话。**
     *  · 两个来源的证据**可累加，不可相减**：`listFields()` 是条件展开
     *    （`...(header.origin === undefined ? {} : { origin: header.origin })`），
     *    所以「摘要里没有这个字段」只说明**它没被带出来**，不是反证。
     *    摘要只能**加**证据，不存在「摘要说主会话」这回事。
     *    （曾试图用「两来源矛盾 ⇒ unknown」把冲突隔离成未知，实测在项目身份
     *      组合用例上误判：语料明确是子代理、摘要只是没带 origin，被判成 conflict。
     *      既然缺失≠反证，该分支必然产生假冲突，已删除。）
     *
     * 【为什么不用「行数/标题/时间」这类旁证】任务书 §8 明令禁止：只有契约明确依据
     * 才能归为主会话。旁证会随宿主实现变化，且错判方向是把未知塞进主视图，代价最大。
     */
    const hasSubagentEvidence = (origin, parentSessionId, delegationDepth) =>
      origin === "subagent" ||
      (typeof parentSessionId === "string" && parentSessionId !== "") ||
      (typeof delegationDepth === "number" && delegationDepth > 0);

    for (const row of allRows) {
      const corpusEvidence = hasSubagentEvidence(
        row.origin,
        row.parentSessionId,
        row.delegationDepth,
      );
      const summaryEvidence = hasSubagentEvidence(row.summaryOrigin, row.summaryParent, null);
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

    /**
     * ── 3b. 项目身份：`/list` 里唯一权威的「项目」字段 ──
     *
     * 【缺陷】修复前三处口径不一致：
     *   · 筛选   `items.filter((row) => row.cwd === wantProject)` → 用 `row.cwd`
     *   · 选项   `projectSet.add(row.cwd)`                       → 用 `row.cwd`
     *   · 显示   `project: ws?.path ?? row.cwd ?? null`          → **优先 workspace 路径**
     * 只要 `session.cwd !== workspace.path`（工作区被移动/改名、会话在别的目录里创建过），
     * 界面上每行显示的路径就不在下拉框选项里 —— 用户看着「项目是 X」，却选不到 X。
     *
     * 【定案：cwd 权威，workspace.path 只作兜底】
     *  · 会话自己的 `cwd` 是**这一行**的固有事实，唯一且无歧义；
     *  · workspace 归属是**多对多**的（一个会话可被多个工作区列出），没有唯一路径；
     *  · 缺 workspace 元数据不该让会话丢掉项目身份，更不该丢行；
     *  · 选项集合本来就用 cwd 生成，沿用它可以避免「选项语义突变」。
     * 所以：`项目身份 = cwd（非空）?? workspace.path（非空）?? null`。
     *
     * 【同一项目的多种写法合并成一个显示值】
     * 规范化键相同的写法（Windows 下 `E:\A` 与 `e:/a`）视为同一个项目，并统一显示
     * **首个出现**的那个原始写法 —— 否则下拉框会出现两个看起来一样的选项，点哪条
     * 都只筛出一半会话。首个出现而非「最小字典序」，与上面工作区归属的规则一致。
     */
    const rawProjectOf = (row) => {
      if (typeof row.cwd === "string") {
        const cwd = row.cwd.trim();
        if (cwd !== "") return cwd;
      }
      const path = wsBySession.get(row.sessionId)?.path;
      return typeof path === "string" && path.trim() !== "" ? path.trim() : null;
    };

    // 规范键 → 该项目的显示值（首个出现的原始写法胜出）
    const projectDisplayByKey = new Map();
    for (const row of allRows) {
      const raw = rawProjectOf(row);
      row.projectKey = projectKey(raw);
      if (row.projectKey !== null && !projectDisplayByKey.has(row.projectKey)) {
        projectDisplayByKey.set(row.projectKey, raw);
      }
    }
    // 显示值必须用**已确定的代表值**，不能直接用本行自己的写法，否则同一项目在
    // 列表里会出现两种拼写、而其中一种在下拉框里选不到。
    for (const row of allRows) {
      row.project = row.projectKey === null ? null : projectDisplayByKey.get(row.projectKey);
    }

    const perfFilterT0 = performance.now();
    let items = allRows;
    // 【关键词过滤挪到第 4b 步】原来它在这里、且在取标题**之前** ——
    // 于是「按标题搜」永远搜不到（title 那时恒为 null）。UI 的占位文案
    // 明明写着「搜索标题、会话 id 或项目路径」（实测：中文关键词一律 0 条）。
    // 结构性筛选（项目/状态/类型/归档）不依赖标题，留在原地先做，
    // 把需要标题的行数压到最小；关键词留到标题补齐之后再判（见 4b）。
    // 项目筛选与「选项」「显示」用**同一个规范键**比较（见 projectKey / 3b 说明）。
    // `request.project` 为空串时 wantProject 为 null（既有语义：不筛选）；
    // 归一化后为 null（比如全是空白）同样按「不筛选」处理，不能筛出一个空集合。
    const wantProjectKey = projectKey(wantProject);
    if (wantProjectKey !== null) {
      items = items.filter((row) => row.projectKey === wantProjectKey);
    }
    if (wantRunning !== null) items = items.filter((row) => row.running === wantRunning);
    // 会话类型四选一：默认只显示主会话（与官方侧栏一致）。
    // **显式比较 `classification === 'main'`，不再用 `row.subagent !== true`** ——
    // 后者会把「身份未知」也算成主会话（未分类会话混入主会话列表的根因）。
    if (kindFilter === "main") items = items.filter((row) => row.classification === "main");
    else if (kindFilter === "subagent")
      items = items.filter((row) => row.classification === "subagent");
    else if (kindFilter === "unknown")
      items = items.filter((row) => row.classification === "unknown");
    // 归档三选一（与官方一致）：default 隐藏归档；show 全都要；only 只要归档。
    if (archivedFilter === "default") items = items.filter((row) => row.archived !== true);
    else if (archivedFilter === "only") items = items.filter((row) => row.archived === true);
    // 空会话三选一（见上面 blankFilter 的取证）：默认隐藏，与官方侧栏一致。
    //
    // 【为什么这里要顺手数一遍，而不是复用后面的全库 `blankTotal`】
    // `blank.total` 是**全库**口径（和 `archived.total` 同构，用于「库里一共有多少条」）。
    // 但界面那句话是「**本次**已隐藏 N 条空会话」—— 用户看到的必须是**这个视图**
    // 少了多少条。两者在 `kind=all` 下刚好相等，一加上 `kind` / `project` 筛选就分叉：
    // 实测 `kind=main&blank=hide` 全库 13 条、本视图只藏了 12 条（差的第 13 条是子代理
    // 会话，本来就被 kind 滤掉了），提示条会报 13。数字大一点看着不严重，但它是在
    // 「告诉用户刚才消失了什么」，报多了等于谎报 —— 而这一整轮修复的起点就是
    // 「界面说的话和事实对不上」。
    // 注意计数点在**其它筛选全部生效之后、空会话筛选之前**，且必须在 `items`
    // 被重新赋值前取，否则统计的是过滤后的集合。
    let blankHiddenInView = 0;
    if (blankFilter === "hide") {
      for (const row of items) if (row.blank === true) blankHiddenInView += 1;
      items = items.filter((row) => row.blank !== true);
    } else if (blankFilter === "only") {
      items = items.filter((row) => row.blank === true);
    }

    // ── 5. 排序（默认按最后活动倒序，回退创建时间） ──
    //
    // 【性能修正 · 实测】原来用 `String(k).localeCompare(...)`。本机基准：
    //   5000 行 ISO-8601 字符串，localeCompare 15 ms vs 直接 `<`/`>` 比较 1 ms（约 15 倍）。
    // 这里的两个 key（createdAt / updatedAt）在**上游就已经是 `toISOString()` 的结果**
    // （见本函数第 2 步的 `new Date(...).toISOString()`），而 ISO-8601 的定长格式保证
    // **字典序 == 时间序**，因此完全不需要 locale 感知比较。
    // 降序只需要把比较结果反向。key 仍先归一化成字符串（`?? ""` 兜底 null/undefined），
    // 与原来的 `String(k ?? "")` 语义一致。
    const sort = request?.sort === "created" ? "created" : "activity";
    const sortKey = (row) => {
      const value = sort === "created" ? row.createdAt : (row.updatedAt ?? row.createdAt);
      return typeof value === "string" ? value : "";
    };
    items.sort((a, b) => {
      const ka = sortKey(a);
      const kb = sortKey(b);
      // 降序：b 在前。相等时返回 0（与原来 localeCompare 返回 0 一致）。
      if (ka === kb) return 0;
      return ka < kb ? 1 : -1;
    });
    // 【PERF-03 A-02】过滤 + 排序到此结束（分页是 O(1) slice，计入也几乎为 0）。
    perf.filterSortPageMs = performance.now() - perfFilterT0;

    // ── 5b. 标题预算与补齐工具（关键词匹配与当前页显示共用）──
    //
    // 【实测修复 · 「搜索标题」曾是句空话】旧实现把关键词过滤放在取标题**之前**，
    // 那一刻 `row.title` 恒为 null —— UI 占位文案明明写着「搜索标题、会话 id 或
    // 项目路径」（实测：中文关键词在存在同名标题的库上一律返回 0 条）。
    // 标题 65 ms/条，且磁盘取证表明**必须解压整份会话日志**（session 目录里只有
    // `session.v4.jsonl.zstd`，没有任何独立标题索引；宿主 `foldSessionTitle` 是
    // `events.findLast(type === "session/title")`），所以不能无条件为全库补齐。
    // 定这条规矩，两头都不吃亏：
    //   1. 结构性筛选（项目/状态/类型/归档，均不依赖标题）已在上面把候选集压到最小；
    //   2. 先排序（最新活动在前），标题预算优先花在**最可能出现在首页**的行上；
    //   3. 按 `titleLimit` 预算补标题：缓存命中 = 零成本；
    //   4. 预算外的行只按廉价字段（id / 路径 / 工作区名）匹配，并且超出量如实计入
    //      `titles.truncated` 上报给界面提示「结果可能不完整」——
    //      静默漏报才是这条 bug 的原罪，宁可如实降格也不可假装搜过。
    const titleStat = { requested: 0, cached: 0, fetched: 0, failed: 0, truncated: 0, skipped: false };
    const ttl = Number.isInteger(config.titleCacheTtlMs) ? config.titleCacheTtlMs : 300000;
    const concurrency = Math.min(Math.max(Number.isInteger(config.titleFetchConcurrency) ? config.titleFetchConcurrency : 4, 1), 16);
    const titleLimit = Number.isInteger(config.titleLimit) ? Math.max(config.titleLimit, 0) : 100;
    // 搜索的**独立**标题预算（见 config.js 的取证：否则搜索会给整个候选集折叠标题，
    // 冷缓存 25 条实测 1059 ms；库变大就是秒级）。搜索是「为匹配而付的额外成本」，
    // 不该随候选集规模线性膨胀。预算外仍按 id/路径/工作区名匹配，并如实进 truncated。
    const titleSearchLimit = Number.isInteger(config.titleSearchLimit)
      ? Math.max(config.titleSearchLimit, 0)
      : 40;

    /**
     * 给一批行补齐标题：缓存（titleCacheTtlMs）→ 未命中分片并发（titleFetchConcurrency）
     * → 超预算部分如实计入 truncated。计数累积进 titleStat（搜索与当前页两趟共用）。
     * 原内联实现的全部行为逐字保留，只是抽成了可复用的两趟调用。
     *
     * 【计数去重】带关键词的请求会走两趟（先给候选集补、再给当前页补），
     * 同一行可能出现在两趟里。titleStat 是「这次请求读标题的代价」，
     * 不是「趟数之和」—— 用一个按请求的 Set 保证每个 sessionId 只计一次，
     * 否则界面的「命中 N」会翻倍虚报。
     */
    const counted = new Set();
    const overBudget = new Set();
    /**
     * 「标题已确认不存在」的 id 集合 —— 只收**宿主明确答复过**的行。
     *
     * 【为什么必须和「没读到」分开】两者在数据上都是 `title: null`，但含义相反：
     *   · 已确认 → 宿主翻完日志也没有 `session/title` 事件（实测例：
     *     `d33c9459-…` 是子代理会话，日志 10 行只有 turn/start、turn/end，
     *     `titleInput.count === 0`）。**重试一百次也是 null**，界面该给稳定占位。
     *   · 没读到 → 落在标题预算之外（titleLimit），或这一批 RPC 失败。
     *     **下一次刷新可能就有了**，界面该给「未取到」而不是「本来没有」。
     * 混成一个状态会让用户对着一条永远不会有标题的空壳反复点刷新，
     * 也会把真正的读取失败伪装成「这会话本来就没标题」—— 两种都是撒谎。
     * 填法只有两个来源：①本次 `readTitleSnapshots` 成功答复的 id；
     * ②`titleCache` 里已有的负结果（负结果**只在成功答复时**才写进缓存，
     *   见下面的 `titleCache.set`，所以缓存里有条目就等于「确认过」）。
     */
    const titleConfirmed = new Set();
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
      const missing = [];
      const seenIds = new Set();
      for (const row of target) {
        const id = row.sessionId;
        if (seenIds.has(id)) continue;
        seenIds.add(id);
        const hit = titleCache.get(id);
        if (hit !== undefined) {
          if (hit.title !== null) row.title = hit.title;
          else titleConfirmed.add(id);
          if (ttl > 0 && now - hit.at < ttl) { if (!counted.has(id)) { counted.add(id); titleStat.requested += 1; titleStat.cached += 1; } continue; }
        }
        missing.push(row);
      }
      if (limit === 0 || typeof sessionQuery?.readTitleSnapshots !== "function") {
        titleStat.skipped = limit === 0;
        for (const row of missing) overBudget.add(row.sessionId);
        titleStat.truncated = overBudget.size;
        return;
      }
      const wanted = missing.slice(0, limit);
      for (const row of wanted) { if (!counted.has(row.sessionId)) { counted.add(row.sessionId); titleStat.requested += 1; } }
      for (let index = wanted.length; index < missing.length; index += 1) overBudget.add(missing[index].sessionId);
      titleStat.truncated = overBudget.size;
      const stale = wanted;
      // ② 需要刷新/新取的，按并发数均分成片，并行取。
      if (stale.length > 0) {
        const ids = stale.map((row) => row.sessionId);
        const shards = Math.min(concurrency, ids.length);
        const groups = Array.from({ length: shards }, () => []);
        ids.forEach((id, index) => groups[index % shards].push(id));

        const parts = await Promise.all(
          groups.map(async (group) => {
            const collected = [];
            /**
             * 【PERF-03 B-01】single-flight：同一条 id 若已有请求正在读，直接复用它
             * 的 Promise，不再重复发起。这正是「8 并发读 400 条、实需 50 条」的修法。
             *
             * 每个 id 单独判重（而不是按分片判重）：两个并发请求即使分片方式不同，
             * 只要 id 集合有重叠就能复用。
             */
            const pending = [];
            const needFetch = [];
            // 【计数正确性】去重后「一个 RPC 失败」代表 needFetch 里**每一条**都失败了。
            // 若按 RPC 计数，10 条失败会被记成 1 条 —— 界面的「失败 N」就少报了 9 倍。
            // 记下每组 id → 该组是否失败，供下面按 id 逐条累加。
            const failedIds = new Set();
            for (const id of group) {
              const existing = titleInFlight.get(id);
              if (existing !== undefined) {
                pending.push(existing);
              } else {
                needFetch.push(id);
              }
            }

            if (needFetch.length > 0) {
              // 一个分片一次 RPC（保持原有批量语义：宿主按数组收，内部串行）。
              const promise = (async () => {
                try {
                  const results = await sessionQuery.readTitleSnapshots(needFetch);
                  if (Array.isArray(results)) return results;
                  for (const id of needFetch) failedIds.add(id);
                  return needFetch.map((id) => ({ sessionId: id, status: "rejected" }));
                } catch {
                  for (const id of needFetch) failedIds.add(id);
                  return needFetch.map((id) => ({ sessionId: id, status: "rejected" }));
                }
              })();
              // 先登记再 await：让同一 tick 内的其他请求也能命中这张表。
              for (const id of needFetch) titleInFlight.set(id, promise);
              pending.push(promise);
              // 【关键】读完立刻清表 —— 无论成功还是失败。
              // 失败也必须清，否则会把「读失败」永久缓存成「没有标题」，
              // 之后再也不重试（任务书 §4-B-01 明确禁止）。
              promise.finally(() => {
                for (const id of needFetch) {
                  if (titleInFlight.get(id) === promise) titleInFlight.delete(id);
                }
              });
            }

            for (const p of pending) {
              const results = await p;
              if (Array.isArray(results)) collected.push(...results);
            }
            // 把「确实失败的 id」一起带出去：failedIds 由本分片发起的那次 RPC 填充，
            // 复用别人 Promise 的 id 也会从 results 的 rejected 状态里被下面计到。
            return { collected, failedIds };
          }),
        );

        const at = Date.now();
        // 按 id 去重计数：一个 RPC 失败会为它的**每一条** id 产生 rejected 结果，
        // 但并发下同一条 id 可能从多个分片被看到（复用同一 Promise），
        // 所以用 Set 保证每条 id 只计一次失败 / 一次成功。
        const seenFailed = new Set();
        const seenFetched = new Set();
        for (const part of parts) {
          const collected = Array.isArray(part) ? part : (part?.collected ?? []);
          for (const result of collected) {
            const id = result?.sessionId;
            if (typeof id !== "string") continue;
            if (result?.status !== "fulfilled") {
              // 【计数正确性】按 id 计，不按 RPC 计；同一条 id 只计一次。
              if (!seenFailed.has(id)) {
                seenFailed.add(id);
                titleStat.failed += 1;
              }
              continue;
            }
            if (seenFetched.has(id)) continue;
            seenFetched.add(id);
            const title = result?.value?.title?.title;
            const normalized = typeof title === "string" && title !== "" ? title : null;
            // 走到这里说明宿主**成功答复**了这条 id：答复里没有标题就是「确认没有」，
            // 与「预算外/失败」必须区分（见 titleConfirmed 的说明）。
            titleConfirmed.add(id);
            // 无标题也要缓存（负结果），否则每次刷新都会重复付出这 65 ms。
            titleCache.set(id, { title: normalized, at });
            titleStat.fetched += 1;
            const row = rows.get(id);
            if (row !== undefined && normalized !== null) row.title = normalized;
          }
        }
      }

      if (titleCache.size > 5000) {
        const cutoff = Date.now() - Math.max(ttl, 60000) * 4;
        for (const [key, entry] of titleCache) {
          if (entry.at < cutoff) titleCache.delete(key);
        }
      }
    }

    // ── 5c. 关键词过滤（id / 标题 / 项目路径 / 工作区名，全部参与匹配）──
    if (query !== "") {
      // 用**搜索专属**预算（titleSearchLimit），不是 titleLimit：搜索不该为整个候选集
      // 折叠标题（实测 pageSize=5 的搜索仍 requested=25、冷缓存 1059 ms）。
      await ensureTitles(items, titleSearchLimit);
      // 关键词匹配「项目路径」时匹配的是**显示的那个项目身份**（`row.project`），
      // 不是 `row.cwd` —— 否则用户把界面上显示的路径复制来搜会搜不到（两者可能不同）。
      items = items.filter((row) => {
        const ws = wsBySession.get(row.sessionId);
        return (
          row.sessionId.toLowerCase().includes(query) ||
          String(row.title ?? "").toLowerCase().includes(query) ||
          String(row.project ?? "").toLowerCase().includes(query) ||
          String(ws?.title ?? "").toLowerCase().includes(query)
        );
      });
    }

    // ── 6. 分页（契约 §5.3.2：{ total, page:{page,pageSize,pages}, items }） ──
    const total = items.length;
    const pageSizeRaw = Number.isInteger(request?.pageSize) ? request.pageSize : 50;
    const pageSize = Math.min(Math.max(pageSizeRaw, 1), 200);
    const pages = Math.max(1, Math.ceil(total / pageSize));
    const pageRaw = Number.isInteger(request?.page) ? request.page : 1;
    const page = Math.min(Math.max(pageRaw, 1), pages);
    const slice = items.slice((page - 1) * pageSize, page * pageSize);

    // ── 7. 当前页标题（无关键词时这是唯一一趟；有关键词时本页多数已命中缓存）──
    await ensureTitles(slice);

    // ── 8. 判定 deletable / blockedReason（Host 判定，UI 不猜） ──
    const requireIdle = config.requireIdleSession !== false;

    // 【PERF-03 A-02】序列化 = 响应对象构建（out 映射 + 计数聚合）。
    const perfSerializeT0 = performance.now();
    const out = slice.map((row) => {
      const ws = wsBySession.get(row.sessionId);
      const blockedReason =
        requireIdle && row.running ? "会话正在运行，请先停止再删除" : null;
      return {
        sessionId: row.sessionId,
        title: row.title,
        // 【为什么需要这一列】`title: null` 有三种完全不同的成因，界面此前把它们
        // 一律渲染成「（无标题）」，于是「空会话」和「读过但没读到」长得一模一样：
        //   · ready    —— 有标题（正常）；
        //   · blank    —— 宿主 `blank: true`，这条会话**从未收到过任何用户消息**
        //                 （日志只有 session/permission/sandbox 等初始化事件，
        //                  实测 254 条里 199 条属此类），它本来就不该有标题；
        //   · empty    —— 非空会话，宿主**明确答复过「没有标题」**（翻完日志也没有
        //                 `session/title` 事件，例如只跑了 turn/start→turn/end 的子代理
        //                 会话，实测 `d33c9459-…`）。重试无用，给稳定占位；
        //   · unread   —— 非空会话，本次**没读到**（落在标题预算 titleLimit 之外，
        //                 或这一批 readTitleSnapshots 失败）。刷新一下可能就有了。
        // 后两者必须分开：混成一个状态，要么让用户对着永远不会有标题的行反复刷新，
        // 要么把真正的读取失败伪装成「本来就没标题」—— 两种都是撒谎。
        titleState:
          row.title !== null && row.title !== ""
            ? "ready"
            : row.blank === true
              ? "blank"
              : titleConfirmed.has(row.sessionId)
                ? "empty"
                : "unread",
        project: row.project,
        workspaceTitle: ws?.title ?? null,
        running: row.running,
        blank: row.blank,
        live: row.live,
        persisted: row.persisted,
        // 归档状态（来自 workspace 存储领域；见 readArchivedSessionIds）。
        // UI 据此显示「已归档」徽标，并说明归档不会删除会话。
        archived: row.archived === true,
        // 会话分类（main | subagent | unknown）与判定依据（corpus | summary |
        // corpus+summary | conflict）。**unknown 是一等公民**：界面必须能显示它、
        // 能单独筛它，用户据此判断这一行该不该删 —— 而不是被静默当成主会话。
        classification: row.classification,
        classificationSource: row.classificationSource,
        // 兼容字段：旧的布尔口径保留，但语义收紧为「已确证是子代理」。
        // 未知分类既不是 subagent 也不是 main，因此这里是 false。
        subagent: row.classification === "subagent",
        delegationDepth: row.delegationDepth ?? null,
        parentSessionId: row.parentSessionId ?? null,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
        deletable: blockedReason === null,
        blockedReason,
      };
    });

    // 归档计数 / 三类会话计数：都基于**全库** allRows（未受当前筛选影响），
    // 供界面显示「已归档 N」「主会话 N / 子代理 N / 未分类 N」并让四选一有明确语义。
    // 复用上面那一份物化结果，不再为同一份 Map 重新分配两次数组。
    let archivedTotal = 0;
    let mainTotal = 0;
    let subagentTotal = 0;
    let unknownTotal = 0;
    let archivedAgentTotal = 0;
    // 空会话总数（全库）：界面据此说明「已隐藏 N 条空会话」，避免用户以为会话丢了。
    let blankTotal = 0;
    for (const row of allRows) {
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

    // 【PERF-03 A-02】结构化摘要：每请求一条，只含计数与耗时。
    // 不记标题文本 / 会话正文 / cwd 路径 —— 诊断不需要它们，记了反而是隐私风险。
    // 耗时全部由 performance.now() 差值得出（单调时钟）。
    perf.serializeMs = performance.now() - perfSerializeT0;
    perf.totalMs = performance.now() - perfT0;
    log?.debug?.(
      `dialogue-cleanup: list ${reqId} ` +
        `total=${perf.totalMs.toFixed(1)}ms ` +
        `sessions=${perf.sessionsMs.toFixed(1)}ms ` +
        `runningState=${perf.runningStateMs.toFixed(1)}ms ` +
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
        projects: Array.from(projectDisplayByKey.values()).sort(),
        sources: { corpus: corpusSource, summary: summarySource },
        // 归档三选一的回显 + 全库归档计数（未受筛选影响，便于界面提示）。
        archived: {
          filter: archivedFilter,
          total: archivedTotal,
          known: archivedRead.known,
          subagentTotal: archivedAgentTotal,
        },
        // 会话分类四选一的回显 + 全库三类计数。
        // 官方侧栏默认隐藏子代理行；这里如实报告隐藏了多少主会话之外的会话
        // （子代理 N + 未分类 N），避免用户以为会话丢了、也避免把未知当主会话。
        kind: {
          filter: kindFilter,
          mainTotal,
          subagentTotal,
          unknownTotal,
        },
        // 空会话三选一的回显 + 空会话计数。
        //
        // 两个数字，语义不同，界面必须用对：
        //  · `total`          —— **全库**空会话数（不受任何筛选影响，与 `archived.total`
        //                        同构）。回答「库里一共有多少条空会话」。
        //  · `hiddenInView`   —— **本次这个视图**实际藏掉的条数（已扣除 kind / project /
        //                        archived / running 等其它筛选）。回答「你刚才看着的列表
        //                        里消失了多少条」。
        // 只有 `filter === 'hide'` 时 `hiddenInView` 才有意义；`show` / `only` 恒为 0
        // （`only` 档一条都没藏，`show` 档全都显示）。界面提示条必须用 `hiddenInView`，
        // 用 `total` 会在带筛选的视图里多报（实测 kind=main 时 13 vs 12）。
        blank: {
          filter: blankFilter,
          total: blankTotal,
          hiddenInView: blankHiddenInView,
        },
        // 取标题的成本明细：界面可据此说明「为什么这次快/慢」。
        titles: titleStat,
        tookMs: Date.now() - listStartedAt,
      },
    };
  }


  function capabilities() {
    const sessionController = getService(ctx, "sessionController");
    const registry = getService(ctx, "workspaceRegistry");
    const officialDelete = typeof registry?.deleteSession === "function";
    return {
      officialDeleteSession: officialDelete,
      detachLive: officialDelete,
      detachLiveEntry: officialDelete,
      detachWorkspaces: typeof registry?.list === "function",
      clearRegistryRecords: officialDelete,
      // 不再手工 rm 会话历史目录；只保留派生投影缓存补删。
      removeArtifacts: false,
      removeProjectionCache: true,
      listSessions: typeof sessionController?.list === "function",
      listCorpus: typeof getService(ctx, "sessionQuery")?.listSessions === "function",
      titles: typeof getService(ctx, "sessionQuery")?.readTitleSnapshots === "function",
      archivedFilter: Array.isArray(registry?.archivedSessionIds) || (() => {
        const domain = getService(ctx, "storageDomain");
        try { return typeof domain?.get === "function" && domain.get("workspace")?.global?.get?.() !== undefined; } catch { return false; }
      })(),
      runningProbe: typeof sessionController?.list === "function" ? "sessionController.list" : "agents.get",
      publicStopIdleAgent: false,
      // 官方删除协议内建 reserveDeletion 跨进程写锁预留。
      publicSessionLock: officialDelete,
      preDeleteRecheck: false,
      // 侧栏事件由官方 session/disposed 与 workspace/session-deleted 链路发出，插件不伪造。
      announceRemoval: false,
    };
  }

  // 仅做「在途 Promise 合并」：并发请求共享一次拉取，settle 后立即清空，不跨请求缓存旧快照。
  // 这样并发请求省掉重复全量读取，而外部新建/归档/改标题后下一次查询永远读到最新状态。
  function fetchCorpusSnapshot(bypass = false) {
    if (!bypass && listSnapshotCache !== null) return listSnapshotCache.promise;
    const sessionQuery = getService(ctx, "sessionQuery");
    const sessionController = getService(ctx, "sessionController");
    const registry = getService(ctx, "workspaceRegistry");
    const perf = { sessionsMs: 0, runningStateMs: 0 };
    const promise = (async () => {
    // ── 1 + 2. 两份**互相独立**的数据源，并行取 ──
    //
    // 【性能自查】原来是串行 `await`：
    //     ① sessionQuery.listSessions()   （语料，实测含读盘）
    //     ② sessionController.list()      （摘要，live 上约 100 ms 底噪）
    // 但 ② **不依赖** ① 的结果 —— 两者只是分别被合并进同一个 rows 表。
    // 串行时 ② 要等 ① 完全结束才开始，那段等待是纯浪费。
    // 实测（语料 8 ms / 摘要 100 ms 的模拟）：串行 138 ms → 并行下界 100 ms，**省约 36 ms**。
    //
    // 两者仍是**各自独立的 try/catch**，降级语义完全不变：
    // 任一失败只影响它自己的来源标记，不会把另一个也拖挂。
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
            title: null,
            cwd: typeof record?.header?.cwd === "string" ? record.header.cwd : null,
            live: record?.live === true,
            persisted: record?.persisted === true,
            running: false,
            blank: false,
            // 【分类证据 · 见第 3a 步】这里只**记录原始证据**，不在这里下结论。
            // 修复前这里直接写 `subagent: origin === 'subagent'`，等于把「没有 origin」
            // 当成「主会话」—— 对摘要兜底行（没有 origin 字段）就变成静默误判。
            // 依据：`SessionHeader { version, id, createdAt, isSeeded, delegationDepth,
            // cwd?, parentSession?, origin?, agentPreset? }`，其中 `origin` 仅在子代理
            // 会话上取 `'subagent'`（见 @deepseek-ai/dsh-session-format-v4 的逻辑 header 表）。
            origin: typeof record?.header?.origin === "string" ? record.header.origin : null,
            // 来源标记：这一行在权威语料里存在 / 在摘要里出现过。
            inCorpus: true,
            inSummary: false,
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
            createdAt:
              typeof record?.header?.createdAt === "number"
                ? new Date(record.header.createdAt).toISOString()
                : null,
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
        const updatedAt =
          typeof item?.updatedAt === "number" ? new Date(item.updatedAt).toISOString() : null;
        const existing = rows.get(id);
        // 【摘要侧证据】`listFields()` 只透出 parentSessionId / origin / cwd 三个字段
        // （见 @deepseek-ai/dsh-api-session-controller/lib/types/list.js 的 listFields），
        // **不透出 delegationDepth** —— 这也是「摘要单源不足以判 main」的契约级原因之一：
        // 缺少一个证据字段，就不能声称「已检查全部证据且都没有」。
        const summaryOrigin = typeof item?.origin === "string" ? item.origin : null;
        const summaryParent =
          typeof item?.parentSessionId === "string" && item.parentSessionId !== ""
            ? item.parentSessionId
            : null;
        if (existing !== undefined) {
          existing.running = running;
          existing.blank = blank;
          existing.updatedAt = updatedAt;
          existing.inSummary = true;
          existing.summaryOrigin = summaryOrigin;
          existing.summaryParent = summaryParent;
          if (existing.cwd === null && typeof item?.cwd === "string") existing.cwd = item.cwd;
        } else {
          // 语料里没有（理论上不该发生）——仍然列出，避免漏行。
          //
          // 【缺陷修复】这条兜底行**没有身份证据**：它只来自摘要，而摘要不透出
          // delegationDepth，也(可能)不带 origin。修复前这里根本没写 `subagent`，
          // 于是 `row.subagent !== true` 恒真 —— 身份未知的会话被当成主会话，
          // 直接混进默认视图。现在如实标成 unknown（见第 3a 步）。
          rows.set(id, {
            sessionId: id,
            title: null,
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
            inSummary: true,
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
        const info = { workspaceId: ws?.id ?? null, title: ws?.title ?? null, path: ws?.path ?? null };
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

      return Object.freeze({ baseRows: Object.freeze(Array.from(rows.values(), (r) => Object.freeze({ ...r }))), corpusSource, summarySource, wsBySession });
    })();
    listSnapshotCache = { promise };
    const clear = () => { if (listSnapshotCache?.promise === promise) listSnapshotCache = null; };
    promise.then(clear, clear);
    return promise;
  }

  async function cleanupDeletedProjectionCaches(deletedIds) {
    if (config.removeProjectionCache !== true) return { count: 0, paths: [], skipped: [], skippedDetails: [], failures: [], error: null, degradations: [] };
    const ids = [...new Set((Array.isArray(deletedIds) ? deletedIds : []).filter((id) => isValidSessionId(id)))];
    if (ids.length === 0) return { count: 0, paths: [], skipped: [], skippedDetails: [], failures: [], error: null, degradations: [] };
    let table = null;
    try {
      const domain = getService(ctx, "storageDomain")?.get?.("session_projcache");
      if (domain && typeof domain.table === "function") {
        const c = domain.table("sessions");
        if (c && typeof c.deleteMany === "function") table = c;
      }
    } catch { table = null; }
    const degradations = [];
    const failures = [];
    let count = 0;
    if (table !== null) {
      const keys = new Set(ids);
      if (config.matchAlternateIdSpelling === true) {
        const altCandidates = [...new Set(ids.map((id) => alternateIdSpelling(id)).filter((alt) => typeof alt === "string" && !keys.has(alt)))];
        const presentAlts = altCandidates.filter((alt) => { try { return table.get(alt) !== undefined; } catch { return false; } });
        if (presentAlts.length > 0) {
          const persisted = await readPersistedSessionIdsDetailed();
          if (persisted.ids !== null) { for (const alt of presentAlts) if (!persisted.ids.has(alt)) keys.add(alt); }
        }
      }
      const allKeys = [...keys];
      for (let i = 0; i < allKeys.length; i += 100) {
        const chunk = allKeys.slice(i, i + 100);
        try { count += Number(await table.deleteMany(chunk)) || 0; }
        catch (error) { const reason = String(error?.message ?? error); failures.push(...chunk.map((k) => k + " :: " + reason)); degradations.push({ step: "projectionCache", reason }); }
      }
      return { count, paths: [], skipped: [], skippedDetails: [], failures, error: failures.length > 0 ? failures.join("; ") : null, degradations };
    }
    let persistedIds = null;
    if (config.matchAlternateIdSpelling === true) persistedIds = (await readPersistedSessionIdsDetailed()).ids;
    const known = persistedIds !== null ? makeKnownSessionProbe(new Set(), persistedIds) : null;
    const mergedPaths = [];
    const skipped = [];
    const skippedDetails = [];
    for (const id of ids) {
      const r = await removeProjectionCache(id, { matchAlternateIdSpelling: config.matchAlternateIdSpelling === true, isKnownSession: known });
      count += r.count; mergedPaths.push(...(r.paths ?? [])); failures.push(...(r.failures ?? [])); skipped.push(...(r.skipped ?? [])); skippedDetails.push(...(r.skippedDetails ?? []));
      if (r.error !== null && r.error !== undefined) degradations.push({ step: "projectionCache", reason: r.error, failures: r.failures ?? [] });
    }
    return { count, paths: mergedPaths, skipped, skippedDetails, failures, error: failures.length > 0 ? failures.join("; ") : null, degradations };
  }

  return {
    deleteSession,
    listSessions,
    cleanupDeletedProjectionCaches,
    capabilities,
    /**
     * 给**批量**路径用的新鲜运行态快照：整批取一次，批内复用（O(1) 次探测），
     * 但内容一定是刚刚取到的（不吃可能来自上次请求的 TTL 缓存）。
     * 见 deleteSession 的 `options.runningSnapshot`。
     */
    freshRunningSnapshotForBatch: () => freshRunningSnapshot(),
    /** 供 /status 与测试观察探测新鲜度语义。 */
    probeTtlMs: probeTtl,
  };
}
