#!/usr/bin/env node
"use strict";
/**
 * Periscope native messaging host.
 *
 * Chrome starts this process when the extension calls
 * chrome.runtime.connectNative("dev.periscope.host"). It has two jobs:
 *
 *  1. Chat: run the configured AI CLI (see chat.js and backends/) for the
 *     side panel and stream tokens back.
 *  2. Bridge: own a local socket (named pipe on Windows) that the MCP server
 *     connects to, and relay tool calls between the MCP server and the
 *     extension service worker. The host is a dumb relay; every tool runs in
 *     the extension.
 *
 * Extension <-> host: Chrome native messaging (4-byte little-endian length + JSON).
 * MCP server <-> host: newline-delimited JSON over the socket.
 *
 *   client -> host   { type: "hello", clientId }
 *   client -> host   { id, type: "call", name, args }
 *   client -> host   { id, type: "status" }
 *   client -> host   { id, type: "restart" }       exit; Chrome starts a fresh host (setup uses this)
 *   client -> host   { id, type: "browsers" }      the connected Chrome profiles
 *   host -> client   { id, result, browser }        result = MCP CallToolResult; browser: which profile answered
 *   host -> client   { id, error, browsers }        the profile named in the call is not connected
 *   host -> client   { type: "extension", info }    sent on connect and on change
 *
 * Chrome starts one host per profile. The first one owns the socket (the hub);
 * the others connect to it as peers and it passes them the calls meant for
 * their profile ("call" may carry browser: an id or name).
 *   peer -> hub      { type: "hello", role: "browser", clientId, info }   then { type: "browser_info", info } on change
 *   hub  -> peer     { type: "hub" }                                      accepted
 *   hub  -> peer     { id, type: "call", name, args, client, project }    answered with { id, result }
 *   hub  -> peer     { type: "client_gone", client, project } | { type: "restart" }
 *
 *   host -> ext      { type: "BRIDGE_CALL", id, name, args }
 *   ext  -> host     { type: "BRIDGE_RESULT", id, result }
 *   ext  -> host     { type: "HELLO", info }
 *   ext  -> host     { id, type: "chat", prompt, session?, fullPrompt? }   session: conversation key; fullPrompt: sent instead when that session is new
 *   ext  -> host     { type: "chat_end", session }           that conversation is over
 *   ext  -> host     { id, type: "secret_deliver", argv, value }   approved by the user; reply { ok, chars } or { ok: false, reason }
 *   ext  -> host     { id, type: "file_check", path, roots }       reply { ok, name, size, mime, id, ... } or { ok: false, reason }
 *   ext  -> host     { id, type: "file_read", path, roots, fileId } approved; "file_chunk" { id, data } messages, then the reply
 *   ext  -> host     { type: "make_default" }                agents use this profile unless they pick another
 *   host -> ext      { id, type: "reply", result }
 *
 * The secret and file messages come only from the extension (Chrome native
 * messaging), never from the bridge socket, and nothing about their values is
 * ever logged.
 */

const fs = require("fs");
const net = require("net");
const path = require("path");
const { bridgePath, stateDir, logPath } = require("../shared/bridge-path");
const { resolveChat, runChatSession, warmChat, endChat, checkChat, describeChat, shellEnvReady, BRAND } = require("./chat");
const handover = require("./handover");

const HOST_VERSION = "5.16.0";
const PIPE_PATH = bridgePath();

// ── Logging (Chrome discards stderr, so keep a small file for `doctor`) ──────

function ensureStateDir() {
  try { fs.mkdirSync(stateDir(), { recursive: true, mode: 0o700 }); } catch {}
}
ensureStateDir();
const LOG_FILE = logPath("host");
try { if (fs.statSync(LOG_FILE).size > 512 * 1024) fs.truncateSync(LOG_FILE, 0); } catch {}

function log(...parts) {
  const line = `${new Date().toISOString()} [${process.pid}] ${parts.join(" ")}\n`;
  try { fs.appendFileSync(LOG_FILE, line); } catch {}
}

process.on("uncaughtException", (err) => log("uncaught:", err.stack || err.message));

// ── Native messaging framing ─────────────────────────────────────────────────

function sendToExtension(obj) {
  const body = Buffer.from(JSON.stringify(obj), "utf8");
  const hdr = Buffer.allocUnsafe(4);
  hdr.writeUInt32LE(body.length, 0);
  process.stdout.write(Buffer.concat([hdr, body]));
}

function readExtensionMessages(onMessage) {
  let buf = Buffer.alloc(0);
  process.stdin.on("data", (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    while (buf.length >= 4) {
      const len = buf.readUInt32LE(0);
      if (buf.length < 4 + len) break;
      const raw = buf.subarray(4, 4 + len).toString("utf8");
      buf = buf.subarray(4 + len);
      let msg;
      try { msg = JSON.parse(raw); } catch { log("bad json from extension"); continue; }
      try { onMessage(msg); } catch (err) { log("handler error:", err.stack || err.message); }
    }
  });
  process.stdin.on("end", () => { log("extension disconnected, exiting"); shutdown(); });
}

// ── Chat ─────────────────────────────────────────────────────────────────────

const activeChats = new Map(); // id -> ChildProcess

// `session` names a conversation (a panel tab's chat, or one Act task): its
// turns go to the same CLI session, which remembers them.
async function handleChat({ id, prompt, session, fullPrompt }) {
  if (!prompt) { sendToExtension({ id, type: "error", text: "No prompt." }); return; }
  // Stand-in until the CLI starts, so Stop works while the shell profile loads.
  const pending = { kill() { this.aborted = true; } };
  activeChats.set(id, pending);
  await shellEnvReady();
  if (pending.aborted || activeChats.get(id) !== pending) return;
  activeChats.delete(id);
  const started = Date.now();
  const child = runChatSession(resolveChat(), prompt, {
    onChunk: (text) => sendToExtension({ id, type: "chunk", text }),
    onStatus: (text) => sendToExtension({ id, type: "status", text }),
    onDone: () => { activeChats.delete(id); if (Date.now() - started > 15000) log(`chat ${Date.now() - started}ms`); sendToExtension({ id, type: "done" }); },
    onError: (text) => { activeChats.delete(id); log("chat error:", text.slice(0, 300)); sendToExtension({ id, type: "error", text }); },
  }, session, typeof fullPrompt === "string" && fullPrompt ? fullPrompt : null);
  if (child) activeChats.set(id, child);
}

function handleChatEnd({ session }) {
  endChat(resolveChat(), session);
}

function handleAbort({ id }) {
  const child = activeChats.get(id);
  if (!child) return;
  activeChats.delete(id);
  child.aborted = true;
  try { child.kill(); } catch {}
  sendToExtension({ id, type: "done", aborted: true });
}

// Readiness check: `<cli> --version`, which never spends a model call.
function handleWarmup({ id }) {
  const started = Date.now();
  const chat = resolveChat();
  shellEnvReady().then(() => checkChat(chat, (r) => {
    const elapsed = Math.round((Date.now() - started) / 1000);
    if (r.ok) warmChat(chat); // open sessions now, so the first question does not wait
    if (r.ok) sendToExtension({ id, type: "warmup_done", elapsed, version: `${chat.backend.label} ${r.version}`.trim() });
    else sendToExtension({ id, type: "warmup_error", elapsed, text: r.error });
  }));
}

// ── Secret hand-over and file upload (see handover.js) ──────────────────────

async function handleSecret({ id, argv, value }) {
  // The command runs with the user's login-shell environment, like the chat CLI.
  const env = { ...process.env, ...(await shellEnvReady()) };
  const result = await handover.deliverSecret({ argv, value }, env);
  log(`secret hand-over: ${result.ok ? `delivered ${result.chars} characters` : "not delivered"}`); // never the value or the command's output
  sendToExtension({ id, type: "reply", result });
}

function handleFileCheck({ id, path: p, roots }) {
  sendToExtension({ id, type: "reply", result: handover.checkFile({ path: p, roots }) });
}

function handleFileRead({ id, path: p, roots, fileId }) {
  const result = handover.readApprovedFile({ path: p, roots, id: fileId }, (data) => sendToExtension({ id, type: "file_chunk", data }));
  sendToExtension({ id, type: "reply", result });
}

// ── Bridge server ────────────────────────────────────────────────────────────

let extensionInfo = { version: null, browser: null };
const clients = new Map(); // clientId -> socket
const peers = new Map(); // socket -> info of another profile's host (when this host is the hub)
const relayed = new Map(); // call id -> { socket, clientReqId, timer, peer } calls passed to a peer
let hub = null; // socket to the hub (when this host is a peer)
const pendingCalls = new Map(); // hostCallId -> { socket, clientReqId, timer }
let nextCallId = 1;
let server = null;
let ownsBridge = false;

function socketSend(socket, obj) {
  if (socket.destroyed) return;
  try { socket.write(JSON.stringify(obj) + "\n"); } catch {}
}

function broadcastExtensionInfo() {
  for (const s of clients.values()) socketSend(s, { type: "extension", info: extensionInfo });
}

// ── Chrome profiles ──────────────────────────────────────────────────────────

const DEFAULT_FILE = path.join(stateDir(), "default-browser");

/** The profile agents use unless they pick another: the user's choice in Settings, else the first one seen. */
function savedDefault() {
  try { return fs.readFileSync(DEFAULT_FILE, "utf8").trim(); } catch { return ""; }
}
function saveDefault(id) {
  try { fs.writeFileSync(DEFAULT_FILE, `${id}\n`, { mode: 0o600 }); } catch (err) { log("could not save the default profile:", err.message); }
}

function browserList() {
  const all = [extensionInfo, ...peers.values()].filter((i) => i.id);
  const fallback = all.some((i) => i.id === savedDefault()) ? savedDefault() : extensionInfo.id;
  return all.map((i) => ({ id: i.id, name: i.profileName || "", version: i.version, default: i.id === fallback }));
}

/** Where a call goes: null for this host's own browser, a peer socket, or undefined when that profile is not connected. */
function routeTo(wanted) {
  const list = browserList();
  const key = String(wanted ?? "").trim().toLowerCase();
  let hit;
  if (!key) hit = list.find((b) => b.default);
  else {
    hit = list.find((b) => b.id.toLowerCase() === key);
    const named = hit ? [] : list.filter((b) => b.name.toLowerCase() === key);
    if (named.length === 1) hit = named[0];
  }
  if (!hit) return key ? undefined : null; // an extension from before profiles had ids: just use it
  if (hit.id === extensionInfo.id) return null;
  return [...peers].find(([, i]) => i.id === hit.id)?.[0];
}

function relay(peer, socket, msg, client) {
  const callId = `r${nextCallId++}`;
  const timeoutMs = callTimeout(msg);
  const timer = setTimeout(() => {
    if (!relayed.delete(callId)) return;
    socketSend(socket, { id: msg.id, result: errorResult(`Browser did not answer "${msg.name}" within ${Math.round(timeoutMs / 1000)}s.`) });
  }, timeoutMs + 1000);
  relayed.set(callId, { socket, clientReqId: msg.id, timer, peer });
  socketSend(peer, { id: callId, type: "call", name: msg.name, args: msg.args ?? {}, timeoutMs, client: client.id, project: client.project ?? "" });
}

/** A message from another profile's host, when this one is the hub. */
function handlePeerMessage(peer, msg) {
  if (msg.type === "browser_info") { peers.set(peer, cleanInfo(msg.info)); return; }
  if (msg.type === "default_changed") { defaultChanged(peer); return; }
  const r = relayed.get(msg.id);
  if (!r || r.peer !== peer) return;
  clearTimeout(r.timer);
  relayed.delete(msg.id);
  socketSend(r.socket, { id: r.clientReqId, result: msg.result ?? errorResult("Empty result from browser"), browser: peers.get(peer)?.id });
}

function peerGone(peer) {
  const info = peers.get(peer);
  peers.delete(peer);
  log("profile disconnected:", info?.id);
  for (const [id, r] of relayed) {
    if (r.peer !== peer) continue;
    clearTimeout(r.timer);
    relayed.delete(id);
    socketSend(r.socket, { id: r.clientReqId, result: errorResult("That Chrome profile closed while this call was running.") });
  }
}

/** Another profile became the default: every open Settings page shows it. */
function defaultChanged(from) {
  sendHostInfo();
  if (hub && from !== hub) socketSend(hub, { type: "default_changed" });
  for (const p of peers.keys()) if (p !== from) socketSend(p, { type: "default_changed" });
}

const cleanInfo = (i) => ({ id: String(i?.id ?? "").slice(0, 40), profileName: String(i?.profileName ?? "").slice(0, 40), version: i?.version ?? null });

/** This host is a peer: another profile's host owns the bridge. Stay connected to it until it goes. */
function joinHub(socket) {
  hub = socket;
  let buf = "";
  let accepted = false;
  socket.setEncoding("utf8");
  socketSend(socket, { type: "hello", role: "browser", clientId: `browser-${process.pid}`, info: extensionInfo });
  socket.on("data", (chunk) => {
    buf += chunk;
    const lines = buf.split("\n");
    buf = lines.pop() ?? "";
    for (const line of lines) {
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      if (msg.type === "hub") { accepted = true; log("joined the bridge of another profile"); continue; }
      if (!accepted) continue; // a helper from before several profiles could connect: only wait for it to go
      if (msg.type === "default_changed") defaultChanged(socket);
      else if (msg.type === "client_gone") sendToExtension({ type: "BRIDGE_CLIENT_GONE", client: msg.client, project: msg.project });
      else if (msg.type === "restart") { log("restart requested"); setTimeout(shutdown, 200); }
      else if (msg.type === "call") handleClientMessage(socket, { ...msg, browser: undefined }, { id: msg.client, project: msg.project }, true);
    }
  });
}

const callTimeout = (msg) => Math.min(Math.max(Number(msg.timeoutMs) || 120000, 1000), 600000);

function handleClientMessage(socket, msg, client = {}, fromHub = false) {
  if (msg.type === "browsers") {
    const browsers = browserList();
    socketSend(socket, { id: msg.id, result: { browsers, defaultMissing: !!savedDefault() && !browsers.some((b) => b.id === savedDefault()) } });
    return;
  }
  if (msg.type === "status") {
    socketSend(socket, {
      id: msg.id,
      result: { connected: true, hostVersion: HOST_VERSION, hostPid: process.pid, pipe: PIPE_PATH, clients: clients.size, extension: extensionInfo, browsers: browserList() },
    });
    return;
  }
  if (msg.type === "restart") {
    // After setup, so Chrome runs the new code with a freshly read shell profile.
    log("restart requested");
    for (const p of peers.keys()) socketSend(p, { type: "restart" });
    socketSend(socket, { id: msg.id, result: { restarting: true, hostPid: process.pid } });
    setTimeout(shutdown, 200);
    return;
  }
  if (msg.type === "call") {
    if (!fromHub) {
      const peer = routeTo(msg.browser);
      if (peer === undefined) { socketSend(socket, { id: msg.id, error: "browser_not_connected", browsers: browserList() }); return; }
      if (peer) { relay(peer, socket, msg, client); return; }
    }
    const callId = nextCallId++;
    const timeoutMs = callTimeout(msg);
    const timer = setTimeout(() => {
      if (!pendingCalls.has(callId)) return;
      pendingCalls.delete(callId);
      socketSend(socket, { id: msg.id, result: errorResult(`Browser did not answer "${msg.name}" within ${Math.round(timeoutMs / 1000)}s.`) });
    }, timeoutMs);
    pendingCalls.set(callId, { socket, clientReqId: msg.id, timer });
    sendToExtension({ type: "BRIDGE_CALL", id: callId, name: msg.name, args: msg.args ?? {}, client: client.id, project: client.project ?? "" });
    return;
  }
  socketSend(socket, { id: msg.id, result: errorResult(`Unknown request type: ${msg.type}`) });
}

function errorResult(text) {
  return { content: [{ type: "text", text }], isError: true };
}

function onClientConnection(socket) {
  let clientId = null;
  let project = "";
  let isPeer = false;
  let buf = "";
  socket.setEncoding("utf8");
  socket.on("error", () => socket.destroy());
  const helloTimer = setTimeout(() => { if (!clientId) socket.destroy(); }, 2000);

  socket.on("data", (chunk) => {
    buf += chunk;
    const lines = buf.split("\n");
    buf = lines.pop() ?? "";
    for (const line of lines) {
      if (!line.trim()) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      if (!clientId) {
        if (msg.type !== "hello") { socket.destroy(); return; }
        clearTimeout(helloTimer);
        clientId = String(msg.clientId || `client-${Date.now()}`);
        if (msg.role === "browser") {
          isPeer = true;
          peers.set(socket, cleanInfo(msg.info));
          log("profile connected:", clientId, peers.get(socket).id);
          socketSend(socket, { type: "hub" });
          continue;
        }
        project = typeof msg.project === "string" ? msg.project.slice(0, 40) : "";
        clients.set(clientId, socket);
        log("client connected:", clientId);
        socketSend(socket, { type: "extension", info: extensionInfo });
        continue;
      }
      if (isPeer) handlePeerMessage(socket, msg);
      else handleClientMessage(socket, msg, { id: clientId, project });
    }
  });

  socket.on("close", () => {
    clearTimeout(helloTimer);
    if (isPeer) { peerGone(socket); return; }
    if (clientId && clients.get(clientId) === socket) {
      clients.delete(clientId);
      for (const p of peers.keys()) socketSend(p, { type: "client_gone", client: clientId, project });
      sendToExtension({ type: "BRIDGE_CLIENT_GONE", client: clientId, project });
    }
    for (const [callId, p] of pendingCalls) {
      if (p.socket === socket) { clearTimeout(p.timer); pendingCalls.delete(callId); }
    }
    for (const [id, r] of relayed) {
      if (r.socket === socket) { clearTimeout(r.timer); relayed.delete(id); }
    }
  });
}

/**
 * Several hosts can run at once (one per Chrome profile, or a new one starting
 * while the old one exits). The first one owns the socket; the others connect
 * to it as peers, and one of them takes over when it goes away. On macOS/Linux
 * a leftover socket file from a crashed host is detected by trying to connect.
 */
function tryListen() {
  if (ownsBridge || hub) return;
  const listen = () => {
    server = net.createServer(onClientConnection);
    server.on("error", (err) => {
      server = null;
      if (err.code === "EADDRINUSE" || err.code === "EACCES") {
        connect(() => retry(3000));
      } else {
        log("bridge server error:", err.message);
        setTimeout(tryListen, 5000);
      }
    });
    server.listen(PIPE_PATH, () => {
      ownsBridge = true;
      if (process.platform !== "win32") { try { fs.chmodSync(PIPE_PATH, 0o600); } catch {} }
      log("bridge listening on", PIPE_PATH);
    });
  };

  // Peers all see the hub go at the same moment; a random wait lets one of them be first.
  const retry = (ms) => setTimeout(tryListen, ms + Math.random() * 400);
  const connect = (onError) => {
    const s = net.createConnection(PIPE_PATH);
    let joined = false;
    s.once("connect", () => { joined = true; joinHub(s); });
    s.on("error", () => { if (!joined) onError(); });
    s.on("close", () => { if (joined) { hub = null; failHubCalls(s); retry(50); } });
  };

  if (process.platform === "win32") { listen(); return; }

  ensureStateDir();
  if (!fs.existsSync(PIPE_PATH)) { listen(); return; }
  connect(() => clearStale((live) => (live ? retry(0) : listen())));
}

/**
 * Remove a dead socket file. Between the failed connection and now another host
 * may have replaced it with a live one, so move it aside, look, and put it back
 * if somebody answers.
 */
function clearStale(done) {
  const aside = `${PIPE_PATH}.${process.pid}`;
  try { fs.renameSync(PIPE_PATH, aside); } catch { done(false); return; }
  const probe = net.createConnection(aside);
  probe.once("connect", () => { probe.destroy(); try { fs.renameSync(aside, PIPE_PATH); } catch {} done(true); });
  probe.once("error", () => { try { fs.unlinkSync(aside); } catch {} done(false); });
}

/** The hub went away: nobody is waiting for these answers any more. */
function failHubCalls(socket) {
  for (const [id, p] of pendingCalls) if (p.socket === socket) { clearTimeout(p.timer); pendingCalls.delete(id); }
}

function sendHostInfo() {
  sendToExtension({ type: "HOST_INFO", info: { hostVersion: HOST_VERSION, pipe: PIPE_PATH, chat: describeChat(resolveChat()), node: process.version, defaultProfile: !!extensionInfo.id && savedDefault() === extensionInfo.id } });
}

function shutdown() {
  for (const child of activeChats.values()) { try { child.kill(); } catch {} }
  if (ownsBridge && process.platform !== "win32") {
    try { fs.unlinkSync(PIPE_PATH); } catch {}
  }
  process.exit(0);
}

// ── Main ─────────────────────────────────────────────────────────────────────

log(`host ${HOST_VERSION} starting, node ${process.version}, chat=${JSON.stringify(describeChat(resolveChat()))}`);
tryListen();
// Load the shell profile now, so the first question does not wait for it.
const envStarted = Date.now();
shellEnvReady().then((env) => { if (process.platform !== "win32") log(`shell environment: ${Object.keys(env).length} variables in ${Date.now() - envStarted}ms`); });

process.stdin.resume();
readExtensionMessages((msg) => {
  switch (msg.type) {
    case "chat": return handleChat(msg);
    case "abort": return handleAbort(msg);
    case "chat_end": return handleChatEnd(msg);
    case "warmup": return handleWarmup(msg);
    case "secret_deliver": return handleSecret(msg);
    case "file_check": return handleFileCheck(msg);
    case "file_read": return handleFileRead(msg);
    case "HELLO":
      extensionInfo = { ...extensionInfo, ...(msg.info || {}) };
      log("extension hello:", JSON.stringify(extensionInfo));
      broadcastExtensionInfo();
      if (hub) socketSend(hub, { type: "browser_info", info: extensionInfo });
      if (extensionInfo.id && !savedDefault()) saveDefault(extensionInfo.id);
      sendHostInfo();
      return;
    case "make_default":
      if (extensionInfo.id) saveDefault(extensionInfo.id);
      defaultChanged(null);
      return;
    case "BRIDGE_RESULT": {
      const p = pendingCalls.get(msg.id);
      if (!p) return;
      clearTimeout(p.timer);
      pendingCalls.delete(msg.id);
      socketSend(p.socket, { id: p.clientReqId, result: msg.result ?? errorResult("Empty result from browser"), browser: extensionInfo.id });
      return;
    }
    case "LOG":
      log("ext:", String(msg.text ?? "").slice(0, 500));
      return;
    case "PING":
      sendToExtension({ type: "PONG" });
      return;
  }
});

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
