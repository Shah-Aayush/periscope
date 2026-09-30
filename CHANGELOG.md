# Changelog

## Unreleased

- Chat CLIs that need an API key from the shell profile (for example Bob Shell's `BOB_API_KEY`) now get it: Periscope loads the login shell's environment, since Chrome starts the helper outside any terminal. `--doctor` checks keys a CLI declares it needs.
- Clicking **Cancel** on Chrome's "started debugging this browser" bar now pauses Periscope until you click Resume.
- While a JavaScript alert, confirm or prompt is open, tools say so at once instead of each waiting 20 seconds.
- A timed-out shell profile load is retried on the next question instead of being kept for the helper's lifetime; the limit is now 20 seconds.
- Setup and uninstall restart a helper that is already running, so Chrome picks up the new version without a browser restart.
- `browser_resize` waits at most 3 seconds for the page to re-lay out.
- The side panel treated a running answer as busy for every tab: another tab showed Stop and could not send, and its Stop cancelled the first tab's run. Each tab now has its own run and its own Stop, and a question keeps the page it was asked about even if you switch tabs while it is read.
- Message queuing and steering in the side panel. While a task runs, Enter in Act steers it: the message shows as a step and the agent reads it before its next decision (a decision made before it arrived is not acted on). Otherwise, and with Alt+Enter, messages wait in the tab's queue and run in order; each can be sent now or removed. Stop leaves the queue waiting.

## 5.0.0

First public release.

- MCP server with 25 browser tools for any MCP client: ref-based page snapshots, clicks, typing, form filling, keys, drag, dialogs, viewport emulation, console and network capture with request bodies, a page audit, highlighting, and hand-off to the user.
- Side panel with Ask and Act modes, Activity, Console and Network views, answered by a local AI CLI: Claude Code, Codex, Gemini CLI, Bob Shell, `llm` or Ollama.
- Animated cursor, activity glow and a Stop banner on the page while the agent works.
- Secrets redacted in page text, console output, URLs, headers and bodies.
- One-command setup for macOS, Linux and Windows that registers the MCP server with the clients it finds, with `--doctor` and `--uninstall`.
- Unit tests and end-to-end tests against real Chrome.
