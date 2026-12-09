#!/usr/bin/env node
/**
 * Drives the real side panel UI next to the playground page, checks each
 * view works, and saves screenshots (tests/e2e/out/panel-*.png) for the README.
 *
 * Usage (from tests/): node e2e/panel.mjs [--real-bob] [--keep-open]
 *   --real-bob  use the installed Bob Shell instead of the mock (on a machine with Bob)
 */

import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { REPO, EXT_ID, TEST_PIPE, sleep, startServer, launchChrome, stopChrome, loadExtension, cdpConnect, pageTargets } from "./lib.mjs";

const args = new Set(process.argv.slice(2));
const OUT = path.join(REPO, "tests", "e2e", "out");
const FX = path.join(REPO, "tests", "e2e", "fixtures");
fs.mkdirSync(OUT, { recursive: true });

const env = {
  PERISCOPE_PIPE: TEST_PIPE,
  ...(args.has("--real-bob") ? {} : {
    PERISCOPE_CHAT: "bob", PERISCOPE_CHAT_BIN: path.join(FX, process.platform === "win32" ? "bob.cmd" : "bob"),
    PERISCOPE_MOCK_ANSWER: path.join(FX, "answer-broken.md"),
    PERISCOPE_MOCK_PLAN: path.join(FX, "plan-ticket.json"),
  }),
};

const REAL = args.has("--real-bob");
// A real model phrases things its own way and needs more time per step.
const T = (ms) => (REAL ? ms * 8 : ms);

const results = [];
async function check(name, fn) {
  const t0 = Date.now();
  try { const d = await fn(); results.push({ name, ok: true }); console.log(`  PASS ${name} (${Date.now() - t0}ms)${d ? ` - ${d}` : ""}`); }
  catch (err) { results.push({ name, ok: false }); console.log(`  FAIL ${name}\n       ${err.message}`); }
}
const expect = (c, m) => { if (!c) throw new Error(m); };

let chrome, server;
try {
  const setup = spawnSync(process.execPath, [path.join(REPO, "scripts", "setup.mjs"), "--clients", "none"], { encoding: "utf8" });
  expect(setup.status === 0, setup.stdout + setup.stderr);
  server = await startServer(8765);
  chrome = await launchChrome({ env });
  await loadExtension(chrome);
  await sleep(800);

  // Page under test
  const blank = (await pageTargets(chrome))[0];
  const page = await cdpConnect(blank.webSocketDebuggerUrl);
  await page.send("Page.enable");
  await page.send("Page.navigate", { url: "http://127.0.0.1:8765/playground/" });
  await sleep(1500);
  await page.send("Runtime.evaluate", { expression: "document.querySelector('#load').click()" });
  await sleep(500);

  // Service worker console, to find the window and open the panel beside it.
  const sw = (await (await fetch(`http://127.0.0.1:${chrome.port}/json/list`)).json()).find((t) => t.type === "service_worker" && t.url.includes(EXT_ID));
  const swc = await cdpConnect(sw.webSocketDebuggerUrl);
  const swEval = async (expr) => (await swc.send("Runtime.evaluate", { expression: `(async()=>{${expr}})()`, awaitPromise: true, returnByValue: true })).result.value;
  // Desktop notifications are recorded instead of shown, so a test run does not pop up on the screen.
  await swEval(`globalThis.__notes = []; chrome.notifications.create = (id, o, cb) => { __notes.push({ id, ...o }); cb?.(id); }; return 1;`);
  const winId = await swEval(`const [t] = await chrome.tabs.query({url:"http://127.0.0.1:8765/*"}); await chrome.windows.update(t.windowId,{left:0,top:0,width:1100,height:900}); return t.windowId;`);
  await swEval(`await chrome.windows.create({url: chrome.runtime.getURL("sidebar.html?window=${winId}"), type:"popup", width:420, height:900, left:1100, top:0}); return 1;`);
  await sleep(1200);
  const panelT = (await pageTargets(chrome)).find((t) => t.url.includes("sidebar.html"));
  const panel = await cdpConnect(panelT.webSocketDebuggerUrl);
  await panel.send("Runtime.enable");
  await panel.send("Emulation.setDeviceMetricsOverride", { width: 400, height: 860, deviceScaleFactor: 2, mobile: false });
  await panel.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "light" }] });
  const pv = async (expr) => {
    const r = await panel.send("Runtime.evaluate", { expression: `(async()=>{${expr}})()`, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
    return r.result.value;
  };
  const shot = async (name) => {
    const s = await panel.send("Page.captureScreenshot", { format: "png" });
    fs.writeFileSync(path.join(OUT, `panel-${name}.png`), Buffer.from(s.data, "base64"));
  };
  const waitFor = async (expr, ms = 15000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) { if (await pv(`return !!(${expr})`)) return; await sleep(150); }
    const shown = await pv(`const th = document.querySelector(".thread:not([hidden])"); return \`[\${th?.dataset.key}] \${(th?.innerText ?? "").replace(/\\s+/g, " ").slice(-300)}\``).catch(() => "");
    throw new Error(`timed out waiting for ${expr}\n       panel shows: ${shown}`);
  };

  console.log("Panel");
  await check("status turns Ready (helper + Bob Shell)", async () => {
    await waitFor(`document.querySelector("#status").dataset.state === "ok"`);
    return await pv(`return document.querySelector("#status-text").textContent`);
  });
  await check("welcome shows page context and suggestions", async () => {
    await waitFor(`document.querySelectorAll(".thread:not([hidden]) .tile").length === 4`);
    const title = await pv(`return document.querySelector("#context-title").textContent`);
    expect(title.includes("Acme"), title);
    await shot("welcome");
  });

  await check("Ask: 'What's broken here?' streams a Markdown answer", async () => {
    await pv(`document.querySelectorAll(".thread:not([hidden]) .tile")[1].click()`);
    await waitFor(`document.querySelector(".msg.assistant .body") && document.querySelector(".msg.assistant .body").innerText.length > 40 && !document.querySelector(".msg.assistant .loader") && !document.querySelector("#stop:not([hidden])")`, T(30000));
    const t = await pv(`return document.querySelector(".msg.assistant .body").innerText`);
    if (REAL) expect(/500|ticket|image|alt|overflow/i.test(t), t.slice(0, 400));
    else expect(t.includes("fails to load"), t.slice(0, 300));
    await shot("ask");
  });

  await check("each tab keeps its own conversation", async () => {
    const visibleMsgs = `[...document.querySelectorAll(".thread:not([hidden]) .msg")].length`;
    const before = await pv(`return ${visibleMsgs}`);
    expect(before >= 2, `expected the Ask conversation, saw ${before} messages`);
    const other = await swEval(`const t = await chrome.tabs.create({ windowId: ${winId}, url: "http://127.0.0.1:8765/onboarding-form/", active: true }); return t.id;`);
    await waitFor(`document.querySelector("#context-title").textContent.length && !document.querySelector("#context-title").textContent.includes("Service Desk")`, 10000);
    await waitFor(`document.querySelector(".thread:not([hidden]) .welcome")`, 5000);
    expect((await pv(`return ${visibleMsgs}`)) === 0, "new tab should start with an empty conversation");
    await swEval(`const [t] = await chrome.tabs.query({ url: "http://127.0.0.1:8765/playground/*" }); await chrome.tabs.update(t.id, { active: true }); return 1;`);
    await waitFor(`document.querySelector("#context-title").textContent.includes("Service Desk")`, 5000);
    expect((await pv(`return ${visibleMsgs}`)) === before, "the playground conversation should come back");
    await swEval(`await chrome.tabs.remove(${other}); return 1;`);
  });

  // A run belongs to its tab: another tab stays usable, and its Stop does not
  // stop this tab's run.
  if (!REAL) await check("a running answer does not block or stop other tabs", async () => {
    const stopShown = `!!document.querySelector("#stop:not([hidden])")`;
    await pv(`const i = document.querySelector("#input"); i.value = "MOCK_SLOW:5000 Summarize this page"; document.querySelector("#send").click()`);
    await waitFor(stopShown, 5000);
    const other = await swEval(`const t = await chrome.tabs.create({ windowId: ${winId}, url: "http://127.0.0.1:8765/onboarding-form/", active: true }); return t.id;`);
    await waitFor(`document.querySelector("#context-title").textContent.length && !document.querySelector("#context-title").textContent.includes("Service Desk")`, 10000);
    expect(!(await pv(`return ${stopShown}`)), "the other tab shows Stop for a run that is not its own");
    await pv(`document.querySelector("#stop").click()`); // Stop on the other tab
    await swEval(`const [t] = await chrome.tabs.query({ url: "http://127.0.0.1:8765/playground/*" }); await chrome.tabs.update(t.id, { active: true }); return 1;`);
    await waitFor(`document.querySelector("#context-title").textContent.includes("Service Desk")`, 5000);
    expect(await pv(`return ${stopShown}`), "the playground run should still be running");
    await waitFor(`!(${stopShown})`, 15000);
    const last = await pv(`const b = [...document.querySelectorAll(".thread:not([hidden]) .msg.assistant .body")].pop(); return b ? b.innerText : ""`);
    expect(last.length > 20 && !last.includes("Stopped"), `the playground answer was cut off: ${last.slice(0, 200)}`);
    await swEval(`await chrome.tabs.remove(${other}); return 1;`);
  });

  await check("Developer tools open from the header, at the page's errors", async () => {
    // The chat is the only main view; the header button shows a dot when the page has errors.
    expect(await pv(`return document.querySelector(".tabs").hidden && !document.querySelector("#dev-dot").hidden`), "the tools bar should be hidden and the error dot shown");
    await pv(`document.querySelector("#open-devtools").click()`);
    await waitFor(`!document.querySelector("#view-console").hidden && !document.querySelector(".tabs").hidden`, 3000);
    await sleep(300);
    const txt = await pv(`return document.querySelector("#console-list").innerText`);
    expect(txt.includes("Failed to load tickets") || txt.includes("missing-logo"), txt.slice(0, 300));
    await shot("console");
  });

  await check("Network tab lists the failed call", async () => {
    await pv(`document.querySelector("#tab-network").click()`);
    await sleep(300);
    const txt = await pv(`return document.querySelector("#network-list").innerText`);
    expect(txt.includes("/api/tickets?page=2"), txt.slice(0, 400));
    await shot("network");
  });

  await check("Act: agent fills and submits the form", async () => {
    await pv(`document.querySelector("#new-chat").click(); document.querySelector('[data-mode="act"]').click();
      const i = document.querySelector("#input"); i.value = "Create a high priority ticket for Grace Hopper on the Security team about the VPN outage"; document.querySelector("#send").click();`);
    // Grab the page mid-action for the README: when the second step (the click
    // on "Create ticket") starts, the cursor is on its way to the button.
    await waitFor(`document.querySelectorAll(".step").length >= 2 && document.querySelector(".step.running")`, T(30000)).catch(() => {});
    await sleep(120);
    const mid = await page.send("Page.captureScreenshot", { format: "png" });
    fs.writeFileSync(path.join(OUT, "act-page.png"), Buffer.from(mid.data, "base64"));
    const finished = REAL
      ? `!document.querySelector("#stop:not([hidden])") && document.querySelector(".msg.assistant .body") && document.querySelector(".msg.assistant .body").innerText.length > 20`
      : `!document.querySelector("#stop:not([hidden])") && document.querySelector(".msg.assistant .body") && document.querySelector(".msg.assistant .body").innerText.includes("1043")`;
    await waitFor(finished, T(60000));
    const steps = await pv(`return [...document.querySelectorAll(".step")].map(s => s.className + ": " + s.innerText.split("\\n")[0])`);
    // A real model may take a detour; what matters is that the ticket exists.
    if (!REAL) expect(steps.length >= 3 && steps.every((s) => s.includes("ok")), steps.join("\n"));
    const result = await page.send("Runtime.evaluate", { expression: "document.querySelector('#result').textContent", returnByValue: true });
    expect(result.result.value.includes("Grace Hopper"), result.result.value);
    await shot("act");
    return `${steps.length} steps`;
  });

  await check("Activity tab lists every step with timing", async () => {
    await pv(`document.querySelector("#tab-activity").click()`);
    await sleep(200);
    const n = await pv(`return document.querySelectorAll("#activity-list li").length`);
    expect(n >= 5, `only ${n} entries`);
    await shot("activity");
    return `${n} entries`;
  });

  // Messages sent while a run is going: Ask waits in the tab's queue and runs
  // next; in Act they steer the running task.
  if (!REAL) await check("a message sent while answering is queued and runs next", async () => {
    const answers = `document.querySelectorAll(".thread:not([hidden]) .msg.assistant").length`;
    await pv(`document.querySelector("#tab-chat").click(); document.querySelector("#new-chat").click(); document.querySelector('[data-mode="ask"]').click();
      const i = document.querySelector("#input"); i.value = "MOCK_SLOW:3000 First question"; document.querySelector("#send").click();`);
    await waitFor(`!!document.querySelector("#stop:not([hidden])")`, 5000);
    await pv(`const i = document.querySelector("#input"); i.value = "Second question"; i.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));`);
    await shot("queue");
    expect(await pv(`return document.querySelectorAll("#queue:not([hidden]) li").length === 1 && document.querySelector("#hint").textContent.includes("queue")`), "the second question should wait in the queue");
    await waitFor(`${answers} === 2 && !document.querySelector("#stop:not([hidden])") && document.querySelector("#queue").hidden`, 20000);
    const users = await pv(`return [...document.querySelectorAll(".thread:not([hidden]) .msg.user")].map((m) => m.textContent)`);
    expect(users.length === 2 && users[1] === "Second question", JSON.stringify(users));
    const last = await pv(`return [...document.querySelectorAll(".thread:not([hidden]) .msg.assistant .body")].pop().innerText`);
    expect(last.length > 20 && !last.includes("Stopped"), last.slice(0, 200));
  });

  if (!REAL) await check("a message sent during Act steers the running task", async () => {
    await pv(`document.querySelector("#new-chat").click(); document.querySelector('[data-mode="act"]').click();
      const i = document.querySelector("#input"); i.value = "MOCK_SLOW:1500 Create a ticket for Grace Hopper"; document.querySelector("#send").click();`);
    await waitFor(`document.querySelectorAll(".step.ok, .step.running").length >= 1`, 15000);
    expect(await pv(`return document.querySelector("#send").getAttribute("aria-label") === "Steer"`), "Send should turn into Steer while Act runs");
    await pv(`const i = document.querySelector("#input"); i.value = "MOCK_STEER_DONE never mind, stop here"; document.querySelector("#send").click();`);
    expect(await pv(`return !!document.querySelector(".step.steer")`), "the steering message should show as a step right away");
    await waitFor(`!document.querySelector("#stop:not([hidden])")`, 20000);
    const body = await pv(`return [...document.querySelectorAll(".thread:not([hidden]) .msg.assistant .body")].pop().innerText`);
    expect(body.includes("Steered") && body.includes("read this"), body.slice(0, 400));
    expect(await pv(`return document.querySelector("#queue").hidden`), "nothing should be left in the queue");
  });

  // While Act works, the line under the steps says what is happening: reading the
  // page, then the model's own sentence as its reply streams in; a list of
  // actions shows at once, with the ones still to come greyed.
  if (!REAL) await check("Act says what it is doing: its thought as it arrives, and the actions queued", async () => {
    await swEval(`const [t] = await chrome.tabs.query({ url: "http://127.0.0.1:8765/playground/*" }); await chrome.tabs.reload(t.id); return 1;`);
    await sleep(1200);
    await pv(`window.__live = []; window.__lt = setInterval(() => {
        const th = document.querySelector(".thread:not([hidden])");
        window.__live.push({ main: th?.querySelector(".thinking .t-main")?.textContent ?? "", sub: th?.querySelector(".thinking .t-sub")?.textContent ?? "", pending: th?.querySelectorAll(".step.pending").length ?? 0, steps: th?.querySelectorAll(".step").length ?? 0 });
      }, 15);
      document.querySelector("#new-chat").click(); document.querySelector('[data-mode="act"]').click();
      const i = document.querySelector("#input"); i.value = "MOCK_PLAN:ticket-batch Create the ticket"; document.querySelector("#send").click();`);
    await waitFor(`document.querySelector(".thread:not([hidden]) .step.pending")`, 15000).catch(() => {});
    await shot("live");
    await waitFor(`!document.querySelector("#stop:not([hidden])") && [...document.querySelectorAll(".thread:not([hidden]) .msg.assistant .body")].pop()?.innerText.includes("1043")`, 30000);
    const live = await pv(`clearInterval(window.__lt); return window.__live`);
    const mains = [...new Set(live.map((s) => s.main).filter(Boolean))];
    expect(mains.includes("Reading the page"), `phases seen: ${JSON.stringify(mains)}`);
    // The sentence showed (at least partly) before any step existed, then in full.
    expect(live.some((s) => s.steps === 0 && s.main.startsWith("Fill in the ticket")), `the thought never showed before the first action: ${JSON.stringify(mains)}`);
    expect(!mains.some((m) => /deciding what to do/.test(m)), "the old fixed text is still shown");
    expect(live.some((s) => s.pending >= 1 && s.steps === 3), `queued actions were not listed: ${JSON.stringify([...new Set(live.map((s) => `${s.steps}/${s.pending}`))])}`);
    expect(live.some((s) => /^Step 2 · Next: confirm it was created/.test(s.sub)), `the next hint did not show: ${JSON.stringify([...new Set(live.map((s) => s.sub))])}`);
    expect(await pv(`return document.querySelectorAll(".thread:not([hidden]) .step.pending").length === 0`), "nothing should be left queued");
    return `${mains.length} status texts, e.g. "${mains.find((m) => m.startsWith("Fill"))}"`;
  });

  if (!REAL) await check("Act follows a link that opens in a new tab", async () => {
    await pv(`document.querySelector("#new-chat").click(); document.querySelector('[data-mode="act"]').click();
      const i = document.querySelector("#input"); i.value = "MOCK_PLAN:newtab Open the onboarding page"; document.querySelector("#send").click();`);
    await waitFor(`!document.querySelector("#stop:not([hidden])") && [...document.querySelectorAll(".thread:not([hidden]) .msg.assistant .body")].pop()?.innerText.includes("onboarding portal")`, 30000).catch(() => {});
    const steps = await pv(`return [...document.querySelectorAll(".thread:not([hidden]) .step")].map((s) => s.className + ": " + s.innerText.split("\\n")[0])`);
    // Step 2 read the page in the new tab, not the playground it started on.
    // Chrome switched to the new tab; the conversation followed it there.
    const context = await pv(`return document.querySelector("#context-title").textContent`);
    expect(/Onboarding/.test(context), `the panel shows ${context}`);
    expect(steps.length >= 2 && steps.every((s) => s.includes("ok")), steps.join("\n") || "no steps in the conversation shown for the new tab");
    // What it read is in the step's tooltip; the step itself says what it did.
    const read = await pv(`const s = document.querySelectorAll(".thread:not([hidden]) .step")[1]; return { title: s.querySelector(".step-title").textContent, tip: s.title }`);
    expect(/Onboarding Portal/i.test(read.tip) && read.title === "Read the page", JSON.stringify(read));
    await swEval(`const [t] = await chrome.tabs.query({ url: "http://127.0.0.1:8765/onboarding-form/*" }); if (t) await chrome.tabs.remove(t.id); const [p] = await chrome.tabs.query({ url: "http://127.0.0.1:8765/playground/*" }); await chrome.tabs.update(p.id, { active: true }); return 1;`);
    await waitFor(`document.querySelector("#context-title").textContent.includes("Service Desk")`, 5000);
  });

  // The panel samples what it shows every 20 ms while Act opens a tab: the task's
  // conversation and its Stop button must stay on screen the whole time.
  if (!REAL) await check("Act opening a tab never flashes an empty chat or hides Stop", async () => {
    await pv(`window.__trace = []; window.__tr = setInterval(() => {
        const th = document.querySelector(".thread:not([hidden])");
        window.__trace.push({ welcome: !!th?.querySelector(".welcome"), stop: !document.querySelector("#stop").hidden, msgs: th?.querySelectorAll(".msg").length ?? 0, ctx: document.querySelector("#context-title").textContent });
      }, 20);
      document.querySelector("#new-chat").click(); document.querySelector('[data-mode="act"]').click();
      const i = document.querySelector("#input"); i.value = "MOCK_PLAN:opentab Open the onboarding form"; document.querySelector("#send").click();`);
    await waitFor(`!document.querySelector("#stop:not([hidden])") && [...document.querySelectorAll(".thread:not([hidden]) .msg.assistant .body")].pop()?.innerText.includes("its own tab")`, 30000);
    const trace = await pv(`clearInterval(window.__tr); return window.__trace`);
    const first = trace.findIndex((s) => s.stop);
    const last = trace.length - 1 - [...trace].reverse().findIndex((s) => s.stop);
    expect(first >= 0, "Stop never showed");
    const bad = trace.slice(first, last + 1).filter((s) => !s.stop || s.welcome || s.msgs < 2);
    expect(!bad.length, `${bad.length} of ${last - first + 1} samples showed the wrong thing, e.g. ${JSON.stringify(bad[0])}`);
    expect(trace.some((s) => /Onboarding/i.test(s.ctx)), "the panel never followed the new tab");
    const group = await swEval(`const [t] = await chrome.tabs.query({ url: "http://127.0.0.1:8765/onboarding-form/*" }); const [p] = await chrome.tabs.query({ url: "http://127.0.0.1:8765/playground/*" }); const g = t.groupId === -1 ? null : await chrome.tabGroups.get(t.groupId); return { same: t.groupId === p.groupId, title: g?.title };`);
    expect(group.same && /Onboarding form/.test(group.title ?? ""), `the opened tab should join the task's group, named by the model: ${JSON.stringify(group)}`);
    return `${last - first + 1} samples while running`;
  });

  if (!REAL) await check("two tasks get their own tab groups; the chips switch between them", async () => {
    // The task above (playground + onboarding tabs) is done. Start a second one in a new tab.
    const other = await swEval(`const t = await chrome.tabs.create({ windowId: ${winId}, url: "http://127.0.0.1:8765/agent-challenge/", active: true }); await new Promise((r) => setTimeout(r, 1200)); return t.id;`);
    try {
      await waitFor(`document.querySelector("#context-title").textContent && !document.querySelector(".thread:not([hidden]) .msg")`, 5000);
      await pv(`document.querySelector('[data-mode="act"]').click();
        const i = document.querySelector("#input"); i.value = "MOCK_PLAN:askflow Refer a friend"; document.querySelector("#send").click();`);
      await waitFor(`!document.querySelector("#stop:not([hidden])") && document.querySelectorAll(".thread:not([hidden]) .msg.assistant").length === 1`, 20000);
      const groups = await swEval(`const tabs = await chrome.tabs.query({ windowId: ${winId} }); const ids = [...new Set(tabs.map((t) => t.groupId).filter((g) => g !== -1))]; return Promise.all(ids.map((id) => chrome.tabGroups.get(id)));`);
      const first = groups.find((g) => g.title.includes("Onboarding form"));
      const second = groups.find((g) => g.title.includes("Job referral"));
      expect(first && second && first.color !== second.color, `two groups with their own colours: ${JSON.stringify(groups)}`);
      expect(second.title.startsWith("? "), `a task waiting for an answer says so: ${second.title}`);
      expect(first.title.startsWith("\u2713 ") && first.collapsed, `the finished task folds away once the user moved on: ${JSON.stringify(first)}`);
      // The strip shows both; its chip brings back the first task and its conversation.
      await waitFor(`document.querySelectorAll("#tasks [data-task]").length >= 2 && !document.querySelector("#tasks").hidden`, 3000);
      await shot("tasks");
      await pv(`[...document.querySelectorAll("#tasks [data-task]")].find((b) => b.innerText.includes("Onboarding form")).click()`);
      await waitFor(`[...document.querySelectorAll(".thread:not([hidden]) .msg.assistant .body")].pop()?.innerText.includes("its own tab")`, 5000);
      expect(/Onboarding/i.test(await pv(`return document.querySelector("#context-title").textContent`)), "the chip should switch to the task's working tab");
    } finally {
      await swEval(`await chrome.tabs.remove(${other}).catch(() => {}); return 1;`);
    }
  });

  if (!REAL) await check("New chat in a task's tab gives that tab back and starts fresh", async () => {
    // On the onboarding tab, which shows the first task's conversation.
    await pv(`document.querySelector("#new-chat").click()`);
    await waitFor(`!!document.querySelector(".thread:not([hidden]) .welcome")`, 5000);
    const g = await swEval(`await new Promise((r) => setTimeout(r, 300)); const [t] = await chrome.tabs.query({ url: "http://127.0.0.1:8765/onboarding-form/*" }); return t.groupId;`);
    expect(g === -1, "the tab should leave the task's group");
    // The task's conversation is still there in the tab it started in.
    await swEval(`const [t] = await chrome.tabs.query({ url: "http://127.0.0.1:8765/onboarding-form/*" }); await chrome.tabs.remove(t.id); const [p] = await chrome.tabs.query({ url: "http://127.0.0.1:8765/playground/*" }); await chrome.tabs.update(p.id, { active: true }); return 1;`);
    await waitFor(`[...document.querySelectorAll(".thread:not([hidden]) .msg.assistant .body")].pop()?.innerText.includes("its own tab")`, 5000);
  });

  // A follow-up in Act ("here is the email", "yes, go on") continues the earlier
  // goal, in the same CLI session, instead of starting from nothing.
  if (!REAL) await check("Act follow-ups keep the earlier goal and session", async () => {
    const lastAnswer = `return [...document.querySelectorAll(".thread:not([hidden]) .msg.assistant .body")].pop()?.innerText ?? ""`;
    const idle = `!document.querySelector("#stop:not([hidden])")`;
    await pv(`document.querySelector("#new-chat").click(); document.querySelector('[data-mode="act"]').click();
      const i = document.querySelector("#input"); i.value = "MOCK_PLAN:askflow Refer Preet for job 133096"; document.querySelector("#send").click();`);
    await waitFor(`${idle} && (${lastAnswer.replace("return ", "")}).includes("What is Preet")`, 20000);
    await pv(`const i = document.querySelector("#input"); i.value = "MOCK_FOLLOWUP preet@example.com"; document.querySelector("#send").click();`);
    await waitFor(`${idle} && document.querySelectorAll(".thread:not([hidden]) .msg.assistant").length >= 2 && !(${lastAnswer.replace("return ", "")}).includes("What is Preet")`, 20000);
    const last = await pv(lastAnswer);
    expect(last.includes("Continuing the referral"), `the follow-up lost the earlier goal: ${last.slice(0, 200)}`);
    const turn = Number(last.match(/session turn (\d+)/)?.[1] ?? 0);
    expect(turn >= 2, `the follow-up ran in a fresh CLI session: ${last.slice(0, 200)}`);
  });

  // The setting changes which conversation the panel shows, so it is switched
  // through the toggle, like a user would, and always put back.
  const setWindowChat = async (on) => {
    await pv(`const c = document.querySelector("#set-window-chat"); c.checked = ${on}; c.dispatchEvent(new Event("change", { bubbles: true }))`);
    await waitFor(`${on ? "" : "!"}document.querySelector(".thread:not([hidden])")?.dataset.key.startsWith("w")`, 5000);
  };
  const idle = `!document.querySelector("#stop:not([hidden])")`;
  const answers = `document.querySelectorAll(".thread:not([hidden]) .msg.assistant")`;
  const lastBody = `return [...document.querySelectorAll(".thread:not([hidden]) .msg.assistant .body")].pop()?.innerText ?? ""`;

  if (!REAL) await check("one conversation for all tabs in the window (setting)", async () => {
    const msgs = `document.querySelectorAll(".thread:not([hidden]) .msg").length`;
    const tabMsgs = await pv(`return ${msgs}`);
    let other;
    try {
      await setWindowChat(true);
      expect(await pv(`return !!document.querySelector(".thread:not([hidden]) .welcome")`), "a window conversation starts empty");
      await pv(`document.querySelector("#new-chat").click(); document.querySelector('[data-mode="ask"]').click();
        const i = document.querySelector("#input"); i.value = "MOCK_PAGE which page is this?"; document.querySelector("#send").click();`);
      await waitFor(`${idle} && ${answers}.length === 1`, 15000);
      expect((await pv(lastBody)).includes("Acme"), `the first question should read the playground: ${await pv(lastBody)}`);
      other = await swEval(`const t = await chrome.tabs.create({ windowId: ${winId}, url: "http://127.0.0.1:8765/onboarding-form/", active: true }); return t.id;`);
      await waitFor(`document.querySelector("#context-title").textContent.includes("Onboarding")`, 10000);
      expect((await pv(`return ${msgs}`)) === 2, "the other tab should show the same conversation");
      await pv(`const i = document.querySelector("#input"); i.value = "MOCK_PAGE and this one?"; document.querySelector("#send").click();`);
      await waitFor(`${idle} && ${answers}.length === 2`, 15000);
      const second = await pv(lastBody);
      expect(/Onboarding/i.test(second) && !second.includes("Service Desk"), `the second question should read the tab that was active: ${second}`);
      await swEval(`const [t] = await chrome.tabs.query({ url: "http://127.0.0.1:8765/playground/*" }); await chrome.tabs.update(t.id, { active: true }); return 1;`);
      await waitFor(`document.querySelector("#context-title").textContent.includes("Service Desk")`, 5000);
      expect((await pv(`return ${msgs}`)) === 4, "back on the first tab the conversation should have both questions");
    } finally {
      if (other != null) await swEval(`await chrome.tabs.remove(${other}); return 1;`).catch(() => {});
      await setWindowChat(false);
    }
    expect((await pv(`return ${msgs}`)) === tabMsgs, "per-tab conversations should come back unchanged when the setting is off");
  });

  // Memory: Act can keep a fact, it shows in Settings, and the next prompt carries it.
  if (!REAL) await check("memory: Act remembers a fact, Settings lists it, the next question carries it", async () => {
    const clearMemory = () => pv(`await chrome.storage.local.remove("periscopeMemory")`);
    try {
      await clearMemory();
      await pv(`document.querySelector("#new-chat").click(); document.querySelector('[data-mode="act"]').click();
        const i = document.querySelector("#input"); i.value = "MOCK_PLAN:remember Keep my referral contact for later"; document.querySelector("#send").click();`);
      await waitFor(`${idle} && ${answers}.length === 1 && (${lastBody.replace("return ", "")}).includes("Saved the contact details")`, 20000);
      const steps = await pv(`return [...document.querySelectorAll(".thread:not([hidden]) .step")].map((s) => s.className + ": " + s.innerText.split("\\n")[0])`);
      expect(steps.length === 1 && steps[0].includes("ok") && steps[0].includes("Remembered: Preet Patel"), steps.join("\n"));
      await pv(`document.querySelector("#open-settings").click()`);
      await waitFor(`document.querySelector("#memory-list").innerText.includes("Preet Patel: preet@example.com")`, 5000);
      await pv(`document.querySelector("#close-settings").click(); document.querySelector("#new-chat").click(); document.querySelector('[data-mode="ask"]').click();
        const i = document.querySelector("#input"); i.value = "MOCK_MEMORY do you know the contact?"; document.querySelector("#send").click();`);
      await waitFor(`${idle} && ${answers}.length === 1`, 15000);
      expect((await pv(lastBody)).includes("memory=true email=true"), `the question did not carry the memory: ${await pv(lastBody)}`);
    } finally {
      await clearMemory();
    }
  });

  if (!REAL) await check("memory: an Ask answer's REMEMBER line is saved, hidden, and can be deleted", async () => {
    const list = `document.querySelector("#memory-list").innerText`;
    try {
      await pv(`await chrome.storage.local.remove("periscopeMemory"); document.querySelector("#new-chat").click(); document.querySelector('[data-mode="ask"]').click();
        const i = document.querySelector("#input"); i.value = "MOCK_REMEMBER please keep that Preet prefers email"; document.querySelector("#send").click();`);
      await waitFor(`${idle} && ${answers}.length === 1 && (${lastBody.replace("return ", "")}).includes("Saved to memory")`, 15000);
      const body = await pv(lastBody);
      expect(!body.includes("REMEMBER:") && body.includes("Noted"), body);
      await pv(`document.querySelector("#open-settings").click()`);
      await waitFor(`${list}.includes("Preet Patel prefers email")`, 5000);
      await pv(`document.querySelector("#memory-list [data-forget]").click()`);
      await waitFor(`!${list}.includes("Preet") && document.querySelector("#memory-clear").hidden`, 5000);
      await pv(`document.querySelector("#close-settings").click()`);
    } finally {
      await pv(`await chrome.storage.local.remove("periscopeMemory")`);
    }
  });

  // History: a finished chat is listed after New chat, opens again with its
  // messages, and can be deleted.
  if (!REAL) await check("history: a past chat is listed, reopens with its messages, and can be deleted", async () => {
    const question = "MOCK_PAGE history check, which page is this?";
    const stored = `((await chrome.storage.local.get("periscopeHistory")).periscopeHistory ?? [])`;
    const messages = `document.querySelectorAll(".thread:not([hidden]) .msg")`;
    try {
      await sleep(800); // let the last save of the earlier checks land before clearing
      await pv(`await chrome.storage.local.remove("periscopeHistory")`);
      await pv(`document.querySelector("#tab-chat").click(); document.querySelector("#new-chat").click(); document.querySelector('[data-mode="ask"]').click();
        const i = document.querySelector("#input"); i.value = ${JSON.stringify(question)}; document.querySelector("#send").click();`);
      await waitFor(`${idle} && ${answers}.length === 1`, 15000);
      await waitFor(`${stored}.some((e) => e.messages.length === 2 && e.messages[1].text.includes("Acme"))`, 5000);
      await pv(`document.querySelector("#new-chat").click()`);
      expect(await pv(`return !!document.querySelector(".thread:not([hidden]) .welcome")`), "New chat should start empty");

      await pv(`document.querySelector("#open-history").click()`);
      await waitFor(`!document.querySelector("#history").hidden && document.querySelectorAll("#history-list li").length === 1`, 5000);
      const row = await pv(`return document.querySelector("#history-list li").innerText`);
      expect(row.includes(question.slice(0, 40)) && row.includes("Acme"), `the row should show the title and page: ${row}`);
      await shot("history");
      await pv(`const s = document.querySelector("#history-search"); s.value = "no such chat"; s.dispatchEvent(new Event("input", { bubbles: true }))`);
      await waitFor(`document.querySelectorAll("#history-list li").length === 0 && !document.querySelector("#history-empty").hidden`, 3000);
      await pv(`const s = document.querySelector("#history-search"); s.value = "WHICH page"; s.dispatchEvent(new Event("input", { bubbles: true }))`);
      await waitFor(`document.querySelectorAll("#history-list li").length === 1`, 3000);

      await pv(`document.querySelector("#history-list .history-open").click()`);
      await waitFor(`document.querySelector("#history").hidden && ${messages}.length === 2`, 5000);
      expect(await pv(`return document.querySelector(".thread:not([hidden]) .msg.user").textContent`) === question, "the question should be shown again");
      expect((await pv(lastBody)).includes("Acme"), `the answer should be shown again: ${await pv(lastBody)}`);

      await pv(`document.querySelector("#open-history").click()`);
      await waitFor(`document.querySelectorAll("#history-list li").length === 1`, 5000);
      await pv(`document.querySelector("#history-list [data-history-delete]").click()`);
      await waitFor(`document.querySelectorAll("#history-list li").length === 0 && !document.querySelector("#history-empty").hidden`, 5000);
      await sleep(800);
      expect((await pv(`return ${stored}.length`)) === 0, "a deleted chat should not come back");
      await pv(`document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))`);
      expect(await pv(`return document.querySelector("#history").hidden`), "Escape should close the history");
    } finally {
      await pv(`await chrome.storage.local.remove("periscopeHistory")`);
    }
  });

  if (!REAL) await check("Settings: the Act step limit is saved, clamped, and 0 means no limit", async () => {
    const saved = `(await chrome.storage.local.get("periscopeSettings")).periscopeSettings?.maxSteps`;
    const setSteps = (v) => pv(`const f = document.querySelector("#set-steps"); f.value = ${JSON.stringify(v)}; f.dispatchEvent(new Event("change", { bubbles: true }))`);
    try {
      await pv(`document.querySelector("#open-settings").click()`);
      await waitFor(`document.querySelector("#set-steps").value === "60"`, 3000);
      await setSteps("0");
      await waitFor(`${saved} === 0`, 3000);
      await setSteps("5000");
      await waitFor(`${saved} === 1000 && document.querySelector("#set-steps").value === "1000"`, 3000);
    } finally {
      await setSteps("60");
      await waitFor(`${saved} === 60`, 3000);
      await pv(`document.querySelector("#close-settings").click()`);
    }
  });

  if (!REAL) await check("Settings: the hand-off card toggle is on by default and is saved", async () => {
    const saved = `(await chrome.storage.local.get("periscopeSettings")).periscopeSettings?.allowHandoff`;
    const setHandoff = (on) => pv(`const c = document.querySelector("#set-handoff"); c.checked = ${on}; c.dispatchEvent(new Event("change", { bubbles: true }))`);
    try {
      await pv(`document.querySelector("#open-settings").click()`);
      await waitFor(`document.querySelector("#set-handoff").checked === true`, 3000);
      await setHandoff(false);
      await waitFor(`${saved} === false`, 3000);
    } finally {
      await setHandoff(true);
      await waitFor(`${saved} === true`, 3000);
      await pv(`document.querySelector("#close-settings").click()`);
    }
  });

  if (!REAL) await check("Settings: secret hand-over and upload folders start empty, validate input and are saved", async () => {
    const saved = `(await chrome.storage.local.get("periscopeSettings")).periscopeSettings ?? {}`;
    const fill = (id, v) => pv(`const f = document.querySelector(${JSON.stringify(id)}); f.value = ${JSON.stringify(v)}; f.dispatchEvent(new Event("input", { bubbles: true }))`);
    try {
      await pv(`document.querySelector("#open-settings").click()`);
      await sleep(300);
      expect(await pv(`return document.querySelector("#dest-list").children.length === 0 && document.querySelector("#folder-list").children.length === 0`), "not empty by default");
      // A command line is split into arguments; quotes are kept together and nothing is expanded.
      await fill("#dest-name", "github");
      await fill("#dest-cmd", `gh secret set {name} --repo "acme/api"`);
      await pv(`document.querySelector("#dest-add").click()`);
      await waitFor(`await (async () => { const d = (${saved}).secretDestinations; return d?.length === 1 && d[0].name === "github" && JSON.stringify(d[0].argv) === ${JSON.stringify(JSON.stringify(["gh", "secret", "set", "{name}", "--repo", "acme/api"]))}; })()`, 3000);
      await fill("#dest-name", "bad");
      await fill("#dest-cmd", "{name} --x");
      await pv(`document.querySelector("#dest-add").click()`);
      expect(await pv(`return !document.querySelector("#dest-error").hidden`), "an invalid command was accepted");
      await fill("#folder-input", "~");
      await pv(`document.querySelector("#folder-add").click()`);
      expect(await pv(`return !document.querySelector("#folder-error").hidden && document.querySelector("#folder-error").textContent.includes("whole home")`), "the home folder was accepted");
      await fill("#folder-input", "~/Documents/KYC/");
      await pv(`document.querySelector("#folder-add").click()`);
      await waitFor(`JSON.stringify((${saved}).uploadFolders) === '["~/Documents/KYC"]'`, 3000);
      await waitFor(`document.querySelector("#folder-list").innerText.includes("~/Documents/KYC") && document.querySelector("#dest-list").innerText.includes("gh secret set {name} --repo acme/api")`, 3000);
      await pv(`document.querySelector("#secret-group").scrollIntoView()`);
      await sleep(200);
      await shot("settings-handover");
      await panel.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "dark" }] });
      await sleep(200);
      await shot("settings-handover-dark");
      await panel.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "light" }] });
      // One at a time, as a user would: each save rebuilds the list from the panel's last known settings.
      await pv(`document.querySelector("[data-undest='github']").click()`);
      await waitFor(`(${saved}).secretDestinations?.length === 0 && !document.querySelector("[data-undest]")`, 3000);
      await pv(`document.querySelector("[data-unfolder]").click()`);
      await waitFor(`(${saved}).uploadFolders?.length === 0`, 3000);
    } finally {
      await pv(`await chrome.storage.local.set({ periscopeSettings: { ...(${saved}), secretDestinations: [], uploadFolders: [] } }); document.querySelector("#close-settings").click()`);
    }
  });

  await check("Settings drawer shows connection and access", async () => {
    await pv(`document.querySelector("#open-settings").click()`);
    await sleep(300);
    const t = await pv(`return document.querySelector("#conn-info").innerText`);
    const secretShown = await pv(`document.querySelector("#close-settings").click(); document.querySelector("#tab-console").click(); await new Promise(r=>setTimeout(r,200)); const x = document.querySelector("#console-list").innerText.includes("sk-live-abcdef"); document.querySelector("#open-settings").click(); return x`);
    expect(!secretShown, "a secret the page logged is shown unredacted in the Console view");
    expect(t.includes("Connected"), t);
    await sleep(400); // the drawer was just reopened; let it finish sliding in
    await shot("settings");
    await pv(`document.querySelector("#close-settings").click()`);
  });

  await check("Dark theme follows the system", async () => {
    await panel.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "dark" }] });
    await pv(`document.querySelector("#tab-chat").click()`);
    await sleep(300);
    const bg = await pv(`return getComputedStyle(document.body).backgroundColor`);
    expect(bg === "rgb(22, 22, 22)", bg);
    await shot("act-dark");
    await pv(`document.querySelector("#new-chat").click()`);
    await sleep(300);
    await shot("welcome-dark");
  });

} catch (err) {
  console.log(`HARNESS ERROR: ${err.stack}`);
  results.push({ name: "harness", ok: false });
} finally {
  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} passed`);
  if (!args.has("--keep-open")) { await stopChrome(chrome); server?.close(); setTimeout(() => process.exit(failed.length ? 1 : 0), 300); }
}
