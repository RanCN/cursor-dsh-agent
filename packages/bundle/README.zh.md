---
description: "共享核心、浏览器 GUI、一次性任务、ACP（Agent Client Protocol）与 SDK 应用表层的现成 dsh profile 组合包。"
kind: "package-group"
---

# bundle/：profile 插件组合包

[English](README.md) | 中文

## 概述

本组列出 `dsh --profile` 使用的可安装 patch 层。每个包都声明 `dsh.bundle.patch`；启动器会叠放这些 patch 文档来组装具名 profile。随附 profile 列表与组合包元组见 [`@deepseek-ai/dsh-official-bundles`](../util/official-bundles/README.zh.md)，分层优先级与实时重载默认策略见 [CLI profile 启动](../../apps/cli/reference/README.zh.md#profile-boot)。领域包也可以在本目录之外声明独立层（例如 [`dsh-cua-mcp`](../computer-use/cua-mcp/README.zh.md)）。

## 目录

- [包](#packages)
- [相关文档](#related-documentation)
- [开发备注](#dev-note)

<a id="packages"></a>
## 包

| 包 | 职责 | ctx key |
|---|---|---|
| [`base`](base/README.zh.md) | 基于 base 的 profile 共享核心 | —（仅 patch） |
| [`acp-app`](acp-app/README.zh.md) | 基于 base、仅用于自动化的 ACP stdio 应用 | 挂载 ACP bridge |
| [`web-app`](web-app/README.zh.md) | 基于 base 的浏览器应用层 | 挂载多条 Web 配置行 |
| [`headless`](headless/README.zh.md) | 基于 base 的一次性命令行任务应用 | `headless-runner` |
| [`sdk-app`](sdk-app/README.zh.md) | 基于 base 的 SDK JSON-RPC stdio 应用 | 挂载 SDK 服务器 |
| [`sdk-preset`](sdk-preset/README.zh.md) | 在 SDK 应用之上挂载 Web 应用的 agent preset | —（仅 patch） |
| [`sdk-minimal`](sdk-minimal/README.zh.md) | 不使用 base 或 Web 的独立极简 SDK 应用 | —（完整 patch 树） |
| [`codex-base`](codex-base/README.zh.md) | Codex 优先覆盖层：用 Codex app-server 驱动器替代默认驱动器并移除 DeepSeek provider 行 | `codexAgentLoop` |
| [`codex-web`](codex-web/README.zh.md) | Codex 的 Web 覆盖层：隐藏 DeepSeek 账号与导入行，安装 `codex` preset | —（仅 patch） |
| [`codex2-web`](codex2-web/README.zh.md) | 按轮 `codex exec --json` 的 Web 覆盖层：无常驻 `app-server` 进程，安装 `codex2` preset | —（仅 patch） |
| [`comagic-base`](comagic-base/README.zh.md) | Comagic 优先覆盖层：用 Comagic CLI 驱动器替代默认驱动器并移除 DeepSeek provider 行 | `comagicAgentLoop` |
| [`comagic-web`](comagic-web/README.zh.md) | Comagic 的 Web 覆盖层：隐藏 DeepSeek 账号与导入行，安装 `comagic` preset | —（仅 patch） |
| [`cursor-base`](cursor-base/README.zh.md) | Cursor 优先覆盖层：用 Cursor SDK 驱动器替代默认驱动器并移除 DeepSeek provider 行 | `cursorAgentLoop` |
| [`cursor-web`](cursor-web/README.zh.md) | Cursor 的 Web 覆盖层：隐藏 DeepSeek 账号与导入行，安装 `cursor` preset | —（仅 patch） |

内置组合包从 dsh 安装目录解析；树外（out-of-tree）组合包通过 `dsh plugin --profile <name> add <package>` 安装进 profile。

<a id="related-documentation"></a>
## 相关文档

- [dsh 应用](../../apps/cli/README.zh.md)——启动 profile 的 `dsh` 命令。
- [app-boot](../boot/app-boot/README.zh.md)——profile 如何解析、分层与定制。
- [基础组合包 patch](base/cordis.patch.yml)——共享基础插件行（可运行 `pnpm run gen-doc-graphs --print composition` 按需渲染组合图）。

<a id="dev-note"></a>
## 开发备注

无。
