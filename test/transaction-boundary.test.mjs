import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm, readFile, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createService, __resetInFlight } from "../lib/service.js";
import { resolveConfig } from "../lib/config.js";
import { projectionCacheRoot } from "../lib/artifacts.js";

let counter = 0;
const auditOff = { record: async () => ({ ok: true, path: null }), enabled: false, path: null };

async function makeEnv({ services = {}, config = {}, audit = auditOff, emit = () => {} } = {}) {
  __resetInFlight();
  const base = await mkdtemp(join(tmpdir(), `dscc-tx-${(counter += 1)}-`));
  const root = join(base, "sessions");
  const prevHome = process.env.DSH_HOME;
  process.env.DSH_HOME = base;
  const live = new Map();
  const full = {
    sessions: { list: () => [...live.keys()].map((id) => ({ id })), store: live },
    sessionController: { list: async () => ({ items: [] }) },
    workspaceRegistry: { list: () => [] },
    agents: { get: () => undefined },
    ...services,
  };
  // 官方删除协议：deleteSession 删除存储并返回确认消失的 ID 集合。
  const prevRegistry = full.workspaceRegistry;
  full.workspaceRegistry = {
    ...prevRegistry,
    async deleteSession(id) {
      if (typeof prevRegistry.customDelete === "function") return prevRegistry.customDelete(id);
      const onDisk = await readFile(join(root, "projA", id, "session.v4.jsonl.zstd"), "utf8").then(() => true).catch(() => false);
      if (!onDisk && !live.has(id)) {
        const e = new Error(`cannot delete session '${id}'`);
        e.name = "WorkspaceUnknownSessionError";
        throw e;
      }
      await rm(join(root, "projA", id), { recursive: true, force: true });
      live.delete(id);
      return [id];
    },
  };
  const ctx = { logger: { warn() {}, debug() {} }, get: (k) => full[k], emit };
  const service = createService(ctx, resolveConfig({ audit: false, ...config }), audit);
  return {
    service, root, base, live, ctx,
    restore: async () => {
      if (prevHome === undefined) delete process.env.DSH_HOME;
      else process.env.DSH_HOME = prevHome;
      await rm(base, { recursive: true, force: true }).catch(() => {});
    },
  };
}

async function seedSession(root, sessionId, proj = "projA") {
  await mkdir(join(root, proj, sessionId), { recursive: true });
  await writeFile(join(root, proj, sessionId, "session.v4.jsonl.zstd"), "x");
}

async function seedProjectionCache(sessionId) {
  const dir = projectionCacheRoot();
  await mkdir(dir, { recursive: true });
  const file = join(dir, `${sessionId}.json`);
  await writeFile(file, JSON.stringify({ version: 7, record: { identity: {}, rows: {} } }));
  return file;
}

function titleReply(ids, title = "T") {
  return ids.map((id) => ({ sessionId: id, status: "fulfilled", value: { title: { title } } }));
}

test("事务边界：标题读取在途时删除同一条会话 —— 列表不挂起、不抛错，且后续请求无幽灵行", async () => {
  const corpus = [
    { header: { id: "s1", cwd: "E:\\p" }, live: true, persisted: true },
    { header: { id: "s2", cwd: "E:\\p" }, live: true, persisted: true },
  ];
  let releaseTitles;
  let titleCallStarted = false;
  const titlesGate = new Promise((resolve) => { releaseTitles = resolve; });
  const sessionsQuery = {
    listSessions: async () => corpus.map((r) => ({ ...r })),
    readTitleSnapshots: async (ids) => {
      titleCallStarted = true;
      await titlesGate;
      return titleReply(ids);
    },
  };
  const env = await makeEnv({ services: { sessionQuery: sessionsQuery } });
  try {
    env.live.set("s1", { detach: () => env.live.delete("s1") });
    env.live.set("s2", { detach: () => env.live.delete("s2") });
    await seedSession(env.root, "s1");
    await seedSession(env.root, "s2");

    const inFlightList = env.service.listSessions({ pageSize: 10 });
    for (let i = 0; i < 500 && !titleCallStarted; i += 1) await new Promise((r) => setTimeout(r, 2));
    assert.equal(titleCallStarted, true);

    const del = await env.service.deleteSession("s1");
    assert.equal(del.ok, true);
    assert.deepEqual(del.value.deletedIds, ["s1"]);
    assert.equal(del.value.runtime.deletionProtocol, "workspaceRegistry.deleteSession");

    corpus.splice(corpus.findIndex((r) => r.header.id === "s1"), 1);
    releaseTitles();

    const r1 = await inFlightList;
    assert.equal(r1.ok, true);
    assert.deepEqual(r1.value.items.map((i) => i.sessionId).sort(), ["s1", "s2"]);

    const r2 = await env.service.listSessions({ pageSize: 10 });
    assert.deepEqual(r2.value.items.map((i) => i.sessionId), ["s2"]);
    assert.equal(r2.value.titles?.fetched ?? 0, 0);
  } finally {
    await env.restore();
  }
});

test("事务边界：批量里一条被拒 + 一条非法 id —— 其余照删，总数与重试清单可信", async () => {
  const env = await makeEnv({
    services: {
      sessionController: {
        list: async () => ({
          items: [
            { sessionId: "b1", running: false, blank: false, updatedAt: 1 },
            { sessionId: "b2", running: true, blank: false, updatedAt: 1 },
            { sessionId: "b3", running: false, blank: false, updatedAt: 1 },
          ],
        }),
      },
    },
  });
  try {
    for (const id of ["b1", "b2", "b3"]) {
      env.live.set(id, { detach: () => env.live.delete(id) });
      await seedSession(env.root, id);
    }
    const batchSnapshot = await env.service.freshRunningSnapshotForBatch();
    const b1 = await env.service.deleteSession("b1", { kind: "test" }, { runningSnapshot: batchSnapshot });
    const b2 = await env.service.deleteSession("b2", { kind: "test" }, { runningSnapshot: batchSnapshot });
    const b3 = await env.service.deleteSession("b3", { kind: "test" }, { runningSnapshot: batchSnapshot });
    assert.equal(b1.ok, true);
    assert.equal(b3.ok, true);
    assert.equal(b2.ok, false);
    assert.equal(b2.error.code, "refused");
    assert.deepEqual([...env.live.keys()], ["b2"]);
  } finally {
    await env.restore();
  }
});

test("事务边界：批量中一条成功但有降级 —— 不得报 complete，且必须可重试", async () => {
  const env = await makeEnv({
    audit: { enabled: true, path: null, record: async () => ({ ok: false, path: null, error: "audit denied" }) },
    services: {
      sessionController: {
        list: async () => ({
          items: [
            { sessionId: "d1", running: false, blank: false, updatedAt: 1 },
            { sessionId: "d2", running: false, blank: false, updatedAt: 1 },
          ],
        }),
      },
    },
  });
  try {
    for (const id of ["d1", "d2"]) {
      env.live.set(id, { detach: () => env.live.delete(id) });
      await seedSession(env.root, id);
    }
    const snapshot = await env.service.freshRunningSnapshotForBatch();
    const r1 = await env.service.deleteSession("d1", { kind: "test" }, { runningSnapshot: snapshot });
    const r2 = await env.service.deleteSession("d2", { kind: "test" }, { runningSnapshot: snapshot });
    for (const r of [r1, r2]) {
      assert.equal(r.ok, true);
      assert.equal(r.value.complete, false);
      assert.equal(r.value.partial, true);
      assert.ok(r.value.degradations.some((d) => d.step === "audit"));
    }
  } finally {
    await env.restore();
  }
});

test("事务边界：审计写入还在途时读取列表 —— 会话已经算删掉了，不得复活", async () => {
  let releaseAudit;
  const auditGate = new Promise((resolve) => { releaseAudit = resolve; });
  let auditStarted = false;
  const audit = {
    enabled: true,
    path: null,
    record: async () => { auditStarted = true; await auditGate; return { ok: true, path: "/tmp/audit.jsonl" }; },
  };
  const corpus = [{ header: { id: "a1", cwd: "E:\\p" }, live: true, persisted: true }];
  const env = await makeEnv({
    audit,
    services: {
      sessionQuery: {
        listSessions: async () => corpus.map((r) => ({ ...r })),
        readTitleSnapshots: async (ids) => titleReply(ids),
      },
    },
  });
  try {
    env.live.set("a1", { detach: () => env.live.delete("a1") });
    await seedSession(env.root, "a1");
    const pendingDelete = env.service.deleteSession("a1");
    for (let i = 0; i < 500 && !auditStarted; i += 1) await new Promise((r) => setTimeout(r, 2));
    assert.equal(auditStarted, true, "前提：官方删除已完成、进入审计写入");

    corpus.splice(0, 1);
    const during = await env.service.listSessions({ pageSize: 10 });
    assert.equal(during.value.total, 0);

    releaseAudit();
    const done = await pendingDelete;
    assert.equal(done.ok, true);
    assert.equal(done.value.complete, true);
    assert.equal(done.value.audit.ok, true);
  } finally {
    await env.restore();
  }
});

test("事务边界：审计写入失败 —— 删除仍然成立，但必须如实降级且不得复活", async () => {
  const audit = { enabled: true, path: null, record: async () => ({ ok: false, path: null, error: "disk full" }) };
  const corpus = [{ header: { id: "a2", cwd: "E:\\p" }, live: true, persisted: true }];
  const env = await makeEnv({
    audit,
    services: {
      sessionQuery: {
        listSessions: async () => corpus.map((r) => ({ ...r })),
        readTitleSnapshots: async (ids) => titleReply(ids),
      },
    },
  });
  try {
    env.live.set("a2", { detach: () => env.live.delete("a2") });
    await seedSession(env.root, "a2");
    const r = await env.service.deleteSession("a2");
    assert.equal(r.ok, true);
    assert.ok(r.value.deletedIds.includes("a2"));
    assert.equal(r.value.complete, false);
    assert.equal(r.value.partial, true);
    assert.ok(r.value.degradations.some((d) => d.step === "audit"));
  } finally {
    await env.restore();
  }
});

test("事务边界：投影缓存删除成功 —— 计入 cacheFiles，主结论仍为完整成功", async () => {
  const corpus = [{ header: { id: "c1", cwd: "E:\\p" }, live: true, persisted: true }];
  const env = await makeEnv({
    config: { removeProjectionCache: true },
    services: {
      sessionQuery: {
        listSessions: async () => corpus.map((r) => ({ ...r })),
        readTitleSnapshots: async (ids) => titleReply(ids),
      },
    },
  });
  try {
    env.live.set("c1", { detach: () => env.live.delete("c1") });
    await seedSession(env.root, "c1");
    const cacheFile = await seedProjectionCache("c1");
    const r = await env.service.deleteSession("c1");
    assert.equal(r.ok, true);
    assert.equal(r.value.cacheFiles, 1);
    assert.equal(r.value.complete, true);
    await assert.rejects(() => readFile(cacheFile));
  } finally {
    await env.restore();
  }
});

test("事务边界：投影缓存条目是符号链接 —— fail-closed 不删、记入 skipped、主结论不变", async (t) => {
  const env = await makeEnv({ config: { removeProjectionCache: true } });
  try {
    await seedSession(env.root, "c2");
    const dir = projectionCacheRoot();
    const outside = join(env.base, "outside-target.json");
    await writeFile(outside, JSON.stringify({ version: 7 }));
    await mkdir(dir, { recursive: true });
    try {
      await symlink(outside, join(dir, "c2.json"), "file");
    } catch (e) {
      if (e?.code === "EPERM" || e?.code === "EACCES" || e?.code === "ENOTSUP") {
        t.skip("本环境无文件符号链接权限");
        return;
      }
      throw e;
    }
    const r = await env.service.deleteSession("c2");
    assert.equal(r.ok, true);
    assert.equal(r.value.cacheFiles, 0);
    assert.ok((r.value.skippedDetails ?? []).some((d) => String(d.path).endsWith("c2.json")));
    assert.equal(JSON.parse(await readFile(outside, "utf8")).version, 7);
  } finally {
    await env.restore();
  }
});

test("事务边界：投影缓存根路径异常 —— 视为「没有缓存」，不得抛错也不得伪造降级", async () => {
  const env = await makeEnv({ config: { removeProjectionCache: true } });
  try {
    await seedSession(env.root, "c3");
    const dir = projectionCacheRoot();
    await mkdir(join(dir, ".."), { recursive: true });
    await writeFile(dir, "not a directory");
    const r = await env.service.deleteSession("c3");
    assert.equal(r.ok, true);
    assert.equal(r.value.cacheFiles, 0);
    assert.equal(r.value.complete, true);
  } finally {
    await env.restore();
  }
});
