#!/usr/bin/env node
/**
 * Records the showcase video: the real Chrome window, with its tab strip and
 * the docked side panel, through the main features (ask, developer tools, an
 * Act task with live progress, tab groups per task, switching tasks, and an
 * IDE agent working in the background).
 *
 *   node e2e/showcase.mjs        (from tests/, Windows), then:
 *   python e2e/make-media.py showcase [--out ../docs/media]
 *
 * The window itself is captured (e2e/capture-window.py), not the screen, so it
 * can sit behind other windows. The model's replies are scripted (the
 * fixtures/plan-show-*.json files), so the recording is repeatable; the
 * browser, the panel, the tools and the tab groups are all live.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { REPO, EXT_ID, TEST_PIPE, sleep, startServer, launchChrome, stopChrome, loadExtension, cdpConnect, mcpClient } from "./lib.mjs";

const OUT = path.join(REPO, "tests", "e2e", "out", "showcase");
const FX = path.join(REPO, "tests", "e2e", "fixtures");
fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(OUT, { recursive: true });

const env = {
  PERISCOPE_PIPE: TEST_PIPE,
  PERISCOPE_CHAT: "bob",
  PERISCOPE_CHAT_BIN: path.join(FX, process.platform === "win32" ? "bob.cmd" : "bob"),
  PERISCOPE_MOCK_ANSWER: path.join(FX, "answer-broken.md"),
  PERISCOPE_MOCK_PLAN: path.join(FX, "plan-ticket-batch.json"),
  PERISCOPE_MOCK_PLAN_MAP: path.join(FX, "plan-map-showcase.json"),
  PERISCOPE_MOCK_STREAM_MS: "30", // replies arrive at a readable pace
};

const brand = JSON.parse(fs.readFileSync(path.join(REPO, "extension", "brand.json"), "utf8"));
const who = brand.assistant;
const agent = brand.agentShort === "Agent" ? "Your coding agent" : brand.agent;
const BASE = "http://127.0.0.1:8765";

const scenes = []; // { at: epoch ms, caption }
const scene = (caption) => { scenes.push({ at: Date.now(), caption }); console.log(`scene: ${caption}`); };

let chrome, server, mcp, capture;
try {
  spawnSync(process.execPath, [path.join(REPO, "scripts", "setup.mjs"), "--clients", "none"], { encoding: "utf8" });
  server = await startServer(8765);
  chrome = await launchChrome({ env, extraArgs: ["--force-device-scale-factor=1"] });
  await loadExtension(chrome);
  await sleep(1000);
  const list = async () => (await (await fetch(`http://127.0.0.1:${chrome.port}/json/list`)).json());
  const browser = await cdpConnect(chrome.version.webSocketDebuggerUrl);

  const first = (await list()).find((t) => t.type === "page");
  const page = await cdpConnect(first.webSocketDebuggerUrl);
  await page.send("Page.navigate", { url: `${BASE}/playground/` });
  await sleep(1500);
  // Let the page hit its real failure first, so what the panel reports is true.
  await page.send("Runtime.evaluate", { expression: "document.querySelector('#load').click()" });
  await sleep(500);

  // The real side panel, opened the way a click on the toolbar button does.
  const { targetInfos } = await browser.send("Target.getTargets", { filter: [{ type: "tab" }] });
  const tabTarget = targetInfos.find((t) => t.url.includes("/playground/"));
  await browser.send("Extensions.triggerAction", { id: EXT_ID, targetId: tabTarget.targetId });
  let panelT;
  for (let i = 0; i < 40 && !panelT; i++) { await sleep(250); panelT = (await list()).find((t) => t.url.includes("sidebar.html")); }
  if (!panelT) throw new Error("the side panel did not open");
  const panel = await cdpConnect(panelT.webSocketDebuggerUrl);
  await panel.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "light" }] });
  const pv = async (expr) => {
    const r = await panel.send("Runtime.evaluate", { expression: `(async()=>{${expr}})()`, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
    return r.result.value;
  };
  const waitFor = async (expr, ms = 30000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) { if (await pv(`return !!(${expr})`)) return; await sleep(120); }
    throw new Error(`timed out waiting for ${expr}`);
  };
  const typeSlowly = async (text) => {
    for (let i = 1; i <= text.length; i += 3) { await pv(`const el=document.querySelector("#input"); el.value=${JSON.stringify(text.slice(0, i))}; el.dispatchEvent(new Event("input"))`); await sleep(35); }
    await pv(`const el=document.querySelector("#input"); el.value=${JSON.stringify(text)}; el.dispatchEvent(new Event("input"))`);
  };
  const idle = `document.querySelector("#stop").hidden`;
  const lastAnswer = `([...document.querySelectorAll(".thread:not([hidden]) .msg.assistant .body")].pop()?.innerText ?? "")`;
  const act = async (text, done) => {
    await pv(`document.querySelector('[data-mode="act"]').click()`);
    await sleep(300);
    await typeSlowly(text);
    await sleep(350);
    await pv(`document.querySelector("#send").click()`);
    await waitFor(`${idle} && ${lastAnswer}.includes(${JSON.stringify(done)})`, 60000);
  };
  await waitFor(`document.querySelector("#status")?.dataset.state === "ok"`, 30000);

  const sw = (await list()).find((t) => t.type === "service_worker" && t.url.includes(EXT_ID));
  const swc = await cdpConnect(sw.webSocketDebuggerUrl);
  const swEval = async (expr) => (await swc.send("Runtime.evaluate", { expression: `(async()=>{${expr}})()`, awaitPromise: true, returnByValue: true })).result.value;
  // No desktop notifications during a recording.
  await swEval(`chrome.notifications.create = (id, o, cb) => { cb?.(id); }; return 1;`);
  const winId = await swEval(`const [t] = await chrome.tabs.query({ url: "${BASE}/playground/*" }); return t.windowId;`);

  // The IDE agent connects now (its handshake takes a moment) and works later.
  mcp = await mcpClient({ ...env, PERISCOPE_PROJECT_DIR: path.join(os.tmpdir(), "checkout-app") });

  capture = spawn("python", [path.join(REPO, "tests", "e2e", "capture-window.py"), "--pid", String(chrome.proc.pid), "--out", OUT, "--fps", "12", "--title", "Chrome"], { stdio: "inherit" });
  for (let i = 0; i < 40 && !fs.readdirSync(OUT).some((f) => f.endsWith(".jpg")); i++) await sleep(250);

  scene(`${who} lives in Chrome's side panel, next to the page you are on`);
  await sleep(2800);

  scene(`Ask: "What's broken here?"`);
  await pv(`document.querySelectorAll(".thread:not([hidden]) .tile")[1].click()`);
  await waitFor(`document.querySelector(".msg.assistant .body ol") && ${idle}`);
  await sleep(2600);

  scene("Developer tools are one click away, with a red dot when the page has errors");
  await pv(`document.querySelector("#open-devtools").click()`);
  await sleep(2200);
  await pv(`document.querySelector("#tab-network").click()`);
  await sleep(2200);
  await pv(`document.querySelector("#tab-chat").click()`);
  await sleep(600);

  scene(`Act: ${who} says what it will do, lines up the steps, and does them`);
  await pv(`document.querySelector("#new-chat").click()`);
  await act("Create a high priority ticket for Grace Hopper on the Security team about the VPN outage", "1043");
  await sleep(2600);

  scene(`The task gets its own tab group, named by ${who}. New tabs join it`);
  await act("Open the Onboarding page and tell me what it asks for", "personal details");
  await sleep(2800);

  scene("A second task in another tab gets its own group; the finished one folds away");
  await swEval(`await chrome.tabs.create({ windowId: ${winId}, url: "${BASE}/playground/", active: true }); return 1;`);
  await waitFor(`!!document.querySelector(".thread:not([hidden]) .welcome")`, 10000);
  await sleep(1400);
  await act("Find out why tickets fail to load", "500");
  await sleep(3000);

  scene("Every task is one click away in the panel");
  await pv(`[...document.querySelectorAll("#tasks [data-task]")].find((b) => !b.closest("[aria-current]"))?.click()`);
  await sleep(3000);

  scene(`${agent} works in its own tab group, in the background`);
  await mcp.callTool({ name: "browser_tabs", arguments: { action: "new", url: `${BASE}/playground/` } });
  await sleep(900);
  await mcp.callTool({ name: "browser_click", arguments: { selector: "#load" } });
  await mcp.callTool({ name: "browser_network", arguments: { status: "failed" } });
  await sleep(3200);

  scene("end");
  await sleep(600);
  fs.writeFileSync(path.join(OUT, "stop"), "");
  await new Promise((r) => capture.on("exit", r));
  fs.writeFileSync(path.join(OUT, "timeline.json"), JSON.stringify({ brand, scenes }, null, 1));
  console.log(`\n${fs.readdirSync(OUT).filter((f) => f.endsWith(".jpg")).length} frames -> ${OUT}`);
} catch (err) {
  console.error(err);
  process.exitCode = 1;
  try { fs.writeFileSync(path.join(OUT, "stop"), ""); } catch {}
} finally {
  await mcp?.close().catch(() => {});
  await stopChrome(chrome);
  server?.close();
  setTimeout(() => process.exit(process.exitCode ?? 0), 500);
}
