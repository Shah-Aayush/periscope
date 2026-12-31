/**
 * background.js: Periscope service worker entry point.
 *
 * Wiring only. The real work lives in:
 *   bg/native.js   connection to the native host (chat CLI + MCP bridge)
 *   bg/tools.js    every browser tool, shared by MCP clients and the side panel
 *   bg/capture.js  always-on console and network recording
 *   bg/cdp.js      real mouse/keyboard input and screenshots via chrome.debugger
 */

import * as native from "./bg/native.js";
import * as tools from "./bg/tools.js";
import * as capture from "./bg/capture.js";
import * as cdp from "./bg/cdp.js";
import * as approvals from "./bg/approvals.js";

// ── Side panel ───────────────────────────────────────────────────────────────

chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});

const panels = new Set(); // connected side panel ports

function broadcast(msg) {
  for (const p of panels) { try { p.postMessage(msg); } catch {} }
}

native.onNativeState((s) => broadcast({ type: "native_state", state: s }));
tools.configureHost({ request: native.hostRequest });

// ── Desktop notifications ────────────────────────────────────────────────────
// For things the user would otherwise miss: a task finished or waiting while
// they are in another window, or an agent that cannot see a minimized Chrome.

const notifyTargets = new Map(); // notification id -> { tabId, windowId }
const lastNotice = new Map(); // kind -> time, so one problem is not announced over and over

async function notify({ id, kind, title, message, tabId, windowId, button }) {
  if ((await tools.getSettings()).notify === false) return;
  if (kind) {
    if (Date.now() - (lastNotice.get(kind) ?? 0) < 120000) return;
    lastNotice.set(kind, Date.now());
  }
  const nid = id ?? `periscope-${Date.now()}`;
  notifyTargets.set(nid, { tabId, windowId });
  chrome.notifications.create(nid, {
    type: "basic", iconUrl: "icons/icon128.png", title, message, priority: 1,
    ...(button ? { buttons: [{ title: button }] } : {}),
  }, () => void chrome.runtime.lastError);
}

async function showTarget(nid) {
  const t = notifyTargets.get(nid);
  notifyTargets.delete(nid);
  chrome.notifications.clear(nid);
  if (!t) return;
  const tab = t.tabId != null ? await chrome.tabs.get(t.tabId).catch(() => null) : null;
  const windowId = tab?.windowId ?? t.windowId;
  if (tab) await chrome.tabs.update(tab.id, { active: true }).catch(() => {});
  if (windowId != null) {
    const w = await chrome.windows.get(windowId).catch(() => null);
    await chrome.windows.update(windowId, w?.state === "minimized" ? { state: "normal", focused: true } : { focused: true }).catch(() => {});
  }
}
chrome.notifications.onClicked.addListener(showTarget);
chrome.notifications.onButtonClicked.addListener((nid) => showTarget(nid));
chrome.notifications.onClosed.addListener((nid) => notifyTargets.delete(nid));

tools.onNotice(async (n) => {
  if (n.kind !== "minimized") return;
  const { agentShort } = await tools.getBrand();
  notify({ kind: "minimized", title: `${agentShort || "Your agent"} cannot see the page`, message: "Chrome is minimized, so it draws nothing and screenshots are not possible. Restore Chrome; it can stay behind your other windows.", windowId: n.windowId, tabId: n.tabId, button: "Show Chrome" });
});
tools.tasks.onChange((list) => broadcast({ type: "tasks", tasks: list }));
tools.onActivity((evt) => {
  broadcast({ type: "activity", evt });
  // Failures and slow calls go to the helper log, so a bug report has timings.
  const e = evt.entry;
  if (evt.kind === "end" && (!e.ok || e.ms > 5000)) native.log(`${e.source} ${e.name} ${e.ms}ms ${e.ok ? "ok" : "FAILED"}: ${e.summary}`);
});
capture.onCaptureEvent((kind, tabId, entry) => {
  if (!panels.size) return;
  if (kind === "console") broadcast({ type: "console_entry", tabId, entry });
  if (kind === "network") broadcast({ type: "network_entry", tabId, entry: slimNetwork(entry) });
  if (kind === "navigation") broadcast({ type: "navigation", tabId, url: entry.url });
});

function slimNetwork(e) {
  return { id: e.id, method: e.method, url: e.url, type: e.type, status: e.status, error: e.error, duration: e.duration, ts: e.ts, fromCache: e.fromCache };
}

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== "periscope-panel") return;
  // Only our own extension pages may open the panel port (content scripts
  // share the extension id but their sender URL is the web page's).
  if (port.sender?.id !== chrome.runtime.id || !port.sender?.url?.startsWith(chrome.runtime.getURL(""))) { port.disconnect(); return; }
  panels.add(port);
  port.onDisconnect.addListener(() => panels.delete(port));
  port.onMessage.addListener((msg) => handlePanelMessage(port, msg).catch((err) => {
    try { port.postMessage({ type: "error", id: msg.id, text: err.message }); } catch {}
  }));
});

const chats = new Map(); // panel chat id -> native request id

async function handlePanelMessage(port, msg) {
  const reply = (m) => { try { port.postMessage(m); } catch {} };
  switch (msg.type) {
    case "hello": {
      native.connect();
      reply({
        type: "state",
        native: native.nativeState(),
        paused: tools.isPaused(),
        settings: await tools.getSettings(),
        activity: tools.getActivity().slice(-60),
        tasks: await tools.tasks.list(),
        version: chrome.runtime.getManifest().version,
      });
      return;
    }
    case "chat": {
      const nid = native.askChat(msg.prompt, {
        onChunk: (text) => reply({ type: "chat_chunk", id: msg.id, text }),
        onStatus: (text) => reply({ type: "chat_status", id: msg.id, text }),
        onDone: () => { chats.delete(msg.id); reply({ type: "chat_done", id: msg.id }); },
        onError: (text) => { chats.delete(msg.id); reply({ type: "chat_error", id: msg.id, text }); },
      }, msg.session, msg.fullPrompt);
      chats.set(msg.id, nid);
      return;
    }
    case "chat_end":
      native.endChat(msg.session);
      return;
    case "chat_abort":
      native.abortChat(chats.get(msg.id));
      chats.delete(msg.id);
      return;
    case "check_chat":
      native.checkChat({
        onDone: (m) => reply({ type: "chat_check", ok: true, version: m.version }),
        onError: (text) => reply({ type: "chat_check", ok: false, error: text }),
      });
      return;
    case "tool": {
      const result = await tools.callTool(msg.name, msg.args ?? {}, "panel", { owner: msg.owner ?? null });
      reply({ type: "tool_result", id: msg.id, result });
      return;
    }
    case "notify":
      await notify({ title: String(msg.title ?? "").slice(0, 120), message: String(msg.message ?? "").slice(0, 300), tabId: msg.tabId ?? null, button: "Show" });
      return;
    case "task_update":
      // The panel sends the task's first request; its first words name the tab group.
      await tools.updateTask(msg.owner, { title: msg.title ?? (msg.task ? tools.tasks.shortTitle(msg.task) : undefined), status: msg.status, tabId: msg.tabId });
      return;
    case "task_release":
      await tools.releaseTask(msg.owner, msg.tabId ?? null);
      return;
    case "reconnect":
      native.reconnect();
      return;
    case "pause":
      await tools.setPaused(true);
      broadcast({ type: "paused", paused: true });
      return;
    case "resume":
      await tools.setPaused(false);
      broadcast({ type: "paused", paused: false });
      return;
    case "settings_set": {
      const settings = await tools.saveSettings(msg.patch ?? {});
      broadcast({ type: "settings", settings });
      if ("profileName" in (msg.patch ?? {})) native.sayHello();
      return;
    }
    case "make_default":
      native.makeDefault();
      return;
    case "get_logs": {
      reply({
        type: "logs", id: msg.id, tabId: msg.tabId,
        console: capture.getConsole(msg.tabId).slice(-300),
        network: capture.getNetwork(msg.tabId).slice(-300).map(slimNetwork),
      });
      return;
    }
    case "clear_logs":
      if (msg.which !== "network") capture.clearConsole(msg.tabId);
      if (msg.which !== "console") capture.clearNetwork(msg.tabId);
      return;
  }
}

// ── Messages from content scripts ────────────────────────────────────────────

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (sender.id !== chrome.runtime.id) return false;
  if (msg.type === "APPROVAL_GET" || msg.type === "APPROVAL_DECIDE") return approvals.handleMessage(msg, sender, sendResponse);
  if (msg.type === "SL_CONSOLE" && sender.tab) {
    for (const e of msg.entries ?? []) capture.addConsole(sender.tab.id, e);
    return false;
  }
  if (msg.type === "SL_CARD" && sender.tab && sender.frameId === 0) {
    tools.cardAnswered(sender.tab.id, msg.answer);
    return false;
  }
  if (msg.type === "SL_PAUSE" || msg.type === "SL_RESUME") {
    const p = msg.type === "SL_PAUSE";
    tools.setPaused(p).then(() => broadcast({ type: "paused", paused: p }));
    sendResponse({ ok: true });
    return false;
  }
  return false;
});

// Cancel on Chrome's "started debugging this browser" bar means stop: pause
// instead of quietly attaching again on the next tool call. Resume works as usual.
chrome.debugger.onDetach.addListener((_source, reason) => {
  if (reason !== "canceled_by_user" || tools.isPaused()) return;
  tools.setPaused(true).then(() => broadcast({ type: "paused", paused: true }));
});

// ── Context menus ────────────────────────────────────────────────────────────

chrome.runtime.onInstalled.addListener(async () => {
  const { assistant } = await tools.getBrand();
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({ id: "sl-ask-element", title: `Ask ${assistant} about this element`, contexts: ["page", "image", "link", "editable", "frame"] });
    chrome.contextMenus.create({ id: "sl-explain-selection", title: `Ask ${assistant} about "%s"`, contexts: ["selection"] });
  });
});

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  if (!tab?.id) return;
  // Opening the panel must happen synchronously inside the user gesture.
  chrome.sidePanel.open({ windowId: tab.windowId }).catch(() => {});
  let payload;
  if (info.menuItemId === "sl-explain-selection") {
    payload = { kind: "selection", text: info.selectionText, url: tab.url, title: tab.title };
  } else {
    const res = await chrome.tabs.sendMessage(tab.id, { type: "SL_INSPECT_TARGET" }, { frameId: info.frameId ?? 0 }).catch(() => null);
    payload = { kind: "element", element: res?.element ?? null, url: tab.url, title: tab.title };
  }
  // The panel may still be opening; stash the request for it to pick up.
  await chrome.storage.session.set({ slPendingAsk: { ...payload, ts: Date.now() } });
  broadcast({ type: "pending_ask" });
});

// ── Tab lifecycle ────────────────────────────────────────────────────────────

chrome.tabs.onRemoved.addListener((tabId) => {
  broadcast({ type: "tab_closed", tabId });
  capture.forgetTab(tabId);
  cdp.detach(tabId).catch(() => {});
});

chrome.tabs.onActivated.addListener(({ tabId, windowId }) => broadcast({ type: "active_tab", tabId, windowId }));
chrome.tabs.onUpdated.addListener((tabId, info, tab) => {
  if (info.status === "complete" || info.title) broadcast({ type: "tab_updated", tabId, title: tab.title, url: tab.url, status: tab.status });
});

// Handy from the service worker console (chrome://extensions > service worker):
//   await periscope.tools.callTool("browser_snapshot", {}, "panel")
globalThis.periscope = { tools, native, capture, cdp };

// ── Start ────────────────────────────────────────────────────────────────────
// Connect straight away so the MCP bridge is up without opening the panel.
// An open native port keeps this service worker alive (Chrome 105+).

native.connect();
chrome.runtime.onStartup.addListener(() => native.connect());
chrome.runtime.onInstalled.addListener(() => native.connect());
