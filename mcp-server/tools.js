"use strict";
/**
 * Tool catalogue for the Periscope MCP server.
 *
 * Definitions live on the MCP side (not in the extension) so tools/list always
 * answers, even before Chrome is running. The extension implements each tool in
 * extension/bg/tools.js; keep the two lists in sync (tests/unit checks this).
 * browser_profiles is the exception: the MCP server answers it itself.
 */

const tabId = { type: "number", description: "Tab to act on. Defaults to the tab Periscope is working in (the active tab if none)." };
const target = {
  ref: { type: "string", description: "Element ref from browser_snapshot or browser_find, e.g. \"e12\", or \"f2:e12\" for an element inside a frame. Preferred." },
  selector: { type: "string", description: "CSS selector, used when no ref is available. Looked up in the top page, then in each frame." },
  frame: { type: "string", description: "With a selector: the frame to look in, e.g. \"f2\" from browser_snapshot, or \"top\". Default: the top page, then each frame." },
};
const point = {
  x: { type: "number", description: "Viewport x in CSS pixels (only when no ref or selector)." },
  y: { type: "number", description: "Viewport y in CSS pixels (only when no ref or selector)." },
};

const TOOLS = [
  {
    name: "browser_status",
    description: "Check that the browser is connected. Reports the extension version, the tab Periscope is working in, and whether the user has paused browser control. Call this first if another tool fails.",
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnlyHint: true },
  },
  {
    name: "browser_profiles",
    description: "List the Chrome profiles that have Periscope connected, or pick the one this session works in. Each profile has its own tabs and logins. A session stays in one profile (the user's default at first) until you pick another here. Switch only when the user's task needs that profile.",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["list", "use"], description: "Default: list." },
        profile: { type: "string", description: "For action=use: the profile's id or name from the list." },
      },
    },
    annotations: { readOnlyHint: false, destructiveHint: false },
  },
  {
    name: "browser_tabs",
    description: "List, open, switch to, or close browser tabs. Opening or selecting a tab makes it the tab later calls act on. Tabs you work in join a tab group named after the assistant; if the user allows only those tabs, the list shows just the group, and new pages should be opened with action \"new\".",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["list", "new", "select", "close"], description: "Default: list." },
        tabId,
        url: { type: "string", description: "URL for action=new." },
      },
    },
    annotations: { readOnlyHint: false, destructiveHint: true },
  },
  {
    name: "browser_navigate",
    description: "Go to a URL in the working tab and wait until the page has settled (loaded, DOM quiet, its own requests done; at most 8 s). Also accepts \"back\", \"forward\" and \"reload\".",
    inputSchema: {
      type: "object",
      properties: { url: { type: "string" }, tabId },
      required: ["url"],
    },
    annotations: { readOnlyHint: false, destructiveHint: true },
  },
  {
    name: "browser_snapshot",
    description: "Accessibility-style outline of the page: roles, names, values and states, with a ref (e.g. e12) on every element you can act on. Frames (iframes, cross-origin too) are shown in place, and refs inside one start with its name (f2:e12). The best way to understand a page before clicking or typing. Refs stay valid until the page, or their frame, navigates. Like every read, it first waits (at most 5 s) for the page to settle, and says so if it had not.",
    inputSchema: {
      type: "object",
      properties: {
        tabId,
        filter: { type: "string", enum: ["interactive", "all"], description: "interactive = only things you can click or type into (smaller). Default: all." },
        maxChars: { type: "number", description: "Truncate the outline to this many characters. Default 20000." },
      },
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: "browser_get_text",
    description: "Readable text of the page as Markdown (headings, paragraphs, lists, tables, links), frames included in place. Secrets such as tokens and API keys are redacted.",
    inputSchema: {
      type: "object",
      properties: { tabId, maxChars: { type: "number", description: "Default 30000." } },
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: "browser_find",
    description: "Find elements whose visible text, label, placeholder or selector matches a query, in the page and in its frames. Returns refs you can pass to other tools, and where each one is in the viewport.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Text to look for (case-insensitive), or a CSS selector." },
        tabId,
        limit: { type: "number", description: "Default 20." },
      },
      required: ["query"],
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: "browser_click",
    description: "Click an element with a real mouse event, in the page or inside a frame. The user sees an animated cursor move to the target first. If something covers the target, the error names it and its close control. A click at x and y also gives keyboard focus to what is there, frames included.",
    inputSchema: {
      type: "object",
      properties: {
        ...target, ...point, tabId,
        button: { type: "string", enum: ["left", "right", "middle"], description: "Default left." },
        doubleClick: { type: "boolean" },
        modifiers: { type: "array", items: { type: "string", enum: ["Alt", "Control", "Meta", "Shift"] } },
        dismissOverlay: { type: "boolean", description: "If a popup or tour covers the target, close it with its own close control (or Escape) first, then click. Never used on consent or permission prompts." },
      },
    },
    annotations: { readOnlyHint: false, destructiveHint: true },
  },
  {
    name: "browser_type",
    description: "Type text into an input, textarea or editable element, in the page or inside a frame. Replaces existing text by default. Without ref or selector, the text goes to whatever has keyboard focus, as is: use that for web terminals and editors with no field to point at (click into them first, by x and y if needed); there a newline is sent as Enter, and submit presses Enter at the end.",
    inputSchema: {
      type: "object",
      properties: {
        ...target, tabId,
        text: { type: "string" },
        clear: { type: "boolean", description: "Replace existing text. Default true with a ref or selector, false without one." },
        submit: { type: "boolean", description: "Press Enter afterwards. Default false." },
      },
      required: ["text"],
    },
    annotations: { readOnlyHint: false, destructiveHint: true },
  },
  {
    name: "browser_fill_form",
    description: "Fill several fields in one call: text inputs, textareas, selects, checkboxes and radios.",
    inputSchema: {
      type: "object",
      properties: {
        tabId,
        fields: {
          type: "array",
          items: {
            type: "object",
            properties: {
              ref: { type: "string" },
              selector: { type: "string" },
              value: { description: "Text for inputs, option value or label for selects, true/false for checkboxes and radios." },
            },
            required: ["value"],
          },
        },
      },
      required: ["fields"],
    },
    annotations: { readOnlyHint: false, destructiveHint: true },
  },
  {
    name: "browser_select_option",
    description: "Choose one or more options in a <select> element, by value or visible label.",
    inputSchema: {
      type: "object",
      properties: { ...target, tabId, values: { type: "array", items: { type: "string" } } },
      required: ["values"],
    },
    annotations: { readOnlyHint: false, destructiveHint: true },
  },
  {
    name: "browser_press_key",
    description: "Press a key or shortcut in the working tab, e.g. \"Enter\", \"Escape\", \"Tab\", \"ArrowDown\", \"Control+A\", \"Meta+K\".",
    inputSchema: {
      type: "object",
      properties: { key: { type: "string" }, tabId },
      required: ["key"],
    },
    annotations: { readOnlyHint: false, destructiveHint: true },
  },
  {
    name: "browser_hover",
    description: "Move the mouse over an element to reveal menus or tooltips.",
    inputSchema: { type: "object", properties: { ...target, ...point, tabId } },
    annotations: { readOnlyHint: false, destructiveHint: false },
  },
  {
    name: "browser_drag",
    description: "Drag from one element to another with real mouse events.",
    inputSchema: {
      type: "object",
      properties: {
        fromRef: { type: "string" }, fromSelector: { type: "string" },
        toRef: { type: "string" }, toSelector: { type: "string" },
        tabId,
      },
    },
    annotations: { readOnlyHint: false, destructiveHint: true },
  },
  {
    name: "browser_scroll",
    description: "Scroll the page, or scroll an element into view when a ref or selector is given.",
    inputSchema: {
      type: "object",
      properties: {
        ...target, tabId,
        direction: { type: "string", enum: ["down", "up", "left", "right"], description: "Default down." },
        amount: { type: "number", description: "Pixels. Default: about one screen." },
      },
    },
    annotations: { readOnlyHint: false, destructiveHint: false },
  },
  {
    name: "browser_screenshot",
    description: "Screenshot of the working tab as an image. Use fullPage for the whole scrollable page, or ref/selector for one element.",
    inputSchema: {
      type: "object",
      properties: { ...target, tabId, fullPage: { type: "boolean" } },
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: "browser_wait_for",
    description: "Wait until text appears, text disappears or a selector matches, or just wait a number of milliseconds.",
    inputSchema: {
      type: "object",
      properties: {
        tabId,
        text: { type: "string" },
        textGone: { type: "string" },
        selector: { type: "string" },
        timeMs: { type: "number", description: "Plain wait, max 30000." },
        timeoutMs: { type: "number", description: "Give up after this long. Default 10000." },
      },
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: "browser_evaluate",
    description: "Run a JavaScript expression in the page and return the JSON result. Promises are awaited. Blocked if the user turned off script access in Periscope settings.",
    inputSchema: {
      type: "object",
      properties: { expression: { type: "string" }, tabId },
      required: ["expression"],
    },
    annotations: { readOnlyHint: false, destructiveHint: true },
  },
  {
    name: "browser_console",
    description: "Console messages and uncaught errors from the tab. Periscope records these from page load, so errors that happened before you asked are included.",
    inputSchema: {
      type: "object",
      properties: {
        tabId,
        level: { type: "string", enum: ["all", "error", "warn", "info", "log", "debug"], description: "Default all." },
        search: { type: "string" },
        limit: { type: "number", description: "Most recent N. Default 100." },
        clear: { type: "boolean", description: "Clear the buffer after reading." },
      },
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: "browser_network",
    description: "Network requests made by the tab: method, URL, status, type, duration. Recorded from page load without opening DevTools. Credentials are redacted.",
    inputSchema: {
      type: "object",
      properties: {
        tabId,
        filter: { type: "string", description: "Only URLs containing this text." },
        status: { type: "string", description: "\"failed\" for network errors and 4xx/5xx, or a prefix like \"4\", \"404\", \"5\"." },
        type: { type: "string", description: "Resource type, e.g. xmlhttprequest, script, main_frame, image, stylesheet." },
        limit: { type: "number", description: "Most recent N. Default 100." },
        clear: { type: "boolean" },
      },
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: "browser_network_request",
    description: "Full detail for one request from browser_network: request and response headers, and the response body when Periscope captured it. Credentials are redacted.",
    inputSchema: {
      type: "object",
      properties: { requestId: { type: "string" }, tabId, maxBodyChars: { type: "number", description: "Default 20000." } },
      required: ["requestId"],
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: "browser_resize",
    description: "Emulate a viewport size to check responsive layouts. Use preset \"reset\" to go back to the real window size.",
    inputSchema: {
      type: "object",
      properties: {
        tabId,
        preset: { type: "string", enum: ["mobile", "tablet", "desktop", "reset"] },
        width: { type: "number" },
        height: { type: "number" },
      },
    },
    annotations: { readOnlyHint: false, destructiveHint: false },
  },
  {
    name: "browser_handle_dialog",
    description: "Accept or dismiss a JavaScript alert, confirm or prompt dialog that is blocking the page.",
    inputSchema: {
      type: "object",
      properties: { tabId, accept: { type: "boolean", description: "Default true." }, promptText: { type: "string" } },
    },
    annotations: { readOnlyHint: false, destructiveHint: true },
  },
  {
    name: "browser_audit",
    description: "One-call health check of the page: layout overflow, clipped text, broken images, missing alt text, unlabeled buttons and fields, plus recent console errors and failed requests. Findings are measured in the live page, with refs.",
    inputSchema: { type: "object", properties: { tabId, limit: { type: "number", description: "Max page findings. Default 60." } } },
    annotations: { readOnlyHint: true },
  },
  {
    name: "browser_highlight",
    description: "Point at an element for the user: the cursor moves there and the element is outlined with an optional label. Use it to show the user where something is.",
    inputSchema: {
      type: "object",
      properties: { ...target, tabId, label: { type: "string" }, durationMs: { type: "number", description: "Default 4000." } },
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: "browser_watch",
    description: "Wait, for minutes if needed, until something changes: the URL, text or an element appearing or going away, a new tab, or the user clicking Done on a card (pass message). Use it instead of asking the user to type \"done\". Each call waits up to waitSec (default 45); if nothing changed it says \"Still waiting\" with a watch id: call again with {id} to keep waiting, nothing is missed in between. The watch ends after forMinutes.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "Keep waiting on this watch (from an earlier \"Still waiting\")." },
        urlChange: { type: "boolean", description: "Wake when the tab's URL changes." },
        urlIncludes: { type: "string", description: "Wake when the URL contains this." },
        text: { type: "string", description: "Wake when this text is visible (case-insensitive)." },
        textGone: { type: "string", description: "Wake when this text is no longer visible." },
        selector: { type: "string", description: "Wake when a visible element matches this CSS selector." },
        selectorGone: { type: "string", description: "Wake when no visible element matches it." },
        newTab: { type: "boolean", description: "Wake when a new tab opens." },
        message: { type: "string", description: "Show a card asking the user to do this; wake when they click Done." },
        waitSec: { type: "number", description: "How long this call waits, 1 to 50. Default 45." },
        forMinutes: { type: "number", description: "How long the watch lives, 1 to 240. Default 30." },
        cancel: { type: "boolean", description: "With id: stop that watch." },
        tabId,
      },
    },
    annotations: { readOnlyHint: false, destructiveHint: false },
  },
  {
    name: "browser_send_secret",
    description: "Hand a value shown on the page (an API token, a password field) straight to a local command the user set up in Periscope settings, without you seeing it. The user approves each time. Returns only whether it was delivered and its length. Off until the user adds a destination.",
    inputSchema: {
      type: "object",
      properties: {
        ...target,
        destination: { type: "string", description: "Name of a destination from the user's settings." },
        name: { type: "string", description: "Label for the value (e.g. PLIVO_AUTH_TOKEN), for destinations that take one." },
        revealRef: { type: "string", description: "Ref of a Show button to click before reading and again after." },
        tabId,
      },
      required: ["destination"],
    },
    annotations: { readOnlyHint: false, destructiveHint: true },
  },
  {
    name: "browser_upload_file",
    description: "Put a local file (a KYC document, say) on the page's file input, after the user approves it (on a site the user trusts for uploads in Periscope settings, without asking). The file must be inside a folder the user allowed in Periscope settings; off until they add one. Pass the ref of the file input or of its Choose file button.",
    inputSchema: {
      type: "object",
      properties: {
        ...target,
        path: { type: "string", description: "Full path of the file (or ~/...)." },
        tabId,
      },
      required: ["path"],
    },
    annotations: { readOnlyHint: false, destructiveHint: true },
  },
  {
    name: "browser_handoff",
    description: "Pause and ask the user to do something in the browser themselves (sign in, pass MFA or a CAPTCHA, choose a file, confirm a purchase). Shows a card on the page and waits until they click Continue. Returns their optional note. If the user turned off hand-off cards in Periscope settings, it returns an error at once and shows nothing; then ask the user in chat instead.",
    inputSchema: {
      type: "object",
      properties: {
        message: { type: "string", description: "What you need the user to do, in one or two sentences." },
        tabId,
        timeoutMs: { type: "number", description: "Default 300000 (5 minutes)." },
      },
      required: ["message"],
    },
    annotations: { readOnlyHint: false, destructiveHint: false },
  },
];

const TOOL_TIMEOUTS = {
  browser_upload_file: 120000, // the user's approval (up to 40 s) and reading up to 25 MB
  browser_send_secret: 90000, // the user's approval (up to 40 s) and the command (up to 12 s)
  browser_watch: 65000,
  browser_handoff: 610000,
  browser_wait_for: 45000,
  browser_navigate: 60000,
  browser_evaluate: 60000,
};

module.exports = { TOOLS, TOOL_TIMEOUTS };
