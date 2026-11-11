"use strict";
// IBM Bob Shell 2.x, headless: `bob run -f stream-json`, prompt on stdin.
//
// Output is one JSON event per line. The parser reads assistant text from any
// of the shapes Bob Shell emits for it (streamed message content, the
// attempt_completion tool result, or the final result event) and never shows
// the echoed user prompt, thinking blocks or reasoning chunks.
const fs = require("fs");
const path = require("path");
const os = require("os");

function nvmBobs(home) {
  const base = path.join(home, ".nvm", "versions", "node");
  try {
    return fs.readdirSync(base)
      .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))
      .map((v) => path.join(base, v, "bin", "bob"));
  } catch { return []; }
}

// Bob keeps its read tools (scoped to Periscope's own work folder) and loses
// the rest.
const DISABLED_TOOL_GROUPS = ["edit", "execute", "browser", "artifact", "subtask", "subagent", "mode", "todo"];

const text = (v) => (typeof v === "string" ? v : Array.isArray(v) ? v.map((p) => (typeof p === "string" ? p : p?.text ?? "")).join("") : v?.text ?? "");

module.exports = {
  id: "bob",
  label: "Bob Shell",
  install: "Install Bob Shell 2 or later and set BOB_API_KEY in your shell profile.",
  command: "bob",
  minVersion: "2.0.0",
  // PATH comes first (see chat.js locate); these cover installs Chrome's
  // minimal PATH cannot see.
  candidates: (home = os.homedir()) => process.platform === "win32"
    ? [path.join(process.env.APPDATA || "", "npm", "bob.cmd"), path.join(process.env.LOCALAPPDATA || "", "IBM", "bob", "bin", "bob.exe")]
    : [...nvmBobs(home), path.join(home, ".local", "bin", "bob"), "/opt/homebrew/bin/bob", "/usr/local/bin/bob", "/usr/bin/bob"],
  versionArgs: ["--version"],
  // Every run only needs text back: Ask answers, and Act returns a plan that
  // Periscope carries out itself. Headless `bob run` runs tools without asking,
  // and the prompt holds untrusted page text, so the run is pinned to ask mode
  // with every tool group that could change files, run commands, browse or
  // hand off work turned off. --disable-mcp also skips starting the user's MCP
  // servers (some run in Docker) on every question, which is slow.
  invocation: (prompt) => ({
    args: [
      "run", "-f", "stream-json", "--accept-license",
      "--mode", "ask",
      "--disable-mcp", "--disable-subagents",
      "--disable-tool-groups", DISABLED_TOOL_GROUPS.join(","),
    ],
    stdin: prompt,
  }),
  // Long-lived sessions: `bob acp` (Agent Client Protocol). Measured on 2.0.5:
  // a session takes ~8 s to open once, then ~2 s per prompt, against ~11 s for
  // every `bob run`. --trust covers only Periscope's own work folder; ACP signs
  // in with BOBSHELL_API_KEY. No --auto-approve: Periscope rejects every tool
  // request, since the panel only needs answers.
  acp: {
    args: ["acp", "--accept-license", "--trust", "--disable-mcp", "--disable-subagents"],
    env: (env) => (env.BOBSHELL_API_KEY || !env.BOB_API_KEY ? {} : { BOBSHELL_API_KEY: env.BOB_API_KEY }),
  },
  parser(emit, fail) {
    let streamed = false;
    let thinking = false;
    const toolNames = new Map();
    const say = (t) => {
      if (!t) return;
      if (t.includes("<thinking>")) thinking = true;
      if (thinking) {
        if (!t.includes("</thinking>")) return;
        thinking = false;
        t = t.split("</thinking>").pop();
      }
      if (!t.trim() && !streamed) return;
      streamed = true;
      emit(t);
    };
    return {
      line(line) {
        let o;
        try { o = JSON.parse(line); } catch { return; }
        const type = o.type;
        if (type === "message" || type === "assistant") {
          if ((o.role ?? "assistant") !== "assistant") return; // the echoed prompt
          if (o.isReasoning) return; // Bob 2 streams its reasoning as flagged message chunks
          // "delta" is either the piece of text or just a true/false flag next to "content".
          const piece = o.delta && typeof o.delta !== "boolean" ? o.delta : (o.content ?? o.text);
          say(text(piece));
        } else if (type === "tool_use") {
          toolNames.set(o.tool_id ?? o.id, o.tool_name ?? o.name);
          if ((o.tool_name ?? o.name) === "attempt_completion" && !streamed) say(text(o.parameters?.result ?? o.input?.result));
        } else if (type === "tool_result") {
          const name = toolNames.get(o.tool_id ?? o.tool_use_id);
          if (name === "attempt_completion" && !streamed) say(text(o.output ?? o.content));
        } else if (type === "result") {
          if (o.is_error || o.status === "error" || o.subtype === "error") fail(text(o.error ?? o.result ?? o.message) || "Bob Shell reported an error");
          else if (!streamed) say(text(o.result ?? o.response ?? o.output));
        } else if (type === "error") {
          fail(text(o.message ?? o.error) || "Bob Shell reported an error");
        }
      },
    };
  },
  // Headless `bob run` authenticates with BOB_API_KEY only (measured on 2.0.5:
  // "Bob API key is required. Set BOB_API_KEY environment variable."). The
  // helper reads it from the user's login shell, see shellEnvReady in chat.js.
  requiredEnv: ["BOB_API_KEY"],
  authError: /auth|login|sign in|credential|unauthori[sz]ed|api key|expired/i,
  authHelp: "Bob Shell could not use your API key. Set a valid BOB_API_KEY in your shell profile (for example ~/.zshrc), check that `bob run \"hi\"` answers in a new terminal, then ask again.",
};
