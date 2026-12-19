# Periscope: features and demos

Everything Periscope does, with a one-line way to show it. Use it as a checklist when you present Periscope or try a new release.

## Before a demo (2 minutes)

1. Install from the [latest release](https://github.com/Shah-Aayush/periscope/releases/latest) (see the README's Install section) and check `node scripts/setup.mjs --doctor` says "All good".
2. Start the demo pages: `cd tests && npm install && npm run playground`.
   - `http://127.0.0.1:8765/playground/`: a service desk with a ticket form and some planted problems (a failing API call, a broken image, overflowing text, a confirm dialog, a link that opens a new tab).
   - `http://127.0.0.1:8765/onboarding-form/`: a longer form.
3. Optional, for Bob IDE: run `node scripts/setup.mjs --approve-all-tools` so it does not ask before each click.

## In Chrome: the side panel (Alt+Shift+B)

| Feature | What it does | Try it |
|---|---|---|
| **Ask** | Answers questions about the page you are on, from its text, console errors and failed requests | On the playground: "What's broken here?" |
| **Act** | Does the task on the page with a visible blue cursor that labels each click and keystroke | Switch to Act: "Create a high priority ticket for Grace Hopper on the Security team about the VPN outage" |
| **Live progress** | While Act works you see what the agent is doing: reading the page, its own sentence as it decides, the actions it has lined up (the ones to come greyed) and what it expects to do next | Run the Act task above and watch the line under the steps |
| **Follow-ups** | A short reply ("yes, go ahead", an answer to the agent's question) continues the task you started, in Ask or Act | Start a task, then reply with just the missing detail |
| **Steering** | A message sent while Act works changes the running task; the agent reads it before its next step | While Act fills the form, send "make it low priority instead" |
| **Queue** | A question sent while the agent answers waits and runs next; each can be sent now or removed | Send two questions back to back in Ask |
| **Memory** | The agent keeps facts you want reused (a contact's details, preferences). Listed and deletable in Settings, stored only in this browser | "Remember that the team lead for Security is Ada Lovelace", then ask about it in a new chat |
| **Conversations** | One conversation per tab, or one per window (Settings), so a chat can follow you across tabs | Turn on "One conversation for all tabs in this window" and switch tabs mid-chat |
| **Tasks** | Each Act task gets its own named, coloured tab group, and chips above the message box show every task in the window with its status. Click a chip to jump to that task | Start an Act task, switch to another tab and start a second one, then click the first chip |
| **Chat history** | Chats are kept after you close a tab or restart Chrome. Open History in the header to search, reopen or delete them; Settings can turn it off or clear it. Stored only in this browser | Ask a question, click New chat, then open History and pick the earlier chat |
| **Multi-tab work** | Act sees the open tabs, reads other tabs without switching, opens and closes its own | "Compare the playground and onboarding pages and list the fields both ask for" |
| **New tabs** | When a link opens a new tab, the agent follows it and keeps working there | On the playground, Act: "Open Onboarding and tell me what it asks for" |
| **Developer tools** | Console messages and every request since the page loaded, with "Ask Periscope" on a failed request; a red dot on the header button means the page has errors | Click the developer tools button in the header, open Network, pick the 500, click Ask Periscope |
| **Right-click** | "Ask Periscope about this element" or about the selected text | Right-click the broken image |
| **Activity** | Every action taken, from the panel or an MCP client, with timings (in developer tools) | Open developer tools, then Activity, after an Act task |
| **Notifications** | A desktop notification when a task finishes or needs you while you are in another window, and when an MCP client cannot see a minimized Chrome | Start an Act task, switch to another app, wait for the notification and click it |

## From your AI agent (28 browser tools over MCP)

| Feature | What it does | Ask your agent |
|---|---|---|
| **Your real browser** | Works in the Chrome you already use, with your tabs and SSO sessions | "Open my Jira board in Chrome and summarise my open tickets" |
| **Debug a web app** | Reads console errors and network calls with response bodies (secrets hidden), audits layout and accessibility, takes screenshots | "Load the playground, click Load tickets and tell me why it fails" |
| **Test a flow** | Fills forms, clicks, presses keys, drags, handles dialogs, resizes to mobile, waits for results | "Create a ticket on the playground and check it appears in the list" |
| **Point things out** | Highlights an element on the page with a label | "Highlight the button that fails" |
| **Hand-off** | For sign-in, MFA or a CAPTCHA, the agent shows a "Your turn" card and waits for you | "Sign in to the portal; hand it to me when you need my password" |
| **Reads wait for the page** | Navigating and reading (snapshot, text, find) wait until the page has settled: parsed, no DOM changes for half a second and none of its own requests still open, at most 5 s (8 s after navigating). An app that is still loading says so ("still loading after 5 s, 12 elements so far") instead of looking empty | "Open the playground's /spa/ page and list the tokens": the first read already has the table |
| **Frames** | Pages built from iframes, such as cloud consoles, read and act as one page: the outline, page text, find and wait include every frame in place, cross-origin ones too, and refs inside a frame start with its name (`f2:e12`). Clicks, typing and forms work there like anywhere else. Frames from a site you blocked are left out | On `/frames/`: "Import a key pair called demo-key in Mumbai" |
| **Type where the focus is** | Web terminals (xterm.js, cloud shells) and canvas editors have no field to point at. The agent clicks into them, by position if needed, and types without a ref: the text goes to whatever has keyboard focus, in any frame, and each line break presses Enter | On `/frames/`: "Run whoami in the terminal and tell me what it prints" |
| **Covered targets** | When a popup, tour or banner covers what the agent wants to click, the error names it (role, text, ref) and its close control. With `dismissOverlay` the agent closes it with that control (or Escape when there is none) and then clicks, and the result reports both steps. It never presses anything that accepts or allows, and leaves consent and permission prompts to you | On `/overlays/`: "Click Save" closes the tour popup first; on `/overlays/?case=cookies` it stops and asks |
| **Watch and wake** | The agent waits, for minutes, until something changes: the URL, text or an element appearing or going away, a new tab, or you clicking **Done** on a card it shows. Each call waits about 45 s and says "still waiting" with a watch id; the agent calls again with the id, and nothing that happens in between is missed. No more typing "done" in chat | "Ask me to verify my email on the playground, and carry on when I click Done" |
| **Secret hand-over** | The agent can send a value shown on a page (an API token, a password field, a key behind a Show button) straight to a command on your computer, such as `gh secret set`, without ever seeing it. You approve each one in a Periscope window that names the site, the element and the command. Off until you add a destination in Settings. See [security.md](security.md) | Settings, Secret hand-over: add `save`, `sh -c 'cat > "$0"' /tmp/{name}.txt`. Then on `/vendor-console/`: "Store the auth token as PLIVO_AUTH_TOKEN with the save destination" |
| **File upload** | The agent puts a file from a folder you allowed (a passport scan for a KYC form) on the page's file input, after you approve it in a Periscope window that shows the name, size, path and site. Hidden files and links that lead out of the folder are refused. Off until you add a folder in Settings. Sites you list under Trusted upload sites (none by default) take files from those folders without asking each time | Settings, Upload folders: add a folder with a PDF in it. Then on `/vendor-console/`: "Upload passport.pdf as my ID document" |
| **Tab groups** | Each IDE workspace gets its own tab group, named after the project. Drag a tab in to share it; optionally the agent may use only its group's tabs | Settings: "Let your AI agent use only its own group's tabs" |

## Safety and control

- **Stop and Pause**: a Stop button on the page and Pause in the panel; clicking Cancel on Chrome's debugging bar also pauses.
- **Access levels**: full, read-only or off for MCP clients; blocked sites the agent never reads or acts on.
- **Approvals only you can answer**: handing a secret to a command and uploading a file are off until you set them up, and each use asks you in a window of Periscope's own that pages and agents cannot reach.
- **Secrets hidden**: tokens, cookies, keys and password fields are redacted in page text, console, URLs and network bodies before the agent sees them. Memory refuses anything that looks like a secret.
- **The agent does not type passwords, card numbers or codes**, and does not solve CAPTCHAs; it hands those to you.
- **Side panel sessions cannot run commands**: Periscope rejects the chat CLI's requests to run commands or edit files.
- **Loop guard**: Act stops and says so if the same step keeps giving the same result.
- **Step limit**: one Act task takes at most 60 steps by default. Change it in Settings ("Act step limit"), or set 0 for no limit; the loop guard still applies.
- **Everything stays local**: the MCP connection is a local socket only your account can open.

## Speed

- **Several steps per decision**: the agent fills a form, submits it and waits for the result in one go, and looks at the page again only when it changes. A form task takes two model calls instead of four.
- **Short prompts in a kept session**: after the first step only the task, progress and page are sent; the full instructions go again every 8 steps and whenever the session is new.
- **Works in the background**: the agent acts in tabs you are not looking at and in minimized or covered windows, without bringing Chrome to the front (Settings: "Work in the background").
- With a CLI that speaks the Agent Client Protocol (Bob Shell today), the panel keeps one session open: about 2 seconds per answer once it is warm, and a 3-step Act task takes about 8 seconds (measured on macOS with Bob Shell 2.0.5).
- Screenshots are sized for the model, so long agent sessions do not hit image limits.

## Use cases to present

- **Check a feature you just built**: your coding agent opens it, uses it like a user, reads the console and network, and confirms its own fix.
- **Find why an API call fails**: the failed request with its response body, without copying anything by hand.
- **Fill internal forms from one sentence**: tickets, requests, onboarding.
- **Repetitive portal work**: course enrolments, referrals, approvals, with memory for details you reuse.
- **Research across tabs**: compare pages, collect facts, summarise.
- **Layout and accessibility check before a PR**: `browser_audit` plus a mobile-size screenshot.

## Setup and maintenance

- Install or update in 2 minutes from the release zip; `--doctor` checks every part; `--uninstall` removes everything.
- Release notes for every version are in [CHANGELOG.md](../CHANGELOG.md).
