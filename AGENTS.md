# AGENTS.md

Context for anyone, human or AI, changing this repository. Read this first, then [docs/architecture.md](docs/architecture.md).

## What this is

Periscope connects AI agents to the user's own Chrome: an MCP server any MCP client can use to drive the browser, and a side panel (chat and an agent) answered by whichever AI CLI is installed locally. Everything runs locally.

## Layout

```
extension/            load this folder unpacked in Chrome (no build step)
  manifest.json       MV3; the "key" pins the extension ID, do not remove it
  brand.json          display names and defaults (assistant, agent, chat CLI order, MCP clients)
  background.js       service worker entry; wiring only
  bg/tools.js         every browser tool (shared by MCP and the panel)
  bg/frames.js        frame tree: frame refs (f2:e12), placing frames, merging reads
  bg/cdp.js           chrome.debugger input and screenshots
  bg/capture.js       console + webRequest recording per tab
  bg/native.js        connection to the native host
  content-agent.js    in-page runtime: refs, snapshot, find, cursor overlay
  content-main.js     page-world console capture
  content.js          isolated-world relay, context-menu target
  security.js         secret redaction (content script and SW import)
  sidebar.html/.css   panel markup and Carbon styles
  panel/              panel logic: app.js, agent.js, markdown.js, icons.js
mcp-server/           stdio MCP server; tools.js is the tool catalogue
native-host/host.js   native messaging host: chat runner + bridge relay
native-host/chat.js   finds and runs the chat CLI
native-host/backends/ one file per chat CLI (claude, codex, gemini, bob, llm, ollama)
shared/               bridge path and fixed extension ID, used by all of the above
scripts/setup.mjs     install, --doctor, --uninstall (macOS, Linux, Windows)
scripts/clients/      one file per MCP client setup can register with
scripts/flavor.mjs    builds other distributions from this repo (see docs/distributions.md)
tests/unit/           node --test, no browser needed
tests/e2e/            real Chrome + helper + MCP client; panel UI driver
test-pages/           pages the tests and demos run against
docs/                 architecture, troubleshooting, images
```

## Rules

1. **No build step and no runtime dependencies** in `extension/`, `mcp-server/`, `native-host/`. Plain JavaScript that runs from a clone. Dev-only packages live in `tests/`.
2. **A tool is added in three places**: implement it in `extension/bg/tools.js`, declare it in `mcp-server/tools.js`, list it in the README table. `tests/unit/mcp-server.test.mjs` fails if the first two disagree. (`browser_profiles` is answered by the MCP server itself, so it has no extension part.)
3. **MCP stdio is newline-delimited JSON.** Never write anything but protocol messages to the MCP server's stdout.
4. **Scrub before anything leaves the browser.** Use `PeriscopeSecurity` from `security.js` for any new text a tool returns from a page.
5. **Overlay animations must be compositor-only** (opacity, transform). Box-shadow or layout animations slow down every page the agent works on.
6. **Tools return clear, actionable errors** (what went wrong and what to do next), never a raw exception.
7. **Carbon look**: use the tokens in `sidebar.css`, IBM Plex, Carbon icons from `panel/icons.js`. Light and dark must both work.
8. **No hard-coded product or model names in code.** User-facing names come from `extension/brand.json`; code says "the assistant" or "the agent". A new chat CLI is a new file in `native-host/backends/`, a new MCP client a new file in `scripts/clients/`.
9. **Keep core brand-neutral.** Other distributions are built from this repo (see [docs/distributions.md](docs/distributions.md)); do not put one distribution's names or links into core files.
10. **Writing style for UI text and docs**: plain words, short sentences, no emoji, no em-dashes.
11. Commits: `<type>: <description>` (feat, fix, docs, chore, test, refactor).

## Validate a change

```bash
cd tests && npm install      # first time
npm test                      # always
npm run e2e                   # anything touching tools, host, MCP or content scripts
node e2e/profiles.mjs         # anything touching the bridge, profiles or the DOM fallback
npm run e2e:panel             # anything touching the panel
node scripts/setup.mjs --doctor
```

The e2e suites need Google Chrome installed. They use a temporary profile, an isolated bridge pipe and a mock chat CLI, and on macOS and Linux a state folder of their own, so the Periscope you use is not touched. On Windows they register the native host for the current user, as setup does (`--clients none`, so no MCP client config is touched); run setup from your own copy afterwards.

After editing the extension, reload it in `chrome://extensions`. After editing `native-host/host.js`, reload the extension so Chrome restarts the helper. After editing `mcp-server/`, restart the MCP server in your client.

## Debugging

- Service worker console: `chrome://extensions` > Periscope > service worker. `periscope.tools.callTool("browser_snapshot", {}, "panel")` runs a tool directly.
- Helper log: `~/.periscope/host.log`.
- MCP server diagnostics: set `PERISCOPE_DEBUG=1` in its environment (written to stderr).

## Environment overrides

| Variable | Used by | Purpose |
|---|---|---|
| `PERISCOPE_PIPE` | host, MCP server | bridge socket/pipe path (tests use an isolated one) |
| `PERISCOPE_STATE_DIR` | host, setup | instead of `~/.periscope` |
| `PERISCOPE_CHAT` | host | chat backend id (bob, claude, codex, gemini, llm, ollama) |
| `PERISCOPE_CHAT_BIN` | host | path to that CLI |
| `PERISCOPE_CHROME` | e2e tests | Chrome binary |
