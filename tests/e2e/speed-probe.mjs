#!/usr/bin/env node
/**
 * Where an Act task's time goes. Runs Act tasks from the side panel with the
 * mock CLI (which answers every step after a fixed 400 ms, all at once), several times, and
 * prints the wall time per task and the time spent in each browser tool, from
 * the extension's own activity log.
 *
 * Usage (from tests/):  node e2e/speed-probe.mjs [--runs 3] [--plan ticket] [--realistic]
 *   --realistic  launch Chrome without the anti-throttling flags, like a user's Chrome
 */

import path from "node:path";
import { spawnSync } from "node:child_process";
import { REPO, EXT_ID, TEST_PIPE, sleep, startServer, launchChrome, stopChrome, loadExtension, pageTargets, cdpConnect } from "./lib.mjs";

const argv = process.argv.slice(2);
const opt = (name, dflt) => { const i = argv.indexOf(`--${name}`); return i >= 0 ? argv[i + 1] : dflt; };
const RUNS = Number(opt("runs", 3));
const PLAN = opt("plan", "ticket");
const FX = path.join(REPO, "tests", "e2e", "fixtures");
const env = {
  PERISCOPE_PIPE: TEST_PIPE,
  PERISCOPE_CHAT: "bob", PERISCOPE_CHAT_BIN: path.join(FX, process.platform === "win32" ? "bob.cmd" : "bob"),
  PERISCOPE_MOCK_PLAN: path.join(FX, `plan-${PLAN}.json`),
  PERISCOPE_MOCK_STREAM_MS: "0", // the mock answers at once after its 400 ms; only Periscope is measured
};

let chrome, server;
try {
  const setup = spawnSync(process.execPath, [path.join(REPO, "scripts", "setup.mjs"), "--clients", "none"], { encoding: "utf8" });
  if (setup.status !== 0) throw new Error(setup.stdout + setup.stderr);
  server = await startServer(8765);
  chrome = await launchChrome({ env, realistic: argv.includes("--realistic") });
  await loadExtension(chrome);
  await sleep(800);
  const page = await cdpConnect((await pageTargets(chrome))[0].webSocketDebuggerUrl);
  await page.send("Page.navigate", { url: "http://127.0.0.1:8765/playground/" });
  await sleep(1500);

  const sw = (await (await fetch(`http://127.0.0.1:${chrome.port}/json/list`)).json()).find((t) => t.type === "service_worker" && t.url.includes(EXT_ID));
  const swc = await cdpConnect(sw.webSocketDebuggerUrl);
  const swEval = async (expr) => (await swc.send("Runtime.evaluate", { expression: `(async()=>{${expr}})()`, awaitPromise: true, returnByValue: true })).result.value;
  const winId = await swEval(`const [t] = await chrome.tabs.query({url:"http://127.0.0.1:8765/*"}); await chrome.windows.update(t.windowId,{left:0,top:0,width:1100,height:900}); return t.windowId;`);
  await swEval(`await chrome.windows.create({url: chrome.runtime.getURL("sidebar.html?window=${winId}"), type:"popup", width:420, height:900, left:1100, top:0}); return 1;`);
  await sleep(1500);
  const panel = await cdpConnect((await pageTargets(chrome)).find((t) => t.url.includes("sidebar.html")).webSocketDebuggerUrl);
  const pv = async (expr) => {
    const r = await panel.send("Runtime.evaluate", { expression: `(async()=>{${expr}})()`, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
    return r.result.value;
  };
  for (let i = 0; i < 40 && !(await pv(`return document.querySelector("#status").dataset.state === "ok"`)); i++) await sleep(250);

  const totals = [];
  const perTool = new Map();
  for (let run = 1; run <= RUNS; run++) {
    await swEval(`const [t] = await chrome.tabs.query({ url: "http://127.0.0.1:8765/playground/*" }); await chrome.tabs.reload(t.id); return 1;`);
    await sleep(1200);
    const since = Date.now();
    const t0 = Date.now();
    await pv(`document.querySelector("#new-chat").click(); document.querySelector('[data-mode="act"]').click();
      const i = document.querySelector("#input"); i.value = "MOCK_PLAN:${PLAN} speed run"; document.querySelector("#send").click();`);
    for (let i = 0; i < 600; i++) {
      await sleep(50);
      const finished = await pv(`return document.querySelector("#stop").hidden && document.querySelectorAll(".thread:not([hidden]) .msg.assistant").length === 1 && !!document.querySelector(".thread:not([hidden]) .msg.assistant .body")?.innerText.trim() && !document.querySelector(".thread:not([hidden]) .thinking")`);
      if (finished) break;
    }
    const ms = Date.now() - t0;
    const steps = await pv(`return [...document.querySelectorAll(".thread:not([hidden]) .step")].map((s) => s.className.replace("step ", "") + " " + s.querySelector(".step-title").textContent.slice(0, 50))`);
    const acts = (await swEval(`return periscope.tools.getActivity()`)).filter((e) => e.ts >= since && e.source === "panel");
    for (const e of acts) { const a = perTool.get(e.name) ?? []; a.push(e.ms); perTool.set(e.name, a); }
    totals.push(ms);
    console.log(`run ${run}: ${ms} ms, ${acts.length} tool calls, steps: ${steps.join(" | ")}`);
    // Timeline from the moment Send was pressed: the gaps between tool calls are
    // the decisions (the CLI round trip plus the panel's own work).
    if (argv.includes("--timeline")) {
      let end = t0;
      for (const e of acts.sort((a, b) => a.ts - b.ts)) {
        console.log(`    +${String(e.ts - t0).padStart(5)} ms  gap ${String(e.ts - end).padStart(5)}  ${e.name.padEnd(20)} ${e.ms} ms`);
        end = Math.max(end, e.ts + e.ms);
      }
      console.log(`    +${String(ms).padStart(5)} ms  gap ${String(t0 + ms - end).padStart(5)}  (answer shown)`);
    }
  }
  const med = (a) => [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)];
  console.log(`\nAct task "${PLAN}": median ${med(totals)} ms over ${RUNS} runs (the mock CLI spends 400 ms per decision)`);
  console.log("Tool time per call (median, calls per run):");
  for (const [name, a] of [...perTool].sort((x, y) => med(y[1]) * y[1].length - med(x[1]) * x[1].length)) {
    console.log(`  ${name.padEnd(22)} ${String(med(a)).padStart(6)} ms  x${(a.length / RUNS).toFixed(1)}  (total ${Math.round(a.reduce((s, v) => s + v, 0) / RUNS)} ms/run)`);
  }
} catch (err) {
  console.error(err);
  process.exitCode = 1;
} finally {
  await stopChrome(chrome);
  server?.close();
}
