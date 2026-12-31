---
description: "Codex 侧边栏页脚额度圆环与悬浮限额及近期用量卡片（dsh Web 客户端插件）。"
kind: "package-reference"
---

# @deepseek-ai/dsh-client-ui-codex-quota

[English](README.md) | 中文

## 摘要

`dsh-client-ui-codex-quota` 在 `codex-web` 中占据侧边栏页脚的 `settings.launcher` 席位。它展示已登录 Codex 账号标识、圆形剩余额度进度环以及设置齿轮按钮。点击圆环向上弹出卡片，呈现套餐来源、主/次限额窗口、重置倒计时、额度余额、今日与近 7 天用量条以及管理用量入口，数据由 `ctx.remote.codex` 提供。

## 目录

- [使用本包](#use-this-package)
- [了解实现](#understand-the-implementation)
- [延伸阅读](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与延后工作](#known-limitations-and-deferred-work)
- [开发备忘](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

在同时挂载 `@deepseek-ai/dsh-agent-loop-codex/quota` 并禁用 `@deepseek-ai/dsh-client-ui-settings-account` 的 Web 组合中挂载 `@deepseek-ai/dsh-client-ui-codex-quota`。`codex-web` bundle 已默认挂载。

-----

<a id="understand-the-implementation"></a>
## 了解实现

<details>
<summary>实现内部细节 — 点击展开</summary>

`src/client/index.ts` 注册 8 语种 `codex.quota` 词典、订阅 `ctx.remote.codex.watch()` 接收 Codex 推送的实时限额变化，并将 `CodexQuotaLauncher` 挂载至 `settings.launcher`。每次打开卡片时主动请求 `ctx.remote.codex.snapshot()` 刷新，出错时保留已有数据并展示内联重试。

</details>

-----

<a id="further-exploration"></a>
## 延伸阅读

- [agent-loop-codex 包](../../core/agent-loop-codex/README.zh.md) — 宿主侧服务与 `ctx.remote.codex` 远程接口。
- [codex-web bundle](../../bundle/codex-web/README.zh.md) — 挂载本包的 Web 覆盖层。

-----

<a id="model-experience"></a>
## 模型体验

不改变模型可见提示词、工具或上下文；本包仅负责浏览器端 UI 展示。

## 已知限制与延后工作

<a id="known-limitations-and-deferred-work"></a>

- **仅所有者可访问** — `codex/snapshot` 与 `codex/watch` 为 owner-only 接口，不向 LiveShare 观看者暴露。
- **用量统计为可选区块** — 若当前账号不支持 `account/usage/read`，卡片会自动隐藏近 7 天用量柱并正常显示限额窗口。

<a id="dev-note"></a>
### 开发备忘

<details>
<summary>维护者工作上下文 — 点击展开</summary>

纯格式化函数位于 `src/client/format.ts`，圆形进度环组件位于 `src/client/QuotaGaugeIcon.tsx`。

</details>
