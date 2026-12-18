# Agent Note: Cursor 双路径登录走已存凭据与 authorization

Status: implemented

[English](2026-12-18-cursor-dual-path-login.md) | 中文

## 问题

Cursor 组合原先要求在进程启动前配置 `CURSOR_API_KEY`。Web Models 页没有 Cursor 卡，官方 SDK 铸出用户 API Key 的登录也没有 DSH 界面。复制 DeepSeek 账号栈会带上 Cursor SDK 调用用不到的资料、余额和通知机制。通用 authorization Web Remote 在本次改动里只有 Cursor 一个调用方。

## 决定

Cursor 鉴权继续落在现有凭据库和 `ctx.authorization` 上。粘贴的密钥是 `CURSOR_API_KEY` 引用。SDK 登录写入 grant `agent-loop-cursor/login`，载荷为 `{ apiKey, email, expiresAt }`，并且不把该密钥再写入 `CURSOR_API_KEY`。解析顺序是已保存的文件密钥，然后是未过期登录记录，然后是启动环境和 `.env`。`describe().source` 区分已存值与环境值，避免环境变量压过登录。

Cursor Host 插件拥有 `cursor` Remote（`status`、流式 `login`、`cancelLogin`、`logout`），内部调用 `authorization.begin` / `cancel`，与 DeepSeek 账号的拆分相同。Cursor 客户端插件拥有 Models 卡扩展和首次运行引导。DeepSeek 引导和通用 `providerUsable` 保持不变。`cursor-base` 挂载 `cursor-auth`，并在真正驱动 OpenAI 路由之前禁用 `llm-pi-ai`。Headless 继续禁用凭据库和 authorization，因此登录不可用，解析仍只认环境。

OpenAI API Key 之后可以复用 Models 页。pi-ai 或 ChatGPT 的 Web 登录等到出现第二个 Web 调用方时再补 authorization Remote。

## 考虑过的替代方案

**复制 DeepSeek 账号服务。** 否决，因为 Cursor 登录产物是会过期的 API Key，不是带资料和计费接口的账号 token。

**现在就加通用 authorization Remote。** 否决，因为本次只有一个 Web 调用方。pi-ai 已注册 Host flow，但还没有 Web 登录调用方。

**把 DeepSeek 引导改成跟随默认路由。** 否决，因为库存 Web 仍走 DeepSeek 引导，而 `cursor-web` 里该步骤已以 `adapter-absent` 结束。

**把铸出的密钥写入 `CURSOR_API_KEY`。** 否决，因为退出登录和清除粘贴密钥会互相覆盖。

## 后果

`cursor-web` 可以在无 Key 时启动。下一次运行和模型发现会立刻用上已保存密钥或登录，无需重启。Models 页绿点仍按密钥判断，因为 `describeRecord` 不含到期时间；Cursor 卡片扩展显示登录状态。退出登录不会在 Cursor 侧吊销已铸密钥。

验证：凭据解析测试、可替换 SDK 的登录 flow 测试、`describeRecord` 脱敏测试、目录可配置提供方注册，以及 Cursor 客户端扩展与引导测试。
