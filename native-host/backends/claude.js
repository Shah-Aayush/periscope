"use strict";
// Claude Code CLI in print mode. Token deltas come as stream_event/text_delta
// (needs --verbose and --include-partial-messages); the final "result" event
// carries the whole answer and is used if no deltas arrived.
const path = require("path");
const os = require("os");

module.exports = {
  id: "claude",
  label: "Claude Code",
  install: "Install Claude Code and run `claude` once to sign in.",
  command: "claude",
  candidates: (home = os.homedir()) => process.platform === "win32"
    ? [path.join(process.env.APPDATA || "", "npm", "claude.cmd"), path.join(home, ".local", "bin", "claude.exe")]
    : [path.join(home, ".local", "bin", "claude"), "/opt/homebrew/bin/claude", "/usr/local/bin/claude", path.join(home, ".claude", "local", "claude")],
  versionArgs: ["--version"],
  // Prompt goes in argv; one turn, so it answers instead of running tools.
  invocation: (prompt) => ({
    args: ["-p", prompt, "--output-format", "stream-json", "--verbose", "--include-partial-messages", "--max-turns", "1"],
    stdin: "",
  }),
  parser(emit, fail) {
    let streamed = false;
    return {
      line(line) {
        let o;
        try { o = JSON.parse(line); } catch { return; }
        if (o.type === "stream_event" && o.event?.type === "content_block_delta" && o.event.delta?.type === "text_delta") {
          streamed = true;
          emit(o.event.delta.text);
        } else if (o.type === "result") {
          if (o.is_error) fail(String(o.result || o.subtype || "Claude Code returned an error"));
          else if (!streamed && o.result) emit(o.result);
        }
      },
    };
  },
  authError: /login|log in|auth|api key|unauthori[sz]ed|credit/i,
};
