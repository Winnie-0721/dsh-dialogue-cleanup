/**
 * 【回归 · 2026-12-21】`client-modules: object schema has no dict`
 *
 * DSH 0.3 的 `@deepseek-ai/dsh-client-modules` 在每次插件激活 / 配置发布时都会对
 * 插件的 `Config` 做原生 Schemastery 内省：
 *
 *   const runtimeSchema = fiber.runtime?.Config;
 *   const schema = runtimeSchema !== void 0 && "toJSON" in runtimeSchema
 *     && hasSyncedFields(runtimeSchema) ? runtimeSchema : undefined;
 *
 * 旧版 `lib/config.js` 自己拼了一个带 `type: "object"`、`toJSON`、`meta = {}` 的
 * 对象，`topFields(node)` 看到 `node.type === "object"` 就去读 `node.dict`，读到
 * `undefined` 后抛 `TypeError: client-modules: object schema has no dict`，并作为
 * `internal/status` 监听器异常让整个 Host 启动失败。
 *
 * 这个套件复刻宿主那段内省逻辑（与安装版 dsh-client-modules/lib/index.js 的
 * topFields / hasSyncedFields 同构），外加安装版 dsh-settings 的投影路径
 * （`new Schema(schema.toJSON())`），把「Config 能被宿主安全内省」钉成测试。
 * 运行它不需要安装 DSH：只依赖插件自己的 `@deepseek-ai/schemastery`。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import Schema from "@deepseek-ai/schemastery";
import { Config, DEFAULTS, resolveConfig } from "../lib/config.js";

// ─── 与安装版 @deepseek-ai/dsh-client-modules/lib/index.js 同构的最小实现 ───

function part(node, key) {
  const value = node[key];
  if (value === void 0) throw new TypeError(`client-modules: ${node.type} schema has no ${key}`);
  return value;
}

function topFields(node) {
  if (node.type === "object") return Object.entries(part(node, "dict"));
  if (node.type === "intersect") return part(node, "list").flatMap(topFields);
  return [];
}

function hasSyncedFields(schema) {
  return topFields(schema).some(([, node]) => node.meta.volatile === true);
}

/** 宿主 SyncedConfigPublisher.refresh 里对 runtimeSchema 的那段判定。 */
function refresh(runtimeSchema) {
  const schema =
    runtimeSchema !== void 0 && "toJSON" in runtimeSchema && hasSyncedFields(runtimeSchema)
      ? runtimeSchema
      : undefined;
  return { schema, defaults: schema === undefined ? undefined : new Schema(schema.toJSON()) };
}

test("client-modules：激活时内省 Config 不再抛 object schema has no dict", () => {
  // 修复前：topFields(Config) 抛 TypeError: client-modules: object schema has no dict。
  assert.doesNotThrow(() => hasSyncedFields(Config));
  assert.equal(hasSyncedFields(Config), false, "全部是普通配置，没有顶层 volatile 字段");
  const result = refresh(Config);
  assert.equal(result.schema, undefined, "无 volatile 字段 → 不同步到浏览器");
  assert.equal(result.defaults, undefined);
});

test("client-modules：旧式自拼对象仍会触发同一错误（负向对照）", () => {
  // 证明上面的断言不是摆设：修复前那种「有 type/toJSON/meta 但没有 dict」的形状确实会炸。
  const legacy = Object.assign(() => ({}), { type: "object", properties: {}, meta: {}, toJSON: () => ({}) });
  assert.throws(() => hasSyncedFields(legacy), /client-modules: object schema has no dict/);
});

test("client-modules：topFields 能枚举全部配置键且不重复", () => {
  const fields = topFields(Config);
  assert.equal(fields.length, Object.keys(DEFAULTS).length);
  assert.deepEqual(fields.map(([key]) => key).sort(), Object.keys(DEFAULTS).sort());
  for (const [key, node] of fields) {
    assert.equal(typeof node.meta, "object", `${key} 缺 meta`);
    assert.notEqual(node.meta.volatile, true, `${key} 不应被标成 volatile`);
  }
});

test("dsh-settings：toJSON 信封可被 new Schema() 还原成同一张表单 schema", () => {
  // dsh-settings 的 plainSchema / volatileForm 走 schema.toJSON()，不是旧的 JSON Schema。
  const json = Config.toJSON();
  assert.ok(Number.isInteger(json.uid) && json.refs && typeof json.refs === "object");
  const restored = new Schema(JSON.parse(JSON.stringify(json)));
  assert.equal(restored.type, "object");
  assert.equal(restored.meta.volatile, undefined);
  const restoredFields = topFields(restored);
  assert.deepEqual(restoredFields.map(([k]) => k), topFields(Config).map(([k]) => k));
  for (const [key, node] of restoredFields) {
    assert.notEqual(node.meta.default, undefined, `${key} 还原后丢默认值`);
    assert.notEqual(node.meta.description, undefined, `${key} 还原后丢说明`);
  }
  // volatileForm(Config) 在无 volatile 字段时返回 undefined（dsh-settings 跳过本插件）。
  const form = restored.meta.volatile
    ? restored
    : restored.type === "object"
      ? Object.values(restored.dict).some((child) => child.meta.volatile)
      : false;
  assert.equal(form, false, "没有 volatile 字段 → 设置页不应为本插件渲染表单");
});

test("dsh-settings / client-modules：字段类型、默认值、边界与旧 Config 语义一致", () => {
  for (const [key, node] of Object.entries(Config.dict)) {
    const expected = DEFAULTS[key];
    assert.deepEqual(node.meta.default, expected, `${key} 默认值必须与 DEFAULTS 一致`);
    const expectedType = typeof expected === "boolean" ? "boolean" : typeof expected === "string" ? "string" : "number";
    assert.equal(node.type, expectedType, `${key} 的节点类型`);
  }
  // 整数边界：natural() 的 step(1) + min/max
  const maxBody = Config.dict.maxBodyBytes;
  assert.equal(maxBody.meta.min, 1024);
  assert.equal(maxBody.meta.max, 4194304);
  assert.equal(maxBody.meta.step, 1);
  // 默认配置与 resolveConfig 产物一致（除了 auditPath 的空串→null 归一）。
  const defaults = Config({});
  assert.deepEqual(defaults, { ...DEFAULTS });
  const resolved = resolveConfig(Config({}));
  assert.deepEqual(resolved, { ...DEFAULTS, auditPath: null });
});

test("Config：提供本地化 description（zh/en）且 resolveConfig 拒绝未知键", async () => {
  for (const [key, node] of Object.entries(Config.dict)) {
    const d = node.meta.description;
    assert.ok(d && typeof d === "object" && typeof d.zh === "string" && typeof d.en === "string", key + " 必须有 zh/en 说明");
  }
  assert.throws(() => resolveConfig({ requireIdle: false }), /未知配置项/);
});

test("Cordis：~standard.validate 接受合法配置并拒绝越界值", () => {
  const ok = Config["~standard"].validate({ audit: false, rateLimitPerMinute: 0, auditPath: "" });
  assert.equal(ok.issues, undefined);
  assert.equal(ok.value.audit, false);
  assert.equal(ok.value.rateLimitPerMinute, 0);
  assert.equal(ok.value.auditPath, "");

  for (const [key, value] of [
    ["maxBodyBytes", 1023],
    ["titleFetchConcurrency", 0],
    ["titleFetchConcurrency", 17],
    ["audit", 1],
    ["auditPath", 42],
    ["readTimeoutMs", "10000"],
  ]) {
    const bad = Config["~standard"].validate({ [key]: value });
    assert.ok(Array.isArray(bad.issues) && bad.issues.length > 0, `${key}=${JSON.stringify(value)} 必须被拒绝`);
    assert.equal(bad.issues[0].path[0], key);
  }
});
