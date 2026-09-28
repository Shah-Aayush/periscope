import os from "node:os";
import path from "node:path";
import { jsonConfigClient } from "./_json-config.mjs";

const home = os.homedir();
export default jsonConfigClient({
  id: "bob-ide",
  label: "Bob IDE",
  file: path.join(home, ".bob", "settings", "mcp.json"),
  detectDir: path.join(home, ".bob"),
  // Pre-approve the read-only tools on first install; after that the user's
  // own alwaysAllow list wins.
  entry: (s, prev) => ({ command: s.command, args: s.args, disabled: false, timeout: prev.timeout ?? 600, alwaysAllow: prev.alwaysAllow ?? s.readOnlyTools }),
});
