<h1 align="center">dsh-dialogue-cleanup</h1>

<p align="center"><a href="./README.md">English</a> · <strong>简体中文</strong></p>

<p align="center">
  <a href="https://www.npmjs.com/package/dsh-dialogue-cleanup"><img alt="npm version" src="https://img.shields.io/npm/v/dsh-dialogue-cleanup?label=npm" /></a>
  <a href="https://www.npmjs.com/package/dsh-dialogue-cleanup"><img alt="npm downloads" src="https://img.shields.io/npm/dt/dsh-dialogue-cleanup?label=downloads%20total" /></a>
  <a href="https://github.com/Winnie-0721/dsh-dialogue-cleanup/releases/latest"><img alt="GitHub release" src="https://img.shields.io/github/v/release/Winnie-0721/dsh-dialogue-cleanup" /></a>
  <a href="https://github.com/Winnie-0721/dsh-dialogue-cleanup/stargazers"><img alt="GitHub stars" src="https://img.shields.io/github/stars/Winnie-0721/dsh-dialogue-cleanup" /></a>
  <a href="LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/License-MIT-yellow.svg" /></a>
  <a href="https://github.com/deepseek-ai/deepseek-harness"><img alt="DeepSeek Harness 0.4.0-0 ~ 0.5.0-0" src="https://img.shields.io/badge/DeepSeek%20Harness-%3E%3D0.4.0--0%20%3C0.5.0--0-blue" /></a>
  <a href="https://dsh-plugin.org/plugins/winnie-0721/dsh-dialogue-cleanup"><img alt="Listed on dsh-plugin.org" src="https://dsh-plugin.org/badges/listed.svg" /></a>
  <a href="https://awesome-dsh-plugin.com/p/Winnie-0721/dsh-dialogue-cleanup/"><img alt="awesome · DSH plugin" src="https://awesome-dsh-plugin.com/badge.svg" /></a>
</p>

<p align="center"><strong>在运行中的 DeepSeek Harness Web 界面里删掉会话 —— 不用重启，也不用离开当前窗口。</strong></p>
<p align="center">会话行 <code>...</code> 菜单里一项做单条删除，另有一页批量管理面板挂在设置页里。</p>

<p align="center">
  <img src="https://raw.githubusercontent.com/Winnie-0721/dsh-dialogue-cleanup/main/docs/assets/panel.png" alt="设置页里的批量管理面板：搜索、五组筛选、逐行状态徽标与 10 行会话" width="760" />
</p>

<p align="center">
  <a href="#快速开始"><strong>安装</strong></a> ·
  <a href="#界面速览">界面</a> ·
  <a href="#它怎么实现的">实现</a> ·
  <a href="docs/RELEASING.md">发布流程</a> ·
  <a href="https://github.com/Winnie-0721/dsh-dialogue-cleanup/releases/latest">Releases</a>
</p>

## 为什么会有它

**一句话定位：删会话就该真的删掉。** DeepSeek Harness 把一条会话同时放在四个地方 ——
内存 live 条目、工作区记录、注册表残留（pin / archive）、以及磁盘上的目录。只清掉其中一处，
留下的就是一行幽灵会话、一条过期的工作区记录，或者一个还在悄悄占磁盘的目录。
下面每一条，都是这个定位的具体落实：

- **一个不可逆操作，只实现一次。** 删除逻辑在宿主（`lib/service.js` 的 `deleteSession`），
  由两个薄适配层通向它 —— HTTP 契约与 slot UI —— 因此单条删除与批量删除**不可能各自漂移**。
- **运行中的会话是「拒绝」，不是「猜」。** `deletable` 由宿主判定，UI 不去猜；宿主会拒的，界面根本不给选。
- **置顶会话保护（CLEAN-02）。** 已置顶会话显示「置顶」徽标、不可在面板勾选；服务端删除前实时读取 `workspaceRegistry.pinnedSessionIds` 二次校验，置顶目标返回 `pinned`、置顶状态不可读返回 `pinned-unavailable`，绝不调用官方删除。保护只针对直接选中的根会话；未置顶的父会话仍可删除（其子代理随父级联）。如需关闭可设 `protectPinned: false`。
- **快捷清理规则（CLEAN-01）。** 面板筛选栏上方提供 6 个快捷胶囊：「空会话」「已归档 ≥30 天」「已归档 ≥90 天」「当前项目已归档」「未活动 ≥30 天」「未活动 ≥90 天」。**只切换候选视图，绝不自动勾选**；切换预设或点回「全部会话」都会清空当前勾选，手动修改下拉框或搜索词会自动退出快捷预设（避免看不见的叠加规则）。所有预设统一排除**运行中、已置顶（含置顶状态不可读）、身份不明（unknown）**的会话；时间阈值基于最后活动时间（`updatedAt` 回退 `createdAt`，缺失时间一律不当过旧，含边界）；「当前项目已归档」必须先选定具体项目，绝不退化为全库归档。单条与批量删除端点本身未做任何改动。
- **删除前级联预览（CLEAN-03）。** 确认弹窗打开时调用只读 `POST /preview`，按官方 `collectDeletionSet` 规则（仅 `origin` 为 `subagent` 或 `side` 的后代级联，普通 fork 不级联）列出「根 N 条 + 后代 M 条」、明确跳过原因和不会被连带删除的普通分支。父子同选时收缩为极大根不重复删。预览失败或没有有效目标时，「永久删除」按钮保持禁用；预览本身不写审计、不执行删除，并如实提示执行时官方会重新计算集合。
- **已归档默认仍然显示。** 归档**不等于**删除：归档会话照样占磁盘，默认藏起来恰好会藏掉你想清理的那些。
  （官方侧栏默认隐藏；这里是三选一 —— `隐藏已归档` / `全部对话` / `仅显示已归档`，且**默认显示已归档**。）
- **空会话默认隐藏**（照官方侧栏）。空会话 = 从未收到过任何用户消息的会话：日志只有五个
  初始化事件（约 588 字节），既没有 `user/message` 也没有 `session/title`，本来就无标题可显示。
  它们数量往往远多于真会话（某宿主 254 条里 199 条），一行一条正是过去把面板刷成一片
  `（无标题）` 的原因。官方侧栏 `sessionVisible()` 写的是
  `if (session.blank && session.id !== current) return false;`。这里是三选一 ——
  `隐藏空会话` / `全部` / `仅显示空会话`，**默认隐藏**；另给两个显式档位，是因为清理磁盘才是
  本插件的职责，空会话仍需能被批量删掉。列表返回 `blank: { filter, total, hiddenInView }` ——
  `total` 是**全库**口径（同 `archived.total`），`hiddenInView` 是**本视图**在其它筛选生效后
  实际藏掉的条数。条数直接写在**下拉框自己的选中文字**里（`隐藏空会话（7 条）`），所以数字永远
  描述用户正在看的这个列表，而且同一件事只在一处出现 —— 不再另起一条「已隐藏 N 条」的常驻横条
  把下拉已经说过的话再说一遍。一键即可切换档位，任何东西都不会「悄悄消失」。
- **子代理行明确标注。** 官方侧栏把 `origin: 'subagent'` 的行整个藏起来，所以一旦这些行出现
  （kind = 子代理 / 全部），每一行都会显式打上徽标 —— 子代理会话绝不能看起来像普通对话。
- **它如实汇报做了什么。** 结果框给出确认删除的 `deletedIds` 数量（含级联删掉的子代理/侧边对话后代）、
  通过官方存储域实际清理的投影缓存条数，以及审计日志路径（或明确提示 `audit.ok=false`）。每条失败原因**原样保留**。
- **错误码是语义正确的。** 请求与传输层错误用真实 HTTP 状态码：400 / 403 / 404 / 405 / 429 / 500
  （非 owner 403、限流 429、请求体非法 400）。安全阀或官方删除协议在合法请求内的业务拒绝返回 HTTP 200，
  信封里 `ok: false` 并附明确业务码（批量模式按逐条 outcome 返回），绝不假报成功。

## 界面速览

**批量面板（设置 → 对话清理）** —— 支持按标题、会话 id 或项目路径搜索，以及项目 / 状态 / 会话类型 /
归档 / 空会话五组筛选、排序与分页。逐行徽标区分 `空闲` / `运行中` / `已归档` / `子代理` / `未知`，
`运行中` 的行不可勾选。归档会话**默认显示**；空会话默认隐藏，藏掉的条数直接写在空会话筛选框的选中文字里。

<p align="center">
  <img src="https://raw.githubusercontent.com/Winnie-0721/dsh-dialogue-cleanup/main/docs/assets/panel.png" alt="设置页里的批量管理面板" width="760" />
</p>

**单条删除确认框（来自侧栏菜单）** —— 由官方 `contextMenus` 数据贡献触发。浮层是
**原生 `<dialog>` + `showModal()`** 驱动，进入浏览器 **top layer**，能盖在打开它的设置面板之上；
具备焦点管理与 busy 时不响应 `Esc` 的保护。点击遮罩**故意不关闭**（关闭路径为显式「取消」、右上角关闭按钮或 `Esc`）。

<p align="center">
  <img src="https://raw.githubusercontent.com/Winnie-0721/dsh-dialogue-cleanup/main/docs/assets/confirm.png" alt="单条删除确认框：永久删除警告、会话 id，以及「取消」/「永久删除」按钮" width="520" />
</p>

**批量删除确认框** —— 勾选多行后一次性作为**一个** `POST /delete` 请求（`sessionIds`）提交。
弹窗明确提示：批次已在服务端开始执行，关闭窗口或断开连接不会中止服务端批次；不伪造「正在处理第几条」的假进度。

<p align="center">
  <img src="https://raw.githubusercontent.com/Winnie-0721/dsh-dialogue-cleanup/main/docs/assets/bulk-confirm.png" alt="勾选 3 条会话后的批量删除确认框" width="520" />
</p>

**删除结果框** —— 展示官方删除结果的真实数字：已删除会话数（含级联后代）、经官方存储域清理的投影缓存条目数，
以及审计日志落盘路径（若审计写入失败则直接标红提示原因）。

<p align="center">
  <img src="https://raw.githubusercontent.com/Winnie-0721/dsh-dialogue-cleanup/main/docs/assets/result.png" alt="删除结果框：已删除会话数、已清理投影缓存条目与审计路径" width="520" />
</p>

> 四张截图都由 `scripts/render-shot.mjs` 从**真实组件树 + 真实 CSS** 生成（真实调用 `contextMenus` 回调、
> 勾选行复选框与「永久删除」按钮走完整组件流程），再用无头 Edge 栅格化 —— 不是手画的示意图；
> 但也**不是**在运行中的 GUI 里拍的照片，详见下面的[已知限制](#已知限制)。

## 快速开始

```sh
dsh plugin --profile web add dsh-dialogue-cleanup
```

1. **单条删除** —— 鼠标移到侧栏的会话行，打开 `...` 菜单选 **删除此会话**。
   确认框弹出后确认，即调用官方 `workspaceRegistry.deleteSession` 协议删除会话及其子代理/侧边对话后代。
2. **批量删除** —— 打开 **设置 → 对话清理**。勾选若干行（或「全选本页可删除项」），一次请求删完。
3. 宿主半改动需要**重启** DSH 进程；客户端半不需要（见 [docs/RELEASING.md](docs/RELEASING.md) 的表）。

> 兼容 DSH **>=0.4.0-0 <0.5.0-0**（已在 DSH **0.4.1-alpha.1** 实测验证；依赖官方 `workspaceRegistry.deleteSession`）。npm 包与 GitHub Release 一起发布；
> 版本号规则与发布链路见 [docs/RELEASING.md](docs/RELEASING.md)。

## 它怎么实现的

一个 npm 包同时装两半，按官方插件规范装进宿主：

- **宿主半（仓库进程）** —— `lib/index.js` 是 Cordis 函数插件，只具名导出
  `name` / `inject` / `apply`；它注册一条 `ctx.webServer` 前缀路由，删除实现全部留在
  `lib/service.js`。磁盘删除与路径约束在 `lib/artifacts.js`，审计在 `lib/audit.js`。
- **客户端半（浏览器）** —— `client.js`，单文件 bundle，经
  `window.__ModuleLoader__.load({ id, factory })` 注册，**除 `require("react")` 外零依赖**。
- **入口使用官方扩展点与数据贡献，不手搓宿主 DOM：**
  - `ctx.contextMenus.register`（`id: "session.dialogue-cleanup.delete"`、`target: "session"`、`order: 700`、 `afterContent: true`、`separatorBefore: true`、`danger: true`） → 向官方会话菜单贡献动作项，排在官方归档项（`order: 600`、`afterContent`）之后；其 `run` 回调打开确认弹窗。`contextMenus` 在客户端 `inject` 中硬依赖。
  - `settings.section`（`id: dialogue-cleanup`，`order: 25`，排在官方
    `account(-10) / general(0) / models(10) / plugins(15) / agent-presets(20)` 之后）
    → 入口**和**面板。一个注册项 = 设置里的一页，内容渲染在设置面板的**内容列**里。
- **面板因此不需要 `layout` 服务**，也不往 `main` / `sidebar` 抢位置 ——
  少一个可选依赖、少一处降级分支。
- **弹窗挂在 `shell.overlay`，样式表跟着组件走。** 确认框 / 结果框注册在 `ctx.slots.inject("shell.overlay", ...)`，
  并把 `<style>` 渲染在**自己的树里**，因此不依赖设置页是否处于打开状态。

### 删除流程（官方 workspaceRegistry.deleteSession 协议）

本插件不再自行摘除私有 live store、不再手工 `rm` 会话历史目录，也不伪造 `api-session/removed` 广播。
删除统一委托给宿主公开的 `workspaceRegistry.deleteSession(sessionId)`：

1. **本地安全阀（可选）** —— `requireIdleSession: true`（默认）时先拒绝运行中的会话（409 `refused`）；关闭后交给官方释放机制。
2. **官方删除协议** —— 依次执行：根会话存在性检查、`WorkspaceSessionDeleteOriginError` 子代理谱系保护、`sessionPersistence.capabilities().delete` 后端能力检查、收集子代理/侧边对话后代、广播 `workspace/session-stop` 并等待释放（超时抛 `WorkspaceSessionReleaseTimeoutError`）、通过 `reserveDeletion` 获取跨进程写锁（被其他进程占用抛 `SessionAlreadyOwnedError`）、先删后代再删根、只把确认消失的 ID 从注册表与工作区归属中抹掉、广播 `workspace/session-deleted`。
3. **补删派生投影缓存** —— 借用宿主已打开的官方存储域 `storageDomain.get('session_projcache').table('sessions')` 对全部确认删除的 `deletedIds`（含级联后代）调 `deleteMany`，同时清掉内存表行与磁盘 JSON 文件（绝不 `open`/`close` 宿主域）。仅当域表不可用时才回退到带路径/符号链接与对偶拼写守卫的文件补删（同样覆盖全部 `deletedIds`）。批量删除在整批循环结束后把全部 `deletedIds` 去重汇总，统一清理一次缓存。
4. **写审计日志** —— `<DSH_HOME>/logs/dialogue-cleanup.jsonl`。

**错误映射**：官方错误类会映射为明确 HTTP 状态码与业务码：`origin-refused`（409）、`unsupported-backend`（409）、`release-timeout`（409）、`session-owned`（409）、`delete-failed`（500）；会话不存在映射为幂等 `noop`（`nothingDeleted: true`）。插件绝不向 `api-session/removed` 手动发事件。官方删除未驻留内存的会话时宿主不会下发 `api-session/removed`（仅工作区归属被移除），若客户端会话目录不刷新，旧行会落入侧栏「未分组」；因此客户端在删除成功后主动调用宿主官方客户端 `sessions.refresh()` 拉取最新会话基线，自动移除侧栏幽灵行，同时强制刷新本插件面板列表。

**权限与同源**：HTTP 路由（`/api-ext/dialogue-cleanup/{delete,list,status}`）除了同源检查，还强制校验 `peer.principal.kind === 'owner'`，非 owner 一律 403 `forbidden`。`POST /list` 会真正解析 JSON 请求体。

#### 删除是不可逆的

没有回收站、没有撤销。确认框里明说这一点；点击遮罩不会关闭，删除执行中（busy）`Esc` 与取消按钮被禁用。
`运行中` 的行不可勾选 —— 宿主会拒的，界面根本不给选。

### 批量删除部分失败时怎么重试

批量结果是逐条的，不会因为一条失败就整批回滚。返回里有：

| 字段 | 含义 |
|---|---|
| `requested` / `duplicates` / `total` | 你提交了几条 / 其中重复几条 / 实际处理几条（重复 id 已去重） |
| `ok` / `fail` | 成功 / 失败条数 |
| `complete` / `degraded` / `noop` / `partial` | **数量（非布尔值）**：完整成功数 / 成功但有降级数 / 什么都没删到数（`partial` 是 `degraded` 的兼容别名） |
| `allComplete` | 布尔值：整批全部完整成功（无降级、无失败、无 noop）才为 `true` |
| `deletedCount` / `cacheFiles` | 整批确认删除的会话总数（含后代） / 整批统一清理的投影缓存条数 |
| `outcomes[]` | 逐条：`outcome`（`deleted`/`noop`/`refused`/`blocked`/`failed`）、`complete`、`retryable`、`error` |
| `retry[]` | **只含值得重试的 id**；已完整删除、`noop`、`origin-refused`（父会话未删）、`unsupported-backend`、`cleanup-unavailable` 均不在内 |
| `degradations[]` | 逐条降级明细（`sessionId` + `step` + `reason`） |

**重试方法**：把 `retry` 数组原样作为下一次 `sessionIds` 提交即可 ——
不要重跑整批，那样会把已完整成功的条目再做一次无意义的操作。
因运行中被拒（`refused` 且非 `origin-refused`）的条目要先停止那个会话再重试；
`origin-refused` 需要**先删除其父会话**（或连同父会话一起删）才解除子代理谱系限制；
`noop` 的条目**不需要**重试（它本来就不存在）。

已废弃配置键 `confirmInUi` 与 `clearRegistryRecords` 不再生效（此前也不影响真实行为）。老用户的 `cordis.patch.yml` 若仍残留这两个键，插件加载时会剥离并打印一次废弃提示，**不会**因「未知配置项」拒绝启动；设置表单也不再显示这两个开关。

## HTTP 契约

| 方法 | 路径 | 用途 |
|---|---|---|
| `POST` | `/api-ext/dialogue-cleanup/delete` | `{ "sessionId": "..." }` 删一条；`{ "sessionIds": [...] }` 批量删（宿主逐条走同一个 `deleteSession`，返回逐条结果） |
| `POST`/`GET` | `/api-ext/dialogue-cleanup/list` | 会话行，带 `deletable` / `blockedReason` / `classification` / `titleState`（`POST` 传 JSON 筛选体，支持 `query`/`project`/`running`/`archived`/`blank`/`kind`/`page`/`pageSize`/`sort`） |
| `GET` | `/api-ext/dialogue-cleanup/status` | 能力、配置、运行时路径 |

信封：`{ ok: true, value }` / `{ ok: false, error: { code, message, hint? } }`。

每行带 `titleState`，用来区分 `title` 为空的**四种**不同成因。把它们压成一句「（无标题）」
正是一屏看起来像坏了的原因：

| `titleState` | 含义 | 重试有用吗 |
|---|---|---|
| `ready` | 有标题 | — |
| `blank` | `blank: true` —— 从未收到过用户消息（日志只有初始化事件） | 没用，它本来就不该有 |
| `empty` | 有内容，但宿主明确答复没有标题（例如只跑了 `turn/start` → `turn/end` 的子代理会话） | 没用 |
| `unread` | 有内容，本次没读到（超出 `titleLimit` 预算，或读取失败） | 有用 |

`empty` 靠 `titleConfirmed` 集合支撑，只收宿主**成功答复过**的 id，所以「超预算」或「这一批
RPC 失败」永远不会被伪装成「本来就没有标题」。客户端据此渲染三种不同占位文案，并对
`empty` 与 `unread` 都印出会话 id（两者都是真会话，而删除不可逆），`blank` 则不印
（实测 254 条里 199 条是空会话，铺满 UUID 会把真会话淹掉）。

## 配置

所有可调项都在插件 `Config`（`lib/config.js`）里，因此用户的 patch 层能跨升级保留。
注意：匹配到的 override 会**整体替换 `config`** —— 你在意的字段要全写上。
`Config` 是原生 `@deepseek-ai/schemastery` 的 `Schema.object`（`package.json` 里的真实依赖）：
DSH 0.3 的 `dsh-client-modules` 每次激活都会按 Schemastery 节点（`type` / `dict` / `meta`）内省它，
手写的 schema 仿制品会让 Host 直接崩溃（`client-modules: object schema has no dict`）。
所有字段都是普通（非 volatile）配置。

| 键 | 默认 | 含义 |
|---|---|---|
| `maxBodyBytes` | `65536` | 请求体上限（上游：1 MiB） |
| `readTimeoutMs` | `10000` | 读体超时（上游：无） |
| `audit` / `auditPath` | `true` / `null` | 审计日志；`null` → `<DSH_HOME>/logs/...` |
| `rateLimitPerMinute` | `60` | 每分钟删除**请求**配额（一次批量算一次）；`0` 关闭 |
| `requireIdleSession` | `true` | 保守安全阀：开启时先拒绝运行中的会话；关闭后由官方删除协议负责停止与释放 |
| `matchAlternateIdSpelling` | `true` | 带守卫地探测另一种 `session-` 拼写 |
| `removeProjectionCache` | `true` | 同时删掉派生的投影缓存 |
| `protectPinned` | `true` | 置顶保护：置顶会话拒绝删除且不可在面板勾选（需先在侧栏取消置顶）；置顶状态读不到时同样保守拒绝 |
| `titleCacheTtlMs` | `300000` | 标题折叠缓存 TTL；`0` 关闭 |
| `titleFetchConcurrency` | `8` | 折叠标题时的分片并发 |
| `titleLimit` | `100` | 每页为未命中/过期行读盘取标题的预算；已缓存标题仍零 IO 填入（`0` 只停新读取，缓存标题照常显示） |
| `titleSearchLimit` | `40` | 搜索时**单独**的标题读盘预算（与 `titleLimit` 独立，不受 `titleLimit: 0` 关闭影响）；预算外未缓存行如实计入 `titles.truncated` 并显示在底部统计里 |
| `runningProbeTtlMs` | `1000` | 保留旧配置名。正值让整批共享批前快照（最多复用 2 秒，超时自动重探），`0` 让每条删除前重新探测。单条删除总是重查。列表只合并正在进行的读取。 |
| `auditMaxBytes` | `4194304` | 审计文件轮转阈值（4 MiB）。超过就把当前文件改名为 `.1`，旧的依次后推；`0` = 不轮转 |
| `auditRotateKeep` | `3` | 轮转保留的历史份数（不含当前文件）。超出该份数的最旧一份会被删除 |

### 审计日志在哪、留多久

默认写到 `<DSH_HOME>/logs/dialogue-cleanup.jsonl`（`DSH_HOME` 通常是 `~/.dsh`），
一行一条 JSONL。可用 `auditPath` 改位置，但路径会被规范化并**校验必须落在
`<DSH_HOME>` 之内**：除字符串前缀外，每次写入前还会对最近存在的祖先目录求 `realpath`
解析符号链接 / Windows junction，并拒绝写入本身是符号链接的文件。越界或链接逃逸一律
**拒绝写入并如实上报**（`audit.ok=false`），不会静默写去别处。

**并发安全**：检查大小、轮转（改名）与追加写入在同一个进程内串行队列里依次执行，
并发请求不会同时进入轮转去互相覆盖 `.1` 或丢掉归档。

**保留策略**：当前文件超过 `auditMaxBytes`（默认 4 MiB）就整份改名为 `.1`，
`.1→.2`、`.2→.3`，超出 `auditRotateKeep`（默认 3 份）的最旧一份删除。
所以默认最多占用约 4 份 × 4 MiB。轮转用 rename 搬走整份，**不会截断正在写入的日志**；
轮转失败时**不阻断写入**（日志继续长总比丢审计好），只把 `rotateError` 作为降级返回。

**字段最小化**：一行只写诊断必需字段（时间 / 操作 / actor / phase / sessionId /
结果码 / 文件与缓存计数 / 耗时 / 降级步骤）。整份 `runtime`、会话标题、全量路径数组
**都不写** —— 旧实现把那些都塞进一行，实测 910 B/行；现在实测 **196 B/行**。
需要明细时按 `sessionId` 去宿主日志里查。

> 审计失败与删除结果是**两件不同的事实**：`audit.ok=false` 只表示留痕失败，
> 会进结果的 `degradations`（`step: "audit"`），但**不会**把已经执行的删除伪报成回滚。

## 已知限制

以下都是**对着真实运行时测出来的**，如实写出，而不是粉饰：

- **依赖官方删除协议与宿主版本下限。** 必须存在 `workspaceRegistry.deleteSession`（声明 `engines.dsh` 为 `>=0.4.0-0 <0.5.0-0`）。若宿主缺失该服务，插件返回 `cleanup-unavailable` 明确拒绝，绝不退回操作私有 store 或手工删除目录。
- **运行中会话的默认安全阀。** `requireIdleSession` 默认开启，运行中的会话先被拒；关掉后由官方 `workspace/session-stop` 负责停止代理、定时任务（`dsh-schedule`）与后台任务（`dsh-jobs`）。跨进程写锁由官方 `sessionPersistence.reserveDeletion` 预留；若其他进程（如另一 CLI）正持有写锁，官方会抛 `SessionAlreadyOwnedError` 并在任何状态改动前拒绝。
- **持久化后端限制。** SQLite 等不支持删除的持久化后端（`capabilities().delete === false`）会返回 `unsupported-backend`（409）而非假成功。
- **投影缓存补删的守卫。** 域表模式下 `deleteMany` 只删确认的 `deletedIds` 以及「域表中确实存在、且不属于其它持久化会话」的对偶 `session-` 拼写；回退文件模式下若会话语料不可读（守卫不可用），一律不碰对偶拼写。符号链接与越界真实路径一律不删。
- **删除路径不吃陈旧运行态缓存。** 单条删除实时探测运行态；批量删除共享批前快照但最多保鲜 2 秒，过期自动重探，设 `runningProbeTtlMs: 0` 则每条都重新探测。开启 `requireIdleSession` 时，若会话列表与 `agents` 状态均不可读（无法排除运行占用），插件保守返回 `probe-unavailable`（批量归类为可重试失败）而不是默认空闲放行。
- **截图是真实渲染输出，不是在跑着的 GUI 里拍的照片。** 它们来自真实组件树 + 真实 CSS，
  无头栅格化；主题令牌固定为浅色，行数据是演示用的假会话。
  面板在真实主题下的样子，本仓库没有拍过。

## 开发与验收

```sh
# 安装唯一的运行时依赖（@deepseek-ai/schemastery，版本由 package-lock.json 钉住）
npm ci --no-audit --no-fund

# 全套门禁：node --check + 契约/渲染/发布等回归套件
node scripts/run-tests.mjs

# 只跑发布门禁（不改版本、不打包、不发布）
pwsh -File scripts/release.ps1 -LocalOnly

# 官方删除协议隔离验收（在系统临时目录安装钉版本的官方包 + 临时 DSH_HOME，不碰真实会话）
npm run verify:official:ci

# 用真实组件树重新生成四张文档截图
node scripts/render-shot.mjs

# 手动辅助脚本（不进入默认 CI）
npm run bench:list          # 合成数据列表性能基准
npm run bench:real          # 连真实运行中的 DSH（DC_BASE）跑基准
npm run verify:official     # 官方协议隔离验收（需本机安装对应版本 DSH）
```

> 不要写成 `node --test "test/**/*.test.mjs"`：**glob 展开是 Node 22+ 才有的**，
> 而 `engines.node` 声明 `>=20`。在 Node 20 上这句会直接报
> `Could not find '.../test/**/*.test.mjs'`。`scripts/run-tests.mjs` 由 Node 自己枚举
> `test/*.test.mjs` 再交给 `node --test`，三个版本、两个平台行为一致（CI 已覆盖）。

当前共 **288 条测试 / 20 个文件**（无文件符号链接权限的环境下个别平台相关用例允许 `t.skip`；CI 以 `MIN_TESTS=260` / `MIN_TEST_FILES=20` 为下限守门）：

| 套件 | 覆盖 |
|---|---|
| `contract.test.mjs` | 宿主 ↔ 客户端契约与 slot 声明（最大的一套） |
| `service.test.mjs` | `deleteSession` 端到端行为与否决路径 |
| `fault-injection.test.mjs` | **逐步骤故障注入**：磁盘/内存/工作区/审计/通知分别失败时不得冒充完整成功；含 §4.1 删除前二次确认竞态、§4.2 身份查询失败可观测、§4.3 链接跳过可观测、对偶拼写红线、junction 越界（静态 + 竞态） |
| `isolated-integration.test.mjs` | **隔离环境破坏性集成**：完整副作用清理、running 零改动、真实子进程 SIGKILL 中断后重启重跑、批量部分成功后重试 |
| `batch-semantics.test.mjs` | 批量语义：去重、`deleted`/`noop`/`refused`/`blocked` 可区分、精确 `retry` 清单、`allComplete` |
| `audit.test.mjs` | 审计：字段最小化、截断、轮转（含不截断正在写的日志）、并发、路径不可写/越界、禁用、配置边界 |
| `perf-regression.test.mjs` | 查询性能不退化的语义护栏：冷/热结果逐字段一致、单请求不重复读标题、N 并发只读一次、失败可恢复、指标不泄露标题与 `cwd` |
| `client.test.mjs` | 注册面、`contextMenus` 数据贡献、id、不跨包 require |
| `http-integration.test.mjs` | **真实 `node:http` 端到端**：`POST /list` 请求体筛选、超限/慢超时返回 JSON 400（非 `ECONNRESET`）、非 owner Peer 403 |
| `render.test.mjs` | 组件**真的被渲染**（React 替身）；`titleState` 四种占位必须两两可区分，`empty` 不得复用 `unread` 的措辞；凡是有默认值的筛选维度（`archived` / `kind` / `blank`）都必须真的进到请求 URL —— 只在本地 state 里改的下拉框看着完全正常，却什么都筛不到；空会话条数必须写在**下拉框自己的文字里**（只此一处、用 `hiddenInView`、不得再有重复的提示横条） |
| `artifacts.test.mjs` | 路径约束、符号链接拒绝、另一种拼写的守卫、`isRealPathInside` 正反断言 |
| `session-id.test.mjs` | id 校验（不含分隔符与点号） |
| `eol.test.mjs` | 行尾，以及每个被跟踪文件都被 git 声明为 `eol=lf` |
| `release-workflow.test.mjs` | OIDC 发布结构（**反向断言**：`pack-release.yml` 不得自带发布步骤） |
| `ps-script.test.mjs` | Windows PowerShell 5.1 的 BOM / 编码坑 |
| `project-identity.test.mjs` | 一行的项目身份是**同一个字段**：显示、筛选、下拉选项全部由它派生（有 cwd 用 cwd，否则退回 workspace 路径）；大小写/分隔符变体合并成一个选项 |
| `transaction-boundary.test.mjs` | 删除与并发的交界：标题读取在途、批量里一条被拒 + 一条非法 id、审计在途/失败、投影缓存三态（正常 / 符号链接 fail-closed / 根路径异常） |
| `regression-audit-round2.test.mjs` | **第二轮审计与缓存/标题护栏**：无 `unref` 句柄下读体超时仍触发、域表 `deleteMany` 覆盖全部 `deletedIds` 并在批量后合并一次清理、`noop` 挂回审计回执、缓存先行标题预算与 `titleLimit: 0` 独立搜索预算、`runningProbeTtlMs: 0` 严格重探、在途请求 Promise 合并（不驻留陈旧列表快照）、owner Peer fail-closed 校验与不可重试错误排除 |
| `classification.test.mjs` | 会话**分类三态**：只出现在摘要链路上的行必须回成 `unknown`，绝不能再算主会话；证据只累加不相减（字段缺失不是反证）；另有一条 handler 级用例钉住 `GET /list?kind=unknown` 穿透 HTTP 白名单 |
| `host-client-modules-compat.test.mjs` | `Config` 必须是原生 Schemastery 节点：复刻 `dsh-client-modules` 的 `topFields` / `hasSyncedFields` 与 `dsh-settings` 的 `new Schema(toJSON())` 往返，并保留「旧式手写 schema 仍会抛 `object schema has no dict`」的负向对照 |

另有 `test/integration-real.mjs`（手动连接真实宿主跑的集成脚本，非 `.test.mjs` 后缀故不并入
`*.test.mjs` 自动套件）与 `test/mutate-tokens-official.mjs`（CI 执行的变异测试，要求 survived=0）。

其中两条是**因为对应的 bug 真的发出去过、之后才被发现**才补上的：

- **`eol.test.mjs`** —— 第一次发版时，CI（`pnpm pack`）与本地（`npm pack`）打出的字节**不一样**：
  CI 里的 `icon.svg` 与 `LICENSE` 是 CRLF，因为 `.gitattributes` 只写了 `* text=auto`，
  而 GitHub 的 Windows runner 默认 `core.autocrlf=true`。
  这条测试的**第一版漏掉了它**（它扫描的是硬编码扩展名清单，于是 `*.svg` 与没有扩展名的
  `LICENSE` 完全不在视野里）；现在改为扫**所有被 git 跟踪的文件**，并用 `git check-attr`
  读**实际生效**的属性。修的过程中还顺带抓出了 `.gitignore`。
- **`release-workflow.test.mjs`** —— OIDC 信任绑定在**工作流文件名**上，
  而「把发布步骤再写一遍」正是让另一个仓库连续两次发版失败的那个 bug。
  见 [docs/RELEASING.md](docs/RELEASING.md)。

## 仓库结构

| 路径 | 内容 |
|---|---|
| `lib/index.js` | `apply(ctx, config)` —— 组装并注册宿主路由 |
| `lib/service.js` | `deleteSession` —— 唯一的删除实现（含置顶实时校验与级联预览入口） |
| `lib/preview.js` | `buildDeletionPreview` —— 只读级联影响预览（纯函数，与官方 collectDeletionSet 规则一致） |
| `lib/presets.js` | `expandPreset` / `matchesPresetRules` —— 快捷清理预设展开与安全过滤规则（纯函数） |
| `lib/host.js` | 宿主能力、运行状态与归档信息 |
| `lib/session-list.js` | 会话快照、筛选、分页与标题缓存 |
| `lib/batch.js` | 批量去重、投影缓存合并清理与结果统计 |
| `lib/artifacts.js` | 投影缓存回退清理守卫 + 路径/符号链接约束 |
| `lib/http.js` | 同源检查、请求体上限、状态码 |
| `lib/config.js` | `Config` schema 与默认值 |
| `lib/audit.js` | JSONL 审计 |
| `client.js` | Web 客户端半：`contextMenus` 菜单贡献 + `shell.overlay` 确认/结果弹窗 + `settings.section` 设置页 |
| `cordis.patch.yml` | 插入宿主半，`inject: [webServer]` |
| `.github/workflows/` | `pack-release.yml`（标签 → 门禁 → 打包 → GitHub Release）与 `publish-npm.yml`（**唯一**的 npm 发布实现，由同一次标签推送并列触发，不经 `workflow_call` 复用） |
| `docs/RELEASING.md` | 版本号规则与发布链路 |
| `scripts/release.ps1` | 版本递增 + 门禁（+ CI 打包发布） |
| `scripts/render-shot.mjs` | 重新生成文档截图 |
| `test/` | 回归测试 |
| `docs/archive/CHANGELOG-historical.md` | 更早版本的变更记录归档（不进 npm 发布包） |

## 关于上游

这是对 npm 包 `dsh-session-cleaner@1.0.2` **能力边界**的合规重写，**不是**照抄它的实现。
上文「已知限制」里的每一条，都是与它的假设不同的地方。

## 许可

MIT
