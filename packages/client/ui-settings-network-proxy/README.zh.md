---
description: "通用的 dsh Web 客户端出站网络代理配置服务与独立设置导航页。"
kind: "package-reference"
---

# @deepseek-ai/dsh-client-ui-settings-network-proxy

[English](README.md) | 中文

## 概述

本包为 dsh Web profile 提供独立的 **网络代理** 设置页。宿主半侧通过 `.volatile()` 声明热更新代理配置（`mode`、`proxyUrl`、`noProxy`），经由 `@deepseek-ai/dsh-http-proxy` 统一应用到 `fetch`、Node `http`/`https`/`http2` 与子进程环境，并提供 `status` 与 `test` Remote 方法；浏览器半侧在宿主提供该命名空间时注册独立的 `network-proxy` 设置页与侧栏图标。

## 目录

- [使用本包](#use-this-package)
- [实现原理](#understand-the-implementation)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)

-----

<a id="use-this-package"></a>
## 使用本包

在挂载了 `dsh-settings` 与 `dsh-client-ui-settings-general` 的任意 Web 组合中挂载本插件，并通过 `probeUrl` 指定**测试连接**按钮要探测的目标 HTTPS 地址（例如在 `cursor-web` 中配置为 `https://api2.cursor.sh`）：

```yaml
- id: network-proxy
  name: '@deepseek-ai/dsh-client-ui-settings-network-proxy'
  config:
    probeUrl: https://api2.cursor.sh
```

配置字段：

| 字段 | 热更新 | 说明 |
|---|---|---|
| `mode` | 是 | `env` 跟随启动环境变量，`custom` 使用下方 `proxyUrl`，`direct` 强制所有出站直连。 |
| `proxyUrl` | 是 | `mode` 为 `custom` 时使用的 `http://` 或 `https://` 代理地址（例如 `http://127.0.0.1:7897`）。 |
| `noProxy` | 是 | `mode` 为 `custom` 时绕过代理的逗号分隔主机名或域名后缀；本机回环地址始终自动绕过。 |
| `probeUrl` | 否 | 设置页连通性测试使用的目标 HTTPS 地址。 |
| `probeTimeoutMs` | 否 | 单次连通性测试超时时间（毫秒，默认 `10000`）。 |

-----

<a id="understand-the-implementation"></a>
## 实现原理

宿主服务（`NetworkProxyService`）在启动和收到 `loader/volatile-update` 时串行化切换代理覆盖层，调用 `installProxyPolicy` 热更新路由策略，并在插件卸载时还原启动时的代理状态。状态回显与错误消息都会自动脱敏代理 URL 中的账号密码。

浏览器半侧挂载 `networkProxy` Remote 客户端，通过 `SettingsFormModel` 绑定 `ctx.configForms.get('network-proxy')`，并在宿主提供 `network-proxy` 命名空间时注册 `settings.section`（`id: 'network-proxy'`，`order: 30`）及其 `settings.section.icon`（`IconGlobeOutlineMedium`）。

-----

<a id="model-experience"></a>
## 模型体验

无。本包仅管理出站传输代理配置与浏览器设置界面，不注入提示词、工具模式或模型可见文本。

#### KV 缓存影响

无；不改动任何请求前缀或模型 token。

-----

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作

- **仅支持 HTTP(S) 代理协议** — 填写 `socks5://` 会在界面提示改用 HTTP 代理地址；Clash/Mihomo 等支持混合端口（如 `7897`）的代理软件可直接填写 `http://127.0.0.1:7897`。
- **进行中的连接平滑收尾** — 切换模式时会温和关闭空闲的 HTTP/2 代理会话，正在输出的回复继续完成，新发起的连接立即采用新策略。
