# 历史文档归档索引

> 返回：[docs/README.md](../README.md)（文档总索引）

本目录保存 v1.0.0–v1.2.1 时期（含部分 1.3.0 之前的未发版验收稿）的整改、性能、设计与验收报告，以及 v1.1.2 及更早版本的变更记录。

**阅读须知**：
- 文中的测试条数、文件路径、配置键、端点行为与宿主兼容范围只反映写作时的快照。例如 v1.1.x 的手工目录删除与私有 store 操作已在 v1.3.0 迁移到官方 `workspaceRegistry.deleteSession`；部分原型测试（如 `title-async-prototype.test.mjs`）后来已被移除。
- 归档文件正文（除本索引和断链修正外）保留原始历史记录，不回溯改写当时的测试数字或结论。

## 文件清单

| 文件 | 基线 / 时间 | 主题与当前参考价值 |
|---|---|---|
| [CHANGELOG-historical.md](CHANGELOG-historical.md) | ≤ v1.1.2 | v1.1.2 及更早版本的变更记录；当前版本的变更见根目录 `CHANGELOG.md` |
| [VERIFICATION-v1.0.0-historical.md](VERIFICATION-v1.0.0-historical.md) | v1.0.0 | 首版验收报告；文首已注明其中「零依赖自实现 `~standard`」结论后来被 Schemastery 方案推翻 |
| [VERIFICATION-v1.2.1-unreleased.md](VERIFICATION-v1.2.1-unreleased.md) | 1.2.1（未发布稿，2026-12-21 前后，后续局部补记至 1.3.1 前） | 官方删除协议迁移初期的验收记录；标题已标明「历史归档」，不是当前版本验收报告 |
| [整改报告-稳定性与安全性.md](整改报告-稳定性与安全性.md) | v1.1.0 之后（2026-10-18） | 5 个稳定性/安全缺陷的复现与修复记录 |
| [删除安全残留分析.md](删除安全残留分析.md) | v1.1.1 之前（2026-10-19） | 运行态竞态、目录链接逃逸、删除残留的前置风险分析 |
| [收尾整改报告-发布闭环.md](收尾整改报告-发布闭环.md) | v1.1.1 前后（2026-10-19～23） | 发布闭环、CI、安全残留与发行验收整改汇总 |
| [PERF-03-REPORT.md](PERF-03-REPORT.md) | v1.1.1 | 查询调用链拆解与基线测量（`npm run bench:list` 的注入延迟基准源自此阶段） |
| [PERF-04-REPORT.md](PERF-04-REPORT.md) | v1.1.1 | 真实宿主冷/热查询性能验收与标题读取优化归因（`scripts/bench-real-host.mjs` 即此阶段测量工具） |
| [PERF-05-PROJECTION-CACHE-REPORT.md](PERF-05-PROJECTION-CACHE-REPORT.md) | v1.1.2 | 投影缓存标题快速路径可行性验证（结论 NO-GO：`asOfSeq` 与 `stat()` 契约不足以证明新鲜度） |
| [POST-1.1.2-QUALITY-ROADMAP-REPORT.md](POST-1.1.2-QUALITY-ROADMAP-REPORT.md) | v1.1.2 之后（2026-10-20） | 查询正确性、首屏体验与文档一致性的整改路线图与核对表 |
| [TITLE-ASYNC-DESIGN.md](TITLE-ASYNC-DESIGN.md) | v1.1.2 之后（2026-10-23） | 标题异步化设计稿与模拟宿主原型；**生产代码未采用该原型**，配套原型测试后续已删除 |
| [CLASSIFICATION-01-REPORT.md](CLASSIFICATION-01-REPORT.md) | v1.1.2（`1cee96a`） | 会话分类修正（未分类会话不再默认归主会话）；后续 v1.3.x 进一步对齐为 `origin: subagent \| side` 才级联 |
