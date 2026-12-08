# Morphize

[简体中文](./README.zh-CN.md)

**Morphize** is a cross-host **Structured Context Engine** that turns append-only linear chat history into a transactional, bounded, and auditable context runtime.

Instead of treating LLM context as an ever-growing transcript or bolting on an opaque external RAG "memory plugin", Morphize models the active prompt window itself as a versioned **`ContextDB`** (`Mind` AST + `Inbox` observations + MVCC `context_tx` + lossless FTS5 `Archive`).

## Why Structured Context?

Append-only chat logs degrade over long-horizon agent runs: stale tool outputs accumulate, linear compaction loses structural invariants, and critical constraints get buried or truncated silently.

Morphize solves this at the **context runtime** layer:

- **Inbox-First Ingestion**: Every user turn, assistant turn, and tool output enters a durable ordered `Inbox` with compact `@eN` reference handles.
- **Mind AST (`frames`, `relations`, `protected`, `retiring`)**: The model governs its own working representation inside `ContextDB`—distilling observations into typed `f-N` cognitive frames, linking provenance (`@eN -> f-N`) and semantic relations, and shielding critical invariants with `protected` frames.
- **MVCC `context_tx` with Merkle Commitment**: Every context mutation (`derive`, `revise`, `retire`, `protect`, `unprotect`, `relate`, `checkpoint`, `rollback`) executes transactionally with CAS version checks and deterministic state hashes.
- **Bounded Projection & Pressure Gating**: Context projection enforces explicit token budgets (`normal` -> `notice` -> `warning` -> `critical`). Reaching `critical` pauses external tools while preserving tool schemas for KV-cache stability until `context_tx` reclaims capacity.
- **Lossless SQLite + FTS5 `recall`**: Retiring an observation or frame removes it from the active prompt surface without deleting it—preserving full history for CJK/English (`icu_segmenter`) lexical search, range queries, and exact `@eN` lookup.

## Architecture

```text
  Host Turn Events (User / Assistant / Tool Results)
                         │
                         ▼
         ┌───────────────────────────────┐
         │      morphize-memory          │  SQLite persistence + FTS5 (icu_segmenter)
         │  (observations, context_tx)   │
         └───────────────┬───────────────┘
                         │
                         ▼
         ┌───────────────────────────────┐
         │      morphize-context         │  S-Expr AST · MindState · Merkle hash
         │   Inbox-First Projection      │  Bounded sliding window + pressure levels
         └───────────────┬───────────────┘
                         │
            ┌────────────┴────────────┐
            ▼                         ▼
   @morphize/core              @morphize/dsh
  (napi-rs Node SDK)    (DeepSeek Harness Bundle Plugin)
                              ├── Context tools: context_tx & recall
                              ├── Critical-maintenance tool gate
                              ├── Dynamic cap control (/memory, pill)
                              └── Web UI Context Panel & Force Graph
```

## Workspace Layout

- **`crates/morphize-context`** — Pure Rust S-Expr parser/printer, `MindState` AST, canonical Merkle commitment, MVCC `context_tx` planner/executor, and bounded `Inbox-First` structured context renderer.
- **`crates/morphize-memory`** — SQLite backend (`ContextDB`, `morphize_observations`, `icu_segmenter`-tokenized FTS5 index) powering transactional commits and bounded `recall`.
- **`packages/morphize-node` (`@morphize/core`)** — Native Node.js (`napi-rs`) bindings over `MorphizeEngine`.
- **`packages/dsh-plugin` (`@morphize/dsh`)** — Zero-fork Cordis bundle plugin for DeepSeek Harness (`@deepseek-ai/dsh`), including:
  - Dynamic Hard Limit overrides per session (`32K`–`512K`, custom input, or `Auto` derived from the active model's `contextWindow`) and composer KV-cache hit tooltip.
  - Right-sidebar **Context Panel** featuring:
    - **Mind**: Cognitive frame list with `受保护` (`protected`) badges & filter, plus an interactive `d3-force` Canvas constellation graph.
    - **Inbox**: Live observation stream with token weights and on-demand inspection.
    - **Archive**: Lossless CJK/English FTS5 search and retired-frame history.
    - **Context**: Structured breakdown, collapsible syntax-highlighted **S-Expr Reader**, and raw prompt inspection.

## Development & Verification

### Prerequisites

- **Rust**: `>= 1.80` (with `cargo`)
- **Node.js**: `>= 20`
- **pnpm**: `10.x`

### Build & Test

```bash
# Install JS workspace dependencies
pnpm install

# Build native addon (@morphize/core) + DSH plugin (@morphize/dsh)
pnpm build

# Run the full verification suite (Rust crates + @morphize/core + @morphize/dsh)
pnpm test
```

Individual suites can also be run separately:

```bash
pnpm test:rust   # cargo test --workspace --exclude morphize-node
pnpm test:node   # @morphize/core native binding tests
pnpm test:dsh    # @morphize/dsh runtime, HTTP/SSE, and client bundle tests
```

## License

Dual-package source and bindings in this repository are licensed under the [MIT License](./LICENSE).
