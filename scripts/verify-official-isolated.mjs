/**
 * 手动隔离验收脚本（不纳入 npm test 自动套件，因为需要本机安装版 DeepSeek Harness 包）：
 *   ELECTRON_RUN_AS_NODE=1 "<DSH Electron 或 node>" scripts/verify-official-isolated.mjs
 * 要求：DSH_INSTALL_DIR 指向安装包的 @deepseek-ai/dsh 目录（Electron 内置 Node 自带 ASAR 读取）。
 * 所有临时数据写入系统临时目录，退出前清理，绝不触碰真实 DSH_HOME 会话。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const base = process.env.DSH_INSTALL_DIR ? path.resolve(process.env.DSH_INSTALL_DIR, '..', '..') : path.resolve('node_modules');
const imp = (pkg) => import(pathToFileURL(path.join(base, pkg, 'lib', 'index.js')).href);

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

async function setup({ deleteCapable = true, lockIds = new Set() } = {}) {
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

  const pluginCtx = {
    logger: { warn() {}, debug() {} },
    get(name) {
      if (name === 'workspaceRegistry') return ctx.get('workspaceRegistry');
      if (name === 'sessionController') return { list: async () => ({ items: [...live.values()].map((s) => ({ sessionId: s.id, running: false, blank: false })) }) };
      if (name === 'sessionQuery') return { listSessions: async () => [...stored.values()].map((h) => ({ header: h })) };
      return undefined;
    },
  };
  const service = createService(pluginCtx, resolveConfig({ audit: false }), { record: async () => ({ ok: true, path: null }) });
  const seed = (id, opts = {}) => {
    const header = { id, createdAt: Date.now(), ...opts };
    stored.set(id, header); live.set(id, { id, header });
  };
  return { service, stored, live, seed, registry: ctx.get('workspaceRegistry') };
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
} finally {
  fs.rmSync(tmpRoot2, { recursive: true, force: true });
}
const pass = results.filter(Boolean).length;
console.log('SUMMARY: ' + pass + '/' + results.length + ' passed');
if (!results.every(Boolean)) process.exitCode = 1;
}