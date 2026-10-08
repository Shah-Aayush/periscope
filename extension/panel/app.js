/**
 * panel/app.js: Periscope side panel.
 *
 * Talks to the service worker over one long-lived port ("periscope-panel"):
 * chat goes to the configured chat CLI through the native host, browser actions
 * go through the same tools MCP clients use, and console/network/activity
 * stream in live. Display names come from brand.json.
 */

import { icon } from "./icons.js";
import { renderMarkdown, escapeHtml as esc } from "./markdown.js";
import { runAgent, ACTING } from "./agent.js";
import { FOLLOW_UP_RULE, formatConversation, conversationSection } from "./conversation.js";
import * as memory from "./memory.js";
import * as history from "./history.js";

const $ = (s) => document.querySelector(s);
const $$ = (s) => [...document.querySelectorAll(s)];

// ── State ────────────────────────────────────────────────────────────────────

const state = {
  port: null,
  native: { connected: false },
  chat: { checked: false, ok: false, version: null, error: null },
  settings: {},
  // Display names, from brand.json and the helper; neutral until loaded.
  profile: { assistant: "Periscope", tagline: "", agent: "the agent", agentShort: "Agent", chatLabel: "the chat CLI", chatInstall: "" },
  paused: false,
  version: "",
  activity: new Map(), // id -> entry
  tab: null, // current active tab in this window
  windowId: null,
  view: "chat",
  mode: "ask",
  // key (see threadKey) -> { key, tabId (tab threads) or windowId (window threads), messages: [{ role, text, steps? }],
  //            el, busy: AbortController?, kind: "ask"|"act"?, confirm: resolver?,
  //            convoId (the chat history entry it is saved to), convoCreated, page: { title, url }?, histSig,
  //            queue: [{ text, mode, opts }], steer: string[], onSteer: fn? }
  // A run belongs to its conversation: other tabs stay free, and Stop only stops this one's run.
  // Messages sent while a run is going either steer it (Act) or wait in the queue.
  threads: new Map(),
  logs: { tabId: null, console: [], network: [] },
  consoleFilter: "all",
  networkFilter: "all",
};

const pending = new Map(); // rpc id -> { resolve, onChunk, onStatus }
let rpcSeq = 0;

// ── Port / RPC ───────────────────────────────────────────────────────────────

function connect() {
  const port = chrome.runtime.connect({ name: "periscope-panel" });
  state.port = port;
  port.onMessage.addListener(onMessage);
  port.onDisconnect.addListener(() => {
    state.port = null;
    for (const p of pending.values()) p.reject?.(new Error("Periscope restarted, try again"));
    pending.clear();
    setTimeout(connect, 400); // service worker restarted
  });
  port.postMessage({ type: "hello" });
}

function send(msg) {
  if (!state.port) connect();
  state.port.postMessage(msg);
}

function callTool(name, args = {}) {
  return new Promise((resolve, reject) => {
    const id = `t${++rpcSeq}`;
    pending.set(id, { resolve, reject });
    send({ type: "tool", id, name, args });
  });
}

function askChat(prompt, { signal, onChunk, onStatus, session } = {}) {
  return new Promise((resolve, reject) => {
    const id = `c${++rpcSeq}`;
    let text = "";
    pending.set(id, {
      onChunk: (t) => { text += t; onChunk?.(text, t); },
      onStatus,
      resolve: () => resolve(text),
      reject,
    });
    signal?.addEventListener("abort", () => {
      send({ type: "chat_abort", id });
      pending.delete(id);
      reject(new DOMException("Stopped", "AbortError"));
    }, { once: true });
    send({ type: "chat", id, prompt, session });
  });
}

function onMessage(msg) {
  switch (msg.type) {
    case "state":
      state.native = msg.native;
      applySettings(msg.settings);
      state.paused = msg.paused;
      state.version = msg.version;
      setProfile(msg.native);
      state.activity = new Map(msg.activity.map((e) => [e.id, e]));
      renderStatus(); renderBanners(); renderActivity(); renderSettings();
      if (!state.chat.checked) send({ type: "check_chat" });
      consumePendingAsk();
      return;
    case "native_state":
      state.native = msg.state;
      setProfile(msg.state);
      if (msg.state.connected && !state.chat.checked) send({ type: "check_chat" });
      renderStatus(); renderBanners(); renderSettings();
      return;
    case "chat_check":
      state.chat = { checked: true, ok: msg.ok, version: msg.version ?? null, error: msg.error ?? null };
      renderStatus(); renderBanners(); renderSettings();
      return;
    case "settings":
      applySettings(msg.settings); renderSettings(); return;
    case "paused":
      state.paused = msg.paused; renderStatus(); renderBanners(); renderActivity(); return;
    case "activity":
      onActivity(msg.evt); return;
    case "console_entry":
      if (msg.tabId === state.logs.tabId) { pushLog("console", msg.entry); }
      return;
    case "network_entry":
      if (msg.tabId === state.logs.tabId) { pushLog("network", msg.entry); }
      return;
    case "navigation":
    case "tab_updated":
      if (msg.tabId === state.tab?.id) refreshTab();
      return;
    case "active_tab":
      if (msg.windowId === state.windowId) refreshTab();
      return;
    case "tab_closed":
      dropThread(msg.tabId); return;
    case "pending_ask":
      consumePendingAsk(); return;
    case "tool_result": {
      const p = pending.get(msg.id); pending.delete(msg.id); p?.resolve(msg.result); return;
    }
    case "chat_chunk": pending.get(msg.id)?.onChunk?.(msg.text); return;
    case "chat_status": pending.get(msg.id)?.onStatus?.(msg.text); return;
    case "chat_done": { const p = pending.get(msg.id); pending.delete(msg.id); p?.resolve(); return; }
    case "chat_error": { const p = pending.get(msg.id); pending.delete(msg.id); p?.reject(new Error(msg.text)); return; }
    case "logs":
      if (msg.tabId === state.logs.tabId) {
        state.logs.console = msg.console; state.logs.network = msg.network;
        renderConsole(); renderNetwork(); renderCounts();
      }
      return;
  }
}

// ── Profile names ────────────────────────────────────────────────────────────

const cap = (t) => String(t).charAt(0).toUpperCase() + String(t).slice(1);

// Names come from brand.json (shipped with the extension); the chat CLI's name
// comes from the helper, which knows what is installed.
async function loadBrand() {
  try {
    const b = await (await fetch(chrome.runtime.getURL("brand.json"))).json();
    Object.assign(state.profile, { assistant: b.assistant, tagline: b.tagline ?? "", agent: b.agent, agentShort: b.agentShort ?? b.agent });
    state.credit = b.credit ?? null;
    state.repo = b.repo ?? "";
  } catch {}
  applyNames();
}

function setProfile(native) {
  const chat = native?.host?.chat;
  if (chat !== undefined) {
    state.profile.chatLabel = chat?.label ?? "a chat CLI";
    state.profile.chatInstall = chat?.install ?? "";
  }
  applyNames();
}

function applyNames() {
  const P = state.profile;
  const fill = (t) => t.replace(/\{assistant\}/g, P.assistant).replace(/\{agentCap\}/g, cap(P.agent)).replace(/\{agent\}/g, P.agent).replace(/\{chat\}/g, P.chatLabel);
  for (const el of $$("[data-t]")) el.textContent = fill(el.dataset.t);
  for (const el of $$("[data-t-title]")) el.title = fill(el.dataset.tTitle);
  $("#brand-for").textContent = P.tagline;
  setMode(state.mode);
  if (state.tab) renderWelcomeIfEmpty();
}

// ── Icons ────────────────────────────────────────────────────────────────────

function hydrateIcons(root = document) {
  for (const el of root.querySelectorAll("[data-icon]")) {
    if (el.dataset.iconDone) continue;
    el.insertAdjacentHTML("afterbegin", icon(el.dataset.icon, 16));
    el.dataset.iconDone = "1";
  }
}

// ── Current tab ──────────────────────────────────────────────────────────────

async function refreshTab() {
  const [tab] = await chrome.tabs.query({ active: true, windowId: state.windowId });
  state.tab = tab ?? null;
  const title = tab?.title || tab?.url || "No page";
  $("#context-title").textContent = title;
  $("#context").title = tab?.url ?? "";
  const iconEl = $("#context-icon");
  if (tab?.favIconUrl && /^https?:|^data:/.test(tab.favIconUrl)) iconEl.src = tab.favIconUrl; else iconEl.removeAttribute("src");
  if (tab && tab.id !== state.logs.tabId) {
    state.logs = { tabId: tab.id, console: [], network: [] };
    send({ type: "get_logs", tabId: tab.id });
  }
  const th = cur();
  if (tab) th.page = { title: tab.title ?? "", url: tab.url ?? "" };
  showThread(th);
}

// ── Conversations: one per tab, or one per window (setting) ──────────────────

/** Key of the conversation on screen: the tab's id, or "w<windowId>" when the window shares one. */
function threadKey() { return state.settings.chatScope === "window" ? `w${state.windowId}` : (state.tab?.id ?? 0); }

function applySettings(settings) {
  const was = threadKey();
  const kept = state.settings.keepHistory !== false;
  state.settings = settings;
  if (threadKey() !== was) showThread(cur()); // applies to the next messages; nothing is moved
  if (!kept && settings.keepHistory !== false) scheduleHistory(); // turned back on: save what is on screen
}

function thread(key) {
  let th = state.threads.get(key);
  if (!th) {
    const win = typeof key === "string";
    const el = document.createElement("div");
    el.className = "thread";
    el.dataset.key = key;
    el.hidden = true;
    $("#messages").appendChild(el);
    th = { key, tabId: win ? null : key, windowId: win ? Number(key.slice(1)) : null, messages: [], el, busy: null, kind: null, queue: [], steer: [], convoId: null, convoCreated: null, page: null, histSig: null };
    state.threads.set(key, th);
  }
  return th;
}

function cur() { return thread(threadKey()); }

function threadOf(node) {
  const el = node.closest(".thread");
  return [...state.threads.values()].find((t) => t.el === el) ?? cur();
}

/** The tab a conversation works on now: its own tab, or the active tab of its window. */
async function threadTab(th) {
  if (th.windowId == null) return th.tabId === state.tab?.id ? state.tab : await chrome.tabs.get(th.tabId).catch(() => null);
  const [active] = await chrome.tabs.query({ active: true, windowId: th.windowId }).catch(() => []);
  return active ?? null;
}

function showThread(th) {
  for (const t of state.threads.values()) t.el.hidden = t !== th;
  renderComposer();
  renderWelcomeIfEmpty(th);
  scrollDown();
}

// A task that moves into a tab it opened keeps its conversation there, so the
// panel shows its progress when Chrome switches to that tab. Existing
// conversations in that tab are never replaced.
function linkThread(tabId, th) {
  if (th.windowId != null) return; // a window's conversation is already shown in every tab
  const existing = state.threads.get(tabId);
  if (existing === th || existing?.messages.length) return;
  existing?.el.remove();
  state.threads.set(tabId, th);
  if (state.tab?.id === tabId) showThread(th);
}

function dropThread(tabId) {
  const th = state.threads.get(tabId);
  if (!th) return;
  flushHistory(); // the last answer may not be saved yet
  state.threads.delete(tabId);
  // Still shown in another tab (see linkThread): keep it, and its run, going.
  if (![...state.threads.values()].includes(th)) {
    th.busy?.abort(); // the tab closed
    endChatSession(th);
    th.el.remove();
  }
  persist();
}

// ── Status & banners ─────────────────────────────────────────────────────────

function runningActivity() { return [...state.activity.values()].filter((e) => e.ok === null); }

function renderStatus() {
  const el = $("#status");
  let s = "busy", t = "Connecting";
  if (!state.native.connected && state.native.error) { s = "error"; t = "Setup needed"; }
  else if (state.paused) { s = "warn"; t = "Paused"; }
  else if (state.native.connected && runningActivity().some((e) => e.source === "ide")) { s = "busy"; t = `${cap(state.profile.agentShort)} working`; }
  else if ([...state.threads.values()].some((th) => th.busy)) { s = "busy"; t = "Working"; }
  else if (state.native.connected && state.chat.checked && !state.chat.ok) { s = "warn"; t = "Chat unavailable"; }
  else if (state.native.connected) { s = "ok"; t = "Ready"; }
  el.dataset.state = s;
  $("#status-text").textContent = t;
  el.title = state.native.connected ? `Helper ${state.native.host?.hostVersion ?? ""} connected. Click for details.` : "Click for details";
}

function notif(kind, title, bodyHtml, actionsHtml = "") {
  const ic = { error: "error", warning: "warning", info: "info", success: "success" }[kind];
  return `<div class="notif ${kind}" role="${kind === "error" ? "alert" : "status"}">${icon(ic, 16)}<div class="notif-body"><div class="notif-title">${title}</div>${bodyHtml}${actionsHtml ? `<div class="notif-actions">${actionsHtml}</div>` : ""}</div></div>`;
}

function renderBanners() {
  const out = [];
  if (!state.native.connected && state.native.error) {
    const notInstalled = /not found|native messaging host/i.test(state.native.error);
    out.push(notif("error", notInstalled ? "One more step: install the helper" : "Can't reach the Periscope helper",
      `<p>${notInstalled ? "Periscope needs a small helper on your computer. In a terminal, from the Periscope folder, run:" : esc(state.native.error)}</p>
       ${notInstalled ? `<div class="cmd"><span>node scripts/setup.mjs</span><button type="button" class="btn-ghost sm" data-copy-text="node scripts/setup.mjs">Copy</button></div>` : ""}`,
      `<button type="button" class="btn-secondary sm" data-action="reconnect">Reconnect</button>`));
  } else if (state.native.connected && state.chat.checked && !state.chat.ok) {
    out.push(notif("warning", `${esc(cap(state.profile.chatLabel))} not found`,
      `<p>Chat in this panel needs ${esc(state.profile.chatLabel)}. ${state.profile.chatInstall ? esc(state.profile.chatInstall) : "Install a supported chat CLI and run setup again."} Browser control from ${esc(state.profile.agent)} works without it.</p>`,
      `<button type="button" class="btn-ghost sm" data-action="check-chat">Check again</button>`));
  }
  if (state.paused) {
    out.push(notif("warning", `${esc(state.profile.assistant)} is paused`, "<p>Nothing can click, type or read pages until you resume.</p>",
      `<button type="button" class="btn-secondary sm" data-action="resume">Resume</button>`));
  }
  $("#banners").innerHTML = out.join("");
}

// ── Tabs ─────────────────────────────────────────────────────────────────────

function showView(view) {
  state.view = view;
  for (const t of $$(".tab")) {
    const on = t.dataset.view === view;
    t.setAttribute("aria-selected", on); t.tabIndex = on ? 0 : -1;
  }
  for (const v of $$(".view")) v.hidden = v.id !== `view-${view}`;
  if (view === "activity") { seenActivity = state.activity.size; renderCounts(); }
  if (view === "chat") $("#input").focus();
}

$(".tabs").addEventListener("click", (e) => { const t = e.target.closest(".tab"); if (t) showView(t.dataset.view); });
$(".tabs").addEventListener("keydown", (e) => {
  if (!["ArrowLeft", "ArrowRight"].includes(e.key)) return;
  const tabs = $$(".tab");
  const i = tabs.findIndex((t) => t.dataset.view === state.view);
  const next = tabs[(i + (e.key === "ArrowRight" ? 1 : tabs.length - 1)) % tabs.length];
  showView(next.dataset.view); next.focus();
});

// ── Chat ─────────────────────────────────────────────────────────────────────

const AVATAR = "icons/mark.svg";

const SUGGESTIONS = [
  { icon: "document", title: "Summarize this page", sub: "Key points in a few lines", prompt: "Summarize this page in 5 bullet points.", mode: "ask" },
  { icon: "debug", title: "What's broken here?", sub: "Errors, failed calls, layout bugs", prompt: "Check this page for problems: console errors, failed network requests and visible layout or accessibility issues. Explain each one and how to fix it.", mode: "ask", audit: true },
  { icon: "edit", title: "Fill this form", sub: "With realistic test data", prompt: "Fill in the form on this page with realistic test data. Do not submit it.", mode: "act" },
  { icon: "flow", title: "Test the main flow", sub: "Click through and report", prompt: "Try the main user flow on this page like a tester would, then report what worked and what did not.", mode: "act" },
];

function renderWelcomeIfEmpty(th = cur()) {
  if (th.messages.length) return;
  const onPage = state.tab && /^https?:|^file:/.test(state.tab.url ?? "");
  th.el.innerHTML = `<div class="welcome">
    <div class="welcome-hero"><img src="${AVATAR}" alt=""><div><h1>Hi, I'm ${esc(state.profile.assistant)}.</h1></div></div>
    <p>${onPage ? "I can read this page, answer questions about it, and do things in it for you." : "Open any web page and I can read it, answer questions, and do things in it for you."}
    <strong>Ask</strong> to get answers. <strong>Act</strong> to let me click and type, with a visible cursor.</p>
    <div class="tiles">${SUGGESTIONS.map((s, i) => `<button type="button" class="tile" data-suggest="${i}">${icon(s.icon, 20)}<strong>${s.title}</strong><span>${s.sub}</span><span class="tag ${s.mode === "act" ? "purple" : "blue"}">${s.mode === "act" ? "Act" : "Ask"}</span></button>`).join("")}</div>
  </div>`;
}

$("#messages").addEventListener("click", async (e) => {
  const tile = e.target.closest("[data-suggest]");
  if (tile) { const s = SUGGESTIONS[+tile.dataset.suggest]; setMode(s.mode); submit(s.prompt, { audit: s.audit }); return; }
  const copy = e.target.closest("[data-copy]");
  if (copy) { const code = copy.parentElement.querySelector("code").textContent; await navigator.clipboard.writeText(code); flash(copy, "Copied"); return; }
  const copyMsg = e.target.closest("[data-copy-msg]");
  if (copyMsg) { const m = threadOf(copyMsg).messages[+copyMsg.dataset.copyMsg]; await navigator.clipboard.writeText(m?.text ?? ""); flash(copyMsg, "Copied"); return; }
  const retry = e.target.closest("[data-retry]");
  if (retry) {
    const th = threadOf(retry);
    const last = [...th.messages].reverse().find((m) => m.role === "user");
    if (last) { th.messages.pop(); th.el.lastElementChild?.remove(); submit(last.text, { resend: true }); }
    return;
  }
  const confirmBtn = e.target.closest("[data-confirm]");
  if (confirmBtn) { const th = threadOf(confirmBtn); th.confirm?.(confirmBtn.dataset.confirm === "yes"); th.confirm = null; confirmBtn.closest(".confirm").remove(); }
});

function flash(btn, text) { const old = btn.textContent; btn.textContent = text; setTimeout(() => { btn.textContent = old; }, 1200); }

function setMode(mode) {
  state.mode = mode;
  for (const b of $$(".switcher [data-mode]")) b.setAttribute("aria-checked", b.dataset.mode === mode);
  $("#input").placeholder = mode === "act" ? `Tell ${state.profile.assistant} what to do on this page` : "Ask about this page";
  renderComposer();
}
$$(".switcher [data-mode]").forEach((b) => b.addEventListener("click", () => setMode(b.dataset.mode)));

function addMessage(m, th = cur()) {
  if (!th.messages.length) th.el.innerHTML = "";
  if (!th.convoId) { th.convoId = newConvoId(); th.convoCreated = Date.now(); }
  th.messages.push(m);
  const idx = th.messages.length - 1;
  const el = document.createElement("div");
  el.className = `msg ${m.role}`;
  el.dataset.idx = idx;
  if (m.role === "user") el.textContent = m.text;
  else el.innerHTML = `<div class="who"><img src="${AVATAR}" alt="">${esc(state.profile.assistant)}</div><div class="body"></div><div class="actions"><button type="button" data-copy-msg="${idx}">${icon("copy", 12)}Copy</button></div>`;
  th.el.appendChild(el);
  scrollDown();
  persist();
  return el;
}

function scrollDown() { const m = $("#messages"); m.scrollTop = m.scrollHeight; }

/** Let the helper close the CLI session behind this conversation. */
function endChatSession(th) {
  for (const key of [th.chatKey, th.actKey]) if (key) send({ type: "chat_end", session: key });
  th.chatKey = null;
  th.actKey = null;
}

function setBusy(th, controller, kind = null) {
  th.busy = controller;
  th.kind = controller ? kind : null;
  if (th === cur()) renderComposer();
  renderStatus();
}

// Send, Steer or Queue, plus Stop and the queue, for the conversation on screen.
function renderComposer() {
  const th = cur();
  const busy = !!th.busy;
  const steering = busy && th.kind === "act" && state.mode === "act";
  const label = !busy ? "Send" : steering ? "Steer" : "Queue";
  $("#send").setAttribute("aria-label", label);
  $("#send").title = label;
  $("#stop").hidden = !busy;
  const who = state.profile.assistant;
  $("#hint").textContent = !busy ? "Enter to send" : steering ? "Enter to steer, Alt+Enter to queue" : "Enter to queue";
  $("#hint").title = !busy ? "Shift+Enter for a new line"
    : steering ? `Enter sends it to ${who} now; ${who} reads it before its next step. Alt+Enter keeps it for after this task.`
    : "It runs when the current answer finishes.";
  renderQueue(th);
}

function renderQueue(th = cur()) {
  if (th !== cur()) return;
  const ol = $("#queue");
  ol.hidden = !th.queue.length;
  ol.innerHTML = th.queue.map((q, i) => `<li><span class="tag ${q.mode === "act" ? "purple" : "blue"}">${q.mode === "act" ? "Act" : "Ask"}</span><span class="q-text" title="${esc(q.text)}">${esc(q.text)}</span><button type="button" class="btn-ghost sm" data-q-now="${i}">Send now</button><button type="button" class="icon-btn sm" data-q-drop="${i}" aria-label="Remove from queue" title="Remove">${icon("close", 16)}</button></li>`).join("");
}

$("#queue").addEventListener("click", (e) => {
  const th = cur();
  const drop = e.target.closest("[data-q-drop]");
  const now = e.target.closest("[data-q-now]");
  if (drop) { th.queue.splice(Number(drop.dataset.qDrop), 1); renderQueue(th); return; }
  if (!now) return;
  const [item] = th.queue.splice(Number(now.dataset.qNow), 1);
  if (!item) return;
  th.queue.unshift(item);
  renderQueue(th);
  if (th.busy) { th.skipToQueue = true; th.busy.abort(); } else drain(th);
});

$("#stop").addEventListener("click", () => cur().busy?.abort());

/** Run the conversation's next queued message, if it is free. */
function drain(th) {
  if (th.busy || !th.queue.length || !state.threads.has(th.key)) return;
  const item = th.queue.shift();
  renderQueue(th);
  start(th, item.text, item.mode, item.opts);
}

function start(th, text, mode, opts = {}) {
  addMessage({ role: "user", text }, th);
  return mode === "act" ? runAct(text, th) : runAsk(text, opts, th);
}

// After a run: carry on with the queue, unless the user pressed Stop.
function finishRun(th, controller) {
  setBusy(th, null);
  if (!controller.signal.aborted || th.skipToQueue) { th.skipToQueue = false; drain(th); }
}

const newConvoId = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;

// Conversations survive closing and reopening the panel (session storage, open
// tabs only) and are also kept in chat history (local storage, see history.js).
function persist() {
  const all = {};
  for (const th of [...new Set(state.threads.values())].slice(-20)) {
    if (th.messages.length) all[th.key] = { id: th.convoId, created: th.convoCreated, messages: th.messages.slice(-40).map((m) => ({ role: m.role, text: m.text, steps: m.steps })) };
  }
  chrome.storage.session.set({ periscopeThreads: all }).catch(() => {});
  scheduleHistory();
}

let historyTimer = null;
// Streaming changes the reply often; write to history once things settle.
function scheduleHistory() {
  if (!historyTimer) historyTimer = setTimeout(flushHistory, 500);
}

/** Save every conversation that changed since it was last saved. */
function flushHistory() {
  clearTimeout(historyTimer);
  historyTimer = null;
  if (state.settings.keepHistory === false) return;
  const entries = [];
  for (const th of new Set(state.threads.values())) {
    if (!th.messages.length || !th.convoId) continue;
    const entry = history.toEntry(th, th.page);
    const sig = JSON.stringify(entry.messages);
    if (sig === th.histSig) continue;
    th.histSig = sig;
    entries.push(entry);
  }
  if (entries.length) history.save(...entries).catch(() => {});
}
addEventListener("pagehide", flushHistory);

async function restore() {
  const r = await chrome.storage.session.get("periscopeThreads").catch(() => ({}));
  const open = new Set((await chrome.tabs.query({})).map((t) => t.id));
  const windows = new Set((await chrome.windows.getAll()).map((w) => w.id));
  for (const [k, saved] of Object.entries(r.periscopeThreads ?? {})) {
    const msgs = Array.isArray(saved) ? saved : (saved?.messages ?? []);
    const key = k.startsWith("w") ? k : Number(k);
    if (!(typeof key === "string" ? windows.has(Number(k.slice(1))) : open.has(key))) continue;
    const th = thread(key);
    if (!Array.isArray(saved) && saved.id) { th.convoId = saved.id; th.convoCreated = saved.created ?? null; } // keep writing to the same history entry
    for (const m of msgs) {
      const el = addMessage({ ...m }, th);
      if (m.role === "assistant") renderReplyBody(el, m);
    }
  }
}

function renderReplyBody(el, m) {
  const body = el.querySelector(".body");
  const steps = m.steps?.length ? `<ol class="steps">${m.steps.map(stepHtml).join("")}</ol>` : "";
  body.innerHTML = steps + renderMarkdown(m.text ?? "");
}

function stepHtml(s) {
  return `<li class="step ${s.status}"><div class="step-title">${esc(s.title)}</div>${s.why ? `<div class="step-why">${esc(s.why)}</div>` : ""}${s.result && s.status === "fail" ? `<div class="step-result">${esc(s.result)}</div>` : ""}</li>`;
}

const input = $("#input");
input.addEventListener("input", autosize);
input.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); submit(input.value, { queue: e.altKey }); }
});
$("#send").addEventListener("click", () => submit(input.value));
function autosize() {
  input.style.height = "auto";
  input.style.height = `${Math.min(input.scrollHeight, 180)}px`;
  input.style.overflowY = input.scrollHeight > 180 ? "auto" : "hidden";
}

$("#new-chat").addEventListener("click", () => {
  const th = cur();
  th.queue = [];
  endChatSession(th); // a new chat starts a new CLI session
  th.busy?.abort();
  renderQueue(th);
  flushHistory(); // the chat that ends here stays in history
  th.messages = [];
  th.convoId = th.convoCreated = th.histSig = null;
  th.el.innerHTML = "";
  persist();
  renderWelcomeIfEmpty(th);
  showView("chat");
});

async function submit(text, { queue = false, ...opts } = {}) {
  text = String(text ?? "").trim();
  if (!text) return;
  const th = cur();
  input.value = ""; autosize();
  showView("chat");
  if (th.busy) {
    // Steer the running task, or wait for it to finish.
    if (!queue && th.kind === "act" && state.mode === "act" && th.onSteer) th.onSteer(text);
    else { th.queue.push({ text, mode: state.mode, opts }); renderQueue(th); }
    return;
  }
  return start(th, text, state.mode, opts);
}

const textOf = (r) => (r?.content ?? []).filter((c) => c.type === "text").map((c) => c.text).join("\n");

// tab and logs are captured when the question is asked, so switching tabs
// while the page is read does not mix in another page.
async function pageContext(tab, logs, { audit = false } = {}) {
  const tabId = tab?.id;
  if (tabId == null) return "No page is open.";
  const parts = [];
  const page = await callTool("browser_get_text", { tabId, maxChars: 15000 });
  parts.push(page.isError ? `PAGE: ${tab.title} ${tab.url}\n(Could not read the page: ${textOf(page)})` : `PAGE CONTENT (Markdown):\n${textOf(page)}`);
  if (audit) {
    const a = await callTool("browser_audit", { tabId });
    if (!a.isError) parts.push(`PAGE AUDIT (measured in the live page):\n${textOf(a)}`);
  } else {
    const errs = logs.console.filter((e) => e.level === "error").slice(-8);
    if (errs.length) parts.push(`CONSOLE ERRORS ON THIS PAGE:\n${errs.map((e) => `- ${e.text.split("\n")[0].slice(0, 300)}`).join("\n")}`);
    const failed = logs.network.filter((e) => e.error || e.status >= 400).slice(-8);
    if (failed.length) parts.push(`FAILED REQUESTS:\n${failed.map((e) => `- ${e.error ?? e.status} ${e.method} ${e.url.slice(0, 200)}`).join("\n")}`);
  }
  return parts.join("\n\n");
}

/** Earlier turns of this conversation (everything before the current question and reply). */
function conversationSoFar(th) {
  return formatConversation(th.messages.slice(0, -2));
}

async function runAsk(text, { audit = false, extraContext = "" } = {}, th = cur()) {
  // The answer stays in this conversation, even if the user switches tabs.
  const controller = new AbortController();
  setBusy(th, controller, "ask");
  const tab = await threadTab(th);
  const logs = state.logs.tabId === tab?.id ? state.logs : { console: [], network: [] };
  const m = { role: "assistant", text: "" };
  const el = addMessage(m, th);
  const body = el.querySelector(".body");
  body.innerHTML = `<span class="thinking"><span class="loader"></span><span>Reading the page</span></span>`;
  try {
    const ctx = await pageContext(tab, logs, { audit });
    if (controller.signal.aborted) throw new DOMException("Stopped", "AbortError");
    body.querySelector(".thinking span:last-child").textContent = `${state.profile.assistant} is thinking`;
    const history = conversationSoFar(th);
    const facts = await memory.load();
    // Reading the page waited for it to load; take the title and address now, not from before.
    const page = (tab && (await chrome.tabs.get(tab.id).catch(() => null))) ?? tab;
    const prompt = [
      `You are ${state.profile.assistant === "Periscope" ? "an AI assistant" : state.profile.assistant}, helping the user in the Periscope side panel of their Chrome browser.`,
      "Answer from the page context below. Be concise and direct, use Markdown, and quote the page when it helps.",
      "If the answer is not on the page, say so and answer from general knowledge if you can.",
      FOLLOW_UP_RULE,
      memory.REMEMBER_RULE,
      `The page is "${page?.title ?? ""}" at ${page?.url ?? ""}.`,
      "",
      ctx,
      extraContext ? `\n${extraContext}` : "",
      conversationSection(history, facts),
      `\nUser: ${text}`,
      "Assistant:",
    ].join("\n");
    let rendered = 0;
    th.chatKey ??= `ask-${th.key}-${Date.now()}`;
    await askChat(prompt, {
      session: th.chatKey,
      signal: controller.signal,
      onChunk: (full) => {
        m.text = full;
        const now = performance.now();
        if (now - rendered > 50) { rendered = now; body.innerHTML = renderMarkdown(memory.takeRemember(full).text); scrollDown(); }
      },
      onStatus: (s) => { const t = body.querySelector(".thinking span:last-child"); if (t) t.textContent = s; },
    });
    const { text: shown, facts: kept } = memory.takeRemember(m.text);
    if (kept.length) {
      let saved = 0;
      for (const fact of kept) if (await memory.add(fact)) saved++;
      m.text = [shown, saved ? "_Saved to memory_" : "_Not saved to memory_"].filter(Boolean).join("\n\n");
    }
    body.innerHTML = renderMarkdown(m.text || "_(no reply)_");
  } catch (err) {
    if (err.name === "AbortError") { body.innerHTML = renderMarkdown(`${m.text}\n\n_Stopped._`); }
    else { el.classList.add("error-msg"); body.innerHTML = `${renderMarkdown(err.message)}<button type="button" class="btn-ghost sm" data-retry>Try again</button>`; m.text = `Error: ${err.message}`; }
  } finally {
    finishRun(th, controller);
    persist();
    scrollDown();
  }
}

async function runAct(task, th = cur()) {
  const controller = new AbortController();
  // One CLI session for Act in this conversation, kept across tasks so follow-ups
  // remember what was read and done ("New chat" starts a fresh one).
  th.actKey ??= `act-${th.key}-${Date.now()}`;
  const actKey = th.actKey;
  setBusy(th, controller, "act");
  const m = { role: "assistant", text: "", steps: [] };
  const el = addMessage(m, th);
  const body = el.querySelector(".body");
  const tabId = (await threadTab(th))?.id ?? null; // where the task starts
  let agentTab = tabId;
  let extra = ""; // the thinking line or the confirm card under the steps
  const render = (x) => {
    if (x !== undefined) extra = x;
    body.innerHTML = `<ol class="steps">${m.steps.map(stepHtml).join("")}</ol>${extra}${m.text ? renderMarkdown(m.text) : ""}`;
    scrollDown();
  };
  // Steering: what the user sends while this runs is shown as a step and read
  // by the agent before its next decision.
  const who = state.profile.assistant;
  const pendingNotes = [];
  th.steer = [];
  th.onSteer = (text) => {
    const note = { status: "steer", title: `You: ${text}`, why: `${who} reads this before its next step` };
    m.steps.push(note);
    pendingNotes.push(note);
    th.steer.push(text);
    render();
    persist();
  };
  const takeSteer = () => {
    const texts = th.steer.splice(0);
    for (const note of pendingNotes.splice(0, texts.length)) note.why = `${who} read this`;
    if (texts.length) render();
    return texts;
  };
  // Every call goes to the tab the agent is working in, unless it names another
  // tab. That tab changes when it opens or selects one, or when one of its clicks
  // opens a page in a new tab.
  const toolFor = async (name, args) => {
    const a = { ...args };
    const tabsCall = name === "browser_tabs";
    if (tabsCall && a.action === "close" && a.tabId == null) return { content: [{ type: "text", text: "Pass tabId to close a tab. Call browser_tabs with action \"list\" to see the ids." }], isError: true };
    if (agentTab != null && !tabsCall && a.tabId == null) a.tabId = agentTab;
    const r = await callTool(name, a);
    if (r.isError) return r;
    if (tabsCall && a.action === "new") { const id = textOf(r).match(/\[(\d+)\]/); if (id) { agentTab = Number(id[1]); linkThread(agentTab, th); } }
    if (tabsCall && a.action === "select" && a.tabId != null) agentTab = Number(a.tabId);
    if (tabsCall && a.action === "close" && Number(a.tabId) === agentTab) agentTab = tabId; // back to where the task started
    if (!tabsCall && ACTING.has(name) && args.tabId != null) agentTab = Number(args.tabId);
    const opened = textOf(r).match(/opened a new tab \[(\d+)\]/);
    if (opened) { agentTab = Number(opened[1]); linkThread(agentTab, th); }
    return r;
  };
  try {
    if (tabId == null) throw new Error("Open a web page first.");
    const result = await runAgent({
      task,
      context: conversationSoFar(th),
      memory: await memory.load(),
      remember: memory.add,
      signal: controller.signal,
      confirmActions: !!state.settings.confirmActions,
      maxSteps: state.settings.maxSteps ?? 60,
      callTool: toolFor,
      askChat: (prompt, signal) => askChat(prompt, { signal, session: actKey }),
      takeSteer,
      confirm: (s) => new Promise((resolve) => {
        th.confirm = resolve;
        render(`<div class="confirm"><p>${esc(state.profile.assistant)} wants to <strong>${esc(describeAction(s.tool, s.args))}</strong>.${s.thought ? ` ${esc(s.thought)}` : ""}</p><div class="row-actions"><button type="button" class="btn-primary sm" data-confirm="yes">Allow</button><button type="button" class="btn-secondary sm" data-confirm="no">Stop</button></div></div>`);
      }),
      onEvent: (e) => {
        if (e.kind === "thinking") { render(`<span class="thinking"><span class="loader"></span><span>Step ${e.step}: deciding what to do</span></span>`); }
        if (e.kind === "act") { m.steps.push({ status: "running", title: describeAction(e.tool, e.args), why: e.thought }); render(""); }
        if (e.kind === "remember") { m.steps.push(e.ok ? { status: "ok", title: `Remembered: ${e.text.slice(0, 140)}` } : { status: "fail", title: "Did not save to memory", result: "It was empty or looked like a secret." }); render(""); }
        if (e.kind === "result") {
          const s = [...m.steps].reverse().find((x) => x.status === "running");
          if (s) { s.status = e.ok ? "ok" : "fail"; s.result = e.text.split("\n")[0].slice(0, 200); if (e.ok) s.title = e.text.split("\n")[0].slice(0, 140) || s.title; }
          render();
        }
      },
    });
    if (result.done) m.text = result.done;
    else if (result.ask) m.text = `**${state.profile.assistant} needs your input:** ${result.ask}`;
    else if (result.stopped) m.text = "_Stopped._";
    else if (result.error) m.text = `**Could not finish:** ${result.error}`;
    render("");
  } catch (err) {
    m.text = err.name === "AbortError" ? "_Stopped._" : `**Could not finish:** ${err.message}`;
    render("");
  } finally {
    th.confirm?.(false); th.confirm = null;
    th.onSteer = null;
    // Sent too late for this task: run it as the next one.
    const late = th.steer.splice(0);
    if (late.length) {
      for (const note of pendingNotes) note.why = "Sent after the task ended, so it runs next";
      th.queue.unshift({ text: late.join("\n"), mode: "act", opts: {} });
      render();
    }
    finishRun(th, controller);
    persist();
  }
}

// ── Human-readable tool names ────────────────────────────────────────────────

function describeAction(tool, args = {}) {
  const t = args.ref ? `element ${args.ref}` : args.selector ? args.selector : "";
  switch (tool) {
    case "browser_click": return `Click ${t || `at ${args.x}, ${args.y}`}`;
    case "browser_type": return `Type "${String(args.text ?? "").slice(0, 40)}"${t ? ` into ${t}` : ""}`;
    case "browser_fill_form": return `Fill ${args.fields?.length ?? 0} fields`;
    case "browser_select_option": return `Choose ${(args.values ?? []).join(", ")}`;
    case "browser_press_key": return `Press ${args.key}`;
    case "browser_hover": return `Hover ${t}`;
    case "browser_scroll": return args.ref ? `Scroll to ${t}` : `Scroll ${args.direction ?? "down"}`;
    case "browser_navigate": return `Go to ${args.url}`;
    case "browser_wait_for": return args.text ? `Wait for "${args.text}"` : `Wait ${args.timeMs ?? ""}ms`;
    case "browser_find": return `Find "${args.query}"`;
    case "browser_get_text": return "Read the page";
    case "browser_snapshot": return "Look at the page";
    case "browser_tabs": return args.action === "new" ? `Open ${args.url ?? "a new tab"}` : args.action === "close" ? `Close tab ${args.tabId}` : `Tabs: ${args.action ?? "list"}`;
    case "browser_handle_dialog": return `${args.accept === false ? "Dismiss" : "Accept"} the dialog`;
    case "browser_handoff": return "Ask you to take over";
    case "browser_console": return "Check the console";
    case "browser_network": return "Check network requests";
    case "browser_network_request": return `Inspect request ${args.requestId}`;
    case "browser_screenshot": return "Take a screenshot";
    case "browser_evaluate": return "Run a script";
    case "browser_audit": return "Audit the page";
    case "browser_resize": return `Resize to ${args.preset ?? `${args.width}x${args.height}`}`;
    case "browser_highlight": return `Point at ${t}`;
    case "browser_status": return "Check the connection";
    case "browser_drag": return "Drag and drop";
    default: return tool.replace(/^browser_/, "").replace(/_/g, " ");
  }
}

// ── Activity ─────────────────────────────────────────────────────────────────

let seenActivity = 0;

function onActivity(evt) {
  if (evt.kind === "start" || evt.kind === "end") {
    state.activity.set(evt.entry.id, evt.entry);
    if (state.activity.size > 200) state.activity.delete(state.activity.keys().next().value);
    renderActivity();
    renderStatus();
  }
  if (evt.kind === "paused") { state.paused = evt.paused; renderStatus(); renderBanners(); renderActivity(); }
}

function timeAgo(ts, long = false) {
  const s = Math.round((Date.now() - ts) / 1000);
  if (s < 5) return "now";
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return long ? `${Math.round(s / 60)} min ago` : `${Math.round(s / 60)}m ago`;
  if (!long) return new Date(ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  if (s < 7 * 86400) return `${Math.round(s / 86400)} d ago`;
  return new Date(ts).toLocaleDateString([], { month: "short", day: "numeric", year: s > 300 * 86400 ? "numeric" : undefined });
}

function renderActivity() {
  const list = [...state.activity.values()].reverse();
  $("#activity-empty").hidden = list.length > 0;
  $("#activity-list").innerHTML = list.map((e) => {
    const cls = e.ok === null ? "running" : e.ok ? "ok" : "fail";
    const ic = e.ok === null ? "time" : e.ok ? "success" : "error";
    let args = {};
    try { args = JSON.parse(e.args); } catch {}
    const title = describeAction(e.name, args);
    return `<li class="${cls}">${icon(ic, 16)}<span class="a-title" title="${esc(e.name)}">${esc(title)}</span>
      <span class="a-meta"><span class="tag ${e.source === "ide" ? "purple" : "blue"}">${e.source === "ide" ? esc(state.profile.agentShort) : "Panel"}</span>${e.ms != null ? `${e.ms}ms` : ""}</span>
      <span class="a-detail" title="${esc(e.summary)}">${esc((e.summary || "Running").replace(/^#+\s*/, ""))} · ${timeAgo(e.ts)}</span></li>`;
  }).join("");
  const btn = $("#pause-toggle");
  btn.innerHTML = `${icon(state.paused ? "play" : "pause", 16)}${state.paused ? `Resume ${esc(state.profile.assistant)}` : `Pause ${esc(state.profile.assistant)}`}`;
  renderCounts();
}

$("#pause-toggle").addEventListener("click", () => send({ type: state.paused ? "resume" : "pause" }));

// ── Console & network ────────────────────────────────────────────────────────

function pushLog(kind, entry) {
  const list = state.logs[kind];
  if (kind === "network") {
    const i = list.findIndex((e) => e.id === entry.id);
    if (i >= 0) list[i] = entry; else list.push(entry);
  } else {
    const last = list[list.length - 1];
    if (last && last.text === entry.text && last.level === entry.level) last.count = (last.count ?? 1) + 1; else list.push(entry);
  }
  if (list.length > 400) list.splice(0, list.length - 400);
  scheduleLogRender();
}

let logRenderQueued = false;
function scheduleLogRender() {
  if (logRenderQueued) return;
  logRenderQueued = true;
  requestAnimationFrame(() => { logRenderQueued = false; renderConsole(); renderNetwork(); renderCounts(); });
}

const LEVEL_ICON = { error: "error", warn: "warning", warning: "warning", info: "info", log: "chevronRight", debug: "chevronRight" };

function renderConsole() {
  const f = state.consoleFilter;
  const list = state.logs.console.filter((e) => f === "all" || e.level === f || (f === "warn" && e.level === "warning")).slice(-300);
  $("#console-empty").hidden = list.length > 0;
  $("#console-list").innerHTML = list.map((e, i) => `<li class="${esc(e.level)}">${icon(LEVEL_ICON[e.level] ?? "chevronRight", 16)}<span class="text">${esc(e.text)}</span><span class="meta">${e.count > 1 ? `x${e.count} ` : ""}</span>${e.level === "error" ? `<button type="button" class="row-ask" data-ask-console="${i}">Ask Bob</button>` : ""}</li>`).join("");
  const box = $("#console-list"); box.scrollTop = box.scrollHeight;
}

function isApi(e) { return e.type === "xmlhttprequest" || /\/api\/|graphql|\.json(\?|$)/i.test(e.url); }

function renderNetwork() {
  const f = state.networkFilter;
  const list = state.logs.network.filter((e) => f === "all" || (f === "failed" && (e.error || e.status >= 400)) || (f === "api" && isApi(e))).slice(-300);
  $("#network-empty").hidden = list.length > 0;
  $("#network-list").innerHTML = list.map((e) => {
    const bad = e.error || e.status >= 400;
    const tag = e.error ? `<span class="tag red" title="${esc(e.error)}">failed</span>` : e.status == null ? `<span class="tag">…</span>` : `<span class="tag ${bad ? "red" : e.status >= 300 ? "" : "green"}">${e.status}</span>`;
    let path = e.url;
    try { const u = new URL(e.url); path = u.host === new URL(state.tab?.url ?? "").host ? u.pathname + u.search : u.host + u.pathname; } catch {}
    return `<li class="${bad ? "error" : ""}" title="${esc(e.url)}">${tag}<span class="method">${esc(e.method)}</span><span class="url">${esc(path)}</span><span class="meta">${e.duration != null ? `${e.duration}ms` : ""}</span>${bad ? `<button type="button" class="row-ask" data-ask-request="${esc(e.id)}">Ask Bob</button>` : ""}</li>`;
  }).join("");
}

function renderCounts() {
  const errors = state.logs.console.filter((e) => e.level === "error").length;
  const failed = state.logs.network.filter((e) => e.error || e.status >= 400).length;
  const running = runningActivity().length;
  const newActivity = state.view === "activity" ? 0 : Math.max(0, state.activity.size - seenActivity);
  setCount("#count-console", errors);
  setCount("#count-network", failed);
  const ca = $("#count-activity");
  ca.hidden = !(running || newActivity);
  ca.textContent = running ? "•" : newActivity > 99 ? "99+" : newActivity;
}
function setCount(sel, n) { const el = $(sel); el.hidden = !n; el.textContent = n > 99 ? "99+" : n; }

function bindSwitcher(sel, key, render) {
  $(sel).addEventListener("click", (e) => {
    const b = e.target.closest("[data-filter]"); if (!b) return;
    state[key] = b.dataset.filter;
    for (const x of $(sel).querySelectorAll("[data-filter]")) x.setAttribute("aria-checked", x === b);
    render();
  });
}
bindSwitcher("#console-filter", "consoleFilter", renderConsole);
bindSwitcher("#network-filter", "networkFilter", renderNetwork);

$("#console-clear").addEventListener("click", () => { send({ type: "clear_logs", tabId: state.logs.tabId, which: "console" }); state.logs.console = []; renderConsole(); renderCounts(); });
$("#network-clear").addEventListener("click", () => { send({ type: "clear_logs", tabId: state.logs.tabId, which: "network" }); state.logs.network = []; renderNetwork(); renderCounts(); });

function askAboutErrors(only) {
  const errs = only ? [only] : state.logs.console.filter((e) => e.level === "error").slice(-15);
  if (!errs.length) { submitAsk("The console has no errors. Is there anything else on this page that looks wrong?"); return; }
  const list = errs.map((e) => `- ${e.text.slice(0, 1500)}`).join("\n");
  submitAsk(`Explain ${errs.length === 1 ? "this console error" : "these console errors"}: the likely root cause and how to fix it.`, `CONSOLE ERRORS:\n${list}`);
}

async function askAboutRequest(requestId) {
  const ids = requestId ? [requestId] : state.logs.network.filter((e) => e.error || e.status >= 400).slice(-3).map((e) => e.id);
  if (!ids.length) { submitAsk("No requests failed on this page. Summarize what the page loads and anything slow."); return; }
  const details = [];
  for (const id of ids) {
    const r = await callTool("browser_network_request", { tabId: state.logs.tabId, requestId: id });
    details.push(textOf(r).slice(0, 6000));
  }
  submitAsk(`Why did ${ids.length === 1 ? "this request" : "these requests"} fail, and how do I fix it?`, `FAILED REQUEST DETAILS:\n${details.join("\n\n---\n\n")}`);
}

function submitAsk(text, extraContext = "") {
  const th = cur();
  showView("chat");
  if (th.busy) { th.queue.push({ text, mode: "ask", opts: { extraContext } }); renderQueue(th); return; }
  setMode("ask");
  start(th, text, "ask", { extraContext });
}

$("#console-ask").addEventListener("click", () => askAboutErrors());
$("#network-ask").addEventListener("click", () => askAboutRequest());
$("#console-list").addEventListener("click", (e) => { const b = e.target.closest("[data-ask-console]"); if (b) { const f = state.consoleFilter; const list = state.logs.console.filter((x) => f === "all" || x.level === f).slice(-300); askAboutErrors(list[+b.dataset.askConsole]); } });
$("#network-list").addEventListener("click", (e) => { const b = e.target.closest("[data-ask-request]"); if (b) askAboutRequest(b.dataset.askRequest); });

// ── Chat history ─────────────────────────────────────────────────────────────

let historyList = [];

function openHistory() {
  flushHistory(); // so the chat on screen is in the list
  $("#history").hidden = false;
  $("#history-search").value = "";
  setHistoryNote("");
  renderHistory();
  $("#history-search").focus();
}
function closeHistory() { $("#history").hidden = true; $("#open-history").focus(); }
$("#open-history").addEventListener("click", openHistory);
$("#close-history").addEventListener("click", closeHistory);
$("#history-search").addEventListener("input", () => renderHistory(false));

function setHistoryNote(text) { const n = $("#history-note"); n.textContent = text; n.hidden = !text; }

// reload = false: only filter what is already loaded.
async function renderHistory(reload = true) {
  if (reload) historyList = await history.load();
  $("#history-clear").hidden = !historyList.length;
  if ($("#history").hidden) return;
  const list = history.search(historyList, $("#history-search").value);
  $("#history-list").innerHTML = list.map((e) => {
    const meta = [history.pageLabel(e), timeAgo(e.updatedAt, true)].filter(Boolean).join(" · ");
    return `<li><button type="button" class="history-open" data-history-open="${esc(e.id)}"><span class="history-title">${esc(e.title)}</span><span class="history-meta">${esc(meta)}</span></button><button type="button" class="icon-btn sm" data-history-delete="${esc(e.id)}" aria-label="Delete chat: ${esc(e.title)}" title="Delete">${icon("trash", 16)}</button></li>`;
  }).join("");
  $("#history-empty").hidden = list.length > 0;
  const none = !historyList.length;
  $("#history-empty-title").textContent = none ? "No chats yet" : "No matches";
  $("#history-empty-text").textContent = none
    ? (state.settings.keepHistory === false ? "Keep chat history is off, so new chats are not saved." : "Your conversations are kept here so you can come back to them.")
    : "Try other words.";
}

$("#history-list").addEventListener("click", (e) => {
  const open = e.target.closest("[data-history-open]");
  const del = e.target.closest("[data-history-delete]");
  if (open) openConversation(open.dataset.historyOpen);
  if (del) { forgetConversations(del.dataset.historyDelete); history.remove(del.dataset.historyDelete); }
});

/** Chats on screen stop pointing at a deleted history entry (all of them when no id is given). If they get new messages they are saved as a new entry. */
function forgetConversations(id) {
  for (const th of state.threads.values()) if (!id || th.convoId === id) th.convoId = th.convoCreated = th.histSig = null;
  clearTimeout(historyTimer);
  historyTimer = null;
}

/** Show a saved conversation in this tab's (or window's) chat slot and carry on from it. */
async function openConversation(id) {
  const th = cur();
  if (th.busy) { setHistoryNote("This chat is still answering. Wait for it or press Stop first."); return; }
  const entry = (await history.load()).find((e) => e.id === id);
  if (!entry) { renderHistory(); return; }
  if ([...state.threads.values()].some((t) => t !== th && t.convoId === id)) { setHistoryNote("That chat is open in another tab."); return; }
  flushHistory(); // keep what is on screen
  th.queue = [];
  renderQueue(th);
  endChatSession(th); // the CLI starts fresh; conversationSoFar() carries the earlier turns
  th.messages = [];
  th.el.innerHTML = "";
  th.convoId = entry.id;
  th.convoCreated = entry.createdAt;
  for (const m of entry.messages) {
    const steps = m.steps?.map((s) => (s.status === "running" ? { ...s, status: "fail" } : s)); // it was cut off
    const msg = steps ? { ...m, steps } : { ...m };
    const el = addMessage(msg, th);
    if (m.role === "assistant") renderReplyBody(el, msg);
  }
  th.histSig = JSON.stringify(history.toEntry(th, th.page).messages); // opening is not a change
  closeHistory();
  showView("chat");
}

// ── Settings ─────────────────────────────────────────────────────────────────

function openSettings() { $("#settings").hidden = false; renderSettings(); $("#close-settings").focus(); }
function closeSettings() { $("#settings").hidden = true; $("#open-settings").focus(); }
$("#open-settings").addEventListener("click", openSettings);
$("#status").addEventListener("click", openSettings);
$("#close-settings").addEventListener("click", closeSettings);
document.addEventListener("keydown", (e) => {
  if (e.key !== "Escape") return;
  if (!$("#settings").hidden) closeSettings();
  else if (!$("#history").hidden) closeHistory();
});

function renderSettings() {
  const n = state.native;
  const rows = [
    ["Helper", n.connected ? `Connected (v${n.host?.hostVersion ?? "?"})` : `Not connected${n.error ? `: ${n.error}` : ""}`],
    [cap(state.profile.chatLabel), !state.chat.checked ? "Checking…" : state.chat.ok ? (state.chat.version || "Ready") : (state.chat.error || "Not found")],
    ["MCP bridge", n.host?.pipe ?? "Not running"],
    ["Node.js", n.host?.node ?? "-"],
  ];
  $("#conn-info").innerHTML = rows.map(([k, v]) => `<dt>${k}</dt><dd>${esc(String(v))}</dd>`).join("");
  const s = state.settings;
  for (const r of $$('input[name="ideAccess"]')) r.checked = r.value === (s.ideAccess ?? "full");
  $("#set-confirm").checked = !!s.confirmActions;
  $("#set-cursor").checked = s.showCursor !== false;
  $("#set-scripts").checked = s.allowScripts !== false;
  $("#set-front").checked = s.bringToFront !== false;
  $("#set-group").checked = s.groupTabs !== false;
  $("#set-group-only").checked = !!s.groupOnly;
  $("#set-window-chat").checked = s.chatScope === "window";
  $("#set-history").checked = s.keepHistory !== false;
  if (document.activeElement !== $("#set-steps")) $("#set-steps").value = String(s.maxSteps ?? 60);
  renderMemory();
  renderHistory();
  $("#blocked-list").innerHTML = (s.blockedSites ?? []).map((h) => `<li>${esc(h)}<button type="button" data-unblock="${esc(h)}" aria-label="Unblock ${esc(h)}">${icon("close", 12)}</button></li>`).join("");
  const link = (url, text) => `<a href="${esc(url)}" target="_blank" rel="noopener">${esc(text)}</a>`;
  const c = state.credit;
  const repo = state.repo;
  const parts = [`Periscope ${esc(state.version)}`];
  if (repo) parts.push(link(`${repo}/releases/tag/v${state.version}`, "What's new"), link(repo, "Source and downloads"), link(`${repo}/issues/new`, "Report a problem"));
  if (c?.text) parts.push(c.url ? link(c.url, c.text) : esc(c.text));
  $("#about").innerHTML = `${parts.join(" · ")}<br>Troubleshoot with <code>node scripts/setup.mjs --doctor</code>.`;
}

async function renderMemory() {
  const items = await memory.load();
  $("#memory-list").innerHTML = items.map((it) => `<li><span>${esc(it.text)}</span><button type="button" data-forget="${esc(it.id)}" aria-label="Delete this memory">${icon("close", 12)}</button></li>`).join("");
  $("#memory-clear").hidden = !items.length;
}
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local") return;
  if (changes[memory.MEMORY_KEY]) renderMemory();
  if (changes[history.HISTORY_KEY]) renderHistory();
});

const saveSetting = (patch) => send({ type: "settings_set", patch });
$$('input[name="ideAccess"]').forEach((r) => r.addEventListener("change", () => saveSetting({ ideAccess: r.value })));
$("#set-confirm").addEventListener("change", (e) => saveSetting({ confirmActions: e.target.checked }));
$("#set-cursor").addEventListener("change", (e) => saveSetting({ showCursor: e.target.checked }));
$("#set-scripts").addEventListener("change", (e) => saveSetting({ allowScripts: e.target.checked }));
$("#set-front").addEventListener("change", (e) => saveSetting({ bringToFront: e.target.checked }));
$("#set-group").addEventListener("change", (e) => saveSetting({ groupTabs: e.target.checked }));
$("#set-group-only").addEventListener("change", (e) => saveSetting({ groupOnly: e.target.checked }));
$("#set-window-chat").addEventListener("change", (e) => saveSetting({ chatScope: e.target.checked ? "window" : "tab" }));
$("#set-history").addEventListener("change", (e) => saveSetting({ keepHistory: e.target.checked }));
$("#set-steps").addEventListener("change", (e) => {
  const n = Math.round(Number(e.target.value));
  const maxSteps = Number.isFinite(n) ? Math.min(Math.max(n, 0), 1000) : 60;
  e.target.value = String(maxSteps);
  saveSetting({ maxSteps });
});
$("#history-clear").addEventListener("click", () => {
  forgetConversations();
  history.clear();
});
$("#memory-list").addEventListener("click", (e) => { const b = e.target.closest("[data-forget]"); if (b) memory.remove(b.dataset.forget); });
$("#memory-clear").addEventListener("click", () => memory.clear());
function addBlocked(host) {
  host = String(host ?? "").trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, "");
  if (!host) return;
  const list = new Set(state.settings.blockedSites ?? []); list.add(host);
  saveSetting({ blockedSites: [...list] });
}
$("#block-add").addEventListener("click", () => { addBlocked($("#block-input").value); $("#block-input").value = ""; });
$("#block-input").addEventListener("keydown", (e) => { if (e.key === "Enter") $("#block-add").click(); });
$("#block-current").addEventListener("click", () => { try { addBlocked(new URL(state.tab.url).hostname); } catch {} });
$("#blocked-list").addEventListener("click", (e) => {
  const b = e.target.closest("[data-unblock]"); if (!b) return;
  saveSetting({ blockedSites: (state.settings.blockedSites ?? []).filter((h) => h !== b.dataset.unblock) });
});
$("#reconnect").addEventListener("click", () => { state.chat.checked = false; send({ type: "reconnect" }); });
$("#check-chat").addEventListener("click", () => { state.chat.checked = false; renderSettings(); send({ type: "check_chat" }); });

// Banner buttons
$("#banners").addEventListener("click", async (e) => {
  const a = e.target.closest("[data-action]");
  if (a?.dataset.action === "reconnect") { state.chat.checked = false; send({ type: "reconnect" }); }
  if (a?.dataset.action === "resume") send({ type: "resume" });
  if (a?.dataset.action === "check-chat") { state.chat.checked = false; send({ type: "check_chat" }); }
  const c = e.target.closest("[data-copy-text]");
  if (c) { await navigator.clipboard.writeText(c.dataset.copyText); flash(c, "Copied"); }
});

// ── Context menu hand-off ────────────────────────────────────────────────────

async function consumePendingAsk() {
  const { slPendingAsk: p } = await chrome.storage.session.get("slPendingAsk").catch(() => ({}));
  if (!p || Date.now() - p.ts > 60000) return;
  await chrome.storage.session.remove("slPendingAsk");
  if (p.kind === "selection") {
    submitAsk(`Explain this: "${p.text.slice(0, 500)}"`);
  } else if (p.element) {
    const el = p.element;
    submitAsk(`Explain this ${el.tag} element and its styling. Point out anything that looks wrong.`,
      `ELEMENT:\nselector: ${el.selector}\ntext: ${el.text}\nbox: ${JSON.stringify(el.box)}\nstyles: ${JSON.stringify(el.styles)}\nHTML:\n${el.outerHTML}`);
  }
}

// ── Start ────────────────────────────────────────────────────────────────────

(async () => {
  hydrateIcons();
  await loadBrand();
  // ?window=<id> lets the panel follow another window (used by the test harness
  // to open the panel as a normal page next to the page under test).
  const forced = Number(new URLSearchParams(location.search).get("window"));
  state.windowId = forced || (await chrome.windows.getCurrent()).id;
  await restore();
  await refreshTab();
  renderWelcomeIfEmpty();
  connect();
  renderStatus();
  setInterval(() => { if (state.view === "activity") renderActivity(); }, 15000);
  input.focus();
})();
