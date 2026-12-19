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
 *   host -> client   { id, result }                 result = MCP CallToolResult
 *   host -> client   { type: "extension", info }    sent on connect and on change
 *
 *   host -> ext      { type: "BRIDGE_CALL", id, name, args }
 *   ext  -> host     { type: "BRIDGE_RESULT", id, result }
 *   ext  -> host     { type: "HELLO", info }
 *   ext  -> host     { id, type: "chat", prompt, session?, fullPrompt? }   session: conversation key; fullPrompt: sent instead when that session is new
 *   ext  -> host     { type: "chat_end", session }           that conversation is over
 *   ext  -> host     { id, type: "secret_deliver", argv, value }   approved by the user; reply { ok, chars } or { ok: false, reason }
 *   ext  -> host     { id, type: "file_check", path, roots }       reply { ok, name, size, mime, id, ... } or { ok: false, reason }
 *   ext  -> host     { id, type: "file_read", path, roots, fileId } approved; "file_chunk" { id, data } messages, then the reply
 *   host -> ext      { id, type: "reply", result }
 *
 * The secret and file messages come only from the extension (Chrome native
 * messaging), never from the bridge socket, and nothing about their values is
 * ever logged.
 */

const fs = require("fs");
const net = require("net");
const { bridgePath, stateDir, logPath } = require("../shared/bridge-path");
const { resolveChat, runChatSession, warmChat, endChat, checkChat, describeChat, shellEnvReady, BRAND } = require("./chat");
const handover = require("./handover");

const HOST_VERSION = "5.15.0";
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

function handleClientMessage(socket, msg, client = {}) {
  if (msg.type === "status") {
    socketSend(socket, {
      id: msg.id,
      result: { connected: true, hostVersion: HOST_VERSION, hostPid: process.pid, pipe: PIPE_PATH, clients: clients.size, extension: extensionInfo },
    });
    return;
  }
  if (msg.type === "restart") {
    // After setup, so Chrome runs the new code with a freshly read shell profile.
    log("restart requested");
    socketSend(socket, { id: msg.id, result: { restarting: true, hostPid: process.pid } });
    setTimeout(shutdown, 200);
    return;
  }
  if (msg.type === "call") {
    const callId = nextCallId++;
    const timeoutMs = Math.min(Math.max(Number(msg.timeoutMs) || 120000, 1000), 600000);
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
        project = typeof msg.project === "string" ? msg.project.slice(0, 40) : "";
        clients.set(clientId, socket);
        log("client connected:", clientId);
        socketSend(socket, { type: "extension", info: extensionInfo });
        continue;
      }
      handleClientMessage(socket, msg, { id: clientId, project });
    }
  });

  socket.on("close", () => {
    clearTimeout(helloTimer);
    if (clientId && clients.get(clientId) === socket) {
      clients.delete(clientId);
      sendToExtension({ type: "BRIDGE_CLIENT_GONE", client: clientId, project });
    }
    for (const [callId, p] of pendingCalls) {
      if (p.socket === socket) { clearTimeout(p.timer); pendingCalls.delete(callId); }
    }
  });
}

/**
 * Several hosts can run at once (one per Chrome profile, or a new one starting
 * while the old one exits). The first one owns the socket; the others wait and
 * take over when it goes away. On macOS/Linux a leftover socket file from a
 * crashed host is detected by trying to connect to it.
 */
function tryListen() {
  if (ownsBridge) return;
  const listen = () => {
    server = net.createServer(onClientConnection);
    server.on("error", (err) => {
      server = null;
      if (err.code === "EADDRINUSE" || err.code === "EACCES") {
        setTimeout(tryListen, 3000);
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

  if (process.platform === "win32") { listen(); return; }

  ensureStateDir();
  if (!fs.existsSync(PIPE_PATH)) { listen(); return; }
  const probe = net.createConnection(PIPE_PATH);
  probe.once("connect", () => { probe.destroy(); setTimeout(tryListen, 3000); }); // live owner
  probe.once("error", () => { try { fs.unlinkSync(PIPE_PATH); } catch {} listen(); }); // stale file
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
      sendToExtension({ type: "HOST_INFO", info: { hostVersion: HOST_VERSION, pipe: PIPE_PATH, chat: describeChat(resolveChat()), node: process.version } });
      return;
    case "BRIDGE_RESULT": {
      const p = pendingCalls.get(msg.id);
      if (!p) return;
      clearTimeout(p.timer);
      pendingCalls.delete(msg.id);
      socketSend(p.socket, { id: p.clientReqId, result: msg.result ?? errorResult("Empty result from browser") });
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
