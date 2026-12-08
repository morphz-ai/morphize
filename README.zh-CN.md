# Morphize

[English](./README.md)

**Morphize** 是一个面向 AI Agent 的 **结构化上下文引擎（Structured Context Engine）**。它由两个可独立组合、协同工作的核心组件构成——**Context（`morphize-context`）** 与 **Memory（`morphize-memory`）**，用可事务治理、容量有界的运行时，替代传统只增不减的线性对话历史与有损摘要。

## 核心架构

Morphize 不把越来越长的原始聊天流水账直接塞进模型，而是由 **Context** 与 **Memory** 分工管理三层结构：

- **Context（`morphize-context`）** —— 负责活跃上下文窗口的组织、事务演进与预算控制：
  - **Inbox**：每轮用户消息、助手输出和工具结果进入有序观测流，并分配紧凑的引用句柄（`@e1`、`@e2` ...）。
  - **Mind**：模型通过事务把关键事实、决策、计划和约束提炼为结构化认知帧（`f1`、`f2` ...），保留来源证据与语义关联；关键帧可标记 `protected` 防止误淘汰。
  - **分级压力控制**：当上下文占用逼近阈值（`normal` -> `notice` -> `warning` -> `critical`）时，保持工具 Schema 不变（稳定 KV Cache），暂停外部物理工具，直到模型通过 `context_tx` 完成整理并释放空间。
- **Memory（`morphize-memory`）** —— 负责持久化存储与跨轮召回：
  - **Archive**：当原始观测被吸收进 **Mind** 后，模型可将其从当前窗口退役（`retire`）。退役条目无损保存在本地 SQLite 中，配合中英文全文索引通过 `recall` 按需调回。

## 快速上手

`@morphize/core` 已提供 5 大主流平台（`darwin-arm64`、`darwin-x64`、`linux-x64-gnu`、`linux-arm64-gnu`、`win32-x64-msvc`）的预编译原生包，直接通过 npm 安装即可，无需在本机配置 Rust 编译环境。

### 1. 在 DeepSeek Harness 中安装（`@morphize/dsh`）

```bash
dsh plugin --profile web add @morphize/dsh
```

并在该 Profile 的 `package.json` 中确认 `dsh.profile.bundles` 包含 `"@morphize/dsh"`：

```json
{
  "dsh": {
    "profile": {
      "bundles": ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app", "@morphize/dsh"]
    }
  }
}
```

加载后，`@morphize/dsh` 将同时接入 Context 与 Memory 能力：

- 注入 `context_tx` 与 `recall` 工具，实时评估上下文压力并在临界状态下保护工具边界。
- 支持通过界面上限控件或 `/context` 命令（`status`、`auto`、`64k` 等）按会话调节活跃上下文上限。
- 在右侧栏提供 **Context** 面板，集成 Mind 列表（支持 `受保护` 标签与筛选）、力导向关系图谱、Inbox 观测流、FTS5 归档检索以及可折叠语法着色 S-Expr 阅读器。

### 2. 在 OpenClaw 中安装（`@morphize/openclaw`）

```bash
openclaw plugins install @morphize/openclaw
```

在 `openclaw.json` 中启用 `morphize` 上下文引擎插槽：

```json
{
  "plugins": {
    "slots": {
      "contextEngine": "morphize"
    },
    "entries": {
      "morphize": {
        "enabled": true
      }
    }
  }
}
```

`@morphize/openclaw` 完整实现了 OpenClaw `ContextEngine` 生命周期（`bootstrap`、`ingest`、`ingestBatch`、`assemble`、`afterTurn`、`compact`，并设置 `ownsCompaction: true`），自动注入 `context_tx` 与 `recall`，通过 `before_tool_call` 执行临界压力门控，并提供 `/morphize` 命令（`status`、`64k`、`auto`、`inspect`、`recall`）。

### 3. 直接在 Node.js 中使用（`@morphize/core`）

```bash
npm install @morphize/core
```

```js
import { MorphizeEngine } from '@morphize/core'

const engine = await MorphizeEngine.open('./context.db')
await engine.ensureContext('session-1')

// 1. 摄取本轮对话观测到 Inbox
await engine.ingestObservations('session-1', [
  {
    externalId: 'u-1',
    hostSeq: 1,
    turn: 1,
    kind: 'user_message',
    body: 'Project Apollo 需要严格的权限校验，并支持一键回滚。',
  },
])

// 2. 提炼为 Mind 帧、保护关键帧并退役原始观测
await engine.applyContextTx(
  'session-1',
  '(context-tx (base-version 0) (reason "absorb u-1") (derive f1 (from @e1) (fact "Apollo 权限校验与一键回滚")) (protect f1) (retire @e1))',
)

// 3. 生成有界投影上下文，并在需要时从 Archive 全文召回
const snapshot = await engine.project('session-1', { turn: 2, tokenBudget: 64000 })
const hits = await engine.recall('session-1', { mode: 'search', query: '权限' })

console.log(snapshot.renderedSexpr)
console.log(hits.hits)
await engine.close()
```

> 注：Python 原生绑定（`morphize`）与 Hermes 插件（`morphize-hermes`）暂未发布至 PyPI，可通过下方源码命令一键编译安装：

### 4. 在 Hermes Agent 中安装（`morphize` + `morphize-hermes`）

```bash
# 从源码编译 Python 绑定并安装 Hermes 双组件插件
cd morphize
uv venv .venv && uv pip install --python .venv/bin/python maturin
.venv/bin/pip install --no-build-isolation ./packages/morphize-py
.venv/bin/pip install --no-deps ./packages/hermes-plugin
.venv/bin/morphize-hermes install
```

在 `$HERMES_HOME/config.yaml` 中同时启用 Morphize 的 Context 与 Memory 插槽：

```yaml
context:
  engine: morphize

memory:
  provider: morphize
```

## 从源码构建

需要 **Rust >= 1.80**、**Node.js >= 20** 与 **pnpm 10.x**：

```bash
git clone https://github.com/morphz-ai/morphize.git
cd morphize
pnpm install
pnpm build
```

## 仓库结构

| 模块 | 说明 |
| --- | --- |
| [`crates/morphize-context`](./crates/morphize-context) | S-Expr AST、MVCC `context_tx` 事务引擎、状态哈希与有界上下文投影 |
| [`crates/morphize-memory`](./crates/morphize-memory) | 基于 SQLite 的持久化存储与中英文 FTS5 `recall` 检索引擎 |
| [`packages/morphize-node`](./packages/morphize-node) | `MorphizeEngine` 的 N-API Node.js 原生绑定包（`@morphize/core`） |
| [`packages/dsh-plugin`](./packages/dsh-plugin) | DeepSeek Harness 插件与上下文面板（`@morphize/dsh`） |
| [`packages/openclaw-plugin`](./packages/openclaw-plugin) | OpenClaw `ContextEngine` 插件与 `/morphize` 命令（`@morphize/openclaw`） |
| [`packages/morphize-py`](./packages/morphize-py) | 基于 PyO3 + maturin 的 Python 原生绑定（`morphize`） |
| [`packages/hermes-plugin`](./packages/hermes-plugin) | Hermes Agent 双组件插件：`ContextEngine` + `MemoryProvider`（`morphize-hermes`） |

## 运行测试

```bash
pnpm test          # 全量测试：Rust + @morphize/core + @morphize/dsh + @morphize/openclaw
pnpm test:rust     # Rust workspace 测试
pnpm test:node     # @morphize/core 原生绑定测试
pnpm test:dsh      # @morphize/dsh 运行时、HTTP/SSE 与客户端测试
pnpm test:openclaw # @morphize/openclaw ContextEngine 生命周期、门控与命令测试
```

## 预编译发布

`@morphize/core` 主包仅包含纯 JS 与类型定义，通过 `optionalDependencies` 按平台自动拉取对应的预编译 `.node` 原生包，官方支持以下 5 个目标平台：

- `darwin-arm64`（`@morphize/core-darwin-arm64`）
- `darwin-x64`（`@morphize/core-darwin-x64`）
- `linux-x64-gnu`（`@morphize/core-linux-x64-gnu`）
- `linux-arm64-gnu`（`@morphize/core-linux-arm64-gnu`）
- `win32-x64-msvc`（`@morphize/core-win32-x64-msvc`）

可在本地构建后直接验证打包产物及 `optionalDependencies` 隔离加载链路：

```bash
pnpm build
pnpm stage:release:local
```

自动化多平台构建与发布流程位于 [`.github/workflows/release.yml`](./.github/workflows/release.yml)。

## 开源协议

本仓库所有 Crate 与 Package 均基于 [MIT License](./LICENSE) 开源。
