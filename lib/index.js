/**
 * 插件入口（R-10：只导出一种形态 —— apply + inject + Config，不混用 service class）。
 *
 * 路由：
 *   POST /api-ext/dialogue-cleanup/delete   { sessionId }
 *   POST /api-ext/dialogue-cleanup/list     { }  （也接受 GET，便于浏览器直接打开排查）
 *   GET  /api-ext/dialogue-cleanup/status
 *
 * 全部注册都在 `ctx.effect` 内，并返回清理函数（R-11）。上游的 webServer.register
 * **没有** effect 包裹，靠「插件卸载即整行消失」这个粗粒度语义 —— 热重载时会重复注册，
 * 而 `webServer.register` 对重复的 (kind,path) 是**抛错**的。
 */

import { createRequire } from "node:module";
import { Config, resolveConfig } from "./config.js";
import { createAudit } from "./audit.js";
import { deleteBatch } from "./batch.js";
import { createService } from "./service.js";
import {
  createRateLimiter,
  fail,
  hasJsonContentType,
  headerOf,
  checkOrigin,
  ok,
  readJsonBody,
} from "./http.js";
import { dshHome, sessionsRoot } from "./artifacts.js";

export const name = "dialogue-cleanup";

/**
 * 版本从**包清单**读，不写死。
 *
 * 原来这里是 `export const version = "1.0.0"` —— 写死会在每次发布后与 package.json 漂移，
 * 于是 `/status` 与面板显示的版本永远停在 1.0.0。本仓库的发布门禁**专门拦这一条**
 * （`release.ps1` 里「lib/ 的非注释行里不得写死旧版本号」），所以写死的话
 * 第一次 `-Bump patch` 就会被自己拦下。同一范式见 dsh-plugin-market 的 PLUGIN_VERSION。
 */
export const version = createRequire(import.meta.url)("../package.json").version ?? "0.0.0";
export { Config };

/**
 * 可选服务放 inject，让插件在缺少它们的组合里保持不激活而不是抛错（R-12）。
 * `webServer` 是硬依赖（没有它整个插件没有入口）；其余都在 apply 内用 ctx.get 判空。
 */
export const inject = ["webServer"];

const BASE = "/api-ext/dialogue-cleanup";

export function apply(ctx, rawConfig) {
  const config = resolveConfig(rawConfig);
  const audit = createAudit(config, ctx?.logger);
  const service = createService(ctx, config, audit);
  const limiter = createRateLimiter(config.rateLimitPerMinute);

  /** 共享的前置检查：owner Peer → 同源 → 方法 → Content-Type → 读体。 */
  async function readRequest(req, res, peer, { method, requireBody }) {
    // 官方 WebServer 的 exact 路由默认 auth='required'，但管理数据的 handler
    // 必须要求 owner Peer（升级指南 connection-page-peer）。非 owner 一律 403。
    if (peer?.principal?.kind !== "owner") {
      fail(res, "forbidden", "仅宿主所有者可执行该操作");
      return null;
    }
    const origin = checkOrigin(req);
    if (!origin.ok) {
      fail(
        res,
        "cross-origin",
        "请求来源不可信",
        `origin=${origin.origin ?? "-"} sec-fetch-site=${origin.site ?? "-"} remote=${origin.remote ?? req.socket?.remoteAddress ?? "-"}`,
      );
      return null;
    }

    if (req.method === "OPTIONS") {
      // 预检：同源已经过了，直接回 204。
      res.writeHead?.(204, { allow: "GET, POST, OPTIONS", "cache-control": "no-store" });
      res.end();
      return null;
    }

    if (req.method !== method) {
      fail(res, "method-not-allowed", `该端点只接受 ${method}`);
      return null;
    }

    if (requireBody) {
      if (!hasJsonContentType(req)) {
        fail(res, "bad-request", "请求体必须是 application/json", `收到的 content-type=${headerOf(req, "content-type") ?? "-"}`);
        return null;
      }
      try {
        const body = await readJsonBody(req, { limit: config.maxBodyBytes, timeoutMs: config.readTimeoutMs });
        if (body === null || typeof body !== "object" || Array.isArray(body)) {
          fail(res, "bad-request", "请求体必须是 JSON 对象");
          return null;
        }
        return body;
      } catch (error) {
        fail(res, "bad-request", String(error?.message ?? error));
        return null;
      }
    }

    // GET：没有请求体，但也要消费掉，避免 socket 悬挂。
    req.resume?.();
    return {};
  }

  // GET 只做类型转换。筛选值校验与默认值统一由列表服务处理。
  function parseListQuery(params) {
    const out = {};
    for (const key of ["query", "project", "sort", "archived", "blank", "kind"]) {
      if (params.has(key)) out[key] = params.get(key);
    }
    if (params.has("preset")) out.preset = params.get("preset");
    for (const key of ["lastActivityBefore", "lastActivityAfter"]) {
      const v = params.get(key);
      if (v !== null && /^-?\d+$/.test(v)) out[key] = Number(v);
    }
    for (const key of ["running", "pinned", "includeSize"]) {
      const value = params.get(key);
      if (value === "true" || value === "false") out[key] = value === "true";
    }
    for (const key of ["page", "pageSize"]) {
      const value = params.get(key);
      if (value !== null && /^\d+$/.test(value)) out[key] = Number(value);
    }
    return out;
  }

  /**
   * 给每个 handler 套一层「绝不把异常漏出去」的保护。
   *
   * 为什么必须做：webserver 的实现是
   *   `handle(req,res).catch(err => { logger.warn(err); if (headersSent) destroy(); else { writeHead(400); end(); } })`
   * —— 任何从 handler 抛出的异常都会变成**没有 body、没有 content-type 的 400**，
   * 调用方拿着它无法判断到底哪里错了（实测踩到过：`/status` 空 body 400）。
   * 契约 §5.2 要求未预期异常返回 `internal` + 异常原文，所以这里统一收口：
   * 已发头就销毁连接，否则回一条规范的 500。
   */
  function guard(handler) {
    return async (req, res, peer) => {
      try {
        return await handler(req, res, peer);
      } catch (error) {
        const message = String(error?.message ?? error);
        ctx.logger?.warn?.(`dialogue-cleanup: handler failed: ${message}`);
        if (res.headersSent === true) {
          res.destroy?.();
          return undefined;
        }
        return fail(res, "internal", message, "查看宿主日志里 dialogue-cleanup 的记录，然后重试。");
      }
    };
  }

  const handlers = {
    async delete(req, res, peer) {
      const payload = await readRequest(req, res, peer, { method: "POST", requireBody: true });
      if (payload === null) return;

      // 先做**请求形状**校验（400），再扣配额。反过来的话，一个超限的批量请求
      // 会先被限流拦成 429，把「你一次要删 201 个」这个真正的错误信息盖掉。
      const batch = Array.isArray(payload?.sessionIds) ? payload.sessionIds : null;
      if (batch !== null) {
        if (batch.length === 0) return fail(res, "bad-request", "sessionIds 不能为空");
        if (batch.length > 200) {
          return fail(res, "bad-request", "一次最多删除 200 个会话", `收到 ${batch.length} 个。`);
        }
      }

      // 限流只作用于**写操作**（删除）。上游没有限流；这里也不该拖累只读的 list/status。
      //
      // 【实测修正】这里原来按**条数**计费（删 50 个扣 50 个额度），而默认配额是 10/分 ——
      // 于是「全选本页再删除」这个最常见的操作**必然**撞 429：
      //   批量 10/11/50/200 → 全部 429 rate-limited（已实测复现）。
      // 现在改为**按请求计费**：一次批量请求扣 1 个额度。
      // 防滥用靠的是「每分钟最多多少次请求」，而不是「一次能删多少条」；
      // 单次批量的条数上限由上面的 200 约束，两者职责分开。
      if (!limiter.take(1)) {
        return fail(
          res,
          "rate-limited",
          "删除请求过于频繁",
          `每分钟最多 ${config.rateLimitPerMinute} 次（可在插件配置里调整）。`,
        );
      }

      const actor = {
        kind: "http",
        origin: headerOf(req, "origin") ?? null,
        userAgent: headerOf(req, "user-agent") ?? null,
      };

      if (batch !== null) return ok(res, await deleteBatch(service, batch, actor));

      const result = await service.deleteSession(payload?.sessionId, actor);
      if (!result.ok) return fail(res, result.error.code, result.error.message, result.error.hint);
      return ok(res, result.value, 200);
    },

    async list(req, res, peer) {
      const post = req.method === "POST";
      const body = await readRequest(req, res, peer, { method: post ? "POST" : "GET", requireBody: post });
      if (body === null) return;
      const raw = String(req.url ?? "");
      const params = new URLSearchParams(raw.includes("?") ? raw.slice(raw.indexOf("?") + 1) : "");
      const payload = post ? body : parseListQuery(params);
      const result = await service.listSessions({
        ...payload,
        refresh: payload.refresh === true || params.get("refresh") === "true",
      });
      if (!result.ok) return fail(res, result.error.code, result.error.message, result.error.hint);
      return ok(res, result.value);
    },

    async preview(req, res, peer) {
      const payload = await readRequest(req, res, peer, { method: "POST", requireBody: true });
      if (payload === null) return;
      // 也接受单个 sessionId 便于侧栏单条菜单预览
      const ids = Array.isArray(payload.sessionIds) ? payload.sessionIds : (payload.sessionId !== undefined ? [payload.sessionId] : null);
      if (ids === null) return fail(res, "bad-request", "请求体必须包含 sessionIds 数组或 sessionId");
      if (ids.length === 0 || ids.length > 200) {
        return fail(res, "bad-request", "预览会话数必须在 1–200 之间", `收到 ${ids.length} 个。`);
      }
      // 只读接口：不扣删除限流配额、不写审计、绝不调用 deleteSession。
      const result = await service.previewSession({ sessionIds: ids });
      if (!result.ok) return fail(res, result.error.code, result.error.message, result.error.hint);
      return ok(res, result.value);
    },

    status(req, res, peer) {
      if (peer?.principal?.kind !== "owner") {
        return fail(res, "forbidden", "仅宿主所有者可查看状态");
      }
      const origin = checkOrigin(req);
      if (!origin.ok) {
        return fail(res, "cross-origin", "请求来源不可信", `origin=${origin.origin ?? "-"}`);
      }
      if (req.method !== "GET") return fail(res, "method-not-allowed", "该端点只接受 GET");
      req.resume?.();

      // status 是排障端点：它**自己绝不能成为故障点**。
      // 每个探测项都单独 try/catch，任何一项拿不到就如实标 false / null，而不是让整个端点 500。
      const probe = (fn, fallback) => {
        try {
          return fn();
        } catch (error) {
          return fallback;
        }
      };

      return ok(res, {
        plugin: { name, version },
        routes: { base: BASE, delete: `${BASE}/delete`, list: `${BASE}/list`, preview: `${BASE}/preview`, status: `${BASE}/status` },
        capabilities: probe(() => service.capabilities(), null),
        runtime: probe(
          () => ({ home: dshHome(), sessionsRoot: sessionsRoot() }),
          null,
        ),
        config: probe(() => config, null),
        audit: probe(() => ({ enabled: audit.enabled, path: audit.path }), null),
      });
    },
  };

  const dispose = ctx.effect(() => {
    const disposers = [];
    for (const [segment, handler] of Object.entries(handlers)) {
      const path = `${BASE}/${segment}`;
      const d = ctx.webServer.register({ kind: "exact", path, handler: guard(handler) });
      if (typeof d === "function") disposers.push(d);
    }
    return () => {
      for (const d of disposers) {
        try {
          d();
        } catch (error) {
          ctx.logger?.warn?.(`dialogue-cleanup: route dispose failed: ${String(error?.message ?? error)}`);
        }
      }
    };
  }, "dialogue-cleanup: routes");

  ctx.logger?.debug?.(`dialogue-cleanup: applied (${Object.keys(handlers).length} routes on ${BASE})`);
  return dispose;
}

