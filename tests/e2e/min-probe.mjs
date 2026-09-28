import path from "node:path";
import { spawnSync } from "node:child_process";
import { REPO, EXT_ID, TEST_PIPE, sleep, startServer, launchChrome, stopChrome, loadExtension, cdpConnect, pageTargets } from "./lib.mjs";
const env = { PERISCOPE_PIPE: TEST_PIPE };
spawnSync(process.execPath, [path.join(REPO, "scripts", "setup.mjs"), "--clients", "none"]);
const server = await startServer(8765);
const chrome = await launchChrome({ env });
await loadExtension(chrome);
await sleep(1000);
const page = await cdpConnect((await pageTargets(chrome))[0].webSocketDebuggerUrl);
await page.send("Page.navigate", { url: "http://127.0.0.1:8765/playground/" });
await sleep(1500);
const sw = (await (await fetch(`http://127.0.0.1:${chrome.port}/json/list`)).json()).find((t) => t.type === "service_worker" && t.url.includes(EXT_ID));
const s = await cdpConnect(sw.webSocketDebuggerUrl);
const ev = async (e) => { const r = await s.send("Runtime.evaluate", { expression: `(async()=>{${e}})()`, awaitPromise: true, returnByValue: true }); return r.exceptionDetails ? "EXC " + (r.exceptionDetails.exception?.description ?? "") : r.result.value; };
const vis = async () => (await page.send("Runtime.evaluate", { expression: "document.visibilityState", returnByValue: true })).result.value;
const b = await cdpConnect(chrome.version.webSocketDebuggerUrl);
const { targetInfos } = await b.send("Target.getTargets");
const pt = targetInfos.find((t) => t.type === "page" && t.url.includes("playground"));
const { windowId } = await b.send("Browser.getWindowForTarget", { targetId: pt.targetId });
await b.send("Browser.setWindowBounds", { windowId, bounds: { windowState: "minimized" } });
await sleep(1000);
console.log("after minimize:", await vis(), await ev(`const [t]=await chrome.tabs.query({url:"http://127.0.0.1:8765/*"}); const w=await chrome.windows.get(t.windowId); return JSON.stringify({state:w.state, focused:w.focused, active:t.active})`));
const tries = {
  bringToFront: `await periscope.cdp.attach(t.id); await periscope.cdp.send(t.id, "Page.bringToFront");`,
  browserWindow: `await periscope.cdp.attach(t.id); const w = await periscope.cdp.send(t.id, "Browser.getWindowForTarget"); await periscope.cdp.send(t.id, "Browser.setWindowBounds", { windowId: w.windowId, bounds: { windowState: "normal" } });`,
  updateThenBringToFront: `await chrome.windows.update(t.windowId, { state: "normal", focused: true }); await periscope.cdp.attach(t.id); await periscope.cdp.send(t.id, "Page.bringToFront");`,
};
for (const [name, code] of Object.entries(tries)) {
  const r = await ev(`const [t]=await chrome.tabs.query({url:"http://127.0.0.1:8765/*"}); try { ${code} } catch (e) { return "ERR " + e.message } await new Promise(r=>setTimeout(r,800)); return (await chrome.windows.get(t.windowId)).state`);
  console.log(`${name} -> ${r}, page ${await vis()}`);
  await b.send("Browser.setWindowBounds", { windowId, bounds: { windowState: "minimized" } }); await sleep(800);
}
await b.send("Browser.setWindowBounds", { windowId, bounds: { windowState: "normal" } }); await sleep(800);
console.log("cdp setWindowBounds normal -> page", await vis());
await stopChrome(chrome); server.close(); process.exit(0);
