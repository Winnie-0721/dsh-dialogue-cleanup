/**
 * 在临时副本中运行变异测试，避免修改工作树。先验证未变异的测试套件，
 * 再确认每个变异都能触发至少一个失败。运行 node test/mutate-tokens-official.mjs。
 */
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

const run = promisify(execFile);
const root = fileURLToPath(new URL("..", import.meta.url));
const targets = {
  client: ["client.js", ["client", "render"]],
  service: ["lib/service.js", ["service", "fault-injection", "regression-audit-round2", "contract", "pinned-preview"]],
  batch: ["lib/batch.js", ["batch-semantics"]],
  list: ["lib/session-list.js", ["contract", "perf-regression"]],
  artifacts: ["lib/artifacts.js", ["artifacts", "fault-injection", "transaction-boundary", "regression-audit-round2"]],
  audit: ["lib/audit.js", ["audit"]],
  preview: ["lib/preview.js", ["pinned-preview"]],
  presets: ["lib/presets.js", ["quick-presets", "contract"]],
  sizes: ["lib/session-list.js", ["storage-size", "perf-regression"]],
  sizeReader: ["lib/session-sizes.js", ["storage-size"]],
};

const MUTANTS = [
  // ── 官方令牌被换回字面值（上一版"看着不像官方"的根因） ──
  ["T1 按钮圆角退回字面 12px", ["border: none; border-radius: var(--dsw-radius-md);", "border: none; border-radius: 12px;"]],
  ["T2 卡片行圆角退回字面 20px", ["border: 0.5px solid var(--dsw-alias-settings-card-stroke); border-radius: var(--dsw-radius-xl);", "border: 0.5px solid var(--dsw-alias-settings-card-stroke); border-radius: 20px;"]],
  ["T3 primary 底色退回 brand-primary", ["  background: var(--dsw-alias-button-primary-fill);", "  background: var(--dsw-alias-brand-primary);"]],
  ["T4 primary 前景退回 bg-base（旧 bug 源）", ["  color: var(--dsw-alias-label-primary-foreground);\n}\n.dscc-btn-primary:hover", "  color: var(--dsw-alias-bg-base);\n}\n.dscc-btn-primary:hover"]],
  ["T5 悬停底色退回 bg-layer-2 近似", [".dscc-btn:not(.dscc-btn-primary):not(.dscc-btn-danger):not(:disabled):hover {\n  background: var(--dsw-alias-interactive-bg-hover);", ".dscc-btn:not(.dscc-btn-primary):not(.dscc-btn-danger):not(:disabled):hover {\n  background: var(--dsw-alias-bg-layer-2);"]],
  ["T6 遮罩退回自凑 color-mix", ["  background: var(--dsw-alias-bg-mask-1);", "  background: color-mix(in srgb, var(--dsw-alias-bg-base) 45%, transparent);"]],
  ["T7 弹窗卡片圆角退回 12px", ["  border: 0; border-radius: var(--dsw-radius-panel);", "  border: 0; border-radius: 12px;"]],
  ["T8 搜索框描边退回 1px l1", ["  border: 0.5px solid var(--dsw-alias-border-l4); border-radius: var(--dsw-radius-md);", "  border: 1px solid var(--dsw-alias-border-l1); border-radius: var(--dsw-radius-md);"]],
  ["T9 用了官方悬空引用令牌", ["  animation: dscc-modal-enter .2s cubic-bezier(.4, 0, .2, 1);", "  animation: dscc-modal-enter var(--dsw-transition-duration) var(--dsw-ease-in-out);"]],
  ["T10 桌面框令牌丢掉 fallback", ["padding: max(24px, var(--dsh-frame-overlay-top, 24px)) 24px;", "padding: max(24px, var(--dsh-frame-overlay-top)) 24px;"]],

  // ── 选择器药丸 / 内联 Menu ──
  ["S1 药丸高度退回 32px", ["  width: 100%; height: 36px; padding: 0 14px;", "  width: 100%; height: 32px; padding: 0 14px;"]],
  ["S2 药丸丢掉 aria-haspopup", ['            "aria-haspopup": "menu",\n', ""]],
  ["S3 aria-expanded 恒为 false", ['aria-expanded": open,', 'aria-expanded": false,']],
  ["S4 下拉不贴触发器下方", ["  position: absolute; top: calc(100% + 4px); left: 0; z-index: 100;", "  position: absolute; top: 100%; left: 0; z-index: 100;"]],
  ["S5 下拉丢掉层级阴影", ["  box-shadow: var(--dsw-elevation-prominent);\n  /* 项目可能很多", "  /* 项目可能很多"]],
  ["S6 选中行不再标 aria-checked", ['"aria-checked": option.value === props.value,', '"aria-checked": false,']],
  ["S7 药丸底色退回近似令牌", ["  background: var(--dsw-alias-bg-module-platform);\n  color: var(--dsw-alias-label-primary);\n  font: inherit; font-size: 14px; line-height: 22px; cursor: pointer;", "  background: var(--dsw-alias-bg-layer-2);\n  color: var(--dsw-alias-label-primary);\n  font: inherit; font-size: 14px; line-height: 22px; cursor: pointer;"]],
  ["S8 点药丸不展开", ["onClick: () => setOpen((v) => !v),", "onClick: () => {},"]],

  // ── 死规则防线（本轮真实抓到的 bug） ──
  ["D1 搜索框外层丢掉 dscc-filters-search", ['{ className: "dscc-search dscc-filters-search" }', '{ className: "dscc-search" }']],
  ["D2 死规则写回 input 层（匹配不到元素）", [".dscc-search.dscc-filters-search { width: 100%; min-width: 0; }", ".dscc-input.dscc-filters-search { width: 100%; min-width: 0; }"]],

  // ── 既有实测修复不得丢 ──
  ["F1 按钮丢掉 nowrap", ["我们必须留。 */\n  white-space: nowrap;", "我们必须留。 */\n  white-space: normal;"]],
  ["F2 中性换底不再排除变体", [".dscc-btn:not(.dscc-btn-primary):not(.dscc-btn-danger):not(:disabled):hover {", ".dscc-btn:not(:disabled):hover {"]],
  ["F3 主内容列丢掉 min-width:0", [".dscc-row-main { min-width: 0; flex: 1 1 auto;", ".dscc-row-main { flex: 1 1 auto;"]],
  ["F4 徽标丢掉自着色底", ["  background: color-mix(in srgb, var(--dsw-alias-state-success-primary) 10%, transparent);\n  color: var(--dsw-alias-state-success-primary);", "  color: var(--dsw-alias-state-success-primary);"]],
  ["F5 弹窗丢掉 z-index", ["  position: fixed; inset: 0; z-index: 1000;", "  position: fixed; inset: 0;"]],
  // 【2026-10-18 迁移到原生 dialog】Esc 从 keydown 迁到 cancel 事件：
  // 保留「busy 不关」这条不变量的变异，但对准新的实现位置。
  ["F6 Esc 不再挡 busy（cancel 里丢掉 allowRef 判断）", ["          if (allowRef.current !== false) closeRef.current();", "          closeRef.current();"]],
  ["F7 列表描边退回 1px", ["  border: 0.5px solid var(--dsw-alias-settings-card-stroke); border-radius: var(--dsw-radius-xl);", "  border: 1px solid var(--dsw-alias-border-l1); border-radius: var(--dsw-radius-xl);"]],
  ["F8 徽标圆角退回 4px", ["  border-radius: 999px; corner-shape: round;", "  border-radius: 4px;"]],
  ["F9 徽标字重退回 400", ["  font-size: 11px; line-height: 17px; font-weight: 500;", "  font-size: 11px; line-height: 17px; font-weight: 400;"]],
  ["F10 小按钮圆角退回字面 8px", ["padding: 0 10px; border-radius: var(--dsw-radius-sm); }", "padding: 0 10px; border-radius: 6px; }"]],
  ["F11 徽标 outline 档描边退回 1px l2", [".dscc-badge-outline { border: 0.5px solid var(--dsw-alias-border-l4); }", ".dscc-badge-outline { border: 1px solid var(--dsw-alias-border-l2); }"]],

  // ── 官方 Modal 的键盘与焦点语义（第一轮建立，本轮换皮后必须仍然成立） ──
  // 【2026-10-18 迁移到原生 dialog】Esc 交给浏览器的 cancel 事件：
  // 「不处理 Esc」等价于不注册 cancel 监听。
  ["K1 不处理 Esc（不注册 cancel 监听）", ["        element.addEventListener(\"cancel\", onCancel);\n", ""]],
  ["K2 丢掉焦点陷阱（Tab 可走出卡片）", ["if (event.key !== \"Tab\") return;", "if (true) return;"]],
  ["K3 丢掉关闭还焦", ["          const target =\n            previous && previous.isConnected === true\n              ? previous\n              : null;", "          const target = null;"]],
  ["K4 丢掉 data-modal-autofocus 初始焦点", ["            element.querySelector(\"[data-modal-autofocus]\")) ??", "            null) ??"]],
  ["K5 按 class 翻宿主 DOM（R-25 违规）", ["          ? [...element.querySelectorAll(MODAL_FOCUSABLE)].filter(", "          ? [...element.querySelectorAll(\".some-host-class\")].filter("]],
  ["K6 可聚焦集合丢掉官方口径", ["      \"button:not([disabled])\",", "      \"button\","]],
  ["K7 菜单内 Tab 不再放行给菜单", ["if (active && typeof active.closest === \"function\" && active.closest('[role=\"menu\"]')) return;", "if (false) return;"]],

  // ── 死规则防线本身（它必须真的能咬） ──
  ["G1 引入一条 JSX 用不到的死规则", [".dscc-row-check:disabled { cursor: default; }", ".dscc-row-check:disabled { cursor: default; }\n.dscc-never-used { color: var(--dsw-alias-brand-primary); }"]],
  ["G2 勾选框丢掉官方焦点环", [".dscc-row-check:focus-visible {\n  outline: var(--dsw-focus-ring-width)", ".dscc-row-check:focus-visible {\n  outline: none"]],
  ["G3 按钮高度退回 32px", ["  height: 36px; padding: 0 14px;\n  border: none; border-radius: var(--dsw-radius-md);", "  height: 32px; padding: 0 14px;\n  border: none; border-radius: var(--dsw-radius-md);"]],
  ["G4 小按钮高度退回 24px", [".dscc-btn-small { height: 28px;", ".dscc-btn-small { height: 24px;"]],
  ["G5 徽标内边距退回 1px 7px", ["  border-radius: 999px; corner-shape: round;\n  padding: 1px 8px;", "  border-radius: 999px; corner-shape: round;\n  padding: 1px 7px;"]],
  // 选中一项却不把值传出去：药丸仍会显示新文字（activeLabel 从 options 找），
  // 所以**只看样式的测试全都会绿** —— 这条专门验证新加的功能测试真的能咬。
  ["G6 选中一项但不改变筛选", ["        if (option.value !== props.value && typeof props.onChange === \"function\") {\n          props.onChange(option.value);\n        }", "        if (false) {\n          props.onChange(option.value);\n        }"]],
  ["G7 把 label 当 value 传出去", ["          props.onChange(option.value);", "          props.onChange(option.label);"]],
  // 会话 id 的显示策略（三态）：有标题不显示、未取到标题必须显示、空会话不显示。
  // 两个方向都要能咬。【2026-10-28 修】原来锚定的是旧两态写法 `row.title ? null : h(...)`
  // （标题三态改造后原文未命中 → 直接 SKIP，退化成「绿着的装饰品」）。
  ["G8 一律显示 id（回到旧行为）", ["title.showId ? h(\"code\"", "true ? h(\"code\""]],
  ["G9 一律不显示 id（丢掉无标题的例外）", ["title.showId ? h(\"code\"", "false ? h(\"code\""]],
  ["G10 悬停提示里也丢掉 id", ["title: `${row.sessionId} · ${row.project", "title: `${row.project"]],

  // ── 第三轮：搜索必须真的匹配标题 + 预算外如实上报（service.js + client.js） ──
  // 这一组针对本轮真实修复；每条都必须让至少一条测试变红。
  ["H1 搜索退回旧行为（不匹配 title）", ["      String(titles.get(row.sessionId) ?? \"\").toLowerCase().includes(query) ||\n", ""], "list"],
  ["H2 关键词过滤不做标题补齐（回到 title 恒 null）", ["      await ensureTitles(items, titleSearchLimit);\n", ""], "list"],
  ["H3 预算外行数不报（假装全搜过）", ["      titleStat.truncated = Math.max(titleStat.truncated, truncated);", ""], "list"],
  ["H4 界面丢掉「结果可能不完整」提示", ["                ((titleStat.truncated ?? 0) > 0\n                  ? t(\"panel.costTruncated\", { n: titleStat.truncated })\n                  : \"\")", "                (\"\")"]],
  ["H5 计数不去重（重复累加 cached 计数）", ["        if (titles.has(id)) continue;", ""], "list"],
  ["H6 当前页不再补标题（首屏标题全空）", ["    await ensureTitles(slice);", ""], "list"],
  ["H7 limit=0 也去读标题", ["if (canRead && wanted.length < limit) wanted.push(id);", "if (limit === 0 || (canRead && wanted.length < limit)) wanted.push(id);"], "list"],
  // 【性能回归 · 2026-10-17 实测】搜索的标题预算必须独立于 titleLimit：
  // 否则搜索会给整个候选集折叠标题（真机 pageSize=5 的搜索仍 requested=25、冷缓存 1059 ms）。
  ["H8 搜索误用 titleLimit（预算随候选集膨胀）", ["      await ensureTitles(items, titleSearchLimit);", "      await ensureTitles(items);"], "list"],
  ["H9 搜索预算被设成无穷（整候选集都读标题）", ["      await ensureTitles(items, titleSearchLimit);", "      await ensureTitles(items, Infinity);"], "list"],

  // ── 第四轮：弹窗必须进 top layer（用户实测「被设置页压住，要关设置才看得见」） ──
  // 这一组的每条都必须让测试变红，否则「弹窗置顶」就只是口号。
  ["M1 退回 div（脱离 showModal 后又被设置页压住）", ["        \"dialog\",\n        {", "        \"div\",\n        {"]],
  ["M2 不调用 showModal（留在普通层叠上下文里）", ["        if (typeof element.showModal === \"function\" && element.open !== true) {", "        if (false) {"]],
  ["M3 不幂等调用 showModal（重复打开抛 InvalidStateError）", ["        if (typeof element.showModal === \"function\" && element.open !== true) {", "        if (typeof element.showModal === \"function\") {"]],
  ["M4 关闭时不 close（dialog 永久留在 top layer）", ["          if (typeof element.close === \"function\" && element.open === true) {", "          if (false) {"]],
  ["M5 丢掉原生 cancel 拦截（busy 时 Esc 会关掉界面）", ["          event.preventDefault();\n          if (allowRef.current !== false) closeRef.current();", "          if (allowRef.current !== false) closeRef.current();"]],

  // ── 第五轮：整改修复的回归钉（越界删除 / 静默失败 / 对偶拼写误删） ──
  // 每条都必须让测试变红，否则「修好了」只是口号。
  ["N1  (投影缓存回退路径)", ["    if (!(await isRealPathInside(root, file, doRealpath))) {", "    if (false) {"], "artifacts"],
  ["N2  (投影缓存回退路径)", ["    if (info.isSymbolicLink() || !info.isFile()) {", "    if (false) {"], "artifacts"],
  // 【N3 的 find 串只锚定 rm 的 catch 块本身，不要跨越到函数尾部】
  // 上一版把 `return { count: removed.length, paths: removed, skipped, failures … }`
  // 一起写进 find，结果返回结构改成多行对象后 N3 直接 SKIP —— 变异退化成装饰品。
  // CI 要求 survived=0 正是为了逼出这种「静默失效」，不要靠放宽 CI 去掩盖它。
  ["N3  (投影缓存回退路径)", ["    } catch (cause) {\n      failures.push(`${file} :: ${cause?.code ?? \"unknown\"}: ${String(cause?.message ?? cause)}`);", "    } catch (cause) {\n      void cause;"], "artifacts"],
  ["N4  (投影缓存回退路径)", ["      if (lstatCode !== \"ENOENT\" && lstatCode !== \"ENOTDIR\") {", "      if (false) {"], "artifacts"],
  ["N5 对偶拼写守卫不查持久语料（误删另一个会话）", ["    const isKnownSession = matchAlternateIdSpelling ? await getKnownSessionProbe() : null;", "    const isKnownSession = () => false;"], "service"],
  ["N6 守卫不可用时仍然放行删除", ["    const isKnownSession = matchAlternateIdSpelling ? await getKnownSessionProbe() : null;", "    const isKnownSession = (await getKnownSessionProbe()) ?? (() => false);"], "service"],
  ["N7 忽略降级的 partial 标记", ["      partial: degradations.length > 0,", "      partial: false,"], "service"],
  ["N8 complete 不再反映降级清单", ["      complete: degradations.length === 0,", "      complete: true,"], "service"],
  ["N9 严格模式错误复用批前快照", ["    const reuseBatch = probeTtl > 0 && options.runningSnapshot !== undefined;", "    const reuseBatch = options.runningSnapshot !== undefined;"], "service"],
  ["N10 单条删除跳过新鲜运行态探测", ["const snapshot = reuseBatch ? options.runningSnapshot : await freshRunningSnapshot();", "const snapshot = options.runningSnapshot ?? { available: true, byId: new Map() };"], "service"],
  ["N11 批量忽略投影缓存清理失败", ['if (row.outcome === "deleted" && cache.degradations.length > 0) {', 'if (false) {'], "batch"],

  // ── SAFE-01 / SAFE-02 新增防线：必须能被对应测试杀掉 ──
  ["S-AGE 批内过期快照不重新探测", ["!isSnapshotFresh(snapshot, BATCH_SNAPSHOT_MAX_AGE_MS)", "false"], "service"],
  ["S-UNK 运行态不可知时仍然放行删除", ["(probe.running || probe.unknown === true)", "probe.running"], "service"],
  ["S-LINK 审计跳过符号链接/真实路径检查", ["if (unsafe) throw new Error(unsafe);", "void unsafe;"], "audit"],
  ["S-SYM 审计允许写入符号链接目标文件", ["if (st.isSymbolicLink()) return \"auditPath must not be a symbolic link or junction\";", "if (false) return \"auditPath must not be a symbolic link or junction\";"], "audit"],
  // ── CLEAN-02 / CLEAN-03 新防线 ──
  ["P1 服务端跳过置顶检查", ["if (pinned.ids.has(sessionId)) {", "if (false) {"], "service"],
  ["P2 置顶不可读时不拒绝", ["if (protectedParents === null) {", "if (false) {"], "service"],
  ["P3 级联把普通 fork 也算入后代", ['  return header?.origin === "subagent" || header?.origin === "side";', '  return true;'], "preview"],
  ["P4 预览把父子同选重复算根（不收缩极大根）", ["const finalRoots = eligibleRoots.filter((r) => !coveredBy.has(r));", "const finalRoots = eligibleRoots;"], "preview"],
  ["P5 预览加载中/失败时仍允许确认删除", ["const confirmBlocked = state.busy === true || previewLoading || previewFailed || (pv !== null && pv.rootCount === 0);", "const confirmBlocked = state.busy === true;"], "client"],
  // ── CLEAN-01 快捷预设防线 ──
  ["PR1 快捷预设不排除置顶会话", ["if (ctxInfo.pinnedIds?.has(row.sessionId) === true) return false;", ""], "presets"],
  ["PR2 快捷预设不排除置顶未知（置顶不可读也放行）", ["if (ctxInfo.pinnedKnown === false) return false;", ""], "presets"],
  ["PR3 快捷预设把缺失活动时间当成超旧", ["if (at === null) return false;         // 缺失可信活动时间不当过旧", "if (at === null) return true;"], "presets"],
  ["PR4 快捷预设切换时不清空旧勾选", ["setSelected({}); // 铁律：切换预设绝不带入旧勾选", "void selected;"], "client"],
  ["PR6 预设间沿用上一次的空会话条件", ["...prev, ...DEFAULT_FILTERS, running: key", "...prev, running: key"]],
  ["UI1 筛选开关失效", ["hidden: !expanded", "hidden: true"]],
  ["UI2 刷新期间允许批量删除旧结果", ["dscc-btn-small dscc-btn-danger\", disabled: busy", "dscc-btn-small dscc-btn-danger\", disabled: false"]],
  ["PR5 当前项目已归档未选项目时不强制要求项目", ["projectRequired: true, excludeIneligible: true", "projectRequired: false, excludeIneligible: true"], "presets"],
  // ── CLEAN-04 存储占用防线 ──
  ["SZ1 默认列表也去读大小（违反按需统计）", ['const wantSizes = request.includeSize === true || request.sort === "size";', 'const wantSizes = true;'], "sizes"],
  ["SZ2 未知大小与零字节混排", ["const sa = sizeMap.get(a.sessionId) ?? -1;", "const sa = sizeMap.get(a.sessionId) ?? 0;"], "sizes"],
  ["SZ3 大小排序方向错误", ["if (sa !== sb) return sb - sa;", "if (sa !== sb) return sa - sb;"], "sizes"],
  ["SZ4 前端未显示大小列", ["busy, showSize, maxBytes,", "busy, showSize: false, maxBytes,"], "client"],
  ["PV-CANCEL 预览依赖混入请求状态导致自取消并重复请求", ["}, [previewTarget, previewRetryTick]);", "}, [previewTarget, previewRetryTick, state?.preview === undefined]);"], "client"],
  ["PV-INVALID 无有效预览也放行确认", ["!validPreview(body.value, sessionIds)", "false"], "client"],
  ["PV-ROOTS 提交预览前的原始勾选项", ["const ids = state.preview.value.roots;", "const ids = state.bulkIds ?? [state.sessionId];"], "client"],
  ["P6 跳过删除前的置顶后代复检", ["if (protectedParents.has(sessionId)) {", "if (false) {"], "service"],
  ["P7 仅保护置顶直接子会话", ["header = byId.get(parent);", "break;"], "preview"],
  ["SZ5 页面统计误读全部候选", ["sizeReader.read(slice)", "sizeReader.read(matches)"], "sizes"],
  ["SZ6 批量结果缺大小时不补查", ["if (canStat) {", "if (canStat && !byId.size) {"], "sizeReader"],
  ["SZ7 多页并发失去上限", ["pending.size >= STAT_CONCURRENCY", "false"], "sizeReader"],
  ["SZ9 超时后仍写入迟到结果", ["if (!signal.aborted) byId.set(id, bytes);", "byId.set(id, bytes);"], "sizeReader"],
  ["SZ8 未知大小被显示为零", ['if (!validSize(bytes)) return "—";', 'if (!validSize(bytes)) return "0 B";']],
];

async function runSuite(cwd, tests) {
  const files = tests.map((name) => `test/${name}.test.mjs`);
  await run(process.execPath, ["--test", "--test-reporter=tap", ...files], { cwd });
}

async function checkMutations(cwd) {
  // 在仓库内建副本以复用已安装的依赖。测试文件使用相对路径加载副本中的源码。
  for (const entry of ["package.json", "client.js", "lib", "locale", "test"]) {
    await cp(join(root, entry), join(cwd, entry), { recursive: true });
  }
  const baseline = new Set(Object.values(targets).flatMap(([, tests]) => tests));
  await runSuite(cwd, [...baseline]);

  let killed = 0;
  for (const [name, [find, replace], target = "client"] of MUTANTS) {
    const [path, tests] = targets[target];
    const file = join(cwd, path);
    const source = await readFile(file, "utf8");
    if (find === replace || !source.includes(find)) {
      console.log(`SKIP ${name} —— 未匹配可用的变异位置`);
      continue;
    }

    await writeFile(file, source.replace(find, () => replace), "utf8");
    await run(process.execPath, ["--check", file], { cwd });
    try {
      await runSuite(cwd, tests);
      console.log(`SURVIVED ${name}`);
    } catch (error) {
      // 启动失败、进程被终止等基础设施异常不能算成有效断言。
      if (error.code !== 1 || !/^# fail [1-9]/m.test(error.stdout)) throw error;
      console.log(`killed ${name}`);
      killed += 1;
    } finally {
      await writeFile(file, source, "utf8");
    }
  }

  const survived = MUTANTS.length - killed;
  console.log(`\nkilled ${killed} / survived ${survived}`);
  if (survived) process.exitCode = 1;
}

const cwd = await mkdtemp(join(root, ".mutations-"));
try {
  await checkMutations(cwd);
} finally {
  await rm(cwd, { recursive: true, force: true });
}
