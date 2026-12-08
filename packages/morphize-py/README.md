# morphize (Python)

Python native bindings (`PyO3` + `maturin`) for the Morphize **Context** (`morphize-context`) and **Memory** (`morphize-memory`) engine.

## Build From Source

Requires **Rust >= 1.80**, **Python >= 3.9**, and **maturin**:

```bash
cd packages/morphize-py
uv venv .venv
uv pip install --python .venv/bin/python maturin
.venv/bin/maturin develop --release
```

## Quick Example

```python
from morphize import MorphizeEngine

with MorphizeEngine.open("./context.db") as engine:
    engine.ensure_context("session-1")
    engine.ingest_observations(
        "session-1",
        [
            {
                "external_id": "u-1",
                "host_seq": 1,
                "turn": 1,
                "kind": "user_message",
                "body": "Project Apollo requires RBAC checks and instant rollback.",
            }
        ],
    )
    engine.apply_context_tx(
        "session-1",
        '(context-tx (base-version 0) (reason "capture policy") '
        '(derive f1 (from @e1) (fact "Apollo requires RBAC + instant rollback")) '
        '(protect f1) (retire @e1))',
    )
    snapshot = engine.project("session-1", {"turn": 2, "token_budget": 64000})
    hits = engine.recall("session-1", {"mode": "search", "query": "RBAC"})
    print(snapshot["rendered_sexpr"])
    print(hits["hits"])
```

## License

[MIT](./LICENSE)
