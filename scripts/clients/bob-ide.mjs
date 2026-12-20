import os from "node:os";
import path from "node:path";
import { jsonConfigClient, readJson } from "./_json-config.mjs";

const home = os.homedir();
const file = path.join(home, ".bob", "settings", "mcp.json");

const client = jsonConfigClient({
  id: "bob-ide",
  label: "Bob IDE",
  file,
  detectDir: path.join(home, ".bob"),
  // Pre-approve the read-only tools on first install; after that the user's
  // own alwaysAllow list wins, unless they ask for every tool (--approve-all-tools).
  // Timeout: long enough for the slowest tool (browser_handoff waits ~610 s). 600 was our old default,
  // too short for a hand-off, so it is raised; any other value the user set is kept.
  entry: (s, prev) => ({
    command: s.command, args: s.args, disabled: false,
    timeout: prev.timeout == null || prev.timeout === 600 ? s.toolTimeoutSec : prev.timeout,
    alwaysAllow: s.approveAll ? [...new Set([...(prev.alwaysAllow ?? []), ...s.allTools])] : (prev.alwaysAllow ?? s.readOnlyTools),
  }),
});

export default {
  ...client,
  /** How many of the server's tools Bob IDE runs without asking. */
  approvals(s) {
    const allowed = new Set(readJson(file, {})?.mcpServers?.[s.name]?.alwaysAllow ?? []);
    return { approved: s.allTools.filter((t) => allowed.has(t)).length, total: s.allTools.length };
  },
};
