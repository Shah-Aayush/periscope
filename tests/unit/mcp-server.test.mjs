// MCP server protocol conformance: newline-delimited JSON-RPC over stdio.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const require = createRequire(import.meta.url);
const { TOOLS } = require(path.join(REPO, "mcp-server", "tools.js"));

function startServer() {
  const pipe = process.platform === "win32" ? `\\\\.\\pipe\\periscope-unit-${process.pid}` : path.join(REPO, "tests", `.unit-${process.pid}.sock`);
  const p = spawn(process.execPath, [path.join(REPO, "mcp-server", "index.js")], { env: { ...process.env, PERISCOPE_PIPE: pipe }, stdio: ["pipe", "pipe", "pipe"] });
  let buf = "";
  const waiting = new Map();
  const lines = [];
  p.stdout.setEncoding("utf8");
  p.stdout.on("data", (d) => {
    buf += d;
    let nl;
    while ((nl = buf.indexOf("\n")) !== -1) {
      const line = buf.slice(0, nl); buf = buf.slice(nl + 1);
      lines.push(line);
      const msg = JSON.parse(line); // every stdout line must be valid JSON
      waiting.get(msg.id)?.(msg);
    }
  });
  const request = (id, method, params) => new Promise((resolve) => {
    waiting.set(id, resolve);
    p.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
  });
  const notify = (method, params) => p.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
  return { p, request, notify, lines };
}

test("initialize negotiates a supported protocol version", async () => {
  const s = startServer();
  try {
    const r = await s.request(1, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } });
    assert.equal(r.result.protocolVersion, "2025-06-18");
    assert.ok(r.result.capabilities.tools);
    assert.equal(r.result.serverInfo.name, "periscope");
    const r2 = await s.request(2, "initialize", { protocolVersion: "1999-01-01" });
    assert.equal(r2.result.protocolVersion, "2025-11-25");
  } finally { s.p.kill(); }
});

test("notifications get no reply and tools/list returns every tool", async () => {
  const s = startServer();
  try {
    await s.request(1, "initialize", { protocolVersion: "2025-06-18" });
    s.notify("notifications/initialized");
    const r = await s.request(2, "tools/list");
    assert.equal(r.result.tools.length, TOOLS.length);
    assert.equal(s.lines.length, 2, "a notification must not produce output");
    for (const t of r.result.tools) {
      assert.match(t.name, /^browser_[a-z_]+$/);
      assert.equal(t.inputSchema.type, "object");
      assert.ok(t.description.length > 20, `${t.name} needs a real description`);
    }
  } finally { s.p.kill(); }
});

test("browser_handoff tells the agent what to do when the user turned it off", () => {
  const t = TOOLS.find((x) => x.name === "browser_handoff");
  assert.match(t.description, /turned off/);
  assert.match(t.description, /in chat/);
});

test("unknown method and unknown tool return JSON-RPC errors", async () => {
  const s = startServer();
  try {
    assert.equal((await s.request(1, "does/not/exist")).error.code, -32601);
    assert.equal((await s.request(2, "tools/call", { name: "nope", arguments: {} })).error.code, -32602);
    assert.deepEqual((await s.request(3, "ping")).result, {});
  } finally { s.p.kill(); }
});

test("a tool call with no browser answers with a helpful error, not a hang", async () => {
  const s = startServer();
  try {
    const t0 = Date.now();
    const r = await s.request(1, "tools/call", { name: "browser_snapshot", arguments: {} });
    assert.ok(Date.now() - t0 < 8000);
    assert.equal(r.result.isError, true);
    assert.match(r.result.content[0].text, /setup\.mjs --doctor/);
  } finally { s.p.kill(); }
});

test("MCP tool list matches the tools the extension implements", () => {
  const src = fs.readFileSync(path.join(REPO, "extension", "bg", "tools.js"), "utf8");
  const implemented = new Set([...src.matchAll(/^\s{2}async (browser_\w+)\(/gm)].map((m) => m[1]));
  const declared = new Set(TOOLS.map((t) => t.name));
  const serverOnly = ["browser_profiles"]; // answered by the MCP server itself
  assert.deepEqual([...declared].filter((n) => !implemented.has(n)), serverOnly, "declared in MCP but not implemented");
  assert.deepEqual([...implemented].filter((n) => !declared.has(n)), [], "implemented but not exposed over MCP");
});

test("every tool says whether it is read-only, and page-changing tools are marked destructive", () => {
  for (const t of TOOLS) {
    assert.equal(typeof t.annotations?.readOnlyHint, "boolean", `${t.name} has readOnlyHint`);
    if (!t.annotations.readOnlyHint) assert.equal(typeof t.annotations.destructiveHint, "boolean", `${t.name} has destructiveHint`);
  }
  const ann = Object.fromEntries(TOOLS.map((t) => [t.name, t.annotations]));
  for (const n of ["browser_click", "browser_type", "browser_navigate", "browser_fill_form", "browser_evaluate"]) {
    assert.equal(ann[n].destructiveHint, true, `${n} is destructive`);
  }
  for (const n of ["browser_snapshot", "browser_get_text", "browser_screenshot", "browser_console", "browser_network"]) {
    assert.equal(ann[n].readOnlyHint, true, `${n} is read-only`);
  }
});

test("server instructions stay short, since the client adds them to every turn", async () => {
  const s = startServer();
  const r = await s.request(1, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } });
  s.p.kill();
  assert.ok(r.result.instructions.length > 0);
  assert.ok(r.result.instructions.length <= 200, `instructions are ${r.result.instructions.length} characters`);
});
