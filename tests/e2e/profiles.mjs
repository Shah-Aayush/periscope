#!/usr/bin/env node
/**
 * Two Chrome profiles at once, and a page where another extension opens a
 * frame of its own, with real Chrome.
 *
 * Usage (from tests/):  node e2e/profiles.mjs
 *
 * Fully isolated: its own state folder, bridge and launcher, so the Periscope
 * you use is neither re-registered nor restarted.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const STATE = fs.mkdtempSync(path.join(os.tmpdir(), "psc-"));
process.env.PERISCOPE_STATE_DIR = STATE; // before lib.mjs looks for the launcher
const { REPO, EXT_ID, sleep, startServer, launchChrome, stopChrome, loadExtension, cdpConnect, mcpClient, textOf } = await import("./lib.mjs");

const PIPE = process.platform === "win32" ? `\\\\.\\pipe\\periscope-profiles-${process.pid}` : path.join(STATE, "b.sock");
const env = { PERISCOPE_PIPE: PIPE, PERISCOPE_STATE_DIR: STATE, PERISCOPE_SHELL_ENV: "0" };
if (process.platform !== "win32") {
  fs.writeFileSync(path.join(STATE, "periscope-host.sh"), `#!/bin/sh\nexec "${process.execPath}" "${path.join(REPO, "native-host", "host.js")}" "$@"\n`, { mode: 0o755 });
}

const PORT = 8775, BASE = `http://127.0.0.1:${PORT}`;
const results = [];
async function check(name, fn) {
  const t0 = Date.now();
  try { const d = await fn(); results.push(true); console.log(`  PASS ${name} (${Date.now() - t0}ms)${d ? ` - ${d}` : ""}`); }
  catch (err) { results.push(false); console.log(`  FAIL ${name} (${Date.now() - t0}ms)\n       ${err.message.split("\n").join("\n       ")}`); }
}
const expect = (c, m) => { if (!c) throw new Error(m); };
const call = async (mcp, name, args = {}) => { const r = await mcp.callTool({ name, arguments: args }); return { text: textOf(r), isError: !!r.isError }; };
const good = async (mcp, name, args) => { const r = await call(mcp, name, args); expect(!r.isError, `${name}: ${r.text}`); return r.text; };
async function until(fn, ms = 12000) {
  const end = Date.now() + ms;
  let last;
  while (Date.now() < end) { try { last = await fn(); if (last) return last; } catch (err) { last = err.message; } await sleep(300); }
  throw new Error(`gave up waiting: ${last}`);
}
async function swEval(chrome, expr) {
  const t = await until(async () => (await (await fetch(`http://127.0.0.1:${chrome.port}/json/list`)).json()).find((x) => x.type === "service_worker" && x.url.includes(EXT_ID)));
  const c = await cdpConnect(t.webSocketDebuggerUrl);
  try { return (await c.send("Runtime.evaluate", { expression: `(async()=>{${expr}})()`, awaitPromise: true, returnByValue: true })).result.value; } finally { c.close(); }
}

let server, one, two, mcp, mcp2;
try {
  server = await startServer(PORT);
  one = await launchChrome({ env });
  await loadExtension(one);
  mcp = await mcpClient(env);
  await until(async () => /Connected: yes/.test((await call(mcp, "browser_status")).text));

  console.log("\nA page another extension opens a frame on");
  const b = await cdpConnect(one.version.webSocketDebuggerUrl);
  await b.send("Extensions.loadUnpacked", { path: path.join(REPO, "tests", "e2e", "fixtures", "field-popup") });
  b.close();
  const open = () => good(mcp, "browser_navigate", { url: `${BASE}/field-popup/` });
  await check("fill_form fills fields that open another extension's popup", async () => {
    await open();
    const out = await good(mcp, "browser_fill_form", { fields: [{ selector: "#name", value: "Asha" }, { selector: "#client", value: "AB1234" }, { selector: "#address", value: "http://127.0.0.1:8099/" }] });
    expect(/3 of 3/.test(out), out);
  });
  await check("evaluate and click still work with the popup open", async () => {
    expect(/true/.test(await good(mcp, "browser_evaluate", { expression: "!!document.querySelector('#field-popup')" })), "the fixture opened no popup");
    await good(mcp, "browser_click", { selector: "#save" });
    expect(/Saved Asha \/ AB1234 \/ http/.test(await good(mcp, "browser_get_text")), "the form was not saved with every value");
  });
  await check("type and submit work with the popup open", async () => {
    await open();
    await good(mcp, "browser_type", { selector: "#client", text: "ZX9", submit: true });
    expect(/Saved\s+\/ ZX9/.test(await good(mcp, "browser_get_text")), "not submitted");
  });
  await check("a key press says what is in the way", async () => {
    const r = await call(mcp, "browser_press_key", { key: "ArrowDown" });
    expect(r.isError && /another extension/i.test(r.text), r.text);
  });
  await check("full control comes back once the popup is gone", async () => {
    await good(mcp, "browser_evaluate", { expression: "document.querySelector('#field-popup').remove()" });
    await good(mcp, "browser_press_key", { key: "ArrowDown" });
  });

  console.log("\nTwo Chrome profiles at once");
  two = await launchChrome({ env });
  await loadExtension(two);
  const ids = {};
  await check("both profiles are listed, the first as the default", async () => {
    const list = await until(async () => { const t = await good(mcp, "browser_profiles"); return /^2 Chrome/.test(t) && t; });
    ids.one = await swEval(one, `return (await chrome.storage.local.get("periscopeProfileId")).periscopeProfileId`);
    ids.two = await swEval(two, `return (await chrome.storage.local.get("periscopeProfileId")).periscopeProfileId`);
    expect(ids.one && ids.two && ids.one !== ids.two, JSON.stringify(ids));
    expect(list.includes(`${ids.one}, default, in use by this session`) && list.includes(`- ${ids.two},`), list);
  });
  await check("each session works in its own profile", async () => {
    mcp2 = await mcpClient(env);
    expect(/now works in/.test(await good(mcp2, "browser_profiles", { action: "use", profile: ids.two })), "not picked");
    await good(mcp, "browser_navigate", { url: `${BASE}/onboarding-form/` });
    await good(mcp2, "browser_navigate", { url: `${BASE}/playground/` });
    const [a, b2] = [await good(mcp, "browser_tabs"), await good(mcp2, "browser_tabs")];
    expect(/onboarding-form/.test(a) && !/playground/.test(a), a);
    expect(/playground/.test(b2) && !/onboarding-form/.test(b2), b2);
    expect(/one of 2 connected/.test(await good(mcp2, "browser_status")), "status does not name the profile");
  });
  await check("read-only access in one profile does not affect the other", async () => {
    await swEval(two, `const k = "periscopeSettings"; const r = await chrome.storage.local.get(k); await chrome.storage.local.set({ [k]: { ...(r[k] ?? {}), ideAccess: "read" } })`);
    const r = await call(mcp2, "browser_evaluate", { expression: "1" });
    expect(r.isError && /read-only/.test(r.text), r.text);
    await good(mcp, "browser_evaluate", { expression: "1" });
    await swEval(two, `const k = "periscopeSettings"; const r = await chrome.storage.local.get(k); await chrome.storage.local.set({ [k]: { ...r[k], ideAccess: "full" } })`);
  });
  await check("closing the first profile: its session stops, the other carries on", async () => {
    await stopChrome(one); one = null;
    await until(async () => !(await call(mcp2, "browser_tabs")).isError);
    const r = await call(mcp, "browser_tabs");
    expect(r.isError && r.text.includes(ids.one) && r.text.includes(ids.two) && !/playground/.test(r.text), r.text);
    await good(mcp, "browser_profiles", { action: "use", profile: ids.two });
    expect(/playground/.test(await good(mcp, "browser_tabs")), "did not switch when told to");
  });
} catch (err) {
  console.log(`\nHARNESS ERROR: ${err.stack}`);
  results.push(false);
} finally {
  const failed = results.filter((r) => !r).length;
  console.log(`\n${results.length - failed}/${results.length} passed`);
  if (failed && fs.existsSync(path.join(STATE, "host.log"))) console.log(fs.readFileSync(path.join(STATE, "host.log"), "utf8").split("\n").slice(-30).join("\n"));
  for (const m of [mcp, mcp2]) try { await m?.close(); } catch {}
  await stopChrome(one); await stopChrome(two); server?.close();
  try { fs.rmSync(STATE, { recursive: true, force: true }); } catch {}
  process.exit(failed ? 1 : 0);
}
