/**
 * 投影缓存条目安全清理 + 审计写入工具。
 *
 * 会话历史删除统一走官方 workspaceRegistry.deleteSession；本模块只负责：
 *   1. 派生投影缓存（session_projcache）的回退文件清理与审计目录/JSONL 写入；
 *   2. 路径与拼写守卫：SESSION_ID_RE 禁止分隔符与点号、isInside 解析约束在根内、
 *      lstat/realpath 跳过符号链接或越界链接、另一种 session- 拼写须有「不属于其它真实会话」守卫。
 */

import { appendFile, lstat, mkdir, realpath, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";

/** 会话 id 正则：同时承担路径穿越的第一道防线。 */
export const SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9-]{0,127}$/;

export function isValidSessionId(id) {
  return typeof id === "string" && SESSION_ID_RE.test(id);
}

/** Windows 上路径大小写不敏感；其余平台按字节比较。 */
function foldCase(value) {
  return process.platform === "win32" ? value.toLowerCase() : value;
}

/** 第二道防线：resolve 之后 target 确实在 root 子树内（或就是 root 本身）。
 *
 * 【注意 · 这一条**只是字符串层面**的防线】它不解析符号链接/junction。
 * 破坏性删除前必须再做一次**真实路径**校验，见 assertRealPathInside()。 */
export function isInside(root, target) {
  const r = resolve(root);
  const t = resolve(target);
  const rf = foldCase(r);
  const tf = foldCase(t);
  return tf === rf || tf.startsWith(rf.endsWith(sep) ? rf : rf + sep);
}

/**
 * 第三道防线（**破坏性删除专用**）：把 target 解析成真实路径后，再确认它仍在
 * root 的真实路径子树内。
 *
 * 【为什么必须有 · 2026-10-18 实测复现的越界删除】
 * `isInside()` 是纯字符串前缀比较。若 root 下的某个**父组件**（项目目录）是指向
 * root 之外的 junction / 符号链接，那么：
 *   · `join(root, proj, id)` 的字符串仍以 root 开头 → isInside **通过**；
 *   · `lstat(root/proj/id)` 会跟随父组件链接，报告「普通目录、不是符号链接」
 *     → 符号链接守卫**也通过**；
 *   · `rm(recursive)` 于是删掉了 root 之外的**真实目录**。
 * 实测（竞态版）：把受害项目目录换成 junction 后，removeArtifacts 返回 `count:201`、
 * `error:null`，而 root 外的 valuable.txt 被删掉。
 *
 * 修法：`realpath()` 解析整条路径（Windows 上会解开 junction），
 * 再拿**解析后的 root** 做包含校验。任何一步解析不了（ENOENT/权限）都返回 false
 * —— 宁可不删，不可误删。
 *
 * @returns {Promise<boolean>}
 */
export async function isRealPathInside(root, target, realpathImpl = realpath) {
  let realRoot;
  let realTarget;
  try {
    realRoot = await realpathImpl(root);
  } catch {
    return false; // root 解析不了 → 不做任何破坏性操作
  }
  try {
    realTarget = await realpathImpl(target);
  } catch {
    return false;
  }
  return isInside(realRoot, realTarget);
}

/** <DSH_HOME>，与上游口径一致。 */
export function dshHome(env = process.env) {
  const home = typeof env?.DSH_HOME === "string" && env.DSH_HOME !== "" ? env.DSH_HOME : join(homedir(), ".dsh");
  return home;
}

/** 会话工件根目录：<DSH_HOME>/sessions。 */
export function sessionsRoot(env = process.env) {
  return join(dshHome(env), "sessions");
}

/** 派生投影缓存根目录：<DSH_HOME>/storages/session_projcache/sessions。 */
export function projectionCacheRoot(env = process.env) {
  return join(dshHome(env), "storages", "session_projcache", "sessions");
}

/**
 * 另一种 id 拼写。
 *
 * 【实证·本机发现】同一 <DSH_HOME>/sessions 下两种命名并存：
 *   ...\--E-Code-dsh-plugin-market--\1e9c8c76-c378-412b-9186-287498db6098\session.v4.jsonl.zstd
 *   ...\--E-AI-DeepSeek~0020Harness-~5B66~4E60--\session-9dae5c2b-f945-43a6-b962-ba8eb2fc1f81\session.v4.jsonl.zstd
 * 上游 `join(root, proj.name, sessionId)` 只用精确 id，于是带前缀的那一半永远删不掉。
 * 这里给出对偶拼写，但**不**无条件使用（见 removeArtifacts 的 isKnownSession 守卫）。
 */
export function alternateIdSpelling(sessionId) {
  if (typeof sessionId !== "string" || sessionId === "") return null;
  if (sessionId.startsWith("session-")) {
    const stripped = sessionId.slice("session-".length);
    return isValidSessionId(stripped) ? stripped : null;
  }
  const prefixed = `session-${sessionId}`;
  return isValidSessionId(prefixed) ? prefixed : null;
}

/** 候选目录名：精确 id 在前，另一种拼写在后（去重）。 */
function candidateNames(sessionId, matchAlternate) {
  const names = [sessionId];
  if (matchAlternate) {
    const alt = alternateIdSpelling(sessionId);
    if (alt !== null && !names.includes(alt)) names.push(alt);
  }
  return names;
}

/**
 * 删除派生的投影缓存条目。
 * 为什么算在交付范围内：projcache 是「会话的派生产物」，删掉会话却留着它，
 * 下次打开同名 id 会读到过期折叠状态。它是精确文件名，风险远低于目录递归删除。
 *
 * @returns {Promise<{count: number, paths: string[], skipped: string[], failures: string[], error: string|null, rootPresent: boolean}>}
 *        `error` 的语义与 removeArtifacts 一致：非 null = **没能完成删除**，不是「没有可删」。
 */
export async function removeProjectionCache(sessionId, options = {}) {
  if (!isValidSessionId(sessionId)) throw new Error("invalid sessionId");

  const root = options.root ?? projectionCacheRoot();
  const matchAlternate = options.matchAlternateIdSpelling === true;
  const isKnownSession = typeof options.isKnownSession === "function" ? options.isKnownSession : null;
  // 可选 fs 注入点：仅用于测试确定性覆盖 lstat/rm 错误分支，缺省用真实 node:fs/promises。
  const doLstat = options.fs?.lstat ?? lstat;
  const doRm = options.fs?.rm ?? rm;
  const doRealpath = options.fs?.realpath ?? realpath;
  const names = candidateNames(sessionId, matchAlternate);

  const removed = [];
  const skipped = [];
  const failures = [];
  const skippedDetails = [];
  const skip = (path, reason) => {
    skipped.push(path);
    skippedDetails.push({ path, reason });
  };

  for (const candidate of names) {
    if (candidate !== sessionId && isKnownSession === null) {
      skip(join(root, `${candidate}.json`), "alternate-spelling-guard-unavailable");
      continue;
    }
    if (candidate !== sessionId && isKnownSession(candidate)) {
      skip(join(root, `${candidate}.json`), "is-another-known-session");
      continue;
    }

    const file = join(root, `${candidate}.json`);
    if (!isInside(root, file)) continue;

    let info;
    try {
      info = await doLstat(file);
    } catch (cause) {
      // 只有「这个条目确实不存在」才等于「没有缓存文件」。
      // ENOENT = 根不存在 / 条目不存在；ENOTDIR = **投影缓存根的位置上是普通文件**
      // （实测：Windows 的 lstat 报 ENOENT，Linux 报 ENOTDIR）—— 这个名称根本不可能
      // 存在，两者都是「没有可删」，不是「没删掉」。其余（EACCES / EPERM / EIO …）
      // 才是没能完成，必须如实记 failure，绝不能吞成「不存在」。
      const lstatCode = cause?.code;
      if (lstatCode !== "ENOENT" && lstatCode !== "ENOTDIR") {
        failures.push(`${file} :: lstat ${lstatCode ?? "unknown"}: ${String(cause?.message ?? cause)}`);
      }
      continue;
    }
    if (info.isSymbolicLink() || !info.isFile()) {
      skip(file, "candidate-is-link-or-not-file");
      continue;
    }

    // 真实路径必须仍在 root 内（挡父组件链接逃逸）。
    if (!(await isRealPathInside(root, file, doRealpath))) {
      skip(file, "realpath-escapes-root");
      failures.push(`${file} :: 真实路径落在投影缓存根之外，已拒绝删除`);
      continue;
    }

    // 单个文件删不掉不能静默通过。
    try {
      await doRm(file, { force: true });
      removed.push(file);
    } catch (cause) {
      failures.push(`${file} :: ${cause?.code ?? "unknown"}: ${String(cause?.message ?? cause)}`);
    }
  }

  return {
    count: removed.length,
    paths: removed,
    skipped,
    skippedDetails,
    failures,
    error: failures.length > 0 ? failures.join("; ") : null,
    rootPresent: true, // 本函数按精确文件名删除，不依赖 root 是否可列举
  };
}

// 已确认存在的审计目录缓存（模块级）；若外部删掉目录导致 ENOENT，清掉缓存重试一次。
const ensuredDirs = new Set();

/** 确保审计文件所在目录存在（同目录缓存命中时跳过 mkdir syscall）。 */
export async function ensureParentDir(filePath) {
  const dir = dirname(filePath);
  if (ensuredDirs.has(dir)) return;
  await mkdir(dir, { recursive: true });
  ensuredDirs.add(dir);
}

/** 追加一行 JSONL。审计失败绝不能让删除事务失败，故调用方负责 catch。 */
export async function appendJsonLine(filePath, value) {
  const line = `${JSON.stringify(value)}\n`;
  await ensureParentDir(filePath);
  try {
    await appendFile(filePath, line, "utf8");
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
    ensuredDirs.delete(dirname(filePath));
    await ensureParentDir(filePath);
    await appendFile(filePath, line, "utf8");
  }
}
