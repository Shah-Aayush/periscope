# Architecture

Periscope has four parts. Only the extension does real work; the others move messages.

```
 MCP client (IDE agent)               Side panel (extension page)
        | stdio, JSON-RPC, one message per line        |
   mcp-server/index.js                                 | chrome.runtime port "periscope-panel"
        | local socket, newline-delimited JSON         |
   native-host/host.js  <---- Chrome native messaging ---->  extension service worker
        |                                                     |  bg/tools.js   all browser tools
        +-- runs the chat CLI (chat.js, backends/)            |  bg/cdp.js     real input, screenshots
                                                              |  bg/capture.js console + network
                                                              |  bg/native.js  helper connection
                                                              v
                                                   content-agent.js in each page and frame
                                                   (refs, snapshot, cursor overlay)
```

## MCP server (`mcp-server/`)

- Speaks MCP over stdio: one JSON-RPC message per line, as the spec requires. (Getting this wrong, for example with LSP-style `Content-Length` headers, makes clients show the server as disconnected with no tools.)
- The tool list lives in `mcp-server/tools.js` so `tools/list` answers even when Chrome is closed. A unit test checks it matches the tools the extension implements.
- Each `tools/call` is forwarded to the helper as `{ id, type: "call", name, args, timeoutMs }` and the result is passed back unchanged. If the helper is not reachable within 4 seconds the call returns an error that tells the user to run `setup.mjs --doctor`.
- Exits when its parent (the MCP client) exits, even if stdin EOF is never delivered (a known Windows behaviour).
- No dependencies: it runs straight from a clone.

## Native host (`native-host/host.js`)

- Chrome starts it when the extension calls `chrome.runtime.connectNative("dev.periscope.host")`, and it lives exactly as long as that connection.
- Owns the bridge socket. The path comes from `shared/bridge-path.js`, derived from the OS user account so the helper (started by Chrome) and the MCP server (started by the IDE) always agree even with different environments:
  - macOS/Linux: `~/.periscope/bridge.sock`, mode 0600
  - Windows: `\\.\pipe\periscope-<user>`
- Chrome starts one helper per profile. The first one owns the socket and is the hub; the others connect to it as peers (`hello` with `role: "browser"`) and it passes them the calls meant for their profile. When the hub exits, the peers race for the socket: one becomes the hub and the rest join it. Each profile has a random id in its extension storage, and a name if the user gave it one. The MCP server remembers the profile that answered its session's first call and names it in every later call, so a session never changes profile by itself; `browser_profiles` lists and picks. The default for new sessions is in `~/.periscope/default-browser`. Peers get only tool calls: secret and file requests stay on each profile's own native messaging channel.
- A leftover socket file from a crash is detected by trying to connect to it.
- Pure relay for tool calls: `BRIDGE_CALL` to the extension, `BRIDGE_RESULT` back, with a per-call timeout.
- Runs the chat CLI for the panel (`chat.js`). Each file in `backends/` describes one CLI: where to find it, how to pass the prompt, and how to read its output (Claude Code and Bob Shell stream JSON events, Codex emits JSON lines, Gemini one JSON object, `llm` and Ollama plain text). Output is forwarded as `chunk` / `done` / `error`. The readiness check runs `<cli> --version`, so opening the panel never spends a model call. A prompt is never passed as a command-line argument through a shell.
- For a CLI that speaks the [Agent Client Protocol](https://agentclientprotocol.com) (Bob Shell: `bob acp`), the helper keeps one process running instead of starting the CLI per prompt (`acp.js`). Two sessions are opened ahead of time when the panel opens; each panel conversation and each Act task then keeps its own session, so the CLI remembers earlier turns. Every tool request from the CLI is rejected, since the panel only needs answers. If ACP fails to start, the helper falls back to one process per prompt. Measured with Bob Shell 2.0.5: about 11 s per `bob run`, against about 8 s once to open a session and about 2 s per prompt after that.
- Logs to `~/.periscope/host.log` (Chrome discards a native host's stderr).

## Extension

### Service worker

- `bg/native.js` keeps one native port open. An open native port keeps an MV3 service worker alive (Chrome 105+), so the bridge stays up while Chrome runs. It reconnects with backoff (1s to 30s) and publishes its state so the panel can show exactly what is wrong.
- `bg/tools.js` implements every tool once. MCP calls arrive with `source: "ide"`, panel calls with `source: "panel"`; access rules (pause, agent access level, blocked sites) are checked in one place, and every call is recorded in the activity log.
- The "working tab" is the tab the last tool used, falling back to the active tab of the focused window. It survives service worker restarts via `chrome.storage.session`.

### Readiness (`bg/ready.js`)

Navigate and every read (snapshot, text, find) first wait for the page to settle, so a single-page app's empty shell is not read as the page. Ready means: the document is parsed, the DOM has had no added, removed or changed nodes for 500 ms (`content-agent.js` records when it last changed, from `document_start`, ignoring Periscope's own overlay), and none of the tab's fetch, XHR, script or document requests that started in the last 10 s is still open (`capture.js` knows them from `webRequest`; older ones are polling or streams). This is Playwright's "no network connections for at least 500 ms" idea, with long-lived connections tolerated as Puppeteer's `networkidle2` does. A page whose requests are done but whose DOM keeps changing (a clock, a feed) is read after 1.5 s. The wait ends at 5 s (8 s after navigating) whatever happens, and the result then says the page was still loading, with element and open-request counts. An idle page answers on the first check.

### Watches (`bg/watch.js`)

`browser_watch` waits for a change for minutes, but MCP clients give up on a call after about a minute (60 s is the MCP TypeScript SDK's default request timeout). So the watch lives in the service worker for as long as the agent asked (`forMinutes`), and each call waits on it for one slice of at most 50 s. A slice with no change returns "Still waiting" and the watch id; the next call with the id carries on. A one-second tick keeps checking between calls and keeps what it saw, and `tabs.onUpdated` records URLs the tab passed through, so a change that comes and goes between two calls is still reported. Every condition is a comparison with the state when the watch was armed (URL, newest tab id, the card's answer), so watch definitions are saved to session storage and survive a service worker restart. The card's Done and Cancel buttons message the service worker as soon as they are clicked, so a navigation right after cannot lose the answer.

### Approvals (`bg/approvals.js`, `approve.html`)

Tools that reach the local machine (`browser_send_secret`, `browser_upload_file`) ask the user each time in a popup window of the extension's own, which pages cannot touch and every tool refuses to act on. The helper does the local part (`native-host/handover.js`): it runs a destination command without a shell and with its output discarded, or checks and reads a file inside the allowed folders. These requests travel only on the native messaging channel, never on the MCP bridge socket. The threat model is in [security.md](security.md).

### Page runtime (`content-agent.js`)

Runs in the extension's isolated world, so page scripts cannot see or tamper with it. It exposes `globalThis.__periscope`, which the service worker calls with `chrome.scripting.executeScript`. Tabs opened before the extension was installed get it injected on first use.

- **Refs.** Every element in a snapshot gets a ref (`e12`). The same element keeps the same ref for the life of the document and a ref never points at a different element (a `WeakRef` map plus a reverse `WeakMap`). Refs die when the page navigates. Inside a frame a ref carries the frame's name (`f3:e12`).
- **Snapshot.** A walk over the DOM and open shadow roots that computes role, accessible name, value and state, similar to an accessibility tree. `filter: "interactive"` gives a flat list of controls only. Each frame reads itself (see Frames); a same-origin frame that has no runtime of its own is walked from its parent.
- **Targeting.** A ref or selector is scrolled into view and turned into a viewport point, and the point is hit-tested. If something else would receive the click (a cookie banner, a modal) the tool fails with a clear message instead of clicking the wrong thing.
- **Overlay.** The cursor, the activity glow, the Stop banner, highlights and the hand-off card live in one closed shadow root with `pointer-events: none`, so they never intercept a click. All animations are opacity and transform only; animating box-shadow repainted the whole viewport every frame and slowed pages down badly on machines without a GPU.

### Frames (`bg/frames.js`)

The runtime runs in every frame, cross-origin ones included (the content scripts use `all_frames`, and frames loaded before the extension get it injected on first use). Chrome does not tell a content script which frame id an `<iframe>` element holds, so frames learn their place with a tag: each frame's runtime gives every `<iframe>` in its document a random tag and posts it into that frame with `postMessage`; the child's runtime keeps it if the message came from its parent, and stops it from reaching the page's own handlers. One `executeScript` call over all frames (`frameInfo`) then returns each frame's tag, its child frames' tags and boxes, and what has focus. From that the service worker knows which frame is inside which, and where each sits in the top page's viewport.

- **Names.** The service worker names each frame document `f1`, `f2`... per tab, and passes the name with every call, so refs from that frame read `f2:e12`. A ref is sent to its document (`executeScript` with `documentIds`), so a ref taken before a frame reloaded fails with a clear message instead of reaching the new document. Names live in `chrome.storage.session` and survive a service worker restart.
- **Reads.** Snapshot, page text and find run in every visible frame at once; each frame's output marks where a child frame goes, and the service worker puts the child's output there. Wait and watch conditions are checked in every frame. Frames from a blocked site are not read; their place says so. Every frame scrubs its own output with `security.js`, and the merged result is scrubbed again.
- **Actions.** A ref or selector is resolved in its frame; the point it returns is shifted by the frame's offset into the top page's viewport, where CDP input is sent (Chrome routes it into the frame, even one in another process). Each parent frame checks that nothing of its own covers the frame at that point. A selector is looked up in the top page, then in each frame, unless the call names a frame. A field in a frame the user has not used yet may not take focus from a script, so typing clicks it first in that case.
- **Focus typing.** `browser_type` without a ref follows each frame's focused `<iframe>` down to the focused element, says which it is, and sends the text with CDP `Input.insertText`; a line break is sent as Enter. This is how web terminals such as xterm.js, which take keys through a hidden textarea, are typed into.

### Input and screenshots (`bg/cdp.js`)

Clicks, typing, keys, hover, drag and wheel scrolling go through `chrome.debugger` (`Input.dispatch*`), so pages receive trusted events exactly like real ones. Visible-area screenshots of the active tab use `captureVisibleTab`, which needs no debugger; full-page, element and background-tab screenshots use CDP. If an enterprise policy blocks `chrome.debugger`, clicks and typing fall back to DOM events.

Chrome also refuses the debugger on a page that shows a frame of another extension, and cuts it off when one appears (a password manager opens its popup when a field gets focus). Clicks, typing, submit, scrolling and `browser_evaluate` then use DOM events and `chrome.scripting` for as long as the frame is there; keys, hover, drag and element screenshots say what is in the way. If Chrome cut off an action part way and repeating it could do it twice, Periscope says so and does not repeat it. If the user clicked Cancel on Chrome's debugging bar during an action, that action is not carried on another way.

### Capture (`bg/capture.js`)

- Console: `content-main.js` runs in the page's own world at `document_start`, wraps `console.*` and listens for uncaught errors and rejections. Entries go to the service worker in small batches and are scrubbed on arrival.
- Network: `chrome.webRequest` observes every request of every tab without a debugger, from page load. Response bodies are only available for requests made while the debugger is attached to that tab, which happens on the first Periscope action in it.

### Redaction (`security.js`)

One module, loaded both as a content script and by the service worker. Page text, console text, URLs, headers and bodies are scrubbed before they reach an MCP client or a chat prompt.

## Side panel (`sidebar.html`, `panel/`)

- One port to the service worker for chat streaming, tool calls and live console/network/activity events.
- **Ask**: reads the page (`browser_get_text`), adds recent console errors and failed requests, and streams the chat CLI's answer as Markdown (`panel/markdown.js` escapes everything first).
- **Act**: `panel/agent.js` loops observe (interactive snapshot) -> the model picks one JSON action -> run it through the same tools -> repeat, with loop detection and optional confirmation before each action.
- Carbon Design System g10/g100 tokens, IBM Plex (bundled), Carbon icons (generated into `panel/icons.js`).

## Setup (`scripts/setup.mjs`)

Setup picks the chat CLI (`--chat`), registers the MCP server with the clients it finds (`scripts/clients/`, one file per client, or `--clients`), and records both in `~/.periscope/config.json`. Display names come from `extension/brand.json`.

The manifest carries a public `key`, so the unpacked extension ID is the same on every machine (`shared/extension-id.json`). Setup can therefore write the native host manifest without asking for an ID. It writes a small launcher (`~/.periscope/periscope-host.sh` or `.cmd`) with the absolute Node path, because Chrome starts native hosts with a minimal `PATH`.
