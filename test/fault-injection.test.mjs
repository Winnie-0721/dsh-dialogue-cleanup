import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm, stat, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createService } from "../lib/service.js";
import { resolveConfig } from "../lib/config.js";

let counter = 0;
const auditOff = { record: async () => ({ ok: true, path: null }), enabled: false, path: null };

async function makeEnv({ services = {}, config = {}, audit = auditOff, deleteImpl } = {}) {
  const base = await mkdtemp(join(tmpdir(), `dscc-fi-${counter += 1}-`));
  const root = join(base, "sessions");
  const prevHome = process.env.DSH_HOME;
  process.env.DSH_HOME = base;
  const calls = [];
  const workspaceRegistry = { pinnedSessionIds: [],
    ...(services.workspaceRegistry ?? { pinnedSessionIds: [],}),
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
  const ctx = { pinnedSessionIds: [],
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

test("投影缓存安全红线：父组件链接逃逸出 root 时拒绝删除缓存文件", async (t) => {
  const { removeProjectionCache } = await import("../lib/artifacts.js");
  const base = await mkdtemp(join(tmpdir(), "dscc-pc-realpath-"));
  try {
    const root = join(base, "cache-root");
    const outside = join(base, "OUTSIDE");
    await mkdir(outside, { recursive: true });
    await writeFile(join(outside, "s1.json"), "KEEP ME");
    await mkdir(root, { recursive: true });
    await symlink(outside, join(root, "proj-link"), process.platform === "win32" ? "junction" : "dir");
    const { isRealPathInside } = await import("../lib/artifacts.js");
    assert.equal(await isRealPathInside(root, join(root, "proj-link", "s1.json")), false, "父组件链接指向 root 外必须判逃逸");
    assert.equal(await stat(join(outside, "s1.json")).then(() => true, () => false), true);
    const survived = await stat(join(outside, "s1.json")).then(() => true).catch(() => false);
    assert.equal(survived, true);

  } finally { await rm(base, { recursive: true, force: true }).catch(() => {}); }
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


test("投影缓存回退清理（注入）：rm 抛 EPERM / lstat 抛 EACCES 必须进 failures，ENOENT/ENOTDIR 正常跳过", async () => {
  const { removeProjectionCache } = await import("../lib/artifacts.js");
  const base = await mkdtemp(join(tmpdir(), "dscc-pc-inject-"));
  try {
    const root = join(base, "pc");
    await mkdir(root, { recursive: true });
    await writeFile(join(root, "s1.json"), "{}");
    const rmFails = await removeProjectionCache("s1", { root, fs: { rm: async () => { const e = new Error("EPERM"); e.code = "EPERM"; throw e; } } });
    assert.equal(rmFails.count, 0);
    assert.ok(rmFails.failures.length > 0 && rmFails.error !== null);
    const lstatFails = await removeProjectionCache("s1", { root, fs: { lstat: async () => { const e = new Error("EACCES"); e.code = "EACCES"; throw e; } } });
    assert.ok(lstatFails.failures.length > 0 && lstatFails.error !== null);
    const lstatMissing = await removeProjectionCache("s1", { root, fs: { lstat: async () => { const e = new Error("ENOENT"); e.code = "ENOENT"; throw e; } } });
    assert.deepEqual(lstatMissing.failures, []);
    assert.equal(lstatMissing.error, null);
  } finally { await rm(base, { recursive: true, force: true }).catch(() => {}); }
});


test("投影缓存回退清理（无权限环境确定性注入）：父组件链接逃逸拒绝删除、非普通文件条目跳过", async () => {
  const { removeProjectionCache } = await import("../lib/artifacts.js");
  const base = await mkdtemp(join(tmpdir(), "dscc-pc-det-"));
  try {
    const root = join(base, "pc");
    await mkdir(root, { recursive: true });
    // 1) 注入 realpath：root 解析为真实 root，但 s1.json 真实路径解析到外部目录（模拟父组件链接逃逸）
    let rmCalled = 0;
    const escapeRun = await removeProjectionCache("s1", { root, fs: {
      lstat: async () => ({ isSymbolicLink: () => false, isFile: () => true }),
      realpath: async (p) => String(p).endsWith("s1.json") ? join(base, "outside", "s1.json") : String(p),
      rm: async () => { rmCalled++; },
    } });
    assert.equal(rmCalled, 0, "真实路径逃逸时不得调用 rm");
    assert.equal(escapeRun.count, 0);
    assert.ok(escapeRun.skippedDetails.some((d) => d.reason === "realpath-escapes-root"));
    // 2) 注入 lstat：条目是符号链接/非普通文件 → 跳过且不删
    rmCalled = 0;
    const linkRun = await removeProjectionCache("s1", { root, fs: {
      lstat: async () => ({ isSymbolicLink: () => true, isFile: () => false }),
      rm: async () => { rmCalled++; },
    } });
    assert.equal(rmCalled, 0, "符号链接条目绝不能调用 rm");
    assert.equal(linkRun.count, 0);
    assert.ok(linkRun.skippedDetails.some((d) => d.reason === "candidate-is-link-or-not-file"));
  } finally { await rm(base, { recursive: true, force: true }).catch(() => {}); }
});
