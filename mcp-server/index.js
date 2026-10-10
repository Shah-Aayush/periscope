#!/usr/bin/env node
"use strict";
/**
 * Periscope MCP server.
 *
 * The MCP client (an IDE or CLI agent) starts this over stdio. It forwards tool calls to
 * the Periscope native host through a local socket, and the host relays them to
 * the Chrome extension, where every tool actually runs.
 *
 * MCP stdio transport: one JSON-RPC message per line, UTF-8, no embedded
 * newlines (https://modelcontextprotocol.io/specification/2025-06-18/basic/transports).
 * Nothing but protocol messages may be written to stdout; diagnostics go to stderr.
 *
 * Zero dependencies on purpose: `node mcp-server/index.js` works from a clone.
 */

const net = require("net");
const os = require("os");
const path = require("path");
const { randomUUID } = require("crypto");
const { bridgePath } = require("../shared/bridge-path");
const { TOOLS, TOOL_TIMEOUTS } = require("./tools");

const SERVER_VERSION = "5.11.1";
const PIPE_PATH = bridgePath();
const SUPPORTED_PROTOCOLS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];

function debug(...parts) {
  if (process.env.PERISCOPE_DEBUG) process.stderr.write(`[periscope-mcp] ${parts.join(" ")}\n`);
}

// ── Bridge client ────────────────────────────────────────────────────────────

/** The workspace this server runs for (its folder name), or "" when started from home or a system folder. */
function projectName() {
  const cwd = path.resolve(process.env.PERISCOPE_PROJECT_DIR || process.cwd());
  if (cwd === path.resolve(os.homedir()) || cwd === path.parse(cwd).root || /[\\/](system32|windows)$/i.test(cwd)) return "";
  return path.basename(cwd).slice(0, 40);
}

let socket = null;
let socketBuf = "";
const pending = new Map(); // id -> resolve
const connectWaiters = new Set();

function connectBridge() {
  const s = net.createConnection(PIPE_PATH);
  s.setEncoding("utf8");
  s.on("connect", () => {
    socket = s;
    debug("connected to", PIPE_PATH);
    s.write(JSON.stringify({ type: "hello", clientId: `mcp-${process.pid}`, project: projectName() }) + "\n");
    for (const w of connectWaiters) w();
    connectWaiters.clear();
  });
  s.on("data", (chunk) => {
    socketBuf += chunk;
    const lines = socketBuf.split("\n");
    socketBuf = lines.pop() ?? "";
    for (const line of lines) {
      if (!line.trim()) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      if (msg.type === "extension") continue;
      const resolve = pending.get(msg.id);
      if (resolve) { pending.delete(msg.id); resolve(msg.result); }
    }
  });
  s.on("error", () => {});
  s.on("close", () => {
    if (socket === s) socket = null;
    socketBuf = "";
    for (const resolve of pending.values()) resolve(textResult("The browser connection closed while this call was running.", true));
    pending.clear();
    setTimeout(connectBridge, 1500);
  });
}

function waitForBridge(ms) {
  if (socket) return Promise.resolve(true);
  return new Promise((resolve) => {
    const done = () => { clearTimeout(t); resolve(true); };
    const t = setTimeout(() => { connectWaiters.delete(done); resolve(false); }, ms);
    connectWaiters.add(done);
  });
}

function bridgeRequest(payload, timeoutMs) {
  return new Promise((resolve) => {
    const id = randomUUID();
    const timer = setTimeout(() => {
      if (!pending.has(id)) return;
      pending.delete(id);
      resolve(textResult(`Timed out after ${Math.round(timeoutMs / 1000)}s waiting for the browser.`, true));
    }, timeoutMs + 2000);
    pending.set(id, (r) => { clearTimeout(timer); resolve(r); });
    socket.write(JSON.stringify({ id, ...payload, timeoutMs }) + "\n");
  });
}

const NOT_CONNECTED = [
  "Periscope cannot reach the browser.",
  "Check that:",
  "1. Chrome is open and the Periscope extension is enabled (chrome://extensions).",
  "2. The native host is installed: run `node scripts/setup.mjs` in the periscope repo.",
  "3. Run `node scripts/setup.mjs --doctor` to see exactly which step is failing.",
].join("\n");

function textResult(text, isError = false) {
  return { content: [{ type: "text", text }], ...(isError ? { isError: true } : {}) };
}

async function callTool(name, args) {
  const connected = await waitForBridge(4000);
  if (!connected) {
    if (name === "browser_status") return textResult(`Not connected.\nBridge: ${PIPE_PATH}\n\n${NOT_CONNECTED}`, true);
    return textResult(NOT_CONNECTED, true);
  }
  const timeoutMs = TOOL_TIMEOUTS[name] ?? 90000;
  const result = await bridgeRequest({ type: "call", name, args }, timeoutMs);
  if (!result || !Array.isArray(result.content)) return textResult("The browser returned an empty result.", true);
  return result;
}

// ── JSON-RPC over stdio ──────────────────────────────────────────────────────

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + "\n");
}

function reply(id, result) { send({ jsonrpc: "2.0", id, result }); }
function replyError(id, code, message) { send({ jsonrpc: "2.0", id, error: { code, message } }); }

const toolNames = new Set(TOOLS.map((t) => t.name));

async function handle(msg) {
  if (!msg || typeof msg !== "object") return;
  const { id, method, params } = msg;
  const isRequest = id !== undefined && id !== null && typeof method === "string";
  if (!isRequest) return; // notifications (initialized, cancelled, ...) and stray responses

  switch (method) {
    case "initialize": {
      const requested = params?.protocolVersion;
      const protocolVersion = SUPPORTED_PROTOCOLS.includes(requested) ? requested : SUPPORTED_PROTOCOLS[0];
      return reply(id, {
        protocolVersion,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "periscope", title: "Periscope", version: SERVER_VERSION },
        instructions:
          "Periscope controls the user's real Chrome browser (their tabs, their logins). " +
          "Start with browser_snapshot to get element refs, then act with browser_click / browser_type using those refs. " +
          "Use browser_console and browser_network to debug a web app, and browser_handoff when the user must do something themselves (sign in, MFA, CAPTCHA).",
      });
    }
    case "ping":
      return reply(id, {});
    case "tools/list":
      return reply(id, { tools: TOOLS });
    case "tools/call": {
      const name = params?.name;
      if (!toolNames.has(name)) return replyError(id, -32602, `Unknown tool: ${name}`);
      try {
        return reply(id, await callTool(name, params?.arguments ?? {}));
      } catch (err) {
        return reply(id, textResult(`Periscope error: ${err.message}`, true));
      }
    }
    case "resources/list":
      return reply(id, { resources: [] });
    case "resources/templates/list":
      return reply(id, { resourceTemplates: [] });
    case "prompts/list":
      return reply(id, { prompts: [] });
    default:
      return replyError(id, -32601, `Method not found: ${method}`);
  }
}

let stdinBuf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  stdinBuf += chunk;
  let nl;
  while ((nl = stdinBuf.indexOf("\n")) !== -1) {
    const line = stdinBuf.slice(0, nl).replace(/\r$/, "");
    stdinBuf = stdinBuf.slice(nl + 1);
    if (!line.trim()) continue;
    let msg;
    try { msg = JSON.parse(line); }
    catch { send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }); continue; }
    if (Array.isArray(msg)) msg.forEach((m) => handle(m));
    else handle(msg);
  }
});
process.stdin.on("end", () => process.exit(0));

// stdin EOF is not always delivered on Windows when the IDE dies, so also
// watch the parent process and exit with it instead of lingering as an orphan.
const parentPid = process.ppid;
setInterval(() => {
  try { process.kill(parentPid, 0); } catch { process.exit(0); }
}, 15000).unref();

connectBridge();
