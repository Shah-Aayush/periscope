"use strict";
// Simon Willison's `llm` CLI: prompt on stdin, answer streamed as plain text.
const path = require("path");
const os = require("os");

module.exports = {
  id: "llm",
  label: "llm",
  install: "Install `llm` (pipx install llm) and set a key with `llm keys set`.",
  command: "llm",
  candidates: (home = os.homedir()) => process.platform === "win32"
    ? [path.join(home, ".local", "bin", "llm.exe")]
    : [path.join(home, ".local", "bin", "llm"), "/opt/homebrew/bin/llm", "/usr/local/bin/llm"],
  versionArgs: ["--version"],
  invocation: (prompt, cfg = {}) => ({ args: cfg.model ? ["-m", cfg.model] : [], stdin: prompt }),
  plainText: true,
  authError: /key|auth/i,
};
