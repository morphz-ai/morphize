# Morphize

[简体中文](./README.zh-CN.md)

**Morphize** is a **Structured Context Engine for AI Agents**. It replaces unbounded append-only chat transcripts and lossy linear compaction with a transactional, token-bounded context runtime.

## How It Works

Instead of feeding an ever-growing linear log into the model, Morphize organizes every turn into three explicit layers:

- **Inbox** — Recent user messages, assistant replies, and tool results enter an ordered stream with short reference handles (`@e1`, `@e2`, ...).
- **Mind** — The model distills durable facts, decisions, plans, and constraints into structured frames (`f1`, `f2`, ...) linked to their source observations and semantic relations. Critical frames can be marked `protected` so they are never accidentally dropped.
- **Archive** — Once raw observations are absorbed into **Mind**, the model retires them from the active prompt window. Retired entries remain persisted in SQLite with full-text search (English and CJK) for on-demand `recall`.

When context usage approaches the model's budget (`normal` -> `notice` -> `warning` -> `critical`), Morphize pauses external physical tools while keeping tool schemas intact for prompt-cache stability until the model compacts state via `context_tx`.

## Quick Example (`@morphize/core`)

```js
import { MorphizeEngine } from '@morphize/core'

const engine = await MorphizeEngine.open('./context.db')
await engine.ensureContext('session-1')

// 1. Ingest turn events into Inbox
await engine.ingestObservations('session-1', [
  {
    externalId: 'u-1',
    hostSeq: 1,
    turn: 1,
    kind: 'user_message',
    body: 'Project Apollo requires RBAC checks and instant rollback.',
  },
])

// 2. Distill into Mind and retire the raw observation
await engine.applyContextTx(
  'session-1',
  '(context-tx (base-version 0) (reason "capture policy") (derive f1 (from @e1) (fact "Apollo requires RBAC + instant rollback")) (retire @e1))',
)

// 3. Project the bounded prompt context & search Archive when needed
const snapshot = await engine.project('session-1', { turn: 2, tokenBudget: 64000 })
const hits = await engine.recall('session-1', { mode: 'search', query: 'RBAC' })

console.log(snapshot.renderedSexpr)
console.log(hits.hits)
await engine.close()
```

## DeepSeek Harness Plugin (`@morphize/dsh`)

`@morphize/dsh` integrates Morphize into DeepSeek Harness as a plugin:

- **Agent tools & maintenance gate**: Injects `context_tx` and `recall`, tracks token pressure, and enforces clean compaction when reaching critical limits.
- **Per-session budget control**: Adjust active context limits per session via the UI control or `/memory`.
- **Context Panel UI**: Right-sidebar inspector with Mind frames (including `protected` filtering and an interactive force-directed graph), live Inbox weights, FTS5 Archive search, and a collapsible S-Expression reader.

## Packages

| Package / Crate | Description |
| --- | --- |
| [`crates/morphize-context`](./crates/morphize-context) | Core S-Expression AST, MVCC `context_tx` engine, Merkle state hashing, and bounded context projection |
| [`crates/morphize-memory`](./crates/morphize-memory) | SQLite persistence, observation ingestion, and CJK/English FTS5 `recall` backend |
| [`packages/morphize-node`](./packages/morphize-node) | `@morphize/core` N-API native Node.js bindings over `MorphizeEngine` |
| [`packages/dsh-plugin`](./packages/dsh-plugin) | `@morphize/dsh` DeepSeek Harness plugin and Web UI Context Panel |

## Development

### Prerequisites

- **Rust** `>= 1.80`
- **Node.js** `>= 20`
- **pnpm** `10.x`

### Build & Test

```bash
pnpm install
pnpm build
pnpm test
```

Run individual suites:

```bash
pnpm test:rust   # Cargo workspace tests
pnpm test:node   # @morphize/core native binding tests
pnpm test:dsh    # @morphize/dsh runtime, HTTP/SSE, and client bundle tests
```

## License

All crates and packages in this repository are licensed under the [MIT License](./LICENSE).
