// Codex CLI keeps MCP servers in $CODEX_HOME/config.toml (default ~/.codex) as
// [mcp_servers.<name>] tables. Its own `codex mcp add/get/remove` commands edit
// that file and keep the rest of it as it was, so use them.
//
// `codex mcp add` cannot set a tool timeout, and Codex gives up on a tool call
// after 60 s by default, which cuts off the tools that wait for the user (a
// hand-over waits up to 10 minutes). So after adding, setup puts one line,
// tool_timeout_sec, into the periscope table, and only when the user has not
// set one. Nothing outside that table is touched.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const IS_WIN = process.platform === "win32";
// On Windows `codex` is usually an npm .cmd shim, which needs a shell; pass one
// quoted command line (only fixed words and file paths, never user text).
const q = (s) => (IS_WIN ? `"${s}"` : s);
const run = (args) => (IS_WIN
  ? spawnSync(["codex", ...args].join(" "), { encoding: "utf8", shell: true, windowsHide: true, timeout: 30000 })
  : spawnSync("codex", args, { encoding: "utf8", windowsHide: true, timeout: 30000 }));

const configFile = () => path.join(process.env.CODEX_HOME || path.join(os.homedir(), ".codex"), "config.toml");

/** The server's entry as Codex reads it, or null when it has none. */
function get(name) {
  const r = run(["mcp", "get", name, "--json"]);
  if (r.status !== 0) return null;
  try { return JSON.parse(r.stdout); } catch { return null; }
}

const sameList = (a = [], b = []) => a.length === b.length && a.every((x, i) => x === b[i]);

/**
 * Adds `tool_timeout_sec = <seconds>` to the [mcp_servers.<name>] table of a
 * config.toml text, unless the table already has one. Returns the new text, or
 * the same text when there is nothing to do (no such table, or already set).
 * Only the line after the table header changes; every other byte is kept.
 */
export function withToolTimeout(text, name, seconds) {
  const lines = text.split(/(?<=\n)/);
  const n = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const header = new RegExp(`^\\s*\\[\\s*mcp_servers\\s*\\.\\s*("${n}"|'${n}'|${n})\\s*\\]\\s*(#.*)?\\r?\\n?$`);
  const start = lines.findIndex((l) => header.test(l));
  if (start < 0) return text;
  for (let i = start + 1; i < lines.length && !/^\s*\[/.test(lines[i]); i++) {
    if (/^\s*tool_timeout_sec\s*=/.test(lines[i])) return text;
  }
  const eol = lines[start].endsWith("\r\n") ? "\r\n" : "\n";
  if (!lines[start].endsWith("\n")) lines[start] += eol;
  lines.splice(start + 1, 0, `tool_timeout_sec = ${Number(seconds).toFixed(1)}${eol}`);
  return lines.join("");
}

function ensureToolTimeout(name, seconds) {
  if (!seconds) return;
  const file = configFile();
  let text;
  try { text = fs.readFileSync(file, "utf8"); } catch { return; }
  const next = withToolTimeout(text, name, seconds);
  if (next !== text) fs.writeFileSync(file, next);
}

export default {
  id: "codex",
  label: "Codex CLI",
  get where() { return `codex mcp (${configFile()})`; },
  detect: () => run(["--version"]).status === 0,
  register(server) {
    const cur = get(server.name);
    const t = cur?.transport;
    // Already pointing at this server: leave the entry alone, so settings the
    // user added to it (timeouts, tool lists) survive a re-run of setup.
    const current = t?.type === "stdio" && t.command === server.command && sameList(t.args, server.args) && cur.enabled !== false;
    if (!current) {
      const r = run(["mcp", "add", server.name, "--", q(server.command), ...server.args.map(q)]);
      if (r.status !== 0) throw new Error((r.stderr || r.stdout || "codex mcp add failed").trim());
    }
    ensureToolTimeout(server.name, server.toolTimeoutSec);
  },
  unregister(name) {
    if (!get(name)) return false; // `codex mcp remove` succeeds even when there is nothing to remove
    return run(["mcp", "remove", name]).status === 0;
  },
  check(server) {
    const cur = get(server.name);
    if (!cur) return { ok: false, detail: "not registered (codex mcp get failed)" };
    if (cur.enabled === false) return { ok: false, detail: `disabled in ${configFile()}` };
    const args = cur.transport?.args ?? [];
    if (!args.includes(server.script)) return { ok: false, detail: `points at ${args.join(" ")}; run setup again` };
    return { ok: true, detail: `codex mcp (${configFile()})` };
  },
};
