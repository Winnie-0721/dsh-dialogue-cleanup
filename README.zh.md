<h1 align="center">dsh-dialogue-cleanup</h1>

<p align="center">
  <a href="https://www.npmjs.com/package/dsh-dialogue-cleanup"><img alt="npm version" src="https://img.shields.io/npm/v/dsh-dialogue-cleanup?label=npm" /></a>
  <a href="https://www.npmjs.com/package/dsh-dialogue-cleanup"><img alt="npm downloads" src="https://img.shields.io/npm/dt/dsh-dialogue-cleanup" /></a>
  <a href="https://github.com/Winnie-0721/dsh-dialogue-cleanup/releases/latest"><img alt="GitHub release" src="https://img.shields.io/github/v/release/Winnie-0721/dsh-dialogue-cleanup" /></a>
  <a href="https://github.com/Winnie-0721/dsh-dialogue-cleanup/stargazers"><img alt="GitHub stars" src="https://img.shields.io/github/stars/Winnie-0721/dsh-dialogue-cleanup" /></a>
  <a href="LICENSE"><img alt="License: MIT" src="https://img.shields.io/github/license/Winnie-0721/dsh-dialogue-cleanup?label=License&amp;color=yellow" /></a>
  <a href="https://github.com/deepseek-ai/deepseek-harness"><img alt="DeepSeek Harness 0.4.0-0 ~ 0.5.0-0" src="https://img.shields.io/badge/DeepSeek%20Harness-%3E%3D0.4.0--0%20%3C0.5.0--0-blue" /></a>
</p>

<p align="center">
  <a href="https://dsh-plugin.org/plugins/winnie-0721/dsh-dialogue-cleanup"><img alt="dsh-plugin.org 收录" src="https://dsh-plugin.org/badges/listed.svg" /></a>
  <a href="https://awesome-dsh-plugin.com/p/Winnie-0721/dsh-dialogue-cleanup/"><img alt="awesome · DSH plugin" src="https://awesome-dsh-plugin.com/badge.svg" /></a>
  <a href="https://www.dsh.so/artifact/dsh-dialogue-cleanup/?ref=badge"><img alt="dsh.so risk" src="https://cdn.dsh.so/badge/dsh-dialogue-cleanup.svg" /></a>
</p>

<p align="center"><a href="./README.md">English</a> · <strong>简体中文</strong> · <a href="./docs/README.md">文档索引</a></p>

<p align="center"><strong>干净、安全地删除 DeepSeek Harness 会话——不用离开当前窗口，也不用重启。</strong></p>
<p align="center">官方会话菜单里一项做单条删除，设置页里一页清爽的界面做批量清理。</p>

<p align="center">
  <img src="https://raw.githubusercontent.com/Winnie-0721/dsh-dialogue-cleanup/main/docs/assets/panel.png" alt="对话清理设置面板：快捷预设、搜索、项目下拉与统一会话列表" width="820" />
</p>

<p align="center">
  <a href="#快速开始"><strong>快速开始</strong></a> ·
  <a href="#界面速览"><strong>界面速览</strong></a> ·
  <a href="#核心特性"><strong>核心特性</strong></a> ·
  <a href="#工作原理"><strong>工作原理</strong></a> ·
  <a href="#http-契约"><strong>HTTP API</strong></a> ·
  <a href="#配置项"><strong>配置项</strong></a> ·
  <a href="docs/README.md"><strong>文档索引</strong></a> ·
  <a href="docs/RELEASING.md"><strong>发布流程</strong></a>
</p>

---

## 为什么会有它

**一句话定位：删会话就该真的删掉。** DeepSeek Harness 把一条会话同时放在内存 live 条目、工作区记录、
注册表状态（置顶 / 归档）和磁盘日志里。只清掉其中一处，留下的就是一行幽灵会话、一条悬空的工作区记录，
或者一个还在悄悄占磁盘的目录。

`dsh-dialogue-cleanup` 把所有破坏性步骤交给官方 `workspaceRegistry.deleteSession(sessionId)` 协议，
事后补清派生的投影缓存并写一条如实审计。插件**不碰私有 live store**、**不手工 `rm` 会话历史目录**、
**不伪造 `api-session/removed` 事件**。删除完成后客户端会调用官方 `sessions.refresh()` 刷新侧栏，消除「未分组」幽灵行。

## 核心特性

| 能力 | 说明 |
|---|---|
| **只走官方删除协议** | 谱系保护、跨进程写锁预留（`reserveDeletion`）、后代收集与 `workspace/session-stop` 全部交给 `workspaceRegistry.deleteSession`。子代理与侧边对话（`origin: subagent` / `side`）随父删除，普通 fork 保留。 |
| **单条与批量同一实现** | 侧栏 `...` 菜单和设置页面板最终都调宿主侧同一个 `service.deleteSession`，逻辑不会漂移。 |
| **级联影响预览** | 每个确认弹窗打开时先调只读 `POST /preview`，显示预计根会话数、级联后代、被跳过项与不会被连带删除的普通分支；预览未成功前禁用确认按钮。 |
| **置顶会话保护** | 置顶行带「置顶」徽标且不可勾选；服务端删除前实时重读 `pinnedSessionIds` 二次拦截（`pinned` / `pinned-unavailable`），可用 `protectPinned` 开关。 |
| **运行中会话保护** | 宿主实时探测运行态：单条永远新鲜探测，批量共享快照最多保鲜 2 秒；运行态不可知时默认拒绝（`probe-unavailable`）。 |
| **快捷清理预设** | 6 个一键预设（空会话、当前项目已归档、已归档 ≥30/≥90 天、未活动 ≥30/≥90 天）只切候选视图、绝不自动勾选；切换预设清空勾选，手动改筛选或搜索显式退出预设。 |
| **清爽筛选工具栏** | 顶部搜索（标题 / ID / 路径）+ 项目下拉 + 可折叠「筛选」面板（状态、类型、归档、空会话[含实时隐藏条数]、置顶），平时不占版面。 |
| **存储占用查看** | 开启「统计占用」或按「占用最大」排序即可查看持久化日志的物理大小（`sizeBytes`）。默认列表零额外读取；未知大小显示 `—`（绝不伪造 `0`）并排在最后。 |
| **侧栏保持同步** | 删除完成后客户端调用官方 `sessions.refresh()` 并刷新本插件面板，消除侧栏「未分组」下的幽灵行。 |
| **结果如实与审计留痕** | 报告真实删除数（含级联）、清理的投影缓存条目数与审计状态。批量结果区分 `complete` / `degraded` / `noop` / `retry[]`，绝不把部分失败说成完整成功。 |

## 界面速览

> 截图由 `scripts/render-shot.mjs` 在 Edge 中渲染插件组件和 CSS，使用演示会话与固定的浅色主题。
> 顶部配图采用 920 CSS 像素的宽面板。下方设置页示例按 560 CSS 像素、150% 缩放生成，保留侧栏时可参考此布局。

### 1. 面板总览

顶部分段式快捷预设、搜索 + 项目选择 + 可折叠「筛选」按钮，下方是一体化列表卡片。
列表头部放「全选本页可删除项」（支持三态）和排序选择器；徽标区分 `空闲`、`运行中`、`已归档`、`置顶`、`子代理`、`侧边对话`、`未知`。
**已归档默认显示**（归档 ≠ 删除，仍占磁盘）；**空会话默认隐藏**，隐藏的条数直接写在空会话下拉的选中文字里。

设置内容区宽度达到 520 CSS 像素时，搜索、项目和筛选保持在同一行。空间有限时，预设显示短名称，悬停可查看完整说明。

<p align="center"><img src="https://raw.githubusercontent.com/Winnie-0721/dsh-dialogue-cleanup/main/docs/assets/settings.png" alt="560 CSS 像素宽的设置内容区，默认关闭日志占用统计" width="592" /></p>

### 2. 多选勾选态与批量工具条

勾选行高亮显示，运行中或已置顶的保护行复选框保持禁用；头部出现「已选 N 个 · 取消选择 · 删除所选（N）」。
选中集严格限制在当前可见页的可删除行内，翻页或切换筛选自动清理不可见勾选。

<p align="center"><img src="https://raw.githubusercontent.com/Winnie-0721/dsh-dialogue-cleanup/main/docs/assets/selected.png" alt="勾选多条会话后的批量操作状态" width="780" /></p>

### 3. 存储占用查看与按大小排序

点击 **统计占用** 可在当前页查看每条会话的日志大小，保留页码和排序。
列表上方汇总本页已知大小、已选日志大小和未知条数。横条以本页最大的日志为基准。可查看[设置页开启统计的效果](docs/assets/settings-sizes.png)。
选择 **占用最大** 会先对全部匹配会话排序，再分页。未知值显示 `—`，排在真实的 `0 B` 之后。

插件优先通过 `sessionPersistence.list()` 批量读取元数据。缺失的大小通过 `stat()` 补查，
普通查看仅补查本页，按大小排序则补查全部匹配项。同一快照最多并发补查 16 条，
15 秒内可复用，刷新或删除后失效。批量读取、等待并发名额和逐条补查共用 1.5 秒。超时后保留已知大小，其余显示为未知，`sizes.timedOut` 为 `true`。下次统计会重新查询。

<p align="center"><img src="https://raw.githubusercontent.com/Winnie-0721/dsh-dialogue-cleanup/main/docs/assets/sizes.png" alt="大小统计列与按占用最大排序界面" width="780" /></p>

### 4. 单条删除确认（含级联预览）

通过官方 `contextMenus` 数据贡献触发。使用原生 `<dialog>` + `showModal()` 进入浏览器 **top layer**（盖在设置页上方），
带焦点陷阱、busy 时 `Esc` 不关闭，点击遮罩也不会误关。

<p align="center"><img src="https://raw.githubusercontent.com/Winnie-0721/dsh-dialogue-cleanup/main/docs/assets/confirm.png" alt="带级联预览的单条删除确认框" width="560" /></p>

### 5. 批量删除确认

确认时只提交预览中的 `roots`。跳过项即使恢复可删也不会另行提交，已被父会话覆盖的子会话只随父级联。断开浏览器连接不会中止服务端已开始的批次。

<p align="center"><img src="https://raw.githubusercontent.com/Winnie-0721/dsh-dialogue-cleanup/main/docs/assets/bulk-confirm.png" alt="批量删除确认框" width="560" /></p>

### 6. 删除结果回执

报告确认删除的会话数（含级联）、清理的投影缓存条目数、审计日志路径与侧栏同步状态；审计失败会单独标出而不会谎报删除未发生。

<p align="center"><img src="https://raw.githubusercontent.com/Winnie-0721/dsh-dialogue-cleanup/main/docs/assets/result.png" alt="删除结果回执框" width="560" /></p>

## 快速开始

```sh
dsh plugin --profile web add dsh-dialogue-cleanup
```

1. **单条删除** —— 鼠标移到侧栏会话行，打开 `...` 菜单选 **删除此会话**，看清级联预览后确认。
2. **批量清理** —— 打开 **设置 → 对话清理**，用快捷预设或「筛选」缩小范围，勾选后确认删除。

> **兼容性**：DSH `>=0.4.0-0 <0.5.0-0`（已在 `0.4.1-alpha.1` 实测；依赖 `workspaceRegistry.deleteSession`）。
> 宿主半改动需**重启 DSH 进程**生效，客户端半改动不需要。npm 包与 GitHub Release 一起发布，规则见 [docs/RELEASING.md](docs/RELEASING.md)。

## 工作原理

一个 npm 包装两半：

- **宿主半** —— `lib/index.js` 是 Cordis 函数插件（只导出 `name` / `inject` / `apply`），在 `ctx.webServer` 注册 4 条 exact 路由，调用 `lib/service.js` 的 `createService`。
- **客户端半** —— `client.js` 单文件 bundle，经 `window.__ModuleLoader__.load({ id, factory })` 注册，除 `require("react")` 外零依赖。只用官方扩展点：
  - `ctx.contextMenus.register`（`target: "session"`, `order: 700`, `afterContent: true`, `separatorBefore: true`, `danger: true`）——排在官方「归档」（`order: 600`）之后。
  - `settings.section`（`id: "dialogue-cleanup"`, `order: 25`，排在 `agent-presets(20)` 之后）——入口即页面。
  - `shell.overlay` —— 确认与结果弹窗，不依赖 `layout` 服务，也不往宿主 DOM 里塞节点。

### 删除流水线

1. **权限与输入检查** —— owner Peer、同源校验、Content-Type、JSON 对象形状、体积上限与删除限流。
2. **运行态检查** —— `requireIdleSession: true`（默认）时拒绝运行中会话（`refused`）与状态不可知会话（`probe-unavailable`）。
3. **置顶保护** —— 每次删除前复检置顶集合。根或级联后代已置顶时返回 `pinned`。无法核实置顶状态或所需谱系时返回 `pinned-unavailable`。两者都不会调用官方删除。
4. **官方 `workspaceRegistry.deleteSession`** —— 完成谱系与后端能力检查、级联收集、`workspace/session-stop` 释放、跨进程写锁预留、先子后根删除与注册表清理。
5. **投影缓存清理** —— 优先调已打开的 `session_projcache` 域表 `deleteMany`（不可用时走带路径/符号链接守卫的文件回退）。批量在循环结束后按 `deletedIds` 并集合并清理一次，**先清缓存再算汇总计数**（防止误报 `allComplete`）。
6. **审计与侧栏同步** —— 向 `<DSH_HOME>/logs/dialogue-cleanup.jsonl` 追加精简 JSONL（审计失败只标 `partial/degraded`，不回滚删除也不谎报），客户端调官方 `sessions.refresh()` 更新侧栏。

### 批量结果与重试

| 字段 | 含义 |
|---|---|
| `requested` / `duplicates` / `total` | 提交条数 / 去重条数 / 实际处理条数 |
| `ok` / `fail` | 成功条数（含 `noop` 与降级项）/ 失败条数 |
| `complete` / `degraded` / `noop` / `partial` | 完整成功 / 有降级 / 空操作条数（计数，`partial` 与 `degraded` 同义） |
| `allComplete` | 布尔值：仅当全部处理项零失败、零降级、零 `noop` 时为 `true` |
| `deletedCount` / `cacheFiles` | 确认删除的会话总数（含后代）/ 清理的投影缓存条目数 |
| `outcomes[]` | 逐条结果：`outcome`（`deleted` / `noop` / `refused` / `blocked` / `failed`）、`complete`、`retryable`、`error` |
| `retry[]` | **只列值得重试的 ID**：已删、`noop`、置顶保护、`origin-refused`、`unsupported-backend` 和 `cleanup-unavailable` 都不会进入重试列表 |

## HTTP 契约

前缀：`/api-ext/dialogue-cleanup`。所有路由都要求 `peer.principal.kind === "owner"` 并通过同源校验。
信封格式：`{ ok: true, value }` 或 `{ ok: false, error: { code, message, hint? } }`。

| 方法 | 路由 | 请求参数 | 说明 |
|---|---|---|---|
| `POST` | `/delete` | `{ sessionId }` 或 `{ sessionIds: [...] }`（1–200 条） | 按请求限流；单条失败映射 `STATUS`（`refused`/`origin-refused`/`unsupported-backend`/`release-timeout`/`session-owned` 为 409，`bad-request` 为 400，限流 429，后端异常 500；未列出的保护类错误码回退 500）；不存在的会话返回幂等 `noop`。 |
| `GET` / `POST` | `/list` | `query`、`project`、`running`、`archived`、`blank`、`kind`、`pinned`、`preset`、`lastActivityBefore`、`lastActivityAfter`、`page`、`pageSize`、`sort`（`activity` / `created` / `size`）、`includeSize`、`refresh` | 返回带 `deletable` / `blockedReason` / `pinned` / `classification` / `titleState` / `sizeBytes` 的行。`sizes.knownTotalBytes` 仅汇总本页已测日志。非对象 JSON 请求体返回 400。 |
| `POST` | `/preview` | `{ sessionIds: [...] }`（1–200）或 `{ sessionId }` | 只读级联预览：不扣删除限流配额、不写审计、不调 `deleteSession`。仅当 `corpusReady: true` 时才能在弹窗确认，否则提示重试。返回 `roots`、`rootCount`、`descendantCount`、`totalCount`、`descendants`、`nonCascadeChildren`、`skipped` 和 `nonAtomic: true`。 |
| `GET` | `/status` | — | 插件版本、能力探测、配置、运行路径与审计状态。 |

### `titleState` 与级联规则

`titleState` 区分 `ready` / `blank`（从未有用户消息）/ `empty`（宿主确认无标题）/ `unread`（预算外或读取失败，可重试）；
只有 `empty` 与 `unread` 行显示原始会话 ID。级联判定严格对齐官方 `origin`：只有 `subagent` 和 `side` 算后代，
普通 fork（有 `parentSession` 但无 `subagent`/`side` origin）归为 `main` 并带 `forkLineage: true`，在预览里列入「不连带删除」。

## 配置项

`Config` 是原生 `@deepseek-ai/schemastery` 节点，带中英 `{ zh, en }` 说明，遇到未知配置键会响亮报错。
补丁配置里的 `config` **是整体替换**——要写全你想保留的字段。

| 键名 | 默认值 | 含义 |
|---|---|---|
| `maxBodyBytes` | `65536` | 请求体字节上限 |
| `readTimeoutMs` | `10000` | 读请求体超时（毫秒） |
| `audit` / `auditPath` | `true` / `""` | 审计 JSONL 开关与路径（默认 `<DSH_HOME>/logs/dialogue-cleanup.jsonl`，必须在 `DSH_HOME` 内；每次写前校验祖先 `realpath` 防符号链接/junction 逃逸） |
| `auditMaxBytes` | `4194304` | 轮转阈值（4 MiB），`0` 关闭轮转；检查大小、轮转与追加在同一条串行队列里执行 |
| `auditRotateKeep` | `3` | 保留的 `.1` … `.N` 历史份数 |
| `rateLimitPerMinute` | `60` | 每分钟删除请求上限（一次批量算一次），`0` 不限 |
| `requireIdleSession` | `true` | 本地运行态安全阀；关掉后由官方 `workspace/session-stop` 负责释放 |
| `protectPinned` | `true` | 保护置顶根和置顶级联后代，无法核实时拒绝删除 |
| `matchAlternateIdSpelling` | `true` | 带守卫地探测投影缓存的另一种 `session-` 拼写 |
| `removeProjectionCache` | `true` | 官方删除后补删投影缓存 |
| `titleCacheTtlMs` | `300000` | 标题折叠缓存 TTL（毫秒），`0` 关闭跨请求缓存 |
| `titleFetchConcurrency` | `8` | 标题折叠分片并发数 |
| `titleLimit` | `100` | 每页新读标题预算；已缓存标题零 IO 照常填入（`0` 只跳过本页新读取） |
| `titleSearchLimit` | `40` | 搜索专用的独立标题预算，超出预算的未缓存行计入 `titles.truncated` 并显示在底部 |
| `runningProbeTtlMs` | `1000` | 保留旧配置名：`>0` 批量共享批前快照（最多保鲜 2 秒后自动重探），`0` 逐条重探 |

旧配置 `confirmInUi` 和 `clearRegistryRecords` 已退役：若旧 `cordis.patch.yml` 还留着它们，加载时会剥离并打印弃用提示，不会导致启动失败。

## 已知限制

- **依赖官方删除协议**：宿主若没有 `workspaceRegistry.deleteSession`，插件返回 `cleanup-unavailable`，不会回退手删目录；声明不支持删除的后端（如 SQLite 共享历史段）返回 `unsupported-backend`。
- **预览非跨进程原子快照**：`/preview` 反映当前时刻的快照，真正执行时官方 `deleteSession` 会重新计算删除集合，弹窗里会明确提示这一点。
- **置顶保护覆盖多级子代理和侧边对话**。普通分叉和回退分支不会随父删除，在这些分支上置顶不会阻止父会话删除。显式关闭 `protectPinned` 后，预览会提示哪些置顶子会话将被连带删除。
- **大小统计只是日志体积，不等于释放空间**：`sizeBytes` 来自持久化日志物理大小（不含投影缓存与附件），带 15 秒短缓存并在删除后失效。不支持大小的后端或未落盘会话显示 `—`（未知），绝不用 `0` 冒充。
- **没有回收站或一键撤销**：删除是物理删除。可逆的整理请先用官方侧栏的「归档」；插件刻意不做私有回收站。
- **截图固定浅色主题**：截图来自真实组件与真实 CSS + 演示数据，不是运行中 GUI 的照片。

## 开发与验证

```sh
npm ci --no-audit --no-fund

# 语法检查 + 全部单元 / 契约 / 渲染 / 回归测试
npm run check
npm test

# 官方删除协议隔离验收（在系统临时目录装钉版本的官方包 + 临时 DSH_HOME，跑完自动清理）
npm run verify:official:ci

# 变异测试（在隔离临时副本里跑；CI 要求 survived === 0）
node test/mutate-tokens-official.mjs

# 本地发布门禁（不升版本、不发包）
pwsh -File scripts/release.ps1 -LocalOnly

# 检查设置页布局并重新生成 8 张配图
node scripts/render-shot.mjs
```

截至本文编写，本地测试套件为 **23 个文件、350 条测试**。
CI（`.github/workflows/ci.yml`）在 Windows / Ubuntu 和 Node 22 / 24 矩阵上运行，断言
`MIN_TESTS=260`、`MIN_TEST_FILES=20`、纯 LF 行尾（`test/eol.test.mjs`），并配有独立的
`mutation`（变异）与 `official-protocol`（官方协议隔离验收）任务。

> 请用 `npm test`（`scripts/run-tests.mjs`），不要用 `node --test "test/**/*.test.mjs"`——glob 展开需要 Node 22+，而 `engines.node` 声明支持 Node 20+。

## 目录结构

| 路径 | 作用 |
|---|---|
| `lib/index.js` | Cordis 宿主入口：注册 `/delete`、`/list`、`/preview`、`/status` 四条路由 |
| `lib/service.js` | `createService`：删除事务、置顶/运行态守卫、审计与投影缓存清理 |
| `lib/preview.js` | `buildDeletionPreview`：对齐官方 `origin` 规则的纯函数级联预览 |
| `lib/presets.js` | `expandPreset` / `matchesPresetRules`：快捷清理预设展开与安全规则 |
| `lib/session-list.js` | 会话语料快照、筛选、预设、分页与标题缓存 |
| `lib/session-sizes.js` | 日志大小快照、并发补查与当前页统计 |
| `lib/batch.js` | 批量去重、共享运行态快照、合并缓存清理与结果汇总 |
| `lib/host.js` | 宿主服务查找、运行态探测、归档/置顶读取与能力检测 |
| `lib/artifacts.js` | 投影缓存文件回退清理与路径/符号链接包含校验 |
| `lib/http.js` | owner/同源校验、流式 JSON 读体上限与 HTTP 状态码映射 |
| `lib/config.js` | 原生 Schemastery `Config` schema 与默认值 |
| `lib/audit.js` | 串行队列、轮转安全、带 `realpath` 守卫的 JSONL 审计写入 |
| `client.js` | 客户端半：菜单项、设置页面板、`<dialog>` 弹窗与样式 |
| `scripts/render-shot.mjs` | 渲染真实组件树并生成 README 配图 |
| `scripts/release.ps1` | 版本递增、本地门禁与 CI 发布辅助 |
| `docs/README.md` | 文档索引（当前文档、详情页文档、历史归档与配图说明） |
| `docs/RELEASING.md` | 版本规则与 OIDC 发布流水线 |
| `docs/DETAIL.md` / `docs/DETAIL.zh.md` | 插件市场展示用的简短详情文档 |
| `docs/archive/` | 历史验收、整改与性能报告归档（索引见 `docs/archive/README.md`）；结论只反映各自写作时的版本 |
| `docs/assets/` | README 配图（真实组件渲染生成，用 `npm run shots` 重新生成） |

## License

MIT