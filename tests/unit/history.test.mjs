// The panel's chat history: what is stored, how it is trimmed, ordered and searched.
import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const h = await import(pathToFileURL(path.join(REPO, "extension", "panel", "history.js")));

const thread = (messages, extra = {}) => ({ convoId: "c1", convoCreated: 1000, windowId: null, messages, ...extra });
const entry = (id, over = {}) => ({ id, title: `Chat ${id}`, page: { title: "Page", url: "https://example.com/" }, scope: "tab", createdAt: 1, updatedAt: 2, messages: [{ role: "user", text: "hi" }, { role: "assistant", text: "hello" }], ...over });

// A stand-in for chrome.storage.local.
function fakeStorage() {
  const data = {};
  globalThis.chrome = { storage: { local: {
    get: async (k) => (k in data ? { [k]: structuredClone(data[k]) } : {}),
    set: async (o) => { Object.assign(data, structuredClone(o)); },
    remove: async (k) => { delete data[k]; },
  } } };
  return data;
}

test("toEntry titles the chat with the first user message on one line, at most 80 characters", () => {
  const long = `${"word ".repeat(40)}end`;
  const e = h.toEntry(thread([{ role: "assistant", text: "Hello" }, { role: "user", text: `  Why\n\n does   this fail? ${long}` }]), { title: "Acme", url: "https://acme.test/x" }, 5000);
  assert.ok(e.title.startsWith("Why does this fail? word word"), e.title);
  assert.ok(e.title.length <= 80, `title is ${e.title.length} chars`);
  assert.equal(e.id, "c1");
  assert.equal(e.createdAt, 1000);
  assert.equal(e.updatedAt, 5000);
  assert.deepEqual(e.page, { title: "Acme", url: "https://acme.test/x" });
  assert.equal(e.scope, "tab");
  assert.equal(h.toEntry(thread([{ role: "user", text: "x" }], { windowId: 7 }), null).scope, "window");
  assert.deepEqual(h.toEntry(thread([{ role: "user", text: "x" }]), null).page, { title: "", url: "" });
  assert.equal(h.toEntry(thread([{ role: "user", text: "x" }], { convoCreated: null }), null, 42).createdAt, 42);
});

test("toEntry trims long text, keeps steps as status and title only, and drops empty messages", () => {
  const steps = Array.from({ length: 40 }, (_, i) => ({ status: "ok", title: `Step ${i}`, why: "because", result: "secret result" }));
  const e = h.toEntry(thread([
    { role: "user", text: "go" },
    { role: "assistant", text: "x".repeat(9000), steps },
    { role: "assistant", text: "" }, // a reply that has not started
  ]), null);
  assert.equal(e.messages.length, 2);
  assert.equal(e.messages[1].text.length, 8000);
  assert.equal(e.messages[1].steps.length, 30);
  assert.deepEqual(e.messages[1].steps[29], { status: "ok", title: "Step 39" }, "the latest steps are kept");
  assert.equal(e.messages[0].steps, undefined);
});

test("trimEntry keeps the latest 100 messages and does not touch its input", () => {
  const messages = Array.from({ length: 120 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", text: `m${i}` }));
  const input = entry("a", { messages });
  const out = h.trimEntry(input);
  assert.equal(out.messages.length, 100);
  assert.equal(out.messages[0].text, "m20");
  assert.equal(out.messages[99].text, "m119");
  assert.equal(input.messages.length, 120);
  assert.equal(h.trimEntry(entry("b", { title: "" })).title, "hi", "a missing title comes from the first user message");
});

test("upsert puts the newest first and replaces by id", () => {
  let list = [];
  list = h.upsert(list, entry("a"));
  list = h.upsert(list, entry("b"));
  list = h.upsert(list, entry("c"));
  assert.deepEqual(list.map((e) => e.id), ["c", "b", "a"]);
  list = h.upsert(list, entry("a", { title: "Changed" }));
  assert.deepEqual(list.map((e) => e.id), ["a", "c", "b"]);
  assert.equal(list[0].title, "Changed");
  assert.equal(list.length, 3);
});

test("upsert keeps at most 100 conversations and drops the oldest", () => {
  let list = [];
  for (let i = 0; i < 101; i++) list = h.upsert(list, entry(`c${i}`));
  assert.equal(list.length, 100);
  assert.equal(list[0].id, "c100");
  assert.equal(list[99].id, "c1");
  assert.ok(!list.some((e) => e.id === "c0"));
});

test("upsert trims a long conversation to 100 messages", () => {
  const messages = Array.from({ length: 120 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", text: `m${i}` }));
  const list = h.upsert([], entry("a", { messages }));
  assert.equal(list[0].messages.length, 100);
  assert.equal(list[0].messages[0].text, "m20");
});

test("upsert drops the oldest conversations once the JSON is over the size cap", () => {
  const big = (id) => entry(id, { messages: Array.from({ length: 100 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", text: "y".repeat(8000) })) });
  let list = [];
  for (let i = 0; i < 12; i++) list = h.upsert(list, big(`b${i}`));
  assert.ok(list.length < 12 && list.length >= 4, `kept ${list.length}`);
  assert.ok(JSON.stringify(list).length <= h.MAX_BYTES, "the stored array is within the cap");
  assert.equal(list[0].id, "b11", "the newest stays");
  assert.ok(!list.some((e) => e.id === "b0"), "the oldest went first");
  // A small cap, to see the order precisely.
  const small = [entry("x"), entry("y"), entry("z")];
  const one = JSON.stringify(entry("n")).length;
  const out = h.upsert(small, entry("n"), one * 2 + 10);
  assert.deepEqual(out.map((e) => e.id), ["n", "x"]);
  assert.deepEqual(h.upsert(small, entry("n"), 10).map((e) => e.id), ["n"], "the newest is always kept");
});

test("search matches title, page title, page address and message text in any case", () => {
  const list = [
    entry("a", { title: "Summarize the invoice", page: { title: "Billing", url: "https://pay.example.com/invoices" } }),
    entry("b", { title: "Fix the layout", page: { title: "Dashboard", url: "https://app.example.org/home" }, messages: [{ role: "user", text: "Fix the layout" }, { role: "assistant", text: "The Sidebar overflows at 400px." }] }),
  ];
  const ids = (q) => h.search(list, q).map((e) => e.id);
  assert.deepEqual(ids("INVOICE"), ["a"]);
  assert.deepEqual(ids("billing"), ["a"]);
  assert.deepEqual(ids("app.example.org"), ["b"]);
  assert.deepEqual(ids("sidebar overflows"), ["b"]);
  assert.deepEqual(ids("example"), ["a", "b"]);
  assert.deepEqual(ids("invoice sidebar"), [], "every word has to match");
  assert.deepEqual(ids("  "), ["a", "b"], "an empty search lists everything");
  assert.deepEqual(ids("nothing like this"), []);
});

test("pageLabel falls back to the host", () => {
  assert.equal(h.pageLabel(entry("a")), "Page");
  assert.equal(h.pageLabel(entry("a", { page: { title: "", url: "https://news.example.com/a/b" } })), "news.example.com");
  assert.equal(h.pageLabel(entry("a", { page: { title: "", url: "" } })), "");
});

test("save, load, remove and clear work on chrome.storage.local", async () => {
  const data = fakeStorage();
  assert.deepEqual(await h.load(), []);
  await h.save(entry("a"));
  await h.save(entry("b"), entry("c"));
  assert.deepEqual((await h.load()).map((e) => e.id), ["c", "b", "a"]);
  await h.save(entry("a", { title: "Again" }));
  assert.deepEqual((await h.load()).map((e) => e.id), ["a", "c", "b"]);
  await h.remove("c");
  assert.deepEqual((await h.load()).map((e) => e.id), ["a", "b"]);
  await h.clear();
  assert.deepEqual(await h.load(), []);
  assert.ok(!(h.HISTORY_KEY in data));
  data[h.HISTORY_KEY] = [{ nonsense: true }, entry("ok"), null];
  assert.deepEqual((await h.load()).map((e) => e.id), ["ok"], "damaged rows are ignored");
});

test("saves started together all land", async () => {
  fakeStorage();
  await Promise.all(Array.from({ length: 10 }, (_, i) => h.save(entry(`p${i}`))));
  assert.equal((await h.load()).length, 10);
});
