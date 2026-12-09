/**
 * bg/approvals.js: ask the user to approve one thing, in a window of its own.
 *
 * Used where an agent's request must not go ahead without the user saying yes
 * each time (handing a secret to a local command, putting a file on a page).
 * The question is an extension page (approve.html) in its own popup window, not
 * a card on the web page:
 *   - page scripts cannot see, restyle or click it;
 *   - agents cannot either: tools refuse any tab that shows an approval
 *     (isApprovalTab), and it is not in a normal window, so it is never the
 *     working tab;
 *   - only the window this module opened, at that URL, can answer.
 * Closing the window, or no answer within 40 seconds, counts as Deny.
 *
 * request: { eyebrow, title, rows: [[label, value, plain?]], note?, warn?, approveLabel? }
 * All values are shown as text, never as HTML.
 */

const pending = new Map(); // id -> { request, resolve, windowId, tabId, timer }
const MAX_OPEN = 3;

export function isApprovalTab(tabId) {
  for (const p of pending.values()) if (p.tabId === tabId) return true;
  return false;
}

export function isApprovalWindow(windowId) {
  for (const p of pending.values()) if (p.windowId === windowId) return true;
  return false;
}

function finish(id, approved, reason) {
  const p = pending.get(id);
  if (!p) return;
  pending.delete(id);
  clearTimeout(p.timer);
  p.resolve({ approved, reason });
  if (p.windowId != null) chrome.windows.remove(p.windowId).catch(() => {});
}

chrome.windows.onRemoved.addListener((windowId) => {
  for (const [id, p] of pending) if (p.windowId === windowId) finish(id, false, "closed");
});

/** Ask; resolves to { approved, reason } where reason is "approved", "denied", "closed" or "timeout". */
// 40 s: the whole tool call, approval included, has to fit inside the 60 s
// that many MCP clients allow a call (the MCP TypeScript SDK's default).
export const APPROVAL_TIMEOUT_MS = 40000;

export async function ask(request, { timeoutMs = APPROVAL_TIMEOUT_MS, near = null } = {}) {
  if (pending.size >= MAX_OPEN) return { approved: false, reason: "busy" };
  const id = crypto.randomUUID();
  const width = 460, height = 300 + 28 * Math.min(8, request.rows?.length ?? 0) + (request.note ? 80 : 0);
  // Next to the page it is about, so the user can see the highlighted element.
  let pos = {};
  if (near) {
    const w = await chrome.windows.get(near).catch(() => null);
    if (w?.left != null && w?.width) pos = { left: Math.max(0, w.left + w.width - width - 24), top: Math.max(0, (w.top ?? 0) + 96) };
  }
  const result = new Promise((resolve) => {
    pending.set(id, { request: { ...request, expiresAt: Date.now() + timeoutMs }, resolve, windowId: null, tabId: null, timer: setTimeout(() => finish(id, false, "timeout"), timeoutMs) });
  });
  try {
    const win = await chrome.windows.create({ url: chrome.runtime.getURL(`approve.html#${id}`), type: "popup", width, height, focused: true, ...pos });
    const p = pending.get(id);
    if (p) {
      p.windowId = win.id;
      p.tabId = win.tabs?.[0]?.id ?? (await chrome.tabs.query({ windowId: win.id }).catch(() => []))[0]?.id ?? null;
    } else chrome.windows.remove(win.id).catch(() => {});
  } catch {
    finish(id, false, "closed");
  }
  return result;
}

/**
 * Messages from approve.js. Only the approval window this module opened for
 * that id may read the request or answer it.
 */
export function handleMessage(msg, sender, sendResponse) {
  if (msg?.type !== "APPROVAL_GET" && msg?.type !== "APPROVAL_DECIDE") return false;
  const p = pending.get(String(msg.id));
  const fromIt = p && p.tabId != null && sender.id === chrome.runtime.id && sender.tab?.id === p.tabId &&
    String(sender.url ?? "").split("#")[0] === chrome.runtime.getURL("approve.html");
  if (!fromIt) { sendResponse(null); return false; }
  if (msg.type === "APPROVAL_GET") {
    sendResponse(p.request);
  } else {
    finish(String(msg.id), msg.approve === true, msg.approve === true ? "approved" : "denied");
    sendResponse({ ok: true });
  }
  return false;
}
