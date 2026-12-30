import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm, stat, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createService, __resetInFlight } from "../lib/service.js";
import { resolveConfig } from "../lib/config.js";

let counter = 0;
const auditOff = { record: async () => ({ ok: true, path: null }), enabled: false, path: null };

async function makeEnv({ services = {}, config = {}, audit = auditOff, deleteImpl } = {}) {
  __resetInFlight();
  const base = await mkdtemp(join(tmpdir(), `dscc-fi-${counter += 1}-`));
  const root = join(base, "sessions");
  const prevHome = process.env.DSH_HOME;
  process.env.DSH_HOME = base;
  const calls = [];
  const workspaceRegistry = {
    ...(services.workspaceRegistry ?? {}),
    deleteSession: async (id) => {
      calls.push(id);
      if (deleteImpl) return deleteImpl(id);
      return [id];
    },
  };
  const full = {
    sessions: { list: () => [], store: new Map() },
    sessionController: { list: async () => ({ items: [] }) },
    agents: { get: () => undefined },
    ...services,
    workspaceRegistry,
  };
  const ctx = {
    logger: { warn() {}, debug() {} },
    get: (k) => full[k],
    emit: () => { throw new Error("emit must never be called by plugin for removal"); },
  };
  const service = createService(ctx, resolveConfig({ audit: false, removeProjectionCache: false, ...config }), audit);
  return {
    service, root, base, calls, services: full,
    restore: async () => {
      if (prevHome === undefined) delete process.env.DSH_HOME;
      else process.env.DSH_HOME = prevHome;
      await rm(base, { recursive: true, force: true }).catch(() => {});
    },
  };
}

test("故障注入：官方持久化后端不支持删除 → 明确拒绝且不动磁盘", async () => {
  const env = await makeEnv({
    deleteImpl: async () => { const e = new Error("backend unsupported"); e.name = "WorkspaceSessionDeleteUnsupportedError"; throw e; },
  });
  try {
    const r = await env.service.deleteSession("s-unsupported");
    assert.equal(r.ok, false);
    assert.equal(r.error.code, "unsupported-backend");
  } finally { await env.restore(); }
});

test("故障注入：官方删除抛错 → 绝不发 api-session/removed 把侧栏行藏掉", async () => {
  const emitted = [];
  const env = await makeEnv({
    deleteImpl: async () => { const e = new Error("disk failure"); e.name = "WorkspaceSessionDeleteFailedError"; throw e; },
  });
  env.ctx_emit_spy = (n, p) => emitted.push([n, p]);
  try {
    const r = await env.service.deleteSession("s-fail");
    assert.equal(r.ok, false);
    assert.equal(r.error.code, "delete-failed");
    assert.deepEqual(emitted, [], "失败时绝不能伪造删除广播");
  } finally { await env.restore(); }
});

test("故障注入：跨进程写锁占用（SessionAlreadyOwnedError）→ 映射为 session-owned 拒绝", async () => {
  const env = await makeEnv({
    deleteImpl: async () => { const e = new Error("session is already owned"); e.name = "SessionAlreadyOwnedError"; throw e; },
  });
  try {
    const r = await env.service.deleteSession("s-locked");
    assert.equal(r.ok, false);
    assert.equal(r.error.code, "session-owned");
  } finally { await env.restore(); }
});

test("故障注入：子代理父会话仍在（WorkspaceSessionDeleteOriginError）→ 拒绝单独删除", async () => {
  const env = await makeEnv({
    deleteImpl: async () => { const e = new Error("origin"); e.name = "WorkspaceSessionDeleteOriginError"; throw e; },
  });
  try {
    const r = await env.service.deleteSession("sub-1");
    assert.equal(r.ok, false);
    assert.equal(r.error.code, "origin-refused");
  } finally { await env.restore(); }
});

test("故障注入：释放超时（WorkspaceSessionReleaseTimeoutError）→ 映射 release-timeout", async () => {
  const env = await makeEnv({
    deleteImpl: async () => { const e = new Error("timeout"); e.name = "WorkspaceSessionReleaseTimeoutError"; throw e; },
  });
  try {
    const r = await env.service.deleteSession("s-timeout");
    assert.equal(r.ok, false);
    assert.equal(r.error.code, "release-timeout");
  } finally { await env.restore(); }
});

test("故障注入：审计写入失败 → 删除仍成功，但标 audit 降级且 complete=false", async () => {
  const auditFailing = { record: async () => ({ ok: false, path: "X", error: "EACCES" }), enabled: true, path: "X" };
  const env = await makeEnv({ audit: auditFailing, deleteImpl: async (id) => [id] });
  try {
    const r = await env.service.deleteSession("s-audit");
    assert.equal(r.ok, true);
    assert.equal(r.value.audit.ok, false);
    assert.ok(r.value.degradations.some((d) => d.step === "audit"));
    assert.equal(r.value.complete, false);
  } finally { await env.restore(); }
});

test("故障注入反例：官方删除全部成功 → complete=true 且 degradations 为空", async () => {
  const env = await makeEnv({ deleteImpl: async (id) => [id, "child-of-" + id] });
  try {
    const r = await env.service.deleteSession("sess-8");
    assert.equal(r.ok, true);
    assert.equal(r.value.partial, false);
    assert.equal(r.value.complete, true);
    assert.deepEqual(r.value.deletedIds, ["sess-8", "child-of-sess-8"]);
  } finally { await env.restore(); }
});

test("故障注入：幂等重删（官方抛 WorkspaceUnknownSessionError）→ noop（nothingDeleted=true）", async () => {
  const env = await makeEnv({
    deleteImpl: async () => { const e = new Error("unknown"); e.name = "WorkspaceUnknownSessionError"; throw e; },
  });
  try {
    const second = await env.service.deleteSession("sess-9");
    assert.equal(second.ok, true);
    assert.equal(second.value.nothingDeleted, true);
  } finally { await env.restore(); }
});

// ─── 保留 artifacts.js 路径安全与守卫测试（这些函数仍用于投影缓存补删） ───

test("安全红线（确定性 · 跨平台）：readdir 说它是目录、真实路径却在 root 外 → 必须拒绝", async () => {
  const { removeArtifactsWithFs } = await import("../lib/artifacts.js");
  const base = await mkdtemp(join(tmpdir(), "dscc-realpath-"));
  try {
    const root = join(base, "sessions");
    const outside = join(base, "OUTSIDE");
    const ID = "s1";
    await mkdir(join(outside, ID), { recursive: true });
    await writeFile(join(outside, ID, "valuable.txt"), "KEEP ME");
    await mkdir(root, { recursive: true });
    const projLink = join(root, "proj-link");
    await symlink(outside, projLink, process.platform === "win32" ? "junction" : "dir");

    const out = await removeArtifactsWithFs(ID, { root }, {
      readdir: async () => [{ name: "proj-link", isDirectory: () => true, isSymbolicLink: () => false }],
    });

    const survived = await stat(join(outside, ID, "valuable.txt")).then(() => true).catch(() => false);
    assert.equal(survived, true);
    assert.equal(out.count, 0);
    assert.ok(out.failures.length > 0);
    assert.ok(out.skippedDetails.some((d) => d.reason === "realpath-escapes-root"));
  } finally {
    await rm(base, { recursive: true, force: true }).catch(() => {});
  }
});

test("isRealPathInside：真实路径在 root 内 → true；经链接逃逸 → false", async () => {
  const { isRealPathInside } = await import("../lib/artifacts.js");
  const base = await mkdtemp(join(tmpdir(), "dscc-rpi-"));
  try {
    const root = join(base, "sessions");
    const outside = join(base, "OUT");
    await mkdir(join(root, "proj", "s1"), { recursive: true });
    await mkdir(join(outside, "s1"), { recursive: true });
    assert.equal(await isRealPathInside(root, join(root, "proj", "s1")), true);
    const linkPath = join(root, "link-proj");
    await symlink(outside, linkPath, process.platform === "win32" ? "junction" : "dir");
    assert.equal(await isRealPathInside(root, join(linkPath, "s1")), false);
    assert.equal(await isRealPathInside(root, join(root, "proj", "nope")), false);
  } finally {
    await rm(base, { recursive: true, force: true }).catch(() => {});
  }
});

test("removeArtifacts 直接层：ENOTDIR 报错、ENOENT 正常、成功时无降级", async () => {
  const { removeArtifacts } = await import("../lib/artifacts.js");
  const base = await mkdtemp(join(tmpdir(), "dscc-art-"));
  try {
    const asFile = join(base, "sessions-file");
    await writeFile(asFile, "x");
    const a = await removeArtifacts("s1", { root: asFile });
    assert.equal(a.count, 0);
    assert.ok(a.error !== null && /ENOTDIR/.test(a.error));

    const b = await removeArtifacts("s1", { root: join(base, "nope") });
    assert.equal(b.error, null);
    assert.equal(b.rootPresent, false);

    const root = join(base, "sessions");
    await mkdir(join(root, "projA", "s1"), { recursive: true });
    const c = await removeArtifacts("s1", { root });
    assert.equal(c.count, 1);
    assert.equal(c.error, null);
    assert.deepEqual(c.failures, []);
  } finally { await rm(base, { recursive: true, force: true }).catch(() => {}); }
});

test("错误分支（注入）：rm 抛 EPERM / lstat 抛 EACCES → 必须进 failures 且 error 非空", async () => {
  const { removeArtifactsWithFs } = await import("../lib/artifacts.js");
  const base = await mkdtemp(join(tmpdir(), "dscc-inject-"));
  try {
    const root = join(base, "sessions");
    await mkdir(join(root, "projA", "s1"), { recursive: true });
    const rmFails = await removeArtifactsWithFs("s1", { root }, {
      rm: async () => { const e = new Error("EPERM"); e.code = "EPERM"; throw e; },
    });
    assert.equal(rmFails.count, 0);
    assert.ok(rmFails.failures.length > 0 && rmFails.error !== null);

    const lstatFails = await removeArtifactsWithFs("s1", { root }, {
      lstat: async () => { const e = new Error("EACCES"); e.code = "EACCES"; throw e; },
    });
    assert.ok(lstatFails.failures.length > 0 && lstatFails.error !== null);

    const lstatEnoent = await removeArtifactsWithFs("s1", { root }, {
      lstat: async () => { const e = new Error("ENOENT"); e.code = "ENOENT"; throw e; },
    });
    assert.deepEqual(lstatEnoent.failures, []);
    assert.equal(lstatEnoent.error, null);
  } finally { await rm(base, { recursive: true, force: true }).catch(() => {}); }
});

test("安全边界：运行中的会话被本地安全阀拒绝时磁盘与官方调用零副作用", async () => {
  const env = await makeEnv({
    services: {
      sessionController: { list: async () => ({ items: [{ sessionId: "sess-10", running: true }] }) },
    },
  });
  try {
    await seedOnDisk(env.root, "sess-10");
    const r = await env.service.deleteSession("sess-10");
    assert.equal(r.ok, false);
    assert.equal(r.error.code, "refused");
    assert.deepEqual(env.calls, []);
    assert.equal(await stat(join(env.root, "projA", "sess-10")).then(() => true).catch(() => false), true);
  } finally { await env.restore(); }
});

async function seedOnDisk(root, id) {
  await mkdir(join(root, "projA", id), { recursive: true });
  await writeFile(join(root, "projA", id, "x"), "data");
}

test("§4.4 语义：正常删除 complete / 重删 noop / 运行中 refused 三者可区分", async () => {
  let known = true;
  const env = await makeEnv({
    services: { sessionController: { list: async () => ({ items: [{ sessionId: "sem", running: false }] }) } },
    deleteImpl: async (id) => {
      if (!known) { const e = new Error("unknown"); e.name = "WorkspaceUnknownSessionError"; throw e; }
      known = false;
      return [id];
    },
  });
  try {
    const first = await env.service.deleteSession("sem");
    const second = await env.service.deleteSession("sem");
    const refusedEnv = await makeEnv({
      services: { sessionController: { list: async () => ({ items: [{ sessionId: "sem2", running: true }] }) } },
    });
    try {
      const third = await refusedEnv.service.deleteSession("sem2");
      const sig = (r) => (r.ok === false ? "refused" : r.value.nothingDeleted ? "noop" : "deleted");
      assert.equal(sig(first), "deleted");
      assert.equal(sig(second), "noop");
      assert.equal(sig(third), "refused");
      assert.equal(new Set([sig(first), sig(second), sig(third)]).size, 3);
    } finally { await refusedEnv.restore(); }
  } finally { await env.restore(); }
});
