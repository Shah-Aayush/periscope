# Periscope

**Give any AI agent eyes and hands in your own Chrome.**

**[Download the latest release](https://github.com/Shah-Aayush/periscope/releases/latest)** · [Install in 2 minutes](#install-about-2-minutes) · [Feature tour](docs/features.md) · [What's new](CHANGELOG.md)

Periscope connects your AI tools to the browser you already use, with your tabs and your logins. It has two halves. An MCP server lets any MCP client (Claude Code, Cursor, VS Code, Claude Desktop, Windsurf, Gemini CLI, Codex CLI, IBM Bob IDE and others) open pages, click, type, read the console and check network calls in your real browser. A side panel in Chrome lets you chat about any page and have it act for you, answered by whichever AI CLI you already have installed.

![Periscope filling in a form while the side panel shows each step](docs/images/hero.png)

![Demo: asking about a page, acting on it, a coding agent debugging a failed call, handing off to the user, and stopping](docs/images/demo.gif)

---

## What you can do with it

**In the browser (side panel)**

- **Ask** about any page: "Summarize this", "What does this error mean?", "Compare these two plans".
- **Act**: say what you want done and Periscope does it on the page, step by step, with a visible cursor. "Fill this form with test data", "Create a ticket for the VPN outage", "Find the export button and download the CSV".
- **Debug**: Periscope records the page's console and network from the moment it loads. Click **Ask** on a failed request and get the root cause.
- Right-click anything and ask about that element or the selected text.
- Keep typing while it works: in Act, a new message **steers** the running task (it reads it before its next step); otherwise messages wait in a **queue** and run next. Each tab has its own conversation, queue and Stop, or turn on "One conversation for all tabs in this window" in settings. Act sees your open tabs and can read or close them, and it can keep a fact you ask for in **Memory** (Settings lists it, and you can delete it).

**From your AI agent (over MCP)**

Try prompts like these in a coding agent:

- "Open localhost:3000, sign up with a test user, and tell me what breaks."
- "The save button does nothing. Find out why." The agent clicks it, reads the console error and the failing API call, and goes to fix the code.
- "Check the checkout page at mobile width and screenshot anything that overflows."
- "After your fix, reload and prove the error is gone."

Your agent sees what you see, in your real browser, so it can test behind your SSO login without you pasting cookies or tokens anywhere.

---

## Why not just use a browser MCP server?

Plenty of MCP servers can drive a browser. Periscope is built for working *with* a person, in *their* browser:

| | Typical browser MCP server | Periscope |
|---|---|---|
| Which browser | Usually starts a separate, empty browser | Your everyday Chrome, with your tabs and logins |
| Logins, SSO, MFA | You script the login, or it cannot get past it | Already signed in; for MFA or a CAPTCHA the agent asks you to take over (`browser_handoff`) and waits |
| Seeing what the AI does | Often headless or in another window | A blue cursor moves to each target and labels the action; a banner shows an agent is working |
| Stopping it | Kill the process | **Stop** button on the page, **Pause** in the panel, per-site blocking, read-only mode for agents |
| Console and network | From when the tool attached | Recorded from page load, even when no agent is connected, so errors that already happened are there |
| API debugging | Status codes | Headers and response bodies, with tokens, cookies and API keys redacted |
| Chat in the browser | No | Side panel chat and agent, powered by an AI CLI you already have, no extra API keys |
| Page health check | No | `browser_audit`: layout overflow, clipped text, broken images, unlabeled controls, errors, failed calls |
| Setup | Varies | One command, fixed extension ID, built-in `--doctor` |

---

## Install (about 2 minutes)

You need **Chrome** (or Edge, Brave, Chromium) and **Node.js 18+**; use a release that still gets security fixes (setup and `--doctor` warn when yours does not). For the side panel chat you also need one supported AI CLI (see [Works with](#works-with)). Control from MCP clients works without one.

1. **Download** `periscope-<version>.zip` from the [latest release](https://github.com/Shah-Aayush/periscope/releases/latest) and unzip it into a folder you will keep, for example `~/periscope`.
2. **Run setup** in that folder:
   ```bash
   cd ~/periscope && node scripts/setup.mjs
   ```
   It connects Chrome to your tools, adds Periscope to every MCP client it finds, and picks a chat CLI for the side panel.
3. **Load the extension**: open `chrome://extensions`, turn on **Developer mode**, click **Load unpacked**, and pick the `extension` folder.
4. **Use it**: click the Periscope icon (or press **Alt+Shift+B**) for the side panel. In your MCP client, refresh MCP servers; `periscope` shows as connected.

**Update to a new version:** unzip the new release over the same folder, run `node scripts/setup.mjs` again, and click the reload button on Periscope in `chrome://extensions`. Your settings stay.

**Something wrong?** `node scripts/setup.mjs --doctor` checks every part and says which one is broken. **Remove it:** `node scripts/setup.mjs --uninstall`.

To choose for yourself:

```bash
node scripts/setup.mjs --chat gemini                  # pick the panel chat CLI
node scripts/setup.mjs --chat ollama:llama3.2         # fully local, with a model name
node scripts/setup.mjs --clients claude-code,cursor   # only register these MCP clients
node scripts/setup.mjs --approve-all-tools            # Bob IDE: run every tool without asking (default: read-only tools only)
```

Prefer git? `git clone https://github.com/Shah-Aayush/periscope.git` instead of step 1, and `git pull` to update.

---

## Works with

**MCP clients.** Setup looks for each of these and adds the `periscope` server to its MCP config. Use the ID with `--clients` to limit it.

| Client | `--clients` ID | What setup does |
|---|---|---|
| Claude Code | `claude-code` | Registers `periscope` as a user-level MCP server |
| Cursor | `cursor` | Adds `periscope` to Cursor's global MCP config |
| VS Code | `vscode` | Adds `periscope` to the user MCP config |
| Claude Desktop | `claude-desktop` | Adds `periscope` to the desktop app's config |
| Windsurf | `windsurf` | Adds `periscope` to Windsurf's MCP config |
| Gemini CLI | `gemini-cli` | Adds `periscope` to Gemini CLI's settings |
| Codex CLI | `codex` | Registers `periscope` with `codex mcp add` and gives its tools a 10 minute time limit |
| IBM Bob IDE | `bob-ide` | Adds `periscope` to Bob IDE's MCP settings |

Any other MCP client works too. The server is plain stdio: `node /path/to/periscope/mcp-server/index.js`.

**Chat CLIs for the side panel.** Setup uses the first one it finds, in this order. Use `--chat <id>` to pick one.

| CLI | `--chat` ID | Notes |
|---|---|---|
| Claude Code (`claude`) | `claude` | Run `claude` once to sign in |
| Codex CLI (`codex`) | `codex` | Run `codex` once to sign in |
| Gemini CLI (`gemini`) | `gemini` | Run `gemini` once to sign in |
| IBM Bob Shell 2 or later (`bob`) | `bob` | Export `BOB_API_KEY` in your shell profile |
| `llm` by Simon Willison | `llm` | Set a key with `llm keys set` |
| Ollama | `ollama:<model>` | Fully local. Pull the model first, for example `ollama pull llama3.2` |

---

## A closer look

**The cursor.** Every click, hover and keystroke is shown on the page: the cursor glides to the target and says what it is doing. The **Stop** button in the banner pauses the agent right away.

![The agent's cursor about to click the Team field](docs/images/cursor-in-action.png)

**Handing over to you.** When a step needs a human (signing in, MFA, a CAPTCHA, confirming a payment), the agent asks and waits. You do it, click **Continue**, and it carries on. If you would rather be asked in chat, turn off "Let agents ask me to take over with a card on the page" in Settings.

![The "Your turn" card asking the user to sign in](docs/images/handoff.png)

**Debugging views.** Console and Network sit behind the developer tools button in the header, which shows a red dot when the page has errors. They update live and send any error or failed call to the chat with one click.

![Console, Network and a diagnosis in the chat](docs/images/debugging.png)

**Activity and settings.** Every action from an MCP client or the panel is listed with its result and timing. Settings control what MCP clients may do (full, read only, off), the cursor, script access, whether agents may hand over to you with a card on the page, and sites the agent must never touch.

![Activity log and settings](docs/images/activity-settings.png)

The panel follows your system's light or dark theme and uses the Carbon Design System.

![Light and dark themes](docs/images/panel-themes.png)

---

## Tools

MCP clients see these as the `periscope` server. Element refs like `e12` come from `browser_snapshot` or `browser_find` and stay valid until the page navigates. Frames are part of the page: their content shows up in place, cross-origin frames included, and refs inside a frame start with its name, such as `f2:e12`.

| Tool | What it does |
|---|---|
| `browser_status` | Is the browser connected, which tab the agent is working in, is it paused |
| `browser_profiles` | List the Chrome profiles that have Periscope, or pick the one this session works in |
| `browser_tabs` | List, open, switch to or close tabs |
| `browser_navigate` | Open a URL and wait until the page has settled (single-page apps included); also `back`, `forward`, `reload` |
| `browser_snapshot` | Outline of the page (roles, names, values, states) with refs for every control, frames included |
| `browser_get_text` | The page as readable Markdown, frames included, secrets redacted |
| `browser_find` | Find elements by visible text, label, placeholder or CSS selector, in the page and its frames |
| `browser_click` | Real mouse click by ref, selector or coordinates; right and double click, modifiers; can close a popup that covers the target first |
| `browser_type` | Type into a field, optionally press Enter; without a ref, type into whatever has focus (a web terminal, say) |
| `browser_fill_form` | Fill text fields, selects, checkboxes and radios in one call |
| `browser_select_option` | Pick options in a `<select>` |
| `browser_press_key` | Keys and shortcuts: `Enter`, `Escape`, `Control+A`, `Meta+K` |
| `browser_hover` | Hover to open menus and tooltips |
| `browser_drag` | Drag and drop with real mouse events |
| `browser_scroll` | Scroll the page or bring an element into view |
| `browser_screenshot` | Visible area, full page, or one element |
| `browser_wait_for` | Wait for text to appear or disappear, a selector, or a delay |
| `browser_evaluate` | Run JavaScript in the page (can be turned off in settings) |
| `browser_console` | Console messages and uncaught errors since page load |
| `browser_network` | Requests with status, type and timing; filter by URL or failures |
| `browser_network_request` | Headers, request body and response body for one request |
| `browser_audit` | Page health check with measured findings |
| `browser_resize` | Emulate mobile, tablet or custom viewport sizes |
| `browser_handle_dialog` | Accept or dismiss `alert`, `confirm` and `prompt` dialogs |
| `browser_highlight` | Point at an element to show the user where something is |
| `browser_watch` | Wait, for minutes, until the URL changes, text or an element appears or goes away, a tab opens, or the user clicks Done on a card; in short calls the agent repeats with a watch id |
| `browser_send_secret` | Send a value from the page (an API token, a password field) to a local command you set up, after you approve; the agent never sees it. Off until you add a destination |
| `browser_upload_file` | Put a file from a folder you allowed on the page's file input, after you approve it (sites you trust in Settings skip the approval). Off until you add a folder |
| `browser_handoff` | Ask the user to do something (sign in, MFA) and wait for them. Can be turned off in Settings |

---

## Safety and privacy

- **Periscope itself sends nothing anywhere.** The MCP connection is a local socket (a named pipe on Windows) that only your user account can open. No network ports are opened. Panel chat goes to the CLI you picked; with Ollama it never leaves your machine, and with a cloud-backed CLI it goes wherever that CLI normally sends it.
- **Secrets are scrubbed before they leave the browser**: bearer tokens, cookies, JWTs, GitHub, AWS, Slack and AI keys, password fields, and secret-looking JSON keys, in page text, console output, URLs and network bodies.
- **You stay in control**: Stop and Pause, read-only or off for MCP clients, blocked sites, and optional "ask me before each action" for the panel agent.
- **You can see which tabs each task uses.** Every Act task and every IDE workspace gets its own tab group, named after it and in its own colour; its name starts with a question mark while the agent waits for you and with a check mark once the task is done, when it also folds away. Drag a tab into a group to share it. Turn on **Let your AI agent use only its own group's tabs** in settings to keep an IDE agent inside its group.
- **Each Chrome profile is separate.** Load Periscope in every profile you want agents to reach; a profile without it cannot be seen. A session stays in one profile until the agent picks another with `browser_profiles`. If that profile closes, its calls fail instead of moving to other logins. Access level, blocked sites and Pause are set per profile. Settings, under Connection, names a profile and makes it the default.
- **It works in the background.** The agent keeps working in tabs you are not looking at and in minimized windows, without bringing Chrome to the front.
- **The agent does not enter passwords, payment details or one-time codes, or solve CAPTCHAs.** It hands those to you.
- **Reaching your computer needs you, each time.** Handing a page's secret to a local command and uploading a local file are off until you set them up in Settings, and you approve every use in a Periscope window that pages and agents cannot reach. See [docs/security.md](docs/security.md).
- Chrome shows its own "started debugging this browser" bar while an agent controls a tab. That is Chrome's safety notice and cannot be hidden.
- Chrome does not allow extensions on `chrome://` pages or the Chrome Web Store; Periscope says so clearly instead of failing silently.

---

## How it works

```
 Any MCP client (Claude Code, Cursor, VS Code, ...)
        |  stdio (JSON-RPC)
   mcp-server/index.js
        |  local socket or named pipe
   native-host/host.js  ------------ chat CLI (claude, codex, gemini, bob, llm, ollama)
        |  Chrome native messaging        for side panel chat
   extension service worker   (all tools run here)
        |  chrome.debugger (real input, screenshots) + content scripts (refs, cursor)
   your tabs
```

More detail, including how refs, the cursor, capture and the connection lifecycle work, is in [docs/architecture.md](docs/architecture.md).

---

## Troubleshooting

| What you see | What to do |
|---|---|
| Your MCP client shows `periscope` as disconnected | Reload its MCP servers. Then run `node scripts/setup.mjs --doctor`. |
| Your MCP client does not list `periscope` at all | It was not installed when setup ran. Run setup again, or pass `--clients <id>`. |
| Panel says "One more step: install the helper" | Run `node scripts/setup.mjs`, then click **Reconnect**. |
| Tools say "cannot reach the browser" | Chrome must be open with the extension enabled. Check with `--doctor`. |
| Panel says no chat CLI was found | Install one of the supported CLIs, sign in once, and run setup again. Or pick one with `--chat <id>`. |
| Ollama chat does nothing | Pull the model first (`ollama pull llama3.2`) and run setup with `--chat ollama:llama3.2`. |
| Nothing happens on `file://` pages | Turn on **Allow access to file URLs** for Periscope in `chrome://extensions`. |
| "another extension has a frame open on this page" | A password manager or similar opened its popup, and Chrome then blocks real keys and mouse events from Periscope. Clicking, typing into fields and reading still work; close the popup for the rest. |
| Clicks use DOM events instead of real input | Your organization blocks `chrome.debugger`. Most things still work; key presses, hover, drag and full-page screenshots need it. |

The helper writes a short log to `~/.periscope/host.log`. See [docs/troubleshooting.md](docs/troubleshooting.md) for more.

---

## Development

No build step: the extension is plain JavaScript you load unpacked.

```bash
cd tests && npm install
npm test              # unit tests: MCP protocol, helper relay, redaction, agent parsing
npm run e2e           # real Chrome + helper + MCP client
node e2e/profiles.mjs # two Chrome profiles at once, and pages with another extension's popup
npm run e2e:panel     # drives the side panel UI and saves screenshots
```

The end-to-end suites use a throwaway Chrome profile and a mock chat CLI, so they never touch your normal browser. `test-pages/playground` is the page they run against. Repo layout and conventions for contributors, human or AI, are in [AGENTS.md](AGENTS.md).

**Releases.** Write the version's section in `CHANGELOG.md` (`## 1.2.3`, plain words), set the same version in `extension/manifest.json`, `native-host/host.js` and `mcp-server/index.js`, commit, then run `node scripts/release.mjs publish 1.2.3 --latest`. It packs the committed tree into a zip (no tests or screenshots), writes `SHA256SUMS`, tags the commit and creates the GitHub release with install and upgrade steps. `node scripts/release.mjs notes 1.2.3` previews the notes.

---

## Credits

Thanks to the projects we learned from: [Playwright MCP](https://github.com/microsoft/playwright-mcp) for the ref-based page snapshot idea, and [Browser MCP](https://github.com/browsermcp/mcp) and [mcp-chrome](https://github.com/hangwin/mcp-chrome) for showing how an MCP server and an extension can share a real browser. Built with the [Carbon Design System](https://carbondesignsystem.com), [Carbon icons](https://github.com/carbon-design-system/carbon) (Apache-2.0) and [IBM Plex](https://github.com/IBM/plex) (SIL OFL).

---

## License

MIT. See [LICENSE](LICENSE).
