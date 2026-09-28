"use strict";
/**
 * Single source of truth for where the native host listens and where the MCP
 * server connects. Both processes require this file, so they can never drift.
 *
 * The path is derived from the OS user, not from $TMPDIR or $USER, because the
 * native host is launched by Chrome and the MCP server by the IDE, and those two
 * parents do not always hand down the same environment.
 */

const os = require("os");
const path = require("path");

function safeUserName() {
  let name = "";
  try { name = os.userInfo().username; } catch {}
  if (!name) name = process.env.USER || process.env.USERNAME || "user";
  return name.replace(/[^a-z0-9_-]/gi, "_");
}

/** Directory for runtime files (socket on macOS/Linux, logs everywhere). */
function stateDir() {
  if (process.env.PERISCOPE_STATE_DIR) return process.env.PERISCOPE_STATE_DIR;
  return path.join(os.homedir(), ".periscope");
}

function bridgePath() {
  if (process.env.PERISCOPE_PIPE) return process.env.PERISCOPE_PIPE;
  if (process.platform === "win32") return `\\\\.\\pipe\\periscope-${safeUserName()}`;
  return path.join(stateDir(), "bridge.sock");
}

function logPath(name) {
  return path.join(stateDir(), `${name}.log`);
}

module.exports = { bridgePath, stateDir, logPath, safeUserName };
