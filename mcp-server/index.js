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

const SERVER_VERSION = "5.16.0";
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
// The Chrome profile this session works in: the one that answered its first
// call, or the one picked with browser_profiles. It never changes by itself.
let profile = null;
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
      if (resolve) { pending.delete(msg.id); resolve(msg); }
    }
  });
  s.on("error", () => {});
  s.on("close", () => {
    if (socket === s) socket = null;
    socketBuf = "";
    for (const resolve of pending.values()) resolve({ result: textResult("The browser connection closed while this call was running.", true) });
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
      resolve({ result: textResult(`Timed out after ${Math.round(timeoutMs / 1000)}s waiting for the browser.`, true) });
    }, timeoutMs + 2000);
    pending.set(id, (r) => { clearTimeout(timer); resolve(r); });
    if (!socket) { pending.get(id)({ result: textResult(NOT_CONNECTED, true) }); pending.delete(id); return; }
    socket.write(JSON.stringify({ id, ...payload, timeoutMs }) + "\n");
  });
}

const PROFILE_WAIT_MS = 6000;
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

// ── Chrome profiles ──────────────────────────────────────────────────────────

const label = (b) => (b.name ? `"${b.name}" (${b.id})` : b.id);

function profileLines(browsers) {
  return browsers.map((b) => `- ${label(b)}${b.default ? ", default" : ""}${b.id === profile ? ", in use by this session" : ""}, extension ${b.version ?? "?"}`).join("\n");
}

/** { browsers, defaultMissing }, or null from a helper that does not know profiles yet. */
async function connectedProfiles() {
  const { result } = await bridgeRequest({ type: "browsers" }, 3000);
  return Array.isArray(result?.browsers) ? result : null;
}

async function profilesTool({ action = "list", profile: wanted } = {}) {
  const got = await connectedProfiles();
  if (!got) return textResult("This Periscope helper does not support several Chrome profiles yet. Ask the user to run `node scripts/setup.mjs` in the periscope folder and to reload Periscope in chrome://extensions in each profile.", true);
  const { browsers } = got;
  if (!browsers.length) return textResult("No Chrome profile has reported its id. Ask the user to reload Periscope in chrome://extensions.", true);
  if (action === "list") return textResult(`${browsers.length} Chrome profile${browsers.length === 1 ? "" : "s"} connected:\n${profileLines(browsers)}`);
  if (action !== "use") return textResult(`Unknown action ${action}. Use list or use.`, true);
  const key = String(wanted ?? "").trim().toLowerCase();
  if (!key) return textResult(`Pass profile: the id or name of one of these:\n${profileLines(browsers)}`, true);
  const byId = browsers.filter((b) => b.id.toLowerCase() === key);
  const hits = byId.length ? byId : browsers.filter((b) => b.name.toLowerCase() === key);
  if (hits.length > 1) return textResult(`More than one connected profile is called ${wanted}. Pass the id instead:\n${profileLines(hits)}`, true);
  if (!hits.length) return textResult(`No connected Chrome profile is called ${wanted}. Connected:\n${profileLines(browsers)}`, true);
  profile = hits[0].id;
  return textResult(`This session now works in Chrome profile ${label(hits[0])}. Its tabs and logins are separate: call browser_tabs to see them, and do not reuse tab ids or refs from the other profile.`);
}

function profileGone(browsers = []) {
  return textResult([
    `The Chrome profile this session works in (${profile}) is not connected, so nothing was done.`,
    browsers.length ? `Connected now:\n${profileLines(browsers)}` : "No other profile is connected.",
    "Ask the user to open that profile's window. To work in another profile instead, which has other logins, call browser_profiles with action \"use\".",
  ].join("\n"), true);
}

async function callTool(name, args) {
  const connected = await waitForBridge(4000);
  if (!connected) {
    if (name === "browser_status") return textResult(`Not connected.\nBridge: ${PIPE_PATH}\n\n${NOT_CONNECTED}`, true);
    return textResult(NOT_CONNECTED, true);
  }
  if (name === "browser_profiles") return profilesTool(args);
  const timeoutMs = TOOL_TIMEOUTS[name] ?? 90000;
  const giveUp = Date.now() + PROFILE_WAIT_MS;
  let r;
  for (;;) {
    r = await bridgeRequest({ type: "call", name, args, ...(profile ? { browser: profile } : {}) }, timeoutMs);
    if (r.error !== "browser_not_connected") break;
    // It may only be reconnecting (extension reloaded, or another helper took over).
    if (Date.now() > giveUp) return profileGone(r.browsers);
    await new Promise((res) => setTimeout(res, 500));
    if (!(await waitForBridge(4000))) return textResult(NOT_CONNECTED, true);
  }
  const { result } = r;
  if (!result || !Array.isArray(result.content)) return textResult("The browser returned an empty result.", true);
  const first = !profile && !!r.browser;
  if (first) profile = r.browser;
  if (first || name === "browser_status") {
    const got = await connectedProfiles();
    const mine = got?.browsers.find((b) => b.id === profile);
    if (mine && first && got.defaultMissing) {
      result.content.push({ type: "text", text: `Note: the user's default Chrome profile is not connected, so this session works in profile ${label(mine)}, which may have other logins. If that is not the one the user meant, stop and ask.` });
    } else if (mine && name === "browser_status" && got.browsers.length > 1) {
      result.content.push({ type: "text", text: `Chrome profile: ${label(mine)}, one of ${got.browsers.length} connected (browser_profiles lists them).` });
    }
  }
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
        // The client adds this to every turn, so it stays short; the tool
        // descriptions carry the details.
        instructions:
          "Drives the user's real Chrome (their tabs and logins). " +
          "Call browser_snapshot for element refs before you click or type, and browser_handoff when the user must act themselves.",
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
