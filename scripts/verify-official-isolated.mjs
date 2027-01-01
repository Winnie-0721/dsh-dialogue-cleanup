/**
 * 隔离验收脚本（不纳入 npm test 自动套件，需要官方 DSH 包，使用临时 DSH_HOME，绝不触碰真实会话）：
 *   方式 A（CI / 普通 Node，包已装在指定目录或当前仓库 node_modules）：
 *     node scripts/verify-official-isolated.mjs
 *     或通过 DSCC_VERIFY_NODE_MODULES=<dir> 指定已 npm install 官方包的 node_modules 路径。
 *   方式 B（本机已安装桌面版，直接读 app.asar 里的官方包）：
 *     ELECTRON_RUN_AS_NODE=1 "<DSH Electron>" scripts/verify-official-isolated.mjs
 *     环境变量 DSH_INSTALL_DIR 指向安装包的 @deepseek-ai/dsh 目录。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const originalDshHome = process.env.DSH_HOME;
const scopedNodeModules = process.env.DSCC_VERIFY_NODE_MODULES
  ? path.resolve(process.env.DSCC_VERIFY_NODE_MODULES)
  : null;
const base = scopedNodeModules
  ? scopedNodeModules
  : process.env.DSH_INSTALL_DIR
    ? path.resolve(process.env.DSH_INSTALL_DIR, '..', '..')
    : path.resolve('node_modules');

async function imp(pkg) {
  // 1. 指定了 node_modules 根目录（或默认 cwd/node_modules）：按文件系统定位包目录并读 package.json 入口。
  const pkgDir = path.join(base, pkg);
  if (fs.existsSync(path.join(pkgDir, 'package.json'))) {
    const pkgJson = JSON.parse(fs.readFileSync(path.join(pkgDir, 'package.json'), 'utf8'));
    const exp = pkgJson.exports?.['.'];
    const rel = typeof exp === 'string' ? exp : (exp?.default ?? exp?.import ?? pkgJson.main ?? './lib/index.js');
    return import(pathToFileURL(path.resolve(pkgDir, rel)).href);
  }
  // 2. 从仓库 node_modules 用 Node 包解析器解析（例如临时安装到仓库或测试工作区）。
  if (!process.env.DSH_INSTALL_DIR || scopedNodeModules) {
    const resolved = import.meta.resolve(pkg);
    if (resolved.startsWith('file:')) return import(resolved);
  }
  throw new Error('cannot locate official package: ' + pkg + ' under ' + base);
}

const { Context } = await imp('@deepseek-ai/cordis');
const storage = await imp('@deepseek-ai/dsh-storage');
const storageJson = await imp('@deepseek-ai/dsh-storage-json');
const storageDomain = await imp('@deepseek-ai/dsh-storage-domain');
const wsMod = await imp('@deepseek-ai/dsh-workspace');

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dscc-official-acc-'));
const results = [];
const ok = (name, cond, detail = '') => {
  results.push({ name, pass: !!cond });
  console.log((cond ? 'PASS' : 'FAIL') + '  ' + name + (detail ? ' :: ' + detail : ''));
};

async function makeWorld({ deleteCapable = true, lockHolder = null } = {}) {
  const ctx = new Context();
  const stored = new Map();
  const live = new Map();
  const persistence = {
    capabilities: () => ({ delete: deleteCapable }),
    async stat(id) { return (live.has(id) || stored.has(id)) ? { id } : undefined; },
    async list() { return [...stored.values()].map((h) => ({ header: { ...h } })); },
    async reserveDeletion(id) {
      if (lockHolder !== null && (id === lockHolder || lockHolder === '*')) {
        const e = new Error(`session "${id}" is already owned by an active write handle`);
        e.name = 'SessionAlreadyOwnedError';
        throw e;
      }
      return {
        async delete() { stored.delete(id); live.delete(id); },
        async release() {},
      };
    },
  };
  ctx.provide('sessionPersistence');
  ctx.set('sessionPersistence', persistence);
  ctx.provide('sessions');
  ctx.set('sessions', { list: () => [...live.values()], get: (id) => live.get(id) });

  await ctx.plugin(storage.default, {});
  await ctx.plugin(storageJson, { root: path.join(tmpRoot, 'storage-json-' + Math.random().toString(36).slice(2)) });
  await ctx.plugin(storageDomain, { backend: 'json' });
  await ctx.plugin(wsMod.WorkspaceRegistry, { deleteReleaseTimeoutMs: 500 });

  const seedSession = (id, opts = {}) => {
    const header = { id, createdAt: Date.now(), ...opts };
    stored.set(id, header);
    live.set(id, { header, id });
  };
  return { ctx, registry: ctx.get('workspaceRegistry'), stored, live, seedSession };
}

try {
  // 1. Cascade: root + subagent + side descendants; ordinary fork preserved
  {
    const w = await makeWorld();
    w.seedSession('root1');
    w.seedSession('child-sub', { origin: 'subagent', parentSession: 'root1' });
    w.seedSession('child-side', { origin: 'side', parentSession: 'root1' });
    w.seedSession('fork-keep', { parentSession: 'root1' });
    let stopSet = null, delSet = null;
    const stoppedTasks = [];
    w.ctx.on('workspace/session-stop', ({ sessionIds }) => { stopSet = [...sessionIds]; stoppedTasks.push(...sessionIds); });
    w.ctx.on('workspace/session-deleted', ({ sessionIds }) => { delSet = [...sessionIds]; });
    const gone = await w.registry.deleteSession('root1');
    ok('1a. 根 + 子代理 + 侧边对话后代被级联删除', gone.length === 3 && gone.includes('root1') && gone.includes('child-sub') && gone.includes('child-side') && !w.stored.has('root1'), JSON.stringify(gone));
    ok('1b. 普通 fork（origin 非 subagent/side）不被连带删除', w.stored.has('fork-keep'));
    ok('1c. 官方派发 workspace/session-stop 与 workspace/session-deleted（供侧栏/调度同步）', Array.isArray(stopSet) && stopSet.length === 3 && Array.isArray(delSet) && delSet.length === 3);
    ok('1d. 定时任务/jobs 所有者监听 session-stop 收到整组停止通知', stoppedTasks.includes('root1') && stoppedTasks.includes('child-sub'));
  }

  // 2. Origin protection
  {
    const w = await makeWorld();
    w.seedSession('parent-p');
    w.seedSession('sub-p', { origin: 'subagent', parentSession: 'parent-p' });
    let errName = '';
    try { await w.registry.deleteSession('sub-p'); } catch (e) { errName = e.name; }
    ok('2. 父会话仍在时单独删子代理被拒绝（WorkspaceSessionDeleteOriginError）', errName === 'WorkspaceSessionDeleteOriginError' && w.stored.has('sub-p'), errName);
  }

  // 3. Cross-process write lock hold
  {
    const w = await makeWorld({ lockHolder: 'locked-s' });
    w.seedSession('locked-s');
    let errName = '';
    try { await w.registry.deleteSession('locked-s'); } catch (e) { errName = e.name; }
    ok('3. 跨进程写锁占用时拒绝删除、数据未动（SessionAlreadyOwnedError）', errName === 'SessionAlreadyOwnedError' && w.stored.has('locked-s'), errName);
  }

  // 4. SQLite unsupported backend
  {
    const w = await makeWorld({ deleteCapable: false });
    w.seedSession('sqlite-s');
    let errName = '';
    try { await w.registry.deleteSession('sqlite-s'); } catch (e) { errName = e.name; }
    ok('4. 不支持删除的后端报 WorkspaceSessionDeleteUnsupportedError 且不误报删除', errName === 'WorkspaceSessionDeleteUnsupportedError' && w.stored.has('sqlite-s'), errName);
  }

  // 5. Release timeout
  {
    const w = await makeWorld();
    w.seedSession('hang-s');
    w.ctx.on('workspace/session-stop', async () => { await new Promise((r) => setTimeout(r, 2500)); });
    let errName = '';
    try { await w.registry.deleteSession('hang-s'); } catch (e) { errName = e.name; }
    ok('5. 释放超时抛 WorkspaceSessionReleaseTimeoutError，目录未删', errName === 'WorkspaceSessionReleaseTimeoutError' && w.stored.has('hang-s'), errName);
  }

  // 6. Normal deletion cleans registry references and persistence
  {
    const w = await makeWorld();
    w.seedSession('clean-s');
    const pinnedBefore = w.registry.pinnedSessionIds.length;
    const gone = await w.registry.deleteSession('clean-s');
    ok('6. 正常删除返回已删集合且刷新后持久化统计为不存在', gone.includes('clean-s') && (await w.registry.sessionKnown?.('clean-s') ?? true) === false);
  }
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}
const failed = results.filter(r => !r.pass).length;
console.log('SUMMARY: ' + (results.length - failed) + '/' + results.length + ' passed');
if (failed > 0) process.exitCode = 1;

{
// --- Part 2: 插件 createService 对接真实 WorkspaceRegistry ---

const storage = await imp('@deepseek-ai/dsh-storage');
const storageJson = await imp('@deepseek-ai/dsh-storage-json');
const storageDomain = await imp('@deepseek-ai/dsh-storage-domain');
const wsMod = await imp('@deepseek-ai/dsh-workspace');

const { createService } = await import(new URL('../lib/service.js', import.meta.url).href);
const { resolveConfig } = await import(new URL('../lib/config.js', import.meta.url).href);

const tmpRoot2 = fs.mkdtempSync(path.join(os.tmpdir(), 'dscc-plugin-real-'));
process.env.DSH_HOME = path.join(tmpRoot2, 'home');
fs.mkdirSync(path.join(process.env.DSH_HOME, 'storages', 'session_projcache', 'sessions'), { recursive: true });

const results = [];
const ok = (name, cond, detail = '') => {
  results.push(cond);
  console.log((cond ? 'PASS' : 'FAIL') + '  ' + name + (detail ? ' :: ' + detail : ''));
};

async function setup({ deleteCapable = true, lockIds = new Set(), runningIds = new Set(), cacheDeleteError = null, extraConfig = {} } = {}) {
  const ctx = new Context();
  const stored = new Map();
  const live = new Map();
  const persistence = {
    capabilities: () => ({ delete: deleteCapable }),
    async stat(id) { return (live.has(id) || stored.has(id)) ? { id } : undefined; },
    async list() { return [...stored.values()].map((h) => ({ header: { ...h } })); },
    async reserveDeletion(id) {
      if (lockIds.has(id)) { const e = new Error('owned'); e.name = 'SessionAlreadyOwnedError'; throw e; }
      return { async delete() { stored.delete(id); live.delete(id); }, async release() {} };
    },
  };
  ctx.provide('sessionPersistence'); ctx.set('sessionPersistence', persistence);
  ctx.provide('sessions'); ctx.set('sessions', { list: () => [...live.values()], get: (id) => live.get(id) });
  await ctx.plugin(storage.default, {});
  await ctx.plugin(storageJson, { root: path.join(tmpRoot2, 'storage-' + Math.random().toString(36).slice(2)) });
  await ctx.plugin(storageDomain, { backend: 'json' });
  await ctx.plugin(wsMod.WorkspaceRegistry, { deleteReleaseTimeoutMs: 300 });

  const officialDeleteCalls = [];
  const registryObj = ctx.get('workspaceRegistry');
  // 若场景配置了置顶 ID，用公开 getter 覆盖提供置顶集合
  const pinnedHolder = extraConfig.__pinnedIds instanceof Set ? extraConfig.__pinnedIds : null;
  if (pinnedHolder !== null) {
    Object.defineProperty(registryObj, 'pinnedSessionIds', { get: () => [...pinnedHolder], configurable: true });
    delete extraConfig.__pinnedIds;
  }
  const origDelete = registryObj.deleteSession.bind(registryObj);
  registryObj.deleteSession = async (id) => { officialDeleteCalls.push(id); return origDelete(id); };
  const pluginCtx = {
    logger: { warn() {}, debug() {} },
    get(name) {
      if (name === 'workspaceRegistry') return registryObj;
      if (name === 'sessionController') return { list: async () => ({ items: [...live.values()].map((s) => ({ sessionId: s.id, running: runningIds.has(s.id), blank: false })) }) };
      if (name === 'sessionQuery') return { listSessions: async () => [...stored.values()].map((h) => ({ header: h })) };
      if (name === 'storageDomain' && cacheDeleteError !== null) {
        return { get: () => ({ table: () => ({ async deleteMany() { throw cacheDeleteError; } }) }) };
      }
      return undefined;
    },
  };
  const service = createService(pluginCtx, resolveConfig({ audit: false, removeProjectionCache: true, ...extraConfig }), { record: async () => ({ ok: true, path: null }) });
  const seed = (id, opts = {}) => {
    const header = { id, createdAt: Date.now(), ...opts };
    stored.set(id, header); live.set(id, { id, header });
  };
  return { service, stored, live, seed, runningIds, officialDeleteCalls, registry: registryObj };
}

try {
  // 1. Plugin + real registry cascades descendants and reports deletedIds
  {
    const s = await setup();
    s.seed('root-a'); s.seed('sub-a', { origin: 'subagent', parentSession: 'root-a' }); s.seed('side-a', { origin: 'side', parentSession: 'root-a' });
    fs.writeFileSync(path.join(process.env.DSH_HOME, 'storages', 'session_projcache', 'sessions', 'root-a.json'), '{}');
    const r = await s.service.deleteSession('root-a');
    ok('插件经真实 WorkspaceRegistry 级联删除根+子代理+侧边对话', r.ok === true && r.value.deletedIds.length === 3, JSON.stringify(r.value?.deletedIds));
    ok('投影缓存残留文件由插件安全补删', !fs.existsSync(path.join(process.env.DSH_HOME, 'storages', 'session_projcache', 'sessions', 'root-a.json')));
  }

  // 2. Plugin maps real WorkspaceSessionDeleteOriginError to origin-refused
  {
    const s = await setup();
    s.seed('p1'); s.seed('c1', { origin: 'subagent', parentSession: 'p1' });
    const r = await s.service.deleteSession('c1');
    ok('插件把真实 OriginError 映射为 origin-refused，父子都保留', r.ok === false && r.error.code === 'origin-refused' && s.stored.has('p1') && s.stored.has('c1'), JSON.stringify(r.error));
  }

  // 3. Plugin maps real SessionAlreadyOwnedError to session-owned
  {
    const s = await setup({ lockIds: new Set(['lock-a']) });
    s.seed('lock-a');
    const r = await s.service.deleteSession('lock-a');
    ok('插件把真实 SessionAlreadyOwnedError 映射为 session-owned', r.ok === false && r.error.code === 'session-owned' && s.stored.has('lock-a'), JSON.stringify(r.error));
  }

  // 4. Plugin maps real WorkspaceSessionDeleteUnsupportedError to unsupported-backend
  {
    const s = await setup({ deleteCapable: false });
    s.seed('sql-a');
    const r = await s.service.deleteSession('sql-a');
    ok('插件把真实 UnsupportedError 映射为 unsupported-backend', r.ok === false && r.error.code === 'unsupported-backend' && s.stored.has('sql-a'), JSON.stringify(r.error));
  }

  // 5. Plugin maps real unknown session to idempotent noop
  {
    const s = await setup();
    const r = await s.service.deleteSession('missing-1');
    ok('插件把真实 UnknownSessionError 映射为幂等 noop（不报错）', r.ok === true && r.value.nothingDeleted === true, JSON.stringify(r.value?.nothingDeleted));
  }

  // 6. Running session: local safety valve refuses without touching official delete; disabled valve delegates to official stop+delete
  {
    const s = await setup({ runningIds: new Set(['run-a']), extraConfig: { requireIdleSession: true } });
    s.seed('run-a');
    const r1 = await s.service.deleteSession('run-a');
    ok('SAFE-01 宿主级：运行中会话被插件安全阀拒绝，官方 deleteSession 调用 0 次',
      r1.ok === false && r1.error.code === 'refused' && s.officialDeleteCalls.length === 0 && s.stored.has('run-a'));

    // 官方会话响应 workspace/session-stop：异步退出 running 并从 live 移除，随后走官方释放删除
    const s2 = await setup({ extraConfig: { requireIdleSession: false } });
    s2.seed('run-b');
    s2.runningIds.add('run-b');
    s2.registry.ctx.on('workspace/session-stop', async ({ sessionIds }) => {
      await new Promise((res) => setTimeout(res, 40));
      for (const id of sessionIds) { s2.runningIds.delete(id); s2.live.delete(id); }
    });
    const r2 = await s2.service.deleteSession('run-b');
    ok('SAFE-01 宿主级：官方 release 协议在 session-stop 后停止运行中会话并删除成功（无超时误报）',
      r2.ok === true && r2.value.deletedIds.includes('run-b') && !s2.stored.has('run-b') && s2.officialDeleteCalls.includes('run-b'), JSON.stringify(r2));
  }

  // 7. Projection cache cleanup failure -> honest degraded receipt (single + batch), never allComplete
  {
    const s = await setup({ cacheDeleteError: new Error('projcache store offline') });
    s.seed('cache-1'); s.seed('cache-2');
    const single = await s.service.deleteSession('cache-1');
    ok('FIX-01 宿主级：投影缓存清理失败时单条删除标记 partial=true / complete=false 且会话确实已删',
      single.ok === true && single.value.partial === true && single.value.complete === false && !s.stored.has('cache-1'), JSON.stringify(single.value?.degradations));
    const { deleteBatch } = await import(new URL('../lib/batch.js', import.meta.url).href);
    const batchRes = await deleteBatch(s.service, ['cache-2'], { kind: 'verify' });
    ok('FIX-01 宿主级：批量投影缓存失败时 allComplete=false / degraded=1 / retry 不含已删会话',
      batchRes.allComplete === false && batchRes.complete === 0 && batchRes.degraded === 1 && batchRes.retry.length === 0 && batchRes.outcomes[0].value.partial === true, JSON.stringify({ allComplete: batchRes.allComplete, degraded: batchRes.degraded }));
  }

  // 8. Pinned protection + cascade preview against real registry & persistence
  {
    const pinned = new Set(['pin-keep']);
    const s = await setup({ extraConfig: { __pinnedIds: pinned } });
    s.seed('pin-keep');
    s.seed('root-c', {});
    s.seed('sub-c', { origin: 'subagent', parentSession: 'root-c' });
    s.seed('fork-c', { parentSession: 'root-c' }); // origin 非 subagent/side，不级联
    const rp = await s.service.deleteSession('pin-keep');
    ok('CLEAN-02 宿主级：置顶会话拒绝删除、返回 pinned 且数据未动',
      rp.ok === false && rp.error.code === 'pinned' && s.stored.has('pin-keep') && s.officialDeleteCalls.length === 0, JSON.stringify(rp.error));
    const pv = await s.service.previewSession({ sessionIds: ['root-c', 'pin-keep'] });
    ok('CLEAN-03 宿主级：预览精确包含 subagent 后代、排除普通 fork 与置顶根，且不执行删除',
      pv.ok === true && pv.value.expectedDeletedIds.join(',') === 'root-c,sub-c' && pv.value.nonCascadeChildren.some((c) => c.sessionId === 'fork-c') && pv.value.skipped.some((k) => k.sessionId === 'pin-keep' && k.code === 'pinned') && s.officialDeleteCalls.length === 0 && s.stored.has('root-c'), JSON.stringify(pv.value?.expectedDeletedIds));
    pinned.add('sub-c');
    const blocked = await s.service.deleteSession('root-c');
    const updated = await s.service.previewSession({ sessionIds: ['root-c'] });
    ok('CLEAN-02 宿主级：预览后置顶子代理会阻止父删除并保留整棵会话树',
      blocked.error?.code === 'pinned' && updated.value?.rootCount === 0 &&
      s.officialDeleteCalls.length === 0 && s.stored.has('root-c') && s.stored.has('sub-c'),
      JSON.stringify(blocked.error));
  }
} finally {
  fs.rmSync(tmpRoot2, { recursive: true, force: true });
  if (originalDshHome === undefined) delete process.env.DSH_HOME;
  else process.env.DSH_HOME = originalDshHome;
}
const pass = results.filter(Boolean).length;
console.log('SUMMARY: ' + pass + '/' + results.length + ' passed');
if (!results.every(Boolean)) process.exitCode = 1;
}