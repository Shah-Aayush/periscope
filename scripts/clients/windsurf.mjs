import os from "node:os";
import path from "node:path";
import { jsonConfigClient } from "./_json-config.mjs";

const home = os.homedir();
export default jsonConfigClient({
  id: "windsurf",
  label: "Windsurf",
  file: path.join(home, ".codeium", "windsurf", "mcp_config.json"),
  detectDir: path.join(home, ".codeium", "windsurf"),
  entry: (s) => ({ command: s.command, args: s.args }),
});
