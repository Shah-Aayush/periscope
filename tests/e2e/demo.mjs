#!/usr/bin/env node
/**
 * Records the README demo: the playground page and the side panel side by
 * side, through five short scenes. Frames come from Chrome's own screencast of
 * both windows; tests/e2e/make-media.py turns them into docs/images/demo.gif.
 *
 *   node e2e/demo.mjs            (from tests/), then: python e2e/make-media.py demo
 *
 * The model's replies are scripted (fixtures/answer-broken.md, plan-ticket-batch.json)
 * so the demo is repeatable; the browser, panel, tools and cursor are all live.
 */

import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { REPO, EXT_ID, TEST_PIPE, sleep, startServer, launchChrome, stopChrome, loadExtension, cdpConnect, pageTargets, mcpClient, textOf, findOverlayButton } from "./lib.mjs";

const OUT = path.join(REPO, "tests", "e2e", "out", "demo");
const FX = path.join(REPO, "tests", "e2e", "fixtures");
fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(OUT, { recursive: true });

const env = {
  PERISCOPE_PIPE: TEST_PIPE,
  PERISCOPE_CHAT: "bob",
  PERISCOPE_CHAT_BIN: path.join(FX, process.platform === "win32" ? "bob.cmd" : "bob"),
  PERISCOPE_MOCK_ANSWER: path.join(FX, "answer-broken.md"),
  PERISCOPE_MOCK_PLAN: path.join(FX, "plan-ticket-batch.json"),
  PERISCOPE_MOCK_STREAM_MS: "30", // replies arrive at a readable pace, so the live status can be seen
};

const brand = JSON.parse(fs.readFileSync(path.join(REPO, "extension", "brand.json"), "utf8"));
const who = brand.assistant;
const agent = brand.agentShort === "Agent" ? "your coding agent" : brand.agent;

const timeline = []; // { t, caption }
const t0 = Date.now();
const scene = (caption) => { timeline.push({ t: Date.now() - t0, caption }); console.log(`scene: ${caption}`); };

async function screencast(conn, name) {
  let n = 0;
  const frames = [];
  conn.onEvent = async (m) => {
    if (m.method !== "Page.screencastFrame") return;
    const { data, sessionId, metadata } = m.params;
    const file = `${name}-${String(n++).padStart(5, "0")}.jpg`;
    fs.writeFileSync(path.join(OUT, file), Buffer.from(data, "base64"));
    frames.push({ t: Math.round(metadata.timestamp * 1000) - t0, file });
    conn.send("Page.screencastFrameAck", { sessionId }).catch(() => {});
  };
  await conn.send("Page.startScreencast", { format: "jpeg", quality: 85, everyNthFrame: 1 });
  return frames;
}

let chrome, server, mcp;
try {
  spawnSync(process.execPath, [path.join(REPO, "scripts", "setup.mjs"), "--clients", "none"], { encoding: "utf8" });
  server = await startServer(8765);
  chrome = await launchChrome({ env });
  await loadExtension(chrome);
  await sleep(800);

  const blank = (await pageTargets(chrome))[0];
  const page = await cdpConnect(blank.webSocketDebuggerUrl, { events: true });
  await page.send("Page.enable");
  await page.send("Page.navigate", { url: "http://127.0.0.1:8765/playground/" });
  await sleep(1500);
  // Let the page hit its real failure first, so what the panel reports is true.
  await page.send("Runtime.evaluate", { expression: "document.querySelector('#load').click()" });
  await sleep(400);

  const sw = (await (await fetch(`http://127.0.0.1:${chrome.port}/json/list`)).json()).find((t) => t.type === "service_worker" && t.url.includes(EXT_ID));
  const swc = await cdpConnect(sw.webSocketDebuggerUrl);
  const swEval = async (expr) => (await swc.send("Runtime.evaluate", { expression: `(async()=>{${expr}})()`, awaitPromise: true, returnByValue: true })).result.value;
  const winId = await swEval(`const [t] = await chrome.tabs.query({url:"http://127.0.0.1:8765/*"}); await chrome.windows.update(t.windowId,{left:0,top:0,width:1180,height:860}); return t.windowId;`);
  await swEval(`await chrome.windows.create({url: chrome.runtime.getURL("sidebar.html?window=${winId}"), type:"popup", width:420, height:860, left:1180, top:0}); return 1;`);
  await sleep(1200);
  const panelT = (await pageTargets(chrome)).find((t) => t.url.includes("sidebar.html"));
  const panel = await cdpConnect(panelT.webSocketDebuggerUrl, { events: true });
  await panel.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "light" }] });
  // The extension attaching chrome.debugger resets other sessions' emulation,
  // so let it attach first (a harmless hover), then fix the frame sizes.
  mcp = await mcpClient(env);
  await mcp.callTool({ name: "browser_hover", arguments: { selector: "h1" } });
  await sleep(4600); // let the activity glow from that hover fade out
  await panel.send("Emulation.setDeviceMetricsOverride", { width: 400, height: 820, deviceScaleFactor: 2, mobile: false });
  const pv = async (expr) => (await panel.send("Runtime.evaluate", { expression: `(async()=>{${expr}})()`, awaitPromise: true, returnByValue: true })).result.value;
  const waitFor = async (expr, ms = 30000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await pv(`return !!(${expr})`)) return; await sleep(120); } };
  const typeSlowly = async (text) => {
    for (let i = 1; i <= text.length; i += 3) { await pv(`const el=document.querySelector("#input"); el.value=${JSON.stringify(text.slice(0, i))}; el.dispatchEvent(new Event("input"))`); await sleep(35); }
    await pv(`const el=document.querySelector("#input"); el.value=${JSON.stringify(text)}; el.dispatchEvent(new Event("input"))`);
  };
  await waitFor(`document.querySelector("#status").dataset.state === "ok"`, 15000);

  const pageFrames = await screencast(page, "page");
  const panelFrames = await screencast(panel, "panel");
  await sleep(300);

  scene(`${who} sees the page you are on`);
  await sleep(2600);

  scene("Ask: \"What's broken here?\"");
  await pv(`document.querySelectorAll(".thread:not([hidden]) .tile")[1].click()`);
  await waitFor(`document.querySelector(".msg.assistant .body ol") && document.querySelector("#stop[hidden]")`);
  await sleep(2600);

  scene(`Act: ${who} says what it will do, then fills in and submits the form`);
  await pv(`document.querySelector("#new-chat").click(); document.querySelector('[data-mode="act"]').click();`);
  await sleep(400);
  await typeSlowly("Create a high priority ticket for Grace Hopper on the Security team about the VPN outage");
  await sleep(300);
  await pv(`document.querySelector("#send").click()`);
  await waitFor(`document.querySelector("#stop[hidden]") && document.querySelector(".msg.assistant .body") && document.querySelector(".msg.assistant .body").innerText.includes("1043")`, 60000);
  await sleep(2400);

  scene(`From ${agent}: "Why do tickets fail to load?"`);
  await pv(`document.querySelector("#tab-activity").click()`);
  const call = (name, args = {}) => mcp.callTool({ name, arguments: args });
  await call("browser_scroll", { direction: "up", amount: 3000 });
  const load = textOf(await call("browser_find", { query: "Load tickets" })).match(/\[ref=(e\d+)\]/)[1];
  await call("browser_click", { ref: load });
  await sleep(500);
  await call("browser_console", { level: "error" });
  const net = textOf(await call("browser_network", { status: "failed", filter: "/api/" }));
  const id = net.match(/\[([^\]]+)\] 500/)?.[1];
  if (id) await call("browser_network_request", { requestId: id });
  await call("browser_highlight", { selector: "#load-status", label: "GET /api/tickets?page=2 returns 500: database timeout", durationMs: 4000 });
  await sleep(3400);

  scene(`Hand-off: ${who} asks you to sign in, then carries on`);
  const waiting = call("browser_handoff", { message: "Please sign in with your company account, then click Continue.", timeoutMs: 30000 });
  await sleep(2600);
  const vp = (await page.send("Runtime.evaluate", { expression: "JSON.stringify([innerWidth, innerHeight])", returnByValue: true })).result.value;
  const [w, h] = JSON.parse(vp);
  for (const type of ["mouseMoved", "mousePressed", "mouseReleased"]) await page.send("Input.dispatchMouseEvent", { type, x: w - 16 - 90, y: h - 16 - 24, button: "left", clickCount: 1 });
  await waiting;
  await sleep(1200);

  scene(`One click on Stop pauses ${who}`);
  await call("browser_highlight", { selector: "h1", label: "", durationMs: 1500 });
  await sleep(300);
  // The Stop button lives in a closed shadow root; CDP's DOM tree still sees it.
  const isPaused = async () => textOf(await call("browser_status")).includes("Paused by user: yes");
  for (let attempt = 0; attempt < 3 && !(await isPaused()); attempt++) {
    const stop = await findOverlayButton(page, "Stop");
    if (stop) for (const type of ["mouseMoved", "mousePressed", "mouseReleased"]) await page.send("Input.dispatchMouseEvent", { type, x: stop.x, y: stop.y, button: "left", clickCount: 1 });
    await sleep(500);
  }
  if (!(await isPaused())) console.log("warning: the Stop click did not pause");
  await sleep(2600);
  await pv(`document.querySelector("#tab-chat").click()`);
  await sleep(800);
  scene("end");

  await page.send("Page.stopScreencast").catch(() => {});
  await panel.send("Page.stopScreencast").catch(() => {});
  fs.writeFileSync(path.join(OUT, "timeline.json"), JSON.stringify({ brand, scenes: timeline, page: pageFrames, panel: panelFrames }, null, 1));
  console.log(`\n${pageFrames.length} page frames, ${panelFrames.length} panel frames -> ${OUT}`);
} catch (err) {
  console.log(`DEMO ERROR: ${err.stack}`);
  process.exitCode = 1;
} finally {
  try { await mcp?.close(); } catch {}
  await stopChrome(chrome);
  server?.close();
  setTimeout(() => process.exit(process.exitCode ?? 0), 300);
}
