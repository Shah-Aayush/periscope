// Watches (extension/bg/watch.js): long waits in short slices the agent re-arms.
import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const W = await import(pathToFileURL(path.join(REPO, "extension", "bg", "watch.js")));
const { TOOLS, TOOL_TIMEOUTS } = createRequire(import.meta.url)(path.join(REPO, "mcp-server", "tools.js"));

/** A fake browser: one tab, a clock that moves only when someone sleeps, a scripted page. */
function world() {
  const b = {
    t: 0,
    tabs: new Map([[7, { id: 7, url: "https://mail.example.com/inbox", title: "Inbox", windowId: 1 }]]),
    page: {}, // what watchCheck reports
    card: null, // { status, note } once shown
    shown: 0,
    saved: null,
    changes: [],
    at: [], // [time, fn] scripted events
  };
  const run = () => { for (const e of b.at.filter((e) => e[0] <= b.t)) { e[1](); b.at.splice(b.at.indexOf(e), 1); } };
  b.env = {
    now: () => b.t,
    sleep: async (ms) => { b.t += ms; run(); },
    getTab: async (id) => b.tabs.get(id) ?? null,
    newestTabId: async () => Math.max(...b.tabs.keys()),
    newTabs: async (w) => [...b.tabs.values()].filter((t) => t.id > w.baseline.maxTabId && t.windowId === w.baseline.windowId),
    checkPage: async () => ({ ...b.page }),
    card: {
      show: async () => { b.shown++; b.card = { status: "waiting" }; },
      state: async () => b.card,
      close: async () => { b.card = null; },
    },
    save: (list) => { b.saved = list; },
    onChange: (w) => b.changes.push(w.hit ? "hit" : w.ended ?? "armed"),
    every: (fn) => { b.tick = fn; return () => { b.tick = null; }; }, // the test runs the background tick by hand
  };
  b.watcher = W.createWatcher(b.env);
  return b;
}

const tab = (b) => b.tabs.get(7);

test("a slice with no change says still waiting, with the id to re-arm, and is not an error", async () => {
  const b = world();
  const w = await b.watcher.arm({ urlChange: true }, "ide:proj", tab(b));
  const r = await b.watcher.wait(w, 45000);
  assert.equal(r.status, "waiting");
  assert.match(r.text, /Still waiting for the URL to change \(watch w1, .* ends in /);
  assert.match(r.text, /Call browser_watch with \{"id":"w1"\} to keep waiting/);
});

test("re-arming over several slices wakes on a URL change minutes later and says what changed", async () => {
  const b = world();
  const wr = W.createWatcher(b.env);
  const w = await wr.arm({ urlChange: true }, "ide:proj", tab(b));
  b.at.push([130000, () => { tab(b).url = "https://console.example.com/kyc/done"; tab(b).title = "KYC complete"; }]);
  let r;
  let calls = 0;
  do { r = await wr.wait(wr.find(w.id, "ide:proj"), 45000); calls++; } while (r.status === "waiting");
  assert.equal(r.status, "changed");
  assert.equal(calls, 3);
  assert.match(r.text, /^Changed after 2 min 1\d s: the URL changed to https:\/\/console\.example\.com\/kyc\/done \("KYC complete"\)\.$/);
  assert.equal(wr.find(w.id, "ide:proj"), null, "a reported watch is gone");
});

test("a quick A -> B -> A navigation between slices is not missed", async () => {
  const b = world();
  const wr = W.createWatcher(b.env);
  const w = await wr.arm({ urlChange: true }, null, tab(b));
  wr.sawUrl(7, "https://mail.example.com/verify?t=1"); // seen by tabs.onUpdated
  const r = await wr.wait(w, 5000);
  assert.equal(r.status, "changed");
  assert.match(r.text, /verify\?t=1/);
});

test("the background tick keeps what it saw between slices, and drops results nobody fetched", async () => {
  const b = world();
  const wr = W.createWatcher(b.env);
  const w = await wr.arm({ selector: ".toast-success" }, null, tab(b));
  b.page = { selector: 'status "Saved" [ref=e4]' };
  await b.tick(); // between slices the toast shows ...
  b.page = {}; // ... and goes away again before the agent re-arms
  const r = await wr.wait(w, 1000);
  assert.match(r.text, /\.toast-success appeared: status "Saved" \[ref=e4\]/);
  // An answer nobody came back for is dropped after 10 minutes, and the tick stops.
  const w2 = await wr.arm({ urlChange: true }, null, tab(b));
  tab(b).url = "https://x.example.com/";
  await b.tick();
  b.t += 11 * 60000;
  await b.tick();
  assert.equal(wr.find(w2.id, null), null);
  assert.equal(b.tick, null, "the tick stops when there is nothing to watch");
});

test("text, element and new-tab conditions report what appeared", async () => {
  const b = world();
  const wr = W.createWatcher(b.env);
  const w = await wr.arm({ text: "Email verified", newTab: true }, null, tab(b));
  b.at.push([3000, () => { b.page = { text: 'heading "Email verified" [ref=e9]' }; b.tabs.set(9, { id: 9, url: "https://app.example.com/welcome", title: "Welcome", windowId: 1 }); }]);
  const r = await wr.wait(w, 10000);
  assert.equal(r.status, "changed");
  assert.match(r.text, /"Email verified" appeared in heading "Email verified" \[ref=e9\]/);
  assert.match(r.text, /a new tab opened: \[9\] "Welcome" https:\/\/app\.example\.com\/welcome/);
});

test("a tab in another window is not a new tab for this watch", async () => {
  const b = world();
  const wr = W.createWatcher(b.env);
  const w = await wr.arm({ newTab: true }, null, tab(b));
  b.tabs.set(12, { id: 12, url: "https://news.example.com", windowId: 2 });
  assert.equal((await wr.wait(w, 3000)).status, "waiting");
});

test("a card waits for Done, is shown again after the page navigates, and reports the note", async () => {
  const b = world();
  const wr = W.createWatcher(b.env);
  const w = await wr.arm({ message: "Verify your email, then click Done." }, "ide:proj", tab(b));
  assert.equal((await wr.wait(w, 2000)).status, "waiting");
  assert.equal(b.shown, 1);
  b.card = null; // the page navigated and the card went with it
  assert.equal((await wr.wait(w, 2000)).status, "waiting");
  assert.equal(b.shown, 2, "the card is put back");
  wr.cardAnswered(7, { status: "continue", note: "done, code was 4411" });
  const r = await wr.wait(w, 2000);
  assert.match(r.text, /the user clicked Done\. Their note: "done, code was 4411"/);
  assert.equal(b.card, null, "the card is closed");
  assert.deepEqual(b.changes, ["armed", "hit"]);
});

test("Cancel on the card is reported too", async () => {
  const b = world();
  const wr = W.createWatcher(b.env);
  const w = await wr.arm({ message: "Upload the document" }, null, tab(b));
  await wr.wait(w, 1000);
  b.card = { status: "cancelled", note: "" };
  assert.match((await wr.wait(w, 1000)).text, /the user clicked Cancel/);
});

test("a watch ends after forMinutes, with a plain message", async () => {
  const b = world();
  const wr = W.createWatcher(b.env);
  const w = await wr.arm({ selector: "#done", forMinutes: 1 }, null, tab(b));
  let r;
  do { r = await wr.wait(w, 45000); } while (r.status === "waiting");
  assert.equal(r.status, "expired");
  assert.match(r.text, /Watch w1 ended after 1 min without a change \(it was waiting for #done to appear\)/);
});

test("a closed tab ends the wait", async () => {
  const b = world();
  const wr = W.createWatcher(b.env);
  const w = await wr.arm({ urlChange: true }, null, tab(b));
  b.tabs.delete(7);
  assert.match((await wr.wait(w, 1000)).text, /the tab was closed/);
});

test("watches belong to their task, can be cancelled, and need a condition", async () => {
  const b = world();
  const wr = W.createWatcher(b.env);
  const w = await wr.arm({ urlChange: true }, "ide:a", tab(b));
  assert.equal(wr.find(w.id, "ide:b"), null);
  assert.ok(wr.find(w.id, "ide:a"));
  await wr.cancel(w);
  assert.equal(wr.find(w.id, "ide:a"), null);
  await assert.rejects(() => wr.arm({}, null, tab(b)), /Say what to wait for/);
  await assert.rejects(() => wr.arm({ text: "   " }, null, tab(b)), /Say what to wait for/);
});

test("watch definitions are saved and come back after a service worker restart", async () => {
  const b = world();
  const wr = W.createWatcher(b.env);
  await wr.arm({ urlIncludes: "/dashboard" }, "ide:a", tab(b));
  assert.equal(b.saved.length, 1);
  const again = W.createWatcher(b.env);
  again.restore(JSON.parse(JSON.stringify(b.saved)));
  const w = again.find("w1", "ide:a");
  assert.ok(w);
  tab(b).url = "https://app.example.com/dashboard";
  assert.match((await again.wait(w, 1000)).text, /the URL is now https:\/\/app\.example\.com\/dashboard/);
  const next = await again.arm({ urlChange: true }, null, tab(b));
  assert.equal(next.id, "w2", "ids continue after a restore");
});

test("a slice always fits inside the MCP client timeout and the server's own timeout", () => {
  assert.ok(W.SLICE_MAX_S * 1000 < 60000, "under the 60 s default request timeout of MCP clients");
  assert.ok(TOOL_TIMEOUTS.browser_watch > W.SLICE_MAX_S * 1000 + 5000);
  const tool = TOOLS.find((t) => t.name === "browser_watch");
  assert.match(tool.description, /call again with \{id\}/);
  assert.ok(tool.description.length < 500, "keep the description short");
});
