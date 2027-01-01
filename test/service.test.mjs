import { test } from "node:test";
import assert from "node:assert/strict";
import {
  inspectRunning,
  fetchRunningSnapshot,
  judgeRunning,
  getService,
  createService,
  readArchivedSessionIds,
  projectKey,
} from "../lib/service.js";
import { resolveConfig } from "../lib/config.js";

function makeStrictCtx(services = {}) {
  const injected = new Set(["webServer"]);
  const ctx = {
    logger: { warn() {}, debug() {}, info() {} },
    get(name) { return services[name]; },
    webServer: { register: () => () => {} },
  };
  for (const name of ["sessions", "agents", "sessionController", "sessionQuery", "workspaceRegistry", "layout"]) {
    Object.defineProperty(ctx, name, {
      get() { if (!injected.has(name)) throw new Error(`cannot get property "${name}" without injection`); return services[name]; },
      configurable: true,
    });
  }
  return ctx;
}

function makeOfficialService({ deleteImpl, items = [], config = {}, audit = { record: async () => ({ ok: true, path: null }), enabled: false, path: null }, extra = {} } = {}) {
  const calls = [];
  const workspaceRegistry = { pinnedSessionIds: [],
    ...(typeof deleteImpl === "function" ? {
      deleteSession: async (id) => { calls.push(id); return deleteImpl(id); },
    } : {}),
    ...extra,
  };
  const services = {
    sessionController: { list: async () => ({ items }) },
    agents: { get: () => undefined },
    workspaceRegistry,
  };
  const ctx = { pinnedSessionIds: [], logger: { warn() {}, debug() {} }, get: (k) => services[k] };
  return { service: createService(ctx, resolveConfig({ audit: false, ...config }), audit), calls, ctx };
}

test("getService：未注入的服务返回 undefined，而不是抛错", () => {
  const ctx = makeStrictCtx({});
  assert.throws(() => ctx.sessions, /without injection/);
  assert.equal(getService(ctx, "sessions"), undefined);
  assert.equal(getService(ctx, "workspaceRegistry"), undefined);
  assert.equal(getService(undefined, "sessions"), undefined);
  assert.equal(getService(null, "sessions"), undefined);
});

test("getService：已注入的服务正常返回；get 抛错时降级为 undefined", () => {
  const marker = { hello: true };
  assert.equal(getService(makeStrictCtx({ sessions: marker }), "sessions"), marker);
  const throwing = { get() { throw new Error("get exploded"); } };
  assert.equal(getService(throwing, "sessions"), undefined);
});

test("capabilities：有官方 deleteSession 时如实报告；没有时拒绝删除", async () => {
  const without = makeOfficialService({});
  assert.equal(without.service.capabilities().officialDeleteSession, false);
  const r1 = await without.service.deleteSession("s1", { kind: "test" });
  assert.equal(r1.ok, false);
  assert.equal(r1.error.code, "cleanup-unavailable", "宿主无官方协议时必须如实拒绝，不得回退私有 store");

  const withApi = makeOfficialService({ deleteImpl: async (id) => [id] });
  assert.equal(withApi.service.capabilities().officialDeleteSession, true);
  assert.equal(withApi.service.capabilities().publicSessionLock, true, "官方协议内建跨进程写锁预留");
  assert.equal(withApi.service.capabilities().removeArtifacts, false, "插件不再手工 rm 会话历史目录");
  assert.equal(withApi.service.capabilities().publicStopIdleAgent, false);
});

test("listSessions：在严格 ctx 上不抛错，返回 cleanup-unavailable", async () => {
  const ctx = makeStrictCtx({});
  const audit = { record: async () => ({ ok: true, path: null }), enabled: false, path: null };
  const service = createService(ctx, resolveConfig({ audit: false }), audit);
  const result = await service.listSessions();
  assert.equal(result.ok, false);
  assert.equal(result.error.code, "cleanup-unavailable");
});

test("deleteSession：调用官方 workspaceRegistry.deleteSession，并返回含后代的 deletedIds", async () => {
  const recorded = [];
  const audit = { record: async (e) => { recorded.push(e); return { ok: true, path: null }; }, enabled: true, path: "a.jsonl" };
  const { service, calls } = makeOfficialService({ deleteImpl: async (id) => [id, "child-1"], config: { audit: true }, audit });
  const result = await service.deleteSession("s1", { kind: "test" });
  assert.equal(result.ok, true);
  assert.deepEqual(calls, ["s1"]);
  assert.deepEqual(result.value.deletedIds, ["s1", "child-1"]);
  assert.equal(result.value.nothingDeleted, false);
  assert.equal(result.value.complete, true);
  assert.equal(recorded.length, 1);
});

test("deleteSession：空数组返回值绝不能当成成功（JS [] 也是真值）", async () => {
  const { service } = makeOfficialService({ deleteImpl: async () => [] });
  const r = await service.deleteSession("s1");
  assert.equal(r.ok, false);
  assert.equal(r.error.code, "delete-failed");
});

test("deleteSession：WorkspaceUnknownSessionError 映射为幂等 noop（nothingDeleted）", async () => {
  const { service } = makeOfficialService({
    deleteImpl: async () => { const e = new Error("not found"); e.name = "WorkspaceUnknownSessionError"; throw e; },
  });
  const r = await service.deleteSession("ghost-1");
  assert.equal(r.ok, true);
  assert.equal(r.value.nothingDeleted, true);
  assert.equal(r.value.partial, false);
});

test("deleteSession：官方错误类映射到明确错误码", async () => {
  const cases = [
    ["WorkspaceSessionDeleteOriginError", "origin-refused"],
    ["WorkspaceSessionDeleteUnsupportedError", "unsupported-backend"],
    ["WorkspaceSessionReleaseTimeoutError", "release-timeout"],
    ["SessionAlreadyOwnedError", "session-owned"],
    ["WorkspaceSessionDeleteFailedError", "delete-failed"],
  ];
  for (const [errName, code] of cases) {
    const { service } = makeOfficialService({
      deleteImpl: async () => { const e = new Error("boom"); e.name = errName; throw e; },
    });
    const r = await service.deleteSession("s1");
    assert.equal(r.ok, false, errName);
    assert.equal(r.error.code, code, errName);
  }
});

test("deleteSession：本地安全阀开启时运行中的会话先被拒，不调用官方删除", async () => {
  const { service, calls } = makeOfficialService({
    deleteImpl: async (id) => [id],
    items: [{ sessionId: "s1", running: true }],
  });
  const r = await service.deleteSession("s1");
  assert.equal(r.ok, false);
  assert.equal(r.error.code, "refused");
  assert.equal(calls.length, 0);
});

test("deleteSession：requireIdleSession:false 时运行中的会话交由官方释放机制处理", async () => {
  const { service, calls } = makeOfficialService({
    deleteImpl: async (id) => [id],
    items: [{ sessionId: "s1", running: true }],
    config: { requireIdleSession: false },
  });
  const r = await service.deleteSession("s1");
  assert.equal(r.ok, true);
  assert.deepEqual(calls, ["s1"]);
});

test("deleteSession：插件绝不伪造 api-session/removed（侧栏行由官方链路清理）", async () => {
  const emitted = [];
  const { service, ctx } = makeOfficialService({ deleteImpl: async (id) => [id] });
  ctx.emit = (...args) => emitted.push(args);
  const r = await service.deleteSession("s1");
  assert.equal(r.ok, true);
  assert.equal(r.value.announced, undefined);
  assert.deepEqual(emitted, []);
});

test("幂等单飞：同一 id 的并发请求只触发一次官方删除", async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const { service, calls } = makeOfficialService({
    deleteImpl: async (id) => { await gate; return [id]; },
  });
  const p1 = service.deleteSession("s1");
  const p2 = service.deleteSession("s1");
  release();
  const [a, b] = await Promise.all([p1, p2]);
  assert.deepEqual(calls, ["s1"]);
  assert.equal(a.ok, true);
  assert.equal(b.ok, true);
});

test("批量快照复用：传 runningSnapshot 时不重复调用 sessionController.list", async () => {
  let listCalls = 0;
  const services = {
    sessionController: { list: async () => { listCalls += 1; return { items: [] }; } },
    workspaceRegistry: { pinnedSessionIds: [], deleteSession: async (id) => [id] },
  };
  const ctx = { logger: { warn() {}, debug() {} }, get: (k) => services[k] };
  const service = createService(ctx, resolveConfig({ audit: false }), { record: async () => ({ ok: true, path: null }) });
  const snapshot = await service.freshRunningSnapshotForBatch();
  assert.equal(listCalls, 1);
  for (let i = 0; i < 20; i++) {
    await service.deleteSession(`s-${i}`, { kind: "test" }, { runningSnapshot: snapshot });
  }
  assert.equal(listCalls, 1, "20 条批量只取一次全量列表快照");
});

test("inspectRunning / judgeRunning / fetchRunningSnapshot 的公开运行态判定", async () => {
  const snap = await fetchRunningSnapshot({ list: async () => ({ items: [{ sessionId: "r1", running: true, blank: false }] }) });
  assert.equal(judgeRunning(snap, undefined, "r1").running, true);
  assert.equal(judgeRunning(snap, { get: () => ({ id: "x" }) }, "other").running, true, "不在快照但有 agent 时保守视为占用");
  const down = await inspectRunning({ list: async () => { throw new Error("x"); } }, { get: () => undefined }, "r1");
  assert.equal(down.available, false);
});

test("readArchivedSessionIds 优先读公开 archivedSessionIds getter，缺失时回退 storageDomain", () => {
  const pub = readArchivedSessionIds({ get: (k) => k === "workspaceRegistry" ? { pinnedSessionIds: [], archivedSessionIds: ["a", "b"] } : undefined });
  assert.equal(pub.known, true);
  assert.deepEqual([...pub.ids].sort(), ["a", "b"]);

  const fallback = readArchivedSessionIds({ get: (k) => k === "storageDomain" ? { get: () => ({ global: { get: () => ({ archivedSessionIds: ["c"] }) } }) } : undefined });
  assert.equal(fallback.known, true);
  assert.deepEqual([...fallback.ids], ["c"]);

  const unknown = readArchivedSessionIds({ get: () => undefined });
  assert.equal(unknown.known, false);
});

test("projectKey 规范化项目路径（平台语义）", () => {
  assert.equal(projectKey("E:\\Code\\Proj", "win32"), "e:/code/proj");
  assert.equal(projectKey("E:\\Code\\Proj\\", "win32"), "e:/code/proj");
  assert.equal(projectKey("  ", "win32"), null);
});

test("Config 未知配置键必须报 issues（响亮失败）", async () => {
  const { Config } = await import("../lib/config.js");
  const out = Config["~standard"].validate({ unknownKey: 1 });
  assert.ok(Array.isArray(out.issues) && out.issues.some((i) => i.path[0] === "unknownKey"));
  assert.equal(Config["~standard"].validate({ audit: false }).issues, undefined);
});

test("审计抛错只标记降级，保留宿主已确认的删除或 noop 结果", async () => {
  const { service } = makeOfficialService({
    config: { removeProjectionCache: false },
    deleteImpl(id) {
      if (id === "gone") throw Object.assign(new Error("missing"), { name: "WorkspaceUnknownSessionError" });
      return [id];
    },
    audit: { async record() { throw new Error("audit offline"); } },
  });
  for (const id of ["deleted", "gone"]) {
    const r = await service.deleteSession(id);
    assert.equal(r.ok, true);
    assert.equal(r.value.nothingDeleted, id === "gone");
    assert.equal(r.value.audit.ok, false);
    assert.equal(r.value.complete, false);
    assert.equal(r.value.partial, true);
    assert.deepEqual(r.value.degradations, [{ step: "audit", reason: "audit offline" }]);
  }
});

test("不同宿主使用相同 id 时各自执行删除，结果不能跨实例共享", async () => {
  const a = makeOfficialService({ deleteImpl: (id) => [id], config: { removeProjectionCache: false } });
  const b = makeOfficialService({ items: [{ sessionId: "same", running: true }], deleteImpl: (id) => [id] });
  const [deleted, refused] = await Promise.all([a.service.deleteSession("same"), b.service.deleteSession("same")]);
  assert.equal(deleted.ok, true);
  assert.equal(refused.error?.code, "refused");
  assert.deepEqual(b.calls, []);
});

test("投影缓存域表保留仍被使用或无法确认归属的替代拼写", async () => {
  const removed = [];
  const ctx = {
    sessionQuery: { listSessions: async () => [{ header: { id: "session-persisted" } }] },
    agents: {
      get(id) {
        if (id === "session-offline") throw new Error("agents unavailable");
        return id === "session-active" ? {} : undefined;
      },
    },
    storageDomain: {
      get: () => ({
        table: () => ({
          get: () => ({}),
          async deleteMany(keys) { removed.push(...keys); return keys.length; },
        }),
      }),
    },
  };
  const service = createService(ctx, resolveConfig({ removeProjectionCache: true, matchAlternateIdSpelling: true }), {});
  const ids = ["persisted", "active", "offline", "orphan"];
  const summary = await service.cleanupDeletedProjectionCaches(ids);
  assert.deepEqual(removed, [...ids, "session-orphan"]);
  assert.equal(summary.count, 5);
});

test("宿主只有 sessionQuery 时仍能列出会话，能力探测与列表行为一致", async () => {
  const ctx = { sessionQuery: { listSessions: async () => [] } };
  const service = createService(ctx, resolveConfig({ audit: false }), {});
  assert.equal(service.capabilities().listSessions, true);
  assert.equal((await service.listSessions()).ok, true);
});

test("SAFE-01：批内快照过期后重新探测，刚变 running 的会话被拒绝", async () => {
  let running = false;
  let listCalls = 0;
  const deleted = [];
  const services = {
    sessionController: { list: async () => { listCalls += 1; return { items: [{ sessionId: "late", running }] }; } },
    workspaceRegistry: { pinnedSessionIds: [], deleteSession: async (id) => { deleted.push(id); return [id]; } },
  };
  const ctx = { logger: { warn() {}, debug() {} }, get: (k) => services[k] };
  const svc = createService(ctx, resolveConfig({ audit: false, requireIdleSession: true, runningProbeTtlMs: 1000 }), { record: async () => ({ ok: true, path: null }) });
  const snap = await svc.freshRunningSnapshotForBatch();
  snap.fetchedAt = Date.now() - 5000; // 模拟批内已过 5 秒，超出 2s 保鲜期
  running = true;
  const r = await svc.deleteSession("late", { kind: "test" }, { runningSnapshot: snap });
  assert.equal(r.ok, false);
  assert.equal(r.error.code, "refused");
  assert.ok(listCalls >= 2, "快照过期必须重新探测");
  assert.deepEqual(deleted, []);
});

test("SAFE-01：运行态状态不可知（sessionController 不可用且 agents 读取失败）时保守拒绝", async () => {
  const deleted = [];
  const ctx = {
    logger: { warn() {}, debug() {} },
    get(k) {
      if (k === "workspaceRegistry") return { pinnedSessionIds: [], deleteSession: async (id) => { deleted.push(id); return [id]; } };
      if (k === "agents") return { get() { throw new Error("agents unavailable"); } };
      return undefined;
    },
  };
  const auditRec = [];
  const svc = createService(ctx, resolveConfig({ audit: true, requireIdleSession: true }), { record: async (e) => { auditRec.push(e); return { ok: true, path: null }; } });
  const r = await svc.deleteSession("s-unknown", { kind: "test" });
  assert.equal(r.ok, false);
  assert.equal(r.error.code, "probe-unavailable");
  assert.match(r.error.message, /无法确认会话运行状态/);
  assert.deepEqual(deleted, []);
  assert.equal(auditRec[0].phase, "refused-unknown");
});

test("SAFE-01：requireIdleSession:false 时即使运行态不可知也交由官方协议释放，不在本地拒绝", async () => {
  const deleted = [];
  const ctx = {
    logger: { warn() {}, debug() {} },
    get(k) {
      if (k === "workspaceRegistry") return { pinnedSessionIds: [], deleteSession: async (id) => { deleted.push(id); return [id]; } };
      return undefined;
    },
  };
  const svc = createService(ctx, resolveConfig({ audit: false, requireIdleSession: false }), { record: async () => ({ ok: true, path: null }) });
  const r = await svc.deleteSession("s-unknown", { kind: "test" });
  assert.equal(r.ok, true);
  assert.deepEqual(deleted, ["s-unknown"]);
});
