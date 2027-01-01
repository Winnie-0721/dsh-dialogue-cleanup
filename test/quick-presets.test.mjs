/**
 * CLEAN-01 快捷清理规则专项测试。
 * 验证：预设结果只给安全候选（排除运行/置顶/unknown）、时间阈值含边界、
 * 缺失活动时间不误当超期、未选项目的 project-archived 不给候选、空会话有明确 blank=true 证据。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createService } from "../lib/service.js";
import { resolveConfig } from "../lib/config.js";
import { expandPreset, matchesPresetRules, DAY_MS } from "../lib/presets.js";

const NOW = Date.now();
function setupWorld() {
  const records = [
    { header: { id: "arch-40", createdAt: NOW - 40 * DAY_MS, cwd: "/projA" } },
    { header: { id: "arch-10", createdAt: NOW - 10 * DAY_MS, cwd: "/projA" } },
    { header: { id: "arch-pin", createdAt: NOW - 60 * DAY_MS, cwd: "/projB" } },
    { header: { id: "arch-sub", createdAt: NOW - 50 * DAY_MS, cwd: "/projB", origin: "subagent", parentSession: "m1" } },
    { header: { id: "recent", createdAt: NOW - 2 * DAY_MS, cwd: "/projA" } },
    { header: { id: "blank-1", createdAt: NOW - 1 * DAY_MS, cwd: "/projA" } },
    { header: { id: "fork-old", createdAt: NOW - 45 * DAY_MS, cwd: "/projB", parentSession: "root-other" } },
  ];
  const summaries = [
    { sessionId: "arch-40", running: false, blank: false, updatedAt: NOW - 40 * DAY_MS, cwd: "/projA" },
    { sessionId: "arch-10", running: false, blank: false, updatedAt: NOW - 10 * DAY_MS, cwd: "/projA" },
    { sessionId: "arch-pin", running: false, blank: false, updatedAt: NOW - 60 * DAY_MS, cwd: "/projB" },
    { sessionId: "arch-sub", running: false, blank: false, updatedAt: NOW - 50 * DAY_MS, origin: "subagent", parentSessionId: "m1", cwd: "/projB" },
    { sessionId: "recent", running: false, blank: false, updatedAt: NOW - 2 * DAY_MS, cwd: "/projA" },
    { sessionId: "blank-1", running: false, blank: true, updatedAt: NOW - 1 * DAY_MS, cwd: "/projA" },
    { sessionId: "fork-old", running: false, blank: false, updatedAt: NOW - 45 * DAY_MS, cwd: "/projB" },
  ];
  const ctx = {
    logger: { warn() {}, debug() {} },
    get(name) {
      if (name === "sessionQuery") return { listSessions: async () => records };
      if (name === "sessionController") return { list: async () => ({ items: summaries }) };
      if (name === "workspaceRegistry") return { pinnedSessionIds: ["arch-pin"], archivedSessionIds: ["arch-40", "arch-10", "arch-pin", "arch-sub"], list: () => [] };
      return undefined;
    },
  };
  const svc = createService(ctx, resolveConfig({ audit: false }), { record: async () => ({ ok: true, path: null }) });
  return { svc };
}

test("CLEAN-01 预设：archived-30d 命中超期非置顶已归档会话，排除置顶与未满期项", async () => {
  const { svc } = setupWorld();
  const p30 = await svc.listSessions({ preset: "archived-30d" });
  const idsP = p30.value.items.map((r) => r.sessionId).sort();
  assert.deepEqual(idsP, ["arch-40", "arch-sub"], "arch-40 与非置顶子代理 arch-sub 命中（子代理非身份不明）；置顶 arch-pin 与未满30天 arch-10 排除");
  assert.equal(p30.value.preset.key, 'archived-30d');
  assert.ok(p30.value.preset.filteredOut >= 1, '如实报告被预设规则（未走完下拉筛选的剩余候选中按阈值剔除）过滤掉的数量');
});

test("CLEAN-01 预设：30/90 天边界含等号，缺失活动时间一律排除（不当过旧）", () => {
  const t = 1700000000000;
  const exp = expandPreset("archived-30d", {}, t);
  assert.equal(exp.rules.maxLastActivityMs, t - 30 * DAY_MS);
  assert.equal(matchesPresetRules({ sessionId: "a", archived: true, running: false, classification: "main", updatedAt: t - 30 * DAY_MS }, exp.rules, { pinnedIds: new Set(), pinnedKnown: true }), true, "恰好满 30 天算满足");
  assert.equal(matchesPresetRules({ sessionId: "b", archived: true, running: false, classification: "main", updatedAt: t - 30 * DAY_MS + 1 }, exp.rules, { pinnedIds: new Set(), pinnedKnown: true }), false);
  assert.equal(matchesPresetRules({ sessionId: "c", archived: true, running: false, classification: "main", updatedAt: null, createdAt: null }, exp.rules, { pinnedIds: new Set(), pinnedKnown: true }), false, "时间缺失一律排除");
});

test("CLEAN-01 预设：置顶集合不可读时不给出任何推荐删除候选", async () => {
  const ctx = {
    logger: { warn() {}, debug() {} },
    get(name) {
      if (name === "sessionQuery") return { listSessions: async () => [{ header: { id: "a1", createdAt: NOW - 90 * DAY_MS } }] };
      if (name === "sessionController") return { list: async () => ({ items: [{ sessionId: "a1", running: false, blank: false, updatedAt: NOW - 90 * DAY_MS }] }) };
      if (name === "workspaceRegistry") return {
        archivedSessionIds: ["a1"], // 归档集合可读（确认确实会进入候选池）
        get pinnedSessionIds() { throw new Error("pin state unreadable"); }, // 仅置顶读取失败
        list: () => [],
      };
      return undefined;
    },
  };
  const svc = createService(ctx, resolveConfig({ audit: false }), { record: async () => ({ ok: true, path: null }) });
  const normal = await svc.listSessions({ archived: "only", kind: "all" });
  assert.equal(normal.value.items.length, 1, "对照组：不看置顶时该行确实是候选");
  const res = await svc.listSessions({ preset: "archived-90d" });
  assert.equal(res.value.items.length, 0, "置顶状态不可读时绝不推荐可删候选（必须由置顶未知防线挡住）");
});

test("CLEAN-01 预设：project-archived 未指定项目时返回空集并带 select-project 提示，绝不退化成全库", async () => {
  const { svc } = setupWorld();
  const res = await svc.listSessions({ preset: "project-archived" });
  assert.equal(res.value.items.length, 0);
  assert.equal(res.value.preset.notice, 'select-project');
  const withProj = await svc.listSessions({ preset: "project-archived", project: "/projB" });
  assert.ok(withProj.value.items.length > 0);
  assert.ok(withProj.value.items.every((r) => r.project === '/projB' && r.archived === true && !r.pinned && !r.running));
});

test("CLEAN-01 预设：blank 预设只返回有宿主明确 blank=true 证据的会话且不被默认 hide 隐藏", async () => {
  const { svc } = setupWorld();
  const res = await svc.listSessions({ preset: "blank" });
  assert.deepEqual(res.value.items.map((r) => r.sessionId), ["blank-1"]);
  assert.equal(res.value.items[0].blank, true);
});

test("CLEAN-01 显式活动时间区间 lastActivityBefore / lastActivityAfter 含边界且排除缺失时间", async () => {
  const { svc } = setupWorld();
  const res = await svc.listSessions({ lastActivityBefore: NOW - 30 * DAY_MS, kind: 'all' });
  for (const row of res.value.items) {
    const at = Date.parse(row.updatedAt ?? row.createdAt);
    assert.ok(Number.isFinite(at) && at <= NOW - 30 * DAY_MS, "每行最后活动时间都必须早于阈值（ISO 解析回毫秒比较）");
  }
  assert.ok(!res.value.items.some((r) => r.sessionId === 'recent' || r.sessionId === 'blank-1'));
});