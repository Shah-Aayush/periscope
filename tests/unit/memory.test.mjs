// The panel's memory: what is saved, what is refused, and how it reaches a prompt.
import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
await import(pathToFileURL(path.join(REPO, "extension", "security.js")));
const memory = await import(pathToFileURL(path.join(REPO, "extension", "panel", "memory.js")));
const { conversationSection } = await import(pathToFileURL(path.join(REPO, "extension", "panel", "conversation.js")));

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

test("section lists facts newest first and is empty without any", () => {
  assert.equal(memory.section([]), "");
  assert.equal(memory.section(undefined), "");
  const text = memory.section([{ id: "b", text: "Second", ts: 2 }, { id: "a", text: "First\nline", ts: 1 }]);
  assert.equal(text, "MEMORY (facts the user asked you to keep; use them when relevant):\n- Second\n- First line\n");
});

test("section stops at about 4000 characters and keeps the newest", () => {
  const items = Array.from({ length: 20 }, (_, i) => ({ id: String(i), text: `${i}: ${"x".repeat(496)}`, ts: 100 - i }));
  const text = memory.section(items);
  assert.ok(text.length <= 4000 + 100, String(text.length));
  assert.ok(text.includes("- 0: x") && !text.includes("- 19: x"));
});

test("memory goes in front of the conversation in the shared section", () => {
  const items = [{ id: "a", text: "Preet Patel: preet@example.com", ts: 1 }];
  assert.equal(conversationSection("", []), "");
  assert.equal(conversationSection("User: hi"), "CONVERSATION SO FAR (earlier in this chat; the newest message comes after it):\nUser: hi\n");
  const both = conversationSection("User: hi", items);
  assert.ok(both.indexOf("MEMORY (facts") === 0 && both.indexOf("MEMORY (facts") < both.indexOf("CONVERSATION SO FAR"));
  assert.ok(conversationSection("", items).startsWith("MEMORY (facts"));
});

test("looksSecret refuses passwords, keys, tokens and card numbers but not contact details", () => {
  for (const bad of [
    "my password is hunter2",
    "Password: correct-horse",
    "pin = 4821",
    "the api key is abc",
    "use sk-live-abcdefghijklmnopqrstuvwx for billing",
    "token ghp_abcdefghijklmnopqrstuvwxyz0123456789",
    "card 4111 1111 1111 1111",
    "card 4111-1111-1111-1111 exp 12/30",
    "aws AKIAABCDEFGHIJKLMNOP",
  ]) assert.equal(memory.looksSecret(bad), true, bad);
  for (const ok of [
    "Preet Patel: preet@example.com, +1 555 123 4567",
    "The referral form lives at https://jobs.example.com/refer",
    "Order 1234 5678 9012 3456 is not a card",
    "Prefers the Security team for VPN tickets",
  ]) assert.equal(memory.looksSecret(ok), false, ok);
});

test("REMEMBER lines are taken out of an Ask answer", () => {
  const r = memory.takeRemember("Sure, I will keep that.\n\nREMEMBER: Preet Patel: preet@example.com\n  REMEMBER:  Team is Security \nThe page shows 3 jobs.");
  assert.deepEqual(r.facts, ["Preet Patel: preet@example.com", "Team is Security"]);
  assert.equal(r.text, "Sure, I will keep that.\n\nThe page shows 3 jobs.");
  assert.deepEqual(memory.takeRemember("No facts here. Remember to breathe.").facts, []);
  assert.equal(memory.takeRemember("REMEMBER: only this").text, "");
  assert.deepEqual(memory.takeRemember("REMEMBER:   ").facts, [], "an empty line is not a fact");
});

test("add keeps newest first, de-duplicates, trims to 500 characters and caps at 200", async () => {
  const data = fakeStorage();
  assert.equal(await memory.add("  first fact  "), true);
  assert.equal(await memory.add("second fact"), true);
  assert.equal(await memory.add("FIRST FACT"), true);
  let items = await memory.load();
  assert.deepEqual(items.map((i) => i.text), ["FIRST FACT", "second fact"]);
  assert.ok(items.every((i) => i.id && i.ts));
  assert.equal(await memory.add("y".repeat(900)), true);
  assert.equal((await memory.load())[0].text.length, 500);
  for (let i = 0; i < 210; i++) await memory.add(`fact ${i}`);
  items = await memory.load();
  assert.equal(items.length, 200);
  assert.equal(items[0].text, "fact 209");
  assert.equal(data.periscopeMemory.length, 200);
});

test("add refuses empty text and secrets, and stores nothing", async () => {
  const data = fakeStorage();
  assert.equal(await memory.add("   "), false);
  assert.equal(await memory.add("my password is hunter2"), false);
  assert.equal(await memory.add("card 4111 1111 1111 1111"), false);
  assert.equal(await memory.add("sk-live-abcdefghijklmnopqrstuvwx"), false);
  assert.deepEqual(await memory.load(), []);
  assert.equal("periscopeMemory" in data, false);
});

test("remove deletes one fact and clear deletes all", async () => {
  fakeStorage();
  await memory.add("one");
  await memory.add("two");
  const [, one] = await memory.load();
  await memory.remove(one.id);
  assert.deepEqual((await memory.load()).map((i) => i.text), ["two"]);
  await memory.remove("nope");
  assert.equal((await memory.load()).length, 1);
  await memory.clear();
  assert.deepEqual(await memory.load(), []);
});
