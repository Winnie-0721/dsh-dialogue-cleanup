import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";

let counter = 0;

function makeReq({ method = "POST", headers = {}, body = null } = {}) {
  const stream = body === null ? Readable.from([]) : Readable.from([Buffer.from(body)]);
  stream.method = method;
  stream.headers = headers;
  stream.socket = { remoteAddress: "127.0.0.1" };
  return stream;
}

function makeRes() {
  const captured = { status: null, headers: null, body: "" };
  return {
    captured,
    writeHead(status, headers) { captured.status = status; captured.headers = headers; },
    end(text) { if (typeof text === "string") captured.body += text; },
  };
}

async function makeApp({ runningIds = [], knownIds = [], hooks = {}, config = {} } = {}) {
  const { apply } = await import("../lib/index.js");
  const base = await mkdtemp(join(tmpdir(), `dscc-batch-${counter += 1}-`));
  const prevHome = process.env.DSH_HOME;
  process.env.DSH_HOME = base;
  const known = new Set(knownIds);
  const deleted = [];
  const items = [
    ...runningIds.map((id) => ({ sessionId: id, running: true, blank: false, updatedAt: 1 })),
    ...knownIds.map((id) => ({ sessionId: id, running: false, blank: false, updatedAt: 1 })),
  ];
  const services = {
    sessionController: { list: async () => {
      hooks.onProbe?.();
      return { items };
    } },
    storageDomain: { get: () => ({ table: () => ({ deleteMany: hooks.deleteMany }) }) },
    workspaceRegistry: { pinnedSessionIds: [],
      async deleteSession(id) {
        if (!known.has(id)) {
          const e = new Error(`cannot delete session '${id}'`);
          e.name = "WorkspaceUnknownSessionError";
          throw e;
        }
        if (typeof hooks.throwFor === "function") {
          const err = hooks.throwFor(id);
          if (err) throw err;
        }
        known.delete(id);
        deleted.push(id);
        return [id];
      },
    },
    agents: { get: () => undefined },
  };
  const routes = new Map();
  const ctx = {
    logger: { warn() {}, debug() {} },
    get: (k) => services[k],
    webServer: { register(route) { routes.set(route.path, route.handler); return () => {}; } },
    effect: (cb) => cb(),
  };
  apply(ctx, { audit: false, matchAlternateIdSpelling: false, removeProjectionCache: false, ...config });

  const call = async (payload) => {
    const res = makeRes();
    await routes.get("/api-ext/dialogue-cleanup/delete")(
      makeReq({
        method: "POST",
        headers: { "sec-fetch-site": "same-origin", "content-type": "application/json" },
        body: JSON.stringify(payload),
      }),
      res,
      { principal: { kind: "owner" } },
    );
    return { status: res.captured.status, body: JSON.parse(res.captured.body) };
  };

  return {
    call, deleted, known,
    restore: async () => {
      if (prevHome === undefined) delete process.env.DSH_HOME;
      else process.env.DSH_HOME = prevHome;
      await rm(base, { recursive: true, force: true }).catch(() => {});
    },
  };
}

test("§4.4 批量：全部成功 → allComplete=true，且逐条 outcome=deleted", async () => {
  const app = await makeApp({ knownIds: ["b1", "b2"] });
  try {
    const { status, body } = await app.call({ sessionIds: ["b1", "b2"] });
    assert.equal(status, 200);
    const v = body.value;
    assert.equal(v.total, 2);
    assert.equal(v.ok, 2);
    assert.equal(v.fail, 0);
    assert.equal(v.complete, 2);
    assert.equal(v.allComplete, true);
    assert.deepEqual(v.retry, []);
    assert.ok(v.outcomes.every((o) => o.outcome === "deleted"));
    assert.deepEqual(app.deleted.sort(), ["b1", "b2"]);
  } finally { await app.restore(); }
});

test("§4.4 批量：重复 id 去重 → duplicates 如实报出，不重复删", async () => {
  const app = await makeApp({ knownIds: ["d1"] });
  try {
    const { body } = await app.call({ sessionIds: ["d1", "d1", "d1"] });
    const v = body.value;
    assert.equal(v.requested, 3);
    assert.equal(v.duplicates, 2);
    assert.equal(v.total, 1);
    assert.deepEqual(app.deleted, ["d1"], "官方 deleteSession 只对 d1 调用一次");
  } finally { await app.restore(); }
});

test("§4.4 批量：成功 / refused / noop 三种 outcome 可区分，且 retry 只含前两类", async () => {
  const app = await makeApp({ runningIds: ["run-1"], knownIds: ["ok-1"] });
  try {
    const { body } = await app.call({ sessionIds: ["ok-1", "run-1", "ghost-1"] });
    const v = body.value;
    const byId = Object.fromEntries(v.outcomes.map((o) => [o.sessionId, o]));
    assert.equal(byId["ok-1"].outcome, "deleted");
    assert.equal(byId["run-1"].outcome, "refused");
    assert.equal(byId["ghost-1"].outcome, "noop");
    assert.equal(v.ok, 2);
    assert.equal(v.fail, 1);
    assert.equal(v.noop, 1);
    assert.equal(v.allComplete, false);
    assert.ok(v.retry.includes("run-1"));
    assert.ok(!v.retry.includes("ghost-1"));
    assert.ok(!v.retry.includes("ok-1"));
  } finally { await app.restore(); }
});

test("§4.4 批量：某条有降级 → allComplete=false 且该条 retryable", async () => {
  const app = await makeApp({
    knownIds: ["dg-1"],
    hooks: { throwFor: () => { const e = new Error("delete failed"); e.name = "WorkspaceSessionDeleteFailedError"; return e; } },
  });
  try {
    const { body } = await app.call({ sessionIds: ["dg-1"] });
    const v = body.value;
    assert.equal(v.allComplete, false);
    assert.equal(v.fail, 1);
    assert.equal(v.outcomes[0].outcome, "failed");
    assert.equal(v.outcomes[0].retryable, true);
    assert.ok(v.retry.includes("dg-1"));
  } finally { await app.restore(); }
});

test("§4.4 批量：非法 id → outcome=blocked，不重试，且不影响其余条目", async () => {
  const app = await makeApp({ knownIds: ["good-1"] });
  try {
    const { status, body } = await app.call({ sessionIds: ["good-1", "../evil"] });
    assert.equal(status, 200);
    const v = body.value;
    const bad = v.outcomes.find((o) => o.sessionId === "../evil");
    assert.equal(bad.outcome, "blocked");
    assert.equal(bad.retryable, false);
    assert.ok(!v.retry.includes("../evil"));
    assert.deepEqual(app.deleted, ["good-1"]);
  } finally { await app.restore(); }
});
test("批量缓存清理失败时，逐项结果和汇总一致，不引导重复删除", async (t) => {
  const app = await makeApp({
    knownIds: ["a", "b"],
    config: { removeProjectionCache: true },
    hooks: { deleteMany() { throw new Error("cache unavailable"); } },
  });
  t.after(app.restore);
  const { body } = await app.call({ sessionIds: ["a", "b"] });
  const v = body.value;
  assert.equal(v.allComplete, false);
  assert.equal(v.complete, 0);
  assert.equal(v.degraded, 2);
  assert.equal(v.partial, 2);
  assert.equal(v.deletedCount, 2);
  assert.deepEqual(v.retry, []);
  assert.deepEqual(v.degradations, [{ step: "projectionCache", reason: "cache unavailable", batch: true }]);
  for (const row of v.outcomes) {
    assert.equal(row.outcome, "deleted");
    assert.equal(row.complete, false);
    assert.equal(row.degraded, true);
    assert.equal(row.value.complete, false);
    assert.equal(row.value.partial, true);
    assert.equal(row.retryable, false);
  }
});

test("严格模式只按去重后的合法会话探测，无额外批前探测", async (t) => {
  let probes = 0;
  const app = await makeApp({
    knownIds: ["a", "b"],
    config: { runningProbeTtlMs: 0 },
    hooks: { onProbe() { probes += 1; } },
  });
  t.after(app.restore);
  const { body } = await app.call({ sessionIds: ["a", "a", null, "b"] });
  assert.equal(body.value.total, 3);
  assert.equal(probes, 2);
});
