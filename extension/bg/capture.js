/**
 * bg/capture.js: always-on console and network recording per tab.
 *
 * Console entries arrive from content-main.js (page world) via content.js.
 * Network entries come from chrome.webRequest, which observes every request
 * from page load without attaching a debugger, so an IDE asking "why did that
 * call fail?" gets an answer even if nobody was watching when it happened.
 */

import "../security.js";

const MAX_CONSOLE = 500;
const scrub = (t) => globalThis.PeriscopeSecurity.redactString(t);
const MAX_NETWORK = 400;

const consoleByTab = new Map(); // tabId -> [{ level, text, url, ts, source }]
const networkByTab = new Map(); // tabId -> [entry]
const inflight = new Map(); // requestId -> entry
const listeners = new Set();

export function onCaptureEvent(fn) { listeners.add(fn); }
function emit(kind, tabId, entry) { for (const fn of listeners) { try { fn(kind, tabId, entry); } catch {} } }

// ── Console ──────────────────────────────────────────────────────────────────

export function addConsole(tabId, entry) {
  if (tabId == null || tabId < 0) return;
  const list = consoleByTab.get(tabId) ?? [];
  // Scrub on the way in, so no view or prompt ever sees a secret the page logged.
  const e = { level: entry.level ?? "log", text: scrub(String(entry.text ?? "")).slice(0, 4000), url: entry.url, ts: entry.ts ?? Date.now(), source: entry.source };
  // Collapse identical consecutive messages (render loops can log thousands).
  const last = list[list.length - 1];
  if (last && last.text === e.text && last.level === e.level) { last.count = (last.count ?? 1) + 1; last.ts = e.ts; }
  else list.push(e);
  if (list.length > MAX_CONSOLE) list.splice(0, list.length - MAX_CONSOLE);
  consoleByTab.set(tabId, list);
  emit("console", tabId, e);
}

export function getConsole(tabId) { return consoleByTab.get(tabId) ?? []; }
export function clearConsole(tabId) { consoleByTab.delete(tabId); }

// ── Network ──────────────────────────────────────────────────────────────────

const FILTER = { urls: ["<all_urls>"] };

function headerObject(headers) {
  const out = {};
  for (const h of headers ?? []) out[h.name] = h.value ?? "(binary)";
  return out;
}

function requestBodySummary(details) {
  const rb = details.requestBody;
  if (!rb) return undefined;
  if (rb.formData) return JSON.stringify(rb.formData).slice(0, 8000);
  if (rb.raw?.length) {
    try {
      const bytes = rb.raw.map((r) => (r.bytes ? new Uint8Array(r.bytes) : new Uint8Array())).reduce((a, b) => {
        const c = new Uint8Array(a.length + b.length); c.set(a); c.set(b, a.length); return c;
      }, new Uint8Array());
      return new TextDecoder().decode(bytes.slice(0, 8000));
    } catch { return "(binary body)"; }
  }
  return undefined;
}

function record(tabId, entry) {
  const list = networkByTab.get(tabId) ?? [];
  list.push(entry);
  if (list.length > MAX_NETWORK) list.splice(0, list.length - MAX_NETWORK);
  networkByTab.set(tabId, list);
}

const MAX_INFLIGHT = 2000;

chrome.webRequest.onBeforeRequest.addListener((d) => {
  if (d.tabId < 0) return;
  if (inflight.size >= MAX_INFLIGHT) inflight.delete(inflight.keys().next().value);
  const entry = {
    id: d.requestId, tabId: d.tabId, method: d.method, url: d.url, type: d.type, frameId: d.frameId,
    ts: d.timeStamp, status: null, statusText: null, error: null, duration: null, fromCache: false,
    requestBody: requestBodySummary(d),
  };
  inflight.set(d.requestId, entry);
  record(d.tabId, entry);
  if (d.type === "main_frame") emit("navigation", d.tabId, entry);
}, FILTER, ["requestBody"]);

chrome.webRequest.onSendHeaders.addListener((d) => {
  const e = inflight.get(d.requestId);
  if (e) e.requestHeaders = headerObject(d.requestHeaders);
}, FILTER, ["requestHeaders"]);

chrome.webRequest.onHeadersReceived.addListener((d) => {
  const e = inflight.get(d.requestId);
  if (!e) return;
  e.status = d.statusCode;
  e.statusText = (d.statusLine || "").replace(/^HTTP\/[\d.]+\s+\d+\s*/, "");
  e.responseHeaders = headerObject(d.responseHeaders);
  e.mimeType = (e.responseHeaders["content-type"] || e.responseHeaders["Content-Type"] || "").split(";")[0];
}, FILTER, ["responseHeaders"]);

// A redirect keeps the requestId; close this hop so the next onBeforeRequest
// starts a fresh entry instead of leaving this one half-filled.
chrome.webRequest.onBeforeRedirect.addListener((d) => {
  const e = inflight.get(d.requestId);
  if (!e) return;
  inflight.delete(d.requestId);
  e.status = d.statusCode;
  e.redirectUrl = d.redirectUrl;
  e.duration = Math.round(d.timeStamp - e.ts);
  emit("network", d.tabId, e);
}, FILTER);

chrome.webRequest.onCompleted.addListener((d) => {
  const e = inflight.get(d.requestId);
  if (!e) return;
  inflight.delete(d.requestId);
  e.status = d.statusCode;
  e.fromCache = d.fromCache;
  e.duration = Math.round(d.timeStamp - e.ts);
  e.ip = d.ip;
  emit("network", d.tabId, e);
}, FILTER);

chrome.webRequest.onErrorOccurred.addListener((d) => {
  const e = inflight.get(d.requestId);
  if (!e) return;
  inflight.delete(d.requestId);
  e.error = d.error;
  e.duration = Math.round(d.timeStamp - e.ts);
  emit("network", d.tabId, e);
}, FILTER);

export function getNetwork(tabId) { return networkByTab.get(tabId) ?? []; }

/** Requests of this tab that have not finished yet (for bg/ready.js). */
export function inflightFor(tabId) {
  const out = [];
  for (const e of inflight.values()) if (e.tabId === tabId) out.push(e);
  return out;
}
export function clearNetwork(tabId) { networkByTab.delete(tabId); }

export function forgetTab(tabId) {
  consoleByTab.delete(tabId);
  for (const e of networkByTab.get(tabId) ?? []) inflight.delete(e.id);
  networkByTab.delete(tabId);
}
