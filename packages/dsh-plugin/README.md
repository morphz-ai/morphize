# @morphize/dsh

Structured Context and persistent Memory plugin for [DeepSeek Harness](https://github.com/morphz-ai/morphize) (`@deepseek-ai/dsh`).

## Features

- Injects `context_tx` and `recall` tools and manages bounded context projection + critical-pressure tool gating.
- Provides per-session token budget control (`32K`–`512K`, custom limits, `Auto`) via the composer control and `/memory`.
- Adds a right-sidebar **Context** panel with Mind frames (`protected` badges & filtering, force-directed graph), Inbox observations, FTS5 Archive search, and an S-Expression reader.

## Local Installation into a DSH Profile

```bash
# From the morphize repository root
pnpm install && pnpm build

# Link into your DSH profile (e.g. web)
dsh plugin --profile web add /path/to/morphize/packages/dsh-plugin
```

Then ensure `"@morphize/dsh"` is listed under `dsh.profile.bundles` in that profile's `package.json`.

## License

[MIT](./LICENSE)
