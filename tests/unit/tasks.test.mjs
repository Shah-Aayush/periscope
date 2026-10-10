// Task registry (extension/bg/tasks.js): one tab group per agent task, against a
// small in-memory stand-in for the chrome.tabs / chrome.tabGroups APIs.
import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const NONE = -1;
let loads = 0;

function fakeChrome() {
  const ev = () => { const fns = []; return { addListener: (f) => fns.push(f), fire: (...a) => Promise.all(fns.map((f) => f(...a))) }; };
  const tabs = new Map();
  const groups = new Map();
  let nextGroup = 100;
  const session = {};
  const c = {
    tabs: new Map(), groups,
    storage: { session: { get: async (k) => ({ [k]: session[k] }), set: async (o) => Object.assign(session, o) } },
  };
  const setGroup = async (tab, groupId) => {
    const before = tab.groupId;
    tab.groupId = groupId;
    if (before !== groupId) await c.tabs.onUpdated.fire(tab.id, { groupId }, tab);
    if (before !== NONE && ![...tabs.values()].some((t) => t.groupId === before)) { const g = groups.get(before); groups.delete(before); await c.tabGroups.onRemoved.fire(g); }
  };
  c.tabs = {
    _all: tabs,
    onRemoved: ev(), onUpdated: ev(), onAttached: ev(), onActivated: ev(), onCreated: ev(),
    get: async (id) => { const t = tabs.get(id); if (!t) throw new Error(`No tab with id: ${id}`); return { ...t }; },
    query: async (q = {}) => [...tabs.values()].filter((t) => (q.active == null || t.active === q.active) && (q.windowId == null || t.windowId === q.windowId)).map((t) => ({ ...t })),
    group: async ({ tabIds, groupId, createProperties }) => {
      let id = groupId;
      if (id == null) { id = nextGroup++; groups.set(id, { id, windowId: createProperties.windowId, title: "", color: "grey", collapsed: false }); }
      for (const t of tabIds) await setGroup(tabs.get(t), id);
      return id;
    },
    ungroup: async (id) => setGroup(tabs.get(id), NONE),
    update: async (id, p) => Object.assign(tabs.get(id), p),
  };
  c.tabGroups = {
    onRemoved: ev(),
    get: async (id) => { const g = groups.get(id); if (!g) throw new Error("No group"); return { ...g }; },
    update: async (id, p) => Object.assign(groups.get(id), p),
  };
  c.addTab = (t) => { const tab = { groupId: NONE, active: false, pinned: false, incognito: false, ...t }; tabs.set(tab.id, tab); return { ...tab }; };
  c.moveToWindow = async (id, windowId) => { const t = tabs.get(id); await setGroup(t, NONE); t.windowId = windowId; await c.tabs.onAttached.fire(id, { newWindowId: windowId }); };
  return c;
}

async function load() {
  globalThis.chrome = fakeChrome();
  const mod = await import(`${pathToFileURL(path.join(REPO, "extension", "bg", "tasks.js"))}?n=${++loads}`);
  return { tasks: mod, chrome: globalThis.chrome };
}

const settle = () => new Promise((r) => setTimeout(r, 10));

test("group titles are the first words of the task, with what it needs from the user", async () => {
  const { tasks } = await load();
  assert.equal(tasks.shortTitle("Create a high priority ticket for Grace Hopper on the Security team"), "Create a high priority");
  assert.equal(tasks.shortTitle("Supercalifragilisticexpialidocious-and-more-words"), "Supercalifragilisticexpialid");
  assert.equal(tasks.shortTitle("Compare prices."), "Compare prices");
  assert.equal(tasks.label({ title: "Fill form", status: "running" }), "Fill form");
  // The state comes first, where the tab strip still shows it, and long names are kept short.
  assert.equal(tasks.label({ title: "Fill form", status: "waiting" }), "? Fill form");
  assert.equal(tasks.label({ title: "Fill form", status: "done" }), "\u2713 Fill form");
  assert.equal(tasks.label({ title: "Security VPN ticket for the floor", status: "done" }), "\u2713 Security VPN ticket");
  // A name is not cut down to its first word or two.
  assert.equal(tasks.label({ title: "Bob IDE: checkout-app", status: "running" }), "Bob IDE: checkout-app");
  assert.equal(tasks.label({ title: "Bob IDE: checkout-app", status: "done" }), "\u2713 Bob IDE: checkout-a\u2026");
});

test("each task gets its own group and colour; its tabs in a window share one group", async () => {
  const { tasks, chrome } = await load();
  const a = chrome.addTab({ id: 1, windowId: 1, active: true });
  const b = chrome.addTab({ id: 2, windowId: 1 });
  const c = chrome.addTab({ id: 3, windowId: 1 });
  await tasks.ensure("p:one", { title: "Fill the form" });
  await tasks.adopt("p:one", a);
  await tasks.adopt("p:one", b);
  await tasks.ensure("p:two", { title: "Compare prices" });
  await tasks.adopt("p:two", c);
  const [g1, g2] = [chrome.tabs._all.get(1).groupId, chrome.tabs._all.get(3).groupId];
  assert.equal(chrome.tabs._all.get(2).groupId, g1);
  assert.notEqual(g1, g2);
  assert.equal(chrome.groups.get(g1).title, "Fill the form");
  assert.equal(chrome.groups.get(g2).title, "Compare prices");
  assert.notEqual(chrome.groups.get(g1).color, chrome.groups.get(g2).color);
  assert.equal(await tasks.ownerOf(2), "p:one");
  assert.equal(await tasks.ownerOf(3), "p:two");
});

test("a tab dragged into a task's group is shared with it, and dragged out is taken back", async () => {
  const { tasks, chrome } = await load();
  const a = chrome.addTab({ id: 1, windowId: 1 });
  chrome.addTab({ id: 2, windowId: 1 });
  await tasks.adopt("p:one", a);
  const g = chrome.tabs._all.get(1).groupId;
  await chrome.tabs.group({ tabIds: [2], groupId: g }); // the user drags it in
  await settle();
  assert.equal(await tasks.ownerOf(2), "p:one");
  await chrome.tabs.ungroup(2); // and out again
  await settle();
  assert.equal(await tasks.ownerOf(2), null);
});

test("a tab in the user's own group is shared but never moved", async () => {
  const { tasks, chrome } = await load();
  chrome.addTab({ id: 1, windowId: 1 });
  const g = await chrome.tabs.group({ tabIds: [1], createProperties: { windowId: 1 } });
  await tasks.adopt("p:one", await chrome.tabs.get(1));
  assert.equal(chrome.tabs._all.get(1).groupId, g);
  assert.equal(await tasks.ownerOf(1), "p:one");
});

test("a finished task's group collapses, but not while the user is looking at it", async () => {
  const { tasks, chrome } = await load();
  const a = chrome.addTab({ id: 1, windowId: 1, active: true });
  const b = chrome.addTab({ id: 2, windowId: 1 });
  chrome.addTab({ id: 3, windowId: 1 });
  await tasks.adopt("p:one", a);
  await tasks.adopt("p:one", b);
  const g = chrome.tabs._all.get(1).groupId;
  await tasks.update("p:one", { status: "done" });
  assert.equal(chrome.groups.get(g).title, "\u2713 Task");
  assert.equal(chrome.groups.get(g).collapsed, false, "the active tab is in it");
  chrome.tabs._all.get(1).active = false;
  chrome.tabs._all.get(3).active = true;
  await chrome.tabs.onActivated.fire({ tabId: 3, windowId: 1 });
  assert.equal(chrome.groups.get(g).collapsed, true);
});

test("New chat gives the tab back: it leaves the group and the task ends", async () => {
  const { tasks, chrome } = await load();
  const a = chrome.addTab({ id: 1, windowId: 1, active: true });
  await tasks.adopt("p:one", a, { info: { title: "Old task" } });
  await tasks.release("p:one", 1);
  assert.equal(chrome.tabs._all.get(1).groupId, NONE);
  assert.equal(await tasks.ownerOf(1), null);
  assert.equal(await tasks.get("p:one"), null, "a task with no tabs left is forgotten");
});

test("a tab moved to another window rejoins its task's group there", async () => {
  const { tasks, chrome } = await load();
  const a = chrome.addTab({ id: 1, windowId: 1 });
  const b = chrome.addTab({ id: 2, windowId: 1 });
  await tasks.adopt("p:one", a, { info: { title: "Research" } });
  await tasks.adopt("p:one", b);
  await chrome.moveToWindow(2, 7);
  await settle();
  const tab = chrome.tabs._all.get(2);
  assert.notEqual(tab.groupId, NONE);
  assert.equal(chrome.groups.get(tab.groupId).windowId, 7);
  assert.equal(chrome.groups.get(tab.groupId).title, "Research");
  assert.equal(await tasks.ownerOf(2), "p:one");
});

test("the working tab follows the task and closed tabs are forgotten", async () => {
  const { tasks, chrome } = await load();
  const a = chrome.addTab({ id: 1, windowId: 1 });
  const b = chrome.addTab({ id: 2, windowId: 1 });
  await tasks.adopt("p:one", a);
  await tasks.adopt("p:one", b);
  await tasks.setWorking("p:one", 2);
  chrome.tabs._all.delete(2);
  await chrome.tabs.onRemoved.fire(2);
  const t = await tasks.get("p:one");
  assert.equal(t.working, 1);
  assert.deepEqual([...t.tabs], [1]);
});
