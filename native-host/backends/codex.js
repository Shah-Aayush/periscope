"use strict";
// OpenAI Codex CLI: `codex exec --json`, prompt on stdin. Messages arrive whole
// in item.completed events (older versions used item_type/assistant_message).
const path = require("path");
const os = require("os");

module.exports = {
  id: "codex",
  label: "Codex CLI",
  install: "Install the Codex CLI and run `codex` once to sign in.",
  command: "codex",
  candidates: (home = os.homedir()) => process.platform === "win32"
    ? [path.join(process.env.APPDATA || "", "npm", "codex.cmd")]
    : ["/opt/homebrew/bin/codex", "/usr/local/bin/codex", path.join(home, ".local", "bin", "codex")],
  versionArgs: ["--version"],
  invocation: (prompt) => ({ args: ["exec", "--json", "--skip-git-repo-check", "-"], stdin: prompt }),
  parser(emit, fail) {
    return {
      line(line) {
        let o;
        try { o = JSON.parse(line); } catch { return; }
        const item = o.item ?? o.msg;
        const kind = item?.type ?? item?.item_type;
        if (o.type === "item.completed" && (kind === "agent_message" || kind === "assistant_message") && item.text) emit(item.text);
        if (o.type === "turn.failed" || o.type === "error") fail(o.error?.message ?? o.message ?? "Codex failed");
      },
    };
  },
  authError: /login|auth|api key|unauthori[sz]ed/i,
};
