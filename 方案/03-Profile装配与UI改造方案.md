# 03 Profile 装配与 Web UI 改造方案

本文档定义如何以**叠加 Bundle（Patch Layer）+ 专属 Profile** 的方式，将 `@deepseek-ai/dsh-agent-loop-cursor` 装配到 `deepseek-harness` 的 Headless CLI 与 Web UI 中，彻底实现**零 `DEEPSEEK_API_KEY` 启动**，并为后续 Web UI DIY 预留清晰入口。

---

## 1. 两层叠加 Bundle 设计

### 1.1 Bundle 1：`packages/bundle/cursor-base`（`@deepseek-ai/dsh-cursor-base`）

定位：叠加在 `@deepseek-ai/dsh-base` 之后，同时服务 `cursor-headless` 与 `cursor-web`。**仅操作 `dsh-base` 中已存在的行 ID，不碰任何 Web 专属行 ID。**

#### 目录结构
```text
packages/bundle/cursor-base/
├── package.json
├── tsconfig.json        # 如无 TS 源码可省略或参考纯 patch bundle
├── README.md
├── locale/
│   ├── en.json
│   └── zh.json
└── cordis.patch.yml
```

#### `package.json` 关键字段
```json
{
  "name": "@deepseek-ai/dsh-cursor-base",
  "description": "Cursor-first base overlay bundle: replaces dsh-agent-loop with @cursor/sdk and removes DeepSeek LLM provider requirements",
  "version": "0.3.0-rc.2",
  "private": true,
  "type": "module",
  "exports": {
    "./cordis.patch.yml": "./cordis.patch.yml",
    "./package.json": "./package.json",
    "./locale/*.json": "./locale/*.json"
  },
  "dsh": {
    "bundle": {
      "patch": "./cordis.patch.yml"
    }
  },
  "dependencies": {
    "@deepseek-ai/dsh-agent-loop-cursor": "workspace:*"
  }
}
```
> **重要约束（`verify-cordis-config`）**：`cordis.patch.yml` 中 `insert` 出的每一个裸包名（`@deepseek-ai/dsh-agent-loop-cursor`、`@deepseek-ai/dsh-agent-loop-cursor/model-catalog`）所属的 npm 包**必须**出现在该 Bundle 的 `dependencies` 中！

#### `packages/bundle/cursor-base/cordis.patch.yml` 完整草案
```yaml
# Cursor-first base overlay: applied after @deepseek-ai/dsh-base (and after mode bundle).
# 1. 禁用上游默认 agent-loop 与所有强制/隐式依赖 DeepSeek API 或裸 ctx.llm.stream() 的行。
# 注意：绝不能直接修改既有 id 行的 `name`，必须 `disabled: true` 后在 `- insert:` 新增！

- id: agent-loop
  disabled: true

- id: llm-deepseek
  disabled: true

- id: llm-deepseek-account
  disabled: true

- id: deepseek-account
  disabled: true

- id: deepseek-auth
  disabled: true

- id: deepseek-llm-api-extensions
  disabled: true

- id: session-log-deepseek
  disabled: true

- id: session-title-llm
  disabled: true

- id: compaction-basic
  disabled: true

- id: command-compact
  disabled: true

- id: web-search-deepseek
  disabled: true

- id: web-deepseek-api
  disabled: true

- id: llm-retry
  disabled: true

# 2. 将默认模型指向 cursor-sdk 虚拟模型目录（整块覆盖 config）
- id: agent-default-model
  config:
    provider: cursor-sdk
    model: composer-2.5

# 3. 插入 Cursor 模型目录与 Cursor 主循环插件
- insert:
    - id: llm-cursor-catalog
      name: '@deepseek-ai/dsh-agent-loop-cursor/model-catalog'
      config:
        provider: cursor-sdk
        displayName: Cursor SDK
        models:
          - id: composer-2.5
            name: Composer 2.5
            description: Cursor first-party coding model via @cursor/sdk
            contextWindow: 200000
          - id: claude-4-sonnet
            name: Claude 4 Sonnet (Cursor)
            description: Routed through Cursor SDK
            contextWindow: 200000
          - id: gpt-5
            name: GPT-5 (Cursor)
            description: Routed through Cursor SDK
            contextWindow: 200000

    - id: agent-loop-cursor
      name: '@deepseek-ai/dsh-agent-loop-cursor'
      config:
        provider: cursor-sdk
        apiKeyEnv: CURSOR_API_KEY
        defaultModel: composer-2.5
        runtime: local
        autoReview: false
        settingSources:
          - project
          - user
        cloudRepos: []
        cloudAutoCreatePR: false
        stallTimeoutMs: 120000
        modelSwitchPolicy: recreate
```

> **关于 `models` 清单**：Stage 0 安装 `@cursor/sdk` 后，确认当前 Cursor SDK 账号支持的最新标准模型 ID，并将默认列表校准为真实可用的模型 ID；同时 `model-catalog.ts` 允许用户在 `~/.dsh/profiles/cursor-web/cordis.patch.yml` 里自由增删模型。

---

### 1.2 Bundle 2：`packages/bundle/cursor-web`（`@deepseek-ai/dsh-cursor-web`）

定位：叠加在 `@deepseek-ai/dsh-web-app` 与 `@deepseek-ai/dsh-cursor-base` 之上，仅用于 `cursor-web` Profile。负责：
1. 隐藏 Web UI 中与 DeepSeek 账号登录、DeepSeek 对话导入、旧 `agent-loop` 并发设置相关的 UI 插件；
2. 声明精简的 `preset-cursor`（不往每个会话里挂载多余的 DSH 原生 Bash/FS/Compaction 工具，因为 Cursor SDK 自带执行能力），并将 `agent-preset-registry` 的默认 Preset 切换为 `cursor`。

#### 目录结构
```text
packages/bundle/cursor-web/
├── package.json
├── README.md
├── locale/
│   ├── en.json
│   └── zh.json
├── cordis.patch.yml
└── presets/
    └── cursor.patch.yml
```

#### `package.json` 关键字段
```json
{
  "name": "@deepseek-ai/dsh-cursor-web",
  "description": "Cursor-first Web UI overlay bundle: disables DeepSeek account/import surfaces and sets the default cursor agent preset",
  "version": "0.3.0-rc.2",
  "private": true,
  "type": "module",
  "exports": {
    "./cordis.patch.yml": "./cordis.patch.yml",
    "./presets/cursor.patch.yml": "./presets/cursor.patch.yml",
    "./package.json": "./package.json",
    "./locale/*.json": "./locale/*.json"
  },
  "dsh": {
    "bundle": {
      "patch": [
        "./cordis.patch.yml",
        "./presets/cursor.patch.yml"
      ]
    }
  },
  "dependencies": {
    "@deepseek-ai/dsh-agent-preset": "workspace:*",
    "@deepseek-ai/dsh-persona": "workspace:*"
  }
}
```

#### `packages/bundle/cursor-web/cordis.patch.yml`
```yaml
# Cursor-first Web UI overlay: applied after dsh-web-app and dsh-cursor-base.

# 禁用 DeepSeek 专属 UI 与旧 agent-loop 设置卡片
- id: ui-settings-account
  disabled: true

- id: ui-account-notifications
  disabled: true

- id: ui-settings-agent-loop
  disabled: true

- id: deepseek-chat-import
  disabled: true

# 将 Web 会话默认 Preset 切换到下方定义的 cursor preset
- id: agent-preset-registry
  disabled: false
  config:
    default: cursor
```

#### `packages/bundle/cursor-web/presets/cursor.patch.yml`
```yaml
# Agent preset cursor: 轻量级会话组合，工具与上下文管理全部由 @cursor/sdk 内部托管，
# 避免向 agent.ctx 挂载冗余的 DSH 原生 bash/fs/compaction 插件。
- insert:
    - id: preset-cursor
      name: '@deepseek-ai/dsh-agent-preset'
      config:
        id: cursor
        order: 0
        plugins:
          - id: persona
            name: '@deepseek-ai/dsh-persona'
            config:
              prefix: Cursor SDK Agent
              complete: true
              includeRuntimeContext: false
```

> **提示**：由于 `dsh-web-app` 本身仍然保留了 `ui-sidebar-files`、`ui-sidebar-documentpreview`、`ui-sidebar-terminal`、`ui-workspace`、`ui-model-selection`、`ui-conversation`、`ui-tool`、`ui-deliverables`（自动展示 git 改动文件卡片 `workspace-changes`！），这些高价值 Web 能力在 `cursor-web` 下**全部自动保留可用**！

---

## 2. Profile 与 CLI 注册清单

### 2.1 `packages/util/official-bundles/src/bundles.ts`
在 `PROFILE_TEMPLATES` 中新增两个 Profile 模板（保留原 `web`、`headless` 不动）：

```ts
export const PROFILE_TEMPLATES: Record<string, ProfileTemplate> = {
  // ... 原有模板保持不变 ...
  'cursor-web': {
    bundles: [
      '@deepseek-ai/dsh-base',
      '@deepseek-ai/dsh-web-app',
      '@deepseek-ai/dsh-cursor-base',
      '@deepseek-ai/dsh-cursor-web',
    ],
  },
  'cursor-headless': {
    bundles: [
      '@deepseek-ai/dsh-base',
      '@deepseek-ai/dsh-headless',
      '@deepseek-ai/dsh-cursor-base',
    ],
  },
}
```
> 修改 `bundles.ts` 后，如果仓库存在官方目录校验/生成脚本（`pnpm run gen-official-bundle-catalog` / `verify-official-bundle-catalog`），在 Stage 5 一并检查是否需要重新生成或更新白名单。

### 2.2 `apps/cli/package.json`
在 `dependencies` 中添加这两个新 Bundle 及核心插件（保证 `dsh` 安装锚点 `INSTALL_ANCHOR` 能解析到它们）：
```json
"@deepseek-ai/dsh-agent-loop-cursor": "workspace:*",
"@deepseek-ai/dsh-cursor-base": "workspace:*",
"@deepseek-ai/dsh-cursor-web": "workspace:*"
```

### 2.3 根 `package.json` 便捷启动脚本（可选，方便日常开发）
在根 `package.json` 的 `scripts` 中增加（先检查 `scripts/verify-application-entrypoints.ts` 对新增 script 的分类规则，避免触犯入口检查！）：
- 如 `verify-application-entrypoints.ts` 对根脚本有严格白名单，推荐直接通过标准 CLI 入口启动（零侵入）：
  ```sh
  pnpm dsh --profile cursor-web
  pnpm dsh --profile cursor-headless "你的任务"
  ```
- 若需要热重载前端开发：`pnpm run dev:web` 是否支持 `--profile` 可在 Stage 4 查看 `scripts/dev-web.ts` 确认。

### 2.4 `pnpm-workspace.yaml` 供应链策略适配（极关键！）
当前仓库启用了 pnpm 10/11 严格供应链门禁：
1. **`allowBuilds`**：如果 `@cursor/sdk` 或其传递依赖包含 `postinstall`/`install` 脚本，安装时 pnpm 会硬失败并提示需要审核的包名。`comagic` 需在 Stage 0 审查该脚本是否安全（例如解压原生二进制）后，显式登记到 `pnpm-workspace.yaml` 的 `allowBuilds` 并加注释；
2. **`minimumReleaseAgeExclude`**：如果 `@cursor/sdk` 及其平台子包是近期发布的版本，可能触发发布冷静期拦截，需仿照 `pnpm-workspace.yaml` 第 106–117 行 `@anthropic-ai/claude-agent-sdk` 和 `@openai/codex` 的写法，把精确版本号加入 `minimumReleaseAgeExclude`。

---

## 3. Web UI 二期 DIY 扩展蓝图（一期跑通后再按需实施）

由于你拥有完整源码，一期跑通纯 `CURSOR_API_KEY` 对话闭环后，可以完全遵循 DSH 客户端插件架构（`packages/client/AGENTS.md`）按需叠加以下 DIY 插件，无需改任何核心代码：

1. **Cursor 专属设置卡片（`packages/client/ui-settings-cursor`）**：
   - 参考 `packages/client/ui-settings-agent-loop` 和 `docs/cookbook/adding-a-settings-card.md`；
   - 在 Web 设置页提供表单：输入并保存 `CURSOR_API_KEY`（通过 `settings-controller` / `credentials` 写入 `$DSH_HOME/.credentials.yaml`，前端永不回显明文）、切换 `local` / `cloud` 模式、勾选 `autoReview` 与 `settingSources`、管理自定义模型 ID。
2. **Cursor 工具专属卡片视图（注册到 `ui-tool` Slot）**：
   - 一期由 `ui-tool` 通用兜底卡片渲染 Cursor 工具调用；
   - 二期可针对 Cursor 常见工具名（`Read`、`Edit`、`Write`、`Shell`、`Grep`、`MCP:*`）注册定制 Renderer，展示更直观的代码 Diff 与命令输出折叠。
3. **品牌与首页定制（替换 `id: ui-brand-official`）**：
   - 在 `packages/bundle/cursor-web/cordis.patch.yml` 中禁用 `ui-brand-official`，挂载自己的品牌插件包，自定义侧边栏 Logo、应用标题与首页空白态提示。
4. **Session 标题 Cursor 生成器（可选）**：
   - 一期用基础截断标题；二期可新增轻量子插件在首轮结束后异步生成可读中文/英文标题。

---

## 4. 实施记录（装配层实际落地）

1. **仓库约束优先于草案**：`scripts/check-workspace-constraints.ts` 要求所有 workspace 包都是 release member，因此三个新包均未设置 `private: true`，而是补上 `publishConfig.access: public` 与 `repository` 字段。
2. **子路径别名必须手写**：`pnpm run gen-tsconfig-paths` 只生成包根别名；`@deepseek-ai/dsh-agent-loop-cursor/model-catalog` 需在 `tsconfig.base.json` 手写映射，否则 `verify-cordis-config` 会报“未通过 tsconfig paths 解析到源码”。
3. **额外禁用 `plugin-package-inventory-deepseek`**：该行等待 `deepseekLlmApiExtensions` 服务，禁用 DeepSeek 扩展后会在启动时产生 “1 entry did not activate” 告警；加入 `cursor-base` 后 headless 启动干净。
4. **`preset-cursor` 使用空插件列表**：Cursor 拥有系统提示、工具与审批，挂载 DSH persona/FS/Bash/Compaction 只会产生无效配置；保留该声明仅为满足 `agent-preset-registry` 的默认值必须指向已注册 preset。
5. **Profile 模板与隐藏清单**：除 `PROFILE_TEMPLATES` 外，还需把 `@deepseek-ai/dsh-cursor-base`、`@deepseek-ai/dsh-cursor-web` 加入 `HIDDEN_BUNDLES`，否则 `official-bundles` 的既有测试会失败。
6. **测试前置构建**：`pnpm exec vitest` 前需先执行 `pnpm run build:artifacts`（否则 vendor/credentials 等包的 `lib/` 缺失，Vite 无法解析 `@deepseek-ai/cordis`）。
