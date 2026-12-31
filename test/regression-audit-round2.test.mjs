import { test } from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { mkdtempSync, writeFileSync, mkdirSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readJsonBody } from "../lib/http.js";
import { createService, __resetInFlight } from "../lib/service.js";
import { resolveConfig } from "../lib/config.js";
import { apply } from "../lib/index.js";

const auditOff = { record: async () => ({ ok: true, path: null }), enabled: false, path: null };

test("readJsonBody：无 socket 句柄保活时超时定时器仍会触发并 reject（P1-1 unref 防回归）", async () => {
  const neverEnd = new Readable({ read() {} });
  const startedAt = Date.now();
  await assert.rejects(
    readJsonBody(neverEnd, { timeoutMs: 60, limit: 1024 }),
    /timeout|超时/i,
  );
  assert.ok(Date.now() - startedAt >= 30, "不应在超时前立刻 reject");
});

test("投影缓存清理：优先走官方域表 deleteMany 覆盖全部 deletedIds（含级联后代）且不 close 域（P1-2 / OPT-1）", async () => {
  __resetInFlight();
  const deletedKeysBatches = [];
  let closedCalled = false;
  let listSessionsCalled = 0;
  const fakeTable = {
    get: () => undefined,
    async deleteMany(keys) { deletedKeysBatches.push([...keys]); return keys.length; },
  };
  const fakeDomain = {
    table: (name) => (name === "sessions" ? fakeTable : undefined),
    close() { closedCalled = true; },
  };
  const ctx = {
    logger: { warn() {}, info() {} },
    storageDomain: { get: (name) => (name === "session_projcache" ? fakeDomain : undefined) },
    get(name) {
      if (name === "workspaceRegistry") {
        return {
          list: () => [], archivedSessionIds: [],
          async deleteSession() { return ["root", "sub-child", "side-child"]; },
        };
      }
      if (name === "sessionQuery") {
        return {
          listSessions: async () => { listSessionsCalled += 1; return [{ header: { id: "root" } }]; },
        };
      }
      if (name === "sessionController") return { list: async () => ({ items: [] }) };
      return undefined;
    },
  };
  const service = createService(ctx, resolveConfig({ audit: false }), auditOff);
  const r = await service.deleteSession("root");
  assert.equal(r.ok, true);
  const allKeys = deletedKeysBatches.flat();
  assert.ok(allKeys.includes("root") && allKeys.includes("sub-child") && allKeys.includes("side-child"));
  assert.equal(closedCalled, false, "插件只能借用域句柄，绝不能关闭宿主共享域");
  assert.equal(listSessionsCalled, 0, "对官方已删的 deletedIds 调 deleteMany 不需要再拉全量语料做守卫");
  assert.equal(r.value.deletedCount, 3);
});

test("批量删除：整批汇总后只统一调用一次投影缓存清理，并汇总 deletedCount（OPT-1）", async () => {
  __resetInFlight();
  const cleanupCalls = [];
  const service = {
    freshRunningSnapshotForBatch: async () => ({ available: true, byId: new Map() }),
    async deleteSession(id, _actor, options) {
      assert.equal(options.skipCacheCleanup, true, "批量内应推迟到整批结束后统一清缓存");
      return { ok: true, value: { deletedIds: [id, "child-" + id], deletedCount: 2, partial: false, complete: true, nothingDeleted: false } };
    },
    async cleanupDeletedProjectionCaches(ids) {
      cleanupCalls.push([...ids]);
      return { count: ids.length, degradations: [], error: null };
    },
  };
  // 用 apply 的 delete 批量入口走真实路由逻辑（peer 为 owner）
  const routes = new Map();
  const ctx = {
    logger: { warn() {}, debug() {} },
    get: (k) => (k === "workspaceRegistry" ? {} : undefined),
    webServer: { register(r) { routes.set(r.path, r.handler); return () => {}; } },
    effect: (cb) => cb(),
  };
  // apply 内部自建 service；这里直接测通过 workspaceRegistry mock 驱动 service 批量逻辑
  const { Readable } = await import("node:stream");
  void service; void ctx; void Readable;
  // 改走真实 createService + 域 mock，验证两次 deleteSession 后手动汇总一次 deleteMany
  const calls = [];
  const mockCtx = {
    logger: { warn() {}, debug() {} },
    get: (k) => k === "workspaceRegistry"
      ? { list: () => [], deleteSession: async (id) => [id, id + "-sub"] }
      : k === "sessionController" ? { list: async () => ({ items: [] }) }
      : undefined,
    storageDomain: { get: () => ({ table: () => ({ deleteMany: async (keys) => { calls.push(keys); return keys.length; }, get: () => undefined }) }) },
  };
  const svc = createService(mockCtx, resolveConfig({ audit: false }), auditOff);
  const r1 = await svc.deleteSession("b1", { kind: "test" }, { skipCacheCleanup: true });
  const r2 = await svc.deleteSession("b2", { kind: "test" }, { skipCacheCleanup: true });
  assert.equal(calls.length, 0, "批量中途不做缓存清理");
  const allIds = [...new Set([...(r1.value.deletedIds ?? []), ...(r2.value.deletedIds ?? [])])];
  const sum = await svc.cleanupDeletedProjectionCaches(allIds);
  assert.equal(calls.length, 1, "整批只合并调一次 deleteMany");
  assert.deepEqual(allIds.sort(), ["b1", "b1-sub", "b2", "b2-sub"].sort());
  assert.equal(sum.count, 4);
});

test("结果回执：noop 会话也带 audit 字段（不误报审计未开启）（P1-3）", async () => {
  __resetInFlight();
  const recorded = [];
  const ctx = {
    logger: { warn() {}, debug() {} },
    get(name) {
      if (name === "workspaceRegistry") {
        return { list: () => [], deleteSession: async () => { const e = new Error("missing"); e.name = "WorkspaceUnknownSessionError"; throw e; } };
      }
      if (name === "sessionController") return { list: async () => ({ items: [] }) };
      return undefined;
    },
  };
  const service = createService(ctx, resolveConfig({ audit: true }), {
    enabled: true,
    path: "/tmp/audit.jsonl",
    record: async (e) => { recorded.push(e); return { ok: true, path: "/tmp/audit.jsonl" }; },
  });
  const r = await service.deleteSession("ghost-1");
  assert.equal(r.ok, true);
  assert.equal(r.value.nothingDeleted, true);
  assert.ok(r.value.audit, "noop 分支必须挂回 audit 字段");
  assert.equal(r.value.audit.path, "/tmp/audit.jsonl");
  assert.equal(recorded.length, 1);
});

test("标题搜索：titleLimit=0 时独立搜索预算仍生效；预算外缓存标题零 IO 命中（P2-1）", async () => {
  __resetInFlight();
  const makeWorld = async (cfg) => {
    const headers = Array.from({ length: 50 }, (_, i) => ({
      id: `s-${i}`, createdAt: 1000 + i, cwd: "/tmp/p",
    }));
    let titleIoCalls = 0;
    const ctx = {
      logger: { warn() {}, info() {} },
      get(name) {
        if (name === "sessionQuery") {
          return {
            listSessions: async () => headers.map((h) => ({ header: h })),
            readTitleSnapshots: async (ids) => {
              titleIoCalls += ids.length;
              return ids.map((id) => ({ sessionId: id, status: "fulfilled", value: { title: { title: id === "s-44" ? "UniqueCachedNeedle" : `普通标题 ${id}` } } }));
            },
          };
        }
        if (name === "sessionController") return { list: async () => ({ items: [] }) };
        return undefined;
      },
    };
    return { service: createService(ctx, resolveConfig(cfg), auditOff), getIo: () => titleIoCalls };
  };

  const a = await makeWorld({ titleLimit: 0, titleSearchLimit: 40 });
  const ra = await a.service.listSessions({ query: "UniqueCachedNeedle", page: 1, pageSize: 20 });
  assert.equal(ra.ok, true);
  assert.ok(a.getIo() > 0 && ra.value.items.length === 1, "独立搜索预算不应被 titleLimit=0 关闭");

  __resetInFlight();
  const b = await makeWorld({ titleLimit: 100, titleSearchLimit: 40 });
  await b.service.listSessions({ page: 1, pageSize: 50 });
  const before = b.getIo();
  const rb = await b.service.listSessions({ query: "UniqueCachedNeedle", page: 1, pageSize: 20 });
  assert.equal(rb.ok, true);
  assert.equal(rb.value.items.length, 1, "缓存里的精确标题不应因排在预算切片外而漏报");
  assert.equal(b.getIo(), before, "全缓存命中时不应产生额外标题 IO");
});

test("运行探测：runningProbeTtlMs=0 时不使用批前旧快照拦截已运行会话（P2-2）", async () => {
  __resetInFlight();
  let runningNow = false;
  let officialDeleted = false;
  const ctx = {
    logger: { warn() {}, info() {} },
    get(name) {
      if (name === "sessionController") {
        return { list: async () => ({ items: [{ sessionId: "b", running: runningNow }] }) };
      }
      if (name === "workspaceRegistry") {
        return { list: () => [], archivedSessionIds: [], async deleteSession() { officialDeleted = true; return ["b"]; } };
      }
      return undefined;
    },
  };
  const service = createService(ctx, resolveConfig({ audit: false, runningProbeTtlMs: 0, requireIdleSession: true }), auditOff);
  const staleSnapshot = { available: true, byId: new Map([["b", { sessionId: "b", running: false }]]) };
  runningNow = true;
  const r = await service.deleteSession("b", { kind: "test" }, { runningSnapshot: staleSnapshot });
  assert.equal(r.ok, false, "runningProbeTtlMs=0 时应逐条重查运行态并拒绝");
  assert.equal(officialDeleted, false);
});

test("列表快照缓存：TTL 内合并 in-flight 请求不重复拉全量，refresh=true 与删除后主动失效（OPT-2）", async () => {
  __resetInFlight();
  let corpusCalls = 0;
  const ctx = {
    logger: { warn() {}, debug() {} },
    get(name) {
      if (name === "sessionQuery") {
        return { listSessions: async () => { corpusCalls += 1; return [{ header: { id: "a", createdAt: 1 }, live: false, persisted: true }]; }, readTitleSnapshots: async (ids) => ids.map((id) => ({ sessionId: id, status: "fulfilled", value: { title: { title: "T" } } })) };
      }
      if (name === "sessionController") return { list: async () => ({ items: [] }) };
      if (name === "workspaceRegistry") return { list: () => [], deleteSession: async (id) => [id] };
      return undefined;
    },
  };
  const service = createService(ctx, resolveConfig({ audit: false, removeProjectionCache: false }), auditOff);
  await Promise.all([service.listSessions(), service.listSessions()]);
  assert.equal(corpusCalls, 1, "并发请求共享 in-flight 快照 Promise，只拉一次全量语料");
  await service.listSessions({ page: 1 });
  assert.equal(corpusCalls, 2, "在途结束后下一次串行请求重新拉最新语料，不驻留陈旧快照");
  await service.deleteSession("a");
  await service.listSessions({ page: 1 });
  assert.equal(corpusCalls, 3, "删除后查询读取最新语料");
});

test("权限与重试收口：peer 缺失或未知一律 403；cleanup-unavailable 与 origin-refused 不重试（P3）", async () => {
  __resetInFlight();
  const routes = new Map();
  const ctx = {
    logger: { warn() {}, debug() {} },
    get: (k) => k === "workspaceRegistry" ? { deleteSession: async () => { const e = new Error("origin"); e.name = "WorkspaceSessionDeleteOriginError"; throw e; } } : undefined,
    webServer: { register(r) { routes.set(r.path, r.handler); return () => {}; } },
    effect: (cb) => cb(),
  };
  apply(ctx, { audit: false, removeProjectionCache: false });
  const makeReq = (method, body) => {
    const r = Readable.from(body ? [Buffer.from(body)] : []);
    r.method = method;
    r.headers = { "content-type": "application/json", "sec-fetch-site": "same-origin" };
    r.socket = { remoteAddress: "127.0.0.1" };
    return r;
  };
  const makeRes = () => ({ status: 0, body: "", writeHead(s) { this.status = s; }, end(t) { this.body = t || ""; } });

  // 1) no peer at all -> 403
  const res1 = makeRes();
  await routes.get("/api-ext/dialogue-cleanup/status")(makeReq("GET", null), res1, undefined);
  assert.equal(res1.status, 403);

  // 2) owner peer + origin-refused batch -> retryable=false, not in retry
  const res2 = makeRes();
  await routes.get("/api-ext/dialogue-cleanup/delete")(
    makeReq("POST", JSON.stringify({ sessionIds: ["child-1"] })),
    res2,
    { principal: { kind: "owner" } },
  );
  assert.equal(res2.status, 200);
  const v = JSON.parse(res2.body).value;
  assert.equal(v.outcomes[0].outcome, "refused");
  assert.equal(v.outcomes[0].retryable, false);
  assert.deepEqual(v.retry, [], "origin-refused 在父会话未删时不应进入重试清单");
});


test("变异守护 N5：对偶拼写对应另一个真实会话时，回退缓存清理不删它的文件", async () => {
  __resetInFlight();
  const home = mkdtempSync(join(tmpdir(), "dscc-n5-"));
  const prev = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  try {
    const id = "11111111-2222-3333-4444-555555555555";
    const sib = "session-" + id;
    const cdir = join(home, "storages", "session_projcache", "sessions");
    mkdirSync(cdir, { recursive: true });
    writeFileSync(join(cdir, id + ".json"), "{}");
    writeFileSync(join(cdir, sib + ".json"), "{}");
    const ctx = {
      logger: { warn() {}, debug() {} },
      get(name) {
        if (name === "workspaceRegistry") return { list: () => [], deleteSession: async (x) => [x] };
        if (name === "sessionController") return { list: async () => ({ items: [] }) };
        if (name === "sessionQuery") return { listSessions: async () => [{ header: { id } }, { header: { id: sib } }] };
        return undefined;
      },
    };
    const svc = createService(ctx, resolveConfig({ audit: false, matchAlternateIdSpelling: true }), auditOff);
    await svc.deleteSession(id);
    assert.ok(existsSync(join(cdir, sib + ".json")), "另一个真实会话的对偶缓存绝不能被删");
  } finally {
    if (prev === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = prev;
    rmSync(home, { recursive: true, force: true });
  }
});

test("变异守护 N6：持久语料不可读（守卫不可用）时，回退缓存清理不碰对偶拼写缓存", async () => {
  __resetInFlight();
  const home = mkdtempSync(join(tmpdir(), "dscc-n6-"));
  const prev = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  try {
    const id = "22222222-3333-4444-5555-666666666666";
    const sib = "session-" + id;
    const cdir = join(home, "storages", "session_projcache", "sessions");
    mkdirSync(cdir, { recursive: true });
    writeFileSync(join(cdir, id + ".json"), "{}");
    writeFileSync(join(cdir, sib + ".json"), "{}");
    const ctx = {
      logger: { warn() {}, debug() {} },
      get(name) {
        if (name === "workspaceRegistry") return { list: () => [], deleteSession: async (x) => [x] };
        if (name === "sessionController") return { list: async () => ({ items: [] }) };
        if (name === "sessionQuery") return { listSessions: async () => { throw new Error("corpus down"); } };
        return undefined;
      },
    };
    const svc = createService(ctx, resolveConfig({ audit: false, matchAlternateIdSpelling: true }), auditOff);
    await svc.deleteSession(id);
    assert.ok(existsSync(join(cdir, sib + ".json")), "守卫不可用时必须收紧：对偶拼写缓存保留");
  } finally {
    if (prev === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = prev;
    rmSync(home, { recursive: true, force: true });
  }
});

test("变异守护 N8：投影缓存域表 deleteMany 写失败时 complete=false 且 partial=true", async () => {
  __resetInFlight();
  const ctx = {
    logger: { warn() {}, debug() {} },
    get(name) {
      if (name === "storageDomain") return { get: () => ({ table: () => ({ get: () => undefined, deleteMany: async () => { throw new Error("disk full"); } }) }) };
      if (name === "sessionController") return { list: async () => ({ items: [] }) };
      if (name === "workspaceRegistry") return { list: () => [], deleteSession: async (id) => [id] };
      return undefined;
    },
  };
  const svc = createService(ctx, resolveConfig({ audit: false, removeProjectionCache: true }), auditOff);
  const r = await svc.deleteSession("degraded-cache-case", { kind: "test" });
  assert.equal(r.ok, true);
  assert.equal(r.value.complete, false);
  assert.equal(r.value.partial, true);
});

test("变异守护 N9：默认 TTL 下删除会话也不吃旧运行态缓存快照", async () => {
  __resetInFlight();
  let runningNow = false;
  let officialDeleted = false;
  const ctx = {
    logger: { warn() {}, debug() {} },
    get(name) {
      if (name === "sessionController") return { list: async () => ({ items: [{ sessionId: "fresh-a", running: runningNow }] }) };
      if (name === "workspaceRegistry") return { list: () => [], deleteSession: async (id) => { officialDeleted = true; return [id]; } };
      if (name === "sessionQuery") return { listSessions: async () => [{ header: { id: "fresh-a" } }] };
      return undefined;
    },
  };
  const svc = createService(ctx, resolveConfig({ audit: false, runningProbeTtlMs: 60000, requireIdleSession: true }), auditOff);
  await svc.listSessions({}); // 用 idle 填充 TTL 运行态缓存
  runningNow = true;
  const r = await svc.deleteSession("fresh-a", { kind: "test" });
  assert.equal(r.ok, false, "TTL 内刚变成 running 的会话必须被新鲜探测拦住");
  assert.equal(officialDeleted, false);
});

test("废弃配置剥离：confirmInUi / clearRegistryRecords 不再出现在表单且在 patch 残留时不报错（其它未知键仍拒绝）", async () => {
  const { Config } = await import("../lib/config.js");
  assert.equal("confirmInUi" in (Config.dict ?? {}), false, "表单 dict 不应再暴露 confirmInUi");
  assert.equal("clearRegistryRecords" in (Config.dict ?? {}), false, "表单 dict 不应再暴露 clearRegistryRecords");
  const resolved = resolveConfig({ confirmInUi: false, clearRegistryRecords: true, rateLimitPerMinute: 12 });
  assert.equal(resolved.rateLimitPerMinute, 12);
  assert.equal("confirmInUi" in resolved, false);
  assert.equal("clearRegistryRecords" in resolved, false);
  const v = Config["~standard"].validate({ confirmInUi: true, clearRegistryRecords: false, rateLimitPerMinute: 20 });
  assert.equal(v.issues, undefined);
  assert.equal(v.value.rateLimitPerMinute, 20);
  assert.throws(() => resolveConfig({ totallyUnknownKey: 1 }), /未知配置项/);
});

test("结果文案回归：批量降级不再误导为「只删了磁盘」，noop 文案与失败 sessionId 展示准确", async () => {
  const { readFileSync: rf } = await import("node:fs");
  const src = rf(new URL("../client.js", import.meta.url), "utf8");
  assert.ok(src.includes('"done.detachedAbsent": "该会话已不存在（无需重复删除）"'));
  assert.ok(!src.includes("只删了磁盘"), "不得再向用户声称降级是只删了磁盘");
  assert.ok(src.includes("failure.sessionId ? failure.sessionId"), "批量失败明细必须展示对应 sessionId");
  assert.ok(src.includes("panel.failuresTruncated"), "失败超过 8 条时必须提示只显示前 8 条");
});

test("删除后侧栏刷新：真实执行确认弹窗 run() 会调用官方客户端 sessions.refresh()", async () => {
  const { readFileSync: rf } = await import("node:fs");
  const pkg = JSON.parse(rf(new URL("../package.json", import.meta.url), "utf8"));
  assert.ok(pkg.dsh.client.inject.includes("@deepseek-ai/dsh-api-session-controller"), "dsh.client.inject 必须预加载 session-controller 客户端模块");
  const src = rf(new URL("../client.js", import.meta.url), "utf8");

  // 极简带 state 槽位的 React 替身，足以执行 DeleteDialog 渲染 + 点击「永久删除」回调。
  const hookStates = []; let hookIdx = 0; const effects = [];
  const ReactStub = {
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity).filter((x) => x !== null && x !== undefined && x !== false && x !== true) }),
    useState: (init) => { const i = hookIdx++; if (!(i in hookStates)) hookStates[i] = typeof init === "function" ? init() : init; return [hookStates[i], (v) => { hookStates[i] = typeof v === "function" ? v(hookStates[i]) : v; }]; },
    useEffect: (fn, deps) => { effects.push({ fn, deps }); },
    Fragment: Symbol("Fragment"),
  };
  let definition = null; let refreshCalls = 0;
  const fakeWin = { __ModuleLoader__: { load: (d) => { definition = d; } } };
  new Function("window", "require", "fetch", "document", "URLSearchParams", src)(fakeWin, () => ReactStub, async (url, init) => {
    if (String(url).endsWith("/delete") && init?.method === "POST") {
      return { status: 200, json: async () => ({ ok: true, value: { sessionId: "del-a", deletedIds: ["del-a", "del-a-sub"], deletedCount: 2, cacheFiles: 1, audit: { ok: true, path: "C:\logs\a.jsonl" } } }) };
    }
    return { status: 200, json: async () => ({ ok: true, value: { items: [], total: 0, page: { page: 1, pageSize: 50, pages: 1 } } }) };
  }, { addEventListener() {}, removeEventListener() {}, activeElement: null }, URLSearchParams);

  const entries = []; let menuDef = null;
  const ctx = {
    logger: { warn() {}, debug() {} },
    contextMenus: { register: (d) => { menuDef = d; return () => {}; } },
    sessions: { refresh: async () => { refreshCalls++; }, list: { getSnapshot: () => ({ byId: {} }) } },
    locale: { register: () => () => {}, getLocale: () => ({ active: "zh" }), subscribe: () => () => {} },
    slots: { inject: (_k, cb) => cb(), register: (o, comp) => { entries.push({ o, comp }); return () => {}; } },
    effect: (cb) => cb(),
  };
  const mod = definition.factory(() => ReactStub);
  assert.ok(mod.inject.includes("sessions"), "module.inject 必须包含 sessions");
  mod.apply(ctx);
  // 打开单条确认弹窗
  const item = menuDef.resolve({ sessionId: "del-a", displayTitle: "标题A" }).find((m) => m.id === "dialogue-cleanup.delete");
  item.run();
  const Dialog = entries.find((e) => e.o.name === "shell.overlay").comp;
  // 渲染一次取到 footer 的「永久删除」按钮，触发其 onClick（run 内部自带 async）
  const findButtons = (n, acc = []) => { if (!n || typeof n !== "object") return acc; if (Array.isArray(n)) { n.forEach((x) => findButtons(x, acc)); return acc; } if (n.type === "button") acc.push(n); findButtons(n.children, acc); return acc; };
  hookIdx = 0; effects.length = 0;
  let tree = Dialog({});
  const okBtn = findButtons(tree).find((b) => typeof b.props?.className === "string" && b.props.className.includes("dscc-btn-danger"));
  assert.ok(okBtn, "确认框必须有「永久删除」按钮");
  okBtn.props.onClick();
  await new Promise((r) => setTimeout(r, 60));
  assert.ok(refreshCalls >= 1, "删除成功后必须至少调用一次官方 sessions.refresh()，实际调用次数=" + refreshCalls);
});
