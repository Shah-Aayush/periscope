/**
 * bg/ready.js: decide when a page has settled enough to read.
 *
 * Single-page apps load an empty shell first and fill it in after their own
 * fetches return, so "the load event fired" is not "the content is there". A
 * page counts as ready when all of these hold:
 *   - the document is parsed (readyState is not "loading"),
 *   - the DOM has had no added, removed or changed nodes for quietMs,
 *   - no fetch, XHR, script or document request that started recently is still
 *     open (long-lived ones, such as polling, server-sent events and sockets,
 *     are ignored, the way Puppeteer's networkidle2 tolerates a couple).
 * The wait polls these facts and ends at capMs whatever happens, so a page that
 * never finishes loading still gets read, with a note saying so. A page whose
 * requests are all done but whose DOM keeps changing on its own (a ticking
 * clock, a live feed) is read after domOnlyMs of that: it is not loading, and
 * every read on it must not pay the full cap. There are no fixed sleeps: an
 * idle page answers on the first poll.
 *
 * Pure logic: no chrome.* here, so the unit tests can drive it with a fake clock.
 */

/** Request types that bring content in. Images, fonts and media do not change the DOM. */
export const CONTENT_TYPES = new Set(["xmlhttprequest", "fetch", "script", "main_frame", "sub_frame"]);

/** A request open longer than this is treated as long-lived (polling, streaming). */
export const LONG_LIVED_MS = 10000;

/** Requests still open for this tab that the page is plausibly waiting on. */
export function countPending(entries, now, { longLivedMs = LONG_LIVED_MS } = {}) {
  let n = 0;
  for (const e of entries ?? []) {
    if (!CONTENT_TYPES.has(e.type)) continue;
    if (now - e.ts > longLivedMs) continue;
    n++;
  }
  return n;
}

/**
 * Wait until the page is ready or capMs passes.
 *   probe()   -> { readyState, sinceMutationMs, elements } | { blocked: true } | null (could not ask the page right now)
 *   pending() -> number of open content requests
 * Returns { ready, waitedMs, elements, pending, changing, blocked }.
 */
export async function waitForReady({
  probe, pending, capMs = 5000, quietMs = 500, domOnlyMs = 1500, pollMs = 100,
  now = () => Date.now(), sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
}) {
  const started = now();
  let last = null;
  let open = 0;
  let idleSince = null; // parsed and no request open, continuously since then
  for (;;) {
    const info = await probe();
    if (info?.blocked) return { ready: true, blocked: true, waitedMs: now() - started, elements: last?.elements ?? 0, pending: 0, changing: false };
    if (info) last = info;
    open = pending();
    const waited = now() - started;
    const idle = !!info && info.readyState !== "loading" && open === 0;
    idleSince = idle ? (idleSince ?? now()) : null;
    if (idle && info.sinceMutationMs >= quietMs) {
      return { ready: true, waitedMs: waited, elements: info.elements, pending: 0, changing: false };
    }
    if (idle && now() - idleSince >= domOnlyMs) {
      return { ready: true, waitedMs: waited, elements: info.elements, pending: 0, changing: true };
    }
    if (waited >= capMs) {
      return {
        ready: false, waitedMs: waited, elements: last?.elements ?? 0, pending: open,
        changing: !!last && last.sinceMutationMs < quietMs,
      };
    }
    // Sleep just long enough for the DOM to have been quiet for quietMs, but
    // poll at least every pollMs so a finished request is noticed at once.
    const needQuiet = info ? Math.max(0, quietMs - info.sinceMutationMs) : pollMs;
    await sleep(Math.max(20, Math.min(pollMs, needQuiet || pollMs, capMs - waited)));
  }
}

/** One plain sentence for a page that did not settle in time, or "" when it did. */
export function readinessNote(r) {
  if (!r || r.ready) return "";
  const secs = Math.round(r.waitedMs / 100) / 10;
  const what = [`${r.elements} element${r.elements === 1 ? "" : "s"} so far`];
  if (r.pending) what.push(`${r.pending} request${r.pending === 1 ? "" : "s"} still open`);
  return `Note: the page was still loading after ${secs} s (${what.join(", ")}), so this may be incomplete. Read it again in a moment if something is missing.`;
}
