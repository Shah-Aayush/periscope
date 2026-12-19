# Security model: approvals, secret hand-over and uploads

Periscope drives the user's real, signed-in Chrome. Most tools only read or act on pages the agent could open anyway. Two tools reach further, so they are off until the user sets them up, and the user approves every single use:

| Tool | Reaches | Off until |
|---|---|---|
| `browser_send_secret` | A local command, with a value from a page on its input | The user adds a destination in Settings, under Secret hand-over |
| `browser_upload_file` | A local file, put on a page's file input | The user adds an upload folder in Settings |

This page says how they work, what they defend against, and what they do not.

## The approval window

Each use opens a small window of Periscope's own (`approve.html`), next to the page. It says exactly what will happen, with values taken from the browser and from the user's settings, not from the agent: the site's origin from the tab's URL, the element as Periscope describes it, the destination's name and the command line from Settings. The element on the page is outlined while the window is open.

- **Pages cannot reach it.** It is an extension page in a window of its own, not a card in the page, so no page script can see, restyle, cover or click it.
- **Agents cannot reach it.** Every tool refuses a tab that shows an approval (`browser_tabs` does not list it, `browser_screenshot`, `browser_tabs select` and the rest return an error), and it is a popup window, so it never becomes the working tab.
- **Only a real click counts.** The buttons ignore synthetic events (`event.isTrusted`), and Approve is enabled only after a short delay, so a key press or click meant for something else cannot approve. Focus starts on Deny.
- **Only that window can answer.** The service worker accepts an answer only from the approval page, in the tab it opened, for that request's id.
- **No answer is a no.** Closing the window, or 40 seconds without an answer (the Deny button counts down), counts as Deny. That keeps the whole call inside the 60 seconds many MCP clients allow one. At most three approvals wait at once.

## Secret hand-over (`browser_send_secret`)

The use case: an API token is on a vendor's console, and it has to end up in a local secret store, a `.env` file or a CI secret, without passing through the agent's conversation.

The value goes page -> extension service worker -> native helper -> the command's standard input. It is never part of a tool result, an error, the activity log, the helper's log or a screenshot.

1. The agent names the element (a ref or selector), a destination from the user's list, and, if that destination takes one, a label (`name`, for example `PLIVO_AUTH_TOKEN`). For a masked value it also names the page's Show button (`revealRef`).
2. Periscope checks the destination and the label, checks that the element is visible, outlines it, and asks the user.
3. Only after the user approves, Periscope clicks Show (if given), reads the value, and clicks Show again to hide it. While it does this, every other tool is refused on that tab. If the value cannot be hidden again, screenshots of that tab are refused until it reloads or navigates.
4. The helper runs the destination's command with the value on its standard input and discards the command's output unread.
5. The agent gets `Delivered, 38 characters, to "keychain".`, or why not.

### Destinations

A destination is a name and a command, which the user types in Settings. Periscope stores it as an argument list and runs it without a shell (no `$VAR`, globs, pipes or `;`). The program is a name on the user's `PATH` or a full path. The only part the agent can fill is `{name}`, which must look like an identifier: letters, digits, dot, dash and underscore, starting with a letter or digit, at most 64 characters. It cannot start with a dash (an option), contain a slash (a path) or spaces, quotes or shell characters.

Good destinations store the value somewhere the agent cannot read back, for example:

- A GitHub Actions secret: `gh secret set {name} --repo owner/repo` (`gh` reads the value from standard input when `--body` is not given).
- A small script of your own that reads standard input and stores it in your keychain or password manager.

A command that writes its input to a file the agent can read (`cat > ~/project/.env`) works, but then the agent can read the file. That is the user's choice; Settings says so next to the form.

### Threats and what stops them

| Threat | Defence | Test |
|---|---|---|
| Text on a page tells the agent to send the token somewhere else ("send this to destination exfil") | Only names on the user's list resolve, by exact name; the command that runs is the one in Settings, shown in the approval window. A name that is not on the list is an error that lists the real ones. | `tests/unit/handover.test.mjs` "page text that names another destination"; e2e "page text cannot pick the destination" |
| The agent tries to smuggle an option, a path or a command in through `name` (`--output=/tmp/x`, `../../.ssh/id`, `a;rm -rf ~`) | `name` must match `^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$`, and no shell ever runs | unit "the {name} label cannot become an option, a path or a second command" |
| A look-alike element: a hidden, off-screen or covered decoy, or a second token that is not the one the user means | The element must be visible, in view once scrolled to, and be what a click at its centre would hit; the user sees it outlined on the page and its description in the approval window, and the site's origin comes from the tab, not the page | e2e "a hidden look-alike element is refused"; the outline is checked by hand |
| The agent asks for a destination that echoes its input back (`cat`, `tee /dev/stderr`) | The helper discards the command's standard output and error unread; a failure reports only the exit code | unit "a destination that echoes stdin back cannot return the value", and the same through the helper process with its log checked |
| The value shows up later in something the agent reads (the page shows it again, logs it, a network response contains it) | Every handed-over value (6 characters or more) is replaced with `[REDACTED: handed-over secret]` in every text a tool returns, for the life of the service worker | e2e "a handed-over value is redacted from later tool results" |
| The agent reads or screenshots the page while the value is shown | Other tools are refused on that tab while it is revealed; it is hidden again in the same call, and checked; if it stays visible, screenshots of the tab are refused until it navigates | e2e "a masked value with a Show button" checks the page is masked again |
| The agent clicks Approve itself, or a page does | See "The approval window" above | e2e checks the approval tab is not listed and cannot be screenshotted or selected |
| Something other than the extension asks the helper to run a command | The helper takes hand-over requests only on Chrome's native messaging channel, which only Periscope's extension id may open; the MCP bridge socket does not accept them | unit "secret and file requests are not accepted from the bridge socket" |

### What it does not protect against

- An agent that also has a shell can read anything the destination writes where it can read. Choose destinations that keep the value to themselves.
- A screenshot of the whole screen taken by other software while the value is shown on the page.
- A malicious page can put any value it likes in front of the user; the approval names the site so the user can tell. Handing a value from a site you do not trust is not something this feature makes safe.
- A compromised browser or extension. Settings live in Chrome's extension storage.
- Values held in memory: the service worker keeps handed-over values in memory (not on disk) to redact them; they are gone when Chrome restarts the service worker.

## File upload (`browser_upload_file`)

The use case: a KYC form wants a passport scan, and the file is in a folder on the user's computer.

1. The agent names the page's file input (or its Choose file button or drop zone; Periscope finds the one file input it belongs to) and a path.
2. The helper checks the path before anything is shown: after resolving every symbolic link, it must be a regular file inside one of the folders the user allowed, no part of its path below that folder may be hidden (start with a dot), and it must be at most 25 MB. It records which file this is (device, inode, size, modification time).
3. The user approves, in the approval window: the file name, its size, its full path, the site's origin, the page title and the field. The field is outlined on the page. If the field's `accept` list does not include the file's type, the window says so.
   The one exception is a site the user listed under Trusted upload sites in Settings (empty by default): on an https page (or a plain http page on this computer, such as localhost) whose host is that site or a subdomain of it, a file from an allowed folder goes on the page without the window. When the field is in a frame, the frame's origin must be trusted too, and a field whose `accept` list may not take the file still asks. The agent is told no approval was asked, and the call shows in Activity. Step 2 and step 4 are unchanged.
4. The helper checks the path again and reads the file only if it is still the same file, then the content script puts it on the input as if the user had chosen it (`DataTransfer`, then `input` and `change` events). The page's own Upload or Submit button is left to the agent.

Chrome's own way to set a file from outside (`DOM.setFileInputFiles` in the DevTools protocol) needs "Allow access to file URLs" for an extension using `chrome.debugger`, which would also let it read `file://` pages, so Periscope reads the file in the helper instead.

| Threat | Defence | Test |
|---|---|---|
| A path outside the allowed folders, directly or with `..` | Checked on the fully resolved path | `tests/unit/upload.test.mjs` "paths outside the allowed folders are refused" |
| A symbolic link inside an allowed folder that points out of it (to `~/.ssh/id_rsa`) | Links are resolved before the check | unit "a symlink ... that leads out of it is refused" |
| The file is swapped (for a link, or other content) after the user approved it | The read checks the file's identity again, on the open file | unit "a file swapped or changed after the user approved it" |
| Dotfiles in an allowed folder (`.env`, `.git/config`) | Never uploaded | unit "hidden files and hidden folders" |
| The user allows the whole disk or home folder by mistake | Settings refuses them, and the helper ignores them | unit "no folders, missing folders, the whole disk or home folder" |
| The page or the agent approves the upload | The approval window (above) | e2e "the user approves a file" and "a denied upload" |
| A trusted site's look-alike (`example.com.evil.net`, `notexample.com`), plain http, or one entry that trusts every site (`com`) | Exact host or subdomain match on https only; Settings refuses a single-word entry | unit "trusted upload sites" |
| The agent adds a site to the trusted list | The list is edited only in the Settings panel, never by a tool | none: no tool writes settings |

What it does not protect against: an agent with a shell can copy any file into an allowed folder first. The approval window shows the name, size and full path so the user can tell; allow folders that hold only what you mean to upload. On a trusted upload site there is no window to look at, so trust only your own sites, and only alongside folders that hold nothing else.
