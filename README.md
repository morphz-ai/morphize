# Morphize

[简体中文](./README.zh-CN.md)

**Morphize** is a **Structured Context Engine for AI Agents**. It pairs two composable components—**Context** (`morphize-context`) and **Memory** (`morphize-memory`)—to replace unbounded append-only chat transcripts and lossy linear compaction with a transactional, token-bounded runtime.

## How It Works

Instead of feeding an ever-growing transcript into the model, Morphize splits responsibilities across two core components and three data layers:

- **Context (`morphize-context`)** — Shapes and validates the active prompt window:
  - **Inbox**: Recent user messages, assistant replies, and tool results enter an ordered stream with short reference handles (`@e1`, `@e2`, ...).
  - **Mind**: The model distills durable facts, decisions, plans, and constraints into structured frames (`f1`, `f2`, ...) linked to their sources and semantic relations, with `protected` frames shielded from accidental retirement.
  - **Bounded Pressure Control**: When usage approaches the token budget (`normal` -> `notice` -> `warning` -> `critical`), Morphize pauses external physical tools while keeping tool schemas intact for prompt-cache stability until the model compacts state via `context_tx`.
- **Memory (`morphize-memory`)** — Persists and retrieves across sessions:
  - **Archive**: Once raw observations are absorbed into **Mind**, the model retires them from the active prompt window. Retired entries remain stored in SQLite with full-text search (English and CJK) for on-demand `recall`.

## Quick Start

Prebuilt native bindings for `@morphize/core` are published to npm across 5 platforms (`darwin-arm64`, `darwin-x64`, `linux-x64-gnu`, `linux-arm64-gnu`, `win32-x64-msvc`) — no Rust toolchain needed.

### 1. Use with DeepSeek Harness (`@morphize/dsh`)

```bash
dsh plugin --profile web add @morphize/dsh
```

Ensure `"@morphize/dsh"` is included in `dsh.profile.bundles` in that profile's `package.json`:

```json
{
  "dsh": {
    "profile": {
      "bundles": ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app", "@morphize/dsh"]
    }
  }
}
```

`@morphize/dsh` wires both components into DeepSeek Harness:

- Injects `context_tx` and `recall`, tracks token pressure, and enforces clean compaction at critical limits.
- Lets you control active limits per session via the composer control or `/context` (`status`, `auto`, `64k`, ...).
- Adds a right-sidebar **Context** panel with Mind frames (`protected` filtering & interactive force-directed graph), Inbox weights, FTS5 Archive search, and an S-Expression reader.

### 2. Use with OpenClaw (`@morphize/openclaw`)

```bash
openclaw plugins install @morphize/openclaw
```

Enable `"morphize"` as the active `contextEngine` slot in `openclaw.json`:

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

`@morphize/openclaw` implements OpenClaw's full `ContextEngine` lifecycle (`bootstrap`, `ingest`, `ingestBatch`, `assemble`, `afterTurn`, `compact` with `ownsCompaction: true`), registers `context_tx` and `recall`, gates physical tools on critical pressure via `before_tool_call`, and adds `/morphize` (`status`, `64k`, `auto`, `inspect`, `recall`).

### 3. Use directly in Node.js (`@morphize/core`)

```bash
npm install @morphize/core
```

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
  '(context-tx (base-version 0) (reason "capture policy") (derive f1 (from @e1) (fact "Apollo requires RBAC + instant rollback")) (protect f1) (retire @e1))',
)

// 3. Project the bounded prompt context & search Archive when needed
const snapshot = await engine.project('session-1', { turn: 2, tokenBudget: 64000 })
const hits = await engine.recall('session-1', { mode: 'search', query: 'RBAC' })

console.log(snapshot.renderedSexpr)
console.log(hits.hits)
await engine.close()
```

`morphize-py` (Python) and `morphize-hermes` can be built directly from source (not yet published to PyPI):

### 4. Use with Hermes Agent (`morphize` + `morphize-hermes`)

```bash
# Build Python bindings & install the Hermes ContextEngine + MemoryProvider plugin from source
cd morphize
uv venv .venv && uv pip install --python .venv/bin/python maturin
.venv/bin/pip install --no-build-isolation ./packages/morphize-py
.venv/bin/pip install --no-deps ./packages/hermes-plugin
.venv/bin/morphize-hermes install
```

Enable both Morphize components in `$HERMES_HOME/config.yaml`:

```yaml
context:
  engine: morphize

memory:
  provider: morphize
```

## Build from Source

Requires **Rust >= 1.80**, **Node.js >= 20**, and **pnpm 10.x**:

```bash
git clone https://github.com/morphz-ai/morphize.git
cd morphize
pnpm install
pnpm build
```

## Packages

| Package / Crate | Description |
| --- | --- |
| [`crates/morphize-context`](./crates/morphize-context) | S-Expression AST, MVCC `context_tx` engine, Merkle state hashing, and bounded context projection |
| [`crates/morphize-memory`](./crates/morphize-memory) | SQLite persistence, observation ingestion, and CJK/English FTS5 `recall` backend |
| [`packages/morphize-node`](./packages/morphize-node) | `@morphize/core` N-API native Node.js bindings over `MorphizeEngine` |
| [`packages/dsh-plugin`](./packages/dsh-plugin) | `@morphize/dsh` DeepSeek Harness plugin and Web UI Context Panel |
| [`packages/openclaw-plugin`](./packages/openclaw-plugin) | `@morphize/openclaw` OpenClaw `ContextEngine` plugin and `/morphize` command |
| [`packages/morphize-py`](./packages/morphize-py) | `morphize` PyO3 + maturin Python native bindings over `MorphizeEngine` |
| [`packages/hermes-plugin`](./packages/hermes-plugin) | `morphize-hermes` Hermes Agent `ContextEngine` & `MemoryProvider` plugin |

## Running Tests

```bash
pnpm test          # Full suite: Rust + @morphize/core + @morphize/dsh + @morphize/openclaw
pnpm test:rust     # Cargo workspace tests
pnpm test:node     # @morphize/core native binding tests
pnpm test:dsh      # @morphize/dsh runtime, HTTP/SSE, and client bundle tests
pnpm test:openclaw # @morphize/openclaw ContextEngine lifecycle, gate, and command tests
```

## Releasing / Prebuilt Binaries

`@morphize/core` ships pure JS + TypeScript types and loads platform-specific `.node` binaries through `optionalDependencies` across 5 official targets:

- `darwin-arm64` (`@morphize/core-darwin-arm64`)
- `darwin-x64` (`@morphize/core-darwin-x64`)
- `linux-x64-gnu` (`@morphize/core-linux-x64-gnu`)
- `linux-arm64-gnu` (`@morphize/core-linux-arm64-gnu`)
- `win32-x64-msvc` (`@morphize/core-win32-x64-msvc`)

To verify the staged tarballs and isolated `optionalDependencies` loading locally:

```bash
pnpm build
pnpm stage:release:local
```

Automated builds and publishing are configured in [`.github/workflows/release.yml`](./.github/workflows/release.yml).

## License

All crates and packages in this repository are licensed under the [MIT License](./LICENSE).
