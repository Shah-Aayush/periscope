# Changelog

## 5.0.0

First public release.

- MCP server with 25 browser tools for any MCP client: ref-based page snapshots, clicks, typing, form filling, keys, drag, dialogs, viewport emulation, console and network capture with request bodies, a page audit, highlighting, and hand-off to the user.
- Side panel with Ask and Act modes, Activity, Console and Network views, answered by a local AI CLI: Claude Code, Codex, Gemini CLI, Bob Shell, `llm` or Ollama.
- Animated cursor, activity glow and a Stop banner on the page while the agent works.
- Secrets redacted in page text, console output, URLs, headers and bodies.
- One-command setup for macOS, Linux and Windows that registers the MCP server with the clients it finds, with `--doctor` and `--uninstall`.
- Unit tests and end-to-end tests against real Chrome.
