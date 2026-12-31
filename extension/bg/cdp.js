/**
 * bg/cdp.js: Chrome DevTools Protocol helpers over chrome.debugger.
 *
 * Real input events (mouse, keyboard) go through CDP so pages see trusted
 * events, exactly as if the user did it. Attaching shows Chrome's "started
 * debugging this browser" bar; that is Chrome's own safety notice and cannot
 * be hidden by an extension.
 */

const attached = new Set();
const dialogs = new Map(); // tabId -> { type, message, defaultPrompt }
const cdpRequests = new Map(); // tabId -> Map(url -> [{ requestId, method, ts }])
const listeners = new Set();

export function onCdpEvent(fn) { listeners.add(fn); }

chrome.debugger.onEvent.addListener((source, method, params) => {
  const tabId = source.tabId;
  if (!tabId) return;
  if (method === "Page.javascriptDialogOpening") {
    const d = { type: params.type, message: params.message, defaultPrompt: params.defaultPrompt };
    dialogs.set(tabId, d);
    for (const fn of dialogWaiters.get(tabId) ?? []) fn(d);
    dialogWaiters.delete(tabId);
  }
  if (method === "Page.javascriptDialogClosed") dialogs.delete(tabId);
  if (method === "Network.requestWillBeSent") {
    if (!cdpRequests.has(tabId)) cdpRequests.set(tabId, new Map());
    const byUrl = cdpRequests.get(tabId);
    const list = byUrl.get(params.request.url) ?? [];
    list.push({ requestId: params.requestId, method: params.request.method, ts: Date.now(), postData: params.request.postData });
    if (list.length > 5) list.shift();
    byUrl.set(params.request.url, list);
    if (byUrl.size > 500) byUrl.delete(byUrl.keys().next().value);
  }
  for (const fn of listeners) { try { fn(tabId, method, params); } catch {} }
});

const cancelled = new Set(); // tabs where the user clicked Cancel on Chrome's debugging bar

chrome.debugger.onDetach.addListener((source, reason) => {
  if (!source.tabId) return;
  if (reason === "canceled_by_user") cancelled.add(source.tabId); else cancelled.delete(source.tabId);
  attached.delete(source.tabId);
  dialogs.delete(source.tabId);
  focused.delete(source.tabId);
});

export function isAttached(tabId) { return attached.has(tabId); }

export async function attach(tabId) {
  if (attached.has(tabId)) return;
  try {
    await chrome.debugger.attach({ tabId }, "1.3");
  } catch (err) {
    if (!/already attached/i.test(err.message)) throw new Error(`Could not control this tab: ${err.message}`);
  }
  attached.add(tabId);
  cancelled.delete(tabId);
  await send(tabId, "Page.enable").catch(() => {});
  await send(tabId, "Network.enable", { maxPostDataSize: 65536 }).catch(() => {});
}

export async function detach(tabId) {
  focused.delete(tabId);
  if (!attached.has(tabId)) return;
  attached.delete(tabId);
  try { await chrome.debugger.detach({ tabId }); } catch {}
}

const focused = new Set(); // tabs rendered as if in front (focus emulation)

/**
 * Focus emulation makes Chrome render a page it is not showing (a background
 * tab, a minimized or covered window) as if it were in front, so input and
 * scrolling work without bringing the window forward. Off again when the task
 * ends, so the tab can sleep like any other background tab.
 */
export function focusEmulated(tabId) { return focused.has(tabId); }

export async function emulateFocus(tabId, on) {
  if (on === focused.has(tabId)) return;
  if (!on && !attached.has(tabId)) { focused.delete(tabId); return; }
  await send(tabId, "Emulation.setFocusEmulationEnabled", { enabled: !!on }, 3000);
  if (on) focused.add(tabId); else focused.delete(tabId);
}

export class CdpTimeout extends Error {}

/**
 * Chrome does not let one extension debug a page that shows a frame of another
 * extension (a password manager's popup under a field, say). It detaches when
 * such a frame appears and refuses until it is gone. mayHaveRun: the command
 * was cut off part way, so it may already have taken effect.
 */
export class CdpRefused extends Error {
  constructor(message, mayHaveRun) { super(message); this.mayHaveRun = mayHaveRun; }
}
const OTHER_EXTENSION = /chrome-extension:\/\/ URL of different extension/i;
export function otherExtension(err) { return OTHER_EXTENSION.test(err?.message ?? ""); }

function refusal(tabId, err) {
  if (cancelled.has(tabId)) return err; // the user stopped it: do not carry on another way
  if (otherExtension(err) || /Debugger is not attached/i.test(err.message)) { attached.delete(tabId); return new CdpRefused(err.message, false); }
  if (/Detached while handling command/i.test(err.message)) { attached.delete(tabId); return new CdpRefused(err.message, true); }
  return err;
}

/**
 * Send a CDP command. Commands that need the page to render (input, screenshots)
 * can wait for a long time while Chrome has paused the page, for example when
 * its window is minimized, so every command gets a deadline.
 */
export function send(tabId, method, params = {}, timeoutMs = 15000) {
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new CdpTimeout(`Chrome did not answer ${method} within ${Math.round(timeoutMs / 1000)}s`)), timeoutMs);
  });
  const call = chrome.debugger.sendCommand({ tabId }, method, params).catch((err) => { throw refusal(tabId, err); });
  call.catch(() => {}); // it may settle after the deadline
  return Promise.race([call, deadline]).finally(() => clearTimeout(timer));
}

const dialogWaiters = new Map(); // tabId -> Set(resolve)

/**
 * Run an input action, but stop waiting if it opens a JavaScript dialog: CDP
 * input calls do not return while alert/confirm/prompt is showing, so without
 * this a click on "Delete" hangs until the tool times out.
 * Resolves to null, or to the dialog { type, message } that opened.
 */
export async function guardDialog(tabId, action) {
  let resolveDialog;
  const opened = new Promise((r) => { resolveDialog = r; });
  if (!dialogWaiters.has(tabId)) dialogWaiters.set(tabId, new Set());
  dialogWaiters.get(tabId).add(resolveDialog);
  const running = Promise.resolve().then(action);
  try {
    return await Promise.race([running.then(() => null), opened]);
  } finally {
    running.catch(() => {});
    dialogWaiters.get(tabId)?.delete(resolveDialog);
  }
}

export function pendingDialog(tabId) { return dialogs.get(tabId) ?? null; }
export function clearDialog(tabId) { dialogs.delete(tabId); }

/** Find the CDP requestId for a URL near a timestamp, to fetch its body. */
export function cdpRequestFor(tabId, url, method, ts) {
  const list = cdpRequests.get(tabId)?.get(url);
  if (!list?.length) return null;
  let best = null;
  for (const r of list) {
    if (method && r.method !== method) continue;
    if (!best || Math.abs(r.ts - ts) < Math.abs(best.ts - ts)) best = r;
  }
  return best;
}

// ── Mouse ────────────────────────────────────────────────────────────────────

const BUTTON_MASK = { left: 1, right: 2, middle: 4 };
const MODIFIER_BITS = { Alt: 1, Control: 2, Meta: 4, Shift: 8 };

export function modifierMask(mods = []) {
  return mods.reduce((m, k) => m | (MODIFIER_BITS[k] ?? 0), 0);
}

export async function mouseMove(tabId, x, y, modifiers = 0) {
  await send(tabId, "Input.dispatchMouseEvent", { type: "mouseMoved", x, y, modifiers });
}

export async function click(tabId, x, y, { button = "left", clickCount = 1, modifiers = 0 } = {}) {
  await mouseMove(tabId, x, y, modifiers).catch((err) => { if (err instanceof CdpRefused) err.mayHaveRun = false; throw err; });
  try {
    for (let i = 1; i <= clickCount; i++) {
      await send(tabId, "Input.dispatchMouseEvent", { type: "mousePressed", x, y, button, buttons: BUTTON_MASK[button], clickCount: i, modifiers });
      await send(tabId, "Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button, buttons: 0, clickCount: i, modifiers });
    }
  } catch (err) {
    if (err instanceof CdpRefused) err.mayHaveRun = true; // pressed at least, perhaps clicked
    throw err;
  }
}

export async function drag(tabId, from, to) {
  await mouseMove(tabId, from.x, from.y);
  await send(tabId, "Input.dispatchMouseEvent", { type: "mousePressed", x: from.x, y: from.y, button: "left", buttons: 1, clickCount: 1 });
  const steps = 12;
  for (let i = 1; i <= steps; i++) {
    const x = from.x + ((to.x - from.x) * i) / steps;
    const y = from.y + ((to.y - from.y) * i) / steps;
    await send(tabId, "Input.dispatchMouseEvent", { type: "mouseMoved", x, y, button: "left", buttons: 1 });
    await new Promise((r) => setTimeout(r, 16));
  }
  await send(tabId, "Input.dispatchMouseEvent", { type: "mouseReleased", x: to.x, y: to.y, button: "left", buttons: 0, clickCount: 1 });
}

export async function wheel(tabId, x, y, deltaX, deltaY) {
  await send(tabId, "Input.dispatchMouseEvent", { type: "mouseWheel", x, y, deltaX, deltaY });
}

// ── Keyboard ─────────────────────────────────────────────────────────────────

const KEYS = {
  Enter: { code: "Enter", keyCode: 13, text: "\r" }, Tab: { code: "Tab", keyCode: 9 }, Escape: { code: "Escape", keyCode: 27 },
  Backspace: { code: "Backspace", keyCode: 8 }, Delete: { code: "Delete", keyCode: 46 }, Space: { key: " ", code: "Space", keyCode: 32, text: " " },
  ArrowUp: { code: "ArrowUp", keyCode: 38 }, ArrowDown: { code: "ArrowDown", keyCode: 40 },
  ArrowLeft: { code: "ArrowLeft", keyCode: 37 }, ArrowRight: { code: "ArrowRight", keyCode: 39 },
  Home: { code: "Home", keyCode: 36 }, End: { code: "End", keyCode: 35 }, PageUp: { code: "PageUp", keyCode: 33 }, PageDown: { code: "PageDown", keyCode: 34 },
  Insert: { code: "Insert", keyCode: 45 },
  Shift: { code: "ShiftLeft", keyCode: 16 }, Control: { code: "ControlLeft", keyCode: 17 }, Alt: { code: "AltLeft", keyCode: 18 }, Meta: { code: "MetaLeft", keyCode: 91 },
};
for (let i = 1; i <= 12; i++) KEYS[`F${i}`] = { code: `F${i}`, keyCode: 111 + i };
const ALIASES = { Esc: "Escape", Return: "Enter", Del: "Delete", Up: "ArrowUp", Down: "ArrowDown", Left: "ArrowLeft", Right: "ArrowRight", Ctrl: "Control", Cmd: "Meta", Command: "Meta", Option: "Alt", Super: "Meta", " ": "Space" };

function keyDef(name) {
  const key = ALIASES[name] ?? name;
  if (KEYS[key]) return { key: KEYS[key].key ?? key, ...KEYS[key] };
  if (key.length === 1) {
    const upper = key.toUpperCase();
    const isLetter = /[a-z]/i.test(key);
    const isDigit = /[0-9]/.test(key);
    return {
      key, text: key,
      code: isLetter ? `Key${upper}` : isDigit ? `Digit${key}` : "",
      keyCode: isLetter ? upper.charCodeAt(0) : isDigit ? key.charCodeAt(0) : 0,
    };
  }
  throw new Error(`Unknown key "${name}". Use names like Enter, Tab, Escape, ArrowDown, F5, or a single character.`);
}

/** Press a combo like "Control+Shift+K" or a single key like "Enter". */
export async function pressKey(tabId, combo) {
  const parts = String(combo).split("+").map((p) => p.trim()).filter(Boolean);
  if (!parts.length && combo === "+") parts.push("+");
  const main = keyDef(parts.pop());
  const mods = parts.map((p) => ALIASES[p] ?? p);
  const modifiers = modifierMask(mods);
  for (const m of mods) {
    const d = keyDef(m);
    await send(tabId, "Input.dispatchKeyEvent", { type: "rawKeyDown", key: d.key, code: d.code, windowsVirtualKeyCode: d.keyCode, modifiers });
  }
  // Text is only inserted for plain or shifted keys; Ctrl/Meta combos are commands.
  const withText = main.text && !(modifiers & (MODIFIER_BITS.Control | MODIFIER_BITS.Meta | MODIFIER_BITS.Alt));
  const commands = [];
  const isMac = (await chrome.runtime.getPlatformInfo()).os === "mac";
  if (isMac && modifiers & MODIFIER_BITS.Meta) {
    const map = { a: "selectAll", c: "copy", v: "paste", x: "cut", z: "undo" };
    if (map[main.key?.toLowerCase()]) commands.push(map[main.key.toLowerCase()]);
  }
  await send(tabId, "Input.dispatchKeyEvent", {
    type: withText ? "keyDown" : "rawKeyDown", key: main.key, code: main.code, windowsVirtualKeyCode: main.keyCode,
    text: withText ? main.text : undefined, unmodifiedText: withText ? main.text : undefined, modifiers,
    commands: commands.length ? commands : undefined,
  });
  await send(tabId, "Input.dispatchKeyEvent", { type: "keyUp", key: main.key, code: main.code, windowsVirtualKeyCode: main.keyCode, modifiers });
  for (const m of mods.reverse()) {
    const d = keyDef(m);
    await send(tabId, "Input.dispatchKeyEvent", { type: "keyUp", key: d.key, code: d.code, windowsVirtualKeyCode: d.keyCode, modifiers: 0 });
  }
}

export async function insertText(tabId, text) {
  await send(tabId, "Input.insertText", { text });
}

// ── Screenshots ──────────────────────────────────────────────────────────────

export async function screenshot(tabId, { fullPage = false, clip = null, hidden = false, timeoutMs = 30000 } = {}) {
  const params = { format: "jpeg", quality: 80, captureBeyondViewport: false };
  if (hidden && !fullPage && !clip) {
    // A plain viewport capture waits for a frame that never comes while the
    // window is minimized; capturing "beyond the viewport" renders on demand.
    const m = await send(tabId, "Page.getLayoutMetrics");
    const v = m.cssVisualViewport ?? m.visualViewport;
    params.captureBeyondViewport = true;
    params.clip = { x: v.pageX, y: v.pageY, width: v.clientWidth, height: v.clientHeight, scale: 1 };
  } else if (fullPage) {
    const m = await send(tabId, "Page.getLayoutMetrics");
    const size = m.cssContentSize ?? m.contentSize;
    params.captureBeyondViewport = true;
    params.clip = { x: 0, y: 0, width: Math.min(size.width, 4000), height: Math.min(size.height, 12000), scale: 1 };
  } else if (clip) {
    params.clip = { ...clip, scale: 1 };
  }
  const res = await send(tabId, "Page.captureScreenshot", params, timeoutMs);
  if (!res?.data) throw new Error("Screenshot returned no data");
  return res.data; // base64 jpeg
}
