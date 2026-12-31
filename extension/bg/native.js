/**
 * bg/native.js: connection to the Periscope native host.
 *
 * One long-lived chrome.runtime.connectNative port. While it is open Chrome
 * keeps the service worker alive, so the MCP bridge stays up as long as the
 * browser runs. If the host is missing or crashes we retry with backoff and
 * publish the state so the panel can show exactly what is wrong.
 */

import { callTool, updateTask, getBrand, getSettings } from "./tools.js";

export const HOST_NAME = "dev.periscope.host";

/** Each IDE workspace is one task with its own tab group, named after the project. */
async function ideTask(project) {
  const name = (await getBrand()).agentShort || "Agent";
  return { owner: `ide:${project || "default"}`, title: project ? `${name}: ${project}` : name };
}

// Tells this Chrome profile apart from others that have Periscope. Random, and
// kept in this profile's extension storage.
let profileId = null;
function getProfileId() {
  profileId ??= chrome.storage.local.get("periscopeProfileId").then(async (r) => {
    if (r.periscopeProfileId) return r.periscopeProfileId;
    const id = crypto.randomUUID().slice(0, 8);
    await chrome.storage.local.set({ periscopeProfileId: id });
    return id;
  }).catch((err) => { profileId = null; throw err; });
  return profileId;
}

/** Introduce this profile to the helper; again when its name changes. */
export async function sayHello() {
  const p = port;
  const m = chrome.runtime.getManifest();
  const id = await getProfileId().catch(() => "");
  const { profileName } = await getSettings();
  try { p?.postMessage({ type: "HELLO", info: { version: m.version, name: m.name, userAgent: navigator.userAgent, id, profileName: profileName ?? "" } }); } catch {}
}

/** Agents work in this profile unless they pick another. */
export function makeDefault() {
  try { port?.postMessage({ type: "make_default" }); } catch {}
}

let port = null;
let reqId = 0;
const pending = new Map(); // id -> { onChunk, onDone, onError, onStatus }
const statusListeners = new Set();
let retryTimer = null;
let retryDelay = 1000;
let heartbeat = null;

const state = {
  connected: false,
  error: null, // last disconnect reason
  host: null, // { hostVersion, pipe, bob, node }
  since: null,
};

export function nativeState() { return { ...state }; }
export function onNativeState(fn) { statusListeners.add(fn); }
function publish() { for (const fn of statusListeners) { try { fn(nativeState()); } catch {} } }

export function connect() {
  if (port) return port;
  clearTimeout(retryTimer);
  try {
    port = chrome.runtime.connectNative(HOST_NAME);
  } catch (err) {
    port = null;
    state.connected = false;
    state.error = err.message;
    publish();
    scheduleRetry();
    return null;
  }

  port.onMessage.addListener(onMessage);
  port.onDisconnect.addListener(() => {
    const reason = chrome.runtime.lastError?.message ?? "Native host exited";
    port = null;
    clearInterval(heartbeat);
    state.connected = false;
    state.error = reason;
    state.host = null;
    for (const cb of pending.values()) cb.onError?.(hostErrorText(reason));
    pending.clear();
    publish();
    scheduleRetry();
  });

  sayHello();
  clearInterval(heartbeat);
  heartbeat = setInterval(() => { try { port?.postMessage({ type: "PING" }); } catch {} }, 20000);
  return port;
}

function scheduleRetry() {
  clearTimeout(retryTimer);
  retryTimer = setTimeout(() => { retryDelay = Math.min(retryDelay * 2, 30000); connect(); }, retryDelay);
}

export function reconnect() {
  retryDelay = 1000;
  try { port?.disconnect(); } catch {}
  port = null;
  connect();
}

function hostErrorText(reason) {
  if (/not found|Specified native messaging host/i.test(reason)) {
    return "Periscope's helper is not installed. Run `node scripts/setup.mjs` from the periscope folder, then click Reconnect.";
  }
  if (/Access to the specified native messaging host is forbidden/i.test(reason)) {
    return "The helper is installed for a different extension ID. Re-run `node scripts/setup.mjs`.";
  }
  return `Lost connection to the Periscope helper (${reason}). Click Reconnect.`;
}

export function hostProblem() { return state.connected ? null : hostErrorText(state.error ?? "not connected"); }

async function onMessage(msg) {
  if (msg.type === "HOST_INFO") {
    state.connected = true;
    state.error = null;
    state.host = msg.info;
    state.since = Date.now();
    retryDelay = 1000;
    publish();
    return;
  }
  if (msg.type === "PONG") return;

  if (msg.type === "BRIDGE_CALL") {
    const result = await callTool(msg.name, msg.args ?? {}, "ide", await ideTask(msg.project));
    try { port?.postMessage({ type: "BRIDGE_RESULT", id: msg.id, result }); } catch {}
    return;
  }

  if (msg.type === "BRIDGE_CLIENT_GONE") {
    const { owner } = await ideTask(msg.project);
    updateTask(owner, { status: "done" }).catch(() => {});
    return;
  }

  const cb = pending.get(msg.id);
  if (!cb) return;
  switch (msg.type) {
    case "reply": pending.delete(msg.id); cb.onReply?.(msg.result); break;
    case "file_chunk": cb.onData?.(msg.data); break;
    case "chunk": cb.onChunk?.(msg.text); break;
    case "status": cb.onStatus?.(msg.text); break;
    case "warmup_status": cb.onStatus?.(msg.elapsed); break;
    case "done":
    case "warmup_done":
      pending.delete(msg.id); cb.onDone?.(msg); break;
    case "error":
    case "warmup_error":
      pending.delete(msg.id); cb.onError?.(msg.text ?? "The chat CLI failed", msg); break;
  }
}

/**
 * Run a prompt through the configured chat CLI. `session` names the
 * conversation, so its turns share one CLI session. Returns the request id (for abort).
 */
export function askChat(prompt, handlers, session, fullPrompt) {
  const p = connect();
  const id = ++reqId;
  if (!p) { handlers.onError?.(hostProblem()); return id; }
  pending.set(id, handlers);
  p.postMessage({ id, type: "chat", prompt, session, ...(fullPrompt ? { fullPrompt } : {}) });
  return id;
}

/** Append a line to the helper's log (~/.periscope/host.log), for diagnosis. */
export function log(text) {
  try { port?.postMessage({ type: "LOG", text: String(text).slice(0, 500) }); } catch {}
}

/** The conversation `session` is over (new chat, tab closed, Act task done). */
export function endChat(session) {
  if (!session) return;
  try { port?.postMessage({ type: "chat_end", session }); } catch {}
}

export function abortChat(id) {
  if (id == null) return;
  try { port?.postMessage({ id, type: "abort" }); } catch {}
}

export function checkChat(handlers) {
  const p = connect();
  const id = ++reqId;
  if (!p) { handlers.onError?.(hostProblem()); return id; }
  pending.set(id, handlers);
  p.postMessage({ id, type: "warmup" });
  return id;
}

/**
 * One request to the helper that answers with { id, type: "reply", result }
 * (secret hand-over, file checks and reads). onData gets "file_chunk" data.
 * Resolves null when the helper is not connected or does not answer in time.
 */
export function hostRequest(msg, { onData, timeoutMs = 60000 } = {}) {
  return new Promise((resolve) => {
    const p = connect();
    if (!p || !state.connected) { resolve(null); return; }
    const id = ++reqId;
    const timer = setTimeout(() => { pending.delete(id); resolve(null); }, timeoutMs);
    pending.set(id, {
      onReply: (r) => { clearTimeout(timer); resolve(r ?? null); },
      onData,
      onError: () => { clearTimeout(timer); pending.delete(id); resolve(null); },
    });
    try { p.postMessage({ ...msg, id }); } catch { clearTimeout(timer); pending.delete(id); resolve(null); }
  });
}
