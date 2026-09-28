// Probe: what breaks when the Chrome window is minimized (page hidden)?
import path from "node:path";
import { spawnSync } from "node:child_process";
import { REPO, TEST_PIPE, sleep, startServer, launchChrome, stopChrome, loadExtension, cdpConnect, mcpClient, textOf } from "./lib.mjs";
const env = { PERISCOPE_PIPE: TEST_PIPE, PERISCOPE_CHAT: "bob", PERISCOPE_CHAT_BIN: path.join(REPO, "tests/e2e/fixtures/bob.cmd") };
spawnSync(process.execPath, [path.join(REPO, "scripts", "setup.mjs"), "--clients", "none"]);
const server = await startServer(8765);
const chrome = await launchChrome({ env });
await loadExtension(chrome);
const mcp = await mcpClient(env);
for (let i = 0; i < 20; i++) { const r = await mcp.callTool({ name: "browser_status", arguments: {} }); if (!r.isError) break; await sleep(500); }
const call = async (name, args, ms = 25000) => {
  const t = Date.now();
  const r = await Promise.race([mcp.callTool({ name, arguments: args }, undefined, { timeout: ms + 5000 }), sleep(ms).then(() => ({ timeout: true }))]);
  console.log(`${name.padEnd(22)} ${String(Date.now() - t).padStart(6)}ms ${r.timeout ? "HUNG (>" + ms / 1000 + "s)" : (r.isError ? "ERR " : "ok  ") + textOf(r).split("\n")[0].slice(0, 90)}`);
  return r;
};
await call("browser_navigate", { url: "http://127.0.0.1:8765/playground/" });
const b = await cdpConnect(chrome.version.webSocketDebuggerUrl);
const { targetInfos } = await b.send("Target.getTargets");
const pageT = targetInfos.find((t) => t.type === "page" && t.url.includes("playground"));
const { windowId } = await b.send("Browser.getWindowForTarget", { targetId: pageT.targetId });
for (const state of ["normal", "minimized"]) {
  await b.send("Browser.setWindowBounds", { windowId, bounds: { windowState: state } });
  await sleep(1500);
  console.log(`\n== window ${state} ==`);
  await call("browser_evaluate", { expression: "document.visibilityState" });
  await call("browser_hover", { selector: ".menu button" });
  await call("browser_find", { query: "Export CSV" });
  await call("browser_fill_form", { fields: [{ selector: "#name", value: "Ada" }] });
  await call("browser_click", { selector: "#notify" });
  await call("browser_resize", { preset: "mobile" });
  await call("browser_resize", { preset: "reset" });
  await call("browser_screenshot", {});
  await call("browser_screenshot", { fullPage: true });
}
await b.send("Browser.setWindowBounds", { windowId, bounds: { windowState: "normal" } });
await mcp.close(); await stopChrome(chrome); server.close(); process.exit(0);
