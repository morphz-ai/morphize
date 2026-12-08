# @morphize/openclaw

Structured **Context** (`morphize-context`) and persistent **Memory** (`morphize-memory`) `ContextEngine` plugin for [OpenClaw](https://openclaw.ai).

## Install

```bash
openclaw plugins install @morphize/openclaw
```

Or with npm:

```bash
npm install @morphize/openclaw
```

Enable the `"morphize"` context engine slot in your `openclaw.json`:

```json
{
  "plugins": {
    "slots": {
      "contextEngine": "morphize"
    },
    "entries": {
      "morphize": {
        "enabled": true,
        "config": {
          "inboxLimit": 40
        }
      }
    }
  }
}
```

## Capabilities

- **Full `ContextEngine` lifecycle (`ownsCompaction: true`)**: Implements `bootstrap`, `ingest`, `ingestBatch`, `assemble`, `afterTurn`, and `compact`.
- **Two Native Tools**: Registers `context_tx` (MVCC transactional distillation into structured `Mind` frames & lossless retirement from active window) and `recall` (SQLite FTS5 search with English + CJK segmentation, `by_id`, `range`, and `retired_frames`).
- **Critical-Pressure Tool Gate**: Blocks physical tools via `before_tool_call` at critical token pressure until `context_tx` frees active space, while keeping tool schemas intact.
- **`/morphize` Slash Command**: Supports `/morphize status`, `/morphize 64k`, `/morphize auto`, `/morphize inspect`, and `/morphize recall <query>`.

## Build & Test From Source

```bash
pnpm --filter @morphize/openclaw test
```

See the [repository README](https://github.com/morphz-ai/morphize#readme) for full architecture details.

## License

[MIT](./LICENSE)
