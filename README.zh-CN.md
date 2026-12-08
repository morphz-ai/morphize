# Morphize

[English](./README.md)

**Morphize** 是一个面向 AI Agent 的 **结构化上下文引擎（Structured Context Engine）**。它用可事务治理、容量有界的上下文运行时，替代传统只增不减的线性对话历史与有损摘要。

## 核心机制

Morphize 不把越来越长的原始聊天流水账直接塞进模型，而是将每一轮活跃上下文划分为三层：

- **Inbox**：每轮用户消息、助手输出和工具结果都会进入有序观测流，并分配紧凑的引用句柄（`@e1`、`@e2` ...）。
- **Mind**：模型通过事务把重要事实、决策、计划和约束提炼为结构化认知帧（`f1`、`f2` ...），并保留来源证据与语义关联；关键条目可标记 `protected` 防止误淘汰。
- **Archive**：当某条原始观测已经被充分吸收进 **Mind**，模型可将其从当前窗口退役（`retire`）。退役条目仍无损保存在本地 SQLite 中，配合中英文全文索引随时通过 `recall` 按需调回。

当上下文占用逼近预算阈值（`normal` -> `notice` -> `warning` -> `critical`）时，引擎会在保持工具 Schema 不变（稳定 KV Cache）的前提下暂停外部物理工具，直到模型通过 `context_tx` 完成整理并释放空间。

## 快速示例（`@morphize/core`）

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

// 2. 提炼为 Mind 帧并退役原始观测
await engine.applyContextTx(
  'session-1',
  '(context-tx (base-version 0) (reason "absorb u-1") (derive f1 (from @e1) (fact "Apollo 权限校验与一键回滚")) (retire @e1))',
)

// 3. 生成有界投影上下文，并在需要时从 Archive 全文召回
const snapshot = await engine.project('session-1', { turn: 2, tokenBudget: 64000 })
const hits = await engine.recall('session-1', { mode: 'search', query: '权限' })

console.log(snapshot.renderedSexpr)
console.log(hits.hits)
await engine.close()
```

## DeepSeek Harness 插件（`@morphize/dsh`）

`@morphize/dsh` 为 DeepSeek Harness 提供开箱即用的上下文管理能力：

- **上下文工具与整理门控**：注入 `context_tx` 与 `recall` 工具，实时评估上下文压力并在临界状态下保护工具执行边界。
- **会话级容量调节**：可通过界面控件或 `/memory` 命令按会话灵活调整活跃上下文上限。
- **右侧上下文面板**：集成 Mind 列表（支持 `受保护` 标签与筛选）与力导向关系图谱、Inbox 观测流、FTS5 归档检索，以及可折叠语法着色的 S-Expr 上下文阅读器。

## 仓库结构

| 模块 | 说明 |
| --- | --- |
| [`crates/morphize-context`](./crates/morphize-context) | S-Expr AST、MVCC `context_tx` 事务引擎、状态哈希与有界上下文投影 |
| [`crates/morphize-memory`](./crates/morphize-memory) | 基于 SQLite 的持久化存储与中英文 FTS5 `recall` 检索引擎 |
| [`packages/morphize-node`](./packages/morphize-node) | `MorphizeEngine` 的 N-API Node.js 原生绑定包（`@morphize/core`） |
| [`packages/dsh-plugin`](./packages/dsh-plugin) | DeepSeek Harness 插件与上下文面板（`@morphize/dsh`） |

## 本地开发

### 环境要求

- **Rust** `>= 1.80`
- **Node.js** `>= 20`
- **pnpm** `10.x`

### 构建与测试

```bash
pnpm install
pnpm build
pnpm test
```

分模块测试命令：

```bash
pnpm test:rust   # Rust workspace 测试
pnpm test:node   # @morphize/core 原生绑定测试
pnpm test:dsh    # @morphize/dsh 运行时、HTTP/SSE 与客户端测试
```

## 开源协议

本仓库所有 Crate 与 Package 均基于 [MIT License](./LICENSE) 开源。
