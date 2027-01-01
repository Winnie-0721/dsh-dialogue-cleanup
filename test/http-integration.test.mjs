import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";

/** 启动一个真实 HTTP 服务器，把请求转发给插件真实注册的 handler（带可控 peer）。 */
async function startRealServer({ peer, items, deleteSpy, sessionPersistence } = {}) {
  const { apply } = await import("../lib/index.js");
  const routes = new Map();
  const services = {
    sessionPersistence,
    sessionQuery: {
      listSessions: async () => (items ?? [
        { header: { id: "alpha-1", cwd: "E:\\a", createdAt: 1 }, live: true, persisted: true },
        { header: { id: "beta-2", cwd: "E:\\b", createdAt: 2 }, live: true, persisted: true },
      ]),
      readTitleSnapshots: async (ids) => ids.map((sessionId) => ({ sessionId, status: "fulfilled", value: { title: { title: sessionId } } })),
    },
    sessionController: { list: async () => ({ items: (items ?? [{ header: { id: "alpha-1" } }, { header: { id: "beta-2" } }]).map((r) => ({ sessionId: r.header.id, running: false })) }) },
    workspaceRegistry: { pinnedSessionIds: [],
      deleteSession: async (id) => {
        if (deleteSpy) deleteSpy(id);
        return [id];
      },
    },
  };
  const ctx = {
    logger: { warn() {}, debug() {} },
    get: (k) => services[k],
    webServer: { register(route) { routes.set(route.path, route.handler); return () => {}; } },
    effect: (cb) => cb(),
  };
  apply(ctx, { audit: false, maxBodyBytes: 1024, readTimeoutMs: 1000 });

  const server = http.createServer(async (req, res) => {
    const path = (req.url || "").split("?")[0];
    const handler = routes.get(path);
    if (!handler) { res.writeHead(404); res.end(); return; }
    await handler(req, res, peer === undefined ? { principal: { kind: "owner" } } : peer);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = server.address().port;
  return {
    url: (p) => `http://127.0.0.1:${port}${p}`,
    close: () => { server.closeAllConnections?.(); return new Promise((resolve) => server.close(resolve)); },
  };
}

test("真实 HTTP：GET 和 POST 支持按需读取日志大小与跨页排序", async (t) => {
  let calls = 0;
  const srv = await startRealServer({ sessionPersistence: {
    async list() {
      calls++;
      return [
        { header: { id: "alpha-1" }, sizeBytes: 4096 },
        { header: { id: "beta-2" }, sizeBytes: 0 },
      ];
    },
  } });
  t.after(srv.close);
  const url = srv.url("/api-ext/dialogue-cleanup/list");
  const off = await (await fetch(url + "?includeSize=false")).json();
  assert.equal(off.value.sizes.requested, false);
  assert.equal(calls, 0);
  const on = await (await fetch(url + "?includeSize=true")).json();
  assert.equal(on.value.sizes.knownTotalBytes, 4096);
  assert.equal(on.value.sizes.measuredCount, 2);
  const sorted = await (await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", origin: srv.url("") },
    body: JSON.stringify({ sort: "size", pageSize: 1 }),
  })).json();
  assert.equal(sorted.value.items[0].sessionId, "alpha-1");
  assert.equal(sorted.value.sizes.measuredCount, 1);
  assert.equal(calls, 1);
});

test("真实 HTTP：POST /list 的 JSON 请求体真正参与筛选（P1-3 回归）", async () => {
  const srv = await startRealServer();
  try {
    const res = await fetch(srv.url("/api-ext/dialogue-cleanup/list"), {
      method: "POST",
      headers: { "content-type": "application/json", origin: srv.url("") },
      body: JSON.stringify({ query: "alpha", pageSize: 10 }),
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.deepEqual(body.value.items.map((i) => i.sessionId), ["alpha-1"]);
  } finally {
    await srv.close();
  }
});

test("真实 HTTP：请求体超限返回 JSON 400 而不是 ECONNRESET（P1-4 回归）", async () => {
  const srv = await startRealServer();
  try {
    const res = await fetch(srv.url("/api-ext/dialogue-cleanup/delete"), {
      method: "POST",
      headers: { "content-type": "application/json", origin: srv.url("") },
      body: JSON.stringify({ sessionId: "a".repeat(5000) }),
    });
    assert.equal(res.status, 400);
    const body = await res.json();
    assert.equal(body.ok, false);
    assert.equal(body.error.code, "bad-request");
  } finally {
    await srv.close();
  }
});

test("真实 HTTP：慢连接超时返回 JSON 400 而不是掐断 socket", async () => {
  const srv = await startRealServer();
  try {
    const status = await new Promise((resolve, reject) => {
      const req = http.request(srv.url("/api-ext/dialogue-cleanup/delete"), {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "content-length": "900",
          "connection": "close",
          origin: srv.url(""),
          host: new URL(srv.url("")).host,
        },
      });
      let text = "";
      let statusCode = null;
      req.on("response", (res) => {
        statusCode = res.statusCode;
        res.setEncoding("utf8");
        res.on("data", (c) => { text += c; });
        res.on("end", () => {
          clearTimeout(timer);
          req.destroy();
          try {
            const parsed = JSON.parse(text);
            resolve({ status: statusCode, ok: parsed.ok, code: parsed.error?.code });
          } catch (e) { reject(new Error("invalid JSON body: " + text)); }
        });
      });
      req.on("error", reject);
      req.write('{"sessionId":"');
      // 不发完，等 1000ms 超时
      const timer = setTimeout(() => { try { req.end('"}'); } catch {} }, 600);
    });
    assert.equal(status.status, 400);
    assert.equal(status.ok, false);
    assert.equal(status.code, "bad-request");
  } finally {
    await srv.close();
  }
});

test("真实 HTTP：非 owner Peer 请求 delete / list / status 一律 403（P1-1 回归）", async () => {
  const deleted = [];
  const srv = await startRealServer({ peer: { principal: { kind: "guest" } }, deleteSpy: (id) => deleted.push(id) });
  try {
    for (const [method, path, body] of [
      ["POST", "/api-ext/dialogue-cleanup/delete", { sessionId: "alpha-1" }],
      ["GET", "/api-ext/dialogue-cleanup/list", null],
      ["GET", "/api-ext/dialogue-cleanup/status", null],
    ]) {
      const res = await fetch(srv.url(path), {
        method,
        headers: { ...(body ? { "content-type": "application/json" } : {}), origin: srv.url("") },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      assert.equal(res.status, 403, path);
      const b = await res.json();
      assert.equal(b.error.code, "forbidden");
    }
    assert.deepEqual(deleted, [], "非 owner 的请求绝不能触发删除");
  } finally {
    await srv.close();
  }
});

test("真实 HTTP：owner Peer 正常删除与查询不受影响", async () => {
  const deleted = [];
  const srv = await startRealServer({ peer: { principal: { kind: "owner" } }, deleteSpy: (id) => deleted.push(id) });
  try {
    const res = await fetch(srv.url("/api-ext/dialogue-cleanup/delete"), {
      method: "POST",
      headers: { "content-type": "application/json", origin: srv.url("") },
      body: JSON.stringify({ sessionId: "alpha-1" }),
    });
    assert.equal(res.status, 200);
    assert.deepEqual(deleted, ["alpha-1"]);
  } finally {
    await srv.close();
  }
});

test("checkOrigin：Origin 协议与请求协议不一致时拒绝（跨协议 CSRF 防护）", async () => {
  const { checkOrigin } = await import("../lib/http.js");
  const reqHttp = { headers: { origin: "https://example.com", host: "example.com" }, socket: { remoteAddress: "127.0.0.1" } };
  assert.equal(checkOrigin(reqHttp).ok, false, "http 请求携带 https Origin 必须拒绝");
  const reqSame = { headers: { origin: "http://127.0.0.1:4866", host: "127.0.0.1:4866" }, socket: { remoteAddress: "127.0.0.1" } };
  assert.equal(checkOrigin(reqSame).ok, true);
});
test("真实 HTTP：list 和 delete 拒绝非对象 JSON，立即返回 400", async (t) => {
  const srv = await startRealServer();
  t.after(srv.close);
  for (const route of ["list", "delete"]) {
    for (const body of ["null", "[]", "true"]) {
      const response = await fetch(srv.url("/api-ext/dialogue-cleanup/" + route), {
        method: "POST",
        headers: { "content-type": "application/json", origin: srv.url("") },
        body,
        signal: AbortSignal.timeout(3000),
      });
      assert.equal(response.status, 400);
      assert.equal((await response.json()).error.code, "bad-request");
    }
  }
});
