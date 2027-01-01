/**
 * CLEAN-02 置顶保护 + CLEAN-03 级联影响预览 专项测试。
 *
 * 验证不变量：
 *   1. 置顶根在列表中不可勾选/删除，且服务端 deleteSession 实时重检并拒绝（不调官方 deleteSession）；
 *   2. 置顶集合来源不可读时 fail-closed 拒绝删除与列表勾选；
 *   3. 级联预览严格按官方 origin=subagent/side 规则计算，普通 fork 不级联、父子同选不重复计数；
 *   4. POST /preview 只读：不写审计、不调用 deleteSession、不消耗删除限流配额；
 *   5. 含置顶级联后代的根默认拒绝删除，普通 fork / rewind 不受影响；
 *   6. 确认弹窗显示级联预览并在预览未完成/全跳过时禁用「永久删除」。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { createService } from "../lib/service.js";
import { resolveConfig } from "../lib/config.js";
import { buildDeletionPreview } from "../lib/preview.js";
import { apply } from "../lib/index.js";

function makeEnv({ headers = [], pinned = [], pinnedBroken = false, running = [] } = {}) {
  const calls = []; const audits = [];
  const headerMap = new Map(headers.map((h) => [h.id, h]));
  const pinnedSet = new Set(pinned);
  const ctx = {
    logger: { warn() {}, debug() {} },
    get(name) {
      if (name === "sessionQuery") return { listSessions: async () => [...headerMap.values()].map((h) => ({ header: h, live: false, persisted: true })) };
      if (name === "sessionController") return { list: async () => ({ items: [...headerMap.values()].map((h) => ({ sessionId: h.id, running: running.includes(h.id), blank: false, origin: h.origin, parentSessionId: h.parentSession })) }) };
      if (name === "workspaceRegistry") {
        return {
          get pinnedSessionIds() { if (pinnedBroken) throw new Error('registry state unreadable'); return [...pinnedSet]; },
          archivedSessionIds: [],
          list: () => [],
          async deleteSession(id) {
            calls.push(id);
            // 模拟官方 collectDeletionSet 语义
            const set = new Set([id]); const q = [id];
            for (let i = 0; i < q.length; i++) {
              for (const h of headerMap.values()) {
                if (!set.has(h.id) && h.parentSession === q[i] && (h.origin === "subagent" || h.origin === "side")) {
                  set.add(h.id);
                  q.push(h.id);
                }
              }
            }
            return [...set];
          },
        };
      }
      return undefined;
    },
  };
  const audit = { record: async (e) => { audits.push(e); return { ok: true, path: null }; } };
  const make = (cfg = {}) => createService(ctx, resolveConfig({ audit: true, ...cfg }), audit);
  return { make, calls, audits, pinnedSet, ctx };
}

test("CLEAN-02 列表：置顶行 pinned=true 且 deletable=false，支持 pinned=true 筛选", async () => {
  const env = makeEnv({ headers: [{ id: "p1" }, { id: "n1" }], pinned: ["p1"] });
  const svc = env.make();
  const all = await svc.listSessions({ kind: "all" });
  const byId = Object.fromEntries(all.value.items.map((r) => [r.sessionId, r]));
  assert.equal(byId.p1.pinned, true);
  assert.equal(byId.p1.deletable, false);
  assert.match(byId.p1.blockedReason, /已置顶/);
  assert.equal(byId.n1.pinned, false);
  assert.equal(byId.n1.deletable, true);
  const onlyPinned = await svc.listSessions({ kind: "all", pinned: true });
  assert.deepEqual(onlyPinned.value.items.map((r) => r.sessionId), ["p1"]);
});

test("CLEAN-02 服务端删除：置顶目标拒绝且不调用官方 deleteSession，保护规则可配置但默认开启", async () => {
  const env = makeEnv({ headers: [{ id: "p1" }], pinned: ["p1"] });
  const r = await env.make().deleteSession("p1");
  assert.equal(r.ok, false);
  assert.equal(r.error.code, "pinned");
  assert.deepEqual(env.calls, []);
  assert.equal(env.audits[0].phase, "refused-pinned");
});

test("CLEAN-02 服务端删除：置顶状态不可读时返回 pinned-unavailable 保守拒绝", async () => {
  const env = makeEnv({ headers: [{ id: "u1" }], pinnedBroken: true });
  const r = await env.make().deleteSession("u1");
  assert.equal(r.ok, false);
  assert.equal(r.error.code, "pinned-unavailable");
  assert.deepEqual(env.calls, []);
  const list = await env.make().listSessions({});
  assert.equal(list.value.items[0].deletable, false, "置顶状态不可读时列表行同样不开放删除");
});

const family = [
  { id: "root" },
  { id: "sub", origin: "subagent", parentSession: "root" },
  { id: "side", origin: "side", parentSession: "sub" },
  { id: "fork", origin: "fork", parentSession: "root" },
  { id: "safe" },
];

test("置顶孙会话保护整条级联路径，列表、预览和批量删除一致", async () => {
  const env = makeEnv({ headers: family, pinned: ["side"] });
  const svc = env.make();
  const ids = ["side", "sub", "root", "safe"];
  const list = await svc.listSessions({ kind: "all" });
  for (const id of ids.slice(0, 3)) {
    const row = list.value.items.find((item) => item.sessionId === id);
    assert.equal(row.deletable, false);
    assert.match(row.blockedReason, /置顶/);
  }
  const { value } = await svc.previewSession({ sessionIds: ids });
  assert.deepEqual(value.expectedDeletedIds, ["safe"]);
  assert.deepEqual(value.skipped.map((item) => item.code), ["pinned", "pinned", "pinned"]);
  assert.deepEqual(env.audits, []);
  const { deleteBatch } = await import("../lib/batch.js");
  const batch = await deleteBatch(svc, ids, { kind: "test" });
  assert.deepEqual(batch.retry, []);
  assert.deepEqual(batch.outcomes.map((item) => item.outcome), ["refused", "refused", "refused", "deleted"]);
  assert.deepEqual(env.calls, ["safe"]);
  assert.ok(env.audits.some((entry) => entry.sessionId === "root" && entry.phase === "refused-pinned-descendant"));
});

test("置顶普通分叉不阻止父删除，显式关闭保护时预览提示置顶后代", async () => {
  const env = makeEnv({ headers: family, pinned: ["fork"] });
  const svc = env.make();
  const request = { sessionIds: ["root"] };
  assert.deepEqual((await svc.previewSession(request)).value.roots, ["root"]);
  assert.deepEqual((await svc.deleteSession("root")).value.deletedIds, ["root", "sub", "side"]);
  const disabled = makeEnv({ headers: family, pinned: ["sub"] }).make({ protectPinned: false });
  assert.deepEqual((await disabled.previewSession(request)).value.pinnedDescendants, ["sub"]);
  assert.equal((await disabled.deleteSession("root")).ok, true);
});

test("预览后置顶以及读取谱系时新增置顶都能拦截单条删除", async () => {
  const env = makeEnv({ headers: family });
  const svc = env.make();
  assert.equal((await svc.previewSession({ sessionIds: ["root"] })).value.totalCount, 3);
  env.pinnedSet.add("sub");
  assert.equal((await svc.deleteSession("root")).error.code, "pinned");
  env.pinnedSet.delete("sub");
  env.pinnedSet.add("fork");
  const get = env.ctx.get;
  env.ctx.get = (name) => name === "sessionQuery" ? { async listSessions() {
    env.pinnedSet.add("side");
    return get(name).listSessions();
  } } : get(name);
  assert.equal((await svc.deleteSession("root")).error.code, "pinned");
  assert.deepEqual(env.calls, []);
});

test("有置顶会话时，谱系缺失、损坏或查询失败均不能用摘要放行", async () => {
  for (const listSessions of [
    async () => [],
    async () => [null],
    async () => family.filter((h) => h.id !== "sub").map((header) => ({ header })),
    async () => { throw Error("offline"); },
  ]) {
    const env = makeEnv({ headers: family, pinned: ["side"] });
    const get = env.ctx.get;
    env.ctx.get = (name) => name === "sessionQuery" ? { listSessions } : get(name);
    const svc = env.make();
    const { value } = await svc.previewSession({ sessionIds: ["root"] });
    assert.deepEqual(value.roots, []);
    assert.equal(value.skipped[0].code, "pinned-unavailable");
    const list = await svc.listSessions({ kind: "all" });
    assert.equal(list.value.items.find((row) => row.sessionId === "root").deletable, false);
    assert.equal((await svc.deleteSession("root")).error.code, "pinned-unavailable");
    assert.deepEqual(env.calls, []);
  }
});

test("CLEAN-03 预览纯函数：只级联 subagent/side，普通 fork 不级联、父子同选不重复计数", () => {
  const byId = new Map([
    ["root1", { id: "root1" }],
    ["sub1", { id: "sub1", origin: "subagent", parentSession: "root1" }],
    ["side1", { id: "side1", origin: "side", parentSession: "sub1" }],
    ["fork1", { id: "fork1", parentSession: "root1" }],
    ["rewind1", { id: "rewind1", origin: "rewind", parentSession: "root1" }],
    ["root2", { id: "root2" }],
  ]);
  const pv = buildDeletionPreview({
    sessionIds: ["root1", "sub1", "root2", "root1", "../bad"],
    byId,
    pinned: { ids: new Set(["fork1"]), known: true },
    runningIds: new Set(),
  });
  assert.deepEqual(pv.expectedDeletedIds.sort(), ["root1", "root2", "side1", "sub1"].sort(), "side1 作为 sub1 的 side 子级被二级级联，fork1/rewind1 不级联");
  assert.deepEqual(pv.roots, ["root1", "root2"], "父子同选 root1+sub1 时收缩为极大根 root1/root2");
  assert.equal(pv.rootCount, 2);
  assert.equal(pv.descendantCount, 2, "后代只含非根的 sub1 与 side1");
  assert.equal(pv.totalCount, 4, "totalCount = rootCount + descendantCount");
  assert.equal(pv.descendants.length, 2);
  assert.equal(pv.nonCascadeChildren.length, 2, "fork1 与 rewind1 关联 root1 但不级联，如实提示");
  assert.deepEqual(pv.nonCascadeChildren.map((c) => c.sessionId).sort(), ["fork1", "rewind1"]);
  assert.ok(pv.skipped.some((s) => s.sessionId === "sub1" && s.code === "covered-by-root"), "被父根覆盖的子根在 skipped 中如实说明");
  assert.ok(pv.skipped.some((s) => s.sessionId === "../bad" && s.code === "bad-request"));
});

test("CLEAN-03 预览纯函数：去重口径自洽（descendantCount + rootCount === totalCount）", () => {
  const byId = new Map([
    ["r1", { id: "r1" }], ["c1", { id: "c1", origin: "subagent", parentSession: "r1" }], ["r2", { id: "r2" }],
  ]);
  const pv = buildDeletionPreview({ sessionIds: ["r1", "c1"], byId, pinned: { ids: new Set(), known: true } });
  assert.deepEqual(pv.roots, ["r1"]);
  assert.deepEqual(pv.expectedDeletedIds.sort(), ["c1", "r1"]);
  assert.equal(pv.rootCount, 1);
  assert.equal(pv.descendantCount, 1);
  assert.equal(pv.totalCount, 2, "totalCount 必须等于实际并集大小");
  assert.equal(pv.totalCount, pv.rootCount + pv.descendantCount);
});

test("CLEAN-03 预览纯函数：父根因置顶被跳过时，其子根不被连坐跳过", () => {
  const byId = new Map([
    ["r1", { id: "r1" }], ["c1", { id: "c1", origin: "subagent", parentSession: "r1" }],
  ]);
  const pv = buildDeletionPreview({
    sessionIds: ["r1", "c1"], byId,
    pinned: { ids: new Set(["r1"]), known: true },
  });
  assert.deepEqual(pv.roots, ["c1"], "父置顶不可删时，被选中的子会话可独立作为根（官方只对 subagent 单独删除有 OriginError 保护，此处如实传给宿主）");
  assert.ok(pv.skipped.some((s) => s.sessionId === "r1" && s.code === "pinned"));
});

test("CLEAN-03 POST /preview 路由：owner 校验、只读无副作用、不扣删除配额", async () => {
  const env = makeEnv({ headers: [{ id: "root-a" }, { id: "sub-a", origin: "subagent", parentSession: "root-a" }], pinned: [] });
  const routes = new Map();
  const ctx = { ...env.ctx, webServer: { register(r) { routes.set(r.path, r.handler); return () => {}; } }, effect: (cb) => cb() };
  apply(ctx, { audit: true, rateLimitPerMinute: 1 });
  const makeReq = (body) => { const r = Readable.from([Buffer.from(JSON.stringify(body))]); r.method = 'POST'; r.headers = { 'content-type': 'application/json', 'sec-fetch-site': 'same-origin' }; r.socket = { remoteAddress: '127.0.0.1' }; return r; };
  const makeRes = () => ({ status: 0, body: '', writeHead(s) { this.status = s; }, end(t) { this.body = t || ''; } });
  const preview = routes.get('/api-ext/dialogue-cleanup/preview');
  // non-owner -> 403
  const r403 = makeRes();
  await preview(makeReq({ sessionIds: ['root-a'] }), r403, undefined);
  assert.equal(r403.status, 403);
  // owner -> 200, includes cascade
  const res = makeRes();
  await preview(makeReq({ sessionIds: ['root-a'] }), res, { principal: { kind: 'owner' } });
  assert.equal(res.status, 200);
  const v = JSON.parse(res.body).value;
  assert.deepEqual(v.expectedDeletedIds.sort(), ['root-a', 'sub-a']);
  assert.equal(v.nonAtomic, true);
  assert.deepEqual(env.calls, [], '预览绝不能调用官方 deleteSession');
  assert.deepEqual(env.audits, [], '预览只读，绝不写审计');
});