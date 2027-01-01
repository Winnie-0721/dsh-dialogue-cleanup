# dsh-dialogue-cleanup 验收报告（1.2.1 未发布时期 · 历史归档）

> **历史归档说明**：本文件原是官方删除协议迁移初期（`package.json` 版本仍为 `1.2.1`、尚未发版）的验收说明，替代当时的 v1.0.0 验收报告。之后相关改动已陆续进入 v1.3.0 / v1.3.1 及后续 `Unreleased` 开发段，**本文不代表当前版本状态**。
> 当前版本的配置、协议与测试说明请以根目录 `README.md` / `README.zh.md`、`CHANGELOG.md` 与 `npm test` / `npm run verify:official:ci` 实测结果为准。
> 基线背景：起稿于提交 `e972a54`（Phase 1+2 官方删除协议迁移）之后，后续提交前有局部补记。旧版验收、整改与性能报告同在 `docs/archive/`（索引见 [README.md](README.md)）。

## 1. 支持矩阵（按源码实测声明）

| 项 | 声明 / 实测值 | 依据 |
| --- | --- | --- |
| DSH 版本 | `>=0.4.0-0 <0.5.0-0`（本机实测 `0.4.1-alpha.1`） | `package.json` 的 `engines.dsh`；本机 `Runtime.getVersion` 实测 |
| Node 版本 | `engines.node: >=20.0.0`；CI 矩阵 `22` / `24`（宿主 DSH 0.4.1 跑在 Node 24） | `package.json`、`.github/workflows/ci.yml` |
| 删除协议 | 宿主必须提供官方 `workspaceRegistry.deleteSession`；缺失时插件返回 `cleanup-unavailable`，不回退私有 store 或手工 `rm` 历史目录 | `lib/service.js` |
| 兼容说明 | 旧 README 曾声称兼容 `0.2.0-rc.2`，**已作废**：当前代码和详情页不再支持该版本 | `README.md`、`README.zh.md` |

## 2. 当前测试规模与结果

- 自动套件：**21 个 `test/*.test.mjs` 文件、共 292 条测试**（当前本机实测 **292 通过 / 0 失败 / 0 跳过**）。
- CI 防漏跑下限：`MIN_TESTS: "290"`、`MIN_TEST_FILES: "20"`（如主动增删测试，须同步维护阈值）。
- Windows 普通权限符号链接测试：目录链接使用无需特权的 `junction` 真实执行；文件符号链接在无 `SeCreateSymbolicLinkPrivilege` 环境下优雅 `t.skip`，不卡本地 `release.ps1 -LocalOnly`。
- 真实 HTTP 端到端：`test/http-integration.test.mjs` 用真实 `node:http` 服务器验证：
  - `POST /list` JSON 筛选体真实生效；
  - 请求体超限、慢连接超时返回 JSON 400，不触发 `ECONNRESET`；
  - 非 owner Peer 请求 `delete/list/status` 返回 403 `forbidden`，owner Peer 正常通过；
  - 跨协议 `Origin` 被拒绝。

## 3. 官方删除协议隔离验收（真实安装包 WorkspaceRegistry）

脚本：`scripts/verify-official-isolated.mjs`（**手动隔离脚本，不纳入 `npm test` 自动套件**，因为它需要本机安装版 DSH 的 `@deepseek-ai/*` 包）。所有临时存储均写入 `os.tmpdir()` 下独占目录并在结束清理，绝不触碰真实会话数据。

运行方式（使用桌面端内置 Node 读取 ASAR）：

```powershell
$env:DSH_INSTALL_DIR = 'D:\Software\DeepSeek Harness\resources\app.asar\dsh\node_modules\@deepseek-ai\dsh'
$env:ELECTRON_RUN_AS_NODE = '1'
& 'D:\Software\DeepSeek Harness\DeepSeek Harness.exe' scripts/verify-official-isolated.mjs
```

实测结果（共 15 项断言，15/15 通过，退出码 0）：

**A. 官方 `WorkspaceRegistry` 行为本身（9/9 通过）**
1. 根会话 + `subagent` 子代理 + `side` 侧边对话后代被级联删除（普通 fork 不连带删除）；
2. 官方派发 `workspace/session-stop` 与 `workspace/session-deleted`（定时任务 / jobs / agent 监听者收到停止集合）；
3. 父会话仍在时单独删子代理抛 `WorkspaceSessionDeleteOriginError`，父子均保留；
4. 跨进程写锁被其他持有者占用时抛 `SessionAlreadyOwnedError`，数据未删；
5. 后端 `capabilities().delete === false`（SQLite 类）抛 `WorkspaceSessionDeleteUnsupportedError`；
6. `workspace/session-stop` 释放超时抛 `WorkspaceSessionReleaseTimeoutError`；
7. 正常删除返回已删集合且持久化层确认不再存在。

**B. 插件 `createService().deleteSession` 对接真实 `WorkspaceRegistry`（6/6 通过）**
- 插件调用官方删除完成级联删除，返回的 `deletedIds` 含根与两个后代；
- 官方删除后的派生投影缓存 JSON 由插件补删清理干净；
- 插件把真实 `WorkspaceSessionDeleteOriginError` 映射为 `origin-refused`（HTTP 409）；
- 插件把真实 `SessionAlreadyOwnedError` 映射为 `session-owned`（HTTP 409）；
- 插件把真实 `WorkspaceSessionDeleteUnsupportedError` 映射为 `unsupported-backend`（HTTP 409）；
- 插件把真实 `WorkspaceUnknownSessionError` 映射为幂等 `noop`（`nothingDeleted: true`，不进重试清单）。

> 边界说明：以上是在隔离环境下对**真实安装包 `WorkspaceRegistry` + 模拟持久化写锁/后端**做的集成验证；没有在用户的真实桌面 profile 中执行任何真实会话删除。

## 4. 菜单与客户端验收

- 菜单项已从旧 React Slot（`sidebar.workspaces.session.menu.item`）迁移到官方 **`ctx.contextMenus.register`** 数据贡献：`id: "session.dialogue-cleanup.delete"`、`target: "session"`、`order: 700`（排在官方 `archive` `order: 600` 之后）、`afterContent: true`、`separatorBefore: true`、`danger: true`。
- 动作回调打开 `shell.overlay` 的现有确认弹窗，旧的菜单 JSX 按钮和 `.dscc-menu-row` / `.dscc-sep` 死样式已删除。
- 包清单 `dsh.client.inject` 已改为声明 `@deepseek-ai/dsh-client-ui-context-menu` 与 `@deepseek-ai/dsh-client-locale`，并移除了 `dsh.client.immediately`（按需加载，不再作为第一阶段预取基础设施）。
- 批量删除前端（`client.js`）增加超时控制（单条 30s，批量按时长封顶 300s）和「服务端可能仍在继续处理，先刷新核对再重试」的超时提示，以及批量忙碌时的「执行中请勿关闭窗口，断开不会中止服务端批次」提示。

## 5. 历史报告位置

原 `VERIFICATION.md`（v1.0.0 时期，含旧的 147 条测试数与旧目录）已移至 `docs/archive/VERIFICATION-v1.0.0-historical.md`；`docs/` 下 9 份历史性能/整改/路线图/设计报告也已移入 `docs/archive/`。
