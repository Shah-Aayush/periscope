// Claude Code keeps its MCP config in ~/.claude.json, which it rewrites while
// running, so use its own CLI instead of editing the file.
import { spawnSync } from "node:child_process";

const IS_WIN = process.platform === "win32";
// On Windows `claude` may be a .cmd shim, which needs a shell; pass one quoted
// command line (only fixed words and file paths, never user text).
const q = (s) => (IS_WIN ? `"${s}"` : s);
const run = (args) => (IS_WIN
  ? spawnSync(["claude", ...args].join(" "), { encoding: "utf8", shell: true, windowsHide: true, timeout: 30000 })
  : spawnSync("claude", args, { encoding: "utf8", windowsHide: true, timeout: 30000 }));

export default {
  id: "claude-code",
  label: "Claude Code",
  where: "claude mcp (user scope)",
  detect: () => run(["--version"]).status === 0,
  register(server) {
    run(["mcp", "remove", server.name, "--scope", "user"]);
    const r = run(["mcp", "add", "--scope", "user", server.name, "--", q(server.command), ...server.args.map(q)]);
    if (r.status !== 0) throw new Error((r.stderr || r.stdout || "claude mcp add failed").trim());
  },
  unregister(name) { return run(["mcp", "remove", name, "--scope", "user"]).status === 0; },
  check(server) {
    const r = run(["mcp", "get", server.name]);
    if (r.status !== 0) return { ok: false, detail: "not registered (claude mcp get failed)" };
    return r.stdout.includes(server.script) ? { ok: true, detail: "claude mcp, user scope" } : { ok: false, detail: "registered with a different path; run setup again" };
  },
};
