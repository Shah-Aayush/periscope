"use strict";
// Ollama, fully local. Needs a model name: `node scripts/setup.mjs --chat ollama:llama3.2`.
const path = require("path");
const os = require("os");

module.exports = {
  id: "ollama",
  label: "Ollama",
  install: "Install Ollama, pull a model (ollama pull llama3.2), then run setup with --chat ollama:llama3.2.",
  command: "ollama",
  candidates: () => process.platform === "win32"
    ? [path.join(process.env.LOCALAPPDATA || "", "Programs", "Ollama", "ollama.exe")]
    : ["/opt/homebrew/bin/ollama", "/usr/local/bin/ollama", "/usr/bin/ollama"],
  versionArgs: ["--version"],
  needsModel: true,
  invocation: (prompt, cfg = {}) => ({ args: ["run", cfg.model || "llama3.2", "--hidethinking", "--nowordwrap"], stdin: prompt }),
  plainText: true,
  authError: /$^/,
};
