#!/usr/bin/env node
/**
 * Measures which browser tools still work when the page is not visible, in a
 * Chrome launched without the anti-throttling flags (like a user's Chrome).
 *
 * Usage (from tests/):  node e2e/visibility-probe.mjs
 *
 * Runs with the default settings ("Work in the background" on), so it shows
 * how fast each tool is on a hidden page and whether Chrome stays where it was.
 * --legacy turns background work off, so Chrome is brought to the front as before,
 * for comparison. Scenarios: another tab active in
 * the same window, the window minimized, and the window covered by another one.
 */

import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { REPO, EXT_ID, TEST_PIPE, sleep, startServer, launchChrome, stopChrome, loadExtension, mcpClient, textOf } from "./lib.mjs";

const BASE = "http://127.0.0.1:8765";
const mockBob = path.join(REPO, "tests", "e2e", "fixtures", process.platform === "win32" ? "bob.cmd" : "bob");
const env = { PERISCOPE_PIPE: TEST_PIPE, PERISCOPE_CHAT: "bob", PERISCOPE_CHAT_BIN: mockBob };

let chrome, server, mcp;
const rows = [];
try {
  const setup = spawnSync(process.execPath, [path.join(REPO, "scripts", "setup.mjs"), "--clients", "none"], { encoding: "utf8" });
  if (setup.status !== 0) throw new Error(setup.stdout + setup.stderr);
  server = await startServer(8765);
  chrome = await launchChrome({ env, realistic: true });
  if ((await loadExtension(chrome)) !== EXT_ID) throw new Error("extension id mismatch");
  mcp = await mcpClient(env);
  for (let i = 0; i < 20; i++) { if (!(await mcp.callTool({ name: "browser_status", arguments: {} })).isError) break; await sleep(500); }

  const sw = (await (await fetch(`http://127.0.0.1:${chrome.port}/json/list`)).json()).find((t) => t.type === "service_worker" && t.url.includes(EXT_ID));
  const { cdpConnect } = await import("./lib.mjs");
  const swc = await cdpConnect(sw.webSocketDebuggerUrl);
  const swEval = async (expr) => (await swc.send("Runtime.evaluate", { expression: `(async()=>{${expr}})()`, awaitPromise: true, returnByValue: true })).result.value;
  await swEval(`const s = (await chrome.storage.local.get("periscopeSettings")).periscopeSettings ?? {}; await chrome.storage.local.set({ periscopeSettings: { ...s, groupTabs: false, ...(${process.argv.includes("--legacy")} ? { backgroundWork: false } : {}) } }); return 1;`);

  const call = async (name, args, ms = 20000) => {
    const t0 = Date.now();
    const r = await Promise.race([mcp.callTool({ name, arguments: args }, undefined, { timeout: ms + 5000 }).catch((e) => ({ isError: true, content: [{ type: "text", text: e.message }] })), sleep(ms).then(() => ({ isError: true, timeout: true, content: [{ type: "text", text: "timed out" }] }))]);
    return { r, ms: Date.now() - t0 };
  };
  const inPage = (tabId, fn) => swEval(`const [r] = await chrome.scripting.executeScript({ target: { tabId: ${tabId} }, func: ${fn} }); return r.result;`);

  async function scenario(label, hide, unhide) {
    await call("browser_navigate", { url: `${BASE}/playground/` });
    const tabId = await swEval(`const [t] = await chrome.tabs.query({ url: "${BASE}/playground/*" }); return t.id;`);
    await hide(tabId);
    await sleep(1500);
    const vis = await inPage(tabId, "() => document.visibilityState");
    const out = { scenario: label, visibility: vis };

    let c = await call("browser_type", { tabId, selector: "#name", text: "Ada" });
    out.type = `${c.r.isError ? "ERR" : (await inPage(tabId, "() => document.querySelector('#name').value")) === "Ada" ? "ok" : "no effect"} ${c.ms}ms`;
    c = await call("browser_click", { tabId, selector: "#load" });
    await sleep(800);
    out.click = `${c.r.isError ? "ERR" : (await inPage(tabId, "() => document.querySelectorAll('#rows tr').length")) > 0 ? "ok" : "no effect"} ${c.ms}ms`;
    c = await call("browser_hover", { tabId, selector: ".menu > button" });
    out.hover = `${c.r.isError ? "ERR" : (await inPage(tabId, "() => getComputedStyle(document.querySelector('.menu .items')).display")) === "block" ? "menu opened" : "menu closed"} ${c.ms}ms`;
    c = await call("browser_scroll", { tabId, direction: "down" });
    out.scroll = `${c.r.isError ? "ERR" : textOf(c.r).slice(0, 40)} ${c.ms}ms`;
    c = await call("browser_snapshot", { tabId, filter: "interactive" });
    out.snapshot = `${c.r.isError ? "ERR" : "ok"} ${c.ms}ms`;
    c = await call("browser_screenshot", { tabId });
    const img = c.r.content?.find((x) => x.type === "image");
    out.screenshot = `${c.r.isError ? `ERR ${textOf(c.r).slice(0, 80)}` : img ? `ok ${Math.round(img.data.length * 0.75 / 1024)}KB` : "no image"} ${c.ms}ms`;
    if (img) fs.writeFileSync(path.join(REPO, "tests", "e2e", "out", `probe-${label.split(" ")[0]}.${img.mimeType === "image/png" ? "png" : "jpg"}`), Buffer.from(img.data, "base64"));
    out.after = await swEval(`const t = await chrome.tabs.get(${tabId}); const w = await chrome.windows.get(t.windowId); return { tabActive: t.active, window: w.state };`);
    rows.push(out);
    console.log(JSON.stringify(out, null, 1));
    await unhide(tabId);
    await swEval(`const [t] = await chrome.tabs.query({ url: "${BASE}/playground/*" }); await chrome.tabs.reload(t.id); return 1;`);
    await sleep(1500);
  }

  await scenario("visible (control)", async () => {}, async () => {});
  let other;
  await scenario("background tab", async (tabId) => {
    other = await swEval(`const t = await chrome.tabs.get(${tabId}); const n = await chrome.tabs.create({ windowId: t.windowId, url: "about:blank", active: true }); return n.id;`);
  }, async (tabId) => swEval(`await chrome.tabs.remove(${other}); await chrome.tabs.update(${tabId}, { active: true }); return 1;`));
  await scenario("minimized window", async (tabId) => {
    await swEval(`const t = await chrome.tabs.get(${tabId}); await chrome.windows.update(t.windowId, { state: "minimized" }); return 1;`);
  }, async (tabId) => swEval(`const t = await chrome.tabs.get(${tabId}); await chrome.windows.update(t.windowId, { state: "normal" }); return 1;`));
  await scenario("covered by another window", async (tabId) => {
    other = await swEval(`const t = await chrome.tabs.get(${tabId}); const w = await chrome.windows.get(t.windowId); const n = await chrome.windows.create({ url: "about:blank", left: w.left, top: w.top, width: w.width + 40, height: w.height + 40, focused: true }); return n.id;`);
  }, async () => swEval(`await chrome.windows.remove(${other}); return 1;`));
} catch (err) {
  console.error(err);
  process.exitCode = 1;
} finally {
  await mcp?.close().catch(() => {});
  await stopChrome(chrome);
  server?.close();
}
