# morphize-hermes

Structured **Context** (`ContextEngine`) and persistent SQLite FTS5 **Memory** (`MemoryProvider`) plugin for [Nous Research Hermes Agent](https://github.com/NousResearch/hermes-agent).

## Install From Source

Requires the Python `morphize` native package (`packages/morphize-py`):

```bash
# In your Hermes Agent Python environment (using uv or pip)
pip install ./packages/morphize-py
pip install --no-deps ./packages/hermes-plugin

# Register into $HERMES_HOME/plugins/morphize
morphize-hermes install
```

Enable both components in `$HERMES_HOME/config.yaml`:

```yaml
context:
  engine: morphize

memory:
  provider: morphize
```

## Capabilities

- **`MorphizeContextEngine`** (`context.engine: morphize`):
  - Implements `on_session_start`, `select_context`, `on_turn_complete`, `update_from_response`, `should_compress`, `compress`, `clone_for_agent`, and `on_session_end`.
  - Exposes `context_tx` and `recall`, enforces `TOOL_NOT_AVAILABLE_IN_CURRENT_PHASE` critical-pressure gating via `pre_tool_call`, and adds `/morphize` (`status`, `64k`, `auto`, `inspect`, `recall`).
- **`MorphizeMemoryProvider`** (`memory.provider: morphize`):
  - Implements `is_available`, `initialize` (isolated per `hermes_home`), `system_prompt_block`, `prefetch` (English + CJK FTS5 recall with trivial-prompt bypass), `sync_turn`, `on_pre_compress`, `on_session_switch`, and `shutdown`.

## Running Tests

See the [repository README](https://github.com/morphz-ai/morphize#readme) for `maturin develop` and `pytest` instructions.

## License

[MIT](./LICENSE)
