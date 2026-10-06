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
