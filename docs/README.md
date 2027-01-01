# 文档索引

> 返回：[README.md](../README.md)（English） · [README.zh.md](../README.zh.md)（简体中文）

本目录按「当前有效文档 / 插件详情页文档 / 历史归档 / 截图资源」分层。查当前行为以 `README*.md`、源码与测试为准；`archive/` 下的报告只记录各自写作时的版本状态，不代表当前实现。

## 一分钟导航

- **第一次用这个插件**：先看 [README.zh.md](../README.zh.md)（或英文 [README.md](../README.md)）的快速开始、功能与已知限制。
- **只看插件市场里显示什么**：看 [DETAIL.zh.md](DETAIL.zh.md) / [DETAIL.md](DETAIL.md)。
- **要发新版本或排查发布失败**：看 [RELEASING.md](RELEASING.md)。
- **想查某次整改、性能归因或旧版验收证据**：去 [archive/README.md](archive/README.md) 按版本基线找对应报告。
- **要改 README 配图**：改 `scripts/render-shot.mjs` 或组件后跑 `npm run shots`。

## 当前文档

| 文档 | 内容 | 适用场景 |
|---|---|---|
| [../README.zh.md](../README.zh.md) / [../README.md](../README.md) | 功能、架构、HTTP 契约、配置项、已知限制、开发与验证命令 | 使用与二次开发的首选入口 |
| [RELEASING.md](RELEASING.md) | 版本号与升档规则、本地门禁、GitHub Actions 打包与 npm OIDC 暂存发布、补发与故障排查 | 发版、补跑 CI、排查发布失败 |
| [../CHANGELOG.md](../CHANGELOG.md) | 近期版本变更记录（未发版段以 `Unreleased` 暂记） | 查看当前开发进度与最近发版改动 |

## 插件市场详情页文档

| 文档 | 说明 |
|---|---|
| [DETAIL.zh.md](DETAIL.zh.md) | 中文详情页文案，路径登记在 `locale/zh.json` 的 `meta.detail`，列入 `package.json` 的 `files` 随包发布 |
| [DETAIL.md](DETAIL.md) | 英文详情页文案，路径登记在 `locale/en.json` 的 `meta.detail`，随包发布 |

改详情页文案后注意同步检查：`locale/{zh,en}.json` 的 `meta.description` 与 `meta.detail`、两份 DETAIL 的篇幅与事实是否和 `README*.md` 一致。

## 历史归档（[archive/](archive/)）

12 份历史报告与 1 份历史变更记录统一收在 `archive/`，索引与各报告对应的版本基线见 [archive/README.md](archive/README.md)。其中结论只反映当时代码与宿主版本（如 v1.0.0–v1.2.1 时期），不要直接当作当前依据。

## 截图资源（[assets/](assets/)）

`assets/` 保存中英文 README 引用的 8 张 PNG 截图。截图不是手工绘制的示意图，而是用真实组件与 CSS 渲染生成的（固定浅色主题）：

```sh
npm run shots   # 等价于 node scripts/render-shot.mjs，重新生成全部 8 张 PNG
```

生成过程中的中间 HTML 已被 `.gitignore` 忽略（`docs/assets/*.html`），不要把它们提交进仓库。
