"use strict";
// Gemini CLI in headless mode. Uses the documented single-object JSON output
// (--output-format json), so the answer arrives in one piece, not streamed.
const path = require("path");
const os = require("os");

module.exports = {
  id: "gemini",
  label: "Gemini CLI",
  install: "Install the Gemini CLI and run `gemini` once to sign in.",
  command: "gemini",
  candidates: (home = os.homedir()) => process.platform === "win32"
    ? [path.join(process.env.APPDATA || "", "npm", "gemini.cmd")]
    : ["/opt/homebrew/bin/gemini", "/usr/local/bin/gemini", path.join(home, ".local", "bin", "gemini")],
  versionArgs: ["--version"],
  invocation: (prompt) => ({ args: ["--output-format", "json"], stdin: prompt }),
  parser(emit, fail) {
    let buf = "";
    return {
      line(line) { buf += `${line}\n`; },
      end() {
        const start = buf.indexOf("{");
        if (start < 0) return;
        try {
          const o = JSON.parse(buf.slice(start));
          if (o.error) fail(o.error.message ?? String(o.error));
          else if (o.response) emit(o.response);
        } catch {}
      },
    };
  },
  authError: /auth|login|credential|api key/i,
};
