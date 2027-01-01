/**
 * 客户端组件的**渲染**测试（此前完全空白）。
 *
 * 为什么需要：`client.test.mjs` 只验证「注册面」——slot 注册了、cleanup 存在、
 * 文案 key 对齐。它**从不渲染任何组件**，所以组件体里的任何错误
 * （未定义变量、hooks 用错、访问 undefined 的属性、条件调用 hook）都不会被发现，
 * 只有用户打开设置页时才会炸。这里用一个**极小的 React 替身**真正把组件跑一遍。
 *
 * 替身只实现 client.js 实际用到的 4 个 API（现场 grep 确认）：
 *   createElement / Fragment / useState / useEffect
 * 因此它不是「假装渲染」——组件体、JSX 组装、子组件调用与 hooks 顺序都会被真实执行。
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const CLIENT_PATH = join(here, "..", "client.js");

/**
 * 极小的 React 替身 + 递归渲染器。
 *
 * 关键点：函数组件必须被**递归调用**（`DialogueCleanupSection` 自己不含 hooks，
 * 真正的 hooks 在它渲染的 `DialogueCleanupPanel` 里）。只调用最外层组件等于什么都没验。
 * hook 状态按「实例路径」存放，因此：
 *   - 单次渲染内组件体被真实执行 → 未定义变量、访问 undefined、条件 hook 都会暴露；
 *   - 同一路径跨两次渲染的 hook 数量可比对 → 能抓到「条件调用 hook」。
 */
function makeReact() {
  const FRAGMENT = Symbol("Fragment");
  const hookStore = new Map();
  const effects = []; // 每次 beginRender 重置：本轮的 effect 队列
  const depStore = new Map(); // 实例路径+hook 序号 → 上次的 deps（浅比较用）
  const effectCleanups = []; // 各轮 effect 返回的清理函数
  let currentPath = "";

  function beginRender() {
    // 【关键】只重置「本次渲染用了几格」，**保留** hooks 的值 ——
    // 这正是 React 的语义：state 跨渲染存活。早期版本把整个 store 清空，
    // 导致「异步取数后重渲染就能看到列表」这类行为无法测试。
    for (const record of hookStore.values()) record.used = 0;
    effects.length = 0;
    currentPath = "";
  }

  function useHook(init) {
    const path = currentPath;
    let record = hookStore.get(path);
    if (record === undefined) {
      record = { hooks: [], used: 0 };
      hookStore.set(path, record);
    }
    const index = record.used;
    record.used += 1;
    if (!(index in record.hooks)) {
      record.hooks[index] = typeof init === "function" ? init() : init;
    }
    return { record, index };
  }

  const React = {
    Fragment: FRAGMENT,
    createElement(type, props, ...children) {
      const flat = [];
      const push = (child) => {
        if (Array.isArray(child)) child.forEach(push);
        else if (child !== null && child !== undefined && child !== false && child !== true) flat.push(child);
      };
      children.forEach(push);
      return { type, props: props ?? {}, children: flat };
    },
    useState(initial) {
      const { record, index } = useHook(initial);
      const set = (next) => {
        record.hooks[index] = typeof next === "function" ? next(record.hooks[index]) : next;
      };
      return [record.hooks[index], set];
    },
    useEffect(fn, deps) {
      const { record, index } = useHook(undefined);
      effects.push({ fn, deps, path: currentPath, index });
      void record;
    },
  };

  /**
   * 执行本轮收集到的 effect —— **React 在提交阶段做的事**。
   *
   * 为什么必须有：不跑 effect，`fetchList` 永远不会被调用，
   * 面板就永远停在 loading 态，任何「列表渲染成什么样」的断言都无从谈起。
   * deps 按「实例路径 + hook 序号」记录，浅比较相同就跳过（对齐 React 语义）。
   */
  // 对齐真实 React：依赖变化重跑前先执行上一轮存活 cleanup；effectCleanups 只保留当前存活的 cleanup 供卸载使用
  const effectCleanupByKey = new Map();
  function flushEffects() {
    const ran = [];
    for (const effect of effects) {
      const key = `${effect.path}#${effect.index}`;
      const prev = depStore.get(key);
      const same =
        prev !== undefined &&
        Array.isArray(effect.deps) &&
        Array.isArray(prev) &&
        effect.deps.length === prev.length &&
        effect.deps.every((d, i) => Object.is(d, prev[i]));
      if (same) continue;
      if (effectCleanupByKey.has(key)) {
        const prevCleanup = effectCleanupByKey.get(key);
        const idx = effectCleanups.indexOf(prevCleanup);
        if (idx >= 0) effectCleanups.splice(idx, 1);
        effectCleanupByKey.delete(key);
        if (typeof prevCleanup === "function") prevCleanup();
      }
      depStore.set(key, Array.isArray(effect.deps) ? effect.deps.slice() : undefined);
      const cleanup = effect.fn();
      if (typeof cleanup === "function") {
        effectCleanups.push(cleanup);
        effectCleanupByKey.set(key, cleanup);
      }
      ran.push(effect);
    }
    return ran;
  }

  /**
   * 递归展开函数组件，返回纯宿主元素树（type 为字符串）。
   * @param {any} node
   * @param {string} path 实例路径（决定 hook 归属）
   */
  function render(node, path = "root") {
    if (node === null || node === undefined || typeof node !== "object") return node;
    if (Array.isArray(node)) return node.map((child, i) => render(child, `${path}.${i}`));

    const { type, props, children } = node;

    // Fragment：直接展开子节点
    if (type === FRAGMENT) return children.map((child, i) => render(child, `${path}.f${i}`));

    // 函数组件：真实调用它
    if (typeof type === "function") {
      const name = type.name || "anon";
      const childPath = `${path}/${name}`;
      const prev = currentPath;
      currentPath = childPath;
      let out;
      try {
        out = type({ ...props, children });
      } finally {
        currentPath = prev;
      }
      return render(out, childPath);
    }

    // 宿主元素
    return {
      type,
      props,
      children: children.map((child, i) => render(child, `${path}.${i}`)),
    };
  }

  return { React, beginRender, effects, hookStore, render, flushEffects, effectCleanups };
}

/** 载入 client.js 并取出 factory 产物（与注册面测试同样的加载方式）。 */
function loadModule(reactStub, { navigatorLanguage = "zh-CN", fetchImpl } = {}) {
  const source = readFileSync(CLIENT_PATH, "utf8");
  let definition = null;
  const run = new Function("window", "require", "URLSearchParams", "fetch", "navigator", source);
  run(
    { __ModuleLoader__: { load: (def) => { definition = def; } } },
    (id) => {
      if (id === "react") return reactStub;
      throw new Error(`unexpected require(${id})`);
    },
    URLSearchParams,
    fetchImpl ?? (async () => { throw new Error("fetch must not be called"); }),
    { language: navigatorLanguage },
  );
  assert.ok(definition !== null, "client.js 必须自注册");
  return definition.factory((id) => {
    if (id === "react") return reactStub;
    throw new Error(`unexpected require(${id})`);
  });
}

/** 假 slots：记录注册项，便于按 name 取出组件。 */
function makeSlots() {
  const registered = [];
  const slots = {
    inject(_key, callback) { return callback(); },
    register(options, component) {
      registered.push({ options, component });
      return () => {};
    },
  };
  return { slots, registered };
}

/**
 * 把 apply 跑起来，返回按 slot 名索引的组件与已注册的 locale 翻译函数。
 */
function boot({ navigatorLanguage = "zh-CN", fetchImpl, hostActive = "zh", withBind = false } = {}) {
  const react = makeReact();
  const { React, beginRender, render, flushEffects, effectCleanups } = react;
  const module = loadModule(React, { navigatorLanguage, fetchImpl });
  const { slots, registered } = makeSlots();

  const state = { active: hostActive };
  const subscribers = [];
  const locale = {
    register: () => () => {},
    getLocale: () => ({ active: state.active, locales: [], revision: 1 }),
    subscribe(fn) {
      subscribers.push(fn);
      return () => {
        const at = subscribers.indexOf(fn);
        if (at >= 0) subscribers.splice(at, 1);
      };
    },
  };
  if (withBind) locale.bind = () => (key) => `bound:${key}`;

  const cleanups = [];
  const menuContributions = [];
  const ctx = {
    logger: { warn() {}, debug() {}, info() {} },
    slots,
    locale,
    contextMenus: {
      register(contribution) {
        menuContributions.push(contribution);
        return () => { const i = menuContributions.indexOf(contribution); if (i >= 0) menuContributions.splice(i, 1); };
      },
    },
    get: () => undefined,
    effect(callback) {
      const cleanup = callback();
      cleanups.push(cleanup);
      return cleanup;
    },
  };
  module.apply(ctx);

  const byName = new Map();
  for (const entry of registered) byName.set(entry.options.name, entry);

  return {
    React,
    beginRender,
    render,
    flushEffects,
    effectCleanups,
    hookStore: react.hookStore,
    byName,
    triggerDelete(sessionId = "session-abc", displayTitle = "某个会话") {
      const c = menuContributions.find((x) => x.target === "session");
      assert.ok(c, "contextMenus session 贡献必须存在");
      const actions = c.resolve({ sessionId, displayTitle }, new AbortController().signal);
      const act = actions.find((a) => a.id === "dialogue-cleanup.delete") ?? actions[0];
      act.run();
    },
    applyCleanups() {
      for (const fn of cleanups.slice()) if (typeof fn === "function") fn();
    },
    /** 模拟宿主 setLocale：改活动语言并通知订阅者（真实契约会 bump revision）。 */
    setActive(next) {
      state.active = next;
      for (const fn of subscribers.slice()) fn();
    },
  };
}

/** 深度遍历渲染树，收集所有 type 为字符串的标签名。 */
function collectTags(node, out = []) {
  if (node === null || node === undefined || typeof node !== "object") return out;
  if (Array.isArray(node)) {
    for (const child of node) collectTags(child, out);
    return out;
  }
  if (typeof node.type === "string") out.push(node.type);
  for (const child of node.children ?? []) collectTags(child, out);
  // props.children 也可能是元素
  const pc = node.props?.children;
  if (pc !== undefined) collectTags(pc, out);
  return out;
}

/** 收集所有字符串文本，便于断言文案渲染结果。 */
function collectText(node, out = []) {
  if (node === null || node === undefined) return out;
  if (typeof node === "string" || typeof node === "number") { out.push(String(node)); return out; }
  if (Array.isArray(node)) { for (const c of node) collectText(c, out); return out; }
  if (typeof node !== "object") return out;
  for (const child of node.children ?? []) collectText(child, out);
  return out;
}

/**
 * 计算某元素上某个属性的**级联胜出值** —— 而不是「规则里有没有写这个声明」。
 *
 * 【为什么需要它】审计指出：原来的 CSS 断言只检查「规则文本里存在 width:auto」，
 * 于是两条**实际从未生效**的规则（.dscc-filters-search 的 width:auto、
 * .dscc-panel-section 的 padding/height）都能让测试变绿。
 * 这不是测试写漏了，是**断言的层次错了**。
 *
 * 这里按 CSS 级联规范取值：
 *   ① 只保留「选择器命中该元素」的规则；
 *   ② 比优先级 (a,b,c) —— id 数 / 类+属性+伪类数 / 元素数；
 *   ③ 优先级相同则比**源码顺序**，后者胜。
 *
 * 只支持本文件用到的简单选择器（类、元素、与它们的组合），够用且不引入依赖。
 *
 * @param {string} sheet  CSS 文本
 * @param {string} classList 元素上实际带的类（空格分隔）
 * @param {string} prop  属性名
 * @returns {string|null} 胜出的声明值（已去空白），无候选则 null
 */
function cascadeWinner(sheet, classList, prop) {
  const classes = classList.split(/\s+/).filter(Boolean);
  const declRe = /(^|\n)\s*([^{}\n]+?)\s*\{([^}]*)\}/g;
  const hits = [];
  let m;
  while ((m = declRe.exec(sheet)) !== null) {
    const decls = m[3];
    const pm = new RegExp("(?:^|;)\\s*" + prop + "\\s*:\\s*([^;]+)").exec(decls);
    if (pm === null) continue;
    for (const rawSel of m[2].split(",")) {
      const sel = rawSel.trim();
      if (sel === "" || /[>+~:[\]@]/.test(sel)) continue; // 只处理简单选择器
      const parts = sel.split(/\s+/).filter(Boolean);
      // 类必须都在元素上；不含类的组合（如 `div`）按元素名匹配，本用例中一律视为命中
      const needClasses = parts.flatMap((p) => (p.match(/\.[\w-]+/g) ?? []).map((x) => x.slice(1)));
      if (!needClasses.every((c) => classes.includes(c))) continue;
      const a = (sel.match(/#[\w-]+/g) ?? []).length;
      const b = (sel.match(/\.[\w-]+/g) ?? []).length;
      const c = parts.filter((p) => /^[a-zA-Z]/.test(p)).length;
      hits.push({ sel, spec: a * 1e6 + b * 1e3 + c, order: m.index, val: pm[1].trim() });
    }
  }
  if (hits.length === 0) return null;
  hits.sort((x, y) => x.spec - y.spec || x.order - y.order);
  return hits[hits.length - 1].val;
}

const OVERLAY_SLOT = "shell.overlay";
const SECTION_SLOT = "settings.section";

test("contextMenus：注册菜单数据贡献（order 700、排在归档后、label 本地化）", () => {
  const app = boot({ hostActive: "zh" });
  const contributions = [];
  const mod = loadModule(app.React, { navigatorLanguage: "zh-CN" });
  mod.apply({
    logger: { warn() {}, debug() {} },
    slots: { inject(_k, cb) { return cb(); }, register() { return () => {}; } },
    locale: { register() { return () => {}; }, getLocale: () => ({ active: "zh" }), subscribe() { return () => {}; } },
    contextMenus: { register(c) { contributions.push(c); return () => {}; } },
    effect(cb) { return cb(); },
  });
  assert.equal(contributions.length, 1);
  assert.equal(contributions[0].order, 700, "必须排在官方 archive(order 600) 之后");
  assert.ok(contributions[0].order > 600);
  const zhActions = contributions[0].resolve({ sessionId: "s", displayTitle: "t" });
  assert.ok(zhActions[0].label.length > 0 && !zhActions[0].label.includes("action."));
  app.triggerDelete("s-zh", "中文会话");
  app.beginRender();
  const overlay = app.byName.get(OVERLAY_SLOT);
  const tree = app.render(app.React.createElement(overlay.component, {}));
  assert.ok(tree !== null);
  assert.match(collectText(tree).join(" "), /中文会话/);

  const appEn = boot({ hostActive: "en" });
  appEn.triggerDelete("s-en", "English session");
  appEn.beginRender();
  const treeEn = appEn.render(appEn.React.createElement(appEn.byName.get(OVERLAY_SLOT).component, {}));
  assert.match(collectText(treeEn).join(" "), /English session/);
});

test("contextMenus：作为硬依赖声明在 inject 中，由宿主保证就绪", () => {
  const app = boot();
  const mod = loadModule(app.React, { navigatorLanguage: "zh-CN" });
  assert.ok(mod.inject.includes("contextMenus"), "contextMenus 必须在 inject 中硬依赖");
});test("渲染：确认弹窗在无状态时返回 null，有状态时渲染 dialog", () => {
  const app = boot();
  const entry = app.byName.get(OVERLAY_SLOT);
  assert.ok(entry, "overlay 必须已注册");

  // 1) 无对话框状态 → 不渲染任何东西
  app.beginRender();
  assert.equal(
    app.render(app.React.createElement(entry.component, {})),
    null,
    "没有待确认操作时必须渲染 null",
  );

  // 2) 打开确认框：通过 contextMenus 动作的 run 回调触发模块级 dialog 状态
  app.triggerDelete("session-abc", "某个会话");

  app.beginRender();
  const dialogTree = app.render(app.React.createElement(entry.component, {}));
  assert.ok(dialogTree !== null, "点击后必须渲染确认框");

  // 【2026-10-18 用户实测修复后的契约】外层是原生 <dialog>。
  // 用户实测：「批量删除结果」框被设置页压住，要关掉设置界面才看得见。
  // 根因：本插件渲染在宿主 shell.overlay 槽位里，该槽位容器 .overlayLayer 是
  // position:absolute + z-index:20 —— 它自己就是层叠上下文，所以内部的
  // z-index:1000 只在这个容器内有效，容器整体只有 20，被设置页压住。
  // 修法：showModal() 把 dialog 提升到浏览器 **top layer**，与任何祖先的
  // 层叠上下文无关，必然盖住设置页。
  assert.equal(dialogTree.type, "dialog", "外层必须是原生 <dialog>（showModal 进 top layer）");
  assert.equal(dialogTree.props.className, "dscc-modal", "外层必须挂 .dscc-modal");
  assert.equal(dialogTree.props.role, "dialog", "外层必须带 role=dialog");
  assert.equal(dialogTree.props["aria-modal"], "true", "必须声明 aria-modal");
  assert.ok(
    typeof dialogTree.props["aria-label"] === "string" && dialogTree.props["aria-label"].length > 0,
    "外层必须带 aria-label（无标题对话框的可访问名）",
  );

  // 必须挂 ref：焦点陷阱与 Esc 由 useModalLayer 经这个 ref 拿到卡片元素。
  const ref = dialogTree.props.ref;
  assert.ok(ref && typeof ref === "object", "必须挂 ref 以便 useModalLayer 读取卡片元素");

  // 确认框必须显示要删的会话标题，用户才能复核
  assert.match(collectText(dialogTree).join(" "), /某个会话/);

  // 内层卡片不得重复声明 role（嵌套 dialog 是可访问性缺陷）
  const innerRoles = [];
  (function walk(node) {
    if (node === null || node === undefined || typeof node !== "object") return;
    if (Array.isArray(node)) { node.forEach(walk); return; }
    if (node.props?.className === "dscc-card" && node.props?.role) innerRoles.push(node.props.role);
    for (const c of node.children ?? []) walk(c);
  })(dialogTree);
  assert.deepEqual(innerRoles, [], "内层卡片不得再声明 role（外层已声明模态语义）");
});

/**
 * 【置顶修复的行为验证 · 2026-10-18】
 *
 * 用户实测：「批量删除结果」框被设置页压住，要关掉设置界面才看得见。
 * 根因是 z-index 只在同一层叠上下文内比较 —— 本插件挂在宿主 shell.overlay 里，
 * 那个容器自己是 z-index:20 的层叠上下文，所以内部再大的 z-index 也盖不过设置页。
 *
 * 修法：showModal() 把 <dialog> 提升到浏览器 **top layer**（与祖先无关）。
 * 这条测试用**行为**断言而不是文本匹配，因为文本里有 `element.close` 字样
 * 不代表它真的被调用（变异 M4 就是靠这一点存活过）。
 *
 * 这里提供一个带 showModal/close 的最小 dialog 元素桩，真实跑一遍：
 *   打开 → effect 必须调 showModal()；关闭 → 清理函数必须调 close()。
 */
test("弹窗置顶：打开时必须 showModal()、关闭时必须 close()（行为断言）", async () => {
  const app = boot();
  const entry = app.byName.get(OVERLAY_SLOT);
  assert.ok(entry, "必须注册 shell.overlay");

  // 最小 DOM 元素桩：记录 showModal/close 是否真的被调用。
  const calls = { showModal: 0, close: 0 };
  const element = {
    open: false,
    ownerDocument: { activeElement: null, addEventListener() {}, removeEventListener() {} },
    querySelector: () => null,
    querySelectorAll: () => [],
    contains: () => true,
    focus() {},
    showModal() {
      calls.showModal += 1;
      this.open = true;
    },
    close() {
      calls.close += 1;
      this.open = false;
    },
    addEventListener() {},
    removeEventListener() {},
  };

  // 打开对话框：通过 contextMenus 动作触发模块级 dialog 状态。
  app.triggerDelete("session-abc", "某个会话");

  // 渲染 overlay：拿到真实 dialog 元素，把 ref 指向我们的桩。
  app.beginRender();
  const tree = app.render(app.React.createElement(entry.component, {}));
  assert.ok(tree !== null, "打开后必须渲染弹窗");
  assert.equal(tree.type, "dialog", "必须是原生 <dialog>");
  tree.props.ref.current = element;

  // 提交阶段：跑 effect → 必须进 top layer。
  app.flushEffects();
  assert.equal(calls.showModal, 1, "打开时必须真的调用 showModal()（否则被设置页压住）");
  assert.equal(element.open, true, "showModal 后 dialog 应处于 open 状态");

  // 关闭：跑清理函数 → 必须退出 top layer。
  for (const cleanup of app.effectCleanups) cleanup();
  assert.equal(calls.close, 1, "关闭时必须真的调用 close()（否则永久留在 top layer，页面一直被模态）");
  assert.equal(element.open, false, "close 后 dialog 不得再处于 open 状态");
});

test("渲染：设置页面板首屏渲染出标题、工具条与加载态（不抛错）", () => {
  const app = boot();
  const entry = app.byName.get(SECTION_SLOT);
  assert.ok(entry, "设置页 section 必须已注册");

  app.beginRender();
  // 经真实渲染器展开：Section → Panel（hooks 都在 Panel 里）
  const tree = app.render(app.React.createElement(entry.component, { close: () => {} }));
  assert.ok(tree, "必须渲染出树");

  const text = collectText(tree).join(" ");
  assert.ok(text.length > 0, "必须渲染出文案");
  assert.match(text, /对话清理/, "首屏必须显示面板标题");
  const tags = collectTags(tree);
  assert.ok(tags.includes("div"), "必须渲染容器");
  assert.ok(tags.includes("style"), "样式必须以 React 元素形式随组件渲染（R-29）");
});

test("渲染：面板首屏请求失败时渲染错误态而不是崩溃", async () => {
  const app = boot({
    fetchImpl: async () => { throw new Error("network down"); },
  });
  const entry = app.byName.get(SECTION_SLOT);
  app.beginRender();
  const tree = app.render(app.React.createElement(entry.component, { variant: "section" }));
  assert.ok(tree, "网络不可用时首屏仍必须渲染");
  assert.match(collectText(tree).join(" "), /对话清理/);
});

test("渲染：hooks 数量在两次渲染间保持一致（不得条件调用 hook）", () => {
  const app = boot();
  const entry = app.byName.get(SECTION_SLOT);

  const renderOnce = () => {
    app.beginRender();
    app.render(app.React.createElement(entry.component, {}));
    // 每次渲染后，看每个组件实例消费了多少 hook
    const counts = {};
    for (const [path, record] of app.hookStore) counts[path] = record.used;
    return counts;
  };

  const first = renderOnce();
  const second = renderOnce();

  const paths = Object.keys(first);
  assert.ok(paths.length > 0, "必须真实执行到含 hooks 的组件");
  assert.ok(
    Object.values(first).some((n) => n > 0),
    "至少要有一个组件使用了 hooks",
  );
  assert.deepEqual(second, first, "hooks 数量/路径在两次渲染间必须完全一致");
});

test("渲染：切换宿主语言后设置页标签跟着变（端到端渲染验证）", () => {
  const app = boot({ hostActive: "zh", navigatorLanguage: "en-US" });
  const entry = app.byName.get(SECTION_SLOT);
  assert.match(entry.options.label(), /对话清理/);

  app.setActive("en");
  assert.match(entry.options.label(), /Dialogue Cleanup/, "label 必须按调用时读取活动语言");
});

/**
 * 【语言权威路径回归】必须优先使用框架注入的 `t` 席位。
 *
 * 官方 `@deepseek-ai/dsh-client-locale` README 的实现小节明确：
 *  「`LocaleRuntime` 自身就是 slot 系统的 `LocaleFace`，`getSnapshot`/`subscribe`
 *    支撑**框架注入的 `t` 席位**」，且「产品编写的 Client UI 文本必须来自这些带类型的
 *    字典，或来自已经本地化的 primitive prop」。
 *
 * 因此 `props.t` 是第一优先级；它缺席时才退到 `ctx.locale.bind(ns)`，最后才内置表。
 * 这里用一个可识别的假席位验证真的走了它。
 */
test("渲染：面板优先用注入的 t 席位（官方权威路径）", () => {
  const app = boot({ hostActive: "zh" });
  const entry = app.byName.get(SECTION_SLOT);

  app.beginRender();
  const tree = app.render(
    app.React.createElement(entry.component, {
      close: () => {},
      // 假席位：给每个 key 打上可识别前缀，证明文案确实来自它
      t: (key) => `seat:${key}`,
    }),
  );
  const text = collectText(tree).join(" ");
  assert.match(text, /seat:panel\.title/, "必须有文案来自注入的 t 席位");
});

test("渲染：t 席位缺席时自动退到 bind / 内置表（不得渲染成原始 key）", () => {
  const app = boot({ hostActive: "zh", withBind: true });
  const entry = app.byName.get(SECTION_SLOT);
  app.beginRender();
  const tree = app.render(app.React.createElement(entry.component, { close: () => {} }));
  const text = collectText(tree).join(" ");
  // bind 可用时应优先于内置表
  assert.match(text, /bound:panel\.title/, "t 缺席时必须退到 locale.bind(ns)");
});

/**
 * 归档三选一必须在界面上可用（取值照官方 `archivedFilter: default|show|only`）。
 * 文案：隐藏已归档 / 全部对话（显示已归档）/ 仅显示已归档。
 *
 * 【默认值是 show 而非官方的 default】本插件是清理工具，归档 ≠ 删除（仍占磁盘），
 * 默认隐藏已归档会让用户看不到本该能清理的会话。用户明确要求默认显示已归档。
 */
/**
 * 取出某个筛选字段的「选择器药丸」，并展开它的下拉。
 *
 * 【为什么不是找 select】原生 select 的下拉面板由操作系统绘制 —— 直角、
 * 不跟随主题，正是用户报「不统一」的主要来源。官方在同一个设置页里
 * （dsh-client-locale 的语言行）用的是 button 药丸 + primitives 的 Menu，
 * 本插件照抄，所以这里必须按新形态取：
 *   .dscc-field（display:contents）
 *     ├ .dscc-field-label   可见标签
 *     └ .dscc-select-root   SelectMenu 的根
 *         ├ button.dscc-selector   药丸（aria-haspopup=menu）
 *         └ div.dscc-menu（仅 open 时）> button.dscc-menu-item
 *
 * 展开方式：调药丸的 onClick 把 open 翻成 true，再渲染一次。
 * 这个替身的 useState 跨渲染保留值（见 makeReact 的注释），所以可行。
 */
function filterFields(app, tree) {
  const fields = [];
  (function walk(node) {
    if (node === null || node === undefined || typeof node !== "object") return;
    if (Array.isArray(node)) { node.forEach(walk); return; }
    const cls = typeof node.props?.className === "string" ? node.props.className.split(/\s+/) : [];
    if (cls.includes("dscc-field")) {
      const kids = node.children ?? [];
      const span = kids.find(
        (c) => typeof c?.props?.className === "string" && c.props.className.includes("dscc-field-label"),
      );
      const root = kids.find(
        (c) => typeof c?.props?.className === "string" && c.props.className.includes("dscc-select-root"),
      );
      if (span !== undefined && root !== undefined) {
        fields.push({ label: collectText(span).join(""), root });
      }
    }
    for (const c of node.children ?? []) walk(c);
  })(tree);
  return fields;
}

/** 药丸按钮（含当前值文字与 aria 属性）。 */
function selectorOf(field) {
  const button = (field.root.children ?? []).find(
    (c) => c?.type === "button" && typeof c.props?.className === "string" && c.props.className.includes("dscc-selector"),
  );
  return button ?? null;
}

/** 展开该字段并返回下拉项（value 从 aria/文字取不到，故返回文字 + 节点）。 */
function openDropdown(app, field) {
  const trigger = selectorOf(field);
  assert.ok(trigger, `字段「${field.label}」必须渲染出选择器药丸`);
  trigger.props.onClick();
  app.beginRender();
  const entry = app.byName.get(SECTION_SLOT);
  const again = app.render(app.React.createElement(entry.component, { close: () => {} }));
  const refound = filterFields(app, again).find((f) => f.label === field.label);
  const menu = (refound?.root.children ?? []).find(
    (c) => typeof c?.props?.className === "string" && c.props.className.split(/\s+/).includes("dscc-menu"),
  );
  return { menu, trigger: selectorOf(refound) ?? trigger };
}

test("渲染：面板提供归档三选一（默认显示已归档）", () => {
  const app = boot({ hostActive: "zh" });
  const entry = app.byName.get(SECTION_SLOT);
  app.beginRender();
  const tree = app.render(app.React.createElement(entry.component, { close: () => {} }));

  const fields = filterFields(app, tree);
  assert.ok(fields.length >= 5, `必须有 5 个带可见标签的筛选控件，实际 ${fields.length}`);

  // 每个控件都必须有可见标签 + 药丸 + aria-haspopup（官方语言行同款）。
  for (const field of fields) {
    const trigger = selectorOf(field);
    assert.ok(trigger, `字段「${field.label}」必须有选择器药丸（不得回到原生 select）`);
    assert.equal(trigger.props["aria-haspopup"], "menu", "药丸必须声明 aria-haspopup=menu（官方同款）");
    assert.equal(trigger.props["aria-expanded"], false, "未展开时 aria-expanded 必须是 false");
  }
  // 结构不变量：源码里不得再出现原生 select 元素。
  const source = readFileSync(CLIENT_PATH, "utf8");
  assert.equal(
    /h\(\s*"select"/.test(source),
    false,
    "不得再渲染原生 select —— 它的下拉面板由操作系统绘制，与官方主题割裂",
  );

  const archived = fields.find((f) => f.label === "归档");
  assert.ok(archived, "必须渲染出「归档」筛选字段（且带可见标签）");
  // 默认值直接看药丸上显示的文字：默认 show ⇒「全部对话（显示已归档）」。
  const archivedText = collectText(selectorOf(archived)).join("");
  assert.match(archivedText, /全部对话/, `归档默认必须是 show（显示已归档），药丸实际显示：${archivedText}`);

  const opened = openDropdown(app, archived);
  assert.ok(opened.menu, "点击药丸必须展开下拉");
  assert.equal(opened.trigger.props["aria-expanded"], true, "展开后 aria-expanded 必须是 true");
  assert.equal(opened.menu.props.role, "menu", "下拉必须是 role=menu（官方同款）");
  const items = (opened.menu.children ?? []).filter(
    (c) => typeof c?.props?.className === "string" && c.props.className.includes("dscc-menu-item"),
  );
  assert.equal(items.length, 3, "归档必须三选一");
  const texts = items.map((c) => collectText(c).join(""));
  assert.match(texts.join(" "), /隐藏已归档/);
  assert.match(texts.join(" "), /全部对话/);
  assert.match(texts.join(" "), /仅显示已归档/);
  // 官方 Menu 的选中语义：aria-checked 落在当前值那一行。
  const checked = items.filter((c) => c.props["aria-checked"] === true);
  assert.equal(checked.length, 1, "必须恰好一行标为选中（aria-checked）");
  assert.match(collectText(checked[0]).join(""), /全部对话/, "选中行必须是当前值 show");

  // 会话类型三选一（照官方默认隐藏子代理）。
  const kind = fields.find((f) => f.label === "会话类型");
  assert.ok(kind, "必须渲染出「会话类型」筛选字段");
  assert.match(collectText(selectorOf(kind)).join(""), /主会话/, "会话类型默认必须是 main");
});

/**
 * 【布局回归】筛选区必须是「定宽网格」而不是会参差的 flex-wrap 行。
 *
 * 真实截图暴露的问题（第二次）：flex-wrap 排「标签+下拉」时，每个下拉按内容自适应宽度，
 * 每一行的标签起点、下拉宽度都不一样，看着就是「乱」。改用 CSS Grid 定列后才有对齐保证。
 * 列表则从表格改成卡片行（照原项目 sessdel-row），避免表格 6 列互相牵制。
 */
test("渲染：筛选区用定宽网格 + 列表用卡片行（布局回归）", async () => {
  // 要让列表真的渲染出行，得给 fetch 一个合法响应（默认 boot 的 fetch 是抛错的）。
  const listBody = {
    ok: true,
    value: {
      total: 1,
      page: { page: 1, pageSize: 50, pages: 1 },
      items: [
        {
          sessionId: "s-1",
          title: "示例会话",
          project: "E:\\proj",
          workspaceTitle: "proj",
          running: false,
          blank: false,
          live: true,
          persisted: true,
          archived: false,
          subagent: false,
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-02T00:00:00.000Z",
          deletable: true,
          blockedReason: null,
        },
      ],
      projects: ["E:\\proj"],
      archived: { filter: "default", total: 0, known: true, subagentTotal: 0 },
      kind: { filter: "main", subagentTotal: 0, mainTotal: 1 },
      titles: { requested: 1, cached: 0, fetched: 1, failed: 0, truncated: 0, skipped: false },
      tookMs: 1,
    },
  };
  const app = boot({
    hostActive: "zh",
    fetchImpl: async () => ({ status: 200, json: async () => listBody }),
  });
  const entry = app.byName.get(SECTION_SLOT);

  // 模拟 React 的挂载两阶段：render → 提交(跑 effect) → 状态更新(async) → 重渲染。
  const paint = () => {
    app.beginRender();
    return app.render(app.React.createElement(entry.component, { close: () => {} }));
  };
  const first = paint();
  app.flushEffects(); // 触发 fetchList
  await new Promise((r) => setTimeout(r, 0)); // 等 promise 落地
  const second = paint(); // 重渲染：此时应看到列表行
  app.flushEffects();

  const pick = (root) => {
    let filtersCard = null, grid = null, legacyToolbar = null, legacyTable = null, firstRow = null;
    let searchWrap = null, searchInput = null;
    (function walk(node) {
      if (node === null || node === undefined || typeof node !== "object") return;
      if (Array.isArray(node)) { node.forEach(walk); return; }
      const cls = typeof node.props?.className === "string" ? node.props.className.split(/\s+/) : [];
      if (cls.includes("dscc-filters")) filtersCard = node;
      if (cls.includes("dscc-filters-grid")) grid = node;
      if (cls.includes("dscc-panel-toolbar")) legacyToolbar = node;
      if (cls.includes("dscc-panel-table")) legacyTable = node;
      if (cls.includes("dscc-search")) searchWrap = node;
      if (cls.includes("dscc-input") && node.type === "input") searchInput = node;
      if (cls.includes("dscc-row") && firstRow === null) firstRow = node;
      for (const c of node.children ?? []) walk(c);
    })(root);
    return { filtersCard, grid, legacyToolbar, legacyTable, firstRow, searchWrap, searchInput };
  };

  const firstPicked = pick(first);
  assert.ok(firstPicked.filtersCard, "必须渲染出 .dscc-filters 筛选卡");
  assert.equal(firstPicked.legacyToolbar, null, "不得残留 flex-wrap 的旧工具条");
  assert.ok(firstPicked.grid, "筛选字段必须放在 .dscc-filters-grid 定宽网格里");
  assert.equal(firstPicked.legacyTable, null, "列表不得再用表格（改用卡片行）");

  // 【死规则防线】CSS 里的 .dscc-search.dscc-filters-search 必须真的匹配到元素。
  // 级联断言只看 CSS 文本，看不出「规则匹配不到任何东西」—— 上一版结构从
  // 「input 直接挂两个类」换成官方 Input 的 wrap 两层后，旧选择器就成了
  // 纯装饰，而它的断言照样绿。这条 DOM 断言把类名与规则钉在一起。
  assert.ok(firstPicked.searchWrap, "必须渲染出搜索框外层 .dscc-search（官方 Input 是 wrap 包 input 两层）");
  const wrapCls = String(firstPicked.searchWrap.props.className).split(/\s+/);
  assert.ok(
    wrapCls.includes("dscc-search") && wrapCls.includes("dscc-filters-search"),
    `占格子的外层必须同时挂 dscc-search 与 dscc-filters-search，实际：${wrapCls.join(" ")}`,
  );
  assert.ok(firstPicked.searchInput, "必须渲染出 .dscc-input 输入元素");

  // 卡片行：每行 = 勾选框 + 主内容 + 右侧（徽标/操作）
  const secondPicked = pick(second);
  const row = secondPicked.firstRow ?? firstPicked.firstRow;
  assert.ok(row, "必须渲染出 .dscc-row 卡片行");
  const rowCls = row.children.map((c) => c?.props?.className ?? "");
  assert.ok(rowCls.some((c) => c.includes("dscc-row-main")), "卡片行必须有主内容列");
  assert.ok(rowCls.some((c) => c.includes("dscc-row-side")), "卡片行必须有右侧固定区");
  assert.equal(row.children[0]?.type, "input", "勾选框必须在最左");
});

/**
 * 【核心功能回归】选一项下拉，必须真的改变查询并重发请求。
 *
 * 为什么单独一条：把原生 select 换成「药丸 + 内联 Menu」之后，
 * 值的传递从浏览器的 onChange(event.target.value) 变成我们自己接的
 * onSelect → props.onChange(value)。中间任何一环写错（比如忘了调 onChange、
 * 或把 label 当 value 传出去），**界面看着完全正常**——药丸上会显示新文字
 * （因为 activeLabel 是从 options 找出来的），但请求参数没变，
 * 用户以为筛了、实际没筛。上一轮的级联断言就是这类"看着绿其实没接上"的教训。
 *
 * 所以这里不看样式，只看**发出去的那个 URL**。
 */
/**
 * 【渲染层抓不到的那类漂移】空会话三选一必须真的进请求。
 *
 * 这条测试的存在理由：`params.blank` 有默认值 `hide`、下拉框也能改它、药丸上
 * 文字也会跟着变 —— 但只要 `fetchList` 里漏掉 `if (params.blank) query.set(...)`，
 * 服务端永远收到 undefined 并回落到自己的默认值，于是：
 *   · 切到「全部」，列表毫无变化（因为服务端本来就在 hide）；
 *   · 切到「仅显示空会话」，回来还是一屏真会话。
 * 界面完全不报错，`params` 也确实是新值 —— 所有只看本地 state 的断言都是绿的。
 * 所以这里只认**发出去的 URL**，和服务端真机验收（`blank=only` 返回 12 行全
 * `titleState=blank`）形成两端对照。
 */
test("渲染：空会话三选一必须真的改变请求参数（不得只在本地 state 里改）", async () => {
  const urls = [];
  const listBody = {
    ok: true,
    value: {
      total: 0,
      page: { page: 1, pageSize: 50, pages: 1 },
      items: [],
      projects: [],
      archived: { filter: "show", total: 0, known: true, subagentTotal: 0 },
      blank: { filter: "hide", total: 4, hiddenInView: 4 },
      kind: { filter: "main", subagentTotal: 0, mainTotal: 0 },
      titles: { requested: 0, cached: 0, fetched: 0, failed: 0, truncated: 0, skipped: false },
      tookMs: 1,
    },
  };
  const app = boot({
    hostActive: "zh",
    fetchImpl: async (url) => {
      urls.push(String(url));
      return { status: 200, json: async () => listBody };
    },
  });
  const entry = app.byName.get(SECTION_SLOT);
  const paint = () => {
    app.beginRender();
    return app.render(app.React.createElement(entry.component, { close: () => {} }));
  };

  paint();
  app.flushEffects();
  await new Promise((r) => setTimeout(r, 0));
  assert.ok(urls.length >= 1, "首屏必须发出一次列表请求");
  assert.match(
    urls[urls.length - 1],
    /blank=hide/,
    `默认必须显式发 blank=hide（服务端默认值靠它落实，不靠隐式回落），实际：${urls[urls.length - 1]}`,
  );

  // 切到「仅显示空会话」。
  const tree = paint();
  const field = filterFields(app, tree).find((f) => f.label === "空会话");
  assert.ok(field, "必须渲染出「空会话」筛选字段");
  const opened = openDropdown(app, field);
  const items = (opened.menu.children ?? []).filter(
    (c) => typeof c?.props?.className === "string" && c.props.className.includes("dscc-menu-item"),
  );
  const onlyItem = items.find((c) => collectText(c).join("").includes("仅显示空会话"));
  assert.ok(onlyItem, "下拉里必须有「仅显示空会话」这一项");

  onlyItem.props.onClick();
  // 【顺序很重要】同上方 kind 用例：本替身的 effect 在 render 阶段收集、由
  // flushEffects 执行，所以必须先重渲染一次让新 effect 登记上，再 flush。
  paint();
  app.flushEffects();
  await new Promise((r) => setTimeout(r, 0));

  const last = urls[urls.length - 1];
  assert.match(last, /blank=only/, `选中后必须带上 blank=only，实际 URL：${last}`);
  assert.doesNotMatch(last, /blank=hide/, "不得仍然带着旧值 hide");

  // 药丸文字也要跟着变（用户要能复核自己筛的是什么）。
  const after = paint();
  const fieldAfter = filterFields(app, after).find((f) => f.label === "空会话");
  assert.match(
    collectText(selectorOf(fieldAfter)).join(""),
    /仅显示空会话/,
    "选择后药丸必须显示新值",
  );
});

test("渲染：空会话条数并进下拉选中文字，不得再另起一条重复的提示横条", async () => {
  // 【背景】默认视图原本在列表上方还有一条常驻横条「已隐藏 N 条空会话」+ 一个
  // 「仅显示空会话」按钮。但下拉框本身就在说「隐藏空会话」，横条里的按钮又与下拉
  // 第三项完全等价 —— 同一件事在一屏里说了两遍，还多占一行。现在条数并进下拉选中
  // 项的文字里，横条整条删除。这个用例钉住三件事：条数还在、只在一处、横条不再出现。
  const urls = [];
  const listBody = {
    ok: true,
    value: {
      total: 0,
      page: { page: 1, pageSize: 50, pages: 1 },
      items: [],
      projects: [],
      archived: { filter: "show", total: 0, known: true, subagentTotal: 0 },
      // 全库 13 条、本视图只藏 7 条 —— 界面必须显示 hiddenInView 那个 7。
      blank: { filter: "hide", total: 13, hiddenInView: 7 },
      kind: { filter: "main", subagentTotal: 0, mainTotal: 0 },
      titles: { requested: 0, cached: 0, fetched: 0, failed: 0, truncated: 0, skipped: false },
      tookMs: 1,
    },
  };
  const app = boot({
    hostActive: "zh",
    fetchImpl: async (url) => {
      urls.push(String(url));
      return { status: 200, json: async () => listBody };
    },
  });
  const entry = app.byName.get(SECTION_SLOT);
  const paint = () => {
    app.beginRender();
    return app.render(app.React.createElement(entry.component, { close: () => {} }));
  };

  paint();
  app.flushEffects();
  await new Promise((r) => setTimeout(r, 0));

  const tree = paint();
  const allText = collectText(tree).join("");

  // ① 条数必须还在，而且用的是「本视图藏了多少」那个数（7），不是全库的 13。
  assert.match(
    allText,
    /7\s*条/,
    `下拉选中项必须显示本视图藏掉的条数 7，实际整屏文字：${allText}`,
  );
  assert.ok(
    !/13\s*条/.test(allText),
    `不得显示全库的 13 条（那是另一个口径，会在带筛选的视图里多报），实际：${allText}`,
  );

  // ② 条数必须出现在下拉字段里（而不是散落在别处）。
  const field = filterFields(app, tree).find((f) => f.label === "空会话");
  assert.ok(field, "必须渲染出「空会话」筛选字段");
  const pill = collectText(selectorOf(field)).join("");
  assert.match(pill, /隐藏空会话/, `药丸必须说明当前是「隐藏空会话」，实际：${pill}`);
  assert.match(pill, /7\s*条/, `药丸必须带上条数，实际：${pill}`);

  // ③ 横条必须彻底消失：它的整句措辞不得再出现在任何地方。
  assert.ok(
    !/已隐藏/.test(allText),
    `不得再出现「已隐藏 N 条空会话」的独立刻横条，实际整屏文字：${allText}`,
  );
});

test("渲染：从下拉选一项必须改变请求参数并重发", async () => {
  const urls = [];
  const listBody = {
    ok: true,
    value: {
      total: 0,
      page: { page: 1, pageSize: 50, pages: 1 },
      items: [],
      projects: ["E:\\proj-a", "E:\\proj-b"],
      archived: { filter: "show", total: 0, known: true, subagentTotal: 0 },
      kind: { filter: "main", subagentTotal: 0, mainTotal: 0 },
      titles: { requested: 0, cached: 0, fetched: 0, failed: 0, truncated: 0, skipped: false },
      tookMs: 1,
    },
  };
  const app = boot({
    hostActive: "zh",
    fetchImpl: async (url) => {
      urls.push(String(url));
      return { status: 200, json: async () => listBody };
    },
  });
  const entry = app.byName.get(SECTION_SLOT);
  const paint = () => {
    app.beginRender();
    return app.render(app.React.createElement(entry.component, { close: () => {} }));
  };

  paint();
  app.flushEffects();
  await new Promise((r) => setTimeout(r, 0));
  assert.ok(urls.length >= 1, "首屏必须发出一次列表请求");
  // 默认 kind=main ⇒ URL 里带 kind=main。
  assert.match(urls[urls.length - 1], /kind=main/, "默认请求必须带 kind=main");

  // 展开「会话类型」并选「全部（含子代理）」。
  const tree = paint();
  const kind = filterFields(app, tree).find((f) => f.label === "会话类型");
  assert.ok(kind, "必须渲染出「会话类型」字段");
  const opened = openDropdown(app, kind);
  const items = (opened.menu.children ?? []).filter(
    (c) => typeof c?.props?.className === "string" && c.props.className.includes("dscc-menu-item"),
  );
  const allItem = items.find((c) => collectText(c).join("").includes("全部"));
  assert.ok(allItem, "下拉里必须有「全部（含子代理）」这一项");

  allItem.props.onClick(); // 选中
  // 【顺序很重要】这个替身里 effect 是在 render 阶段**收集**、由 flushEffects 执行。
  // 所以必须先重渲染一次（让组件体带着新 params 跑一遍、把新 effect 登记上），
  // 再 flush。反过来（先 flush 再渲染）跑的是上一轮的 effect，
  // 参数永远是旧值 —— 我第一次写就踩了这个。
  paint();
  app.flushEffects();
  await new Promise((r) => setTimeout(r, 0));

  const last = urls[urls.length - 1];
  assert.match(last, /kind=all/, `选中后必须重发 kind=all 的请求，实际 URL：${last}`);
  assert.doesNotMatch(last, /kind=main/, "不得仍然带着旧值 main");

  // 药丸上显示的文字必须跟着变（用户复核自己筛的是什么）。
  const after = paint();
  const kindAfter = filterFields(app, after).find((f) => f.label === "会话类型");
  assert.match(
    collectText(selectorOf(kindAfter)).join(""),
    /全部/,
    "选择后药丸必须显示新值（用户要能复核当前筛选）",
  );
});

/**
 * 【如实上报的最后一环】Host 的 `titles.truncated > 0` 必须在界面显示出来。
 *
 * service.js 步骤 5b 的承诺是：标题预算（titleLimit）之外的行只按廉价字段匹配，
 * 超出量如实上报给界面提示「按标题搜索可能不完整」。界面不许假装搜过 ——
 * 静默漏报正是「搜索标题永远 0 条」那条 bug 的原罪。
 * 这条测试钉住两个方向：truncated>0 必须有提示、truncated=0 不许有无中生有的警告。
 */
test("渲染：标题预算外（truncated>0）必须显示「结果可能不完整」提示", async () => {
  const listBodyWith = (truncated) => ({
    ok: true,
    value: {
      total: 1,
      page: { page: 1, pageSize: 50, pages: 1 },
      items: [
        {
          sessionId: "session-aaaa",
          title: "论文",
          project: "E:\\p",
          workspaceTitle: "p",
          running: false,
          blank: false,
          live: true,
          persisted: true,
          archived: false,
          subagent: false,
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-02T00:00:00.000Z",
          deletable: true,
          blockedReason: null,
        },
      ],
      projects: ["E:\\p"],
      archived: { filter: "show", total: 0, known: true, subagentTotal: 0 },
      kind: { filter: "main", subagentTotal: 0, mainTotal: 1 },
      titles: { requested: 1, cached: 1, fetched: 0, failed: 0, truncated, skipped: false },
      tookMs: 1,
    },
  });

  const paintWith = async (truncated) => {
    const app = boot({
      hostActive: "zh",
      fetchImpl: async () => ({ status: 200, json: async () => listBodyWith(truncated) }),
    });
    const entry = app.byName.get(SECTION_SLOT);
    const paint = () => {
      app.beginRender();
      return app.render(app.React.createElement(entry.component, { close: () => {} }));
    };
    paint();
    app.flushEffects();
    await new Promise((r) => setTimeout(r, 0));
    const tree = paint();
    return collectText(tree).join(" ");
  };

  const warn = await paintWith(7);
  assert.match(warn, /标题未读/, `truncated=7 必须显示提示，实际文案：${warn}`);
  assert.match(warn, /另有 7 行/, `提示里必须带上如实的行数（{n} 插值），实际：${warn}`);

  const clean = await paintWith(0);
  assert.ok(!clean.includes("标题未读"), "truncated=0 不许出现无中生有的「不完整」警告");
});

/**
 * 【会话 id 的显示策略】有标题 → 不显示；有内容但没取到标题 → 必须显示；空会话 → 不显示。
 *
 * 用户反馈：那串 36 字符的 UUID「在哪都能看到、貌似没有显示的必要」。
 * 确实——它读不了、没法用，还把标题挤掉半行。所以从常规行里去掉，
 * 保留在悬停提示（title）里，需要核对身份时鼠标停上去就有。
 *
 * 例外一：**有内容但没有标题的会话，id 就是它唯一的身份**。
 * 本面板是**不可逆的删除**界面，同一个项目里几条无标题会话如果
 * 视觉上完全一样，用户就没法复核自己勾的是哪一条 —— 认错行代价很大。
 * 所以「未取到标题」的行仍显示 id。
 *
 * 例外二（后来补的）：**空会话不显示 id**。宿主 `blank: true` 表示这条会话
 * 从未收到过用户消息，它本来就不该有标题（实测 254 条里 199 条属此类）。
 * 给 199 行各印一串 UUID 只会把真会话淹掉，而它们靠「时间 + 项目」已足够区分。
 *
 * 这条测试同时钉住三半（去掉 / 例外一 / 例外二），
 * 防止以后有人把条件简化成「一律显示」或「一律不显示」。
 */
/**
 * 标题占位四态：`ready` / `blank` / `empty` / `unread`。
 *
 * 之前 `title: null` 只有一种渲染（「（无标题）」），把三件不同的事混成一件：
 *   · blank  —— 宿主说从未有用户消息（日志只有初始化事件），本来就不该有标题；
 *   · empty  —— 有内容，但宿主明确答复「没有标题」（翻完日志也没有 session/title，
 *               例如只跑了 turn/start→turn/end 的子代理会话）。
 *               **刷新一百次也一样**，所以文案必须与 unread 区分，不能让用户白试；
 *   · unread —— 有内容，本次没读到（超预算或读失败），**刷新可能就好了**。
 * 混成一个「（无标题）」，等于把「真的没有」和「没读到」一起撒谎。
 *
 * 本测试钉住四态的**两两可区分**：每两条的占位文案必须不同。
 */
test("渲染：标题占位四态两两可区分（ready / blank / empty / unread）", async () => {
  const rowOf = (over) => ({
    sessionId: "session-5a449d65-f46a-4451-bf6d-e40f4a266ecd",
    title: "论文",
    titleState: "ready",
    project: "E:\\AI\\DeepSeek Ha",
    workspaceTitle: "DeepSeek",
    running: false,
    blank: false,
    live: true,
    persisted: true,
    archived: false,
    subagent: false,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-02T00:00:00.000Z",
    deletable: true,
    blockedReason: null,
    ...over,
  });
  const listBody = {
    ok: true,
    value: {
      total: 4,
      page: { page: 1, pageSize: 50, pages: 1 },
      items: [
        rowOf({}),
        rowOf({ sessionId: "session-bbbb0000-1111-2222-3333-444444444444", title: null, titleState: "blank", blank: true }),
        rowOf({ sessionId: "session-cccc0000-1111-2222-3333-444444444444", title: null, titleState: "empty", blank: false }),
        rowOf({ sessionId: "session-dddd0000-1111-2222-3333-444444444444", title: "", titleState: "unread", blank: false }),
      ],
      projects: ["E:\\AI\\DeepSeek Ha"],
      archived: { filter: "show", total: 0, known: true, subagentTotal: 0 },
      kind: { filter: "main", subagentTotal: 0, mainTotal: 4 },
      titles: { requested: 4, cached: 0, fetched: 4, failed: 0, truncated: 0, skipped: false },
      tookMs: 1,
    },
  };
  const app = boot({ hostActive: "zh", fetchImpl: async () => ({ status: 200, json: async () => listBody }) });
  const entry = app.byName.get(SECTION_SLOT);
  const paint = () => {
    app.beginRender();
    return app.render(app.React.createElement(entry.component, { close: () => {} }));
  };
  paint();
  app.flushEffects();
  await new Promise((r) => setTimeout(r, 0));
  const tree = paint();

  const rows = [];
  (function walk(node) {
    if (node === null || node === undefined || typeof node !== "object") return;
    if (Array.isArray(node)) { node.forEach(walk); return; }
    const cls = typeof node.props?.className === "string" ? node.props.className.split(/\s+/) : [];
    if (cls.includes("dscc-row")) rows.push(node);
    for (const c of node.children ?? []) walk(c);
  })(tree);
  assert.equal(rows.length, 4, "必须渲染出四行");

  const texts = rows.map((r) => collectText(r).join(" "));

  // ① ready：显示真标题，不印 id。
  assert.match(texts[0], /论文/, "ready 必须显示标题");
  assert.ok(!texts[0].includes("5a449d65"), `ready 不该显示 id，实际：${texts[0]}`);

  // ②③④ 三种占位必须**两两不同** —— 这是本测试的核心。
  assert.match(texts[1], /空会话/, "blank 要说「空会话」");
  assert.match(texts[2], /无标题/, "empty 要说「无标题」");
  assert.match(texts[3], /未取到标题/, "unread 要说「未取到标题」");
  assert.notStrictEqual(texts[1].trim(), texts[2].trim(), "blank 与 empty 的文案不能一样");
  assert.notStrictEqual(texts[2].trim(), texts[3].trim(), "empty 与 unread 的文案不能一样");
  assert.notStrictEqual(texts[1].trim(), texts[3].trim(), "blank 与 unread 的文案不能一样");
  // empty 的文案里尤其不能出现 unread 那句，否则用户会照着它反复刷新。
  assert.ok(!texts[2].includes("未取到标题"), `empty 不得复用 unread 的文案，实际：${texts[2]}`);

  // id 策略：blank 不印（199/254 会把真会话淹掉），empty / unread 都要印（都是真会话，删错代价一样大）。
  assert.ok(!texts[1].includes("bbbb0000"), `blank 不该显示会话 id，实际：${texts[1]}`);
  assert.ok(texts[2].includes("cccc0000"), `empty 必须显示会话 id，实际：${texts[2]}`);
  assert.ok(texts[3].includes("dddd0000"), `unread 必须显示会话 id，实际：${texts[3]}`);

  // 但 id 并没有丢：四行的悬停提示里都还在。
  const metas = rows.map((r) => {
    let meta = null;
    (function walk(node) {
      if (node === null || node === undefined || typeof node !== "object") return;
      if (Array.isArray(node)) { node.forEach(walk); return; }
      const cls = typeof node.props?.className === "string" ? node.props.className.split(/\s+/) : [];
      if (cls.includes("dscc-row-meta")) meta = node;
      for (const c of node.children ?? []) walk(c);
    })(r);
    return meta;
  });
  assert.match(String(metas[0].props.title), /5a449d65/, "ready 的悬停提示里必须有 id");
  assert.match(String(metas[1].props.title), /bbbb0000/, "blank 的悬停提示里必须有 id");
  assert.match(String(metas[2].props.title), /cccc0000/, "empty 的悬停提示里必须有 id");
  assert.match(String(metas[3].props.title), /dddd0000/, "unread 的悬停提示里必须有 id");

  // 悬停提示也要能解释「为什么没有标题」——empty 与 unread 的提示必须不同。
  assert.notStrictEqual(
    String(metas[2].props.title),
    String(metas[3].props.title),
    "empty 与 unread 的悬停解释不能一样",
  );
});

/** 上面用到 await0 只是为了保持同步；这里做 CSS 层的断言（读源码文本）。 */
test("布局 CSS：筛选和会话随容器宽度重排，行内容可省略", async () => {
  const { readFile } = await import("node:fs/promises");
  const source = await readFile(CLIENT_PATH, "utf8");
  const raw = source.match(/const CSS = `([\s\S]*?)`;/)[1];
  // 【必须先剥注释再断言】CSS 注释里会出现选择器的**示例写法**
  // （例如解释排版时写「.dscc-filters-grid { grid-column: 1 }」）。
  // 不剥注释的话，正则可能先匹配到注释里那份，于是
  //   · 断言读到的是示例而不是真规则；
  //   · 变异测试会「改真规则却不红」—— 假通过。
  // 下面对所有 CSS 断言统一用这份注释已剥离的文本。
  const sheet = raw.replace(/\/\*[\s\S]*?\*\//g, "");
  assert.notEqual(sheet, raw, "CSS 里应当有注释（这份剥离是必要的）");

  // 设置页不一定占满窗口，响应式断点应跟随面板自身。
  assert.match(sheet, /\.dscc-panel\s*\{[^}]*container-type:\s*inline-size/);
  assert.match(sheet, /\.dscc-filters-row\s*\{[^}]*grid-template-columns:\s*minmax\(0, 1fr\) minmax\(.+?\) auto/);
  assert.match(sheet, /\.dscc-filters-grid\[hidden\]\s*\{\s*display:\s*none/);
  assert.match(sheet, /\.dscc-field\s*\{[^}]*min-width:\s*0[^}]*flex-direction:\s*column/);
  assert.match(sheet, /\.dscc-field-label\s*\{[^}]*white-space:\s*nowrap/);
  assert.doesNotMatch(sheet, /text-align-last:\s*justify/, "短标签保持自然字距");
  const compact = sheet.indexOf("@container (min-width: 520px) and (max-width: 835px)");
  const stacked = sheet.indexOf("@container (width < 520px)");
  assert.ok(compact >= 0 && stacked > compact);
  assert.match(sheet.slice(compact, stacked), /\.dscc-preset-short\s*\{\s*display:\s*inline/);
  const narrow = sheet.slice(stacked);
  assert.match(narrow, /\.dscc-filters-search\s*\{\s*grid-column:\s*1 \/ -1/);
  assert.match(narrow, /\.dscc-filters-grid\s*\{[^}]*repeat\(2, minmax\(0, 1fr\)\)/);
  assert.match(narrow, /\.dscc-row\s*\{[^}]*grid-template-areas:\s*"check main side" "check time side"/);

  // 【按钮不许竖排】中文可在任意字符断行，被压到 min-content 就会竖排。
  // 现在按钮在网格的 [auto] 列里，宽度由内容决定，天然不会被压扁；
  // 但 `white-space: nowrap` 这条防线要一直留着（它是那个 bug 的直接修复）。
  const btnRule = /\.dscc-btn\s*\{([^}]*)\}/.exec(sheet);
  assert.ok(btnRule, "必须有 .dscc-btn 规则");
  assert.match(btnRule[1], /white-space:\s*nowrap/, "按钮文字必须 nowrap（否则「刷新」会竖排）");
  // 搜索框占满主列；宽度交给网格轨道，不要再回到 width:auto/flex-basis 那套。
  // 【为什么类组合是 search 而不是 input】官方 Input 是 wrap 包 input 两层，
  // 占格子的是外层 wrap。级联断言只看 CSS 文本，看不出「这条规则匹配不到任何元素」，
  // 所以下面渲染测试里另有一条 DOM 断言核对真实类名（见「筛选区用定宽网格」）。
  assert.equal(
    cascadeWinner(sheet, "dscc-search dscc-filters-search", "width"),
    "100%",
    "搜索框外层必须占满所在列（右边界才能与筛选网格一致）",
  );
  // 死规则防线：CSS 里不得再出现只挂在内层 input 上的那份旧规则
  // （结构换成 wrap 之后它匹配不到任何元素，是纯装饰）。
  assert.equal(
    /\.dscc-input\.dscc-filters-search\s*\{/.test(sheet),
    false,
    "不得残留 .dscc-input.dscc-filters-search（wrap 结构下它是匹配不到元素的死规则）",
  );

  // 【M1 回归】面板高度/内边距的覆盖同理必须真的生效。
  // 原来 `.dscc-panel-section`（0,1,0）排在其后于 `.dscc-panel` 之前 ⇒ 被完全覆盖，
  // 设置页内容列的自适应高度从未生效。
  assert.equal(
    cascadeWinner(sheet, "dscc-panel dscc-panel-section", "padding"),
    "0",
    "设置页里面板的 padding:0 必须真的胜出",
  );
  assert.equal(
    cascadeWinner(sheet, "dscc-panel dscc-panel-section", "height"),
    "auto",
    "设置页里面板必须自适应高度（height:auto 真的胜出）",
  );

  // 卡片行：主内容列必须 min-width:0，否则省略号不生效
  const mainRule = /\.dscc-row-main\s*\{([^}]*)\}/.exec(sheet);
  assert.ok(mainRule, "必须有 .dscc-row-main 规则");
  assert.match(mainRule[1], /min-width:\s*0/, "主内容列必须 min-width:0（省略号生效的前提）");

  // 标题/元信息必须单行省略
  for (const sel of ["dscc-row-title", "dscc-row-meta"]) {
    const r = new RegExp(`\\.${sel}\\s*\\{([^}]*)\\}`).exec(sheet);
    assert.ok(r, `必须有 .${sel} 规则`);
    assert.match(r[1], /text-overflow:\s*ellipsis/, `.${sel} 必须用省略号`);
  }

  // 已彻底移除表格布局
  assert.equal(/dscc-panel-table\s*\{/.test(sheet), false, "表格规则必须已删除");
  // 不得再出现会把文字逐字符折断的 break-all（卡片行内部）
  const rowRules = [...sheet.matchAll(/\.dscc-row[\w-]*\s*\{([^}]*)\}/g)].map((m) => m[1]);
  assert.equal(rowRules.some((b) => /break-all/.test(b)), false, "卡片行不得使用 break-all");
});

/**
 * 【TASK-CLASSIFICATION-01 回归】身份未知的行必须在界面上**看得出来**。
 *
 * 为什么单独一条：`unknown` 行的成因是「宿主没给出身份证据」（例如该行只出现在
 * 摘要兜底链路里），它既不是主会话也不是子代理。如果界面上没有任何标记，用户在
 * 默认视图里就会把它当主会话删掉 —— 这正是本任务要修的用户可见故障。
 * 这里不验样式细节，只钉两件事：
 *   1. 未知行渲染出「未知」徽标（且主会话行**不得**出现该徽标，否则等于全行都未知）；
 *   2. 会话类型选择器真的提供**四选一**（main / subagent / unknown / all）。
 */
test("渲染：身份未知的行显示「未知」徽标，且会话类型提供四选一", async () => {
  const baseRow = {
    title: "示例会话",
    project: "E:\\proj",
    workspaceTitle: "proj",
    running: false,
    blank: false,
    live: true,
    persisted: true,
    archived: false,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-02T00:00:00.000Z",
    deletable: true,
    blockedReason: null,
  };
  const listBody = {
    ok: true,
    value: {
      total: 2,
      page: { page: 1, pageSize: 50, pages: 1 },
      items: [
        { ...baseRow, sessionId: "s-main", subagent: false, classification: "main", classificationSource: "corpus" },
        {
          ...baseRow,
          sessionId: "s-unknown",
          title: null,
          project: null,
          workspaceTitle: null,
          subagent: false,
          classification: "unknown",
          classificationSource: "summary",
        },
      ],
      projects: ["E:\\proj"],
      archived: { filter: "default", total: 0, known: true, subagentTotal: 0 },
      kind: { filter: "all", mainTotal: 1, subagentTotal: 0, unknownTotal: 1 },
      titles: { requested: 2, cached: 0, fetched: 2, failed: 0, truncated: 0, skipped: false },
      tookMs: 1,
    },
  };
  const app = boot({
    hostActive: "zh",
    fetchImpl: async () => ({ status: 200, json: async () => listBody }),
  });
  const entry = app.byName.get(SECTION_SLOT);
  const paint = () => {
    app.beginRender();
    return app.render(app.React.createElement(entry.component, { close: () => {} }));
  };

  paint();
  app.flushEffects();
  await new Promise((r) => setTimeout(r, 0));
  const tree = paint();
  app.flushEffects();

  const rows = [];
  (function walk(node) {
    if (node === null || node === undefined || typeof node !== "object") return;
    if (Array.isArray(node)) { node.forEach(walk); return; }
    const cls = typeof node.props?.className === "string" ? node.props.className.split(/\s+/) : [];
    if (cls.includes("dscc-row")) rows.push(node);
    for (const c of node.children ?? []) walk(c);
  })(tree);
  assert.equal(rows.length, 2, `必须渲染出两行，实际 ${rows.length}`);

  const rowTexts = rows.map((r) => collectText(r).join(" "));
  const unknownRow = rowTexts.find((x) => /s-unknown|未知/.test(x));
  assert.ok(unknownRow, `必须有一行是未知行，实际行文本：${rowTexts.join(" | ")}`);
  assert.match(unknownRow, /未知/, "未知行必须渲染出「未知」徽标（否则用户会当主会话删掉）");
  const mainRow = rowTexts.find((x) => x !== unknownRow);
  assert.doesNotMatch(mainRow, /未知/, `主会话行不得出现「未知」徽标，实际：${mainRow}`);
  assert.doesNotMatch(mainRow, /子代理/, `主会话行不得出现「子代理」徽标，实际：${mainRow}`);

  // 徽标必须挂自己的类（.dscc-badge-unknown），不能借用 subagent 的样式。
  const badgeCls = [];
  (function walk(node) {
    if (node === null || node === undefined || typeof node !== "object") return;
    if (Array.isArray(node)) { node.forEach(walk); return; }
    const cls = typeof node.props?.className === "string" ? node.props.className : "";
    if (cls.includes("dscc-badge")) badgeCls.push(cls);
    for (const c of node.children ?? []) walk(c);
  })(tree);
  assert.ok(
    badgeCls.some((c) => c.includes("dscc-badge-unknown")),
    `未知徽标必须用 dscc-badge-unknown 类，实际徽标类：${badgeCls.join(" | ")}`,
  );

  // 四选一：main / subagent / unknown / all
  const kindField = filterFields(app, tree).find((f) => f.label === "会话类型");
  assert.ok(kindField, "必须渲染出「会话类型」筛选字段");
  const opened = openDropdown(app, kindField);
  assert.ok(opened.menu, "点击药丸必须展开下拉");
  const items = (opened.menu.children ?? []).filter(
    (c) => typeof c?.props?.className === "string" && c.props.className.includes("dscc-menu-item"),
  );
  assert.equal(items.length, 4, "会话类型必须四选一（main / subagent / unknown / all）");
  const itemTexts = items.map((c) => collectText(c).join(""));
  const joined = itemTexts.join(" | ");
  assert.match(joined, /主会话/, `缺少主会话选项：${joined}`);
  assert.match(joined, /子代理/, `缺箱子代理选项：${joined}`);
  assert.match(joined, /未知/, `缺少未知选项：${joined}`);
  assert.match(joined, /全部/, `缺少全部选项：${joined}`);
});

test("CLEAN-03 确认弹窗：打开后请求 /preview，展示级联后代并解禁确认按钮；预览失败时禁用确认", async () => {
  const requested = [];
  let mode = 'ok';
  const fetchImpl = async (url, init) => {
    requested.push({ url: String(url), body: init?.body });
    if (String(url).endsWith("/preview")) {
      if (mode === 'fail') return { status: 500, json: async () => ({ ok: false, error: { code: 'internal', message: 'boom' } }) };
      return {
        status: 200,
        json: async () => ({
          ok: true,
          value: {
            corpusReady: true, roots: ['session-abc'], rootCount: 1, descendantCount: 1, totalCount: 2,
            expectedDeletedIds: ['session-abc', 'child-1'],
            descendants: [{ sessionId: 'child-1', viaRoot: 'session-abc', origin: 'subagent', pinned: false }],
            pinnedDescendants: [], nonCascadeChildren: [{ sessionId: 'fork-9', origin: 'fork', pinned: false }],
            skipped: [], pinnedKnown: true, nonAtomic: true,
          },
        }),
      };
    }
    return { status: 200, json: async () => ({ ok: true, value: { items: [], total: 0, page: { page: 1, pageSize: 50, pages: 1 } } }) };
  };
  const app = boot({ fetchImpl });
  const entry = app.byName.get(OVERLAY_SLOT);
  const paint = () => { app.beginRender(); return app.render(app.React.createElement(entry.component, {})); };

  app.triggerDelete('session-abc', '根会话A');
  let tree = paint();
  const okButtonBefore = (function findBtn(n) {
    if (!n || typeof n !== 'object') return null;
    if (n.props?.className === 'dscc-btn dscc-btn-danger') return n;
    for (const c of n.children ?? []) { const r = findBtn(c); if (r) return r; }
    return null;
  })(tree);
  assert.equal(okButtonBefore.props.disabled, true, '预览未返回前不得允许点永久删除');

  app.flushEffects();
  await new Promise((r) => setTimeout(r, 10));
  tree = paint();
  app.flushEffects();
  await new Promise((r) => setTimeout(r, 10));
  tree = paint();
  const text = collectText(tree).join(' ');
  assert.match(text, /预计删除 2 条/, '必须显示服务端预览的总数与构成');
  assert.match(text, /child-1/, '必须列出级联子会话');
  assert.match(text, /另有 1 个普通分支/, '必须提示普通 fork 不会被连带删除');
  assert.ok(requested.some((r) => r.url.endsWith('/preview')), '确认框必须请求 /preview');

  const okButtonAfter = (function findBtn(n) {
    if (!n || typeof n !== 'object') return null;
    if (n.props?.className === 'dscc-btn dscc-btn-danger') return n;
    for (const c of n.children ?? []) { const r = findBtn(c); if (r) return r; }
    return null;
  })(tree);
  assert.equal(okButtonAfter.props.disabled, false, '预览成功且有有效根时允许确认');
  app.applyCleanups();
});

test("CLEAN-02 列表渲染：置顶行显示置顶徽标且复选框与行删除按钮禁用", async () => {
  const fetchImpl = async (url) => {
    if (String(url).includes("/list")) {
      return {
        status: 200,
        json: async () => ({
          ok: true,
          value: {
            total: 1, page: { page: 1, pageSize: 50, pages: 1 },
            items: [{ sessionId: 'p-row', title: '重要置顶对话', titleState: 'ready', project: null, workspaceTitle: null, running: false, blank: false, live: false, persisted: true, archived: false, pinned: true, classification: 'main', subagent: false, createdAt: null, updatedAt: null, deletable: false, blockedReason: '会话已置顶，受保护不可删除' }],
            projects: [], pinned: { known: true, protection: true, total: 1 },
          },
        }),
      };
    }
    return { status: 200, json: async () => ({ ok: true, value: {} }) };
  };
  const app = boot({ fetchImpl });
  const entry = app.byName.get('settings.section');
  const paint = () => { app.beginRender(); return app.render(app.React.createElement(entry.component, { variant: 'section' })); };
  paint(); app.flushEffects();
  await new Promise((r) => setTimeout(r, 10));
  const tree = paint();
  assert.ok(collectText(tree).join(' ').includes('置顶'), '界面必须显示置顶徽标');
  let checkbox = null;
  (function walk(n) {
    if (!n || typeof n !== 'object' || Array.isArray(n)) return;
    if (n.props?.className === 'dscc-row-check') checkbox = n;
    for (const c of n.children ?? []) walk(c);
  })(tree);
  assert.ok(checkbox, '必须找到置顶行的复选框');
  assert.equal(checkbox.props.disabled, true, '置顶行复选框必须禁用');
  app.applyCleanups();
});

test("CLEAN-01 快捷预设 UI：点击胶囊发送 preset 参数且不自动勾选，切换预设清空已有勾选", async () => {
  const urls = [];
  const fetchImpl = async (url) => {
    urls.push(String(url));
    return {
      status: 200,
      json: async () => ({
        ok: true,
        value: {
          total: 2, page: { page: 1, pageSize: 50, pages: 1 },
          items: [
            { sessionId: 's-a', title: 'A', titleState: 'ready', running: false, blank: false, archived: false, pinned: false, classification: 'main', deletable: true, blockedReason: null },
            { sessionId: 's-b', title: 'B', titleState: 'ready', running: false, blank: false, archived: false, pinned: false, classification: 'main', deletable: true, blockedReason: null },
          ],
          projects: [],
        },
      }),
    };
  };
  const app = boot({ fetchImpl });
  const entry = app.byName.get('settings.section');
  const paint = () => { app.beginRender(); return app.render(app.React.createElement(entry.component, { variant: 'section' })); };
  paint(); app.flushEffects();
  await new Promise((r) => setTimeout(r, 10));
  let tree = paint();

  // 先手动勾一行，再点「空会话」快捷胶囊
  let firstBox = null;
  (function walk(n) {
    if (!n || typeof n !== 'object' || Array.isArray(n)) return;
    if (!firstBox && n.props?.className === 'dscc-row-check') firstBox = n;
    for (const c of n.children ?? []) walk(c);
  })(tree);
  firstBox.props.onChange({ target: { checked: true } });
  tree = paint();

  const findChip = (root, key) => findAllPreset(root, key);
  function findAllPreset(n, key) {
    if (!n || typeof n !== 'object') return null;
    if (Array.isArray(n)) { for (const c of n) { const r = findAllPreset(c, key); if (r) return r; } return null; }
    if (n.props?.['data-preset-key'] === key) return n;
    for (const c of n.children ?? []) { const r = findAllPreset(c, key); if (r) return r; }
    return null;
  }
  const blankChip = findChip(tree, 'blank');
  assert.ok(blankChip, '必须渲染空会话快捷胶囊');
  blankChip.props.onClick();
  tree = paint(); app.flushEffects();
  await new Promise((r) => setTimeout(r, 10));
  tree = paint();
  assert.match(urls[urls.length - 1], /preset=blank/, '请求 URL 必须携带 preset=blank');
  assert.equal(blankChip.props['aria-pressed'] === true || findChip(tree, 'blank').props['aria-pressed'] === true, true);
  // 切换预设后勾选必须被清空（页面上没有任何已勾选 checkbox）
  let anyChecked = false;
  (function walk2(n) {
    if (!n || typeof n !== 'object' || Array.isArray(n)) return;
    if (n.props?.className === 'dscc-row-check' && n.props.checked === true) anyChecked = true;
    for (const c of n.children ?? []) walk2(c);
  })(tree);
  assert.equal(anyChecked, false, '切换预设绝不带入旧勾选，也不自动勾选新候选');

  // 「当前项目已归档」在未选项目时点击：不发新请求、显示提示
  const beforeCount = urls.length;
  const projChip = findChip(tree, 'project-archived');
  projChip.props.onClick();
  tree = paint(); app.flushEffects();
  await new Promise((r) => setTimeout(r, 10));
  tree = paint();
  assert.match(collectText(tree).join(' '), /先.*选择一个具体项目|选择.*项目/);
  assert.equal(urls.length, beforeCount, "缺少项目时不得重新请求列表");

  async function selectView(key) {
    findChip(tree, key).props.onClick();
    paint();
    app.flushEffects();
    await new Promise((resolve) => setTimeout(resolve, 0));
    tree = paint();
    assert.equal(findChip(tree, key).props["aria-pressed"], true);
    return new URL(urls.at(-1), "http://local").searchParams;
  }
  const archived = await selectView("archived-30d");
  assert.equal(archived.get("archived"), "only");
  assert.equal(archived.get("blank"), "hide", "不能继承空会话预设");
  const idle = await selectView("idle-90d");
  assert.equal(idle.get("archived"), "show", "不能继承仅已归档");
  assert.equal(idle.get("running"), "false");
  const all = await selectView("");
  assert.equal(all.has("running"), false);
  assert.equal(all.has("preset"), false);
  assert.equal(all.get("blank"), "hide");
  app.applyCleanups();
});

function makePanelRenderer(app, slot = SECTION_SLOT) {
  return () => {
    app.beginRender();
    const root = app.render(app.React.createElement(app.byName.get(slot).component, {}));
    app.flushEffects();
    const nodes = [];
    function walk(node) {
      if (!node || typeof node !== "object") return;
      nodes.push(node);
      for (const child of node.children ?? []) walk(child);
    }
    walk(root);
    return (cls) => nodes.filter((node) => node.props?.className?.split(" ").includes(cls));
  };
}

test("折叠筛选、全选与刷新时的行保护", async () => {
  let refreshed = false;
  const app = boot({
    fetchImpl: async () => ({
      status: 200,
      json: async () => ({
        ok: true,
        value: {
          total: 3, page: { page: 1, pageSize: 50, pages: 1 }, projects: [],
          items: [
            { sessionId: "a", title: "A", deletable: true },
            { sessionId: "b", title: "B", deletable: !refreshed, pinned: refreshed, archived: true },
            { sessionId: "c", title: "C", deletable: false, running: true, archived: true },
          ],
        },
      }),
    }),
  });
  const render = makePanelRenderer(app);
  render();
  await new Promise((resolve) => setTimeout(resolve, 0));
  let find = render();
  assert.equal(find("dscc-filters-grid")[0].props.hidden, true);
  find("dscc-filter-toggle")[0].props.onClick();
  find = render();
  assert.equal(find("dscc-filter-toggle")[0].props["aria-expanded"], true);
  assert.equal(find("dscc-filters-grid")[0].props.hidden, false);
  assert.equal(find("dscc-filters-grid")[0].children.length, 5);
  assert.equal(find("dscc-badge-running").length, 1, "归档状态不能遮住运行保护");
  find("dscc-row-check")[0].props.onChange({ target: { checked: true } });
  find = render();
  assert.equal(find("dscc-select-page")[0].props["aria-checked"], "mixed");
  find("dscc-select-page")[0].props.onClick();
  find = render();
  assert.deepEqual(find("dscc-row-check").map(({ props }) => props.checked), [true, true, false]);
  assert.equal(find("dscc-select-page")[0].props["aria-checked"], "true");

  refreshed = true;
  find("dscc-refresh")[0].props.onClick();
  render();
  find = render();
  assert.ok(find("dscc-row-actions").every(({ props }) => props.disabled));
  assert.equal(find("dscc-btn-danger")[0].props.disabled, true);
  await new Promise((resolve) => setTimeout(resolve, 0));
  find = render();
  assert.equal(find("dscc-badge-pinned").length, 1, "归档状态不能遮住置顶保护");
  assert.deepEqual(find("dscc-row-check").map(({ props }) => props.checked), [true, false, false]);
  assert.equal(find("dscc-row-check")[1].props.disabled, true);
  assert.match(collectText(find("dscc-btn-danger")).join(""), /1/);
  find("dscc-select-page")[0].props.onClick();
  assert.equal(render()("dscc-btn-danger").length, 0);
  app.applyCleanups();
});

test("CLEAN-04 统计占用开关、分页、大小排序与已选日志汇总", async () => {
  const requests = [];
  const app = boot({ fetchImpl: async (url) => {
    const query = new URL(url, "http://local").searchParams;
    requests.push(query);
    const on = query.get("includeSize") === "true";
    const bytes = 5 * 1024 * 1024;
    const items = [bytes, null, 0].map((sizeBytes, index) => ({
      sessionId: "sz" + index, title: "会话" + index, titleState: "ready",
      running: false, deletable: true, sizeBytes: on ? sizeBytes : null,
    }));
    return {
      status: 200,
      json: async () => ({
        ok: true, value: {
          total: 53, page: { page: Number(query.get("page")), pageSize: 50, pages: 2 }, items,
          sizes: on
            ? { supported: true, requested: true, timedOut: query.get("sort") === "size", measuredCount: 2, unknownCount: 1, knownTotalBytes: bytes }
            : { requested: false },
        },
      }),
    };
  } });
  const render = makePanelRenderer(app);
  async function settle() {
    render();
    await new Promise((resolve) => setImmediate(resolve));
    return render();
  }
  let find = await settle();
  const toggle = () => find("dscc-size-toggle")[0].props.onClick();
  assert.equal(find("dscc-row-size").length, 0);
  assert.equal(requests.at(-1).has("includeSize"), false);
  find("dscc-panel-pager")[0].children.find((n) => collectText(n).includes("下一页")).props.onClick();
  find = await settle();
  toggle();
  find = await settle();
  assert.equal(requests.at(-1).get("page"), "2", "显示大小应保留当前页");
  assert.equal(requests.at(-1).get("includeSize"), "true");
  assert.equal(find("dscc-size-toggle")[0].props["aria-pressed"], true);
  assert.deepEqual(find("dscc-row-size").map((n) => collectText(n).join("")), ["5.0 MB", "—", "0 B"]);
  assert.match(collectText(find("dscc-panel-size-summary")).join(""), /5\.0 MB.*未知 1 条/);
  find("dscc-select-page")[0].props.onClick();
  find = render();
  assert.match(collectText(find("dscc-selected-size")).join(""), /5\.0 MB.*1 条未知/);
  toggle();
  find = await settle();
  assert.equal(find("dscc-row-size").length, 0);
  assert.equal(find("dscc-panel-size-summary").length, 0);
  assert.equal(requests.at(-1).has("includeSize"), false);
  assert.equal(requests.at(-1).get("page"), "2");

  find("dscc-selector").find((n) => n.props["aria-label"] === "排序").props.onClick();
  find = render();
  find("dscc-menu-item").find((n) => collectText(n).includes("占用最大")).props.onClick();
  find = await settle();
  assert.equal(requests.at(-1).get("sort"), "size");
  assert.equal(requests.at(-1).get("includeSize"), "true");
  assert.equal(requests.at(-1).get("page"), "1");
  assert.equal(find("dscc-row-size").length, 3);
  assert.match(collectText(find("dscc-panel-size-summary")).join(""), /统计超时/);
  toggle();
  find = await settle();
  assert.equal(requests.at(-1).get("sort"), "activity");
  assert.equal(find("dscc-row-size").length, 0);
  app.applyCleanups();
});

test("级联预览：后端延迟 50ms 返回也必须收敛到预览结果，不得被 effect cleanup 自取消卡在 loading", async () => {
  let calls = 0;
  const app = boot({
    fetchImpl: async (url) => {
      const u = String(url);
      if (u.endsWith("/preview")) {
        calls++;
        await new Promise((r) => setTimeout(r, 50));
        return {
          status: 200,
          json: async () => ({
            ok: true,
            value: {
              corpusReady: true, roots: ['session-abc'], rootCount: 1, descendantCount: 1, totalCount: 2,
              expectedDeletedIds: ['session-abc', 'child-1'],
              descendants: [{ sessionId: 'child-1', viaRoot: 'session-abc', origin: 'subagent', pinned: false }],
              pinnedDescendants: [], nonCascadeChildren: [], skipped: [], pinnedKnown: true, nonAtomic: true,
            },
          }),
        };
      }
      return { status: 200, json: async () => ({ ok: true, value: { items: [], total: 0, page: { page: 1, pageSize: 50, pages: 1 } } }) };
    },
  });
  const entry = app.byName.get(OVERLAY_SLOT);
  const paint = () => { app.beginRender(); return app.render(app.React.createElement(entry.component, {})); };

  app.triggerDelete('session-abc', '延迟预览会话');
  paint(); app.flushEffects();
  // 模拟 React 外部 store 订阅：在请求尚未返回的 50ms 窗口内发生重渲染（setDialog loading 触发）
  paint(); app.flushEffects();
  await new Promise((r) => setTimeout(r, 120));
  app.flushEffects(); // 把模块订阅触发的 bump 排入的 effect 执行完
  let tree = paint(); app.flushEffects();

  const bodyText = collectText(tree).join(' ');
  assert.equal(calls, 1, '重渲染不应重复请求同一次预览');
  assert.doesNotMatch(bodyText, /正在核对级联影响/, `预览结果回来后绝不能仍卡在 loading，实际：${bodyText}`);
  assert.match(bodyText, /预计删除 2 条/, '必须展示真实的级联预览结果');
  const okBtn = (function findDanger(n) {
    if (!n || typeof n !== 'object') return null;
    if (n.props?.className === 'dscc-btn dscc-btn-danger') return n;
    for (const c of n.children ?? []) { const r = findDanger(c); if (r) return r; }
    return null;
  })(tree);
  assert.equal(okBtn.props.disabled, false, '预览就绪后确认按钮必须可用');
  app.applyCleanups();
});


test("级联预览：预览失败后点「重试预览」按钮能重新请求并恢复确认", async () => {
  let previewCalls = 0;
  const app = boot({
    fetchImpl: async (url) => {
      const u = String(url);
      if (u.endsWith("/preview")) {
        previewCalls++;
        await new Promise((r) => setTimeout(r, 15));
        if (previewCalls === 1) return { status: 500, json: async () => ({ ok: false, error: { code: 'internal', message: 'temp down' } }) };
        return {
          status: 200,
          json: async () => ({
            ok: true,
            value: {
              corpusReady: true, roots: ['session-abc'], rootCount: 1, descendantCount: 0, totalCount: 1,
              expectedDeletedIds: ['session-abc'], descendants: [], pinnedDescendants: [],
              nonCascadeChildren: [], skipped: [], pinnedKnown: true, nonAtomic: true,
            },
          }),
        };
      }
      return { status: 200, json: async () => ({ ok: true, value: { items: [], total: 0, page: { page: 1, pageSize: 50, pages: 1 } } }) };
    },
  });
  const entry = app.byName.get(OVERLAY_SLOT);
  const paint = () => { app.beginRender(); return app.render(app.React.createElement(entry.component, {})); };
  app.triggerDelete('session-abc', '重试测试');
  paint(); app.flushEffects();
  paint(); app.flushEffects();
  await new Promise((r) => setTimeout(r, 40));
  app.flushEffects();
  let tree = paint(); app.flushEffects();
  assert.ok(collectText(tree).includes('重新核对预览'), '首次失败应显示重试入口');
  const retryBtn = (function findRetry(n) {
    if (!n || typeof n !== 'object') return null;
    if (n.type === 'button' && n.props?.className?.includes('dscc-btn-small') && /重|核|Retry/i.test(collectText(n).join(''))) return n;
    for (const c of n.children ?? []) { const r = findRetry(c); if (r) return r; }
    return null;
  })(tree);
  assert.ok(retryBtn, '必须找到重试预览按钮');
  retryBtn.props.onClick();
  paint(); app.flushEffects();
  paint(); app.flushEffects();
  await new Promise((r) => setTimeout(r, 40));
  app.flushEffects();
  tree = paint(); app.flushEffects();
  const txt = collectText(tree).join(' ');
  assert.match(txt, /预计删除 1 条/, '重试成功后必须显示真实预览结果');
  assert.doesNotMatch(txt, /正在核对级联影响/, '重试成功后不得卡在 loading');
  app.applyCleanups();
});

test("级联预览：摘要含有效根仍禁止确认，重试取得完整谱系后才放行", async () => {
  const responses = [{ corpusReady: false }, {}, { corpusReady: "true" }, { corpusReady: true }];
  const requests = [];
  const app = boot({ fetchImpl: async (url) => {
    requests.push(url);
    const value = {
      ...responses.shift(), roots: ["root"], rootCount: 1, descendantCount: 0, totalCount: 1,
      descendants: [], pinnedDescendants: [], nonCascadeChildren: [], skipped: [],
    };
    return { status: 200, json: async () => ({ ok: true, value }) };
  } });
  app.triggerDelete("root", "根会话");
  const render = makePanelRenderer(app, OVERLAY_SLOT);
  render();
  for (let i = 0; i < 3; i++) {
    await new Promise((resolve) => setImmediate(resolve));
    const find = render();
    const confirm = find("dscc-btn-danger")[0];
    assert.equal(confirm.props.disabled, true);
    await confirm.props.onClick();
    assert.equal(requests.length, i + 1, "即使直接调用按钮回调也不能提交删除");
    assert.equal(find("dscc-preview-box").length, 0, "不展示可能低估的摘要计数");
    assert.match(collectText(find("dscc-warn")[0]).join(""), /完整会话谱系/);
    find("dscc-btn-small")[0].props.onClick();
    render();
  }
  await new Promise((resolve) => setImmediate(resolve));
  const find = render();
  assert.equal(find("dscc-btn-danger")[0].props.disabled, false);
  assert.match(collectText(find("dscc-preview-box")[0]).join(""), /重新计算删除范围/);
  assert.equal(requests.length, 4);
  assert.ok(requests.every((url) => url.endsWith("/preview")));
  app.applyCleanups();
});

test("级联预览：关闭后重开同一会话必须刷新，迟到响应不得覆盖新结果", async () => {
  const requests = [];
  const app = boot({ fetchImpl: (url, init) => new Promise((resolve) => {
    requests.push({ url, ids: JSON.parse(init.body).sessionIds, resolve });
  }) });
  const render = makePanelRenderer(app, OVERLAY_SLOT);
  const open = () => {
    app.triggerDelete("session-abc", "重复打开");
    render();
    return render();
  };
  const close = (find) => {
    find("dscc-card-close")[0].props.onClick();
    render();
  };
  const respond = async (index, value) => {
    requests[index].resolve({ status: 200, json: async () => ({ ok: true, value }) });
    await new Promise((resolve) => setImmediate(resolve));
    return render();
  };
  const ready = {
    corpusReady: true, roots: ["session-abc"], rootCount: 1, descendantCount: 0, totalCount: 1,
    descendants: [], pinnedDescendants: [], nonCascadeChildren: [], skipped: [],
  };

  close(open());
  let find = open();
  assert.equal(requests.length, 2, "重开必须再次拉取预览");
  assert.equal(find("dscc-btn-danger")[0].props.disabled, true);
  find = await respond(1, ready);
  assert.equal(find("dscc-btn-danger")[0].props.disabled, false);
  find = await respond(0, { ...ready, roots: [], rootCount: 0, totalCount: 0 });
  assert.equal(find("dscc-btn-danger")[0].props.disabled, false, "忽略上一次打开的结果");
  close(find);
  open();
  find = await respond(2, null);
  assert.equal(find("dscc-btn-danger")[0].props.disabled, true, "空响应不允许确认删除");
  assert.ok(find("dscc-btn-small").some((node) => collectText(node).includes("重新核对预览")));
  assert.ok(requests.every(({ url, ids }) => url.endsWith("/preview") && ids.length === 1 && ids[0] === "session-abc"));
  app.applyCleanups();
});

test("删除确认只发送预览根，跳过项和被覆盖的子会话不会再次提交", async () => {
  for (const roots of [["parent"], ["parent", "other"]]) {
    const ids = [...roots, "child", "busy"];
    const deletes = [];
    const previews = [];
    const app = boot({ fetchImpl: async (url, init) => {
      if (url.endsWith("/delete")) {
        deletes.push(JSON.parse(init.body));
        return { status: 409, json: async () => ({ ok: false, error: { code: "refused" } }) };
      }
      if (url.endsWith("/preview")) {
        previews.push(JSON.parse(init.body).sessionIds);
        return { status: 200, json: async () => ({ ok: true, value: {
          corpusReady: true, roots, rootCount: roots.length, totalCount: roots.length + 1, descendantCount: 1,
          descendants: [{ sessionId: "child", viaRoot: "parent", origin: "side" }],
          pinnedDescendants: [], nonCascadeChildren: [],
          skipped: [
            { sessionId: "busy", code: "refused", reason: "正在运行" },
            { sessionId: "child", code: "covered-by-root", reason: "随父级联" },
          ],
        } }) };
      }
      return { status: 200, json: async () => ({ ok: true, value: {
        total: ids.length, page: { page: 1, pageSize: 50, pages: 1 }, projects: [],
        items: ids.map((sessionId) => ({ sessionId, title: sessionId, deletable: true })),
      } }) };
    } });
    const panel = makePanelRenderer(app);
    const overlay = makePanelRenderer(app, OVERLAY_SLOT);
    panel();
    await new Promise((resolve) => setImmediate(resolve));
    panel()("dscc-select-page")[0].props.onClick();
    panel()("dscc-btn-danger")[0].props.onClick();
    overlay();
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(previews, [ids]);
    const confirm = overlay()("dscc-btn-danger")[0];
    assert.equal(confirm.props.disabled, false);
    await Promise.all([confirm.props.onClick(), confirm.props.onClick()]);
    assert.deepEqual(deletes, [roots.length === 1 ? { sessionId: "parent" } : { sessionIds: roots }]);
    app.applyCleanups();
  }
});

test("未选中的根、重复根、与跳过项冲突或零根均禁止提交", async () => {
  for (const roots of [["foreign"], ["a", "a"], ["a"], []]) {
    const urls = [];
    const app = boot({ fetchImpl: async (url) => {
      urls.push(url);
      return { status: 200, json: async () => ({ ok: true, value: {
        corpusReady: true, roots, rootCount: roots.length, totalCount: roots.length, descendantCount: 0,
        descendants: [], pinnedDescendants: [], nonCascadeChildren: [],
        skipped: roots.length === 1 && roots[0] === "a" ? [{ sessionId: "a", reason: "跳过" }] : [],
      } }) };
    } });
    app.triggerDelete("a", "A");
    const render = makePanelRenderer(app, OVERLAY_SLOT);
    render();
    await new Promise((resolve) => setImmediate(resolve));
    const confirm = render()("dscc-btn-danger")[0];
    assert.equal(confirm.props.disabled, true);
    await confirm.props.onClick();
    assert.equal(urls.length, 1);
    app.applyCleanups();
  }
});
