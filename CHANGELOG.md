# 变更记录

> 更早版本变更记录见 [docs/archive/CHANGELOG-historical.md](docs/archive/CHANGELOG-historical.md)（归档总索引：[docs/archive/README.md](docs/archive/README.md)）或 GitHub Releases。

## Unreleased

### 安全与数据正确性（SAFE-01/02、TEST-01、置顶保护、级联预览）

- **重构**：`lib/service.js` 拆分为 `host.js`（宿主能力/运行态/归档置顶读取）、`session-list.js`（快照/筛选/分页/标题缓存）、`batch.js`（批量去重/合并清理/汇总）与 `service.js`（删除事务）；单飞锁改为实例级，消除跨实例串扰。
- **FIX-01**：批量先完成投影缓存清理再统一计算 `complete/degraded/partial/retry`，缓存清理失败时不再误报 `allComplete`。
- **SAFE-01**：批内共享运行态快照最多保鲜 2 秒后自动重探；运行态不可知时返回独立错误码 `probe-unavailable` 保守拒绝（不再默认空闲放行）。
- **SAFE-02**：审计每次写入前校验祖先目录 `realpath` 并拒绝符号链接/junction 逃逸；大小检查、轮转与追加串行化，消除并发覆盖 `.1` 的窗口。
- **TEST-01**：`verify-official-isolated.mjs` 支持普通 Node + npm 官方包与 Electron + 安装包两种模式，覆盖级联、写锁、释放超时、运行中停止、缓存降级、置顶拒绝与级联预览；新增 CI `official-protocol` job 并接入 `release.ps1 -LocalOnly`。
- 确认删除只提交预览返回的根 ID。置顶保护覆盖多级子代理和侧边对话，预览与删除都会检查级联范围。无法核实时拒绝删除。
- **CLEAN-02 置顶保护**：置顶行带徽标且不可勾选，服务端删除前实时重读 `pinnedSessionIds`，置顶返回 `pinned`、状态不可读返回 `pinned-unavailable`（新增 `protectPinned` 配置，默认开启）。
- **CLEAN-03 级联影响预览**：新增只读 `POST /preview` 与 `lib/preview.js`，严格按官方 `collectDeletionSet`（仅 `origin: subagent | side` 级联，普通 fork 不级联）在确认前展示预计删除数、后代与跳过原因；父子同选收敛为极大根；完整谱系读取失败时（`corpusReady: false`），单条与批量确认均禁用并提示重试。宿主执行时仍会重新计算删除范围。
- **分类器对齐**：仅 `origin: subagent | side` 视为级联子级，普通 fork（仅 `parentSession`）归为 `main` 并标 `forkLineage`，不再误标为子代理。

### 界面重置与快捷清理（CLEAN-01）

- 面板 UI 重构：分段式快捷预设条、搜索 + 项目下拉 + 可折叠「筛选」（状态/类型/归档/空会话/置顶）、共享卡面列表与头部批量选择栏。
- **CLEAN-01 快捷清理预设**（`lib/presets.js`）：六个一键视图（空会话、当前项目已归档、已归档 ≥30/≥90 天、未活动 ≥30/≥90 天）；只切换候选视图、绝不自动勾选；切换预设清空勾选；排除运行中、置顶/置顶不可读、身份不明与缺失活动时间的会话；「当前项目已归档」须先选定项目。
- README 中英文重写并更新配图（新增 `selected.png`），补充两枚插件市场收录徽章（`dsh-plugin.org`、`awesome-dsh-plugin`）。

### 存储占用查看（CLEAN-04）

- 新增 `lib/session-sizes.js`，通过 `includeSize` 和 `sort=size` 按需读取日志大小。默认列表不增加读取。快照缓存 15 秒，刷新或删除后失效。
- 大小查询共用 1.5 秒预算。超时后列表保留已知值，未完成的显示为未知，下次统计重新查询。
- 批量结果缺少大小时，普通查看仅补查当前页，按大小排序则在分页前补查全部匹配项。同一快照最多并发查询 16 条。
- 列表显示本页与已选日志的已知大小，未知条数单独列出。宽屏显示相对大小条，窄屏将大小与时间放在一起。

### 修复

- 修复删除预览在加载时自行取消，以及关闭后重开同一会话一直等待的问题。重试和重开会重新核对，旧响应无法覆盖当前结果。预览数据异常时保留重试入口并禁用删除确认。
- 修正 `render.test.mjs` 的 React 替身：依赖变化重跑前先执行上一轮存活 cleanup（与真实 React 一致），新增延迟 50ms 收敛、重试恢复两条回归测试与 `PV-CANCEL` 靶向变异。

## 1.3.1

### 修复：删除后侧栏残留「未分组」

- 根因：官方 `workspaceRegistry.deleteSession` 删除未驻留内存的会话时不会触发 `session/disposed`、不下发 `api-session/removed`，仅移除工作区归属；客户端 `sessions.list` 仍保留旧行而 `ui-workspace` 从不主动拉全量，旧行便落入侧栏「未分组」。
- 修复：客户端在单条/批量删除成功后自动调用宿主官方 `sessions.refresh()` 拉取最新会话基线，同步移除侧栏幽灵行并强制刷新本插件面板列表；面板「刷新」按钮同样接入官方 `sessions.refresh()`。

### 冗余代码清理与发布包瘦身

- 删除迁移官方删除协议后遗留的手工目录删除死函数 `removeArtifacts` / `removeArtifactsWithFs` 与死导出、`value.runtime` 死字段、恒 0/恒空字段及 5 个零读取能力键、17 个零引用文案 key；同步更新死函数测试与变异测试锚点（N1–N4 改锚到投影缓存回退清理路径，保持 `survived=0`）。
- 修正误导文案（批量降级不再显示「只删了磁盘」、noop 改为「该会话已不存在」、批量失败明细展示 `sessionId` 与截断提示）；下线 `confirmInUi` 与 `clearRegistryRecords` 两个不生效的配置开关（老 `cordis.patch.yml` 残留时自动剥离并告警，不报错、不在设置表单显示）。
- 移除只测自造原型的测试文件与本地草稿；登记 `bench:list` / `bench:real` / `verify:official` / `shots` 脚本；CHANGELOG 更早历史移入 `docs/archive/CHANGELOG-historical.md`，发布包解包体积减少约 23%（条目数保持 18 个）。

## 1.3.0

### 新增与变更摘要

- **界面与文档更新**：单条删除迁移官方 `contextMenus` 菜单数据贡献；更新中英文 README 与 4 张真实组件渲染截图（新增批量确认框与结果框截图）；修正结果弹窗旧提示文案。
- **发布与测试护栏**：重新锚定官方迁移后的变异测试锚点并补齐 N5/N6/N8/N9 杀变断言（`survived=0`）；新增 296 条自动化回归测试，`MIN_TESTS` 提至 290。

### 详细整改清单

补充第二轮复查整改（报告 P1-1 / P1-2 / P1-3 / P2-1 / P2-2 / P3 与 OPT-1 / OPT-2 / OPT-3 / OPT-4）：去掉读体超时定时器 unref（消除无 socket 句柄时测试子进程提前退出、70 条测试被取消的隐患）；投影缓存改走官方域表 deleteMany 同步清内存表与磁盘、覆盖全部级联 deletedIds 并在批量结束后合并一次清理；结果面板改为展示真实已删除会话数与缓存清理条数（去掉恒为 0 的磁盘目录/工作区记录展示），noop 分支挂回审计结果；标题查询改为缓存先行、预算只给未命中读盘行，修复 titleLimit=0 误关独立搜索预算与预算外缓存标题漏搜；runningProbeTtlMs=0 严格逐条重探运行态；列表语料采用在途 Promise 合并与不可变基础行浅拷贝避免并发重复拉取且不驻留陈旧快照；订阅 session/title 事件精确失效标题缓存；owner Peer 检查改 fail-closed、批量排除 cleanup-unavailable 与 origin-refused 重试、审计目录 mkdir 缓存（ENOENT 自动重试）以及死代码与文档说明清理。


本次整改落实《dsh-dialogue-cleanup 插件审计与改进报告》中的 Phase 1 与 Phase 2 项（未改 package.json 版本号）：

- **P0 删除主链路迁移**：删除统一调用官方 `workspaceRegistry.deleteSession(sessionId)`（级联删除子代理与侧边对话后代、派发 `workspace/session-stop`、预留跨进程写锁、检查 `capabilities().delete`）。移除手动摘私有 live store、手动 unpin/unarchive/detachSession、手工 `rm` 会话历史目录以及手动广播 `api-session/removed`；宿主缺少官方协议时如实返回 `cleanup-unavailable`，不留私有 store 降级路径。返回值按 `deletedIds.includes(sessionId)` 判断（空数组不报成功）；会话不存在映射为幂等 `noop`；官方错误类映射为 `origin-refused` / `unsupported-backend` / `release-timeout` / `session-owned` / `delete-failed`。
- **P1 HTTP 权限与契约**：三条 HTTP 路由强制校验 owner Peer（`peer.principal.kind === "owner"`，非 owner 返回 403 `forbidden`）；`POST /list` 真正解析 JSON 请求体；`readJsonBody` 超限/超时不再 `req.destroy()`，改为排空输入并正常返回 JSON 400（不再导致客户端 `ECONNRESET`）；`checkOrigin` 补充协议 scheme 一致性校验；新增 `test/http-integration.test.mjs` 用真实 `node:http` 服务做端到端验证。
- **P1 包清单与兼容声明**：声明 `engines.dsh: ">=0.4.0-0 <0.5.0-0"`（本机 0.4.1-alpha.1 实测）；删除 `dsh.client.immediately` 和无效的 `package.json` 顶层 `meta`；删除无效的 `stopIdleAgent` 与 `announceRemoval` 配置键；Config Standard Schema 校验现在会拒绝未知配置键（拼写错误响亮失败）；归档集合优先读公开 getter `workspaceRegistry.archivedSessionIds`。
- **顺带修出的真实缺陷**：修复 `deleteSession` 单飞锁在 `try` 同步返回时 `finally` 先于 `inFlight.set` 执行、导致失败条目永久残留在单飞表中的问题（改为 `task.then` 清理）。
- **P1 菜单迁移与批量交互**：单条删除菜单从旧 React Slot（`sidebar.workspaces.session.menu.item`）迁移到官方 `ctx.contextMenus.register` 数据贡献（`target: "session"`、`order: 700` 排在官方归档项 `600` 之后、`afterContent`/`separatorBefore`/`danger: true`），动作回调打开确认弹窗；`package.json` 的 `dsh.client.inject` 改为 `@deepseek-ai/dsh-client-ui-context-menu` + `@deepseek-ai/dsh-client-locale`；前端 `postDelete` 增加超时（单条 30s、批量按时长封顶 300s）与「断开后服务端可能仍在继续处理」提示。
- **阶段三配置与文档整理**：17 个配置项通过 Schemastery 本地化 `description: { zh, en }` 提供英文说明；`resolveConfig` 对未知键直接抛出带键名的错误；原 `VERIFICATION.md` 与 `docs/` 下 9 份历史报告移入 `docs/archive/`，根目录重写当前版 `VERIFICATION.md`；新增手动隔离验收脚本 `scripts/verify-official-isolated.mjs`（用真实安装包 `WorkspaceRegistry` 验证级联、跨进程写锁、后端拒绝、释放超时和插件映射）。
- **P2 工程门禁与 Windows 测试**：`release.ps1` 同步更新 `package-lock.json` 版本号并一并提交（脚本 UTF-8 BOM 保留）；CI `MIN_TESTS` 提至 280、`MIN_TEST_FILES` 提至 20，Node 矩阵更新为 22 / 24；`publish-npm.yml` 增加同文件 `gate` job（测试 + ref/version 一致性），`publish` 依赖 `needs: gate`；投影缓存文件符号链接测试在无权限环境优雅跳过、目录 junction 测试改用 Windows 无需特权的 junction；更新中英文 README、详情页 DETAIL 文档与相关测试以匹配官方删除协议。

## 1.2.1

### 修复：`Config` 不是原生 Schemastery 节点，启用插件即让 Host 崩溃

**症状**：启用 `dsh-dialogue-cleanup` 后 DSH 桌面端启动失败，Host 退出码 1，日志为
`TypeError: client-modules: object schema has no dict`（`internal/status` 监听器异常
→ `fatal load failure`）。2026-12-21 13:39 与 15:38 两次崩溃都是它。

**根因**：`lib/config.js` 的 `Config` 是手写的可调用对象，只挂了 `~standard`、
`validate`、`meta = {}` 和一份 JSON Schema 风格的 `type: "object"` / `properties`。
Cordis 校验配置时只读 `Config['~standard'].validate`，所以插件自身能加载；但 DSH 0.3 的
`@deepseek-ai/dsh-client-modules` 在激活时会对 `fiber.runtime.Config` 做原生 Schemastery
内省：`"toJSON" in schema && hasSyncedFields(schema)` → `topFields(node)` 看到
`type === "object"` 就取 `node.dict`，手写对象没有 `dict`，于是抛错并打断整次启动。

**修法**：

- `Config` 改为真正的 `Schema.object({...})`（`@deepseek-ai/schemastery`），字段节点用
  `Schema.boolean()` / `Schema.string()` / `Schema.natural().min().max()` +
  `.default().description()` 构造；全部是普通（非 volatile）字段，`hasSyncedFields(Config)`
  为 `false`，不会向浏览器同步配置。不再手工覆盖 `toJSON` / `~standard` / `meta`。
- `package.json` 新增 `dependencies: { "@deepseek-ai/schemastery": "^3.20.0" }` 并提交
  `package-lock.json`。`link:` 安装时 realpath 在 profile 之外，裸包名只有插件自己的
  `node_modules` 能保证解析（此前「零依赖自实现」正是为了绕开这个问题）。
- `resolveConfig()` 保持不变：仍是面向脏输入的宽松归一（越界/类型错退回默认，供
  `apply()` 直接调用）；`Config` 负责 Cordis/设置页/宿主内省所需的严格校验。
- 删除 `Config.validate`、`Config.toJsonSchema()`、`toJSON()` 返回扁平 JSON Schema 的旧
  行为；`Config.toJSON()` 现在是 Schemastery 的 `{ uid, refs }` 信封，可 `new Schema(json)` 还原。
- 新增 `test/host-client-modules-compat.test.mjs`：复刻 `topFields`/`hasSyncedFields`
  与 `dsh-settings` 的 `new Schema(toJSON())` 还原路径，含「旧式手写对象仍会报同一错误」的负向对照。

### 修复：投影缓存根位置是普通文件时，把「本来就没有缓存」报成了降级

`removeProjectionCache` 删单个缓存条目前要 `lstat` 一次，用来区分「条目不存在」与
「没删掉」。原来只认 `ENOENT` 算「不存在」，**但同一个场景在两个平台上报的错不一样**：

| 平台 | 投影缓存根是一张普通文件时 `lstat(<根>/<id>.json)` 的错误码 |
|---|---|
| Windows | `ENOENT` |
| Linux | `ENOTDIR` |

于是 Linux 上删除会话时会多出一条 `projectionCache` 降级，`complete` 变 `false`、
`partial` 变 `true`，界面显示「部分完成」—— 可实际上**根本就没有缓存可删**，主结论
（会话确实被删掉）一点没受影响。这属于把 `absent` 报成 `failed`。

**修法**：`ENOENT` 与 `ENOTDIR` 都归为「这个条目不存在」，其余错误码
（`EACCES` / `EPERM` / `EIO` …）照旧如实记入 `failures` 并触发降级。
回归测试 `test/transaction-boundary.test.mjs`「事务边界：投影缓存根路径异常 —— 视为
『没有缓存』，不得抛错也不得伪造降级」现在在两个平台上语义一致（此前只在 Windows 绿）。

### 修复：测试与变异脚本在 Linux 上假红 / 变异退化成装饰品

- `test/project-identity.test.mjs` 里两条断言 Windows 路径归一规则的用例**没有显式传
  `platform`**，于是在 Linux CI 上按 POSIX 规则跑、必然红（`'E:\\Code\\Proj'` 与
  `'e:/code/proj'` 在 POSIX 上确实是两个项目）。改成显式钉死 `win32`，与旁边
  「非 Windows 下大小写敏感」那条用例的做法一致。
- `test/mutate-tokens-official.mjs` 的 G8 / G9 两条变异还锚定着旧的两态写法
  `row.title ? null : h(...)`；会话 id 改成 `showRowId` 三态后**原文未命中**，直接
  `SKIP` 并被计入 `survived`，CI 的「survived 必须为 0」闸门因此一直红。重新锚定到
  `showRowId(row, t) ? h(...) : null`，两个方向（一律显示 id / 一律不显示 id）都重新
  能咬住。变异测试现为 `killed 71 / survived 0`。

## 1.2.0

这一版把「列表里几处说不清的空状态」一次说清楚，并新增 5 个查询能力。全部改动向后兼容：
没有删除任何既有字段、参数或端点，旧客户端照常工作。

### 新功能：标题四态 / 会话分类三态 / 空会话筛选

| 新增 | 说明 |
|---|---|
| `items[].titleState` | 每行标题的四态：`ready`（有标题）/ `blank`（空会话，从未有消息）/ `empty`（宿主确认没有标题记录）/ `unread`（非空但本次没读到）。四态两两可区分，**「本来没有标题」不再和「本次没读到」长得一样**。 |
| `items[].classification` | 会话身份三态 `main` / `subagent` / `unknown`，另带 `classificationSource`（`corpus` / `summary` / `corpus+summary`）。身份未知的会话**不再被默认当成主会话**。 |
| `kind=unknown` | `/list` 的 `kind` 过滤放行第四个取值（GET 与 POST 共用同一份白名单）；面板新增「会话类型」四选一与「未知」徽标。 |
| `blank` 三选一 | `/list?blank=hide\|show\|only`，默认 `hide` —— 空会话默认不再占满首屏。 |
| `blank.hiddenInView` | 本次视图**实际**藏掉的空会话条数（已扣除 project / kind / archived / running 等其它筛选），区别于全库口径的 `blank.total`。 |

另外：项目身份字段统一为「`cwd` 权威、workspace.path 只作兜底」，`item.project`、项目下拉选项、
项目筛选三处同源；workspace 多方认领时改为「首个声明者胜」。

### 修复：空会话提示条与下拉框重复 —— 同一件事在一屏里说了两遍

默认视图的列表上方曾有一条常驻横条「已隐藏 N 条空会话（从未有消息的会话）。」配一个
「仅显示空会话」按钮。但**筛选行里的空会话下拉本身就在说「隐藏空会话」**，横条只是把
同一个状态再说一遍；横条里的按钮又与下拉的第三项「仅显示空会话」完全等价。同一屏里
两处出口、两条相同的话，还额外占掉一行高度（用户 2026-10-25 指出「不是重复显示了？」）。

**修法**：删掉整条横条，把条数并进下拉框**自己的选中文字**：

- 选中 `hide` 档且本视图确实藏了会话时，药丸显示「隐藏空会话（N 条）」；
- 藏了 0 条时退回「隐藏空会话」，不显示一个「（0 条）」的空括号；
- 另两档不带条数（条数只属于 `hide` 档）。

信息一点没少（仍然是 `hiddenInView` 那个「本视图藏了多少」的数字，不是全库口径），
但只剩一处出口。顺带删掉三条因此变成死键的 i18n 条目：`panel.blank`、`panel.blankRow`、
`panel.blankHiddenNotice`。

**新增回归测试**：`test/render.test.mjs` 的
「空会话条数并进下拉选中文字，不得再另起一条重复的提示横条」——只认渲染出的文字：
必须出现 `7 条`（`hiddenInView`）、**不得出现 `13 条`**（全库 `total`）、条数必须落在
空会话下拉字段内、整屏**不得再出现「已隐藏」**这个横条措辞。已验证该用例在修复前的
代码上失败、修复后通过。

### 修复：「已隐藏 N 条空会话」在带筛选的视图里多报

`blank.total` 是**全库**口径（与 `archived.total` 同构），回答的是「库里一共有多少条
空会话」。但界面那句提示说的是「**你这个视图**里刚才消失了多少条」。两者在
`kind=all` 下恰好相等，一加 `kind` / `project` 筛选就分叉：

- 真机实测 `kind=main&blank=hide` → 返回 `total=8`、`blank.total=13`，而同一视图
  在 `blank=show` 下只有 **12** 条空会话行 —— **提示条多报 1 条**（第 13 条是子代理
  空会话，本来就被 `kind=main` 滤掉了，从来没出现在这个视图里）；
- `project=E:\AI\DeepSeek Harness\tmp` 时同样：`blank.total` 仍是全库 13，实际本视图
  只藏了 7 条。

数字偏大看着不严重，但它是在**告诉用户「刚才消失了什么」**——报多了等于谎报，而这一整
轮修复的起点正是「界面说的话和事实对不上」。

**修法**：在空会话筛选处（其它筛选全部生效之后、空会话筛选之前）统计本视图实际藏掉的
条数，返回体扩展为 `blank: { filter, total, hiddenInView }`：

- `total` —— 全库口径，语义不变，仍供「库里一共多少条」这类判断；
- `hiddenInView` —— 本次这个视图实际藏掉的条数（已扣除 kind / project / archived /
  running 等筛选）。仅 `filter === 'hide'` 时非零；`show` / `only` 恒为 `0`。

客户端取 `hiddenInView` 显示（写在空会话下拉的选中文字里）；旧宿主没有该字段时回退
`total`（行为与修复前一致，不至于不提示）。

**新增回归测试**：`test/contract.test.mjs` 的
「空会话：`hiddenInView` 必须只数本视图真正藏掉的，不得拿全库 `total` 冒充」——
构造「空的主会话 + 空的子代理会话」，断言默认 `kind=main&hide` 下 `total=2` 而
`hiddenInView=1`；`kind=all&hide` 下两者都 2；`show` / `only` 档 `hiddenInView=0`。
（最后一组同时防止「把 `hiddenInView` 写死成 `total`」蒙混过关。）

**真机只读观察（宿主仍在跑修复前的代码，故 `hiddenInView` 尚不可见）**：
`kind=main&blank=hide` → `total=8`、`blank={"filter":"hide","total":13}`；
同一视图 `kind=main&blank=show` → `total=20`、其中空会话行 **12** 条；
`kind=all&blank=show` → `total=57`、`kind=all&blank=hide` → `total=44`
（57 − 44 = 13，与全库 `blank.total` 相符）。
由 13 − 12 = 1 可推出这 1 条是子代理空会话，因此 `kind=main` 视图的
`hiddenInView` 应为 **12**。该字段需宿主重启加载新代码后才会出现在返回体里，
**本轮尚未做该确认**。

### 修复：空会话三选一根本没接进请求 —— 下拉框「只看不生效」

上一节加了 `blank` 三选一，但**客户端两处链路都漏了这个参数**，于是界面上：

- 药丸/下拉框能切换，`params.blank` 也确实变成了 `show` / `only`；
- 发出去的 URL 里却从来没有 `blank=`，服务端只能回落到自己的默认值 `hide`；
- 结果：切「全部」列表毫无变化，切「仅显示空会话」回来还是一屏真会话。

两处断点分别是：

1. `fetchList()` 里少了 `if (params.blank) query.set("blank", params.blank)`；
2. `useEffect` 组装的 `request` 对象里也少了 `blank: params.blank`。

**为什么之前的测试没抓到**：`blank` 的默认值、下拉框、药丸文字、提示条都只看本地
state，而这类断言在参数没进请求时**全是绿的** —— 服务端默认值恰好也是 `hide`，
于是「默认视图正常」这个现象掩盖了整条链路是断的。真机验收也只验了服务端
（`curl ...?blank=only` 直接带参数），绕过了客户端。

**新增回归测试**：`test/render.test.mjs` 的
「渲染：空会话三选一必须真的改变请求参数（不得只在本地 state 里改）」——
只认发出去的 URL：默认必须是 `blank=hide`（**显式发出，不靠服务端隐式回落**），
切到「仅显示空会话」后必须变成 `blank=only` 且不再带 `hide`。

这与 `archived` / `kind` 已有的两条「从下拉选一项必须改变请求参数」测试同构：
凡是有默认值的筛选维度，都必须钉住「参数真的进了 URL」。

### 修复：空会话默认隐藏 —— 「一屏（无标题）」的真正根因

四态文案（上一节）解决的是「同一种空白长得一样」，但**首屏仍然是一屏占位**。
真正的根因不是标题读不到，而是**空会话把列表刷满了**：

- 空会话 = 从未收到过任何用户消息的会话。日志只有 5 行初始化事件
  （`session` / `permission/preset` / `sandbox/mode` / `approval/policy` /
  `subagent/model-selection-policy`，约 **588 字节**），既没有 `user/message`
  也没有 `session/title` —— 它们本来就不该有标题；
- 数量悬殊：实测某宿主 254 条会话里 **199 条**是空会话，一行一条就把面板首屏
  刷成一片「（无标题）」，真会话被挤到后面；
- 与用户在自己侧栏看到的东西完全对不上，所以反复反馈「还没解决」。

**契约依据（不是猜测）**：`@deepseek-ai/dsh-client-ui-workspace/lib/client.js` 的
`sessionVisible()` 里有一行 `if (session.blank && session.id !== current) return false;`，
注释原文「Ordinary sessions are visible; among blank sessions, only the current one
is visible.」—— **官方侧栏默认隐藏所有空会话**，只留当前那一条（就是「新会话」占位行）。

`/list` 新增 `blank: 'hide' | 'show' | 'only'` 三选一（与既有 `archived` 三选一同构），
**默认 `hide`，与官方侧栏一致**。不照抄「只留当前那一条」的原因：官方只留一条是因为
侧栏里空会话只是占位符、没有清理价值；而本插件是**清理磁盘**的工具，空会话虽然小
同样是可删对象，用户要能批量清掉它们。所以默认对齐官方体验，另给两个显式出口：

- `hide`（默认）—— 隐藏空会话，首屏全是真会话；
- `show` —— 与普通会话一起列，排查/彻底清理用；
- `only` —— 只看空会话，专门批量删。

返回体新增 `blank: { filter, total, hiddenInView }`，`total` 是**全库**口径（不随筛选变化），
`hiddenInView` 是**本视图**在其它筛选生效后实际藏掉的条数。
客户端把条数写在**空会话下拉框自己的选中文字**里（`隐藏空会话（N 条）`），同一件事只在一处
出现。早期版本的「已隐藏 N 条空会话」常驻横条与其「仅显示空会话」按钮已移除 —— 横条重复了
下拉已经说明的状态，按钮也与下拉第三项完全等价（用户 2026-10-25 指出「不是重复显示了？」）。

服务端 `blankFilter` 与客户端 `params.blank` 的默认值由测试钉住必须一致
（与 `archived` 默认值同一套防偏差逻辑）。

**真机只读验收**（宿主加载本改动后）：`kind=all` 三种档位
`show=57 / hide=44 / only=13`，`44 + 13 = 57` 恒等；`hide` 视图 `blank=true` 行数 **0**，
`only` 视图非空会话行数 **0**；默认 `kind=main` 视图 **8 行全部 `titleState=ready`、
无标题行 0**。

### 修复：标题占位四态化 —— 「本来没有标题」不得再和「本次没读到」长得一样

面板里曾出现一屏「（无标题）」，用户无法判断是自己漏了、还是列表坏了。实测取证后
发现 `title: null` 有**四种**互不相同的成因，而界面此前一律渲染成同一句话：

- `ready` —— 有标题（正常）；
- `blank` —— 宿主 `blank: true`，这条会话**从未收到过任何用户消息**。日志只有
  `session` / `permission/preset` / `sandbox/mode` / `approval/policy` /
  `session/end-seed` 等初始化事件，没有 `user/message`、也没有 `session/title`。
  实测 254 条里 **199 条**属此类，它们本来就不该有标题；
- `empty` —— 有内容，但宿主**明确答复过没有标题**。例：`d33c9459-…` 是子代理会话，
  日志 10 行只有 `turn/start` → `turn/end`，`titleInput.count === 0`，
  翻完日志也没有 `session/title`。**重试一百次也是 null**；
- `unread` —— 有内容，本次**没读到**（落在标题预算 `titleLimit` 之外，或这一批
  `readTitleSnapshots` 失败）。**下一次刷新可能就有了**。

`blank` 与 `unread` 混成一个状态，会让用户对着永远不会有标题的空壳反复刷新；
`empty` 与 `unread` 混成一个状态，则把真实的读取失败伪装成「这条会话本来就没标题」——
两种都是撒谎，而且是在一个不可逆删除的界面上撒谎。

`/list` 的每行新增 `titleState`（`ready|blank|empty|unread`）。`empty` 的判据是
`titleConfirmed` 集合：只收**宿主明确答复过**的 id（本次 RPC 成功但无标题，或
`titleCache` 里已有的负结果 —— 负结果只在成功答复时才写入），预算外与读取失败都
不进这个集合。

客户端把占位文案拆成三种（`（空会话，无消息）` / `（无标题）` / `（未取到标题）`），
各自带解释性悬停提示；id 显示策略也跟着分档：空会话不印 id（199/254 会把真会话淹掉），
`empty` 与 `unread` 都印（两者都是真会话，删错代价一样大）。

测试 `test/render.test.mjs` 的旧用例（三态）改写为四态，并新增
`渲染：标题占位四态两两可区分` 断言**任意两种占位文案不得相同**，同时钉住
`empty` 不得复用 `unread` 的句子。

### 修复：会话分类三态化 —— 身份未知不得再被默认当成主会话

主会话筛选下曾出现「无法判断身份」的会话行，根因是两条独立路径都把**缺失证据**读成了
**不是子代理**：

- **service 层**：摘要循环的兜底分支（摘要里有、语料里没有的行）建行时没有写任何身份
  证据字段，而主视图判据是 `row.subagent !== true` —— `undefined !== true` 恒真，未知行
  就这样进了主视图。
- **HTTP 边界层**：`lib/index.js` 的 `kind` 取值白名单只认 `main|subagent|all`，新增的
  `unknown` 在读查询串阶段被静默丢弃，service 收到 `undefined` 后按 `main` 兜底 —— 界面上
  点了「身份未知」，返回的是一整页主会话（真实宿主验收发现的，单测全绿却在真机上失效）。

改动：语料侧与摘要侧**只记原始证据**（`origin` / `parentSession[Id]` / `delegationDepth`），
判定集中在 `hasSubagentEvidence`（三项证据**任一**成立即子代理），然后三态落定 ——
`subagent`（任一侧有证据）、`main`（无证据且在语料里）、`unknown`（无证据且只在摘要里）。
**证据只累加不相减**：摘要行缺 `delegationDepth` 是因为宿主契约（`listFields()` 条件展开）
根本不透出该字段，缺失不构成反证，因此不存在「冲突」状态（曾实现的 `source='conflict'`
分支被 `test/project-identity.test.mjs:311` 的组合用例证伪后删除）。

`/list` 新增 `classification`（`main|subagent|unknown`）与 `classificationSource`
（`corpus|summary|corpus+summary`）；`kind` 支持 `unknown` 并保留 `main|subagent|all`；
计数改为 `mainTotal` / `subagentTotal` / `unknownTotal` 三档（不再用「总数 − 子代理数」
算主会话，那种减法会把未知吞进主会话）。兼容字段 `subagent` 改为
`classification === 'subagent'` —— 未知既不是子代理也不是主会话。

`lib/index.js` 把 GET 查询串与 POST 请求体两处白名单合并为同一份 `KIND_VALUES`，
避免「新增取值只改一处」的复发。

界面：会话类型四选一（主会话 / 子代理 / **身份未知** / 全部），未知行有独立徽标与说明
（「宿主没有给出足够的身份证据」），并明确「未知 ≠ 不可删除」。前端**不做任何二次猜测**，
只渲染后端给出的分类。

测试：新增 `test/classification.test.mjs`（15 例，修复前 12 例失败作为证据），其中一条是
**handler 级**用例 —— 直接 `apply()` 注册路由并断言 `GET /list?kind=unknown` 回显
`filter=unknown`，专门钉住上面第二条路径。

### 修复：项目身份字段统一 —— 显示、筛选、下拉选项同源

`/list` 以前用两个不同的字段算同一件事：显示用 `workspace.path`，筛选用 `row.cwd`。
两者不一致时出现三类可复现的错误（均已补测试复现后再修）：

- **显示与筛选打架**：行上显示 `E:\Code\renamed-workspace`（工作区后来被改名），
  但选这个项目筛选时一条都筛不出来，因为筛选比的是 `cwd`。
- **选项与行不匹配**：会话只有 `cwd`、没有工作区归属时，行显示了项目路径，
  下拉框里却没有这个选项（选项集合当时是另一个循环按 `cwd` 单独建的）。
- **Windows 上重复选项**：`E:\Proj\A` 与 `E:\proj\a`、`E:\a` 与 `E:\a\` 会各出一个选项，
  看着一样、点哪条都只筛出一半。

改动（`lib/service.js`）：新增导出 `projectKey(value, platform)` 做规范键（win32 下反斜杠
转正斜杠并小写、去尾部重复分隔符；POSIX 保持大小写敏感、不把 `\` 当分隔符）；
每个会话行只在「3b. 项目身份」一处算出 `projectKey` / `project`，**显示、筛选、选项三者
都从它派生**；身份取值顺序是 `cwd（非空）→ workspace.path（非空）→ null`；同一规范键的
多种写法合并为一个显示值（首个出现者胜）并只出一个选项；`wsBySession` 由「最后赋值胜」
改为「首个声明者胜」（一个会话可被多个工作区列出，取哪个都不该影响项目身份）；
关键词过滤改为匹配 `row.project`，用户把界面上看到的路径粘进搜索框必须能搜到。

`projects`（下拉选项）仍然来自**全库**而非当前筛选结果，作用域与修复前一致，
避免切换筛选时选项抖动。

测试：新增 `test/project-identity.test.mjs`（15 例），修复前跑出 8 条失败作为证据。

### 测试：删除事务边界审计（8 例，未改生产代码）

补 `test/transaction-boundary.test.mjs`：标题读取在途时删除、批量里一条被拒 + 一条非法 id、
审计写入在途 / 审计失败、投影缓存三态（正常删除 / 条目是符号链接 / 根路径异常）。

结论是**没有确认缺陷**，因此不改代码。原先的假设「投影缓存删不掉就应当报降级」被实测否证：
`removeProjectionCache`（`lib/artifacts.js`）只在 `failures` 非空时给 `error`，而
Windows 下路径异常会被 `lstat` 映射成 `ENOENT`（按「没有缓存」处理）、符号链接条目走
fail-closed 跳过、`fs.rm(..., {force:true})` 对只读属性照样成功 —— 这三条都构不成降级。
`complete:true` 是**有意设计**（absent ≠ failed，且不跟随链接），测试改为钉住这个语义。

### 文档：标题异步化设计稿 + 模拟宿主原型

新增 `docs/TITLE-ASYNC-DESIGN.md`：为什么不能靠 `setTimeout` 糊（要改的是返回契约，
不是等待位置）、`pending/ready/empty/unreadable` 四态、token + epoch 双重栅栏、
删除期间迟到结果的处理、失败不得停在 pending、可测的验收标准（含冷热对比口径）。
配套 `test/title-async-prototype.test.mjs`（7 例）用「可控闸门」的假宿主验证这些不变式。
**这是原型，不是生产实现**，也未在真实宿主上验证；真实宿主验收需要实现后再做一次。

### 修复：npm 发布永远 ENEEDAUTH —— 改为 publish-npm.yml 自己被标签触发

**不影响已发布的包内容，只修发布链路。** 1.1.0 之后的所有版本（1.1.1、1.1.2）
GitHub Release 都正常产出，但 npm 上一直没有它们 —— 每次都红在 `Stage publish to npm`。

根因（npm 官方文档《Trusted publishing》原文）：

> Some GitHub Actions workflows use workflow_call to invoke other workflows that run
> npm publish ... When this happens, validation checks **the calling workflow's name**
> instead of the workflow that actually contains the publish command.

即：OIDC 令牌里的 `job_workflow_ref` 确实指向被调用的 `publish-npm.yml`（所以文件内的
身份自检一路绿灯），但 **npm 服务端校验的是调用方文件名**。由 `pack-release.yml` 用
`uses:` 调过去时，npm 看到的是 `pack-release.yml`，与登记的 `publish-npm.yml` 不符
→ 令牌交换被拒 → `npm error code ENEEDAUTH`。

历史对照：1.1.0 是手动 `workflow_dispatch` 直接跑 `publish-npm.yml`（调用方=自己）→ 成功；
1.1.1 / 1.1.2 是标签触发 `pack-release.yml` → `workflow_call` → 失败。

改动：

- `publish-npm.yml` 自己声明 `on: push: tags: ['v*']`，与 `pack-release.yml`
  **并列触发、互不调用**；删除 `workflow_call`。
- `pack-release.yml` 里整个 `publish-npm` job 删除（它不可能通过校验）。
- `test/release-workflow.test.mjs` 的断言方向反转：从「必须有 `workflow_call` +
  `uses:`」改为「**不得**有 `workflow_call` / `uses:` / 第二个发布 job」。
- 同步更正 `docs/RELEASING.md` §5.1、README 两份、`scripts/release.ps1` 头部注释里
  原先那条**错误**的推导（旧文写的是「`job_workflow_ref` = 被调用文件，所以复用可行」）。

