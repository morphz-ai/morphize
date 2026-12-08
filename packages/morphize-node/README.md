# @morphize/core

Node.js native bindings (`napi-rs`) for the Morphize **Context** (`morphize-context`) and **Memory** (`morphize-memory`) engine.

Prebuilt native binaries are distributed via `optionalDependencies` for 5 targets (`darwin-arm64`, `darwin-x64`, `linux-x64-gnu`, `linux-arm64-gnu`, `win32-x64-msvc`) — no Rust toolchain required.

## Install

```bash
npm install @morphize/core
```

## Quick Example

```js
import { MorphizeEngine } from '@morphize/core'

const engine = await MorphizeEngine.open('./context.db')
await engine.ensureContext('session-1')

await engine.ingestObservations('session-1', [
  {
    externalId: 'u-1',
    hostSeq: 1,
    turn: 1,
    kind: 'user_message',
    body: 'Project Apollo requires RBAC checks and instant rollback.',
  },
])

await engine.applyContextTx(
  'session-1',
  '(context-tx (base-version 0) (reason "capture policy") (derive f1 (from @e1) (fact "Apollo requires RBAC + instant rollback")) (protect f1) (retire @e1))',
)

const snapshot = await engine.project('session-1', { turn: 2, tokenBudget: 64000 })
const hits = await engine.recall('session-1', { mode: 'search', query: 'RBAC' })

console.log(snapshot.renderedSexpr)
console.log(hits.hits)
await engine.close()
```

## Build from Source

Requires **Rust >= 1.80** and **Node.js >= 20**:

```bash
pnpm --filter @morphize/core build
pnpm --filter @morphize/core test
```

See the [repository README](https://github.com/morphz-ai/morphize#readme) for full documentation.

## License

[MIT](./LICENSE)
