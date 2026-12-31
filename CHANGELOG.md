# Changelog

## 5.16.0

- **Several Chrome profiles at once.** Periscope used to serve only the first profile that connected; the others waited. Now every profile that has the extension is reachable at the same time. The new `browser_profiles` tool lists them and picks one for the session. A session stays in its profile: if that profile closes, its calls fail with a list of what is connected, and never move to another profile's tabs and logins by themselves. Settings, under Connection, has a name for the profile and a **Use by default** button; until you choose, the first profile that connects is the default. Access level, blocked sites and Pause stay separate for each profile. `--doctor` lists the connected profiles. **After updating, reload Periscope in `chrome://extensions` in every profile, your main one first.**
- **Pages where another extension opens a popup.** Password managers put a small frame of their own on the page when a field gets focus. Chrome then shuts every other extension's debugger out of that page, so Periscope failed with "Cannot access a chrome-extension:// URL of different extension" or "Detached while handling command". Clicking, typing, filling forms, submitting, scrolling and running scripts now carry on another way while the popup is there. Key presses, hover, drag and element screenshots cannot, and say what is in the way. An action Chrome cut off half way is not repeated when that could do it twice; the agent is told to check the page.
- The browser test suites no longer touch the Periscope you use on macOS and Linux.

- `--clients <id>` now adds to the clients setup already registered, so `--doctor` and `--uninstall` still cover the others.
- `--clients <id>` for a client that is not installed now says so, instead of failing with the client's own error.
- **Bob IDE no longer cuts off a sign-in hand-off.** Its per-call limit was 600 s, shorter than `browser_handoff`'s 610 s wait. Setup now sets it to cover the slowest tool, and raises the old 600 s default on the next run; a value you chose yourself is kept.
- **The side panel opens in Act.** Say what you want done and Periscope does it. Switch to Ask for questions about the page; the suggestion tiles still pick their own mode.
- **Codex CLI as an MCP client.** Setup now finds OpenAI's Codex CLI and adds the `periscope` server to it with `codex mcp add`, next to the other MCP clients. Use `--clients codex` to pick it alone. Codex stops a tool call after 60 seconds unless told otherwise, which would cut off a hand-over or a file upload that waits for you, so setup also puts `tool_timeout_sec = 620.0` in the `periscope` table of `~/.codex/config.toml` (or `$CODEX_HOME`). It changes only that table, and a value you set yourself is kept. Running setup again leaves a correct entry alone. `--doctor` checks the entry and `--uninstall` removes it. Codex was already supported as a chat CLI for the side panel; this is the MCP side.

## 5.15.1

- **Node.js upgrades no longer break Periscope.** Setup used to register the exact Node.js file it ran with. With Homebrew that file sits in a folder named after the version (`/opt/homebrew/Cellar/node/26.6.0/...`), which the next `brew upgrade` deletes, so the helper and the MCP server stopped starting after a Node.js update. Setup now registers the `node` on your PATH that is the same program (`/opt/homebrew/bin/node`), which follows upgrades. Run `node scripts/setup.mjs` once after updating so the helper and your MCP clients get the new path. `--doctor` now says when the launcher points at a Node.js that no longer exists.
- **Warning for a Node.js with known security holes.** Setup and `--doctor` now warn when the Node.js that runs the helper and MCP server is missing a security release (as of 19 Dec 2026: 26.15.1, 24.24.0 or 22.24.0 and later on each line), or is on a line that no longer gets security fixes. It is a warning, not a stop.
- Test tools updated to clear known vulnerabilities: the MCP SDK 1.30.1 to 1.32.3 and Playwright 1.49.1 to 1.66.1, plus their dependencies. These are used only by the tests and are not part of the release.

## 5.15.0

- **Trusted upload sites.** A new list in Settings, under Trusted upload sites, names the sites where a file from your upload folders goes on the page without the approval window each time, for your own sites where you upload often. A site covers its subdomains, only secure (https) pages count, and when the file field is inside a frame the frame's site must be on the list too. The list is empty to start, so every upload still asks until you add a site, and only you can change it in Settings. The agent is told when no approval was asked, and the upload shows in Activity.

## 5.14.3

- **Upload folders typed in other capitals.** On a Mac the disk ignores capitals, so an upload folder added as `~/downloads` is the same folder as `~/Downloads`. Periscope compared the folder as typed with the file's real path, so every file in it was refused as "not inside a folder the user allowed for uploads". Folders and files are now both read with the disk's own spelling, so they match. Files outside the allowed folders, hidden files and links that lead out are still refused as before.

## 5.14.2

- **Tabs Chrome froze.** Chrome freezes a tab it has kept in the background for a while, and no script runs there until it is woken. Reading such a tab (snapshot, page text, find, typing by ref) used to wait out its time limit and then fail with "The page did not respond", while screenshots and scripts still worked. Periscope now wakes the page first and the read answers at once.

## 5.14.1

- **Frames a page fills by script.** Consoles that render their app into an iframe with no URL of its own (an empty or missing `src`, filled from the page's script) now read and act like any other frame. Two cases were missed. A frame inside a wrapper with `display: contents`, a common way to host an app shell, was left out of the outline and page text along with everything in it. A frame whose document was written with `document.open()` lost Periscope's frame tag, so it was read only as part of the outer page, and waiting for text inside it never matched. Frames made from a `blob:` URL get Periscope from the start too.
- A frame that did not answer once is asked again after 15 seconds, instead of never.

## 5.14.0

- **Frames.** Pages built from iframes, such as cloud consoles, now read and act as one page. The outline, page text, find and wait include every frame in place, cross-origin ones too. Refs inside a frame start with its name, such as `f2:e12`, and clicks, typing, dropdowns and forms work there as anywhere else. Before, Periscope saw only the outer page: on a console whose forms and terminal sit in frames it could navigate and take screenshots, but could not read or fill anything. A selector is looked up in the page and then in each frame; pass `frame` to pick one. A ref taken before its frame reloaded fails with a plain message instead of reaching the new page. Frames from a site you blocked are not read, and secrets are redacted in every frame.
- **Type where the focus is.** `browser_type` without a ref or selector sends the text to whatever has keyboard focus, in any frame. Web terminals (xterm.js, cloud shells) and canvas editors have no field to point at: the agent clicks into them, by position if needed, and types. Each line break presses Enter, and `submit` presses Enter at the end. The result says what had focus; when nothing has, it says to click first.
- **Clicks reach into frames.** A click at x and y gives keyboard focus to what is there, frames included. A popup in the outer page that covers a frame is named before a click would land on it, and `dismissOverlay` closes it as for any other target. When the element is in a frame from another site, the secret hand-over and file upload approval windows name that site too.
- Fixed: controls nested inside other elements lost their indentation in the outline.
- This is the first published release since 5.12.0, so it also has the changes listed under 5.12.1 and 5.13.0 in CHANGELOG.md, which were not published on their own.

## 5.13.0

- **Reads wait until the page is ready.** On a single-page app the first read after opening a page used to come back nearly empty: the shell had loaded, the content had not. Navigating, and every read (snapshot, page text, find), now waits until the page has settled: parsed, no changes for half a second and none of its own requests still open. The wait is at most 5 seconds (8 after navigating); a page that is still loading by then is read anyway, with a plain note such as "still loading after 5 s (12 elements so far, 1 request still open)". A page that is already idle answers at once.
- **Clicks that something covers.** When a tour popup, a modal or a banner sits on top of what the agent wants to click, the error now says what it is (its role, text and ref) and whether it has a close control. With the new `dismissOverlay` option the agent closes it with that control, or with Escape when it has none, and then clicks; the result reports both steps. It never presses a button that accepts, allows or confirms, and it does not dismiss cookie, consent or permission prompts: those are left to you.
- **Watch and wake.** A new tool, `browser_watch`, lets the agent wait for you instead of asking you to type "done": it wakes when the URL changes, when text or an element appears or goes away, when a new tab opens, or when you click **Done** on a card it puts on the page. MCP clients give up on a call after about a minute, so each call waits up to 45 seconds and then says "still waiting" with a watch id; the agent calls again with that id. The watch keeps checking in between, so nothing is missed, and it lasts 30 minutes unless the agent asks for longer (up to 4 hours).
- **Secret hand-over.** A new tool, `browser_send_secret`, sends a value shown on a page, such as an API token on a vendor's console or a password field, straight to a command on your computer, for example `gh secret set`. The agent never sees the value: it only learns that it was delivered and how many characters it had. It is off until you add a destination in Settings (a name and a command); you approve every hand-over in a small Periscope window that names the site, the element and the command, and that pages and agents cannot reach. Values behind a Show button are revealed only for the moment it takes to read them, and are redacted from anything the agent reads later. [docs/security.md](docs/security.md) has the threat model.
- **File upload.** A new tool, `browser_upload_file`, puts a file from your computer on a page's file input, for KYC documents and the like. It is off until you allow a folder in Settings (Upload folders), and you approve each file in a Periscope window that shows its name, size and path and the site it goes to. Files outside your folders, links that lead out of them and hidden files are refused, and a file changed after you approved it is not sent. The agent may name the page's Choose file button; Periscope finds the input behind it.

## 5.12.1

- **Bob Shell runs read-only.** Ask and Act only need text back, since Periscope carries out the steps of an Act task itself. Each `bob run` now uses ask mode with the edit, command, browser and sub-agent tools turned off, so text on a page cannot get the model to change your files or run commands. Its reasoning no longer shows up in the answer.
- **MCP clients can tell which tools change things.** Every tool now says whether it only reads, and the ones that act on the page (click, type, navigate, fill a form, run a script, and so on) are marked destructive. Clients that show tool annotations list this in their MCP settings.
- **Turn off hand-off cards.** A new setting, "Let agents ask me to take over with a card on the page", is on by default. Turn it off and `browser_handoff` shows nothing: it returns at once and tells the agent to ask you in chat instead.
- Shorter MCP server instructions. Some clients now add them to every turn, so they are kept to one or two lines.

## 5.12.0

- **Tab group names you can read.** Chrome only shows about 22 characters of a group's name, so the state now comes first as one mark: a check mark when the task is done, a question mark while the agent is waiting for you. Names are kept to what fits.
- **Clearer steps.** A step that reads something says so ("Read the page", "Check network requests") instead of showing the raw output; hover a step to see what came back.
- **A finished task shows its result, not its retries.** The folded line says "11 steps"; a step the agent had to retry on the way shows when you open the list. The failure count still shows when the task did not finish.
- **Form filling says what went wrong.** When a field cannot be filled, the result names the field and the reason, so the agent can fix just that one. A dropdown now accepts a close match, such as "Security team" for "Security".
- Fixed: a scaled full-page screenshot could come out a few hundred pixels over its size budget.

## 5.11.1

- Housekeeping: removed a test file that had been committed to the repository by mistake. The downloads were not affected, and nothing else changed.

## 5.11.0

- **See what the agent is doing.** While Act works, the panel no longer says "deciding what to do". It shows "Reading the page", then the agent's own sentence as the reply arrives, then the action. A timer appears when a step takes more than a few seconds.
- **See what is coming.** When the agent lines up several actions, they all appear at once, the ones still to come greyed, and "Next: ..." says what it expects to do after that. Actions that did not run are struck through.
- **Steps name the thing on the page.** A step, and the approval prompt, now say Click button "Create ticket" instead of an internal reference like "element e12".

## 5.10.0

- **A cleaner panel.** The chat is the only main view. Activity, Console and Network moved behind one developer tools button in the header, which shows a red dot when the page has errors and opens at them.
- **One message box.** Your message, the page, Ask or Act, and Send now sit together in one card. Tips about Enter appear only while a task is running, when they matter.
- **Finished tasks fold their steps** into one line ("5 steps") that opens with a click, so the answer is what you see first.
- **A calmer look.** A light header, a status dot that only shows text when something needs attention, softer corners, compact suggestions, and short, smooth animations (none when your system asks for reduced motion).
- **Notifications.** When an Act task finishes or needs you while you are in another window, Chrome shows a notification; click it to go back to the task. When your coding agent asks for a screenshot while Chrome is minimized, you get a notification with a "Show Chrome" button. Turn them off in Settings ("Notify me when a task finishes or needs me"). Chrome lists this as "Display notifications".

## 5.9.0

- **Faster Act.** The agent can now take several steps on a page in one go, for example fill a form, submit it and wait for the confirmation, and looks at the page again only when something changes. A task like that now needs two model calls instead of four.
- **Tasks get proper names.** Each Act task's tab group and its chat history entry are named by the model from what you want done (for example "Security VPN ticket"), instead of the first words of your request. It comes with the first reply, so it costs no extra time.
- **Leaner prompts.** In a conversation that keeps its CLI session, steps after the first send only what changed: the task, the progress so far and the page. The full instructions go again every 8 steps and whenever the session is new.
- **Quicker actions.** The cursor moves faster and no longer holds up work in tabs you are not watching, form fields are filled with shorter moves, and there is less waiting after each action.
- **Recovers when the model misunderstands Act.** The prompt now says plainly that Periscope performs the actions. If the model still answers that it has no browser tools, Periscope explains once more and then tries a fresh session, instead of stopping with "did not return a valid action".
- Screenshots no longer include Periscope's own cursor and glow, and a screenshot of a tab you are not looking at no longer hangs. In a minimized window, where Chrome draws nothing, the screenshot tool now says so instead of returning an out-of-date picture; reading the page still works.
- Fixed a Node.js warning (DEP0190) that setup printed on Windows.

## 5.8.0

- **A tab group for every task.** Each Act task gets its own tab group, named after what you asked and in its own colour, and every IDE workspace gets one too. The group says "(needs you)" when the agent is waiting for you and folds away once the task is done. Drag a tab into a group to share it with that task; New chat gives the tab back.
- **The panel follows its task.** When the agent opens or switches tabs, the panel keeps showing the task's conversation and its Stop button, with no flash of an empty chat. Chips above the message box show every task in the window and its status; click one to jump to it, or stop it from there.
- **Works in the background.** The agent keeps working in tabs you are not looking at, and in minimized or covered windows, without bringing Chrome to the front or switching your tab. Tabs it opens come to the front only when you are watching that task. Turn off "Work in the background" in Settings to get the old behaviour.
- A task no longer acts in a tab another running task is using, and closing the tab a task started in no longer stops it while it still has other tabs.
- Fixed: a message sent from a tab the agent had moved to could go to the wrong conversation, and a conversation that had moved to another tab was lost when the panel was reopened.

## 5.7.0

- **Act step limit in Settings.** Act used to stop after 60 steps. You can now set the limit yourself, from 1 to 1000, or 0 for no limit, for long tasks. Act still stops on its own if it keeps repeating the same step.

## 5.6.0

- **Chat history.** Conversations are kept in this browser, through closed tabs and Chrome restarts. The new History button lists past chats with the page and time, with search; open one to continue it where you left off, or delete it. Settings has "Keep chat history" (on by default) and "Clear history".

## 5.5.0

- **Works on its own for longer.** Act keeps going until the task is done (up to 60 steps), tries another way when something fails, and does not stop to report progress. It asks you only when it cannot continue, and hands sign-ins and MFA to you.
- **Act works across tabs.** At every step it sees your open tabs, can read another tab without switching to it, and can close tabs it opened.
- **One conversation per window (optional).** Turn on "One conversation for all tabs in this window" in settings to keep the same chat as you switch tabs. Ask reads the tab you are on when you ask.
- **Memory you can see and delete.** Ask the agent to remember something, in Ask or Act, and it is kept in this browser and used in later questions and tasks. Settings lists every fact, with delete and clear. Passwords, keys and card numbers are never kept.
- New: [docs/features.md](docs/features.md), every feature with a quick way to try it.

## 5.4.1

- **Follow-ups continue the task.** A short reply such as "yes, go ahead", or the answer to a question the agent asked, now carries on with the task you started, in both Ask and Act. The agent sees the whole conversation in the tab, including the steps Act took, and keeps one CLI session per tab, so it remembers pages it has already read. New chat starts fresh.
- **Fewer interruptions.** The agent keeps working toward your goal and asks only when it needs something from you.

## 5.4.0

- **The side panel answers much faster with CLIs that speak the Agent Client Protocol** (Bob Shell today). Periscope keeps one session open instead of starting the CLI for every question and every Act step: about 2 seconds per prompt instead of about 11 with Bob Shell 2.0.5. Each conversation and each Act task keeps its own session. Other CLIs, and Bob without ACP, work as before.
- In those sessions Periscope rejects every request from the CLI to run a command or edit a file, so a web page cannot talk it into doing either.
- Fixed "Nested session not allowed" when Chrome was started from a Bob Shell terminal.
- `node scripts/setup.mjs --approve-all-tools` lets Bob IDE use every tool without asking (by default only read-only tools are pre-approved). `--doctor` says how many still ask.

## 5.3.2

- **Fixed "images exceed the maximum supported total size".** Screenshots were sent at full screen resolution (2x on Retina, and full pages could be huge), and every one stays in the agent's conversation. They are now scaled to at most about 1.2 megapixels (2.4 for a full page) and kept under 350 KB, which is also the size models work at.

## 5.3.1

- **Links that open a new tab no longer cause loops.** When a click opens a page in a new tab, the agent now carries on in that tab (and the tool result says so) instead of re-reading the old page and clicking the same link again. In the side panel, the conversation follows it into the new tab.
- **Act stops when it goes in circles.** If the same step gives the same result four times, it stops and says so, instead of using up all its steps.
- Act can list and switch tabs.
- Settings → About links to what's new, the source and downloads, and a place to report a problem.

## 5.3.0

- **See which tabs the agent uses.** Tabs it works in join a blue "Periscope" tab group in each window. Tabs you already grouped yourself are left alone.
- **Optional: keep agents to that group.** Turn on "Let your AI agent use only tabs in that group" in settings. Agents then see and use only those tabs, and you share another tab by dragging it into the group.

## 5.2.0

- **Keep typing while the agent works.** In Act, a new message steers the running task: it shows as a step and the agent reads it before its next move. Otherwise it waits in a queue above the input and runs next. Each queued message can be sent now or removed.
- **Tabs no longer get in each other's way.** Each tab has its own conversation, its own run and its own Stop. Work on one tab does not block or stop another.

## 5.1.1

- **Chat CLIs get their API keys.** Periscope reads your login shell's environment (for example `~/.zshrc`), because Chrome starts it outside any terminal. `--doctor` checks keys a CLI needs.
- **Cancel means stop.** Clicking Cancel on Chrome's "started debugging this browser" bar pauses Periscope until you click Resume.
- **Clear answers behind dialogs.** While a page shows an alert or confirm, tools say so at once instead of waiting 20 seconds each.
- **Updates apply right away.** Running setup again restarts the helper, so there is no need to restart Chrome.
- `browser_resize` takes at most 3 seconds.

## 5.1.0

- Bob Shell 2 support (2.0 or later). For every chat CLI, setup uses the one on your PATH and skips copies that are too old.
- A click that opens a confirm dialog returns at once instead of hanging.
- Works when Chrome is behind other windows or minimized; screenshots work even while minimized.
- Switching the working tab no longer pulls Chrome to the front.
- The hand-off card appears straight away.
- The side panel keeps one conversation per tab.
- Slow or failed tool calls are written to `~/.periscope/host.log`.

## 5.0.0

First public release.

- MCP server with 25 browser tools for any MCP client: ref-based page snapshots, clicks, typing, form filling, keys, drag, dialogs, viewport emulation, console and network capture with request bodies, a page audit, highlighting, and hand-off to the user.
- Side panel with Ask and Act modes, Activity, Console and Network views, answered by a local AI CLI: Claude Code, Codex, Gemini CLI, Bob Shell, `llm` or Ollama.
- Animated cursor, activity glow and a Stop banner on the page while the agent works.
- Secrets redacted in page text, console output, URLs, headers and bodies.
- One-command setup for macOS, Linux and Windows that registers the MCP server with the clients it finds, with `--doctor` and `--uninstall`.
- Unit tests and end-to-end tests against real Chrome.
