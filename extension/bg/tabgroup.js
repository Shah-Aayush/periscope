/**
 * bg/tabgroup.js: the tabs the assistant works in sit in one Chrome tab group
 * per window, named after it, so the user can see at a glance which tabs it
 * has used (and, in strict mode, which ones it may use).
 *
 * Tabs the user already put in a group of their own are left alone, and
 * pinned tabs cannot be grouped.
 */

const NONE = -1; // chrome.tabGroups.TAB_GROUP_ID_NONE
const COLOR = "blue";
const known = new Map(); // windowId -> groupId

chrome.storage.session.get("periscopeGroups").then((r) => {
  for (const [w, g] of Object.entries(r.periscopeGroups ?? {})) known.set(Number(w), g);
}).catch(() => {});

function remember(windowId, groupId) {
  if (groupId == null) known.delete(windowId); else known.set(windowId, groupId);
  chrome.storage.session.set({ periscopeGroups: Object.fromEntries(known) }).catch(() => {});
}

/** The assistant's group in this window, or null. Found again by title after a restart. */
export async function groupIn(windowId, title) {
  const id = known.get(windowId);
  if (id != null) {
    const g = await chrome.tabGroups.get(id).catch(() => null);
    if (g && g.windowId === windowId) return id;
    remember(windowId, null);
  }
  const [g] = await chrome.tabGroups.query({ windowId, title }).catch(() => []);
  if (g) remember(windowId, g.id);
  return g?.id ?? null;
}

export async function inGroup(tab, title) {
  if (!tab || tab.groupId == null || tab.groupId === NONE) return false;
  return tab.groupId === (await groupIn(tab.windowId, title));
}

/** Put the tab in the assistant's group, creating the group if needed. */
export async function adopt(tab, title) {
  if (!tab || tab.pinned || tab.incognito) return false;
  if (tab.groupId != null && tab.groupId !== NONE) return tab.groupId === (await groupIn(tab.windowId, title));
  const existing = await groupIn(tab.windowId, title);
  try {
    const groupId = await chrome.tabs.group(existing != null
      ? { tabIds: [tab.id], groupId: existing }
      : { tabIds: [tab.id], createProperties: { windowId: tab.windowId } });
    if (existing == null) await chrome.tabGroups.update(groupId, { title, color: COLOR, collapsed: false });
    remember(tab.windowId, groupId);
    return true;
  } catch {
    return false; // for example a tab in a window type that cannot have groups
  }
}

/** All tabs in the assistant's groups, across windows. */
export async function groupTabs(title) {
  const groups = await chrome.tabGroups.query({ title }).catch(() => []);
  const ids = new Set(groups.map((g) => g.id));
  return (await chrome.tabs.query({})).filter((t) => ids.has(t.groupId));
}
