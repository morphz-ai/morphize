# Morphize

[English](./README.md)

**Morphize** 是一个面向 AI Agent 的 **结构化上下文引擎（Structured Context Engine）**，将传统的追加式线性对话历史升级为可事务治理、容量有界且状态可审计的上下文运行时。

Morphize 并非外挂式的“外部记忆插件”，而是直接重构进入大模型窗口本身的活跃上下文组织方式——将每一轮上下文抽象为受事务治理的 **`ContextDB`**（`Mind` AST + `Inbox` 有序观测流 + MVCC `context_tx` 事务 + 无损 FTS5 `Archive`）。

## 为什么做结构化上下文引擎？

在长周期 Agent 任务中，纯粹“只追加不整理”的线性上下文会迅速膨胀：过期的工具输出占满窗口，而粗暴线性摘要又会丢失关键约束和证据溯源。

Morphize 从 **上下文运行时层** 解决这一问题：

- **Inbox-First 观测摄取**：所有用户输入、助手输出与工具结果按序进入持久化 `Inbox`，并分配紧凑的 `@eN` 引用句柄。
- **Mind AST 认知层（`frames`、`relations`、`protected`、`retiring`）**：模型通过声明式事务直接维护 `ContextDB` 中的结构化状态——将散落观测提炼为带类型的 `f-N` 认知帧、建立证据溯源（`@eN -> f-N`）与语义关系，并为关键不变式标记 `protected` 防误淘汰保护。
- **MVCC `context_tx` 与 Merkle 承诺**：每一次上下文变更（`derive`、`revise`、`retire`、`protect`、`unprotect`、`relate`、`checkpoint`、`rollback`）都具备版本 CAS 校验与确定性状态哈希。
- **有界投影与分级压力门控**：按模型真实窗口或会话自定义上限执行投影，压力分级从 `normal` -> `notice` -> `warning` -> `critical`。到达临界线时保持工具 Schema 不变（稳定 KV Cache），临时门控外部物理工具，直到模型完成 `context_tx` 整理并释放空间。
- **无损 SQLite + FTS5 按需召回（`recall`）**：被 `retire` 移出活跃上下文窗口的内容永久保留于本地 SQLite，结合 `icu_segmenter` 中英文分词提供游标翻页检索与 `@eN` 原文按需唤醒。

## 架构概览

```text
   宿主会话事件 (用户 / 助手 / 工具返回)
                         │
                         ▼
         ┌───────────────────────────────┐
         │      morphize-memory          │  SQLite 持久化 + FTS5 (icu_segmenter)
         │  (observations, context_tx)   │
         └───────────────┬───────────────┘
                         │
                         ▼
         ┌───────────────────────────────┐
         │      morphize-context         │  S-Expr AST · MindState · Merkle 哈希
         │    Inbox-First 有界投影       │  压力计算 + 临界整理投影切片
         └───────────────┬───────────────┘
                         │
            ┌────────────┴────────────┐
            ▼                         ▼
   @morphize/core              @morphize/dsh
 (napi-rs Node 原生绑定)   (DeepSeek Harness 零侵入插件)
                              ├── context_tx 与 recall 工具注入
                              ├── 临界整理工具门控与单轮重投影
                              ├── 会话级上下文上限调节 (/memory, 药丸控件)
                              └── 上下文面板：Mind 星图、Inbox、Archive 与 S-Expr 阅读器
```

## 工作区结构

- **`crates/morphize-context`** — 纯 Rust S-Expr 解析/打印器、`MindState` AST、Merkle 状态承诺、MVCC `context_tx` 计划与执行器，以及 `Inbox-First` 有界投影渲染器。
- **`crates/morphize-memory`** — 基于 SQLite 的存储实现（`ContextDB`、`morphize_observations` 与基于 `icu_segmenter` 的中英文 FTS5 索引）。
- **`packages/morphize-node`（`@morphize/core`）** — `MorphizeEngine` 的原生 Node.js（`napi-rs`）绑定包。
- **`packages/dsh-plugin`（`@morphize/dsh`）** — DeepSeek Harness（`@deepseek-ai/dsh`）零侵入 Cordis 插件包：
  - 支持输入框实时 token 环与弹窗调节活跃上下文上限（`32K`–`512K`、自定义上限或随模型自动适配 `Auto`），并在用量芯片浮层中说明按需重组带来的 KV Cache 权衡。
  - 右侧 **Context 上下文面板**：
    - **Mind**：认知帧列表（支持 `受保护` 标签与筛选）与基于 `d3-force` + Retina `<canvas>` 的实时物理交互星图。
    - **Inbox**：活跃观测流、token 占比条与按需原文查看。
    - **Archive**：支持中英文分词的 FTS5 历史归档检索与已退役帧查看。
    - **Context**：提供 `结构化`、可折叠语法着色 `S-Expr 阅读` 与 `原始` 三种上下文检视模式。

## 本地开发与验证

### 环境要求

- **Rust**：`>= 1.80`（含 `cargo`）
- **Node.js**：`>= 20`
- **pnpm**：`10.x`

### 构建与测试

```bash
# 安装工作区依赖
pnpm install

# 编译原生扩展 (@morphize/core) 与 DSH 插件 (@morphize/dsh)
pnpm build

# 运行全量测试 (Rust crates + @morphize/core + @morphize/dsh)
pnpm test
```

也可以按模块单独运行：

```bash
pnpm test:rust   # cargo test --workspace --exclude morphize-node
pnpm test:node   # @morphize/core 原生绑定测试
pnpm test:dsh    # @morphize/dsh 运行时、HTTP/SSE 与客户端产物测试
```

## 开源协议

本仓库代码及绑定均采用 [MIT License](./LICENSE) 开源。
