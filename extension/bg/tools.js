/**
 * bg/tools.js: the browser tools, run inside the service worker.
 *
 * Both callers use this one implementation:
 *   - MCP clients (the IDE agent), through MCP server -> native host -> BRIDGE_CALL
 *   - the side panel's own agent, through chrome.runtime messages
 * so anything that works from the IDE works from the panel and vice versa.
 *
 * Every tool returns an MCP CallToolResult: { content: [...], isError? }.
 */

import "../security.js";
import * as cdp from "./cdp.js";
import * as tasks from "./tasks.js";
import * as capture from "./capture.js";
import { waitForReady, countPending, readinessNote } from "./ready.js";
import { createWatcher, SLICE_DEFAULT_S, SLICE_MAX_S } from "./watch.js";
import * as approvals from "./approvals.js";
import { findDestination, secretNameError, buildArgv, isMasked, acceptAllows, humanSize, displayCommand, uploadSkipsApproval } from "./handover.js";
import { parseRef, createFrameNames, placeFrames, markBlocked, frameMap, focusedElement, stitchOutline, stitchText, stripMarkers, clampLines } from "./frames.js";

const Sec = globalThis.PeriscopeSecurity;

// ── State ────────────────────────────────────────────────────────────────────

const DEFAULT_SETTINGS = {
  ideAccess: "full", // "full" | "read" | "off"
  allowScripts: true, // browser_evaluate
  allowHandoff: true, // browser_handoff shows its "Your turn" card on the page
  showCursor: true,
  blockedSites: [], // hostnames the assistant may never touch
  confirmActions: false, // panel Act mode asks before each action
  backgroundWork: true, // work in hidden tabs and windows without bringing Chrome to the front
  groupTabs: true, // each task's tabs join a tab group of its own
  groupOnly: false, // IDE agents may only use their own group's tabs (the user drags tabs in to share them)
  chatScope: "tab", // panel conversations: "tab" (one per tab) | "window" (one for all tabs in the window)
  keepHistory: true, // panel saves conversations to chat history (Settings)
  maxSteps: 60, // most steps one Act task may take; 0 = no limit
  notify: true, // desktop notification when a task finishes or needs the user while they are elsewhere
  secretDestinations: [], // [{ name, argv }] local commands a page value may be handed to (browser_send_secret); none = off
  uploadFolders: [], // folders files may be uploaded from (browser_upload_file); none = off
  profileName: "", // what agents call this Chrome profile when several are connected
  uploadTrustedSites: [], // hostnames (and their subdomains) where an upload from uploadFolders skips the per-file approval; none = every upload asks
};

let workingTabId = null;
let paused = false;
const activity = []; // recent tool calls, newest last
const activityListeners = new Set();

chrome.storage.session.get(["slWorkingTab", "slPaused"]).then((r) => {
  if (r.slWorkingTab != null) workingTabId = r.slWorkingTab;
  if (r.slPaused) paused = true;
}).catch(() => {});

let settingsCache = null;
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && changes.periscopeSettings) settingsCache = null;
});

export async function getSettings() {
  if (settingsCache) return settingsCache;
  const r = await chrome.storage.local.get("periscopeSettings");
  settingsCache = { ...DEFAULT_SETTINGS, ...(r.periscopeSettings ?? {}) };
  return settingsCache;
}

export async function saveSettings(patch) {
  const next = { ...(await getSettings()), ...patch };
  settingsCache = next;
  await chrome.storage.local.set({ periscopeSettings: next });
  return next;
}

export function isPaused() { return paused; }

// The native helper, for the tools that need the local machine (secret
// hand-over, uploads). background.js passes bg/native.js in, which keeps this
// module free of an import cycle (native.js imports callTool from here).
let host = { request: async () => null };
export function configureHost(h) { host = h; }

tasks.configure({ groupWhen: async () => { const s = await getSettings(); return !!(s.groupTabs || s.groupOnly); } });

let brandCache = null;
/** Display names from brand.json (assistant, agent, ...). */
export async function getBrand() {
  if (!brandCache) {
    try { brandCache = await (await fetch(chrome.runtime.getURL("brand.json"))).json(); }
    catch { brandCache = { assistant: "Periscope", agent: "the agent" }; }
  }
  return brandCache;
}

export async function setPaused(p) {
  paused = !!p;
  chrome.storage.session.set({ slPaused: paused }).catch(() => {});
  if (workingTabId != null) runInPage(workingTabId, "overlay.setPaused", { paused, who: (await getBrand()).assistant }).catch(() => {});
  notifyActivity({ kind: "paused", paused });
}

export function getActivity() { return activity.slice(); }

const noticeListeners = new Set();
/** Something the user should hear about even when the panel is not in view (see background.js). */
export function onNotice(fn) { noticeListeners.add(fn); }
function notice(n) { for (const fn of noticeListeners) { try { fn(n); } catch {} } }
export function onActivity(fn) { activityListeners.add(fn); }
function notifyActivity(evt) { for (const fn of activityListeners) { try { fn(evt); } catch {} } }

function setWorkingTab(id) {
  workingTabId = id;
  chrome.storage.session.set({ slWorkingTab: id }).catch(() => {});
}

// ── Result helpers ───────────────────────────────────────────────────────────

const text = (t) => ({ content: [{ type: "text", text: t }] });
const fail = (t) => ({ content: [{ type: "text", text: t }], isError: true });

class ToolError extends Error {}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ── Images ───────────────────────────────────────────────────────────────────

function base64ToBytes(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function blobToBase64(blob) {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

/**
 * Screenshots stay in the agent's conversation, and clients cap the total
 * image size per request ("images exceed the maximum supported total size").
 * Retina captures are 2x and full pages can be huge, so scale to at most
 * maxPixels (long edge maxEdge: models downscale past ~1568 px anyway) and
 * re-encode until the JPEG is under maxBytes.
 */
async function fitImage(b64, { maxEdge = 1568, maxPixels = 1_200_000, maxBytes = 350_000 } = {}) {
  let bmp;
  try { bmp = await createImageBitmap(new Blob([base64ToBytes(b64)], { type: "image/jpeg" })); }
  catch { return { data: b64, scaled: false }; }
  const { width, height } = bmp;
  let scale = Math.min(1, maxEdge / Math.max(width, height), Math.sqrt(maxPixels / (width * height)));
  if (scale >= 1 && b64.length * 0.75 <= maxBytes) { bmp.close(); return { data: b64, width, height, scaled: false }; }
  let best = null;
  for (let attempt = 0; attempt < 8; attempt++) {
    const quality = [0.8, 0.65, 0.5][attempt % 3];
    const w = Math.max(1, Math.floor(width * scale));
    const h = Math.max(1, Math.floor(height * scale));
    const canvas = new OffscreenCanvas(w, h);
    canvas.getContext("2d").drawImage(bmp, 0, 0, w, h);
    const blob = await canvas.convertToBlob({ type: "image/jpeg", quality });
    best = { blob, w, h };
    if (blob.size <= maxBytes) break;
    if (attempt % 3 === 2) scale *= 0.75; // lower quality was not enough: shrink too
  }
  bmp.close();
  return { data: await blobToBase64(best.blob), width: best.w, height: best.h, scaled: best.w < width };
}

// ── Tabs ─────────────────────────────────────────────────────────────────────

const RESTRICTED = /^(chrome|chrome-extension|edge|brave|about|devtools|view-source|chrome-search|chrome-untrusted):/i;
const STORE = /^https:\/\/(chromewebstore\.google\.com|chrome\.google\.com\/webstore)/i;

function hostOf(url) { try { return new URL(url).hostname; } catch { return ""; } }

const APPROVAL_TAB = "That tab is Periscope's approval window, which only the user can see and answer. Wait for the result of your call instead.";

async function resolveTab(args = {}) {
  if (args.tabId != null) {
    const tab = await chrome.tabs.get(Number(args.tabId)).catch(() => null);
    if (!tab) throw new ToolError(`No tab with id ${args.tabId}. Call browser_tabs to list tabs.`);
    if (approvals.isApprovalTab(tab.id)) throw new ToolError(APPROVAL_TAB);
    return tab;
  }
  if (workingTabId != null) {
    const tab = await chrome.tabs.get(workingTabId).catch(() => null);
    if (tab) return tab;
  }
  const [active] = await chrome.tabs.query({ active: true, lastFocusedWindow: true, windowType: "normal" });
  if (active) return active;
  const [any] = await chrome.tabs.query({ active: true, windowType: "normal" });
  if (any) return any;
  throw new ToolError("No browser tab is open. Use browser_tabs with action \"new\".");
}

function assertScriptable(tab) {
  const url = tab.url || tab.pendingUrl || "";
  if (RESTRICTED.test(url) || STORE.test(url)) {
    throw new ToolError(`Chrome does not let extensions work on ${url.split("?")[0]}. Navigate to a normal web page first.`);
  }
}

async function waitForLoad(tabId, timeoutMs = 30000) {
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab || tab.status === "complete") return;
  await new Promise((resolve) => {
    const done = () => { chrome.tabs.onUpdated.removeListener(onUpd); clearTimeout(t); resolve(); };
    const onUpd = (id, info) => { if (id === tabId && info.status === "complete") done(); };
    const t = setTimeout(done, timeoutMs);
    chrome.tabs.onUpdated.addListener(onUpd);
  });
}

/**
 * Wait (at most capMs) until the page has settled: parsed, DOM quiet and no
 * content request open. See bg/ready.js. Returns the note to put in front of
 * what was read, "" when the page settled in time.
 */
const READ_CAP_MS = 5000;
const NAVIGATE_CAP_MS = 8000;
async function settle(tabId, capMs = READ_CAP_MS) {
  const r = await waitForReady({
    capMs,
    probe: async () => {
      if (cdp.pendingDialog(tabId)) return { blocked: true };
      return runInPage(tabId, "readiness", {}, { timeoutMs: 1500 }).catch(() => null);
    },
    pending: () => countPending(capture.inflightFor(tabId), Date.now()),
  });
  return readinessNote(r);
}

// ── Running code in the page ─────────────────────────────────────────────────

// Runs in the page (each frame): calls globalThis.__periscope[path](arg).
// name is the frame's name for its refs ("f3"), "" for the top page, or null
// to leave it as it is. Self-contained: Chrome serializes it.
function pageCall(p, a, name) {
  const sl = globalThis.__periscope;
  if (!sl) return { __missing: true };
  if (typeof name === "string" && sl.setFrame) sl.setFrame(name);
  const parts = p.split(".");
  const fn = parts.pop();
  const owner = parts.reduce((o, k) => o[k], sl);
  return owner[fn](a);
}

const AGENT_FILES = ["security.js", "content-agent.js"];
const TOP = Object.freeze({ frameId: 0, name: "" });

// A frame is addressed by its document (so a ref from before the frame
// navigated fails instead of hitting the new page); the top page by frame 0.
function frameTarget(tabId, frame) {
  return frame?.documentId && frame.frameId !== 0 ? { tabId, documentIds: [frame.documentId] } : { tabId, frameIds: [frame?.frameId ?? 0] };
}

// Chrome freezes a page it has kept in the background for a while (and some
// energy-saving modes do it sooner): nothing runs there, Periscope's scripts
// included, until the page is woken. Reads then hung until they timed out.
// The debugger protocol can wake it. force: wake without asking Chrome
// first (a page frozen from elsewhere does not show as frozen in tabs).
const STALL_MS = 1500;
async function wake(tabId, force = false) {
  let frozen = force;
  if (!frozen) { try { frozen = !!(await chrome.tabs.get(tabId)).frozen; } catch {} }
  if (!frozen || !(await useCdp(tabId))) return false;
  await cdp.send(tabId, "Page.setWebLifecycleState", { state: "active" }, 3000).catch(() => {});
  return true;
}

async function execOnce(tabId, path, arg, frame) {
  const [res] = await chrome.scripting.executeScript({
    target: frameTarget(tabId, frame),
    world: "ISOLATED",
    // A frame's runtime is there from document_start; do not wait for it to finish loading.
    injectImmediately: !!frame?.name,
    func: pageCall,
    args: [path, arg ?? {}, frame?.name ?? ""],
  });
  return res?.result;
}

/**
 * Call a function on globalThis.__periscope in the tab, injecting it if needed.
 * frame: { frameId, documentId, name } of a frame inside the page (from
 * locate() or frameTree()); default the top page.
 */
export async function runInPage(tabId, path, arg, { timeoutMs = 20000, frame = TOP } = {}) {
  // Scripts cannot run while alert/confirm/prompt is showing; say so now
  // instead of waiting out the timeout.
  const open = cdp.pendingDialog(tabId);
  if (open) throw new ToolError(`A JavaScript ${open.type} is blocking the page: "${open.message}". Call browser_handle_dialog.`);
  await wake(tabId);
  const attempt = async () => {
    let result = await execOnce(tabId, path, arg, frame);
    if (result?.__missing) {
      // Tabs opened before the extension was installed or reloaded.
      await chrome.scripting.executeScript({ target: frameTarget(tabId, frame), files: AGENT_FILES });
      result = await execOnce(tabId, path, arg, frame);
    }
    return result;
  };
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const d = cdp.pendingDialog(tabId);
      reject(new ToolError(d
        ? `A JavaScript ${d.type} is blocking the page: "${d.message}". Call browser_handle_dialog.`
        : "The page did not respond. It may be busy or showing a dialog; try browser_handle_dialog or browser_screenshot."));
    }, timeoutMs);
  });
  // A page Chrome froze without saying so in tab.frozen runs no script at
  // all: when ours has not answered in a moment, wake the page and keep waiting.
  const stall = setTimeout(() => wake(tabId, true), Math.min(STALL_MS, timeoutMs / 2));
  try {
    return await Promise.race([attempt(), timeout]);
  } catch (err) {
    if (err instanceof ToolError) throw err;
    const msg = err.message || String(err);
    if (/Cannot access contents of url "file:/i.test(msg) || /file:\/\//.test(msg)) {
      throw new ToolError("To work on file:// pages, turn on \"Allow access to file URLs\" for Periscope in chrome://extensions.");
    }
    if (frame?.name && /No document with id|No frame with id|frame was removed|document was removed/i.test(msg)) {
      throw new ToolError(`Frame ${frame.name} is not on the page any more (it navigated or was removed). Take a new browser_snapshot.`);
    }
    if (/Frame with ID 0 was removed|No frame with id|frame was removed/i.test(msg)) {
      throw new ToolError("The page navigated while Periscope was working on it. Try again.");
    }
    throw new ToolError(msg);
  } finally {
    clearTimeout(stall); clearTimeout(timer);
  }
}

// ── Frames ───────────────────────────────────────────────────────────────────
// The page runtime runs in every frame. Reads gather every frame's part and
// put it where its <iframe> is; actions on a ref inside a frame ("f3:e12") run
// in that frame, and points it reports are shifted into the top page's
// viewport, where clicks are sent. See bg/frames.js.

const frameNames = createFrameNames();
let namesLoaded = chrome.storage.session.get("slFrameNames").then((r) => {
  const saved = r.slFrameNames ?? {};
  for (const [tab, v] of Object.entries(saved)) frameNames.state()[tab] ??= v;
}).catch(() => {});
let saveNamesTimer = null;
function saveFrameNames() {
  clearTimeout(saveNamesTimer);
  saveNamesTimer = setTimeout(() => chrome.storage.session.set({ slFrameNames: frameNames.state() }).catch(() => {}), 500);
}
chrome.tabs.onRemoved.addListener((tabId) => { frameNames.dropTab(tabId); unplaceable.delete(tabId); saveFrameNames(); });

// Frames whose parent never claimed them (no tag arrived), per tab:
// documentId -> when it was last tried. Tried again after UNPLACEABLE_RETRY_MS.
const unplaceable = new Map();
const UNPLACEABLE_RETRY_MS = 15000;

// null when the tab cannot be read as a whole in time (a busy frame, say);
// callers then fall back to the top page alone.
async function frameInfoAll(tabId, post) {
  const open = cdp.pendingDialog(tabId);
  if (open) throw new ToolError(`A JavaScript ${open.type} is blocking the page: "${open.message}". Call browser_handle_dialog.`);
  await wake(tabId);
  let timer;
  const stall = setTimeout(() => wake(tabId, true), STALL_MS);
  try {
    return await Promise.race([
      // injectImmediately: the runtime is there from document_start, so a
      // frame that is still loading (a slow ad) must not hold up the others.
      chrome.scripting.executeScript({ target: { tabId, allFrames: true }, world: "ISOLATED", injectImmediately: true, func: pageCall, args: ["frameInfo", { post }, null] }),
      new Promise((resolve) => { timer = setTimeout(() => resolve(null), 4000); }),
    ]);
  } catch { return null; } finally { clearTimeout(timer); clearTimeout(stall); }
}

/**
 * Every frame of the tab that Periscope can read: { frames, placed, top } (see
 * bg/frames.js). frames: [{ frameId, documentId, name, info, blocked }].
 */
async function frameTree(tabId) {
  await namesLoaded;
  const settings = await getSettings();
  let res = await frameInfoAll(tabId, false);
  if (!res) {
    // The tab cannot be read as a whole (for example a frame is mid-navigation): the top page only.
    const info = await runInPage(tabId, "frameInfo", {}).catch(() => null);
    const top = { frameId: 0, documentId: null, name: "", info: info ?? { children: [] }, blocked: false };
    return { frames: [top], placed: placeFrames([top]), top, partial: true };
  }
  const missing = res.filter((r) => r.result?.__missing).map((r) => r.frameId);
  if (missing.length) {
    // Frames loaded before the extension was installed or reloaded.
    await chrome.scripting.executeScript({ target: { tabId, frameIds: missing }, files: AGENT_FILES }).catch(() => {});
    res = (await frameInfoAll(tabId, false)) ?? res;
  }
  const build = () => res.filter((r) => r.result && !r.result.__missing).map((r) => ({
    frameId: r.frameId, documentId: r.documentId, info: r.result,
    name: r.frameId === 0 ? "" : frameNames.nameOf(tabId, r.documentId),
  }));
  let frames = build();
  let placed = placeFrames(frames);
  // A frame that did not take its tag is not asked again for a while (each
  // try costs a few round trips), but it is asked again: a page that writes a
  // blank frame with document.open() can drop the tag the first time.
  const skip = unplaceable.get(tabId) ?? new Map();
  const now = Date.now();
  const waiting = () => frames.filter((f) => !placed.has(f.documentId) && !(now - (skip.get(f.documentId) ?? -Infinity) < UNPLACEABLE_RETRY_MS));
  if (waiting().length) {
    // Tag the child frames (again: a frame that navigated lost its tag) and
    // give the messages a moment to arrive.
    res = (await frameInfoAll(tabId, true)) ?? res;
    for (const ms of [20, 60, 150]) {
      await sleep(ms);
      res = (await frameInfoAll(tabId, false)) ?? res;
      frames = build(); placed = placeFrames(frames);
      if (!waiting().length) break;
    }
    for (const f of waiting()) skip.set(f.documentId, now);
    for (const [id, at] of skip) if (now - at > 10 * UNPLACEABLE_RETRY_MS) skip.delete(id);
    unplaceable.set(tabId, skip);
  }
  // Names of documents that are gone are kept for a while: a frame missing
  // from one read (mid-navigation) keeps its name, and refs into it keep working.
  if (frameNames.count(tabId) > 300) frameNames.prune(tabId, frames.map((f) => f.documentId));
  saveFrameNames();
  markBlocked(frames, placed, (url) => isBlocked(url, settings));
  frames.sort((a, b) => (a.frameId === 0 ? -1 : b.frameId === 0 ? 1 : a.frameId - b.frameId));
  return { frames, placed, top: frames.find((f) => f.frameId === 0) };
}

/** The frames whose content is read on its own (placed, not blocked), top first. */
function readableFrames(tree) {
  return tree.frames.filter((f) => f.frameId === 0 || (!f.blocked && tree.placed.get(f.documentId)?.visible));
}

/** Run path in every readable frame at once: [{ frame, result }] (frames that fail are left out). */
async function runInFrames(tabId, tree, path, arg, opts = {}) {
  const frames = readableFrames(tree);
  const map = frameMap(tree.frames, tree.placed, (f) => f.blocked);
  const out = await Promise.all(frames.map(async (f) => {
    // A busy or stuck frame must not hold up the whole read for long.
    const timeoutMs = f.frameId === 0 ? opts.timeoutMs : Math.min(opts.timeoutMs ?? 5000, 5000);
    try { return { frame: f, result: await runInPage(tabId, path, { ...arg, frames: map, embedded: f.frameId !== 0 }, { ...opts, timeoutMs, frame: f }) }; }
    catch (err) { if (f.frameId === 0) throw err; return null; }
  }));
  return out.filter(Boolean);
}

function frameUrl(f) { return redactUrl(f?.info?.url ?? ""); }

/**
 * Where a ref or selector lives: { frameId, documentId, name, ref, selector }.
 * A ref names its frame ("f3:e12"); a selector is looked up in the top page
 * first, then in each frame, unless frame names one.
 */
async function locate(tabId, { ref, selector, frame } = {}) {
  if (ref) {
    const p = parseRef(ref);
    if (!p) throw new ToolError(`"${ref}" is not a ref. Refs look like e12, or f2:e12 for an element inside a frame; take them from browser_snapshot or browser_find.`);
    if (!p.frame) return { ...TOP, ref: p.ref };
    return { ...(await namedFrame(tabId, p.frame)), ref: `${p.frame}:${p.ref}` };
  }
  if (selector) {
    if (frame && frame !== "top") {
      if (!/^f\d+$/.test(String(frame))) throw new ToolError(`"${frame}" is not a frame name. Frame names look like f2; browser_snapshot shows them as [frame=f2].`);
      return { ...(await namedFrame(tabId, String(frame))), selector };
    }
    const top = await runInPage(tabId, "hasSelector", { selector });
    if (top && !top.ok) throw new ToolError(top.error);
    if (top?.found || frame === "top") return { ...TOP, selector };
    const tree = await frameTree(tabId);
    const frames = readableFrames(tree).filter((f) => f.frameId !== 0);
    const found = await Promise.all(frames.map((f) => runInPage(tabId, "hasSelector", { selector }, { frame: f, timeoutMs: 3000 }).catch(() => null)));
    const i = found.findIndex((r) => r?.found);
    if (i >= 0) return { ...frameLoc(frames[i]), selector };
    return { ...TOP, selector }; // the top page then says nothing matches
  }
  return { ...TOP };
}

const frameLoc = (f) => ({ frameId: f.frameId, documentId: f.documentId, name: f.name, url: f.info?.url ?? null });

async function namedFrame(tabId, name) {
  const tree = await frameTree(tabId);
  const f = tree.frames.find((x) => x.name === name);
  if (!f) throw new ToolError(`Frame ${name} is not on the page any more (it navigated or was removed). Take a new browser_snapshot.`);
  if (f.blocked) throw new ToolError(`Frame ${name} is on a site the user has blocked (${hostOf(f.info.url) || "inside a blocked frame"}). Periscope will not read or act on it.`);
  if (!tree.placed.has(f.documentId)) throw new ToolError(`Periscope cannot tell where frame ${name} is on the page. Take a new browser_snapshot.`);
  return frameLoc(f);
}

/** Call path in the frame loc points at, with its ref or selector. */
function inFrame(tabId, loc, path, arg = {}, opts = {}) {
  return runInPage(tabId, path, { ...arg, ref: loc.ref, selector: loc.selector }, { ...opts, frame: loc });
}

/**
 * Shift a result measured inside a frame ({ x, y } and/or rect) into the top
 * page's viewport, and check that nothing in a parent page covers the frame
 * at that point. Results from the top page are returned as they are.
 */
async function toTopPage(tabId, loc, t, { checkCover = true } = {}) {
  if (!loc.name || !t?.ok) return t;
  const tree = await frameTree(tabId);
  const place = tree.placed.get(loc.documentId);
  if (!place) return { ok: false, error: `${t.label ?? "That element"} is inside frame ${loc.name}, and Periscope cannot tell where that frame is on the page. Take a new browser_snapshot.` };
  if (!place.visible) return { ok: false, error: `${t.label ?? "That element"} is inside frame ${loc.name}, which is hidden.` };
  const { x: ox, y: oy } = place.offset;
  const out = { ...t };
  if (Number.isFinite(t.x)) { out.x = Math.round(t.x + ox); out.y = Math.round(t.y + oy); }
  if (t.rect) out.rect = { ...t.rect, x: Math.round(t.rect.x + ox), y: Math.round(t.rect.y + oy) };
  if (checkCover && !out.coveredBy && Number.isFinite(out.x)) {
    // Something in a parent page over the frame (a modal over the iframe) gets the click.
    for (let i = place.chain.length - 1; i >= 1; i--) {
      const parent = place.chain[i - 1].frame;
      const po = tree.placed.get(parent.documentId)?.offset ?? { x: 0, y: 0 };
      const c = await runInPage(tabId, "frameCover", { tag: place.chain[i].tag, x: out.x - po.x, y: out.y - po.y }, { frame: frameLoc(parent) }).catch(() => null);
      if (c?.coveredBy) { out.coveredBy = c.coveredBy; out.cover = c.cover; break; }
    }
  }
  return out;
}

/** A ref or selector as a point in the top page's viewport (any frame). */
async function locateTarget(tabId, args, { scroll = true } = {}) {
  const loc = await locate(tabId, args);
  const t = await inFrame(tabId, loc, "target", { scroll });
  return { ...(await toTopPage(tabId, loc, t)), loc };
}

/** The deepest readable frame at a point of the top page's viewport, and the point inside it. */
async function frameAt(tabId, x, y) {
  const tree = await frameTree(tabId);
  let best = { frame: tree.top, x, y, depth: 0 };
  for (const f of readableFrames(tree)) {
    const p = tree.placed.get(f.documentId);
    if (!p?.box || !p.visible) continue;
    const bx = p.offset.x, by = p.offset.y;
    if (x < bx || y < by || x >= bx + p.box.width || y >= by + p.box.height) continue;
    if (p.chain.length > best.depth) best = { frame: f, x: x - bx, y: y - by, depth: p.chain.length };
  }
  return best;
}

const MINIMIZED_SHOT = "Chrome's window is minimized, and Chrome does not draw minimized windows, so it cannot take a screenshot right now. browser_snapshot and browser_get_text still read the page; for a picture, ask the user to restore the Chrome window (it can stay behind other windows).";

async function showCursor(tabId, point, label, busy = false, maxMs = undefined) {
  const settings = await getSettings();
  if (!settings.showCursor) return;
  try {
    const who = (await getBrand()).assistant;
    const r = await runInPage(tabId, "overlay.moveTo", { x: point.x, y: point.y, text: label, busy, who, maxMs }, { timeoutMs: 3000 });
    // Let the cursor arrive before acting, but only when someone can see it.
    if (r?.ms && (await onScreen(tabId))) await sleep(r.ms + 30);
  } catch {}
}

/** Whether the user can see this tab: the active tab of a window that is not minimized. */
async function onScreen(tabId) {
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab?.active) return false;
  const win = await chrome.windows.get(tab.windowId).catch(() => null);
  return !!win && win.state !== "minimized";
}
async function cursorClick(tabId, point) { try { await runInPage(tabId, "overlay.click", point, { timeoutMs: 2000 }); } catch {} }
async function cursorDone(tabId) { try { await runInPage(tabId, "overlay.done", {}, { timeoutMs: 2000 }); } catch {} }

// CDP input is preferred; if chrome.debugger is blocked (enterprise policy) we
// fall back to synthetic DOM events, which work for most, not all, pages.
let debuggerBlocked = false;
const crowded = new Set(); // tabs where another extension's frame keeps the debugger out
async function useCdp(tabId) {
  if (debuggerBlocked) return false;
  try { await cdp.attach(tabId); crowded.delete(tabId); return true; }
  catch (err) {
    if (cdp.otherExtension(err)) crowded.add(tabId); else crowded.delete(tabId);
    if (/policy|not allowed|Cannot attach/i.test(err.message)) debuggerBlocked = true;
    return false;
  }
}

/** Run a CDP action. { done: false } when Chrome refused it, so the caller can use DOM events. */
async function tryCdp(tabId, action) {
  if (!(await useCdp(tabId))) return { done: false, mayHaveRun: false };
  try { return { done: true, value: await action() }; }
  catch (err) {
    if (!(err instanceof cdp.CdpRefused)) throw err;
    await useCdp(tabId); // notes why, and attaches again when it can
    return { done: false, mayHaveRun: err.mayHaveRun };
  }
}

/** Why an action that needs the debugger cannot run here. */
function noCdp(tabId, what) {
  return crowded.has(tabId)
    ? `${what} not possible right now: another extension (often a password manager) has a frame open on this page, and Chrome then lets no other extension send keys or mouse events. Clicking, typing into a field by ref and reading still work. Close that popup, or reload the page, and try again.`
    : `${what} not possible: it needs chrome.debugger, which is blocked in this browser.`;
}
const cutOff = (did) => `Chrome cut Periscope off while it ${did}, because another extension opened a frame on the page. It may or may not have worked, so it was not repeated. Take a browser_snapshot to check before trying again.`;

// The page's own world, for browser_evaluate without the debugger. Self-contained: Chrome serializes it.
async function pageEval(source) {
  try {
    const v = await (0, eval)(source);
    let json;
    try { json = JSON.stringify(v, null, 2); } catch {}
    return { ok: true, out: v === undefined ? "undefined" : json ?? String(v) };
  } catch (err) {
    return { ok: false, csp: /unsafe-eval|Content Security Policy|Trusted ?Type/i.test(String(err?.message)), error: String(err?.stack ?? err) };
  }
}

// Chrome pauses rendering for pages it considers hidden: a background tab, a
// minimized window, or a window covered by another one. Each mouse move then
// waits about 5 seconds and scrolling never finishes. With the debugger's focus
// emulation on, Chrome renders the page as if it were in front, so the agent
// works in the background and the user keeps their screen. Bringing Chrome to
// the front is only used when the user turned background work off.
async function ensureVisible(tab) {
  const visibility = async () => (await runInPage(tab.id, "pageInfo", {}, { timeoutMs: 3000 }).catch(() => null))?.visibility;
  if ((await visibility()) !== "hidden") return true;
  const settings = await getSettings();
  if (settings.backgroundWork !== false) {
    if (!(await useCdp(tab.id))) return false;
    await cdp.emulateFocus(tab.id, true).catch(() => {});
    for (let i = 0; i < 10; i++) {
      if ((await visibility()) === "visible") return true;
      await sleep(100);
    }
    return false;
  }
  if (!tab.active) await chrome.tabs.update(tab.id, { active: true }).catch(() => {});
  // Restoring a minimized window from an extension is not reliable on every OS
  // (Windows may keep it minimized), so try it, but never depend on it.
  const win = await chrome.windows.get(tab.windowId).catch(() => null);
  await chrome.windows.update(tab.windowId, win?.state === "minimized" ? { state: "normal" } : { focused: true }).catch(() => {});
  for (let i = 0; i < 15; i++) {
    await sleep(100);
    if ((await visibility()) === "visible") return true;
  }
  return false;
}

function dialogNote(d) {
  return `A JavaScript ${d.type} opened: "${d.message}". Call browser_handle_dialog to accept or dismiss it.`;
}

async function targetOf(tabId, args, verb, { allowCovered = false, scroll = true } = {}) {
  const t = await locateTarget(tabId, args, { scroll });
  if (!t?.ok) throw new ToolError(t?.error ?? `Could not find the element to ${verb}.`);
  if (t.coveredBy && !allowCovered) throw new ToolError(coveredMessage(t, verb === "click"));
  return t;
}

/** What covers a target, whether it can be closed, and what to do next. */
function coveredMessage(t, canDismiss) {
  const c = t.cover;
  const head = `${t.label} is covered by ${t.coveredBy}, so a click would land on that instead.`;
  if (!c) return `${head} Close or scroll past it first, then retry.`;
  if (c.consent) {
    return `${head} It looks like a consent or permission prompt, so Periscope will not dismiss it for you${c.close ? ` (it has ${c.close.label} [ref=${c.close.ref}])` : ""}. Ask the user, or click the choice they told you to make.`;
  }
  if (c.close) return `${head} It has a close control: ${c.close.label} [ref=${c.close.ref}]. ${canDismiss ? "Pass dismissOverlay: true to close it and then click, or click that control first." : "Click that control first, then retry."}`;
  return `${head} It has no obvious close control. ${canDismiss ? "Pass dismissOverlay: true to try Escape first, or " : ""}look at it with browser_snapshot and close it, then retry.`;
}

/**
 * browser_click with dismissOverlay: close what covers the target with its own
 * close control (or Escape when it has none), never with a control that
 * accepts or allows anything, and never on a consent or permission prompt.
 * Returns the re-measured target and a sentence about what was closed.
 */
async function dismissCover(tab, args, t) {
  const c = t.cover;
  if (!c || c.consent) throw new ToolError(coveredMessage(t, false));
  let how;
  if (c.close) {
    await tools.browser_click({ ref: c.close.ref, tabId: tab.id });
    how = `Closed ${t.coveredBy} with ${c.close.label} [ref=${c.close.ref}]`;
  } else {
    if (!(await useCdp(tab.id))) throw new ToolError(`${coveredMessage(t, false)} (${noCdp(tab.id, "Pressing Escape is")})`);
    await cdp.pressKey(tab.id, "Escape");
    how = `Pressed Escape to close ${t.coveredBy}`;
  }
  // Closing often animates out; wait for the target to be clear, briefly.
  const until = Date.now() + 2000;
  let now = t;
  while (Date.now() < until) {
    await runInPage(tab.id, "nextFrame", {}, { timeoutMs: 1200 }).catch(() => {});
    now = await locateTarget(tab.id, args);
    if (!now?.ok) throw new ToolError(`${how}, but then ${now?.error ?? "the target was gone"}`);
    if (!now.coveredBy) return { t: now, how };
    await sleep(100);
  }
  throw new ToolError(`${how}, but ${now.label} is still covered by ${now.coveredBy}. Take a snapshot to see what is in the way.`);
}

async function afterAction(tabId, beforeUrl) {
  await sleep(250);
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab) return "The tab closed.";
  if (tab.status === "loading") { await waitForLoad(tabId, 15000); }
  const now = await chrome.tabs.get(tabId).catch(() => null);
  if (now && now.url !== beforeUrl) return `Page is now ${now.title ? `"${now.title}" ` : ""}${now.url}. Refs from before are no longer valid; take a new snapshot.`;
  return "";
}

// ── Watches (browser_watch) ──────────────────────────────────────────────────

const watcher = createWatcher({
  now: () => Date.now(),
  sleep,
  getTab: (id) => chrome.tabs.get(id).catch(() => null),
  newestTabId: async () => Math.max(0, ...(await chrome.tabs.query({})).map((t) => t.id)),
  newTabs: async (w) => (await chrome.tabs.query({})).filter((t) => t.id > w.baseline.maxTabId && (t.windowId === w.baseline.windowId || t.openerTabId === w.tabId)),
  checkPage: (tabId, conds) => watchCheckFrames(tabId, conds),
  card: {
    show: async (tabId, message) => {
      const tab = await chrome.tabs.get(tabId);
      // The user has to see this, so bring the tab forward whatever the setting (as browser_handoff does).
      await chrome.tabs.update(tab.id, { active: true }).catch(() => {});
      await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
      await runInPage(tabId, "overlay.handoff", { message, who: (await getBrand()).assistant, doneLabel: "Done" }, { timeoutMs: 5000 });
      notifyActivity({ kind: "handoff", message, tabId });
    },
    state: (tabId) => runInPage(tabId, "overlay.handoffState", {}, { timeoutMs: 3000 }),
    close: (tabId) => runInPage(tabId, "overlay.handoffClose", {}, { timeoutMs: 2000 }),
  },
  save: (list) => chrome.storage.session.set({ slWatches: list }).catch(() => {}),
  onChange: (w) => {
    // A card waiting for the user marks the task as waiting (its tab group shows it).
    if (!w.owner || !w.conds.message) return;
    tasks.update(w.owner, { status: w.hit || w.ended ? "running" : "waiting" }).catch(() => {});
  },
});
chrome.storage.session.get("slWatches").then((r) => watcher.restore(r.slWatches)).catch(() => {});
chrome.tabs.onUpdated.addListener((tabId, info) => { if (info.url) watcher.sawUrl(tabId, info.url); });

/** browser_watch's page conditions over every frame: text or selector in any, gone from all. */
async function watchCheckFrames(tabId, conds) {
  const tree = await frameTree(tabId);
  const parts = (await runInFrames(tabId, tree, "watchCheck", conds, { timeoutMs: 3000 })).map((p) => p.result ?? {});
  const out = {};
  const first = (k) => parts.find((r) => r[k])?.[k];
  if (conds.text && first("text")) out.text = first("text");
  if (conds.selector && first("selector")) out.selector = first("selector");
  if (conds.textGone && parts.length && parts.every((r) => r.textGone)) out.textGone = true;
  if (conds.selectorGone && parts.length && parts.every((r) => r.selectorGone)) out.selectorGone = true;
  return out;
}

/** The user answered a card on a page (from content-agent.js via background.js). */
export function cardAnswered(tabId, answer) {
  if (answer && (answer.status === "continue" || answer.status === "cancelled")) {
    watcher.cardAnswered(tabId, { status: answer.status, note: String(answer.note ?? "").slice(0, 1000) });
  }
}

// ── Access control ───────────────────────────────────────────────────────────

const READ_ONLY = new Set([
  "browser_status", "browser_snapshot", "browser_get_text", "browser_find", "browser_screenshot", "browser_console",
  "browser_network", "browser_network_request", "browser_wait_for", "browser_highlight", "browser_audit",
]);

/** Whether this call only reads: the read-only tools, listing tabs, and watching without a card. */
function readsOnly(name, args) {
  return READ_ONLY.has(name) || (name === "browser_tabs" && (args.action ?? "list") === "list") || (name === "browser_watch" && !args.message);
}

async function checkAccess(name, args, source) {
  if (name === "browser_status") return;
  if (paused) throw new ToolError("The user paused Periscope. Ask them to click Resume on the page banner or in the Periscope panel, then try again.");
  const settings = await getSettings();
  if (source === "ide") {
    if (settings.ideAccess === "off") throw new ToolError("Agent access is turned off in Periscope settings. Ask the user to enable it.");
    const readOnly = readsOnly(name, args);
    if (settings.ideAccess === "read" && !readOnly) throw new ToolError(`Periscope is set to read-only for agents, so ${name} is not allowed. Ask the user to allow full access in Periscope settings.`);
  }
  return settings;
}

function isBlocked(url, settings) {
  const host = hostOf(url);
  return !!host && (settings?.blockedSites ?? []).some((h) => host === h || host.endsWith(`.${h}`));
}

async function checkSite(tab, settings) {
  if (isBlocked(tab.url, settings)) throw new ToolError(`The user has blocked Periscope on ${hostOf(tab.url)}.`);
}

// ── Secret hand-over state ───────────────────────────────────────────────────
// Values handed over this session are scrubbed from every tool result (a page
// may show or log them later). They live only in this service worker's memory.
const handedOver = [];
const MIN_SCRUB = 6; // shorter values would blank out ordinary text
function rememberSecret(v) {
  if (v.length < MIN_SCRUB || handedOver.includes(v)) return;
  handedOver.push(v);
  if (handedOver.length > 50) handedOver.shift();
}
function scrubHandedOver(t) {
  let out = t;
  for (const v of handedOver) if (out.includes(v)) out = out.split(v).join("[REDACTED: handed-over secret]");
  return out;
}
// While a value is being revealed and read, no other tool may use that tab.
const secretBusy = new Set();
// Tabs still showing a revealed value Periscope could not hide again: no screenshots until they navigate.
const exposedTabs = new Set();
chrome.tabs.onUpdated.addListener((tabId, info) => { if (info.status === "loading" || info.url) exposedTabs.delete(tabId); });
chrome.tabs.onRemoved.addListener((tabId) => { exposedTabs.delete(tabId); secretBusy.delete(tabId); crowded.delete(tabId); });

/** For tools that open a URL: the destination must not be blocked either. */
async function checkDestination(url, settings) {
  if (isBlocked(url, settings ?? (await getSettings()))) throw new ToolError(`The user has blocked Periscope on ${hostOf(url)}, so it will not open that page.`);
}

// ── Tool implementations ─────────────────────────────────────────────────────

const tools = {
  async browser_status(args, _settings, source, ctx = {}) {
    const settings = await getSettings();
    let tab = null;
    const own = ctx.owner ? (await tasks.get(ctx.owner))?.working : null;
    try { tab = await resolveTab(own != null ? { tabId: own } : {}); } catch {}
    const tabs = await chrome.tabs.query({});
    return text([
      "Connected: yes",
      `Extension: Periscope ${chrome.runtime.getManifest().version}`,
      `Paused by user: ${paused ? "yes" : "no"}`,
      `Agent access: ${settings.ideAccess}`,
      `Working tab: ${tab ? `[${tab.id}] ${tab.title || "(untitled)"} ${tab.url}` : "none"}`,
      `Open tabs: ${tabs.length}`,
      await taskLine(ctx.owner, source === "ide" && settings.groupOnly),
      debuggerBlocked ? "Note: chrome.debugger is blocked here, so clicks and typing use DOM events." : "",
    ].filter(Boolean).join("\n"));
  },

  async browser_tabs(args, settings, source, ctx = {}) {
    const action = args.action ?? "list";
    const owner = ctx.owner ?? null;
    const task = owner ? await tasks.get(owner) : null;
    const strict = source === "ide" && settings.groupOnly;
    const mine = new Set(owner ? (await tasks.tabsOf(owner)).map((t) => t.id) : []);
    if (strict && (action === "select" || action === "close") && args.tabId != null && !mine.has(Number(args.tabId))) {
      const t = await chrome.tabs.get(Number(args.tabId)).catch(() => null);
      if (t) throw new ToolError(notInGroup(t));
    }
    // New and selected tabs come to the front only when the user is watching
    // this task; otherwise the agent keeps working out of their way.
    const follow = async (windowId) => !owner || settings.backgroundWork === false || (await tasks.watching(owner, windowId));
    if (action === "new") {
      const url = args.url ? normalizeUrl(args.url) : "about:blank";
      await checkDestination(url, settings);
      const fromId = task?.working ?? (owner ? null : workingTabId);
      const from = fromId != null ? await chrome.tabs.get(fromId).catch(() => null) : null;
      const front = await follow(from?.windowId);
      const tab = await chrome.tabs.create({ url, active: false, ...(from ? { windowId: from.windowId, openerTabId: from.id } : {}) });
      if (owner) await tasks.adopt(owner, tab, { group: false }); // the panel follows it before it shows
      setWorkingTab(tab.id);
      if (front) await chrome.tabs.update(tab.id, { active: true }).catch(() => {});
      await waitForLoad(tab.id);
      const scriptable = !RESTRICTED.test(url) && !STORE.test(url);
      const note = scriptable ? await settle(tab.id, NAVIGATE_CAP_MS) : "";
      const t = await chrome.tabs.get(tab.id);
      return text(`Opened tab [${t.id}] ${t.title || ""} ${t.url || url}. It is now the working tab${front ? "" : " (in the background; the user is looking at another tab)"}.${note ? `\n${note}` : ""}`);
    }
    if (action === "select") {
      if (args.tabId == null) throw new ToolError("Pass tabId to select a tab.");
      const tab = await chrome.tabs.get(Number(args.tabId)).catch(() => null);
      if (!tab) throw new ToolError(`No tab with id ${args.tabId}. Call browser_tabs to list tabs.`);
      if (approvals.isApprovalTab(tab.id)) throw new ToolError(APPROVAL_TAB);
      if (owner) await tasks.adopt(owner, tab, { group: false });
      // Switch tabs inside Chrome only; raising the window would take keyboard
      // focus away from the user's editor.
      if (await follow(tab.windowId)) await chrome.tabs.update(tab.id, { active: true }).catch(() => {});
      setWorkingTab(tab.id);
      return text(`Working tab is now [${tab.id}] ${tab.title} ${tab.url}.`);
    }
    if (action === "close") {
      const tab = await resolveTab(args);
      await chrome.tabs.remove(tab.id);
      if (workingTabId === tab.id) setWorkingTab(null);
      return text(`Closed tab [${tab.id}] ${tab.title}.`);
    }
    const all = (await chrome.tabs.query({})).filter((t) => !approvals.isApprovalTab(t.id));
    let working = task?.working ?? null;
    if (!owner) try { working = (await resolveTab({})).id; } catch {}
    const line = (t) => `- [${t.id}] ${t.title || "(untitled)"} ${t.url}${t.active ? " (active)" : ""}${t.id === working ? " (working)" : ""}`;
    if (!owner) return text(`${all.length} tabs:\n${all.map(line).join("\n")}`);
    const holders = new Map();
    for (const t of await tasks.list()) if (t.owner !== owner) for (const id of t.tabs) holders.set(id, t);
    const busy = (t) => { const h = holders.get(t.id); return h && h.source === "panel" && (h.status === "running" || h.status === "waiting") ? ` (another task is working here: "${h.title || "untitled"}")` : ""; };
    const own = all.filter((t) => mine.has(t.id));
    const head = `YOUR TASK'S TABS (${own.length})${task?.groups.size ? ` in the "${tasks.label(task)}" tab group` : ""}:`;
    const ownLines = own.length ? own.map(line).join("\n") : "- none yet; the tab you work in joins";
    if (strict) return text(`${head}\n${ownLines}\nYou can only use these tabs; open more with action "new".`);
    const others = all.filter((t) => !mine.has(t.id)).sort((a, b) => b.active - a.active);
    const shown = others.slice(0, 30);
    return text(`${head}\n${ownLines}\nOTHER OPEN TABS (${others.length}${others.length > shown.length ? `, showing ${shown.length}` : ""}):\n${shown.map((t) => line(t) + busy(t)).join("\n") || "- none"}`);
  },

  async browser_navigate(args, settings) {
    const tab = await resolveTab(args);
    setWorkingTab(tab.id);
    const target = String(args.url ?? "").trim();
    if (!target) throw new ToolError("Pass a url.");
    if (!["back", "forward", "reload"].includes(target)) await checkDestination(normalizeUrl(target), settings);
    if (target === "back") await chrome.tabs.goBack(tab.id);
    else if (target === "forward") await chrome.tabs.goForward(tab.id);
    else if (target === "reload") await chrome.tabs.reload(tab.id);
    else await chrome.tabs.update(tab.id, { url: normalizeUrl(target) });
    await sleep(150);
    await waitForLoad(tab.id);
    let t = await chrome.tabs.get(tab.id);
    if (isBlocked(t.url, settings ?? (await getSettings()))) {
      throw new ToolError(`That page is on ${hostOf(t.url)}, which the user has blocked. Periscope will not read or act on it.`);
    }
    const note = RESTRICTED.test(t.url || "") || STORE.test(t.url || "") ? "" : await settle(tab.id, NAVIGATE_CAP_MS);
    t = await chrome.tabs.get(tab.id).catch(() => t); // single-page apps set the title late
    return text(`Loaded "${t.title || "(untitled)"}" ${t.url}\n${note ? `${note}\n` : ""}Call browser_snapshot to see the page.`);
  },

  async browser_snapshot(args) {
    const tab = await resolveTab(args);
    assertScriptable(tab);
    setWorkingTab(tab.id);
    const note = await settle(tab.id);
    const maxChars = clampNum(args.maxChars, 1000, 200000, 20000);
    const tree = await frameTree(tab.id);
    const parts = await runInFrames(tab.id, tree, "snapshot", { filter: args.filter ?? "all", maxChars });
    const top = parts.find((p) => p.frame.frameId === 0)?.result ?? "";
    const children = parts.filter((p) => p.frame.frameId !== 0);
    let out = stitchOutline(top, new Map(children.map((p) => [p.frame.name, p.result])));
    const urls = new Map(tree.frames.map((f) => [f.name, frameUrl(f)]));
    out = out.replace(/\[frame=(f\d+)\]/g, (m, n) => `${m}${urls.get(n) ? ` ${urls.get(n).slice(0, 120)}` : ""}`);
    const shown = [...out.matchAll(/\[frame=(f\d+)\]/g)].map((m) => m[1]);
    if (shown.length) out = out.replace("\n\n", `\nFrames: ${shown.length}. Refs inside a frame start with its name (for example ${shown[0]}:e1); use them like any other ref.\n\n`);
    out = clampLines(stripMarkers(Sec.redactString(out)), maxChars, `… outline truncated at ${maxChars} characters. Use filter:"interactive" or browser_find to narrow it.`);
    return text(`${note ? `${note}\n` : ""}${out}\nTab id: ${tab.id}`);
  },

  async browser_get_text(args) {
    const tab = await resolveTab(args);
    assertScriptable(tab);
    const note = await settle(tab.id);
    const maxChars = clampNum(args.maxChars, 1000, 300000, 30000);
    const tree = await frameTree(tab.id);
    const parts = await runInFrames(tab.id, tree, "getText", { maxChars });
    const top = parts.find((p) => p.frame.frameId === 0)?.result ?? "";
    const byName = new Map(tree.frames.map((f) => [f.name, f]));
    const describeFrame = (n) => { const f = byName.get(n); const t = f?.info?.title ? ` "${String(f.info.title).slice(0, 80)}"` : ""; return `Frame ${n}${t} ${frameUrl(f).slice(0, 120)}`.trim(); };
    let out = stitchText(top, new Map(parts.filter((p) => p.frame.frameId !== 0).map((p) => [p.frame.name, p.result])), describeFrame);
    out = stripMarkers(Sec.redactString(out));
    if (out.length > maxChars) out = `${out.slice(0, maxChars)}\n\n… truncated at ${maxChars} characters.`;
    return text(`${note ? `${note}\n` : ""}${out}`);
  },

  async browser_find(args) {
    const tab = await resolveTab(args);
    assertScriptable(tab);
    const note = await settle(tab.id);
    const limit = clampNum(args.limit, 1, 100, 20);
    const tree = await frameTree(tab.id);
    const parts = await runInFrames(tab.id, tree, "find", { query: args.query, limit });
    let total = 0;
    const matches = [];
    for (const { frame, result } of parts) {
      total += result?.total ?? 0;
      const off = tree.placed.get(frame.documentId)?.offset ?? { x: 0, y: 0 };
      for (const m of result?.matches ?? []) {
        if (matches.length < limit) matches.push(`${m.line} at (${Math.round(m.x + off.x)}, ${Math.round(m.y + off.y)})${frame.name ? ` in frame ${frame.name}` : ""}`);
      }
    }
    if (!matches.length) return text(`${note ? `${note}\n` : ""}Nothing on the page matches "${args.query}".`);
    return text(`${note ? `${note}\n` : ""}${total} match${total === 1 ? "" : "es"} for "${args.query}"${total > matches.length ? ` (showing ${matches.length})` : ""}:\n${matches.join("\n")}`);
  },

  async browser_click(args) {
    const tab = await resolveTab(args);
    assertScriptable(tab);
    setWorkingTab(tab.id);
    await ensureVisible(tab);
    let point, label, first = "", loc = null;
    if (args.ref || args.selector) {
      let t = await targetOf(tab.id, args, "click", { allowCovered: !!args.dismissOverlay });
      if (t.coveredBy) { const d = await dismissCover(tab, args, t); t = d.t; first = `${d.how}. Then: `; }
      if (t.disabled) throw new ToolError(`${first}${t.label} is disabled.`);
      point = { x: t.x, y: t.y }; label = t.label; loc = t.loc;
    } else if (Number.isFinite(args.x) && Number.isFinite(args.y)) {
      point = { x: Math.round(args.x), y: Math.round(args.y) }; label = `(${point.x}, ${point.y})`;
    } else throw new ToolError("Pass a ref, a selector, or x and y.");

    await showCursor(tab.id, point, `${args.button === "right" ? "Right-clicking" : args.doubleClick ? "Double-clicking" : "Clicking"} ${label}`);
    await cursorClick(tab.id, point);
    const sent = await tryCdp(tab.id, () => cdp.guardDialog(tab.id, () => cdp.click(tab.id, point.x, point.y, { button: args.button ?? "left", clickCount: args.doubleClick ? 2 : 1, modifiers: cdp.modifierMask(args.modifiers) })));
    if (sent.value) { await cursorDone(tab.id); return text(`${first}Clicked ${label}. ${dialogNote(sent.value)}`); }
    if (!sent.done) {
      // Clicking a text field twice is harmless; anything else might act twice.
      if (sent.mayHaveRun && !(loc && (await inFrame(tab.id, loc, "isTextField").catch(() => false)))) { await cursorDone(tab.id); throw new ToolError(first + cutOff(`clicked ${label}`)); }
      if (crowded.has(tab.id) && ((args.button ?? "left") !== "left" || args.modifiers?.length)) throw new ToolError(first + noCdp(tab.id, "Right, middle and modifier clicks are"));
      let r;
      if (loc) r = await inFrame(tab.id, loc, "domClick", { doubleClick: args.doubleClick });
      else {
        // A point may fall inside a frame: click there, at the point inside it.
        const at = await frameAt(tab.id, point.x, point.y);
        r = await runInPage(tab.id, "domClick", { x: at.x, y: at.y, doubleClick: args.doubleClick }, { frame: frameLoc(at.frame) });
      }
      if (!r?.ok) throw new ToolError(r?.error ?? "Click failed.");
    }
    await cursorDone(tab.id);
    const after = await afterAction(tab.id, tab.url);
    return text(`${first}Clicked ${label}.${after ? ` ${after}` : ""}`);
  },

  async browser_type(args) {
    const tab = await resolveTab(args);
    assertScriptable(tab);
    setWorkingTab(tab.id);
    if (typeof args.text !== "string") throw new ToolError("Pass the text to type.");
    await ensureVisible(tab);
    if (!args.ref && !args.selector) return typeFocused(tab, args);
    const t = await typeInto(tab.id, args, args.text, args.clear !== false);
    const at = { ...t.loc, ref: t.ref, selector: undefined };
    let after = "";
    if (args.submit) {
      const sent = await tryCdp(tab.id, () => cdp.guardDialog(tab.id, () => cdp.pressKey(tab.id, "Enter")));
      if (sent.value) { await cursorDone(tab.id); return text(`Typed into ${t.label} and pressed Enter. ${dialogNote(sent.value)}`); }
      if (!sent.done) {
        if (sent.mayHaveRun) throw new ToolError(`Typed into ${t.label}. ${cutOff("pressed Enter")}`);
        const r = await inFrame(tab.id, at, "domSubmit");
        if (!r?.ok) throw new ToolError(`Typed into ${t.label}, but could not submit: ${r?.error ?? "unknown error"}`);
      }
      after = await afterAction(tab.id, tab.url);
    }
    await cursorDone(tab.id);
    const v = await inFrame(tab.id, at, "readValue").catch(() => null);
    const shown = v?.ok ? ` Field now contains: "${v.value}".` : "";
    return text(`Typed into ${t.label}.${shown}${args.submit ? " Pressed Enter." : ""}${after ? ` ${after}` : ""}`);
  },

  async browser_fill_form(args) {
    const tab = await resolveTab(args);
    assertScriptable(tab);
    setWorkingTab(tab.id);
    const fields = Array.isArray(args.fields) ? args.fields : [];
    if (!fields.length) throw new ToolError("Pass fields: [{ ref or selector, value }].");
    await ensureVisible(tab);
    const results = [];
    for (const f of fields) {
      const id = f.ref ?? f.selector;
      try {
        const loc = await locate(tab.id, f);
        const kind = await inFrame(tab.id, loc, "fieldKind");
        if (kind?.error) throw new ToolError(kind.error);
        if (kind.kind === "select") {
          const values = Array.isArray(f.value) ? f.value.map(String) : [String(f.value)];
          const r = await inFrame(tab.id, loc, "selectOption", { values });
          if (!r?.ok) throw new ToolError(r?.error);
          results.push(`ok  ${id}: selected ${r.selected.join(", ")}`);
        } else if (kind.kind === "check") {
          const want = f.value === true || f.value === "true" || f.value === "on" || f.value === 1;
          const r = await inFrame(tab.id, loc, "setChecked", { checked: want });
          if (!r?.ok) throw new ToolError(r?.error);
          if (r.needsClick) await tools.browser_click({ ref: f.ref, selector: f.selector, frame: loc.name || "top", tabId: tab.id });
          results.push(`ok  ${id}: ${want ? "checked" : "unchecked"}`);
        } else {
          await typeInto(tab.id, { ...f, frame: loc.name || "top" }, String(f.value ?? ""), true, true);
          results.push(`ok  ${id}: typed`);
        }
      } catch (err) {
        results.push(`ERR ${id}: ${err.message}`);
      }
    }
    await cursorDone(tab.id);
    const errors = results.filter((r) => r.startsWith("ERR"));
    const failed = errors.length;
    const why = failed ? ` Not filled: ${errors.map((r) => r.replace(/^ERR\s+/, "").split("\n")[0].slice(0, 120)).join("; ")}` : "";
    const out = `${fields.length - failed} of ${fields.length} fields filled.${why}\n${results.join("\n")}`;
    return failed ? fail(out) : text(out);
  },

  async browser_select_option(args) {
    const tab = await resolveTab(args);
    assertScriptable(tab);
    const t = await targetOf(tab.id, args, "select");
    await showCursor(tab.id, t, `Choosing ${(args.values ?? []).join(", ")}`);
    const r = await inFrame(tab.id, t.loc, "selectOption", { values: args.values ?? [] });
    await cursorDone(tab.id);
    if (!r?.ok) throw new ToolError(r?.error ?? "Could not select.");
    return text(`Selected ${r.selected.join(", ")} in ${t.label}.`);
  },

  async browser_press_key(args) {
    const tab = await resolveTab(args);
    assertScriptable(tab);
    if (!args.key) throw new ToolError("Pass a key, e.g. Enter or Control+A.");
    if (!(await useCdp(tab.id))) throw new ToolError(noCdp(tab.id, "Key presses are"));
    await ensureVisible(tab);
    await runInPage(tab.id, "overlay.activity", `Pressing ${args.key}`).catch(() => {});
    const dialog = await cdp.guardDialog(tab.id, () => cdp.pressKey(tab.id, args.key));
    if (dialog) return text(`Pressed ${args.key}. ${dialogNote(dialog)}`);
    const after = await afterAction(tab.id, tab.url);
    return text(`Pressed ${args.key}.${after ? ` ${after}` : ""}`);
  },

  async browser_hover(args) {
    const tab = await resolveTab(args);
    assertScriptable(tab);
    let point, label;
    if (args.ref || args.selector) { const t = await targetOf(tab.id, args, "hover"); point = t; label = t.label; }
    else if (Number.isFinite(args.x) && Number.isFinite(args.y)) { point = { x: args.x, y: args.y }; label = `(${args.x}, ${args.y})`; }
    else throw new ToolError("Pass a ref, a selector, or x and y.");
    await ensureVisible(tab);
    await showCursor(tab.id, point, `Hovering ${label}`);
    if (!(await useCdp(tab.id))) throw new ToolError(noCdp(tab.id, "Hovering is"));
    await cdp.mouseMove(tab.id, point.x, point.y);
    // :hover styles apply on the next rendered frame; wait for one before
    // reporting, so a find or snapshot right after sees the opened menu.
    await runInPage(tab.id, "nextFrame", {}, { timeoutMs: 2000 }).catch(() => {});
    await sleep(150);
    await cursorDone(tab.id);
    return text(`Hovering over ${label}. Take a snapshot to see what appeared.`);
  },

  async browser_drag(args) {
    const tab = await resolveTab(args);
    assertScriptable(tab);
    const from = await targetOf(tab.id, { ref: args.fromRef, selector: args.fromSelector }, "drag");
    const to = await locateTarget(tab.id, { ref: args.toRef, selector: args.toSelector }, { scroll: false });
    if (!to?.ok) throw new ToolError(to?.error ?? "Drop target not found.");
    if (!(await useCdp(tab.id))) throw new ToolError(noCdp(tab.id, "Dragging is"));
    await ensureVisible(tab);
    await showCursor(tab.id, from, `Dragging ${from.label}`);
    await cursorClick(tab.id, from);
    const moving = cdp.drag(tab.id, from, to);
    await showCursor(tab.id, to, `Dropping on ${to.label}`);
    await moving;
    await cursorDone(tab.id);
    return text(`Dragged ${from.label} onto ${to.label}.`);
  },

  async browser_scroll(args) {
    const tab = await resolveTab(args);
    assertScriptable(tab);
    if (args.ref || args.selector) {
      const t = await locateTarget(tab.id, args);
      if (!t?.ok) throw new ToolError(t?.error);
      return text(`Scrolled ${t.label} into view.`);
    }
    const info = await runInPage(tab.id, "pageInfo");
    const dir = args.direction ?? "down";
    const amount = clampNum(args.amount, 1, 100000, Math.round(info.viewport.height * 0.8));
    const dx = dir === "left" ? -amount : dir === "right" ? amount : 0;
    const dy = dir === "up" ? -amount : dir === "down" ? amount : 0;
    const cx = Math.round(info.viewport.width / 2), cy = Math.round(info.viewport.height / 2);
    let after;
    await ensureVisible(tab);
    if ((await tryCdp(tab.id, () => cdp.wheel(tab.id, cx, cy, dx, dy))).done) {
      await sleep(300);
      after = await runInPage(tab.id, "pageInfo");
      if (after.scroll.y === info.scroll.y && after.scroll.x === info.scroll.x) after = await runInPage(tab.id, "domScroll", { dx, dy });
    } else {
      after = await runInPage(tab.id, "domScroll", { dx, dy });
    }
    await runInPage(tab.id, "overlay.activity", "Scrolling").catch(() => {});
    const max = Math.max(0, after.scroll.height - after.viewport.height);
    return text(`Scrolled ${dir}. Now at ${after.scroll.y}px of ${max}px${after.scroll.y >= max - 2 ? " (bottom of page)" : after.scroll.y <= 0 ? " (top of page)" : ""}.`);
  },

  async browser_screenshot(args, _settings, source) {
    const tab = await resolveTab(args);
    if (exposedTabs.has(tab.id)) throw new ToolError("This tab still shows a secret that Periscope handed over and could not hide again, so screenshots of it are off until the page reloads or navigates. Read it with browser_snapshot instead (the secret is redacted there).");
    let data, mime = "image/jpeg", note = "";
    const scriptable = !RESTRICTED.test(tab.url || "") && !STORE.test(tab.url || "");
    const visible = scriptable ? await ensureVisible(tab) : tab.active;
    if (scriptable) await runInPage(tab.id, "overlay.setVisible", false, { timeoutMs: 2000 }).catch(() => {});
    try {
      if (args.ref || args.selector) {
        const t = await locateTarget(tab.id, args);
        if (!t?.ok) throw new ToolError(t?.error);
        const info = await runInPage(tab.id, "pageInfo");
        if (!(await useCdp(tab.id))) throw new ToolError(noCdp(tab.id, "A screenshot of one element is"));
        data = await cdp.screenshot(tab.id, { clip: { x: t.rect.x + info.scroll.x, y: t.rect.y + info.scroll.y, width: t.rect.width, height: t.rect.height } });
        note = `Screenshot of ${t.label}.`;
      } else if (args.fullPage) {
        if (!(await useCdp(tab.id))) throw new ToolError(noCdp(tab.id, "A full-page screenshot is"));
        data = await cdp.screenshot(tab.id, { fullPage: true });
        note = "Full-page screenshot.";
      } else {
        // captureVisibleTab needs no debugger, but it returns what the window
        // last showed: stale while the window is minimized, or while the page is
        // only drawn for the agent (focus emulation). CDP renders it fresh.
        if (visible && !cdp.focusEmulated(tab.id) && (await onScreen(tab.id))) {
          const url = await Promise.race([
            chrome.tabs.captureVisibleTab(tab.windowId, { format: "jpeg", quality: 80 }).catch(() => null),
            sleep(5000).then(() => null),
          ]);
          if (url) data = url.split(",")[1];
        }
        if (!data) {
          if (!(await useCdp(tab.id))) throw new ToolError("Chrome's window is hidden or the tab is in the background, and chrome.debugger is blocked here, so Periscope cannot take the screenshot. Bring Chrome to the front and try again.");
          // A tab the user cannot see is captured on demand: waiting for its next
          // frame can stall even while focus emulation keeps it drawing.
          // Chrome draws nothing for a minimized window, so a capture there may
          // never come back: give it a moment, then say so instead of hanging.
          const minimized = (await chrome.windows.get(tab.windowId).catch(() => null))?.state === "minimized";
          try {
            data = await cdp.screenshot(tab.id, { hidden: !visible || !(await onScreen(tab.id)), ...(minimized ? { timeoutMs: 4000 } : {}) });
          } catch (err) {
            if (minimized && err instanceof cdp.CdpTimeout) {
              // The agent is told; tell the user too, who is likely in their editor.
              if (source === "ide") notice({ kind: "minimized", windowId: tab.windowId, tabId: tab.id });
              throw new ToolError(MINIMIZED_SHOT);
            }
            throw err;
          }
        }
        note = "Screenshot of the visible part of the page.";
      }
    } finally {
      if (scriptable) runInPage(tab.id, "overlay.setVisible", true, { timeoutMs: 2000 }).catch(() => {});
    }
    const fit = await fitImage(data, args.fullPage ? { maxEdge: 3000, maxPixels: 2_400_000, maxBytes: 600_000 } : {});
    if (fit.scaled) note += ` Scaled to ${fit.width}x${fit.height} to keep it small; use a ref or selector for a close-up.`;
    return { content: [{ type: "image", data: fit.data, mimeType: mime }, { type: "text", text: `${note} ${tab.title} ${tab.url}` }] };
  },

  async browser_wait_for(args) {
    const tab = await resolveTab(args);
    if (Number.isFinite(args.timeMs) && !args.text && !args.textGone && !args.selector) {
      await sleep(Math.min(args.timeMs, 30000));
      return text(`Waited ${Math.min(args.timeMs, 30000)}ms.`);
    }
    assertScriptable(tab);
    const timeoutMs = clampNum(args.timeoutMs, 100, 40000, 10000);
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      try {
        await waitForLoad(tab.id, deadline - Date.now());
        // Checked in every frame: text shows in any of them, textGone in none, selector in any.
        let tree = null, treeAt = 0;
        while (Date.now() < deadline) {
          if (!tree || Date.now() - treeAt > 1000) { tree = await frameTree(tab.id); treeAt = Date.now(); }
          const parts = (await runInFrames(tab.id, tree, "waitCheck", { text: args.text, textGone: args.textGone, selector: args.selector }, { timeoutMs: 3000 })).map((p) => p.result ?? {});
          const ok = (!args.text || parts.some((r) => r.text)) && (!args.textGone || parts.every((r) => r.textGone)) && (!args.selector || parts.some((r) => r.selector));
          if (ok) return text(`Condition met after ${timeoutMs - (deadline - Date.now())}ms.`);
          await sleep(200);
        }
        break;
      } catch (err) {
        if (!/navigated/.test(err.message)) throw err;
        await sleep(300);
      }
    }
    throw new ToolError(`Timed out after ${timeoutMs}ms waiting for ${[args.text && `text "${args.text}"`, args.textGone && `"${args.textGone}" to disappear`, args.selector && `selector ${args.selector}`].filter(Boolean).join(" and ")}.`);
  },

  async browser_evaluate(args, settings) {
    if (!settings.allowScripts) throw new ToolError("The user turned off script access in Periscope settings.");
    const tab = await resolveTab(args);
    assertScriptable(tab);
    const ran = await tryCdp(tab.id, () => cdp.send(tab.id, "Runtime.evaluate", { expression: String(args.expression), awaitPromise: true, returnByValue: true, userGesture: true, timeout: 30000 }));
    if (!ran.done) {
      if (ran.mayHaveRun) throw new ToolError(cutOff("ran the script"));
      if (!crowded.has(tab.id)) throw new ToolError(noCdp(tab.id, "Running JavaScript is"));
      const [r] = await chrome.scripting.executeScript({ target: { tabId: tab.id, frameIds: [0] }, world: "MAIN", func: pageEval, args: [String(args.expression)] });
      const v = r?.result;
      if (v?.csp) throw new ToolError(`${noCdp(tab.id, "Running JavaScript is")} (This page's security policy also blocks the other way to run it.)`);
      if (!v?.ok) throw new ToolError(`Script error: ${v?.error ?? "no result"}`);
      return text(Sec.scrubAndTruncate(v.out, 20000));
    }
    const res = ran.value;
    if (res.exceptionDetails) {
      const d = res.exceptionDetails;
      throw new ToolError(`Script error: ${d.exception?.description ?? d.text}`);
    }
    const v = res.result;
    let out = v.type === "undefined" ? "undefined" : v.value !== undefined ? JSON.stringify(v.value, null, 2) : (v.description ?? v.type);
    out = Sec.scrubAndTruncate(String(out), 20000);
    return text(out);
  },

  async browser_console(args) {
    const tab = await resolveTab(args);
    const level = args.level ?? "all";
    let list = capture.getConsole(tab.id);
    if (level !== "all") list = list.filter((e) => e.level === level || (level === "warn" && e.level === "warning"));
    if (args.search) { const s = args.search.toLowerCase(); list = list.filter((e) => e.text.toLowerCase().includes(s)); }
    const limit = clampNum(args.limit, 1, 500, 100);
    const shown = list.slice(-limit);
    if (args.clear) capture.clearConsole(tab.id);
    if (!shown.length) return text(`No ${level === "all" ? "" : `${level} `}console messages recorded for this tab${args.search ? ` matching "${args.search}"` : ""}.`);
    const lines = shown.map((e) => `[${new Date(e.ts).toISOString().slice(11, 23)}] ${e.level}: ${Sec.redactString(e.text)}${e.count > 1 ? ` (x${e.count})` : ""}`);
    return text(`${list.length} message${list.length === 1 ? "" : "s"}${list.length > shown.length ? `, showing last ${shown.length}` : ""}:\n${lines.join("\n")}`);
  },

  async browser_network(args) {
    const tab = await resolveTab(args);
    let list = capture.getNetwork(tab.id);
    if (args.filter) { const f = args.filter.toLowerCase(); list = list.filter((e) => e.url.toLowerCase().includes(f)); }
    if (args.type) list = list.filter((e) => e.type === args.type || (args.type === "fetch" && e.type === "xmlhttprequest") || (args.type === "xhr" && e.type === "xmlhttprequest"));
    if (args.status) {
      const s = String(args.status);
      list = s === "failed" ? list.filter((e) => e.error || (e.status ?? 0) >= 400) : list.filter((e) => String(e.status ?? "").startsWith(s));
    }
    const limit = clampNum(args.limit, 1, 400, 100);
    const shown = list.slice(-limit);
    if (args.clear) capture.clearNetwork(tab.id);
    if (!shown.length) return text("No matching requests recorded for this tab.");
    const lines = shown.map((e) => {
      const status = e.error ? `FAILED ${e.error}` : e.status ?? "pending";
      return `- [${e.id}] ${status} ${e.method} ${redactUrl(e.url)} (${e.type}${e.duration != null ? `, ${e.duration}ms` : ""}${e.fromCache ? ", cache" : ""})`;
    });
    return text(`${list.length} request${list.length === 1 ? "" : "s"}${list.length > shown.length ? `, showing last ${shown.length}` : ""}. Pass an id to browser_network_request for headers and body.\n${lines.join("\n")}`);
  },

  async browser_network_request(args) {
    const tab = await resolveTab(args);
    const e = capture.getNetwork(tab.id).find((x) => x.id === String(args.requestId));
    if (!e) throw new ToolError(`No request ${args.requestId} in this tab's log. Call browser_network first.`);
    const safe = Sec.redactNetworkEntry(e);
    const out = [
      `${e.method} ${redactUrl(e.url)}`,
      `Status: ${e.error ? `failed (${e.error})` : `${e.status ?? "pending"} ${e.statusText ?? ""}`}`,
      `Type: ${e.type}${e.mimeType ? `, ${e.mimeType}` : ""}${e.duration != null ? `, ${e.duration}ms` : ""}${e.ip ? `, ${e.ip}` : ""}`,
      "",
      "Request headers:", fmtHeaders(safe.requestHeaders),
      "",
      "Response headers:", fmtHeaders(safe.responseHeaders),
    ];
    if (safe.requestBody) out.push("", "Request body:", Sec.scrubAndTruncate(safe.requestBody, 8000));
    const maxBody = clampNum(args.maxBodyChars, 100, 200000, 20000);
    const match = cdp.isAttached(tab.id) ? cdp.cdpRequestFor(tab.id, e.url, e.method, e.ts) : null;
    if (match) {
      try {
        const body = await cdp.send(tab.id, "Network.getResponseBody", { requestId: match.requestId });
        const raw = body.base64Encoded ? (/json|text|xml|javascript|html/.test(e.mimeType ?? "") ? atob(body.body) : "(binary body)") : body.body;
        out.push("", "Response body:", Sec.scrubAndTruncate(raw, maxBody));
      } catch { out.push("", "Response body: not available (Chrome already discarded it)."); }
    } else {
      out.push("", "Response body: not captured. Bodies are kept for requests made after Periscope started controlling this tab (any click, type or navigate through Periscope turns this on). Reload or repeat the action, then ask again.");
    }
    return text(out.join("\n"));
  },

  async browser_resize(args) {
    const tab = await resolveTab(args);
    assertScriptable(tab);
    if (!(await useCdp(tab.id))) throw new ToolError("Viewport emulation needs chrome.debugger, which is blocked in this browser.");
    await ensureVisible(tab);
    const presets = { mobile: [390, 844, true], tablet: [820, 1180, true], desktop: [1440, 900, false] };
    // Wait (briefly) until the page has re-laid out, so the next tool's
    // coordinates are computed against the new viewport.
    const settle = async (want) => {
      const until = Date.now() + 3000;
      while (Date.now() < until) {
        const info = await runInPage(tab.id, "pageInfo", {}, { timeoutMs: Math.max(200, until - Date.now()) }).catch(() => null);
        if (info && want(info)) return;
        await sleep(50);
      }
    };
    if (args.preset === "reset") {
      await cdp.send(tab.id, "Emulation.clearDeviceMetricsOverride");
      const real = (await chrome.windows.get(tab.windowId)).width ?? 0;
      await settle((i) => i.viewport.width > real - 60 || i.viewport.width > 900);
      return text("Viewport reset to the real window size.");
    }
    const [w, h, mobile] = presets[args.preset] ?? [args.width, args.height, false];
    if (!w || !h) throw new ToolError("Pass a preset (mobile, tablet, desktop, reset) or width and height.");
    await cdp.send(tab.id, "Emulation.setDeviceMetricsOverride", { width: Math.round(w), height: Math.round(h), deviceScaleFactor: 0, mobile });
    await settle((i) => Math.abs(i.viewport.height - h) < 2 || Math.abs(i.viewport.width - w) < 2);
    return text(`Viewport is now ${w}x${h}${mobile ? " (mobile)" : ""}. Use preset "reset" when done.`);
  },

  async browser_handle_dialog(args) {
    const tab = await resolveTab(args);
    if (!(await useCdp(tab.id))) throw new ToolError("Handling dialogs needs chrome.debugger, which is blocked in this browser.");
    const d = cdp.pendingDialog(tab.id);
    try {
      await cdp.send(tab.id, "Page.handleJavaScriptDialog", { accept: args.accept !== false, promptText: args.promptText });
    } catch (err) {
      throw new ToolError(`No dialog is open (${err.message}).`);
    }
    cdp.clearDialog(tab.id);
    return text(`${args.accept !== false ? "Accepted" : "Dismissed"} the ${d?.type ?? "dialog"}${d?.message ? ` "${d.message}"` : ""}.`);
  },

  async browser_audit(args) {
    const tab = await resolveTab(args);
    assertScriptable(tab);
    const r = await runInPage(tab.id, "audit", { limit: clampNum(args.limit, 5, 200, 60) });
    const errors = capture.getConsole(tab.id).filter((e) => e.level === "error");
    const failed = capture.getNetwork(tab.id).filter((e) => e.error || (e.status ?? 0) >= 400);
    const lines = [`Audit of "${r.title}" ${r.url} at ${r.viewport}`, ""];
    lines.push(r.findings.length ? `Page issues (${r.findings.length}):` : "Page issues: none found.");
    for (const f of r.findings) lines.push(`- ${f.kind}: ${f.element} ${f.detail}${f.at ? ` at ${f.at}` : ""}`.replace(/ {2,}/g, " "));
    lines.push("", errors.length ? `Console errors (${errors.length}, latest 10):` : "Console errors: none.");
    for (const e of errors.slice(-10)) lines.push(`- ${Sec.redactString(e.text).split("\n")[0].slice(0, 300)}${e.count > 1 ? ` (x${e.count})` : ""}`);
    lines.push("", failed.length ? `Failed requests (${failed.length}, latest 10):` : "Failed requests: none.");
    for (const e of failed.slice(-10)) lines.push(`- [${e.id}] ${e.error ?? e.status} ${e.method} ${redactUrl(e.url)}`);
    return text(lines.join("\n"));
  },

  async browser_highlight(args) {
    const tab = await resolveTab(args);
    assertScriptable(tab);
    await ensureVisible(tab);
    const t = await locateTarget(tab.id, args);
    if (!t?.ok) throw new ToolError(t?.error);
    await runInPage(tab.id, "overlay.highlight", { rect: t.rect, text: args.label ?? t.label, durationMs: clampNum(args.durationMs, 500, 30000, 4000) });
    return text(`Pointed at ${t.label}.`);
  },

  async browser_watch(args, settings, _source, ctx = {}) {
    const sliceMs = clampNum(args.waitSec, 1, SLICE_MAX_S, SLICE_DEFAULT_S) * 1000;
    let w;
    if (args.id) {
      w = watcher.find(args.id, ctx.owner ?? null);
      if (!w) throw new ToolError(`There is no watch ${args.id} (it already reported a change, ended, or belongs to another task). Arm a new one with what to wait for.`);
      if (args.cancel) { await watcher.cancel(w); return text(`Stopped watch ${w.id}.`); }
      // Each call marks an IDE task as running; while the card waits it is waiting on the user.
      if (w.conds.message && ctx.owner) await tasks.update(ctx.owner, { status: "waiting" }).catch(() => {});
    } else {
      if (args.message && settings.allowHandoff === false) throw new ToolError("Hand-off cards are turned off in Periscope settings, so no card was shown. Watch without a message, or ask the user in chat.");
      const tab = await resolveTab(args);
      if (args.message || args.text || args.textGone || args.selector || args.selectorGone) assertScriptable(tab);
      try { w = await watcher.arm(args, ctx.owner ?? null, tab); }
      catch (err) { throw new ToolError(err.message); }
    }
    const r = await watcher.wait(w, sliceMs);
    if (r.status === "expired") throw new ToolError(r.text);
    return text(r.text);
  },

  async browser_send_secret(args, settings, _source, ctx = {}) {
    // Off until the user lists a destination; checked before anything else happens.
    const list = Array.isArray(settings.secretDestinations) ? settings.secretDestinations : [];
    if (!list.length) throw new ToolError("Secret hand-over is off: the user has not set up any destination. Ask them to add one in Periscope Settings, under Secret hand-over, if they want this.");
    const dest = findDestination(list, args.destination);
    if (!dest) throw new ToolError(`There is no destination called "${String(args.destination ?? "").slice(0, 60)}". The user set up: ${list.map((d) => `"${d.name}"`).join(", ")}. Use one of those names exactly.`);
    const nameErr = secretNameError(dest, args.name);
    if (nameErr) throw new ToolError(nameErr);
    const argv = buildArgv(dest, args.name);
    if (!args.ref && !args.selector) throw new ToolError("Pass the ref of the element that holds the value (from browser_snapshot or browser_find).");
    const tab = await resolveTab(args);
    assertScriptable(tab);
    const loc = await locate(tab.id, args);
    const el = await toTopPage(tab.id, loc, await inFrame(tab.id, loc, "secretTarget"), { checkCover: false });
    if (!el?.ok) throw new ToolError(el?.error ?? "Could not find the element that holds the value.");
    let reveal = null;
    if (args.revealRef) {
      reveal = await locateTarget(tab.id, { ref: args.revealRef }, { scroll: false });
      if (!reveal?.ok) throw new ToolError(`revealRef: ${reveal?.error ?? "not found"}`);
    }
    const frameOrigin = loc.name ? frameOriginOf(loc) : null;

    // The user approves each hand-over, in a window only they can answer.
    await ensureVisible(tab);
    await runInPage(tab.id, "overlay.highlight", { rect: el.rect, text: "This value", durationMs: 30000 }).catch(() => {});
    const origin = (() => { try { return new URL(tab.url).origin; } catch { return tab.url; } })();
    const { assistant } = await getBrand();
    const answer = await approvals.ask({
      eyebrow: `${assistant}: secret hand-over`,
      title: "Send a value from this page to a command on your computer?",
      rows: [
        ["From site", origin],
        ...(frameOrigin && frameOrigin !== origin ? [["In a frame from", frameOrigin]] : []),
        ["Element", `${el.label}${el.password ? " (password field)" : ""}`, true],
        ...(reveal ? [["Show button", `${reveal.label}, clicked to show the value and again to hide it`, true]] : []),
        ["Destination", dest.name, true],
        ["Runs", displayCommand(argv)],
      ],
      note: "The value goes straight to the command's input. The agent never sees it, only whether it was delivered and how many characters it had. The element is outlined on the page.",
      approveLabel: "Send",
    }, { near: tab.windowId });
    await runInPage(tab.id, "overlay.done", {}).catch(() => {});
    if (!answer.approved) {
      throw new ToolError(answer.reason === "timeout" ? "The user did not answer the approval in time, so nothing was sent."
        : answer.reason === "busy" ? "Other approvals are still waiting for the user. Try again when they have answered."
        : "The user denied the hand-over, so nothing was sent.");
    }

    // Read the value, with the tab closed to every other tool while it may be visible.
    secretBusy.add(tab.id);
    let value = null;
    let hidden = true;
    let revealed = false;
    try {
      if (reveal) { await tools.browser_click({ ref: args.revealRef, tabId: tab.id }); revealed = true; }
      const r = await inFrame(tab.id, loc, "readSecret", { path: el.path });
      if (!r?.ok) throw new ToolError(r?.error ?? "Could not read the value.");
      if (isMasked(r.value)) throw new ToolError(`${el.label} shows only a masked value${reveal ? ", even after clicking the show button" : ""}. Pass revealRef: the ref of the button that shows it.`);
      value = r.value;
    } finally {
      if (revealed) {
        // Hide it again, and check that it is hidden.
        await tools.browser_click({ ref: args.revealRef, tabId: tab.id }).catch(() => {});
        const after = await inFrame(tab.id, loc, "readSecret", { path: el.path }).catch(() => null);
        hidden = !(after?.ok && (!value || after.value === value));
      }
      if (value) rememberSecret(value);
      if (!hidden) exposedTabs.add(tab.id);
      secretBusy.delete(tab.id);
    }

    const result = await host.request({ type: "secret_deliver", argv, value }, { timeoutMs: 45000 });
    const chars = value.length;
    value = null;
    const stillShown = hidden ? "" : " Periscope could not hide the value on the page again; screenshots of this tab are off until it reloads.";
    if (!result) throw new ToolError(`Periscope's helper did not answer, so the value may not have been delivered. Run \`node scripts/setup.mjs --doctor\`.${stillShown}`);
    if (!result.ok) throw new ToolError(`Not delivered: ${result.reason}${stillShown}`);
    return text(`Delivered, ${chars} characters, to "${dest.name}".${stillShown}`);
  },

  async browser_upload_file(args, settings) {
    // Off until the user allows a folder; checked before anything else happens.
    const roots = Array.isArray(settings.uploadFolders) ? settings.uploadFolders : [];
    if (!roots.length) throw new ToolError("File upload is off: the user has not allowed any folder. Ask them to add one in Periscope Settings, under Upload folders, if they want this.");
    if (typeof args.path !== "string" || !args.path.trim()) throw new ToolError("Pass path: the full path of the file, inside a folder the user allowed.");
    if (!args.ref && !args.selector) throw new ToolError("Pass the ref of the file input, or of its Choose file button or drop zone.");
    const tab = await resolveTab(args);
    assertScriptable(tab);
    const loc = await locate(tab.id, args);
    const target = await toTopPage(tab.id, loc, await inFrame(tab.id, loc, "fileTarget"), { checkCover: false });
    if (!target?.ok) throw new ToolError(target?.error ?? "Could not find the file input.");
    const frameOrigin = loc.name ? frameOriginOf(loc) : null;
    // The helper checks the path: a regular file inside an allowed folder once
    // links are resolved, not hidden, not too large.
    const file = await host.request({ type: "file_check", path: args.path, roots });
    if (!file) throw new ToolError("Periscope's helper did not answer. Run `node scripts/setup.mjs --doctor`.");
    if (!file.ok) throw new ToolError(file.reason);

    await ensureVisible(tab);
    await runInPage(tab.id, "overlay.highlight", { rect: target.rect, text: "Upload here", durationMs: 30000 }).catch(() => {});
    const origin = (() => { try { return new URL(tab.url).origin; } catch { return tab.url; } })();
    const fits = acceptAllows(target.accept, file.name, file.mime);
    // Sites the user trusts in Settings take a file from an allowed folder
    // without the approval card. The page and, when the field sits in a frame,
    // the frame must both be trusted; a field that may not accept the file
    // still asks.
    const trusted = fits && uploadSkipsApproval(tab.url, settings.uploadTrustedSites)
      && (!frameOrigin || uploadSkipsApproval(frameOrigin, settings.uploadTrustedSites));
    const { assistant } = await getBrand();
    const answer = trusted ? { approved: true } : await approvals.ask({
      eyebrow: `${assistant}: file upload`,
      title: `Upload ${file.name} to this page?`,
      rows: [
        ["File", file.name, true],
        ["Size", humanSize(file.size), true],
        ["From", file.realPath],
        ["To site", origin],
        ...(frameOrigin && frameOrigin !== origin ? [["In a frame from", frameOrigin]] : []),
        ["Page", tab.title || "(untitled)", true],
        ["Field", target.label, true],
      ],
      note: fits ? "The file is put on the page's file input, as if you had chosen it. The page then has it; it may still need its own Upload or Submit button."
        : `The field asks for ${target.accept}, and this file may not be accepted. The file is put on the page's file input, as if you had chosen it.`,
      warn: !fits,
      approveLabel: "Upload",
    }, { near: tab.windowId });
    await runInPage(tab.id, "overlay.done", {}).catch(() => {});
    if (!answer.approved) {
      throw new ToolError(answer.reason === "timeout" ? "The user did not answer the approval in time, so nothing was uploaded."
        : answer.reason === "busy" ? "Other approvals are still waiting for the user. Try again when they have answered."
        : "The user denied the upload.");
    }

    // Read it now, checking it is still the file the user approved.
    const chunks = [];
    const read = await host.request({ type: "file_read", path: args.path, roots, fileId: file.id }, { onData: (d) => chunks.push(d), timeoutMs: 120000 });
    if (!read) throw new ToolError("Periscope's helper did not answer while reading the file. Run `node scripts/setup.mjs --doctor`.");
    if (!read.ok) throw new ToolError(read.reason);
    const r = await runInPage(tab.id, "setFile", { ref: target.inputRef, path: target.path, name: read.name, mime: read.mime, lastModified: read.lastModified, b64: chunks.join("") }, { timeoutMs: 60000, frame: loc });
    if (!r?.ok) throw new ToolError(r?.error ?? "Could not put the file on the page.");
    const after = await afterAction(tab.id, tab.url);
    const how = trusted ? ` No approval was asked: ${hostOf(tab.url)} is a trusted upload site in Periscope settings.` : "";
    return text(`Put ${read.name} (${humanSize(read.size)}) on ${target.label}.${how} If the page has its own Upload or Submit button, it still needs a click.${after ? ` ${after}` : ""}`);
  },

  async browser_handoff(args, settings) {
    // Checked first: when off, nothing is shown and no tab is brought forward.
    if (settings.allowHandoff === false) throw new ToolError("Hand-off cards are turned off in Periscope settings, so nothing was shown. Ask the user in chat instead and wait for their reply.");
    const tab = await resolveTab(args);
    assertScriptable(tab);
    // The user has to see this, so bring the tab forward whatever the setting.
    await chrome.tabs.update(tab.id, { active: true }).catch(() => {});
    await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
    const timeoutMs = clampNum(args.timeoutMs, 5000, 600000, 300000);
    const deadline = Date.now() + timeoutMs;
    notifyActivity({ kind: "handoff", message: args.message, tabId: tab.id });
    // Show the card, then poll for the answer. The user may navigate (a login
    // redirect, say); when the card is gone from the page, put it back.
    // A page that never finishes loading must not keep the card from showing.
    const who = (await getBrand()).assistant;
    let shownOnce = false;
    while (Date.now() < deadline) {
      try {
        const state = await runInPage(tab.id, "overlay.handoffState", {}, { timeoutMs: 3000 });
        if (!state) {
          await waitForLoad(tab.id, Math.min(5000, deadline - Date.now()));
          await runInPage(tab.id, "overlay.handoff", { message: args.message, who }, { timeoutMs: 5000 });
          shownOnce = true;
        } else if (state.status === "continue") {
          await runInPage(tab.id, "overlay.handoffClose", {}, { timeoutMs: 2000 }).catch(() => {});
          return text(`The user clicked Continue.${state.note ? ` Their note: "${state.note}"` : ""}`);
        } else if (state.status === "cancelled") {
          await runInPage(tab.id, "overlay.handoffClose", {}, { timeoutMs: 2000 }).catch(() => {});
          throw new ToolError(`The user cancelled.${state.note ? ` Their note: "${state.note}"` : ""}`);
        }
      } catch (err) {
        if (err instanceof ToolError && /cancelled/.test(err.message)) throw err;
        // Navigation in progress or a slow page: try again on the next tick.
      }
      await sleep(500);
    }
    await runInPage(tab.id, "overlay.handoffClose", {}, { timeoutMs: 2000 }).catch(() => {});
    throw new ToolError(shownOnce ? "The user did not respond in time." : "Periscope could not show the hand-off card on this page.");
  },
};

// ── Shared helpers ───────────────────────────────────────────────────────────

async function typeInto(tabId, args, value, clear, quick = false) {
  const loc = await locate(tabId, args);
  const prepare = async () => toTopPage(tabId, loc, await inFrame(tabId, loc, "prepareType", { clear }));
  let t = await prepare();
  if (!t?.ok) throw new ToolError(t?.error ?? "Could not find the field.");
  if (t.coveredBy) throw new ToolError(coveredMessage(t, false));
  if ((!t.editable && !["INPUT", "TEXTAREA"].includes(t.tag)) || !(await hasKeyboardFocus(tabId, loc, t))) {
    // Not obviously editable, or focus() did not take (Chrome keeps focus out
    // of a frame the user has not used yet): click it, as a user would.
    await tools.browser_click({ ref: t.ref, tabId });
    t = await prepare();
    if (!t?.ok) throw new ToolError(t?.error ?? "Could not find the field.");
  }
  const preview = value.length > 28 ? `${value.slice(0, 28)}…` : value;
  await showCursor(tabId, t, `Typing "${t.type === "password" ? "••••" : preview}"`, true, quick ? 140 : undefined);
  const sent = await tryCdp(tabId, () => (clear && value === "" ? cdp.pressKey(tabId, "Delete") : cdp.insertText(tabId, value)));
  if (!sent.done) {
    // Replacing the whole value again is harmless; adding to it might add it twice.
    if (sent.mayHaveRun && !clear) throw new ToolError(cutOff(`typed into ${t.label}`));
    const r = await inFrame(tabId, { ...loc, ref: t.ref, selector: undefined }, "domType", { text: value, clear });
    if (!r?.ok) throw new ToolError(r?.error ?? "Typing failed.");
  }
  return { ...t, loc };
}

/**
 * Whether keys typed now reach the field: it is the focused element of its
 * frame, and in a frame each parent's focus is on the <iframe> that holds it.
 */
async function hasKeyboardFocus(tabId, loc, t) {
  if (!t.focused) return false;
  if (!loc.name) return true;
  const f = focusedElement((await frameTree(tabId)).frames);
  return !f.unknown && f.frame?.documentId === loc.documentId && !!f.active;
}

/**
 * The origin of the page shown in a frame, for approval windows. The window
 * must name it, so an unknown one stops the hand-over.
 */
function frameOriginOf(loc) {
  let origin = null;
  try { origin = new URL(loc.url).origin; } catch {}
  if (!origin || origin === "null") {
    // about:blank, srcdoc and the like: their content belongs to the page that made them.
    if (/^(about:|blob:|data:)/i.test(String(loc.url ?? ""))) return `${String(loc.url).split(/[?#]/)[0]} (made by the page around it)`;
    throw new ToolError("Periscope cannot tell which site that frame shows, so it will not ask for this approval. Take a new browser_snapshot and try again.");
  }
  return origin;
}

/**
 * browser_type without a ref or selector: the text goes to whatever has
 * keyboard focus, in any frame, through CDP (Input.insertText), as an IME
 * would send it. For web terminals (xterm.js) and editors with no field to
 * point at: click into them first, then type. Nothing is cleared unless the
 * agent asks for it.
 */
async function typeFocused(tab, args) {
  if (!(await useCdp(tab.id))) throw new ToolError(`${noCdp(tab.id, "Typing without a ref or selector, into whatever has focus, is")} Or pass the field's ref or selector.`);
  const tree = await frameTree(tab.id);
  const f = focusedElement(tree.frames);
  if (f.frame?.blocked) throw new ToolError(`The focus is in a frame on a site the user has blocked (${hostOf(f.frame.info.url) || "inside a blocked frame"}). Periscope will not type there.`);
  const blockedSites = (await getSettings()).blockedSites ?? [];
  if (f.unknown && (tree.frames.some((x) => x.blocked) || (tree.partial && blockedSites.length))) {
    throw new ToolError("The focus is in a frame Periscope cannot read, and the page may have frames from a site the user blocked, so Periscope will not type there. Click the field you mean first, or pass its ref.");
  }
  if (!f.unknown && !f.active) {
    throw new ToolError("Nothing on the page has focus, so the text would go nowhere. Click where you want to type first (browser_click with a ref, or with x and y for a terminal or canvas), then call browser_type without a ref again.");
  }
  const local = f.active ? parseRef(f.active.ref)?.ref : null;
  const ref = local ? (f.frame.name ? `${f.frame.name}:${local}` : local) : null;
  const where = f.unknown ? "an element inside a frame Periscope cannot read"
    : `${f.active.label}${ref ? ` [ref=${ref}]` : ""}${f.frame.name ? ` in frame ${f.frame.name}` : ""}`;
  const value = args.text;
  const preview = f.active?.password ? "••••" : value.length > 28 ? `${value.slice(0, 28)}…` : value;
  await runInPage(tab.id, "overlay.activity", `Typing "${preview}"`).catch(() => {});
  if (args.clear === true) {
    const os = (await chrome.runtime.getPlatformInfo().catch(() => ({})))?.os;
    await cdp.pressKey(tab.id, os === "mac" ? "Meta+A" : "Control+A");
    if (value === "") await cdp.pressKey(tab.id, "Delete");
  }
  // A newline is sent as Enter, as typing it would: a terminal runs each line.
  const lines = value.split(/\r\n|\r|\n/);
  for (let i = 0; i < lines.length; i++) {
    if (lines[i]) await cdp.insertText(tab.id, lines[i]);
    if (i < lines.length - 1) {
      const dialog = await cdp.guardDialog(tab.id, () => cdp.pressKey(tab.id, "Enter"));
      if (dialog) return text(`Typed into ${where}, which had focus, up to line ${i + 1}, and pressed Enter. ${dialogNote(dialog)}`);
    }
  }
  let after = "";
  if (args.submit) {
    const dialog = await cdp.guardDialog(tab.id, () => cdp.pressKey(tab.id, "Enter"));
    if (dialog) return text(`Typed into ${where}, which had focus, and pressed Enter. ${dialogNote(dialog)}`);
    after = await afterAction(tab.id, tab.url);
  }
  let shown = "";
  if (ref && f.active.editable && !args.submit) {
    const v = await runInPage(tab.id, "readValue", { ref }, { frame: frameLoc(f.frame) }).catch(() => null);
    if (v?.ok) shown = ` Field now contains: "${v.value}".`;
  }
  return text(`Typed ${value.length} character${value.length === 1 ? "" : "s"} into ${where}, which had focus.${shown}${args.submit ? " Pressed Enter." : ""}${after ? ` ${after}` : ""}`);
}

function normalizeUrl(u) {
  const s = u.trim();
  if (/^[a-z][a-z0-9+.-]*:/i.test(s)) return s;
  if (/^localhost(:\d+)?(\/|$)/i.test(s) || /^\d+\.\d+\.\d+\.\d+/.test(s)) return `http://${s}`;
  return `https://${s}`;
}

function clampNum(v, min, max, dflt) {
  const n = Number(v);
  if (!Number.isFinite(n)) return dflt;
  return Math.min(max, Math.max(min, Math.round(n)));
}

function redactUrl(url) {
  return Sec.redactString(url).replace(/([?&](?:token|access_token|id_token|code|key|api_key|apikey|sig|signature|password|secret)=)[^&#]+/gi, "$1[REDACTED]");
}

function fmtHeaders(h) {
  const entries = Object.entries(h ?? {});
  return entries.length ? entries.map(([k, v]) => `  ${k}: ${v}`).join("\n") : "  (none captured)";
}

function summarizeArgs(args) {
  const a = { ...args };
  if (typeof a.text === "string" && a.text.length > 40) a.text = `${a.text.slice(0, 40)}…`;
  if (typeof a.expression === "string" && a.expression.length > 60) a.expression = `${a.expression.slice(0, 60)}…`;
  if (Array.isArray(a.fields)) a.fields = `${a.fields.length} fields`;
  return JSON.stringify(a);
}

// ── Entry point ──────────────────────────────────────────────────────────────

export const TOOL_NAMES = Object.keys(tools);

// Actions that can open a page in a new tab or window (target=_blank links,
// window.open). If they do, the agent must follow it: otherwise the next call
// reads the old page, finds the same link and clicks it again, in a loop.
const OPENS_TABS = new Set(["browser_click", "browser_press_key", "browser_type", "browser_fill_form", "browser_select_option", "browser_drag", "browser_evaluate"]);

function watchOpenedTabs(tab, owner) {
  const started = Date.now();
  const opened = [];
  const onCreated = (t) => {
    if (t.openerTabId !== tab.id && !(t.openerTabId == null && t.windowId === tab.windowId)) return;
    opened.push(t.id);
    if (owner) tasks.adopt(owner, t, { group: false }).catch(() => {}); // the panel follows it before it loads
  };
  chrome.tabs.onCreated.addListener(onCreated);
  // A link that opens a new tab also brings it to the front; when the user was
  // looking at something else, give them their tab back.
  const before = (async () => {
    const [active] = await chrome.tabs.query({ active: true, windowId: tab.windowId }).catch(() => []);
    const watching = !owner || (await getSettings()).backgroundWork === false || (await tasks.watching(owner, tab.windowId));
    return { active, watching };
  })();
  return async (result) => {
    // window.open and link clicks create the tab right away; most actions have
    // already taken longer than that by now.
    await sleep(Math.max(50, 300 - (Date.now() - started)));
    chrome.tabs.onCreated.removeListener(onCreated);
    if (result.isError || !opened.length) return "";
    const id = opened[opened.length - 1];
    const { active, watching } = await before;
    if (!watching && active && active.id !== id) {
      const now = await chrome.tabs.get(id).catch(() => null);
      if (now?.active) await chrome.tabs.update(active.id, { active: true }).catch(() => {});
    }
    await waitForLoad(id, 15000);
    const t = await chrome.tabs.get(id).catch(() => null);
    if (!t) return "";
    setWorkingTab(t.id);
    return `\nThat opened a new tab [${t.id}] "${t.title || ""}" ${t.url || t.pendingUrl || ""}. It is now the working tab; pass tabId ${tab.id} to go back to the previous one.`;
  };
}

function notInGroup(tab) {
  return `Tab [${tab.id}] is not one of your task's tabs, and the user allows agents to use only those. Open pages with browser_tabs action "new", or ask the user to drag this tab into your task's tab group.`;
}

/** One line about the caller's task, for browser_status. */
async function taskLine(owner, strict) {
  const t = owner ? await tasks.get(owner) : null;
  if (!t) return "Your task: none yet";
  const n = (await tasks.tabsOf(owner)).length;
  return `Your task: "${tasks.label(t)}", ${n} tab${n === 1 ? "" : "s"}${t.groups.size ? " in its tab group" : ""}${strict ? " (you may only use these)" : ""}`;
}

/**
 * Tabs are shared between tasks with care: any task may read any tab, but a tab
 * a side panel task is working in right now is not acted on by another one, and
 * in strict mode an IDE agent only uses its own task's tabs.
 */
async function checkOwner(tab, name, args, owner, source, settings) {
  if (source === "ide" && settings.groupOnly) {
    const mine = owner ? new Set((await tasks.tabsOf(owner)).map((t) => t.id)) : new Set();
    if (!mine.has(tab.id)) throw new ToolError(notInGroup(tab));
  }
  const readOnly = (name !== "browser_tabs" && readsOnly(name, args)) || (name === "browser_tabs" && args.action === "select");
  if (readOnly) return;
  const holder = await tasks.ownerOf(tab.id);
  if (!holder || holder === owner) return;
  const h = await tasks.get(holder);
  if (h?.source === "panel" && (h.status === "running" || h.status === "waiting")) {
    throw new ToolError(`Tab [${tab.id}] belongs to another task that is still running ("${h.title || "untitled"}"). Read it if you need to, but open your own tab with browser_tabs action "new" to act.`);
  }
}

/** After a call: the tab it used (or opened) belongs to the caller's task and is its working tab. */
async function trackUse(name, args, source, owner, tab, result) {
  if (name === "browser_status") return;
  const said = result.content.find((c) => c.type === "text")?.text ?? "";
  const ids = [];
  if (name === "browser_tabs") {
    const action = args.action ?? "list";
    if (action === "new") ids.push([Number(said.match(/Opened tab \[(\d+)\]/)?.[1]), true]);
    else if (action === "select") ids.push([Number(args.tabId), source === "ide"]);
    else return;
  } else if (tab) {
    // Panel tasks group the tabs they act in, not ones they only read; IDE agents group every tab they use.
    ids.push([tab.id, source === "ide" || !READ_ONLY.has(name)]);
  }
  const opened = Number(said.match(/opened a new tab \[(\d+)\]/)?.[1]);
  if (opened) ids.push([opened, true]);
  for (const [id, group] of ids) {
    if (!id) continue;
    const t = await chrome.tabs.get(id).catch(() => null);
    if (t) { await tasks.adopt(owner, t, { group }); await tasks.setWorking(owner, t.id); }
  }
}

/** The task finished or the user started over: its hidden tabs may sleep again. */
async function relax(tabIds) {
  for (const id of tabIds) await cdp.emulateFocus(id, false).catch(() => {});
}

/** { title?, status?, tabId? } for a task, from the side panel; tabId is where it starts working. */
export async function updateTask(owner, info) {
  const t = await tasks.update(owner, info);
  const start = info.tabId != null ? await chrome.tabs.get(info.tabId).catch(() => null) : null;
  if (start) { await tasks.adopt(owner, start); await tasks.setWorking(owner, start.id); }
  if (info.status === "done" || info.status === "idle") await relax([...t.tabs]);
  return t;
}

/** New chat in this tab: the task lets go of it. */
export async function releaseTask(owner, tabId) {
  const t = await tasks.get(owner);
  await relax([...(t?.tabs ?? []), ...(tabId != null ? [tabId] : [])]);
  await tasks.release(owner, tabId);
}

export { tasks };

/**
 * Run a tool. source is "ide" for MCP calls and "panel" for the side panel agent;
 * ctx.owner is the calling task ("p:<id>" or "ide:<project>"), ctx.title its name.
 */
export async function callTool(name, args = {}, source = "ide", ctx = {}) {
  const fn = tools[name];
  const started = Date.now();
  const owner = ctx.owner ?? null;
  const entry = { id: `${started}-${Math.random().toString(36).slice(2, 7)}`, name, args: summarizeArgs(args ?? {}), source, ts: started, ok: null, ms: null, summary: "" };
  activity.push(entry);
  if (activity.length > 200) activity.shift();
  notifyActivity({ kind: "start", entry });

  let result;
  try {
    if (!fn) throw new ToolError(`Unknown tool ${name}.`);
    const settings = await checkAccess(name, args ?? {}, source);
    args = { ...(args ?? {}) };
    if (owner) {
      const t = await tasks.ensure(owner, { source, title: ctx.title });
      if (source === "ide" && t.status !== "running") await tasks.update(owner, { status: "running" });
    }
    let tab = null;
    if (name !== "browser_status" && name !== "browser_tabs") {
      // A task works in its own working tab unless it names another one.
      if (args.tabId == null && owner) {
        const w = (await tasks.get(owner))?.working;
        if (w != null && (await chrome.tabs.get(w).catch(() => null))) args.tabId = w;
      }
      tab = await resolveTab(args).catch((err) => { if (err.message === APPROVAL_TAB) throw err; return null; });
      if (tab) {
        if (secretBusy.has(tab.id)) throw new ToolError("Periscope is reading a secret on this tab for a hand-over. Try again in a moment.");
        args.tabId = tab.id;
        await checkSite(tab, settings);
        await checkOwner(tab, name, args, owner, source, settings);
      }
    } else if (name === "browser_tabs" && ["select", "close"].includes(args.action) && args.tabId != null) {
      if (approvals.isApprovalTab(Number(args.tabId))) throw new ToolError(APPROVAL_TAB);
      const t = await chrome.tabs.get(Number(args.tabId)).catch(() => null);
      if (t) await checkOwner(t, name, args, owner, source, settings);
    }
    const followOpened = tab && OPENS_TABS.has(name) ? watchOpenedTabs(tab, owner) : null;
    try {
      result = await fn(args, settings ?? (await getSettings()), source, { owner });
    } catch (err) {
      // Stop watching for opened tabs even when the action failed; otherwise the
      // listener stays and adopts every tab opened in that window from then on.
      if (followOpened) await followOpened({ isError: true, content: [] }).catch(() => {});
      throw err;
    }
    if (followOpened) {
      const note = await followOpened(result);
      const first = result.content.find((c) => c.type === "text");
      if (note && first) first.text += note;
    }
    if (!result.isError && owner) await trackUse(name, args, source, owner, tab, result);
  } catch (err) {
    result = fail(err instanceof ToolError ? err.message
      : err instanceof cdp.CdpRefused
        ? cutOff(`ran ${name}`)
      : err instanceof cdp.CdpTimeout
        ? `${err.message}. Chrome pauses pages it is not showing. Turn on "Work in the background" in Periscope settings, or bring Chrome to the front, and try again.`
        : `Periscope error in ${name}: ${err.message}`);
  }
  if (handedOver.length) for (const c of result.content) if (c.type === "text") c.text = scrubHandedOver(c.text);
  entry.ok = !result.isError;
  entry.ms = Date.now() - started;
  entry.summary = (result.content.find((c) => c.type === "text")?.text ?? "").split("\n")[0].slice(0, 160);
  notifyActivity({ kind: "end", entry });
  return result;
}
