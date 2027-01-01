/**
 * CLEAN-04 存储占用查看专项测试。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createService } from "../lib/service.js";
import { resolveConfig } from "../lib/config.js";

import { createSizeReader } from "../lib/session-sizes.js";

const IDS = ["small", "big", "zero", "page2-big", "unknown-s"];

function makeEnv({ persistence, withStat = false, ids = IDS } = {}) {
  const stats = { listCalls: 0, statCalls: 0, deleted: [] };
  const pers = persistence ?? {
    async list() {
      stats.listCalls += 1;
      return [
        { header: { id: "small" }, sizeBytes: 100 },
        { header: { id: "big" }, sizeBytes: 5000000 },
        { header: { id: "zero" }, sizeBytes: 0 },
        { header: { id: "page2-big" }, sizeBytes: 10000000 },
      ];
    },
  };
  if (withStat) {
    const origStat = pers.stat;
    pers.stat = async (id) => { stats.statCalls += 1; return origStat ? origStat(id) : undefined; };
  }
  const ctx = {
    logger: { warn() {}, debug() {} },
    get(name) {
      if (name === "sessionQuery") return { listSessions: async () => ids.map((id) => ({ header: { id, createdAt: 1000 } })) };
      if (name === "sessionController") return { list: async () => ({ items: ids.map((id, i) => ({ sessionId: id, running: false, blank: false, updatedAt: 2000 + i })) }) };
      if (name === "workspaceRegistry") return { pinnedSessionIds: [], archivedSessionIds: [], list: () => [], async deleteSession(id) { stats.deleted.push(id); return [id]; } };
      if (name === "sessionPersistence") return pers;
      return undefined;
    },
  };
  const svc = createService(ctx, resolveConfig({ audit: false }), { record: async () => ({ ok: true, path: null }) });
  return { svc, stats };
}

test("CLEAN-04 默认零开销：未开启 includeSize 时不调用 persistence.list / stat", async () => {
  const { svc, stats } = makeEnv({ withStat: true });
  const r = await svc.listSessions({ kind: 'all' });
  assert.equal(r.ok, true);
  assert.equal(stats.listCalls, 0);
  assert.equal(stats.statCalls, 0);
  assert.equal(r.value.sizes.requested, false);
  assert.ok(r.value.items.every((row) => row.sizeBytes === null));
});

test("CLEAN-04 按大小排序在分页前生效，未知大小排最后且 0 与未知严格区分", async () => {
  const { svc, stats } = makeEnv({ withStat: true });
  const r = await svc.listSessions({ kind: 'all', sort: 'size', pageSize: 2, page: 1 });
  assert.deepEqual(r.value.items.map((i) => i.sessionId), ["page2-big", "big"]);
  const p2 = await svc.listSessions({ kind: "all", sort: "size", pageSize: 2, page: 2 });
  assert.deepEqual(p2.value.items.map((i) => i.sessionId), ["small", "zero"]);
  assert.equal(p2.value.items[1].sizeBytes, 0);
  const p3 = await svc.listSessions({ kind: "all", sort: "size", pageSize: 2, page: 3 });
  assert.deepEqual(p3.value.items.map((i) => i.sessionId), ["unknown-s"]);
  assert.equal(p3.value.items[0].sizeBytes, null);
  assert.ok(stats.listCalls >= 1);
});

test("CLEAN-04 includeSize 保持原排序：批量 list 一次读取、15s 缓存且删除后失效", async () => {
  const { svc, stats } = makeEnv();
  const a = await svc.listSessions({ kind: 'all', includeSize: true });
  assert.equal(a.value.sizes.supported, true);
  assert.equal(a.value.sizes.measuredCount, 4);
  assert.equal(a.value.sizes.unknownCount, 1);
  assert.equal(a.value.sizes.knownTotalBytes, 15000100);
  assert.equal(a.value.items[0].sessionId, "unknown-s", "活动序保持 updatedAt 最大者 unknown-s 第一（不被大小重排）");
  await svc.listSessions({ kind: 'all', includeSize: true });
  assert.equal(stats.listCalls, 1, 'TTL 内复用快照');
  await svc.deleteSession('small');
  await svc.listSessions({ kind: 'all', includeSize: true });
  assert.equal(stats.listCalls, 2, '删除后大小快照缓存失效');
});

test("CLEAN-04 不支持大小的后端（无 sizeBytes）：如实显示全部未知且不伪造 0", async () => {
  const { svc } = makeEnv({
    persistence: { async list() { return [{ header: { id: 'small' } }, { header: { id: 'big' } }]; } },
  });
  const r = await svc.listSessions({ kind: 'all', includeSize: true });
  assert.ok(r.value.items.every((row) => row.sizeBytes === null));
  assert.equal(r.value.sizes.knownTotalBytes, 0);
});

test("CLEAN-04 list 抛错但支持 stat 时回退有界 stat", async () => {
  let statCalls = 0;
  const { svc } = makeEnv({
    persistence: {
      async list() { throw new Error('list unsupported'); },
      async stat(id) { statCalls += 1; return id === 'big' ? { sizeBytes: 999999 } : { sizeBytes: 10 }; },
    },
  });
  const r = await svc.listSessions({ kind: 'all', includeSize: true });
  assert.ok(statCalls > 0);
  assert.ok(r.value.items.some((row) => row.sizeBytes === 999999));
});

test("CLEAN-04 统计只回填本页，搜索仅回填匹配项，缓存区分 0 与失败", async () => {
  const calls = [];
  const { svc } = makeEnv({ persistence: {
    async list() { return [{ header: { id: "big" }, sizeBytes: 500 }]; },
    async stat(id) {
      calls.push(id);
      if (id === "zero") return { sizeBytes: 0 };
      throw new Error("missing");
    },
  } });
  const query = { kind: "all", page: 2, pageSize: 2, includeSize: true };
  const { value } = await svc.listSessions(query);
  assert.deepEqual(calls, ["zero"]);
  assert.deepEqual(value.items.map((row) => row.sizeBytes), [0, 500]);
  assert.equal(value.sizes.knownTotalBytes, 500);
  const search = { kind: "all", query: "big", sort: "size" };
  const found = await svc.listSessions(search);
  assert.deepEqual(found.value.items.map((row) => row.sizeBytes), [500, null]);
  await svc.listSessions(search);
  assert.deepEqual(calls, ["zero", "page2-big"]);
  await svc.listSessions({ ...query, refresh: true });
  assert.deepEqual(calls, ["zero", "page2-big", "zero"]);
});

test("CLEAN-04 超过 1000 条的分页与全局排序，跨请求复用并发名额", async () => {
  const ids = Array.from({ length: 1101 }, (_, i) => "session-" + i);
  let active = 0, peak = 0, calls = 0;
  const { svc } = makeEnv({ ids, persistence: {
    async stat(id) {
      calls++;
      peak = Math.max(peak, ++active);
      await new Promise((resolve) => setImmediate(resolve));
      active--;
      return { sizeBytes: id === ids[0] ? 9000 : 1 };
    },
  } });
  const page = { kind: "all", pageSize: 50, includeSize: true };
  const last = await svc.listSessions({ ...page, page: 23 });
  assert.equal(calls, 1);
  assert.equal(last.value.items[0].sizeBytes, 9000);
  await Promise.all([1, 2, 1].map((n) => svc.listSessions({ ...page, page: n })));
  assert.equal(calls, 101);
  const sorted = await svc.listSessions({ ...page, sort: "size", refresh: true });
  assert.equal(sorted.value.items[0].sessionId, ids[0]);
  assert.equal(sorted.value.items[1].sessionId, ids.at(-1), "同大小按最近活动排序");
  assert.equal(calls, 101 + ids.length);
  assert.ok(peak > 1 && peak <= 16, "并发应在 2 到 16 之间，实际 " + peak);
});

test("CLEAN-04 并发读取复用批量快照，刷新后的数据不被旧请求覆盖", async () => {
  let calls = 0;
  let finish;
  const first = new Promise((resolve) => { finish = resolve; });
  const { svc } = makeEnv({ persistence: {
    async list() {
      const revision = ++calls;
      if (revision === 1) await first;
      return [{ header: { id: "big" }, sizeBytes: revision }];
    },
  } });
  const request = { kind: "all", includeSize: true };
  const readers = [svc.listSessions(request), svc.listSessions(request)];
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls, 1);
  const fresh = await svc.listSessions({ ...request, refresh: true });
  assert.equal(fresh.value.sizes.knownTotalBytes, 2);
  finish();
  for (const old of await Promise.all(readers)) assert.equal(old.value.sizes.knownTotalBytes, 1);
  const current = await svc.listSessions(request);
  assert.equal(current.value.sizes.knownTotalBytes, 2);
  assert.equal(calls, 2);
});

test("CLEAN-04 空结果跳过读取，负值、非数字与非整数字节保持未知", async () => {
  let reads = 0;
  const { svc } = makeEnv({ persistence: {
    async list() {
      reads++;
      return [-9, NaN, 1.5, "10", Infinity].map((sizeBytes, i) => ({ header: { id: IDS[i] }, sizeBytes }));
    },
  } });
  const result = await svc.listSessions({ kind: "all", query: "not-here", sort: "size" });
  assert.equal(result.value.total, 0);
  assert.equal(reads, 0);
  const all = await svc.listSessions({ kind: "all", sort: "size" });
  assert.equal(all.value.sizes.unknownCount, IDS.length);
  assert.equal(all.value.sizes.supported, false);
  assert.equal(all.value.sizes.measuredCount, 0);
});

test("大小查询超时不阻塞普通列表，批量读取挂起时仍返回完整分页且下一次可恢复", { timeout: 4000 }, async () => {
  let calls = 0, signal;
  const { svc } = makeEnv({ persistence: {
    list(options) {
      signal = options.signal;
      if (++calls === 1) return new Promise(() => {});
      return [{ header: { id: "big" }, sizeBytes: 99 }];
    },
  } });
  const sorted = svc.listSessions({ kind: "all", sort: "size", pageSize: 2 });
  await new Promise((resolve) => setImmediate(resolve));
  const regular = await svc.listSessions({ kind: "all" });
  assert.equal(regular.value.total, IDS.length);
  assert.equal(regular.value.sizes.requested, false);
  assert.equal(signal.aborted, false);
  const { value } = await sorted;
  assert.equal(signal.aborted, true);
  assert.equal(value.sizes.timedOut, true);
  assert.equal(value.sizes.unknownCount, 2);
  assert.equal(value.total, IDS.length);
  assert.deepEqual(value.items.map((row) => row.sizeBytes), [null, null]);
  const recovered = await svc.listSessions({ kind: "all", includeSize: true });
  assert.equal(recovered.value.sizes.knownTotalBytes, 99);
  assert.equal(calls, 2);
});

test("并发统计共用超时预算，保留已知零字节、停止排队并丢弃迟到结果", { timeout: 2000 }, async () => {
  const calls = [];
  let complete;
  const stalled = new Promise((resolve) => { complete = resolve; });
  const persistence = {
    async list() { return [{ header: { id: "s0" }, sizeBytes: 0 }]; },
    stat(id, { signal }) {
      calls.push({ id, signal });
      return stalled;
    },
  };
  const reader = createSizeReader({ get: () => persistence }, 80);
  const rows = Array.from({ length: 100 }, (_, i) => ({ sessionId: "s" + i }));
  const [page, sort] = await Promise.all([reader.read(rows.slice(0, 50)), reader.read(rows)]);
  assert.equal(page.timedOut, true);
  assert.equal(sort.timedOut, true);
  assert.deepEqual([...page.byId], [["s0", 0]]);
  assert.equal(calls.length, 16);
  assert.ok(calls.every(({ signal }) => signal.aborted));
  complete({ sizeBytes: 123 });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls.length, 16);
  assert.deepEqual([...sort.byId], [["s0", 0]]);
  const next = await reader.read(rows.slice(0, 2));
  assert.equal(next.byId.get("s1"), 123);
  assert.equal(next.timedOut, false);
});
