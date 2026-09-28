"use strict";
// IBM Bob Shell: `bob -o stream-json`, prompt on stdin.
const path = require("path");
const os = require("os");

module.exports = {
  id: "bob",
  label: "Bob Shell",
  install: "Install Bob Shell, then run `bob` once in a terminal to sign in.",
  command: "bob",
  candidates: (home = os.homedir()) => process.platform === "win32"
    ? [path.join(process.env.APPDATA || "", "npm", "bob.cmd"), path.join(process.env.LOCALAPPDATA || "", "IBM", "bob", "bin", "bob.exe"), path.join(home, ".bob", "bin", "bob.exe")]
    : ["/opt/homebrew/bin/bob", "/usr/local/bin/bob", path.join(home, ".local", "bin", "bob"), path.join(home, ".bob", "bin", "bob"), "/usr/bin/bob"],
  versionArgs: ["--version"],
  invocation: (prompt) => ({ args: ["-o", "stream-json"], stdin: prompt }),
  // One JSON object per line; assistant text arrives as message deltas.
  parser(emit) {
    let gotText = false;
    let thinking = false;
    return {
      line(line) {
        let o;
        try { o = JSON.parse(line); } catch { return; }
        if (o.type === "message" && o.role === "assistant" && o.delta && o.content) {
          const t = o.content;
          if (t.includes("<thinking>")) thinking = true;
          if (t.includes("</thinking>")) { thinking = false; return; }
          if (thinking || t.startsWith("[using tool") || t.startsWith("---output---")) return;
          if (t.trim()) gotText = true;
          emit(t);
        }
        if (o.type === "tool_result" && o.output?.trim() && !gotText) { gotText = true; emit(o.output.trim()); }
      },
    };
  },
  authError: /auth|login|credential|unauthori[sz]ed/i,
};
