# @morphize/dsh

Structured **Context** (`morphize-context`) and persistent **Memory** (`morphize-memory`) plugin for DeepSeek Harness (`@deepseek-ai/dsh`).

## Features

- Injects `context_tx` and `recall` tools and manages bounded context projection + critical-pressure tool gating.
- Provides per-session token budget control (`32K`–`512K`, custom limits, `Auto`) via the composer control and `/context`.
- Adds a right-sidebar **Context** panel with Mind frames (`protected` badges & filtering, force-directed graph), Inbox observations, FTS5 Archive search, and an S-Expression reader.

## Install into a DeepSeek Harness Profile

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

## Install from Source

```bash
git clone https://github.com/morphz-ai/morphize.git
cd morphize
pnpm install && pnpm build
dsh plugin --profile web add /path/to/morphize/packages/dsh-plugin
```

See the [repository README](https://github.com/morphz-ai/morphize#readme) for full documentation.

## License

[MIT](./LICENSE)
