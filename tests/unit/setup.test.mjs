// Setup helpers: how Periscope is added to an MCP client's config file.
import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

test("a JSON-config client is added and removed without touching other servers", async () => {
  const { jsonConfigClient } = await import(pathToFileURL(path.join(REPO, "scripts", "clients", "_json-config.mjs")));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pcl-"));
  const file = path.join(dir, "mcp.json");
  fs.writeFileSync(file, JSON.stringify({ mcpServers: { other: { command: "x" } } }));
  const cl = jsonConfigClient({ id: "t", label: "T", file, detectDir: dir, entry: (s) => ({ command: s.command, args: s.args }) });
  const server = { name: "periscope", command: "node", args: ["/p/index.js"], script: "/p/index.js" };
  cl.register(server);
  const cfg = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(cfg.mcpServers.other.command, "x", "must keep the user's other servers");
  assert.deepEqual(cfg.mcpServers.periscope.args, ["/p/index.js"]);
  assert.equal(cl.check(server).ok, true);
  assert.equal(cl.unregister("periscope"), true);
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).mcpServers.periscope, undefined);
  fs.writeFileSync(file, "{ // comment\n}");
  assert.throws(() => cl.register(server), /not valid JSON/);
});

test("an empty config file counts as a new one", async () => {
  const { jsonConfigClient } = await import(pathToFileURL(path.join(REPO, "scripts", "clients", "_json-config.mjs")));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pcl-"));
  const file = path.join(dir, "mcp.json");
  fs.writeFileSync(file, "  \n");
  const cl = jsonConfigClient({ id: "t", label: "T", file, detectDir: dir, entry: (s) => ({ command: s.command, args: s.args }) });
  cl.register({ name: "periscope", command: "node", args: ["/p/i.js"], script: "/p/i.js" });
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")).mcpServers.periscope.args, ["/p/i.js"]);
});

test("Bob IDE: timeout covers the slowest tool, and the old 600 s default is raised", async () => {
  const bob = (await import(pathToFileURL(path.join(REPO, "scripts", "clients", "bob-ide.mjs")))).default;
  const server = { command: "node", args: ["/p/i.js"], readOnlyTools: [], toolTimeoutSec: 620 };
  const fresh = bob.entry(server, {});
  assert.equal(fresh.timeout, server.toolTimeoutSec);
  assert.ok(fresh.timeout > 610);
  assert.equal(bob.entry(server, { timeout: 600 }).timeout, server.toolTimeoutSec);
  assert.equal(bob.entry(server, { timeout: 900 }).timeout, 900);
});

test("Bob IDE: re-running setup keeps the user's own alwaysAllow and timeout", async () => {
  const bob = (await import(pathToFileURL(path.join(REPO, "scripts", "clients", "bob-ide.mjs")))).default;
  const server = { command: "node", args: ["/p/i.js"], readOnlyTools: ["browser_status", "browser_snapshot"] };
  assert.deepEqual(bob.entry(server, {}).alwaysAllow, ["browser_status", "browser_snapshot"], "first install pre-approves read-only tools");
  const again = bob.entry(server, { alwaysAllow: ["browser_status"], timeout: 120 });
  assert.deepEqual(again.alwaysAllow, ["browser_status"]);
  assert.equal(again.timeout, 120);
});

test("Bob IDE: --approve-all-tools adds every tool and keeps the user's own entries", async () => {
  const bob = (await import(pathToFileURL(path.join(REPO, "scripts", "clients", "bob-ide.mjs")))).default;
  const server = { command: "node", args: ["/p/i.js"], readOnlyTools: ["browser_status"], allTools: ["browser_status", "browser_click"], approveAll: true };
  assert.deepEqual(bob.entry(server, { alwaysAllow: ["browser_status", "other_tool"] }).alwaysAllow, ["browser_status", "other_tool", "browser_click"]);
  assert.deepEqual(bob.entry(server, {}).alwaysAllow, ["browser_status", "browser_click"]);
  assert.equal(typeof bob.approvals, "function");
});

// Codex CLI: setup goes through `codex mcp add/get/remove`. These tests put a
// stand-in `codex` first on PATH that edits $CODEX_HOME/config.toml the way the
// real one does (one explicit [mcp_servers.<name>] table per server, replaced
// whole on add) and logs each call.
const FAKE_CODEX = String.raw`#!/usr/bin/env node
const fs = require("fs"), path = require("path");
const file = path.join(process.env.CODEX_HOME, "config.toml");
fs.appendFileSync(path.join(process.env.CODEX_HOME, "calls.log"), process.argv.slice(2).join(" ") + "\n");
const [cmd, sub, name, ...rest] = process.argv.slice(2);
if (cmd === "--version") { console.log("codex-cli 0.0.0-test"); process.exit(0); }
const text = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
const lines = text.split(/(?<=\n)/);
const isHeader = (l) => /^\s*\[/.test(l);
const own = (l) => new RegExp("^\\[mcp_servers\\." + name + "(\\.|\\])").test(l.trim());
function block() {
  const s = lines.findIndex((l) => l.trim() === "[mcp_servers." + name + "]");
  if (s < 0) return null;
  let e = s + 1;
  while (e < lines.length && !(isHeader(lines[e]) && !own(lines[e]))) e++;
  return [s, e];
}
const b = block();
if (sub === "get") {
  if (!b) { console.error("No MCP server named '" + name + "' found."); process.exit(1); }
  const body = lines.slice(b[0] + 1, b[1]).join("");
  const val = (k) => { const m = body.match(new RegExp("^" + k + " = (.*)$", "m")); return m ? JSON.parse(m[1]) : undefined; };
  console.log(JSON.stringify({ name, enabled: val("enabled") ?? true, transport: { type: "stdio", command: val("command"), args: val("args") ?? [] } }));
} else if (sub === "add") {
  const [command, ...args] = rest.slice(rest.indexOf("--") + 1);
  const entry = "[mcp_servers." + name + "]\ncommand = " + JSON.stringify(command) + "\nargs = " + JSON.stringify(args) + "\n";
  if (b) lines.splice(b[0], b[1] - b[0], entry); else lines.push((text && !text.endsWith("\n\n") ? "\n" : "") + entry);
  fs.writeFileSync(file, lines.join(""));
} else if (sub === "remove") {
  if (b) { lines.splice(b[0], b[1] - b[0]); fs.writeFileSync(file, lines.join("")); console.log("Removed global MCP server '" + name + "'."); }
  else console.log("No MCP server named '" + name + "' found.");
}
`;

async function withFakeCodex(fn) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "pcodex-"));
  const bin = path.join(home, "bin");
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, "codex"), FAKE_CODEX, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, "fake-codex.js"), FAKE_CODEX);
  fs.writeFileSync(path.join(bin, "codex.cmd"), `@node "%~dp0fake-codex.js" %*\r\n`);
  const saved = { PATH: process.env.PATH, CODEX_HOME: process.env.CODEX_HOME };
  process.env.PATH = `${bin}${path.delimiter}${process.env.PATH}`;
  process.env.CODEX_HOME = home;
  try {
    const codex = (await import(pathToFileURL(path.join(REPO, "scripts", "clients", "codex.mjs")))).default;
    await fn({ codex, home, file: path.join(home, "config.toml"), calls: () => fs.readFileSync(path.join(home, "calls.log"), "utf8") });
  } finally {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
}

const CODEX_SERVER = { name: "periscope", command: "/usr/bin/node", args: ["/p/mcp-server/index.js"], script: "/p/mcp-server/index.js", toolTimeoutSec: 620 };

test("Codex CLI: fresh config gets the server and a tool timeout", { skip: process.platform === "win32" }, async () => {
  await withFakeCodex(async ({ codex, file }) => {
    assert.equal(codex.detect(), true);
    assert.equal(codex.check(CODEX_SERVER).ok, false);
    codex.register(CODEX_SERVER);
    assert.equal(fs.readFileSync(file, "utf8"),
      '[mcp_servers.periscope]\ntool_timeout_sec = 620.0\ncommand = "/usr/bin/node"\nargs = ["/p/mcp-server/index.js"]\n');
    assert.deepEqual(codex.check(CODEX_SERVER), { ok: true, detail: `codex mcp (${file})` });
  });
});

test("Codex CLI: other servers and settings are kept byte for byte, and a re-run is a no-op", { skip: process.platform === "win32" }, async () => {
  await withFakeCodex(async ({ codex, file, calls }) => {
    const before = '# my settings\nmodel = "o4"\n\n[mcp_servers.other]\ncommand = "x"  # keep me\n\n[mcp_servers.other.env]\nA = "1"\n';
    fs.writeFileSync(file, before);
    codex.register(CODEX_SERVER);
    const once = fs.readFileSync(file, "utf8");
    assert.ok(once.startsWith(before), "everything that was there stays as it was");
    // The user raises the timeout and adds a setting; setup runs again.
    fs.writeFileSync(file, once.replace("tool_timeout_sec = 620.0", "tool_timeout_sec = 900.0\nstartup_timeout_sec = 30"));
    const edited = fs.readFileSync(file, "utf8");
    codex.register(CODEX_SERVER);
    assert.equal(fs.readFileSync(file, "utf8"), edited, "re-run changes nothing");
    assert.equal(calls().split("\n").filter((l) => l.startsWith("mcp add")).length, 1, "codex mcp add runs only the first time");
  });
});

test("Codex CLI: a moved install is re-registered", { skip: process.platform === "win32" }, async () => {
  await withFakeCodex(async ({ codex, file }) => {
    codex.register({ ...CODEX_SERVER, args: ["/old/mcp-server/index.js"], script: "/old/mcp-server/index.js" });
    assert.match(codex.check(CODEX_SERVER).detail, /points at \/old\/mcp-server\/index.js/);
    codex.register(CODEX_SERVER);
    assert.equal(codex.check(CODEX_SERVER).ok, true);
    assert.equal((fs.readFileSync(file, "utf8").match(/tool_timeout_sec/g) ?? []).length, 1);
  });
});

test("Codex CLI: removal deletes only the periscope table", { skip: process.platform === "win32" }, async () => {
  await withFakeCodex(async ({ codex, file }) => {
    const other = '[mcp_servers.other]\ncommand = "x"\n';
    fs.writeFileSync(file, other);
    codex.register(CODEX_SERVER);
    assert.equal(codex.unregister("periscope"), true);
    assert.equal(fs.readFileSync(file, "utf8").trimEnd(), other.trimEnd());
    assert.equal(codex.unregister("periscope"), false, "nothing left to remove");
    assert.equal(codex.check(CODEX_SERVER).ok, false);
  });
});

test("Codex CLI: the timeout line goes only into the periscope table", async () => {
  const { withToolTimeout } = await import(pathToFileURL(path.join(REPO, "scripts", "clients", "codex.mjs")));
  const crlf = '[mcp_servers.other]\r\ncommand = "x"\r\n[mcp_servers."periscope"] # ours\r\ncommand = "n"\r\n[mcp_servers.periscope.env]\r\nA = "1"\r\n';
  assert.equal(withToolTimeout(crlf, "periscope", 620),
    '[mcp_servers.other]\r\ncommand = "x"\r\n[mcp_servers."periscope"] # ours\r\ntool_timeout_sec = 620.0\r\ncommand = "n"\r\n[mcp_servers.periscope.env]\r\nA = "1"\r\n');
  const set = '[mcp_servers.periscope]\ncommand = "n"\ntool_timeout_sec = 30\n';
  assert.equal(withToolTimeout(set, "periscope", 620), set, "the user's own value wins");
  const inline = '[mcp_servers]\nperiscope = { command = "n" }\n';
  assert.equal(withToolTimeout(inline, "periscope", 620), inline, "an inline table is left alone");
  assert.equal(withToolTimeout('[mcp_servers.periscope-dev]\n', "periscope", 620), '[mcp_servers.periscope-dev]\n');
});
