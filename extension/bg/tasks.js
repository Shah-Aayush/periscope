/**
 * bg/tasks.js: every agent task gets its own Chrome tab group.
 *
 * A task is one side panel conversation ("p:<id>") or one IDE session
 * ("ide:<client>"). It owns the tabs it opened or worked in, plus tabs the user
 * dragged into its group. Each task has a short title and a colour for life;
 * the group title starts with "?" while it needs the user and with a check
 * mark once it is done, and a finished group collapses once the user is not
 * looking at it.
 *
 * Ownership is tracked here first (at once, so the panel can follow a new tab
 * before Chrome even shows it) and mirrored to tab groups when grouping is on.
 * Tabs in a group the user made themselves are shared with the task but never
 * moved, and pinned tabs cannot be grouped.
 */

const NONE = -1; // chrome.tabGroups.TAB_GROUP_ID_NONE
const COLORS = ["blue", "purple", "cyan", "green", "orange", "pink", "yellow", "red"];
const MAX_KEPT = 20; // finished tasks remembered, oldest dropped first

/** owner -> { owner, title, color, status, source, groups: Set<groupId>, tabs: Set<tabId>, working, updated } */
const tasks = new Map();
const listeners = new Set();
const grouping = new Set(); // tab ids being moved into a group by us right now
const locks = new Map(); // `${owner}:${windowId}` -> promise, so one group is created per window
const leftGroup = new Map(); // tabId -> { owner, at }: lost its group a moment ago (maybe moving windows)
let shouldGroup = async () => true;

const ready = chrome.storage.session.get("periscopeTasks").then((r) => {
  for (const t of r.periscopeTasks ?? []) tasks.set(t.owner, { ...t, groups: new Set(t.groups), tabs: new Set(t.tabs) });
}).catch(() => {});

function save() {
  const all = [...tasks.values()];
  chrome.storage.session.set({ periscopeTasks: all.map((t) => ({ ...t, groups: [...t.groups], tabs: [...t.tabs] })) }).catch(() => {});
  const list = snapshot();
  for (const fn of listeners) { try { fn(list); } catch {} }
}

/** Called with the task list whenever a task or its tabs change. */
export function onChange(fn) { listeners.add(fn); }

/** settings check: whether tabs should be grouped at all. */
export function configure({ groupWhen }) { if (groupWhen) shouldGroup = groupWhen; }

export function snapshot() {
  return [...tasks.values()].map((t) => ({ owner: t.owner, title: t.title, color: t.color, status: t.status, source: t.source, tabs: [...t.tabs], working: t.working, updated: t.updated }));
}

export async function list() { await ready; return snapshot(); }

export async function get(owner) { await ready; return tasks.get(owner) ?? null; }

/** The task that owns this tab, or null. */
export async function ownerOf(tabId) {
  await ready;
  for (const t of tasks.values()) if (t.tabs.has(tabId)) return t.owner;
  return null;
}

/** Short group title from a task description: the first few words. */
export function shortTitle(text, max = 28) {
  const words = String(text ?? "").replace(/\s+/g, " ").trim().split(" ").filter(Boolean);
  let out = "";
  for (const w of words) {
    const next = out ? `${out} ${w}` : w;
    if (next.length > max) break;
    out = next;
  }
  if (!out && words.length) out = words[0].slice(0, max);
  return out.replace(/[.,;:!?]+$/, "");
}

// Chrome shows about 22 characters of a group's title, so the state goes first
// as one mark ("?" it is asking the user, a check mark it is done) and the name
// is kept to what fits.
const LABEL_MAX = 22;

/** Shorten to max characters: at a word when that keeps most of it, otherwise mid-word with an ellipsis. */
function fit(text, max) {
  if (text.length <= max) return text;
  const cut = text.slice(0, max);
  const atWord = cut.includes(" ") ? cut.slice(0, cut.lastIndexOf(" ")).trim() : "";
  // "Bob IDE: checkout-app" must not become "Bob IDE:".
  return atWord.length >= max * 0.6 ? atWord : `${cut.slice(0, max - 1).trimEnd()}\u2026`;
}

/** Group title for a task: its state, then its name. */
export function label(t) {
  const full = t.title || "Task";
  if (t.status === "waiting") return `? ${fit(full, LABEL_MAX - 2)}`;
  if (t.status === "done") return `\u2713 ${fit(full, LABEL_MAX - 2)}`;
  return fit(full, LABEL_MAX);
}

function pickColor() {
  const used = new Set([...tasks.values()].map((t) => t.color));
  return COLORS.find((c) => !used.has(c)) ?? COLORS[tasks.size % COLORS.length];
}

function create(owner, info = {}) {
  let t = tasks.get(owner);
  if (!t) {
    t = { owner, title: info.title ?? "", color: pickColor(), status: "idle", source: info.source ?? (owner.startsWith("ide:") ? "ide" : "panel"), groups: new Set(), tabs: new Set(), working: null, updated: Date.now() };
    tasks.set(owner, t);
    prune();
  }
  return t;
}

function prune() {
  const done = [...tasks.values()].filter((t) => t.status === "done" || t.status === "idle").sort((a, b) => a.updated - b.updated);
  while (tasks.size > MAX_KEPT && done.length) tasks.delete(done.shift().owner);
}

/** Make sure a task exists; sets its title the first time (or when given). */
export async function ensure(owner, info = {}) {
  await ready;
  const t = create(owner, info);
  if (info.title && info.title !== t.title) { t.title = info.title; await relabel(t); }
  save();
  return t;
}

async function groupsOf(t) {
  const out = [];
  for (const id of [...t.groups]) {
    const g = await chrome.tabGroups.get(id).catch(() => null);
    if (g) out.push(g); else t.groups.delete(id);
  }
  return out;
}

async function relabel(t) {
  for (const g of await groupsOf(t)) await chrome.tabGroups.update(g.id, { title: label(t) }).catch(() => {});
}

/** Collapse a finished task's groups, except one the user is looking at. */
async function collapseIfIdle(t) {
  if (t.status !== "done") return;
  for (const g of await groupsOf(t)) {
    const [active] = await chrome.tabs.query({ active: true, windowId: g.windowId }).catch(() => []);
    if (active?.groupId !== g.id && !g.collapsed) await chrome.tabGroups.update(g.id, { collapsed: true }).catch(() => {});
  }
}

/** Update a task: { title?, status?: "running" | "waiting" | "done" | "idle" }. */
export async function update(owner, { title, status } = {}) {
  await ready;
  const t = create(owner);
  if (title) t.title = title;
  if (status) t.status = status;
  t.updated = Date.now();
  save();
  await relabel(t);
  await collapseIfIdle(t);
  return t;
}

export async function setWorking(owner, tabId) {
  await ready;
  const t = tasks.get(owner);
  if (!t || tabId == null) return;
  t.working = tabId;
  t.tabs.add(tabId);
  save();
}

function untrack(tabId, except = null) {
  let changed = false;
  for (const t of tasks.values()) {
    if (t.owner === except || !t.tabs.has(tabId)) continue;
    t.tabs.delete(tabId);
    if (t.working === tabId) t.working = [...t.tabs].pop() ?? null;
    changed = true;
  }
  return changed;
}

async function lock(key, fn) {
  const prev = locks.get(key) ?? Promise.resolve();
  const run = prev.then(fn, fn);
  locks.set(key, run.catch(() => {}));
  try { return await run; } finally { if (locks.get(key) === run) locks.delete(key); }
}

/**
 * The tab now belongs to this task (taken from any other task). With grouping
 * on, it also joins the task's group in its window, unless it sits in a group
 * the user made. Returns false when the tab cannot be used (incognito).
 */
export async function adopt(owner, tab, { group = true, info } = {}) {
  await ready;
  if (!tab || tab.incognito) return false;
  const t = create(owner, info);
  untrack(tab.id, owner);
  const isNew = !t.tabs.has(tab.id);
  t.tabs.add(tab.id);
  t.updated = Date.now();
  if (isNew) save(); // tell the panel before the group exists, so it never shows the wrong conversation
  if (!group || tab.pinned || !(await shouldGroup())) return true;
  const fresh = await chrome.tabs.get(tab.id).catch(() => null);
  if (!fresh) return false;
  if (fresh.groupId != null && fresh.groupId !== NONE) {
    if (t.groups.has(fresh.groupId)) return true;
    if (![...tasks.values()].some((x) => x.groups.has(fresh.groupId))) return true; // the user's own group: share, do not move
  }
  await lock(`${owner}:${fresh.windowId}`, async () => {
    const existing = (await groupsOf(t)).find((g) => g.windowId === fresh.windowId);
    grouping.add(tab.id);
    try {
      if (existing) {
        await chrome.tabs.group({ tabIds: [tab.id], groupId: existing.id });
      } else {
        const id = await chrome.tabs.group({ tabIds: [tab.id], createProperties: { windowId: fresh.windowId } });
        t.groups.add(id);
        await chrome.tabGroups.update(id, { title: label(t), color: t.color, collapsed: false });
      }
    } catch {
      // for example a window type that cannot have groups
    } finally {
      grouping.delete(tab.id);
    }
  });
  save();
  return true;
}

/**
 * The user started over (New chat) in this tab: take the tab out of the task,
 * so the next task starts clean, and mark the task done.
 */
export async function release(owner, tabId) {
  await ready;
  const t = tasks.get(owner);
  if (!t) return;
  if (tabId != null && t.tabs.has(tabId)) {
    t.tabs.delete(tabId);
    if (t.working === tabId) t.working = [...t.tabs].pop() ?? null;
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    if (tab && t.groups.has(tab.groupId)) {
      grouping.add(tabId);
      await chrome.tabs.ungroup(tabId).catch(() => {});
      grouping.delete(tabId);
    }
  }
  if (t.status !== "done") t.status = "done";
  t.updated = Date.now();
  if (!t.tabs.size) { for (const g of await groupsOf(t)) t.groups.delete(g.id); tasks.delete(owner); }
  save();
  if (tasks.has(owner)) { await relabel(t); await collapseIfIdle(t); }
}

/** Tabs of a task that are still open, working tab first. */
export async function tabsOf(owner) {
  await ready;
  const t = tasks.get(owner);
  if (!t) return [];
  const all = await chrome.tabs.query({});
  const mine = all.filter((x) => t.tabs.has(x.id) || t.groups.has(x.groupId));
  return mine.sort((a, b) => (b.id === t.working) - (a.id === t.working));
}

/** Whether the user is looking at this task right now (its tab is active in a focused or visible window). */
export async function watching(owner, windowId) {
  await ready;
  const t = tasks.get(owner);
  if (!t) return false;
  const [active] = await chrome.tabs.query(windowId != null ? { active: true, windowId } : { active: true, lastFocusedWindow: true }).catch(() => []);
  return !!active && (t.tabs.has(active.id) || t.groups.has(active.groupId));
}

// ── Keep in step with what the user does ─────────────────────────────────────

chrome.tabs.onRemoved.addListener(async (tabId) => {
  await ready;
  if (!untrack(tabId)) return;
  for (const t of [...tasks.values()]) {
    if (!t.tabs.size && t.status !== "running") tasks.delete(t.owner);
  }
  save();
});

// The user dragged a tab into a task's group (share it) or out of it (take it back).
chrome.tabs.onUpdated.addListener(async (tabId, info) => {
  if (!("groupId" in info) || grouping.has(tabId)) return;
  await ready;
  const into = [...tasks.values()].find((t) => t.groups.has(info.groupId));
  if (into) {
    if (into.tabs.has(tabId)) return;
    untrack(tabId, into.owner);
    into.tabs.add(tabId);
    save();
    return;
  }
  let changed = false;
  for (const t of tasks.values()) {
    if (!t.tabs.has(tabId) || !t.groups.size) continue;
    t.tabs.delete(tabId);
    if (t.working === tabId) t.working = [...t.tabs].pop() ?? null;
    leftGroup.set(tabId, { owner: t.owner, at: Date.now() });
    changed = true;
  }
  if (changed) save();
});

chrome.tabGroups.onRemoved.addListener(async (group) => {
  await ready;
  let changed = false;
  for (const t of tasks.values()) if (t.groups.delete(group.id)) changed = true;
  if (changed) save();
});

// A tab moved to another window on its own loses its group: put it back in the
// task's group there.
chrome.tabs.onAttached.addListener(async (tabId) => {
  await ready;
  const left = leftGroup.get(tabId);
  leftGroup.delete(tabId);
  const t = [...tasks.values()].find((x) => x.tabs.has(tabId)) ?? (left && Date.now() - left.at < 2000 ? tasks.get(left.owner) : null);
  if (!t || !t.groups.size) return;
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (tab && (tab.groupId == null || tab.groupId === NONE)) await adopt(t.owner, tab);
});

// Finished groups fold away once the user moves on from them.
chrome.tabs.onActivated.addListener(async ({ windowId }) => {
  await ready;
  for (const t of tasks.values()) {
    if (t.status !== "done") continue;
    for (const g of await groupsOf(t)) {
      if (g.windowId !== windowId || g.collapsed) continue;
      const [active] = await chrome.tabs.query({ active: true, windowId }).catch(() => []);
      if (active?.groupId !== g.id) await chrome.tabGroups.update(g.id, { collapsed: true }).catch(() => {});
    }
  }
});
