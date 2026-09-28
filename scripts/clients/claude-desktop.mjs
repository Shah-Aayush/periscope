import os from "node:os";
import path from "node:path";
import { jsonConfigClient } from "./_json-config.mjs";

const home = os.homedir();
const dir = process.platform === "win32" ? path.join(process.env.APPDATA ?? "", "Claude")
  : process.platform === "darwin" ? path.join(home, "Library", "Application Support", "Claude")
  : path.join(process.env.XDG_CONFIG_HOME ?? path.join(home, ".config"), "Claude");

export default jsonConfigClient({
  id: "claude-desktop",
  label: "Claude Desktop",
  file: path.join(dir, "claude_desktop_config.json"),
  detectDir: dir,
  entry: (s) => ({ command: s.command, args: s.args }),
});
