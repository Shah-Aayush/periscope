# Troubleshooting

Start with the doctor. It checks each link in order and stops you at the first broken one:

```bash
node scripts/setup.mjs --doctor
```

## Your agent shows `periscope` as disconnected, or "No tools available"

1. Run `node scripts/setup.mjs --doctor`; the "MCP clients" section checks each client setup registered. Any client can also be set up by hand with:
   ```json
   "periscope": { "command": "/path/to/node", "args": ["/path/to/periscope/mcp-server/index.js"] }
   ```
   Codex CLI uses TOML in `~/.codex/config.toml` instead. Setup adds it with `codex mcp add`; by hand it looks like this. Keep `tool_timeout_sec`: Codex stops a tool call after 60 seconds by default, and a hand-over to you can wait up to 10 minutes.
   ```toml
   [mcp_servers.periscope]
   command = "/path/to/node"
   args = ["/path/to/periscope/mcp-server/index.js"]
   tool_timeout_sec = 620.0
   ```
2. If you moved the repo or changed Node versions, run `node scripts/setup.mjs` again; it rewrites the paths. Setup registers the `node` on your PATH (such as `/opt/homebrew/bin/node`) rather than a versioned folder, so a Node upgrade no longer breaks the helper; installs set up before 5.15.1 need setup run once more. `--doctor` says when the launcher points at a Node that no longer exists.
3. Restart MCP servers in your client.
4. The doctor's "MCP server answers" line runs the server by itself. If that passes but the client still shows disconnected, it is starting a different command; compare with the config above.

The MCP server shows as connected even when Chrome is closed. Tools then return "cannot reach the browser" with the steps to fix it.

## Tools say "Periscope cannot reach the browser"

- Chrome is not running, or the extension is disabled. Open Chrome.
- The helper is not registered for this browser. The doctor lists each browser; re-run setup.
- The extension ID is different from `moponlfnlnpeahkjklghchondaclhepo`. That happens if the `key` in `extension/manifest.json` was removed. Restore it and reload.
- Look at `~/.periscope/host.log`. A line `bridge listening on ...` means the helper is up.

## The agent works in the wrong Chrome profile

- Every profile that should be reachable needs Periscope loaded in it (`chrome://extensions`, Load unpacked, the same folder).
- In the profile agents should start in, open the panel's Settings and click **Use by default** under Connection. Give each profile a name there so the agent can tell them apart.
- A session that is already running stays in its profile. Ask the agent to switch (`browser_profiles`).
- All profiles need the same Periscope version: after an update, reload the extension in each one.

## The panel says "One more step: install the helper"

Chrome could not find `dev.periscope.host`. Run `node scripts/setup.mjs`, then click **Reconnect** in the banner. On Windows, setup writes a registry key under `HKCU\Software\<browser>\NativeMessagingHosts`.

## Chat says a CLI is "not found", or chat errors

- Install one supported CLI and sign in once in a terminal (`claude`, `codex`, `gemini`, `bob`, `llm`, or Ollama with a pulled model), then run setup again.
- Pick one explicitly: `node scripts/setup.mjs --chat claude`, or `--chat ollama:llama3.2`.
- If it lives somewhere unusual, set it in `~/.periscope/config.json`:
  ```json
  { "chat": { "id": "claude", "path": "/full/path/to/claude" } }
  ```
- "needs you to sign in" means the CLI exited with an authentication error. Run it once in a terminal.
- Chrome starts the helper outside any terminal. Periscope loads your login shell's environment for the CLI (like VS Code does), so an API key the CLI needs must be exported in your shell profile (for example `~/.zshrc`), not only in one terminal. On Windows, set it as a user environment variable (`setx NAME value`) and restart Chrome. `--doctor` checks this.
- On Windows, a CLI installed only as a `.cmd` script cannot take a prompt on the command line safely (Claude Code does); install its native `.exe`.

## Act stops with "did not return an action" or "I do not have browser tools"

The chat CLI sometimes read the Act instructions as a request to use browser tools of its own, refused, and kept refusing in that conversation. Update to 5.9.0 or later: the instructions now say plainly that Periscope performs the actions, and if the model still refuses, Periscope explains once more and then tries a fresh session. On an older version, click New chat (or rerun `node scripts/setup.mjs`, which restarts the helper) to start a fresh session.

## Clicks land in the wrong place or fail with "covered by"

- Periscope refuses to click when something else would receive the click, and says what (for example `dialog "Cookie settings"`). Close it first.
- After a navigation, refs from an older snapshot are invalid. Take a new `browser_snapshot`.
- Inside a frame, refs start with the frame's name (`f2:e12`). A frame that reloads gets a new name, so its old refs stop working; take a new `browser_snapshot`.
- A frame that shows `(this frame could not be read)` did not answer in time, or Chrome does not let extensions into it (another extension's page, say). Use coordinates there, or open the frame's URL in its own tab.
- Typing without a ref goes to whatever has keyboard focus. If it says nothing has focus, click the place first (by x and y for a terminal), then type.

## Tools are slow or fail while Chrome is minimized

Chrome pauses pages it is not showing: a background tab, a minimized window, or a window covered by another one. Periscope asks Chrome to keep drawing the page it works in, so it carries on there without bringing Chrome to the front (Settings, "Work in the background", on by default). That uses Chrome's debugging access; if a policy blocks it, turn the setting off and Periscope brings Chrome to the front when it needs to act. Screenshots are the exception: Chrome draws nothing for a minimized window, so the screenshot tool says so and asks for the window to be restored (it can stay behind other windows). Reading the page works either way.

Switching tabs with `browser_tabs` does not raise the Chrome window, so it does not take keyboard focus from your editor.

## A click opens an alert or confirm dialog

The click returns straight away and says a dialog is open. Call `browser_handle_dialog` to accept or dismiss it.

## Chrome shows "Periscope started debugging this browser"

That is Chrome's own notice while an extension uses `chrome.debugger`, which Periscope needs for real clicks and key presses. Clicking **Cancel** pauses Periscope: agent actions are refused until you click **Resume** on the page banner or in the panel.

## Remove everything

```bash
node scripts/setup.mjs --uninstall
```

Then remove the extension in `chrome://extensions`.
