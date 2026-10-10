/**
 * panel/history.js: past conversations, kept across closed tabs and restarts.
 *
 * Stored in chrome.storage.local (this browser only) as an array, newest
 * updated first. The panel lists, searches, reopens and deletes them. Nothing
 * here touches chrome at import time, so the pure helpers can be tested
 * without a browser.
 */

export const HISTORY_KEY = "periscopeHistory";
export const MAX_CONVERSATIONS = 100;
export const MAX_MESSAGES = 100; // per conversation, the latest are kept
export const MAX_TEXT = 8000; // per message
export const MAX_STEPS = 30; // per message, the latest are kept
export const MAX_BYTES = 4 * 1024 * 1024; // all conversations as JSON; the oldest go first
const MAX_TITLE = 80;

const oneLine = (t) => String(t ?? "").replace(/\s+/g, " ").trim();

/** The first user message, on one line. */
function titleOf(messages) {
  const first = (messages ?? []).find((m) => m?.role === "user" && oneLine(m.text));
  return oneLine(first?.text).slice(0, MAX_TITLE) || "Chat";
}

function trimMessage(m) {
  const out = { role: m.role, text: String(m.text ?? "").slice(0, MAX_TEXT) };
  if (Array.isArray(m.steps) && m.steps.length) {
    out.steps = m.steps.slice(-MAX_STEPS).map((s) => ({ status: String(s?.status ?? ""), title: String(s?.title ?? "").slice(0, 300) }));
  }
  if (typeof m.outcome === "string" && m.outcome) out.outcome = m.outcome.slice(0, 20);
  return out;
}

/** A copy of the entry that fits the limits. Messages with nothing to show (a reply still starting) are left out. */
export function trimEntry(entry) {
  const messages = (entry.messages ?? [])
    .filter((m) => m && (m.role === "user" || m.role === "assistant") && (m.text || m.steps?.length))
    .slice(-MAX_MESSAGES)
    .map(trimMessage);
  return {
    id: String(entry.id),
    title: oneLine(entry.title).slice(0, MAX_TITLE) || titleOf(messages),
    page: { title: String(entry.page?.title ?? "").slice(0, 200), url: String(entry.page?.url ?? "").slice(0, 500) },
    scope: entry.scope === "window" ? "window" : "tab",
    createdAt: Number(entry.createdAt) || 0,
    updatedAt: Number(entry.updatedAt) || 0,
    messages,
  };
}

/** A conversation as stored: { convoId, convoCreated?, windowId?, messages } plus the page it is about. */
export function toEntry(th, page, now = Date.now()) {
  return trimEntry({
    id: th.convoId,
    title: th.title || titleOf(th.messages),
    page,
    scope: th.windowId != null ? "window" : "tab",
    createdAt: th.convoCreated ?? now,
    updatedAt: now,
    messages: th.messages,
  });
}

/** The list with the entry in front (replacing one with the same id), within the count and size limits. */
export function upsert(list, entry, maxBytes = MAX_BYTES) {
  const first = trimEntry(entry);
  const out = [first, ...(list ?? []).filter((e) => e && e.id !== first.id)].slice(0, MAX_CONVERSATIONS);
  let used = 2;
  for (let i = 0; i < out.length; i++) {
    used += JSON.stringify(out[i]).length + 1;
    if (i > 0 && used > maxBytes) return out.slice(0, i);
  }
  return out;
}

/** Entries whose title, page or messages contain every word of the query (any case). */
export function search(list, query) {
  const words = oneLine(query).toLowerCase().split(" ").filter(Boolean);
  if (!words.length) return list ?? [];
  return (list ?? []).filter((e) => {
    const hay = [e.title, e.page?.title, e.page?.url, ...(e.messages ?? []).map((m) => m.text)].join("\n").toLowerCase();
    return words.every((w) => hay.includes(w));
  });
}

/** What a list row says the conversation was about: the page title, else its host. */
export function pageLabel(entry) {
  if (entry.page?.title) return entry.page.title;
  try { return new URL(entry.page?.url).host; } catch { return ""; }
}

// Chrome: reads and writes go one at a time, also across panels, so two
// windows saving at once do not overwrite each other.
let queue = Promise.resolve();
function exclusive(fn) {
  const locks = globalThis.navigator?.locks;
  if (locks) return locks.request(HISTORY_KEY, fn);
  const run = queue.then(fn);
  queue = run.catch(() => {});
  return run;
}

async function read() {
  const r = await chrome.storage.local.get(HISTORY_KEY).catch(() => ({}));
  return (Array.isArray(r[HISTORY_KEY]) ? r[HISTORY_KEY] : []).filter((e) => e && typeof e.id === "string" && Array.isArray(e.messages));
}

export const load = read;

/** Keep these conversations (newest last in the arguments ends up first in the list). */
export function save(...entries) {
  return exclusive(async () => {
    let list = await read();
    for (const e of entries) list = upsert(list, e);
    await chrome.storage.local.set({ [HISTORY_KEY]: list });
  });
}

export function remove(id) {
  return exclusive(async () => {
    await chrome.storage.local.set({ [HISTORY_KEY]: (await read()).filter((e) => e.id !== id) });
  });
}

export function clear() {
  return exclusive(() => chrome.storage.local.remove(HISTORY_KEY));
}
