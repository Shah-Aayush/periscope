import os from "node:os";
import path from "node:path";
import { jsonConfigClient } from "./_json-config.mjs";

const home = os.homedir();
export default jsonConfigClient({
  id: "cursor",
  label: "Cursor",
  file: path.join(home, ".cursor", "mcp.json"),
  detectDir: path.join(home, ".cursor"),
  entry: (s) => ({ command: s.command, args: s.args }),
});
