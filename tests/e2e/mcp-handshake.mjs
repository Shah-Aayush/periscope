import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
const t = new StdioClientTransport({ command: process.execPath, args: ["../mcp-server/index.js"], stderr: "inherit" });
const c = new Client({ name: "repro", version: "0" });
const timer = setTimeout(() => { console.log("RESULT: initialize timed out after 8s"); process.exit(1); }, 8000);
try { await c.connect(t); clearTimeout(timer); const r = await c.listTools(); console.log("RESULT: tools =", r.tools.map(x=>x.name).join(",")); await c.close(); }
catch (e) { console.log("RESULT: error", e.message); process.exit(1); }
