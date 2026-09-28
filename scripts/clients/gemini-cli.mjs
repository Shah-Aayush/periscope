import os from "node:os";
import path from "node:path";
import { jsonConfigClient } from "./_json-config.mjs";

const home = os.homedir();
export default jsonConfigClient({
  id: "gemini-cli",
  label: "Gemini CLI",
  file: path.join(home, ".gemini", "settings.json"),
  detectDir: path.join(home, ".gemini"),
  entry: (s) => ({ command: s.command, args: s.args }),
});
