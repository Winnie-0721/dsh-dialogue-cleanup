/**
 * 插件配置（R-13：用户可调的值必须做成 Config，用户的 patch 层在升级后存活）。
 *
 * ─── Config 必须是**原生 Schemastery schema**，不能只实现 `~standard` ──
 * 早期版本自己拼了一个可调用对象，挂上 `~standard`、`validate`、`meta = {}` 和
 * JSON Schema 的 `type`/`properties`/`toJSON`。Cordis 校验配置时确实只读
 * `Config['~standard'].validate`，所以插件看起来能加载；但 DSH 0.3 的
 * `@deepseek-ai/dsh-client-modules` 会进一步按 Schemastery 的**节点形状**内省它：
 *   const schema = fiber.runtime?.Config;
 *   if (schema !== undefined && "toJSON" in schema && hasSyncedFields(schema)) ...
 *   function topFields(node) {
 *     if (node.type === "object") return Object.entries(part(node, "dict"));
 *     ...
 *   }
 * 自拼对象的 `type` 是 "object" 却没有 `dict`，于是激活时直接抛
 *   TypeError: client-modules: object schema has no dict
 * 并让整个 Host 启动失败（2026-12-21 13:39 / 15:38 两次崩溃）。
 *
 * 结论：直接使用 `@deepseek-ai/schemastery` 的 `Schema.object({...})` 构造 Config。
 * 它同时提供 Cordis 用的 `~standard`、loader 用的 `simplify`、设置页用的
 * `toJSON()`（`{ uid, refs }` 信封）以及 client-modules 内省用的 `type`/`dict`/`meta`。
 * 依赖写在 package.json 的 `dependencies` 里：`link:` 安装的 realpath 在 profile
 * 之外，只有插件自己的 node_modules 能保证裸包名解析成功（本地 `npm install`）。
 */

import Schema from "@deepseek-ai/schemastery";

/** 默认值。schema 与这里必须一致（resolveConfig 不依赖 Loader 是否物化默认值）。 */
export const DEFAULTS = {
  maxBodyBytes: 65536,
  readTimeoutMs: 10000,
  audit: true,
  auditPath: "",
  // 【审计治理 · 2026-10-18】现网实测审计日志 38 行 33.8 KB ≈ 910 B/行 —— 字段太肥
  // （整份 runtime + 完整标题 + 全部 removedPaths 每次都写）。lib/audit.js 已做字段
  // 最小化（只留 时间/操作/结果/耗时/失败步骤/错误码），并增加**按文件大小轮转**：
  //   - auditMaxBytes：当前文件超过它就把当前文件改名为 .1，旧的 .1→.2 …；
  //     0 = 不轮转（无限增长，只在明确需要留全量时开）。
  //   - auditRotateKeep：保留的历史份数（不含当前文件）。1 = 只留 .1 一份。
  // 轮转**失败**不会让删除事务失败：audit.record() 返回 {ok:false, rotated, rotateError}
  // 那样的可诊断降级结果，由 service 计入降级清单。
  auditMaxBytes: 4 * 1024 * 1024,
  auditRotateKeep: 3,
  // 【实测修正】按「请求」计费（不再是按条数）。批量 50 条 = 1 次请求。
  rateLimitPerMinute: 60,
  requireIdleSession: true,
  matchAlternateIdSpelling: true,
  removeProjectionCache: true,
  clearRegistryRecords: true,
  confirmInUi: true,
  // 标题折叠实测约 65 ms/条（要读并解压整份会话日志），因此：
  //   - titleCacheTtlMs：同一会话在 TTL 内复用已折叠的标题，翻页/筛选/刷新即时返回；
  //   - titleFetchConcurrency：分片并发，把串行的 N×65 ms 压成 N/concurrency×65 ms；
  //   - titleLimit：每页最多为多少行取标题（0 = 完全不取，最快，界面显示 id）。
  //
  // 【性能自查】并发默认值 4 → 8。依据是**实测**（模拟 65 ms/条的组内串行，
  // 见 _bench 的取值过程）：默认首屏 50 行时
  //     c=1 → 3752 ms   c=2 → 1906 ms   c=4 → 970 ms
  //     c=8 → 540 ms    c=12 → 356 ms   c=16 → 295 ms
  // 4 → 8 是 **1.8×**（970 → 540 ms），而 8 → 16 只有 1.83×的边际收益却把
  // 瞬时并发观察数翻倍。8 是「明显更快 + 压力可控」的折中点。
  // 这是本插件**唯一**会造成可观 I/O 并发的参数，宿主吃紧时调回 4 甚至 1 即可。
  titleCacheTtlMs: 300000,
  titleFetchConcurrency: 8,
  titleLimit: 100,
  // 搜索时**单独**的标题预算（与 titleLimit 分开）。
  //
  // 【实测为什么必须有这个 · 2026-10-17】上一轮让关键词也匹配标题后，搜索路径会给
  // **整个候选集**折叠标题：实测 pageSize=5 的搜索仍 requested=25（候选集全部），
  // 冷缓存下 25 条要 **1059 ms**。titleLimit=100 在候选集 <100 时形同虚设，
  // 库一变大（几百条）就是秒级卡顿。
  // 标题是「为搜索服务的额外成本」，不该随候选集规模线性膨胀，所以给它一条
  // **独立的、更小的**预算：先按排序（最新活动在前）覆盖最可能被搜到的行，
  // 预算外的行仍按 id/路径/工作区名匹配，并如实计入 titles.truncated 让界面提示
  // 「结果可能不完整」。40 条 ≈ 冷缓存 5 片 × 8 并发，实测约 0.5 s 内收口。
  titleSearchLimit: 40,
  // 运行状态探测快照的 TTL。批量删除逐条调 deleteSession，每条原本都要问一次全量
  // 会话列表（实测 200 条 = 200 次 sessionController.list）。TTL 内复用同一份快照，
  // 把批量摊成 O(1) 次。0 = 每条都重新探测（最严格，但 200 条批量约慢 20 s）。
  runningProbeTtlMs: 1000,
  // 删除成功后是否 emit `api-session/removed`，让官方侧栏立刻移除那一行。
  //
  // 【这是「删了却还在未分组里」的真修法 · 2026-10-16】
  // 实测（全盘扫描 ~/.dsh）：删除后 sessions 目录 / projcache / storages 对
  // 该 id **全部零命中** —— 持久化数据已经清干净，缺的只是让客户端重新拉列表。
  // `api-session/removed` 是官方已声明的 Remote Event（`mode: 'emit'`），
  // Host 侧 `ctx.emit` 会自动中继到所有客户端；客户端 `handleSessionRemoved`
  // 收到后 `recordMutation({kind:"remove"})` —— 只有这一支才真正把行抹掉。
};

/** 每个字段的类型/边界/默认/说明 —— 单一真源：原生 Config schema 与 resolveConfig 都从它派生。 */
const FIELDS = {
  maxBodyBytes: {
    type: "integer",
    min: 1024,
    max: 4194304,
    default: DEFAULTS.maxBodyBytes,
    description: "请求体上限（字节）。上游写死 1 MiB；删除端点 64 KiB 足够。",
  },
  readTimeoutMs: {
    type: "integer",
    min: 1000,
    max: 120000,
    default: DEFAULTS.readTimeoutMs,
    description: "读取请求体的超时（毫秒）。上游没有超时，慢连接会把 handler 永久挂住。",
  },
  audit: { type: "boolean", default: DEFAULTS.audit, description: "是否记录审计（删除类操作应当留痕）。" },
  auditPath: {
    type: "string",
    default: DEFAULTS.auditPath,
    description:
      "审计文件路径；留空表示 <DSH_HOME>/logs/dialogue-cleanup.jsonl。路径会被规范化，且必须落在 <DSH_HOME> 之内——越界配置会被拒绝（audit.ok=false），不会静默写到别处。",
  },
  auditMaxBytes: {
    type: "integer",
    min: 0,
    max: 1073741824,
    default: DEFAULTS.auditMaxBytes,
    description:
      "审计文件轮转阈值（字节）。超过它就把当前文件改名为 .1（旧的依次 .2/.3…）；0 = 不轮转。",
  },
  auditRotateKeep: {
    type: "integer",
    min: 1,
    max: 50,
    default: DEFAULTS.auditRotateKeep,
    description: "轮转保留的历史份数（不含当前文件）。超出该份数的最旧一份会被删除。",
  },
  rateLimitPerMinute: {
    type: "integer",
    min: 0,
    max: 600,
    default: DEFAULTS.rateLimitPerMinute,
    description: "每分钟最多接受多少次删除请求（按请求计费，批量算一次）。0 = 不限。",
  },
  requireIdleSession: {
    type: "boolean",
    default: DEFAULTS.requireIdleSession,
    description:
      "保留旧版保守安全阀：开启时先拒绝运行中的会话，官方删除协议的 workspace/session-stop 释放能力只对非 running 会话生效；关闭后由官方 workspaceRegistry.deleteSession 负责停止与释放。",
  },
  matchAlternateIdSpelling: {
    type: "boolean",
    default: DEFAULTS.matchAlternateIdSpelling,
    description: "探测磁盘上另一种 id 拼写（仅当能确认不是别的会话时才删）。",
  },
  removeProjectionCache: {
    type: "boolean",
    default: DEFAULTS.removeProjectionCache,
    description: "一并删除派生的投影缓存。",
  },
  clearRegistryRecords: {
    type: "boolean",
    default: DEFAULTS.clearRegistryRecords,
    description: "保留用于兼容旧配置：置顶/归档状态由官方 deleteSession 协议统一清理，本键不再单独控制手工清理。",
  },
  confirmInUi: {
    type: "boolean",
    default: DEFAULTS.confirmInUi,
    description: "UI 是否要求二次确认（Host 不信任它，仅作提示）。",
  },
  titleCacheTtlMs: {
    type: "integer",
    min: 0,
    max: 3600000,
    default: DEFAULTS.titleCacheTtlMs,
    description: "标题折叠结果的缓存时长（毫秒）；0 = 不缓存。折叠一条约 65 ms，缓存后翻页/筛选即时。",
  },
  titleFetchConcurrency: {
    type: "integer",
    min: 1,
    max: 16,
    default: DEFAULTS.titleFetchConcurrency,
    description: "取标题的分片并发数。分片越大，对宿主的瞬时压力越大。",
  },
  titleLimit: {
    type: "integer",
    min: 0,
    max: 200,
    default: DEFAULTS.titleLimit,
    description: "每页最多为多少行取标题；0 = 完全不取（列表最快，界面显示会话 id）。",
  },
  titleSearchLimit: {
    type: "integer",
    min: 0,
    max: 200,
    default: DEFAULTS.titleSearchLimit,
    description:
      "搜索时最多为多少行折叠标题（与 titleLimit 独立）。0 = 搜索完全不看标题（只匹配 id/路径/工作区名，最快）。预算外的行如实计入 titles.truncated。",
  },
  runningProbeTtlMs: {
    type: "integer",
    min: 0,
    max: 60000,
    default: DEFAULTS.runningProbeTtlMs,
    description:
      "「谁在跑」探测快照的复用时长（毫秒）。批量删除据此从 O(N) 次全量列表降为 O(1)；0 = 每条都重新探测（最严格，但 200 条批量约慢 20 s）。",
  },
};

/** 把原始输入收敛成合法配置。返回 { value, issues }。 */
function coerce(input) {
  const issues = [];
  const raw = input !== null && typeof input === "object" ? input : {};
  const value = {};

  if (input !== undefined && input !== null && typeof input !== "object") {
    issues.push({ message: "配置必须是一个对象", path: [] });
    return { value: { ...DEFAULTS }, issues };
  }

  for (const [key, spec] of Object.entries(FIELDS)) {
    const given = Object.prototype.hasOwnProperty.call(raw, key) ? raw[key] : undefined;

    if (given === undefined) {
      value[key] = spec.default;
      continue;
    }

    if (spec.type === "boolean") {
      // 严格化：只有真正的布尔被接受。字符串 "yes"/数字 1 是常见误配，明确报错而不是猜。
      if (typeof given !== "boolean") {
        issues.push({ message: `${key} 必须是布尔值`, path: [key] });
        value[key] = spec.default;
        continue;
      }
      value[key] = given;
      continue;
    }

    if (spec.type === "integer") {
      if (!Number.isInteger(given)) {
        issues.push({ message: `${key} 必须是整数`, path: [key] });
        value[key] = spec.default;
        continue;
      }
      if (spec.min !== undefined && given < spec.min) {
        issues.push({ message: `${key} 不能小于 ${spec.min}`, path: [key] });
        value[key] = spec.default;
        continue;
      }
      if (spec.max !== undefined && given > spec.max) {
        issues.push({ message: `${key} 不能大于 ${spec.max}`, path: [key] });
        value[key] = spec.default;
        continue;
      }
      value[key] = given;
      continue;
    }

    // string（auditPath）
    if (typeof given !== "string") {
      issues.push({ message: `${key} 必须是字符串`, path: [key] });
      value[key] = spec.default;
      continue;
    }
    value[key] = given;
  }

  // 未知字段：拒绝（additionalProperties: false 的语义），但也如实列出。
  for (const key of Object.keys(raw)) {
    if (!Object.prototype.hasOwnProperty.call(FIELDS, key)) {
      issues.push({ message: `未知配置项：${key}`, path: [key] });
    }
  }

  return { value, issues };
}

/** 字段英文说明：与 FIELDS 的中文说明一一对应，供英文宿主表单展示。 */
const EN_DESCRIPTIONS = {
  maxBodyBytes: "Maximum request body size in bytes (default 64 KiB; minimum 1 KiB, maximum 4 MiB).",
  readTimeoutMs: "Timeout in milliseconds for reading the request body (prevents slow connections from hanging the handler).",
  audit: "Record an audit entry for session deletion operations.",
  auditPath: "Audit log file path; leave empty to use <DSH_HOME>/logs/dialogue-cleanup.jsonl. Must stay inside DSH_HOME.",
  auditMaxBytes: "Audit log rotation size threshold in bytes (rename current to .1 and shift older files); 0 disables rotation.",
  auditRotateKeep: "Number of rotated audit log files to keep (excluding the current file).",
  rateLimitPerMinute: "Maximum delete requests accepted per minute (one batch request counts once); 0 disables the limit.",
  requireIdleSession: "Safety valve: when true, running sessions are refused locally before calling the official deletion API; when false, the official workspaceRegistry.deleteSession protocol stops and releases agents and tasks.",
  matchAlternateIdSpelling: "Also probe the alternate session- prefixed ID spelling for derived projection cache files (guarded so another real session is never touched).",
  removeProjectionCache: "Also remove derived projection cache JSON files after official session deletion.",
  clearRegistryRecords: "Legacy compatibility flag; the official deleteSession protocol clears pin/archive registry entries itself.",
  confirmInUi: "Ask for confirmation in the UI before deleting (the Host never relies on this client flag for safety).",
  titleCacheTtlMs: "Cache duration in milliseconds for folded session titles; 0 disables caching.",
  titleFetchConcurrency: "Concurrency for sharded title reads in the list endpoint.",
  titleLimit: "Maximum number of rows per page to read titles for; 0 skips title reads entirely.",
  titleSearchLimit: "Separate title-read budget used during keyword search (independent of titleLimit); rows outside it are reported in titles.truncated.",
  runningProbeTtlMs: "Cache duration in milliseconds for the running-session status snapshot used by list filtering; 0 re-probes every time.",
};

/** 把一个字段描述转成原生 Schemastery 节点。 */
function fieldSchema(spec, key) {
  let node;
  if (spec.type === "boolean") node = Schema.boolean();
  else if (spec.type === "string") node = Schema.string();
  else {
    // Schemastery 没有单独的 integer 类型：natural() = number + step(1) + min(0)。
    // step(1) 拒绝 1.5 这类小数，与 resolveConfig 里 Number.isInteger 的语义一致。
    node = Schema.natural();
    if (spec.min !== undefined) node = node.min(spec.min);
    if (spec.max !== undefined) node = node.max(spec.max);
  }
  const en = EN_DESCRIPTIONS[key];
  const description = en === undefined ? spec.description : { zh: spec.description, en };
  return node.default(spec.default).description(description);
}

/**
 * Config：原生 Schemastery 对象 schema。
 *
 * 字段全部是普通（非 `.volatile()`）配置，所以顶层没有任何 volatile 字段，
 * `dsh-client-modules` 的 `hasSyncedFields(Config)` 为 false，不会把配置同步到浏览器。
 * 这里**不要**再手工包装/覆盖 `~standard`、`toJSON`、`meta` —— 宿主按原生节点内省。
 */
export const Config = Schema.object(
  Object.fromEntries(Object.entries(FIELDS).map(([key, spec]) => [key, fieldSchema(spec, key)])),
);

// 未知配置项必须在加载时响亮失败：Schemastery 的 Schema.object 默认放行未知键，
// 而 Cordis / dsh-client-modules 按原生节点内省 Config，因此保持 Config 是原生实例，
// 只替换它的 Standard Schema `validate` 来追加未知键 issues（toJSON/dict/meta 均不变）。
const baseStandard = Config["~standard"];
const strictValidate = (input) => {
  const result = baseStandard.validate(input);
  const keys = result.value !== null && typeof result.value === "object" ? Object.keys(result.value) : [];
  const unknown = keys.filter((key) => !Object.prototype.hasOwnProperty.call(FIELDS, key));
  if (unknown.length === 0) return result;
  return {
    issues: [
      ...(Array.isArray(result.issues) ? result.issues : []),
      ...unknown.map((key) => ({ message: `未知配置项：${key}`, path: [key] })),
    ],
  };
};
Object.defineProperty(Config, "~standard", {
  get() {
    return { ...baseStandard, validate: strictValidate };
  },
  configurable: true,
});

/**
 * 把 Loader 传来的 config 收敛成内部配置。
 * 即使 Cordis 已经把 validate 的产物传进来，这里再跑一次也是幂等的（纯函数）。
 */
export function resolveConfig(config) {
  if (config !== null && config !== undefined && typeof config === "object" && !Array.isArray(config)) {
    const unknown = Object.keys(config).filter((key) => !Object.prototype.hasOwnProperty.call(FIELDS, key));
    if (unknown.length > 0) {
      throw new Error(`未知配置项（请检查 cordis.patch.yml 中的拼写）：${unknown.join(", ")}`);
    }
  }
  const { value, issues } = coerce(config);
  if (Array.isArray(issues) && issues.length > 0) {
    // 绕过 Cordis Schema 直接调用 resolveConfig 时给出可观测告警（Cordis 加载主路径已由 schema 拦截）。
    console.warn("[dsh-dialogue-cleanup] 配置项已回退默认值：" + issues.map((i) => (i.path || []).join(".") + " (" + i.message + ")").join("; "));
  }
  // 空字符串在 schema 里表示「用默认路径」；统一收敛成 null 供下游判断。
  if (value.auditPath === "") value.auditPath = null;
  return value;
}
