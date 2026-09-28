import os from "node:os";
import path from "node:path";
import { jsonConfigClient } from "./_json-config.mjs";

// VS Code keeps user-level MCP servers in <user dir>/mcp.json under "servers".
const home = os.homedir();
const userDir = process.platform === "win32" ? path.join(process.env.APPDATA ?? "", "Code", "User")
  : process.platform === "darwin" ? path.join(home, "Library", "Application Support", "Code", "User")
  : path.join(process.env.XDG_CONFIG_HOME ?? path.join(home, ".config"), "Code", "User");

export default jsonConfigClient({
  id: "vscode",
  label: "VS Code",
  file: path.join(userDir, "mcp.json"),
  detectDir: userDir,
  key: "servers",
  entry: (s) => ({ type: "stdio", command: s.command, args: s.args }),
});
