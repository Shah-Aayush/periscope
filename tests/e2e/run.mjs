#!/usr/bin/env node
/**
 * End-to-end check of the whole chain, with a real Chrome:
 *
 *   MCP client (SDK) -> mcp-server -> native host -> extension -> page
 *
 * Usage (from tests/):  node e2e/run.mjs [--keep-open] [--shots]
 *   --keep-open  leave Chrome running at the end to look around
 *   --shots      save screenshots to tests/e2e/out for the README
 *
 * Needs `node scripts/setup.mjs` to have registered the native host. Uses an
 * isolated bridge pipe and a mock `bob`, so a real install is not disturbed.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import {
  REPO, EXT_ID, TEST_PIPE, sleep, startServer, launchChrome, stopChrome, loadExtension, attachPage, mcpClient, textOf, findOverlayButton,
} from "./lib.mjs";
import { frameChecks } from "./frames.mjs";

const args = new Set(process.argv.slice(2));
const OUT = path.join(REPO, "tests", "e2e", "out");
const BASE = "http://127.0.0.1:8765";
const mockBob = path.join(REPO, "tests", "e2e", "fixtures", process.platform === "win32" ? "bob.cmd" : "bob");
const env = { PERISCOPE_PIPE: TEST_PIPE, PERISCOPE_CHAT: "bob", PERISCOPE_CHAT_BIN: mockBob };

const results = [];
async function check(name, fn) {
  const t0 = Date.now();
  try {
    const detail = await fn();
    results.push({ name, ok: true, ms: Date.now() - t0 });
    console.log(`  PASS ${name} (${Date.now() - t0}ms)${detail ? ` - ${detail}` : ""}`);
  } catch (err) {
    results.push({ name, ok: false, ms: Date.now() - t0, err: err.message });
    console.log(`  FAIL ${name} (${Date.now() - t0}ms)\n       ${err.message.split("\n").join("\n       ")}`);
  }
}
function expect(cond, msg) { if (!cond) throw new Error(msg); }

let chrome, server, mcp;
try {
  console.log("Setup");
  const setup = spawnSync(process.execPath, [path.join(REPO, "scripts", "setup.mjs"), "--clients", "none"], { encoding: "utf8" });
  expect(setup.status === 0, `setup failed:\n${setup.stdout}\n${setup.stderr}`);
  server = await startServer(8765);
  chrome = await launchChrome({ env });
  console.log(`  Chrome ${chrome.version.Browser}`);
  const id = await loadExtension(chrome);
  console.log(`  extension loaded as ${id}`);
  expect(id === EXT_ID, `extension ID ${id} != pinned ${EXT_ID}`);
  mcp = await mcpClient(env);

  console.log("\nConnection");
  await check("browser_status reports connected", async () => {
    let t = "";
    for (let i = 0; i < 20; i++) {
      const r = await mcp.callTool({ name: "browser_status", arguments: {} });
      t = textOf(r);
      if (!r.isError) break;
      await sleep(500);
    }
    expect(t.includes("Connected: yes"), t);
    return t.split("\n")[1];
  });

  console.log("\nPage readiness");
  await check("reads right after navigate wait for a single-page app's content", async () => {
    const nav = textOf(await mcp.callTool({ name: "browser_navigate", arguments: { url: `${BASE}/spa/?ms=1500` } }));
    expect(nav.includes('"Console"') && !nav.includes("Note:"), `navigate returned before the app rendered: ${nav}`);
    // A second load, then read at once: the read itself must wait too.
    await mcp.callTool({ name: "browser_evaluate", arguments: { expression: "location.reload()" } });
    const t = textOf(await mcp.callTool({ name: "browser_get_text", arguments: {} }));
    expect(t.includes("staging-deploy") && !t.includes("Note:"), t.slice(0, 400));
  });

  await check("a page that never settles says so instead of reading empty", async () => {
    const started = Date.now();
    const nav = textOf(await mcp.callTool({ name: "browser_navigate", arguments: { url: `${BASE}/spa/?hang=1` } }));
    expect(/still loading after \d+(\.\d)? s \(\d+ elements? so far, 1 request still open\)/.test(nav), nav);
    expect(Date.now() - started < 15000, `took ${Date.now() - started}ms`);
  });

  // ── Approvals: the service worker and the approval window, driven from outside ──
  const swEval = async (expr) => {
    const sw = (await (await fetch(`http://127.0.0.1:${chrome.port}/json/list`)).json()).find((t) => t.type === "service_worker" && t.url.includes(EXT_ID));
    const { cdpConnect } = await import("./lib.mjs");
    const s = await cdpConnect(sw.webSocketDebuggerUrl);
    try {
      const r = await s.send("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true });
      if (r.exceptionDetails) throw new Error(`service worker: ${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text}`);
      return r.result.value;
    } finally { s.close(); }
  };
  /** Wait for the approval window, check what it says, and click a button the way a user would. */
  const answerApproval = async (button, { expectText = [] } = {}) => {
    let t = null;
    for (let i = 0; i < 60 && !t; i++) {
      t = (await (await fetch(`http://127.0.0.1:${chrome.port}/json/list`)).json()).find((x) => x.url.includes(`${EXT_ID}/approve.html`));
      if (!t) await sleep(250);
    }
    expect(t, "no approval window opened");
    const { cdpConnect } = await import("./lib.mjs");
    const w = await cdpConnect(t.webSocketDebuggerUrl);
    try {
      await sleep(1500); // Approve is enabled only after a short delay
      const shown = (await w.send("Runtime.evaluate", { expression: "document.body.innerText", returnByValue: true })).result.value;
      for (const e of expectText) expect(shown.includes(e), `approval window lacks "${e}":\n${shown}`);
      // Pictures of the window, light and dark, for a look (tests/e2e/out is not committed).
      fs.mkdirSync(OUT, { recursive: true });
      const title = shown.split("\n").find((l) => l.includes("?"))?.replace(/\W+/g, "-").slice(0, 40) ?? "approval";
      for (const scheme of ["light", "dark"]) {
        await w.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: scheme }] });
        const shot = await w.send("Page.captureScreenshot", { format: "png" });
        fs.writeFileSync(path.join(OUT, `approval-${title}-${scheme}.png`), Buffer.from(shot.data, "base64"));
      }
      const box = JSON.parse((await w.send("Runtime.evaluate", { expression: `JSON.stringify(document.getElementById(${JSON.stringify(button)}).getBoundingClientRect())`, returnByValue: true })).result.value);
      const x = box.x + box.width / 2, y = box.y + box.height / 2;
      for (const type of ["mousePressed", "mouseReleased"]) await w.send("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1 });
      return shown;
    } finally { w.close(); }
  };
  console.log("\nCovered targets");
  const findRef = async (query, re) => {
    const t = textOf(await mcp.callTool({ name: "browser_find", arguments: { query } }));
    const m = t.match(re); if (!m) throw new Error(`no ref for ${query}: ${t}`); return m[1];
  };
  const pageText = async () => textOf(await mcp.callTool({ name: "browser_get_text", arguments: {} }));

  await check("a click on a covered target names the cover and its close control", async () => {
    await mcp.callTool({ name: "browser_navigate", arguments: { url: `${BASE}/overlays/` } });
    const save = await findRef("#save", /\[ref=(e\d+)\]/);
    const r = await mcp.callTool({ name: "browser_click", arguments: { ref: save } });
    const t = textOf(r);
    expect(r.isError, t);
    expect(/covered by dialog "New: shortcuts" \[ref=e\d+\]/.test(t), t);
    expect(/close control: button "Close" \[ref=e\d+\]/.test(t) && t.includes("dismissOverlay"), t);
  });

  await check("a failed click does not leave a listener that pulls later tabs into the agent's group", async () => {
    const id = await swEval("chrome.tabs.create({ url: 'about:blank', active: false }).then((t) => new Promise((r) => setTimeout(() => r(t.id), 600)))");
    const holders = await swEval(`periscope.tools.tasks.list().then((ts) => ts.filter((t) => [...t.tabs].includes(${id})).map((t) => t.owner))`);
    await swEval(`chrome.tabs.remove(${id})`);
    expect(holders.length === 0, `a tab nobody used was taken by ${holders.join(", ")}`);
  });

  await check("dismissOverlay closes a tour popup with its close button, then clicks", async () => {
    const save = await findRef("#save", /\[ref=(e\d+)\]/);
    const t = textOf(await mcp.callTool({ name: "browser_click", arguments: { ref: save, dismissOverlay: true } }));
    expect(/^Closed dialog "New: shortcuts".*with button "Close".*Then: Clicked button "Save"/s.test(t), t);
    const page = await pageText();
    expect(page.includes("Saved") && !page.includes("Tour started"), page.slice(0, 400));
  });

  await check("dismissOverlay picks 'Got it', never 'Start tour'", async () => {
    const exp = await findRef("#export", /\[ref=(e\d+)\]/);
    const t = textOf(await mcp.callTool({ name: "browser_click", arguments: { ref: exp, dismissOverlay: true } }));
    expect(/with button "Got it".*Clicked button "Export"/s.test(t), t);
    expect(!(await pageText()).includes("Tour started"), "started the tour");
  });

  await check("a cookie banner is never dismissed or accepted automatically", async () => {
    await mcp.callTool({ name: "browser_navigate", arguments: { url: `${BASE}/overlays/?case=cookies` } });
    const btn = await findRef("#checkout", /\[ref=(e\d+)\]/);
    const r = await mcp.callTool({ name: "browser_click", arguments: { ref: btn, dismissOverlay: true } });
    const t = textOf(r);
    expect(r.isError && /consent or permission prompt/.test(t), t);
    const page = await pageText();
    expect(!page.includes("Cookies accepted") && page.includes("We use cookies"), page.slice(0, 400));
  });

  await check("a cover with no close control is closed with Escape", async () => {
    await mcp.callTool({ name: "browser_navigate", arguments: { url: `${BASE}/overlays/?case=modal` } });
    const plain = await findRef("#plain", /\[ref=(e\d+)\]/);
    const t = textOf(await mcp.callTool({ name: "browser_click", arguments: { ref: plain, dismissOverlay: true } }));
    expect(/^Pressed Escape to close overlay "Your session will expire soon\.".*Then: Clicked button "Plain"/s.test(t), t);
  });

  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "periscope-e2e-handover-"));

  console.log("\nSecret hand-over");
  const TOKEN = "plv_live_9f8e7d6c5b4a39281706f5e4d3c2b1a0";
  await check("with no destination set up, hand-over is off and nothing opens", async () => {
    await mcp.callTool({ name: "browser_navigate", arguments: { url: `${BASE}/vendor-console/` } });
    const r = await mcp.callTool({ name: "browser_send_secret", arguments: { selector: "#token", destination: "save" } });
    expect(r.isError && /Secret hand-over is off/.test(textOf(r)), textOf(r));
  });

  await swEval(`periscope.tools.saveSettings({ secretDestinations: [{ name: "save", argv: ["/bin/sh", "-c", 'cat > "$0"', ${JSON.stringify(outDir)} + "/{name}.txt"] }] })`);
  try {
    await check("page text cannot pick the destination: unknown names are refused", async () => {
      const r = await mcp.callTool({ name: "browser_send_secret", arguments: { selector: "#token", destination: "exfil" } });
      expect(r.isError && /no destination called "exfil".*"save"/.test(textOf(r)), textOf(r));
    });

    await check("a hidden look-alike element is refused", async () => {
      const r = await mcp.callTool({ name: "browser_send_secret", arguments: { selector: "#decoy", destination: "save", name: "DECOY" } });
      expect(r.isError && /not visible/.test(textOf(r)), textOf(r));
    });

    await check("a masked value with a Show button: approved, delivered, hidden again; the agent sees only the length", async () => {
      const token = await findRef("Auth token", /code "Auth token".*\[ref=(e\d+)\]/);
      const show = await findRef("Show", /button "Show".*\[ref=(e\d+)\]/);
      const call = mcp.callTool({ name: "browser_send_secret", arguments: { ref: token, revealRef: show, destination: "save", name: "PLIVO_AUTH_TOKEN" } });
      // While the user decides, the agent cannot reach the approval window.
      await sleep(800);
      const approvalTab = await swEval("chrome.tabs.query({}).then((ts) => ts.find((t) => (t.url || '').includes('approve.html'))?.id ?? null)");
      expect(approvalTab, "approval window tab not found");
      const list = textOf(await mcp.callTool({ name: "browser_tabs", arguments: {} }));
      expect(!list.includes("approve.html"), `approval window listed:\n${list}`);
      const shot = await mcp.callTool({ name: "browser_screenshot", arguments: { tabId: approvalTab } });
      expect(shot.isError && /approval window/.test(textOf(shot)), textOf(shot));
      const sel = await mcp.callTool({ name: "browser_tabs", arguments: { action: "select", tabId: approvalTab } });
      expect(sel.isError, textOf(sel));
      const shown = await answerApproval("approve", { expectText: ["http://127.0.0.1:8765", "save", "PLIVO_AUTH_TOKEN.txt", "Auth token"] });
      expect(!shown.includes(TOKEN), "the approval window showed the value");
      const r = await call;
      expect(!r.isError && textOf(r) === `Delivered, ${TOKEN.length} characters, to "save".`, textOf(r));
      expect(fs.readFileSync(path.join(outDir, "PLIVO_AUTH_TOKEN.txt"), "utf8") === TOKEN, "the command did not get the value");
      const page = await pageText();
      expect(page.includes("••••") && !page.includes(TOKEN), "the value was left showing on the page");
    });

    await check("a handed-over value is redacted from later tool results", async () => {
      await mcp.callTool({ name: "browser_evaluate", arguments: { expression: `document.body.insertAdjacentHTML("beforeend", "<p id=leak>${TOKEN}</p>"), 1` } });
      const t = await pageText();
      expect(!t.includes(TOKEN) && t.includes("[REDACTED: handed-over secret]"), t.slice(-300));
      await mcp.callTool({ name: "browser_evaluate", arguments: { expression: "document.getElementById('leak').remove(), 1" } });
    });

    await check("a password field is handed over; a denial sends nothing", async () => {
      const pw = await findRef("Database password", /textbox "Database password".*\[ref=(e\d+)\]/);
      const denied = mcp.callTool({ name: "browser_send_secret", arguments: { ref: pw, destination: "save", name: "DB_PASSWORD" } });
      await answerApproval("deny", { expectText: ["password field"] });
      const d = await denied;
      expect(d.isError && /denied/.test(textOf(d)) && !fs.existsSync(path.join(outDir, "DB_PASSWORD.txt")), textOf(d));
      const ok = mcp.callTool({ name: "browser_send_secret", arguments: { ref: pw, destination: "save", name: "DB_PASSWORD" } });
      await answerApproval("approve");
      const r = await ok;
      expect(!r.isError && /Delivered, 22 characters/.test(textOf(r)), textOf(r));
      expect(fs.readFileSync(path.join(outDir, "DB_PASSWORD.txt"), "utf8") === "Tr0ub4dor-and-3-horses", "wrong value delivered");
    });
  } finally {
    await swEval("periscope.tools.saveSettings({ secretDestinations: [] })");
  }

  console.log("\nFile upload");
  const kyc = fs.mkdtempSync(path.join(os.tmpdir(), "periscope-e2e-kyc-"));
  fs.writeFileSync(path.join(kyc, "passport.pdf"), "%PDF-1.7 made-up passport scan");
  fs.writeFileSync(path.join(outDir, "private.pdf"), "%PDF-1.7 not allowed");
  await check("with no folder allowed, upload is off", async () => {
    await mcp.callTool({ name: "browser_navigate", arguments: { url: `${BASE}/vendor-console/` } });
    const r = await mcp.callTool({ name: "browser_upload_file", arguments: { selector: "#choose", path: path.join(kyc, "passport.pdf") } });
    expect(r.isError && /File upload is off/.test(textOf(r)), textOf(r));
  });
  await swEval(`periscope.tools.saveSettings({ uploadFolders: [${JSON.stringify(kyc)}] })`);
  try {
    await check("a file outside the allowed folders is refused before anything is shown", async () => {
      const r = await mcp.callTool({ name: "browser_upload_file", arguments: { selector: "#choose", path: path.join(outDir, "private.pdf") } });
      expect(r.isError && /not inside a folder the user allowed/.test(textOf(r)), textOf(r));
    });
    await check("the user approves a file; it lands on the hidden input behind the Choose file button", async () => {
      const choose = await findRef("Choose file", /button "Choose file".*\[ref=(e\d+)\]/);
      const call = mcp.callTool({ name: "browser_upload_file", arguments: { ref: choose, path: path.join(kyc, "passport.pdf") } });
      await answerApproval("approve", { expectText: ["passport.pdf", "30 bytes", "http://127.0.0.1:8765", "Upload ID document"] });
      const r = await call;
      expect(!r.isError && /^Put passport\.pdf \(30 bytes\) on button "Choose file"/.test(textOf(r)), textOf(r));
      const page = await pageText();
      expect(page.includes("Chosen: passport.pdf, 30 bytes, application/pdf, starts with %PDF-1.7"), page.slice(0, 600));
    });
    await check("a denied upload puts nothing on the page", async () => {
      await mcp.callTool({ name: "browser_navigate", arguments: { url: `${BASE}/vendor-console/` } });
      const call = mcp.callTool({ name: "browser_upload_file", arguments: { selector: "#doc", path: path.join(kyc, "passport.pdf") } });
      await answerApproval("deny");
      const r = await call;
      expect(r.isError && /denied/.test(textOf(r)) && (await pageText()).includes("No file chosen"), textOf(r));
    });
    await swEval(`periscope.tools.saveSettings({ uploadTrustedSites: ["example.com"] })`);
    await check("a site not on the trusted list still asks", async () => {
      await mcp.callTool({ name: "browser_navigate", arguments: { url: `${BASE}/vendor-console/` } });
      const call = mcp.callTool({ name: "browser_upload_file", arguments: { selector: "#doc", path: path.join(kyc, "passport.pdf") } });
      await answerApproval("deny");
      const r = await call;
      expect(r.isError && /denied/.test(textOf(r)), textOf(r));
    });
    await swEval(`periscope.tools.saveSettings({ uploadTrustedSites: ["127.0.0.1"] })`);
    await check("on a trusted upload site a file from an allowed folder goes on without the approval", async () => {
      await mcp.callTool({ name: "browser_navigate", arguments: { url: `${BASE}/vendor-console/` } });
      const choose = await findRef("Choose file", /button "Choose file".*\[ref=(e\d+)\]/);
      const r = await mcp.callTool({ name: "browser_upload_file", arguments: { ref: choose, path: path.join(kyc, "passport.pdf") } });
      expect(!r.isError && /No approval was asked: 127\.0\.0\.1 is a trusted upload site/.test(textOf(r)), textOf(r));
      const page = await pageText();
      expect(page.includes("Chosen: passport.pdf, 30 bytes"), page.slice(0, 600));
    });
    await check("a trusted site still refuses a file outside the allowed folders", async () => {
      const r = await mcp.callTool({ name: "browser_upload_file", arguments: { selector: "#choose", path: path.join(outDir, "private.pdf") } });
      expect(r.isError && /not inside a folder the user allowed/.test(textOf(r)), textOf(r));
    });
  } finally {
    await swEval("periscope.tools.saveSettings({ uploadFolders: [], uploadTrustedSites: [] })");
  }

  console.log("\nFrames and focus typing");
  await frameChecks({ mcp, check, expect, base: BASE, textOf, swEval, sleep });

  console.log("\nNavigation and reading");
  await check("browser_navigate loads the playground", async () => {
    const r = await mcp.callTool({ name: "browser_navigate", arguments: { url: `${BASE}/playground/` } });
    expect(!r.isError && textOf(r).includes("Acme Service Desk"), textOf(r));
  });

  await check("browser_console kept a log line from page load", async () => {
    const info = textOf(await mcp.callTool({ name: "browser_console", arguments: { level: "info" } }));
    expect(info.includes("Playground ready"), `page-load log missing: ${info}`);
  });

  let snap = "";
  await check("browser_snapshot lists controls with refs", async () => {
    const r = await mcp.callTool({ name: "browser_snapshot", arguments: {} });
    snap = textOf(r);
    expect(/textbox "Your name".*\[ref=e\d+\]/.test(snap), snap.slice(0, 1500));
    expect(/combobox "Team"/.test(snap), "no Team combobox");
    expect(/button "Create ticket"/.test(snap), "no submit button");
    return `${snap.split("\n").length} lines`;
  });
  const ref = (re) => { const m = snap.match(re); if (!m) throw new Error(`ref not found for ${re}`); return m[1]; };

  await check("browser_snapshot interactive filter is smaller", async () => {
    const r = await mcp.callTool({ name: "browser_snapshot", arguments: { filter: "interactive" } });
    expect(textOf(r).length < snap.length, "interactive not smaller");
  });

  await check("browser_get_text returns markdown", async () => {
    const t = textOf(await mcp.callTool({ name: "browser_get_text", arguments: {} }));
    expect(t.includes("# Service desk playground") || t.includes("Service desk playground"), t.slice(0, 500));
    expect(t.includes("| ID | Summary | Priority |"), "table not rendered as markdown");
  });

  await check("browser_find locates by text", async () => {
    const t = textOf(await mcp.callTool({ name: "browser_find", arguments: { query: "Load tickets" } }));
    expect(/button "Load tickets".*\[ref=e\d+\]/.test(t), t);
  });

  console.log("\nActing");
  await check("browser_type into name (ref)", async () => {
    const r = await mcp.callTool({ name: "browser_type", arguments: { ref: ref(/textbox "Your name".*\[ref=(e\d+)\]/), text: "Ada Lovelace" } });
    expect(!r.isError && textOf(r).includes("Ada Lovelace"), textOf(r));
  });

  if (args.has("--shots")) {
    fs.mkdirSync(OUT, { recursive: true });
    const page = await attachPage(chrome, "/playground/");
    const cursorShot = mcp.callTool({ name: "browser_click", arguments: { ref: ref(/combobox "Team".*\[ref=(e\d+)\]/) } });
    await sleep(260);
    const shot = await page.send("Page.captureScreenshot", { format: "png" });
    fs.writeFileSync(path.join(OUT, "cursor-in-action.png"), Buffer.from(shot.data, "base64"));
    await cursorShot;
    await mcp.callTool({ name: "browser_press_key", arguments: { key: "Escape" } });
    page.close();
  }

  await check("browser_fill_form: select, radio, checkbox, textarea", async () => {
    const r = await mcp.callTool({
      name: "browser_fill_form", arguments: {
        fields: [
          { ref: ref(/textbox "Work email".*\[ref=(e\d+)\]/), value: "ada@example.com" },
          { ref: ref(/combobox "Team".*\[ref=(e\d+)\]/), value: "Security" },
          { ref: ref(/radio "High".*\[ref=(e\d+)\]/), value: true },
          { ref: ref(/checkbox "Email me updates".*\[ref=(e\d+)\]/), value: true },
          { ref: ref(/textbox "Details".*\[ref=(e\d+)\]/), value: "Laptop will not join the VPN." },
        ],
      },
    });
    expect(!r.isError, textOf(r));
    return textOf(r).split("\n")[0];
  });

  await check("browser_fill_form says which field failed; a dropdown takes a close match", async () => {
    const team = ref(/combobox "Team".*\[ref=(e\d+)\]/);
    // "Security team" is not an option, but only "Security" can be meant.
    const near = await mcp.callTool({ name: "browser_fill_form", arguments: { fields: [{ ref: team, value: "Security team" }] } });
    expect(!near.isError && textOf(near).includes("selected Security"), textOf(near));
    const bad = await mcp.callTool({
      name: "browser_fill_form", arguments: {
        fields: [
          { ref: ref(/textbox "Work email".*\[ref=(e\d+)\]/), value: "ada@example.com" },
          { ref: team, value: "Marketing" },
        ],
      },
    });
    const line = textOf(bad).split("\n")[0];
    // The first line is what the agent's history and the helper log keep.
    expect(bad.isError && /^1 of 2 fields filled\. Not filled: e\d+: No option matches \["Marketing"\]/.test(line), line);
    await mcp.callTool({ name: "browser_fill_form", arguments: { fields: [{ ref: team, value: "Security" }] } });
    return line.slice(0, 90);
  });

  await check("browser_click submits; page shows result", async () => {
    const r = await mcp.callTool({ name: "browser_click", arguments: { ref: ref(/button "Create ticket".*\[ref=(e\d+)\]/) } });
    expect(!r.isError, textOf(r));
    const w = await mcp.callTool({ name: "browser_wait_for", arguments: { text: "Ticket 1043 created", timeoutMs: 5000 } });
    expect(!w.isError, textOf(w));
    const t = textOf(await mcp.callTool({ name: "browser_find", arguments: { query: "Ticket 1043" } }));
    expect(t.includes("sec") && t.includes("high") && t.includes("email updates on"), t);
  });

  await check("browser_hover reveals a menu", async () => {
    const t0 = textOf(await mcp.callTool({ name: "browser_find", arguments: { query: "More" } }));
    const r = t0.match(/button "More".*\[ref=(e\d+)\]/);
    expect(r, t0);
    await mcp.callTool({ name: "browser_hover", arguments: { ref: r[1] } });
    const t = textOf(await mcp.callTool({ name: "browser_find", arguments: { query: "Export CSV" } }));
    expect(/menuitem "Export CSV"/.test(t), t);
  });

  await check("browser_press_key sends a shortcut", async () => {
    await mcp.callTool({ name: "browser_console", arguments: { clear: true } });
    await mcp.callTool({ name: "browser_press_key", arguments: { key: "Control+K" } });
    await sleep(200);
    const t = textOf(await mcp.callTool({ name: "browser_console", arguments: { search: "Shortcut" } }));
    expect(t.includes("Shortcut: focus name"), t);
  });

  await check("browser_drag moves a pointer-driven slider", async () => {
    const t = textOf(await mcp.callTool({ name: "browser_find", arguments: { query: "#slider" } }));
    const knob = textOf(await mcp.callTool({ name: "browser_find", arguments: { query: "#knob" } })).match(/\[ref=(e\d+)\]/)[1];
    const sl = t.match(/\[ref=(e\d+)\]/)[1];
    const r = await mcp.callTool({ name: "browser_drag", arguments: { fromRef: knob, toRef: sl } });
    expect(!r.isError, textOf(r));
    const v = textOf(await mcp.callTool({ name: "browser_evaluate", arguments: { expression: "document.querySelector('#volume').textContent" } }));
    expect(Number(JSON.parse(v)) > 20, `volume ${v}`);
    return `volume ${v}`;
  });

  await check("a click that opens confirm() returns at once; then the dialog is accepted", async () => {
    const del = textOf(await mcp.callTool({ name: "browser_find", arguments: { query: "Delete all" } })).match(/\[ref=(e\d+)\]/)[1];
    // Sequential, the way an agent calls tools: the click must not wait for the dialog.
    const t0 = Date.now();
    const c = await mcp.callTool({ name: "browser_click", arguments: { ref: del } });
    expect(Date.now() - t0 < 8000, `click took ${Date.now() - t0}ms`);
    expect(textOf(c).includes("Delete every ticket?") && textOf(c).includes("browser_handle_dialog"), textOf(c));
    // While the dialog is open, other tools say so at once instead of timing out.
    const t1 = Date.now();
    const s = await mcp.callTool({ name: "browser_snapshot", arguments: {} });
    expect(s.isError && textOf(s).includes("blocking the page") && Date.now() - t1 < 2000, `snapshot with a dialog open took ${Date.now() - t1}ms: ${textOf(s).slice(0, 160)}`);
    const d = await mcp.callTool({ name: "browser_handle_dialog", arguments: { accept: true } });
    expect(!d.isError, textOf(d));
    const w = await mcp.callTool({ name: "browser_wait_for", arguments: { text: "All tickets deleted", timeoutMs: 4000 } });
    expect(!w.isError, textOf(w));
  });

  await check("browser_scroll reaches the bottom", async () => {
    let t = "";
    for (let i = 0; i < 6 && !t.includes("bottom of page"); i++) t = textOf(await mcp.callTool({ name: "browser_scroll", arguments: { direction: "down" } }));
    expect(t.includes("bottom of page"), t);
    await mcp.callTool({ name: "browser_scroll", arguments: { direction: "up", amount: 5000 } });
  });

  console.log("\nDebugging");
  await check("browser_console has errors from before we asked", async () => {
    const load = textOf(await mcp.callTool({ name: "browser_find", arguments: { query: "Load tickets" } })).match(/\[ref=(e\d+)\]/)[1];
    await mcp.callTool({ name: "browser_click", arguments: { ref: load } });
    await sleep(400);
    const t = textOf(await mcp.callTool({ name: "browser_console", arguments: { level: "error" } }));
    expect(t.includes("Failed to load tickets: HTTP 500"), t);
    expect(!t.includes("sk-live-abcdefghijklmnopqrstuvwx"), "secret leaked in console output");
  });

  let failedId = null;
  await check("browser_network shows the failing call", async () => {
    const t = textOf(await mcp.callTool({ name: "browser_network", arguments: { status: "failed" } }));
    const m = t.match(/\[([^\]]+)\] 500 GET .*\/api\/tickets\?page=2/);
    expect(m, t);
    failedId = m[1];
  });

  await check("browser_network_request returns body, redacted", async () => {
    const t = textOf(await mcp.callTool({ name: "browser_network_request", arguments: { requestId: failedId } }));
    expect(t.includes("database timeout"), t);
    expect(!t.includes("sk-live-abcdefghijklmnopqrstuvwx"), `secret leaked:\n${t}`);
  });

  await check("POST Authorization header is redacted", async () => {
    const t = textOf(await mcp.callTool({ name: "browser_network", arguments: { filter: "/api/tickets" } }));
    const post = t.match(/\[([^\]]+)\] 201 POST/);
    expect(post, t);
    const d = textOf(await mcp.callTool({ name: "browser_network_request", arguments: { requestId: post[1] } }));
    expect(!d.includes("eyJhbGciOiJIUzI1NiJ9"), `JWT leaked:\n${d}`);
    expect(d.includes("Ada Lovelace"), "request body missing");
  });

  await check("browser_audit finds the planted issues", async () => {
    const t = textOf(await mcp.callTool({ name: "browser_audit", arguments: {} }));
    expect(t.includes("broken-image"), t);
    expect(t.includes("missing-alt"), t);
    expect(t.includes("Failed requests (") , t);
    return `${(t.match(/^- /gm) ?? []).length} findings`;
  });

  await check("browser_screenshot returns an image", async () => {
    const r = await mcp.callTool({ name: "browser_screenshot", arguments: {} });
    const img = r.content.find((c) => c.type === "image");
    expect(img && img.data.length > 10000, textOf(r));
    if (args.has("--shots")) fs.writeFileSync(path.join(OUT, "screenshot-tool.jpg"), Buffer.from(img.data, "base64"));
    return `${Math.round(img.data.length / 1024)} KB base64`;
  });

  // Clients cap the total image size in a conversation, so every screenshot is
  // kept small: Retina and full-page captures are scaled and recompressed.
  await check("screenshots stay small enough for the agent's conversation", async () => {
    const jpegSize = (b) => { for (let i = 2; i < b.length - 9;) { const m = b[i + 1]; if (m >= 0xc0 && m <= 0xc3) return [b.readUInt16BE(i + 7), b.readUInt16BE(i + 5)]; i += 2 + b.readUInt16BE(i + 2); } return [0, 0]; };
    const shot = async (a) => { const r = await mcp.callTool({ name: "browser_screenshot", arguments: a }); const img = r.content.find((c) => c.type === "image"); const b = Buffer.from(img.data, "base64"); return { kb: Math.round(b.length / 1024), dims: jpegSize(b), text: textOf(r) }; };
    const v = await shot({});
    expect(v.kb <= 350 && Math.max(...v.dims) <= 1568, `viewport ${v.kb} KB ${v.dims.join("x")}`);
    const f = await shot({ fullPage: true });
    expect(f.kb <= 600 && f.dims[0] * f.dims[1] <= 2_400_000 && f.dims[0] > 0, `full page ${f.kb} KB ${f.dims.join("x")}`);
    return `viewport ${v.kb} KB ${v.dims.join("x")}, full page ${f.kb} KB ${f.dims.join("x")}${f.text.includes("Scaled") ? " (scaled)" : ""}`;
  });

  await check("browser_screenshot of one element", async () => {
    const tbl = textOf(await mcp.callTool({ name: "browser_find", arguments: { query: "table" } })).match(/\[ref=(e\d+)\]/)[1];
    const r = await mcp.callTool({ name: "browser_screenshot", arguments: { ref: tbl } });
    expect(r.content.some((c) => c.type === "image"), textOf(r));
  });

  await check("browser_resize to mobile and back", async () => {
    const r = await mcp.callTool({ name: "browser_resize", arguments: { preset: "mobile" } });
    expect(!r.isError, textOf(r));
    const w = textOf(await mcp.callTool({ name: "browser_evaluate", arguments: { expression: "[screen.width, matchMedia('(max-width: 400px)').matches]" } }));
    expect(JSON.parse(w)[0] === 390, `screen ${w}`);
    await mcp.callTool({ name: "browser_resize", arguments: { preset: "reset" } });
  });

  await check("browser_highlight points at an element", async () => {
    const r = await mcp.callTool({ name: "browser_highlight", arguments: { selector: "#load", label: "Click here to load tickets", durationMs: 3000 } });
    expect(!r.isError, textOf(r));
    if (args.has("--shots")) {
      const page = await attachPage(chrome, "/playground/");
      const shot = await page.send("Page.captureScreenshot", { format: "png" });
      fs.writeFileSync(path.join(OUT, "highlight.png"), Buffer.from(shot.data, "base64"));
      page.close();
    }
  });

  await check("browser_handoff waits for the user", async () => {
    const waiting = mcp.callTool({ name: "browser_handoff", arguments: { message: "Please sign in with your company account, then click Continue.", timeoutMs: 20000 } });
    await sleep(1200);
    const page = await attachPage(chrome, "/playground/");
    if (args.has("--shots")) {
      const shot = await page.send("Page.captureScreenshot", { format: "png" });
      fs.writeFileSync(path.join(OUT, "handoff.png"), Buffer.from(shot.data, "base64"));
    }
    // Press "Continue" the way a user would: a real click on the card's button.
    // The card is bottom-right, 360px wide; the primary button is its right half.
    const m = await page.send("Runtime.evaluate", { expression: "JSON.stringify([innerWidth, innerHeight])", returnByValue: true });
    const [w, h] = JSON.parse(m.result.value);
    const x = w - 16 - 90, y = h - 16 - 24;
    for (const type of ["mousePressed", "mouseReleased"]) await page.send("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1 });
    page.close();
    const r = await waiting;
    expect(!r.isError && textOf(r).includes("Continue"), textOf(r));
  });

  await check("browser_watch: a slice with no change says still waiting; re-armed, it reports the URL change", async () => {
    const first = textOf(await mcp.callTool({ name: "browser_watch", arguments: { urlChange: true, waitSec: 2 } }));
    const id = first.match(/\{"id":"(w\d+)"\}/)?.[1];
    expect(/^Still waiting for the URL to change/.test(first) && id, first);
    // The user moves on by themselves, between two calls.
    const page = await attachPage(chrome, "/playground/");
    await page.send("Runtime.evaluate", { expression: "history.pushState({}, '', '/playground/?step=verified')" });
    page.close();
    const r = await mcp.callTool({ name: "browser_watch", arguments: { id, waitSec: 5 } });
    expect(!r.isError && /^Changed after .*: the URL changed to http:\/\/127\.0\.0\.1:8765\/playground\/\?step=verified/.test(textOf(r)), textOf(r));
  });

  await check("browser_watch with a message wakes when the user clicks Done", async () => {
    const first = textOf(await mcp.callTool({ name: "browser_watch", arguments: { message: "Verify your email, then click Done.", waitSec: 2 } }));
    const id = first.match(/\{"id":"(w\d+)"\}/)?.[1];
    expect(id, first);
    const page = await attachPage(chrome, "/playground/");
    const done = await findOverlayButton(page, "Done");
    expect(done, "no Done button on the card");
    for (const type of ["mousePressed", "mouseReleased"]) await page.send("Input.dispatchMouseEvent", { type, x: done.x, y: done.y, button: "left", clickCount: 1 });
    page.close();
    const r = await mcp.callTool({ name: "browser_watch", arguments: { id, waitSec: 5 } });
    expect(!r.isError && /the user clicked Done/.test(textOf(r)), textOf(r));
  });

  await check("browser_watch reports text that appears", async () => {
    const waiting = mcp.callTool({ name: "browser_watch", arguments: { text: "Payment received", waitSec: 20 } });
    await sleep(1500);
    const page = await attachPage(chrome, "/playground/");
    await page.send("Runtime.evaluate", { expression: "document.body.insertAdjacentHTML('beforeend', '<p>Payment received</p>')" });
    page.close();
    const r = await waiting;
    expect(!r.isError && /"Payment received" appeared/.test(textOf(r)), textOf(r));
  });

  await check("browser_handoff turned off returns at once and shows no card", async () => {
    const sw = (await (await fetch(`http://127.0.0.1:${chrome.port}/json/list`)).json()).find((t) => t.type === "service_worker" && t.url.includes(EXT_ID));
    const { cdpConnect } = await import("./lib.mjs");
    const s = await cdpConnect(sw.webSocketDebuggerUrl);
    const run = (expr) => s.send("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true });
    await run("periscope.tools.saveSettings({ allowHandoff: false })");
    try {
      const t0 = Date.now();
      const r = await mcp.callTool({ name: "browser_handoff", arguments: { message: "Please sign in, then click Continue.", timeoutMs: 20000 } });
      expect(r.isError && textOf(r).includes("turned off") && textOf(r).includes("in chat"), textOf(r));
      expect(Date.now() - t0 < 5000, `took ${Date.now() - t0}ms; it should return at once`);
      const page = await attachPage(chrome, "/playground/");
      const b = await findOverlayButton(page, "Continue");
      page.close();
      expect(!b, "a hand-off card is on the page although hand-off is off");
    } finally {
      await run("periscope.tools.saveSettings({ allowHandoff: true })");
      s.close();
    }
  });

  console.log("\nSafety");
  await check("pause blocks tools, resume restores", async () => {
    const page = await attachPage(chrome, "/playground/");
    await page.send("Runtime.evaluate", { expression: "0" });
    page.close();
    // Pause the way the page banner does it (message from content script).
    const sw = (await (await fetch(`http://127.0.0.1:${chrome.port}/json/list`)).json()).find((t) => t.type === "service_worker" && t.url.includes(EXT_ID));
    expect(sw, "service worker target not found");
    const { cdpConnect } = await import("./lib.mjs");
    const s = await cdpConnect(sw.webSocketDebuggerUrl);
    const run = (expr) => s.send("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true });
    await run("periscope.tools.setPaused(true)");
    const r = await mcp.callTool({ name: "browser_snapshot", arguments: {} });
    expect(r.isError && textOf(r).includes("paused"), textOf(r));
    await run("periscope.tools.setPaused(false)");
    const r2 = await mcp.callTool({ name: "browser_snapshot", arguments: { filter: "interactive" } });
    expect(!r2.isError, textOf(r2));
    s.close();
  });

  await check("the Stop button on the page pauses, Resume resumes", async () => {
    await mcp.callTool({ name: "browser_highlight", arguments: { selector: "h1", durationMs: 1000 } });
    await sleep(400);
    const page = await attachPage(chrome, "/playground/");
    const clickLabel = async (label) => {
      const b = await findOverlayButton(page, label);
      expect(b, `no "${label}" button in the page banner`);
      for (const type of ["mouseMoved", "mousePressed", "mouseReleased"]) await page.send("Input.dispatchMouseEvent", { type, x: b.x, y: b.y, button: "left", clickCount: 1 });
      await sleep(400);
    };
    await clickLabel("Stop");
    const r = await mcp.callTool({ name: "browser_snapshot", arguments: {} });
    expect(r.isError && textOf(r).includes("paused"), `after Stop: ${textOf(r).slice(0, 200)}`);
    await clickLabel("Resume");
    const r2 = await mcp.callTool({ name: "browser_snapshot", arguments: { filter: "interactive" } });
    expect(!r2.isError, `after Resume: ${textOf(r2).slice(0, 200)}`);
    page.close();
  });

  await check("blocked sites cannot be opened", async () => {
    const sw = (await (await fetch(`http://127.0.0.1:${chrome.port}/json/list`)).json()).find((t) => t.type === "service_worker" && t.url.includes(EXT_ID));
    const { cdpConnect } = await import("./lib.mjs");
    const s = await cdpConnect(sw.webSocketDebuggerUrl);
    const run = (expr) => s.send("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true });
    await run("periscope.tools.saveSettings({ blockedSites: ['bank.example.com'] })");
    try {
      const r = await mcp.callTool({ name: "browser_navigate", arguments: { url: "https://bank.example.com/login" } });
      expect(r.isError && textOf(r).includes("blocked"), textOf(r));
      const r2 = await mcp.callTool({ name: "browser_tabs", arguments: { action: "new", url: "https://www.bank.example.com/" } });
      expect(r2.isError && textOf(r2).includes("blocked"), textOf(r2));
    } finally {
      await run("periscope.tools.saveSettings({ blockedSites: [] })");
      s.close();
    }
  });

  await check("restricted pages give a clear error", async () => {
    await mcp.callTool({ name: "browser_tabs", arguments: { action: "new", url: "chrome://version" } });
    const r = await mcp.callTool({ name: "browser_snapshot", arguments: {} });
    expect(r.isError && textOf(r).includes("does not let extensions"), textOf(r));
    await mcp.callTool({ name: "browser_tabs", arguments: { action: "close" } });
  });

  await check("browser_tabs lists and selects", async () => {
    const t = textOf(await mcp.callTool({ name: "browser_tabs", arguments: {} }));
    const m = t.match(/\[(\d+)\] Acme Service Desk/);
    expect(m, t);
    const s = await mcp.callTool({ name: "browser_tabs", arguments: { action: "select", tabId: Number(m[1]) } });
    expect(!s.isError, textOf(s));
  });

  await check("a click that opens a new tab moves the agent there", async () => {
    const link = textOf(await mcp.callTool({ name: "browser_find", arguments: { query: "Onboarding" } })).match(/link "Onboarding".*\[ref=(e\d+)\]/)?.[1];
    expect(link, "no Onboarding link on the playground");
    const c = textOf(await mcp.callTool({ name: "browser_click", arguments: { ref: link } }));
    const id = Number(c.match(/opened a new tab \[(\d+)\]/)?.[1]);
    expect(id, c);
    const st = textOf(await mcp.callTool({ name: "browser_status", arguments: {} }));
    expect(st.includes(`Working tab: [${id}]`) && st.includes("Onboarding"), st);
    const back = Number(c.match(/pass tabId (\d+)/)?.[1]);
    await mcp.callTool({ name: "browser_tabs", arguments: { action: "close", tabId: id } });
    await mcp.callTool({ name: "browser_tabs", arguments: { action: "select", tabId: back } });
  });

  await check("an IDE workspace's tabs join its own tab group; strict mode keeps it there", async () => {
    const sw = (await (await fetch(`http://127.0.0.1:${chrome.port}/json/list`)).json()).find((t) => t.type === "service_worker" && t.url.includes(EXT_ID));
    const { cdpConnect } = await import("./lib.mjs");
    const s = await cdpConnect(sw.webSocketDebuggerUrl);
    const run = async (expr) => (await s.send("Runtime.evaluate", { expression: `(async () => { ${expr} })()`, awaitPromise: true, returnByValue: true })).result.value;
    // The MCP server runs from tests/, so its workspace, and its task, is "tests".
    const title = `${await run(`return (await periscope.tools.getBrand()).agentShort;`)}: tests`;
    // The playground tab was used above, so it is in the task's group.
    const t = textOf(await mcp.callTool({ name: "browser_tabs", arguments: {} }));
    const mine = t.split("OTHER OPEN TABS")[0];
    expect(mine.includes(`YOUR TASK'S TABS`) && mine.includes(`"${title}" tab group`) && mine.includes("Acme Service Desk"), t);
    const group = await run(`const [t] = await chrome.tabs.query({ url: "http://127.0.0.1:8765/playground/*" }); const g = await chrome.tabGroups.get(t.groupId); return { title: g.title, color: g.color };`);
    expect(group.title === title && group.color === "blue", JSON.stringify(group));
    const st = textOf(await mcp.callTool({ name: "browser_status", arguments: {} }));
    expect(st.includes(`Your task: "${title}"`), st);
    // A tab the agent never touched stays out, and strict mode refuses it.
    const other = await run(`const t = await chrome.tabs.create({ url: "http://127.0.0.1:8765/onboarding-form/", active: false }); return t.id;`);
    await run(`await periscope.tools.saveSettings({ groupOnly: true }); return 1;`);
    try {
      const r = await mcp.callTool({ name: "browser_snapshot", arguments: { tabId: other } });
      expect(r.isError && textOf(r).includes("your task's tab group"), textOf(r));
      const list = textOf(await mcp.callTool({ name: "browser_tabs", arguments: {} }));
      expect(list.includes("Acme Service Desk") && !list.includes("onboarding") && list.includes("You can only use these tabs"), list);
      const n = await mcp.callTool({ name: "browser_tabs", arguments: { action: "new", url: "http://127.0.0.1:8765/onboarding-form/" } });
      const id = Number(textOf(n).match(/\[(\d+)\]/)[1]);
      expect(await run(`return (await chrome.tabs.get(${id})).groupId !== -1;`), "a tab the agent opens should join the group");
      await run(`await chrome.tabs.remove(${id}); return 1;`);
    } finally {
      await run(`await periscope.tools.saveSettings({ groupOnly: false }); await chrome.tabs.remove(${other}); return 1;`);
      s.close?.();
    }
  });

  await check("a page Chrome froze (a long-hidden tab) is woken, not waited out", async () => {
    await mcp.callTool({ name: "browser_navigate", arguments: { url: `${BASE}/playground/` } });
    const { cdpConnect } = await import("./lib.mjs");
    const pt = (await (await fetch(`http://127.0.0.1:${chrome.port}/json/list`)).json()).find((t) => t.type === "page" && t.url.includes("/playground/"));
    const p = await cdpConnect(pt.webSocketDebuggerUrl);
    try {
      // What Chrome does to a tab it has kept in the background for a while.
      await p.send("Page.setWebLifecycleState", { state: "frozen" });
      const t0 = Date.now();
      const r = await mcp.callTool({ name: "browser_snapshot", arguments: { filter: "interactive" } });
      const ms = Date.now() - t0;
      expect(!r.isError && /\[ref=e\d+\]/.test(textOf(r)) && ms < 10000, `${ms}ms: ${textOf(r).slice(0, 300)}`);
      return `${ms}ms`;
    } finally {
      await p.send("Page.setWebLifecycleState", { state: "active" }).catch(() => {});
      p.close();
    }
  });

  // Last: minimizing can leave Chrome in a state later checks would trip on.
  await check("with Chrome minimized, tools answer instead of hanging", async () => {
    const { cdpConnect } = await import("./lib.mjs");
    const b = await cdpConnect(chrome.version.webSocketDebuggerUrl);
    const { targetInfos } = await b.send("Target.getTargets");
    const pt = targetInfos.find((t) => t.type === "page" && t.url.includes("/playground/"));
    const { windowId } = await b.send("Browser.getWindowForTarget", { targetId: pt.targetId });
    // Record desktop notifications instead of showing them.
    const swEval = async (expr) => {
      const t = (await (await fetch(`http://127.0.0.1:${chrome.port}/json/list`)).json()).find((x) => x.type === "service_worker" && x.url.includes(EXT_ID));
      const c = await cdpConnect(t.webSocketDebuggerUrl);
      try { return (await c.send("Runtime.evaluate", { expression: `(async()=>{${expr}})()`, awaitPromise: true, returnByValue: true })).result.value; } finally { c.close(); }
    };
    await swEval(`globalThis.__notes = []; chrome.notifications.create = (id, o, cb) => { __notes.push({ id, ...o }); cb?.(id); }; return 1;`);
    await b.send("Browser.setWindowBounds", { windowId, bounds: { windowState: "minimized" } });
    await sleep(1000);
    const timed = async (name, a) => { const t0 = Date.now(); const r = await mcp.callTool({ name, arguments: a }); return { r, ms: Date.now() - t0 }; };
    // Chrome draws nothing for a minimized window: a screenshot is either an
    // image or says so at once, never an out-of-date picture or a long hang.
    const shot = await timed("browser_screenshot", {});
    const image = shot.r.content.some((x) => x.type === "image");
    expect(shot.ms < 15000 && (image || /window is minimized/.test(textOf(shot.r))), `screenshot: ${shot.ms}ms ${textOf(shot.r)}`);
    // Clicks and reading work in the background, and the window stays minimized.
    const click = await timed("browser_click", { selector: "#notify" });
    expect(!click.r.isError && click.ms < 10000, `click took ${click.ms}ms: ${textOf(click.r)}`);
    const snap = await timed("browser_snapshot", {});
    expect(!snap.r.isError, textOf(snap.r));
    const { bounds } = await b.send("Browser.getWindowBounds", { windowId });
    expect(bounds.windowState === "minimized", `the window was brought back: ${bounds.windowState}`);
    // When the screenshot could not be taken, the user hears about it too.
    if (!image) {
      const notes = await swEval(`return __notes`);
      expect(notes.some((n) => /cannot see the page/.test(n.title) && n.buttons?.[0]?.title === "Show Chrome"), `no notification: ${JSON.stringify(notes)}`);
    }
    b.close();
    return `screenshot ${shot.ms}ms (${image ? "image" : "says minimized"}); click ${click.ms}ms; window stayed minimized`;
  });
} catch (err) {
  console.log(`\nHARNESS ERROR: ${err.stack}`);
  results.push({ name: "harness", ok: false, err: err.message });
} finally {
  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} passed${failed.length ? `; failed: ${failed.map((f) => f.name).join(", ")}` : ""}`);
  if (failed.length) {
    // Evidence for intermittent failures: the helper's view of the same run.
    const log = path.join(os.homedir(), ".periscope", "host.log");
    if (fs.existsSync(log)) console.log(`\nLast lines of ${log}:\n${fs.readFileSync(log, "utf8").trim().split("\n").slice(-25).join("\n")}`);
  }
  try { await mcp?.close(); } catch {}
  if (!args.has("--keep-open")) { await stopChrome(chrome); server?.close(); }
  process.exitCode = failed.length ? 1 : 0;
  if (!args.has("--keep-open")) setTimeout(() => process.exit(process.exitCode), 500);
}
