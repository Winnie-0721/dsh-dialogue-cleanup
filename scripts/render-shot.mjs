/**
 * 生成 README 的面板、单条确认、批量确认和结果截图。
 *
 * 【为什么不用手画的示意图】README 要展示的是**真实组件长什么样**。手画「效果图」
 * 很容易在改版后与代码脱节，而且读者无法验证。所以这里走的是：
 *
 *   client.js 真实组件树 →（与 test/render.test.mjs 同源的 React 替身）真实渲染
 *                       →  HTML 字符串（内联 client.js 里那份真 CSS）
 *                       →  无头 Edge 栅格化 → PNG
 *
 * 也就是说：布局、文案、配色、状态徽标全部出自真实代码。
 * 唯一「非真实」的是行数据（演示用假会话）与主题令牌取值
 * （真实环境由宿主注入 `--dsw-*`，这里固定成浅色主题）。README 对此有明确说明。
 *
 * 用法：node scripts/render-shot.mjs
 */
import { readFileSync, writeFileSync, mkdirSync, existsSync, rmSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";

const HERE = dirname(fileURLToPath(import.meta.url));
const PLUGIN = join(HERE, "..");
const OUT = join(PLUGIN, "docs", "assets");
const WORK = join(tmpdir(), `dscc-shot-${Date.now()}`);

mkdirSync(OUT, { recursive: true });
mkdirSync(WORK, { recursive: true });

// ── 1. 取出 client.js 里的 CSS（const CSS = `...`）──
const clientSrc = readFileSync(join(PLUGIN, "client.js"), "utf8");
const cssMatch = clientSrc.match(/const CSS = `([\s\S]*?)`;/);
if (!cssMatch) throw new Error("client.js 里找不到 const CSS = `...`");
const css = cssMatch[1];

// ── 2. 极小 React 替身（与 test/render.test.mjs 同源；只保留渲染所需）──
function makeReact() {
  const FRAGMENT = Symbol("Fragment");
  const hookStore = new Map();
  const depStore = new Map();
  let effects = [];
  let currentPath = "";

  const beginRender = () => {
    for (const r of hookStore.values()) r.used = 0;
    effects = [];
    currentPath = "";
  };
  const useHook = (init) => {
    const path = currentPath;
    let rec = hookStore.get(path);
    if (!rec) {
      rec = { hooks: [], used: 0 };
      hookStore.set(path, rec);
    }
    const index = rec.used++;
    if (!(index in rec.hooks)) rec.hooks[index] = typeof init === "function" ? init() : init;
    return { rec, index };
  };

  const React = {
    Fragment: FRAGMENT,
    createElement(type, props, ...children) {
      const flat = [];
      const push = (c) => {
        if (Array.isArray(c)) c.forEach(push);
        else if (c !== null && c !== undefined && c !== false && c !== true) flat.push(c);
      };
      children.forEach(push);
      return { type, props: props ?? {}, children: flat };
    },
    useState(initial) {
      const { rec, index } = useHook(initial);
      return [
        rec.hooks[index],
        (n) => {
          rec.hooks[index] = typeof n === "function" ? n(rec.hooks[index]) : n;
        },
      ];
    },
    useEffect(fn, deps) {
      const { rec, index } = useHook(undefined);
      effects.push({ fn, deps, path: currentPath, index });
      void rec;
    },
  };

  const flushEffects = () => {
    for (const e of effects) {
      const key = `${e.path}#${e.index}`;
      const prev = depStore.get(key);
      const same =
        prev !== undefined &&
        Array.isArray(e.deps) &&
        prev.length === e.deps.length &&
        e.deps.every((d, i) => Object.is(d, prev[i]));
      if (same) continue;
      depStore.set(key, Array.isArray(e.deps) ? e.deps.slice() : undefined);
      e.fn();
    }
  };

  const render = (node, path = "root") => {
    if (node === null || node === undefined || typeof node !== "object") return node;
    if (Array.isArray(node)) return node.map((c, i) => render(c, `${path}.${i}`));
    const { type, props, children } = node;
    if (type === FRAGMENT) return children.map((c, i) => render(c, `${path}.f${i}`));
    if (typeof type === "function") {
      const childPath = `${path}/${type.name || "anon"}`;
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
    return { type, props, children: children.map((c, i) => render(c, `${path}.${i}`)) };
  };

  return { React, beginRender, render, flushEffects };
}

// ── 3. 加载 client.js、跑 apply、取回各 slot 的组件 ──
function boot(fetchImpl) {
  const react = makeReact();
  let definition = null;
  const run = new Function("window", "require", "URLSearchParams", "fetch", "navigator", clientSrc);
  run(
    { __ModuleLoader__: { load: (d) => { definition = d; } } },
    (id) => {
      if (id === "react") return react.React;
      throw new Error(`unexpected require(${id})`);
    },
    URLSearchParams,
    fetchImpl,
    { language: "zh-CN" } // 故意与宿主语言不一致：证明文案跟随宿主而非浏览器
  );
  if (definition === null) throw new Error("client.js 没有自注册");

  const registered = [];
  let contextMenusDef = null;
  definition
    .factory((id) => {
      if (id === "react") return react.React;
      throw new Error(`unexpected require(${id})`);
    })
    .apply({
      logger: { warn() {}, debug() {}, info() {} },
      slots: {
        inject: (_k, cb) => cb(),
        register: (o, c) => {
          registered.push({ options: o, component: c });
          return () => {};
        },
      },
      locale: {
        register: () => () => {},
        getLocale: () => ({ active: "zh", locales: [], revision: 1 }),
        subscribe: () => () => {},
      },
      contextMenus: { register: (d) => { contextMenusDef = d; return () => {}; } },
      get: () => undefined,
      effect: (cb) => cb(),
    });

  return { ...react, registered, getContextMenus: () => contextMenusDef };
}

// ── 4. 组件树 → HTML 字符串 ──
const ATTR_ALIAS = { className: "class", strokeWidth: "stroke-width", htmlFor: "for", tabIndex: "tabindex", readOnly: "readonly", autoFocus: "autofocus" };
const SKIP_PROPS = new Set(["children", "key", "dangerouslySetInnerHTML", "ref"]);
const VOID_TAGS = new Set(["input", "br", "img", "hr", "meta", "link"]);
const escapeHtml = (s) => s.replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c]);
const escapeAttr = (s) => s.replace(/[&"<>]/g, (c) => ({ "&": "&amp;", '"': "&quot;", "<": "&lt;", ">": "&gt;" })[c]);

function toHtml(node) {
  // 文本节点必须先判断：组件的文案常以 h('div', null, t('...')) 形式混在 children 里。
  if (node === null || node === undefined || node === false || node === true) return "";
  if (typeof node === "string" || typeof node === "number") return escapeHtml(String(node));
  if (Array.isArray(node)) return node.map(toHtml).join("");
  if (typeof node !== "object") return "";

  const { type, props, children } = node;
  // page() 已原样注入插件 CSS，重复转义会破坏容器查询中的小于号。
  if (type === "style" && props?.["data-dscc"] === "styles") return "";
  const attrs = [];
  for (const [k, v] of Object.entries(props || {})) {
    if (SKIP_PROPS.has(k)) continue;
    if (typeof v === "boolean" && k.startsWith("aria-")) {
      attrs.push(`${k}="${v}"`);
      continue;
    }
    if (v === null || v === undefined || v === false) continue;
    if (k === "style" && typeof v === "object") {
      const s = Object.entries(v)
        .map(([a, b]) => `${a.replace(/[A-Z]/g, (m) => "-" + m.toLowerCase())}:${b}`)
        .join(";");
      attrs.push(`style="${escapeAttr(s)}"`);
      continue;
    }
    if (typeof v === "function") continue;
    const name = ATTR_ALIAS[k] ?? k;
    if (k === "value") {
      attrs.push(`value="${escapeAttr(String(v))}"`);
      continue;
    }
    if (v === true) {
      attrs.push(name);
      continue;
    }
    attrs.push(`${name}="${escapeAttr(String(v))}"`);
  }

  const extra = props?.children;
  const inner =
    children.map(toHtml).join("") +
    (Array.isArray(extra)
      ? extra.map(toHtml).join("")
      : typeof extra === "string" || typeof extra === "number"
        ? escapeHtml(String(extra))
        : "");

  const open = `<${type}${attrs.length ? " " + attrs.join(" ") : ""}>`;
  return VOID_TAGS.has(type) ? open : `${open}${inner}</${type}>`;
}

// ── 5. 演示数据（内容虚构，渲染路径 100% 真实；与默认筛选口径一致）──
const projects = ["E:\\Code\\dsh-plugin-market", "E:\\Code\\dsh-dialogue-cleanup", "E:\\Code\\Personal-Web"];
const titles = [
  "对齐输入框：筛选区与搜索框右边界", "检查自身代码质量并优化性能",
  "复刻 dsh-plugin-market 的打包发布流程", "分类里加一个已归档的",
  "会话逻辑也不对，参考原项目", "整理项目依赖与版本清单",
  "设置页导航图标做成小扫把的样子", "检查 npm 有没有与本插件名重复的项目",
  "插件名称改为 dsh-dialogue-cleanup", "可视化面板：批量管理",
];
const items = titles.map((title, i) => ({
  sessionId: `0f${String(i).padStart(2, "0")}c4a1e-9b2d-4c7e-8a31-${String(100000 + i * 137).padStart(6, "0")}`,
  title,
  titleState: "ready",
  project: projects[i % projects.length],
  workspaceTitle: projects[i % projects.length].split("\\").pop(),
  classification: "main",
  running: i === 2 || i === 7,
  blank: false,
  live: i % 4 !== 2,
  persisted: true,
  archived: i === 4 || i === 8,
  subagent: false,
  pinned: i === 5,
  origin: "main",
  createdAt: new Date(Date.UTC(2026, 9, 14, 9, 12 - i)).toISOString(),
  updatedAt: new Date(Date.UTC(2026, 9, 14, 15, 30 - i)).toISOString(),
  sizeBytes: [524288, 12582912, 1048576, 3145728, 5242880, 0, 8388608, 2097152, 7340032, null][i],
  deletable: !(i === 2 || i === 7 || i === 5),
  blockedReason: i === 5 ? "会话已置顶" : i === 2 || i === 7 ? "会话正在运行" : null,
}));

const makeListBody = (reqUrl) => {
  const u = new URL(String(reqUrl), "http://local");
  const blankParam = u.searchParams.get("blank") || "hide";
  const withSize = u.searchParams.get("includeSize") === "true" || u.searchParams.get("sort") === "size";
  const rows = u.searchParams.get("sort") === "size"
    ? [...items].sort((a, b) => (b.sizeBytes ?? -1) - (a.sizeBytes ?? -1))
    : items;
  const measured = rows.filter((row) => row.sizeBytes !== null);
  const knownTotalBytes = measured.reduce((total, row) => total + row.sizeBytes, 0);
  return {
    ok: true,
    value: {
      total: 10,
      page: { page: 1, pageSize: 50, pages: 1 },
      items: withSize ? rows : rows.map((row) => ({ ...row, sizeBytes: null })),
      projects,
      blank: { filter: blankParam, total: 9, hiddenInView: blankParam === "hide" ? 7 : 0 },
      archived: { filter: u.searchParams.get("archived") || "show", total: 2, known: true, subagentTotal: 0 },
      kind: { filter: u.searchParams.get("kind") || "main", subagentTotal: 4, unknownTotal: 1, mainTotal: 10 },
      sizes: withSize
        ? { supported: true, requested: true, measuredCount: measured.length, unknownCount: rows.length - measured.length, knownTotalBytes }
        : { supported: null, requested: false, measuredCount: 0, unknownCount: 0, knownTotalBytes: 0 },
      titles: { requested: rows.length, cached: 7, fetched: 3, failed: 0, truncated: 0, skipped: false },
      tookMs: 42,
    },
  };
};

const app = boot(async (url, init) => {
  if (String(url).endsWith("/preview") && init?.method === "POST") {
    const body = JSON.parse(String(init.body || "{}"));
    const ids = Array.isArray(body.sessionIds) ? body.sessionIds : [body.sessionId];
    const descendants = ids.map((id) => ({ sessionId: id + "-sub", viaRoot: id, origin: "subagent", pinned: false }));
    return {
      status: 200,
      json: async () => ({
        ok: true,
        value: {
          corpusReady: true, roots: ids, rootCount: ids.length, descendantCount: descendants.length,
          expectedDeletedIds: [...ids, ...descendants.map((d) => d.sessionId)],
          totalCount: ids.length + descendants.length,
          descendants, pinnedDescendants: [], nonCascadeChildren: [], skipped: [],
          pinnedKnown: true, nonAtomic: true,
        },
      }),
    };
  }
  if (String(url).endsWith("/delete") && init?.method === "POST") {
    const body = JSON.parse(String(init.body || "{}"));
    const ids = Array.isArray(body.sessionIds) ? body.sessionIds : [body.sessionId];
    return {
      status: 200,
      json: async () => ({
        ok: true,
        value: {
          sessionId: ids[0],
          deletedIds: [...ids, ids[0] + "-sub"],
          deletedCount: ids.length + 1,
          cacheFiles: ids.length * 2,
          detached: true,
          partial: false,
          complete: true,
          audit: { ok: true, path: "C:\\Users\\demo\\.dsh\\logs\\dialogue-cleanup.jsonl" },
        },
      }),
    };
  }
  return { status: 200, json: async () => makeListBody(url) };
});
const slotOf = (re) => app.registered.find((r) => re.test(r.options.name));
const paint = (entry, props = {}) => {
  app.beginRender();
  return app.render(app.React.createElement(entry.component, props));
};

const findAll = (node, pred, out = []) => {
  if (!node || typeof node !== "object") return out;
  if (Array.isArray(node)) { node.forEach((n) => findAll(n, pred, out)); return out; }
  if (pred(node)) out.push(node);
  findAll(node.children, pred, out);
  return out;
};

const sectionEntry = slotOf(/section/i);
const overlayEntry = slotOf(/overlay/i);
if (!sectionEntry || !overlayEntry) throw new Error("缺少 settings.section 或 shell.overlay 注册项");

const renderPanel = async () => {
  paint(sectionEntry, {}); app.flushEffects();
  await new Promise((r) => setTimeout(r, 0));
  paint(sectionEntry, {}); app.flushEffects();
  await new Promise((r) => setTimeout(r, 0));
  const tree = paint(sectionEntry, {}); app.flushEffects();
  return tree;
};

let panelTree = await renderPanel();
paint(overlayEntry, {});
const cleanPanelTree = panelTree;

// 单条确认：走官方 contextMenus 贡献的 resolve(...)[0].run() 真实入口
const cm = app.getContextMenus();
if (!cm?.resolve) throw new Error("contextMenus.register 未被调用");
const menuItem = cm.resolve({ sessionId: items[0].sessionId, displayTitle: items[0].title }).find((m) => m.id === "dialogue-cleanup.delete");
menuItem.run();
paint(overlayEntry, {}); app.flushEffects();
await new Promise((r) => setTimeout(r, 10));
const singleDialog = paint(overlayEntry, {}); app.flushEffects();
await new Promise((r) => setTimeout(r, 10));

// 单条结果：点击「永久删除」走真实 run() -> fetch POST /delete -> 结果卡
(function clickConfirmOk(node) {
  for (const btn of findAll(node, (n) => n.type === "button" && typeof n.props?.className === "string" && n.props.className.includes("dscc-btn-danger"))) {
    btn.props.onClick(); return;
  }
  throw new Error("确认框里找不到永久删除按钮");
})(singleDialog);
await new Promise((r) => setTimeout(r, 20));
const resultDialog = paint(overlayEntry, {});
// 关闭结果框
(function closeDlg(node) {
  for (const btn of findAll(node, (n) => n.type === "button" && typeof n.props?.className === "string" && n.props.className.includes("dscc-btn-primary"))) {
    btn.props.onClick(); return;
  }
})(resultDialog);

// 批量确认：在面板勾选前 3 个可删除行，再点击批量条上的「删除所选（3）」
panelTree = await renderPanel();
for (let step = 0; step < 3; step++) {
  const boxes = findAll(panelTree, (n) => n.type === "input" && n.props?.className === "dscc-row-check" && !n.props.disabled && !n.props.checked);
  if (boxes.length === 0) break;
  boxes[0].props.onChange({ target: { checked: true } });
  panelTree = paint(sectionEntry, {}); app.flushEffects();
}
panelTree = paint(sectionEntry, {}); app.flushEffects();
const bulkBtn = findAll(panelTree, (n) => n.type === "button" && typeof n.props?.className === "string" && n.props.className.includes("dscc-btn-danger"))[0];
if (!bulkBtn) throw new Error("勾选后未出现批量删除按钮");
bulkBtn.props.onClick();
paint(overlayEntry, {}); app.flushEffects();
await new Promise((r) => setTimeout(r, 10));
const bulkDialog = paint(overlayEntry, {}); app.flushEffects();
await new Promise((r) => setTimeout(r, 10));

// 批量勾选态背景：保留勾选面板（取消弹窗关闭按钮，再拍面板本身，用来展示选中行高亮与批量工具条）
(function closeBulkToPanel(node) {
  for (const btn of findAll(node, (n) => n.type === "button" && typeof n.props?.className === "string" && !n.props.className.includes("dscc-btn-danger") && !n.props.className.includes("dscc-card-close"))) {
    btn.props.onClick(); return;
  }
})(bulkDialog);
await new Promise((r) => setTimeout(r, 10));
paint(overlayEntry, {}); app.flushEffects();
const selectedPanelTree = paint(sectionEntry, {}); app.flushEffects();

// 直接选择「占用最大」应当自动开启统计，无需先切换显示按钮。
const sortTrigger = findAll(selectedPanelTree, (node) =>
  node.type === "button" && node.props["aria-label"] === "排序")[0];
if (!sortTrigger) throw new Error("找不到排序入口");
sortTrigger.props.onClick();
const sortMenu = paint(sectionEntry, {});
const sizeOption = findAll(sortMenu, (node) =>
  node.type === "button" && node.children.some((child) => child?.children?.includes("占用最大")))[0];
if (!sizeOption) throw new Error("找不到占用最大选项");
sizeOption.props.onClick();
const sizePanelTree = await renderPanel();

// ── 6. HTML 包装与无头 Edge 栅格化 ──
const asOpenDialog = (node) => {
  if (!node || typeof node !== "object") return node;
  if (Array.isArray(node)) return node.map(asOpenDialog);
  const next = { ...node, props: { ...node.props }, children: node.children.map(asOpenDialog) };
  if (next.type === "dialog") next.props.open = true;
  return next;
};

// DSH 主题令牌取值（真实值由宿主注入 --dsw-*；此处固定浅色主题用于文档截图）
// 浅色令牌按本机 DSH 桌面主题取值。宿主的品牌色为中性色，强调色为 state-business-primary。
const themeVars = `
:root {
  --dsw-alias-bg-base: #ffffff;
  --dsw-alias-bg-layer-1: #ffffff;
  --dsw-alias-bg-layer-2: #ffffff;
  --dsw-alias-bg-elevated: #ffffff;
  --dsw-alias-bg-sunken: #f5f6f7;
  --dsw-alias-bg-mask-1: #0000003d;
  --dsw-mask-blur: blur(5px);
  --dsw-alias-settings-card-fill: #ffffff;
  --dsw-alias-settings-card-stroke: #00000029;
  --dsw-menu-surface-fill: #fcfdfeb3;
  --dsw-alias-bg-module-platform: #f5f6f7;
  --dsw-alias-label-primary: #0f1115;
  --dsw-alias-label-secondary: #61666b;
  --dsw-alias-label-tertiary: #81858c;
  --dsw-alias-label-primary-foreground: #ffffff;
  --dsw-alias-border-l1: #0000000a;
  --dsw-alias-border-l2: #e5e7eb;
  --dsw-alias-border-l3: #0000001f;
  --dsw-alias-border-l4: #00000029;
  --dsw-alias-brand-primary: #0f1115;
  --dsw-alias-brand-primary-hover: #3f5ae0;
  --dsw-alias-button-primary-fill: #0f1115;
  --dsw-alias-button-primary-hover: #43454a;
  --dsw-alias-button-primary-fill-hover: #3f5ae0;
  --dsw-alias-button-danger-fill: #dc2626;
  --dsw-alias-state-error-primary: #ec1313;
  --dsw-alias-state-warn-primary: #f59e0b;
  --dsw-alias-state-success-primary: #22c55e;
  --dsw-alias-state-idle-primary: #16a34a;
  --dsw-alias-state-business-primary: #4176e6;
  --dsw-alias-interactive-bg-hover: #2631480f;
  --dsw-alias-interactive-bg-active: #2631481a;
  --dsw-radius-panel: 20px;
  --dsw-radius-lg: 12px;
  --dsw-radius-md: 9px;
  --dsw-radius-sm: 6px;
  --dsw-radius-xs: 3px;
  --dsw-radius-xl: 14px;
  --dsw-elevation-prominent: 0 20px 50px rgba(15, 23, 42, 0.16), 0 4px 12px rgba(15, 23, 42, 0.08), 0 0 0 1px rgba(15, 23, 42, 0.05);
  --dsw-focus-ring-color: #4176e6;
  --dsw-focus-ring-width: 2px;
  --dsw-transition-duration: 0.15s;
}
body { margin: 0; padding: 0; background: radial-gradient(circle at 50% 0%, #eef2ff 0%, #f5f7fb 55%, #f8fafc 100%); font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif; color: var(--dsw-alias-label-primary); -webkit-font-smoothing: antialiased; }
.dscc-frame { margin: 0 auto; padding: 20px 18px; box-sizing: border-box; }
.dscc-shot { width: 920px; margin: 0 auto; background: #ffffff; border: 1px solid rgba(229, 231, 235, 0.9); border-radius: 22px; padding: 24px 26px; box-sizing: content-box; box-shadow: 0 18px 40px rgba(15, 23, 42, 0.06), 0 2px 8px rgba(15, 23, 42, 0.03); }
.dscc-backdrop { display: flex; justify-content: center; align-items: flex-start; padding: 26px 0 120px; min-height: 780px; box-sizing: border-box; filter: saturate(0.85); }
.dscc-backdrop .dscc-shot { opacity: 0.96; border-color: transparent; box-shadow: 0 8px 30px rgba(15, 23, 42, 0.04); }
.dscc-modal { position: fixed; inset: 0; }
/* 弹窗下方留白压缩：把背景面板从固定居中的弹窗后露出的上下边对称 */
`;

const page = (inner, extraCss = "") =>
  `<!doctype html><html lang="zh"><head><meta charset="utf-8"><style>${themeVars}
${css}
${extraCss}</style></head><body>${inner}</body></html>`;

writeFileSync(join(WORK, "panel.html"), page(`<div class="dscc-frame"><div class="dscc-shot">${toHtml(cleanPanelTree)}</div></div>`), "utf8");
writeFileSync(join(WORK, "selected.html"), page(`<div class="dscc-frame"><div class="dscc-shot">${toHtml(selectedPanelTree)}</div></div>`), "utf8");
writeFileSync(join(WORK, "sizes.html"), page(`<div class="dscc-frame"><div class="dscc-shot">${toHtml(sizePanelTree)}</div></div>`), "utf8");
// 在相同设置页宽度下分别演示默认状态与统计开启后的布局。
for (const [name, tree] of [["settings", cleanPanelTree], ["settings-sizes", sizePanelTree]]) {
  const host = `<main style="width:560px;margin:16px auto">${toHtml(tree)}</main>`;
  writeFileSync(join(WORK, name + ".html"), page(host, "body { background: var(--dsw-alias-bg-base); }"));
}
// 弹窗截图背景：让背景卡片高度略大于视口并适当向中心对齐，遮罩虚化更均匀
const backdrop = (tree, height = 760) => `<div class="dscc-backdrop" style="height:${height}px"><div class="dscc-shot" style="transform:translateY(-24px)">${toHtml(tree)}</div></div>`;
for (const [name, dialog, tree, h] of [
  ["confirm", singleDialog, cleanPanelTree, 820],
  ["bulk-confirm", bulkDialog, cleanPanelTree, 860],
  ["result", resultDialog, cleanPanelTree, 760],
]) {
  writeFileSync(join(WORK, name + ".html"), page(backdrop(tree, h) + toHtml(asOpenDialog(dialog))), "utf8");
}

const EDGE_CANDIDATES = [
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
  "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
  "/usr/bin/microsoft-edge",
  "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
];
const edge = EDGE_CANDIDATES.find((p) => existsSync(p));
if (!edge) {
  console.error(`找不到 Edge —— HTML 已生成在：${WORK}`);
  process.exit(2);
}

// 用真实 Chromium 排版检验设置页。只检查文本换行与对齐，不依赖固定字号或像素截图。
function checkSettingsLayout() {
  const failures = [];
  for (const sample of document.querySelectorAll("[data-layout]")) {
    const get = (selector) => sample.querySelector(selector);
    const check = (condition, name) => {
      if (!condition) failures.push(sample.dataset.layout + " " + name);
    };
    const centerY = (element) => {
      const bounds = element.getBoundingClientRect();
      return bounds.top + bounds.height / 2;
    };
    const aligned = (a, b) => Math.abs(centerY(a) - centerY(b)) < 2;
    const tabs = get(".dscc-preset-row");
    check(tabs.scrollWidth <= tabs.clientWidth + 1, "shortcut overflow");
    check([...tabs.children].every((button) => aligned(button, tabs.firstElementChild)), "shortcut wrap");
    check(aligned(get(".dscc-search"), get(".dscc-filter-toggle")), "filter wrap");
    check(aligned(get(".dscc-select-page"), get(".dscc-list-tools")), "toolbar wrap");
    check(get(".dscc-row-actions span").offsetWidth > 0, "missing delete label");
    for (const row of sample.querySelectorAll(".dscc-row")) {
      check(row.scrollWidth <= row.clientWidth + 1, "row overflow");
      check(aligned(row.querySelector(".dscc-row-main"), row.querySelector(".dscc-row-details")), "stacked date");
    }
  }
  document.body.textContent = failures.length ? failures.join(", ") : "settings layout passed";
}

function verifySettingsLayout() {
  const samples = [520, 559.33, 560, 620, 760, 920].flatMap((width) =>
    [cleanPanelTree, selectedPanelTree, sizePanelTree].map((tree, index) =>
      `<div data-layout="${width}/${index}" style="width:${width}px">${toHtml(tree)}</div>`,
    ),
  );
  const file = join(WORK, "layout.html");
  writeFileSync(file, page(samples.join("") + `<script>(${checkSettingsLayout.toString()})()</script>`));
  const dom = execFileSync(edge, [
    "--headless=new", "--disable-gpu", "--dump-dom", "--force-device-scale-factor=1.5",
    `--user-data-dir=${join(WORK, "layout-profile")}`, pathToFileURL(file).href,
  ], { encoding: "utf8", maxBuffer: 4 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] });
  if (!dom.includes("<body>settings layout passed</body>")) {
    throw new Error("设置页布局检查失败 " + dom.split("<body>").at(-1).slice(0, 400));
  }
}

const shoot = (htmlName, pngName, w, h, scale = 2) => {
  const url = pathToFileURL(join(WORK, htmlName)).href;
  const png = join(OUT, pngName);
  execFileSync(
    edge,
    [
      "--headless=new",
      "--disable-gpu",
      "--hide-scrollbars",
      `--force-device-scale-factor=${scale}`,
      `--user-data-dir=${join(WORK, "profile-" + pngName)}`,
      `--window-size=${w},${h}`,
      `--screenshot=${png}`,
      url,
    ],
    { stdio: "ignore" }
  );
  if (!existsSync(png)) throw new Error(`截图未生成：${png}`);
  return png;
};

verifySettingsLayout();
shoot("panel.html", "panel.png", 1010, 954);
shoot("settings.html", "settings.png", 592, 852, 1.5);
shoot("settings-sizes.html", "settings-sizes.png", 592, 890, 1.5);
shoot("selected.html", "selected.png", 1010, 954);
shoot("sizes.html", "sizes.png", 1010, 991);
shoot("confirm.html", "confirm.png", 1060, 780);
shoot("bulk-confirm.html", "bulk-confirm.png", 1060, 820);
shoot("result.html", "result.png", 1060, 740);

rmSync(WORK, { recursive: true, force: true });
console.log("已重新生成：docs/assets/{panel,selected,sizes,settings,settings-sizes,confirm,bulk-confirm,result}.png");
