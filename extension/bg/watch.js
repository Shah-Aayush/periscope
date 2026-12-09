/**
 * bg/watch.js: wait, for minutes, until something changes in the browser.
 *
 * An agent often needs the user to do something themselves (open the
 * verification mail, finish a KYC step) and then carry on. MCP clients give up
 * on a tool call after about a minute (the MCP TypeScript SDK's default request
 * timeout is 60 s), so one long call is not an option. Instead a watch lives
 * here, in the service worker, for as long as the agent asked (forMinutes), and
 * each browser_watch call waits on it for one short slice. A slice that ends
 * with nothing changed says so and gives the watch id; the next call with that
 * id carries on. Nothing is missed between slices: a background tick keeps
 * checking, and what it sees is kept until the agent asks.
 *
 * Every condition is a comparison with the state when the watch was armed (the
 * URL, the newest tab id), so a watch also survives a service worker restart:
 * its definition is saved to session storage and checked again on load.
 *
 * Conditions (any one is enough):
 *   urlChange    the tab's URL differs from when the watch started
 *   urlIncludes  the tab's URL contains this text
 *   text         this text is visible on the page (case-insensitive)
 *   textGone     this text is no longer visible
 *   selector     an element matching this CSS selector is visible
 *   selectorGone no visible element matches it any more
 *   newTab       a new tab opened in the same window (or from this tab)
 *   message      a card on the page asks the user to do something; they click Done
 *
 * The browser side is passed in (env), so the unit tests run it with fakes.
 */

export const SLICE_DEFAULT_S = 45;
export const SLICE_MAX_S = 50; // under the common 60 s client timeout, with room for the round trip
export const LIFE_DEFAULT_MIN = 30;
export const LIFE_MAX_MIN = 240;
const MAX_WATCHES = 20;
const TICK_MS = 1000;

const PAGE_KEYS = ["text", "textGone", "selector", "selectorGone"];
const ALL_KEYS = ["urlChange", "urlIncludes", ...PAGE_KEYS, "newTab", "message"];

export function fmtDuration(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s} s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} min${s % 60 ? ` ${s % 60} s` : ""}`;
  return `${Math.floor(m / 60)} h${m % 60 ? ` ${m % 60} min` : ""}`;
}

/** The conditions in args, cleaned; throws a plain message when there are none. */
export function parseConditions(args) {
  const c = {};
  if (args.urlChange === true) c.urlChange = true;
  for (const k of ["urlIncludes", ...PAGE_KEYS, "message"]) {
    if (typeof args[k] === "string" && args[k].trim()) c[k] = args[k].trim().slice(0, k === "message" ? 500 : 300);
  }
  if (args.newTab === true) c.newTab = true;
  if (!Object.keys(c).length) {
    throw new Error(`Say what to wait for: ${ALL_KEYS.join(", ")} (any one is enough), or pass the id of a watch to keep waiting on it.`);
  }
  return c;
}

export function describeConditions(c) {
  const out = [];
  if (c.urlChange) out.push("the URL to change");
  if (c.urlIncludes) out.push(`the URL to contain "${c.urlIncludes}"`);
  if (c.text) out.push(`"${c.text}" to appear`);
  if (c.textGone) out.push(`"${c.textGone}" to go away`);
  if (c.selector) out.push(`${c.selector} to appear`);
  if (c.selectorGone) out.push(`${c.selectorGone} to go away`);
  if (c.newTab) out.push("a new tab");
  if (c.message) out.push("the user to click Done");
  return out.join(" or ");
}

/**
 * env:
 *   now(), sleep(ms)
 *   getTab(id)          -> { id, url, title, windowId } | null
 *   newestTabId()       -> number
 *   newTabs(w)          -> tabs opened after w.baseline.maxTabId in w's window or from its tab
 *   checkPage(tabId, c) -> { text?, textGone?, selector?, selectorGone? } (each a description, or absent) | null when the page cannot be asked
 *   card.show(tabId, message), card.state(tabId) -> { status, note } | null, card.close(tabId)
 *   every(fn, ms)       run fn every ms until the returned stop function is called (default setInterval)
 *   save(list)          persist watch definitions
 *   onChange(w)         a watch changed state (for activity and the task's status)
 */
export function createWatcher(env) {
  const watches = new Map();
  let nextId = 1;
  let ticking = false;

  const persist = () => { try { env.save?.([...watches.values()].map(({ cardShown, ...w }) => w)); } catch {} };

  function restore(list) {
    for (const w of list ?? []) {
      if (!w?.id || watches.has(w.id)) continue;
      watches.set(w.id, { ...w, cardShown: false });
      nextId = Math.max(nextId, Number(String(w.id).replace(/^w/, "")) + 1 || nextId);
    }
    if (watches.size) startTicking();
  }

  /** Record a URL the tab moved to (from tabs.onUpdated), so a quick A -> B -> A still counts. */
  function sawUrl(tabId, url) {
    for (const w of watches.values()) {
      if (w.tabId !== tabId || w.hit || !url) continue;
      if (w.conds.urlChange && url !== w.baseline.url) w.seenUrl = url;
      if (w.conds.urlIncludes && url.includes(w.conds.urlIncludes)) w.seenUrl = url;
    }
  }

  /** Card answers arrive as messages as soon as the user clicks, so a navigation right after cannot lose them. */
  function cardAnswered(tabId, answer) {
    for (const w of watches.values()) if (w.tabId === tabId && w.conds.message && !w.hit) w.answer = answer;
  }

  async function evaluate(w) {
    if (w.hit) return w.hit;
    const found = [];
    const tab = await env.getTab(w.tabId);
    if (!tab) {
      found.push("the tab was closed");
    } else {
      const c = w.conds;
      const url = tab.url || "";
      if (c.urlChange && (url !== w.baseline.url || w.seenUrl)) found.push(`the URL changed to ${url !== w.baseline.url ? url : w.seenUrl}${tab.title ? ` ("${tab.title}")` : ""}`);
      else if (c.urlIncludes && (url.includes(c.urlIncludes) || w.seenUrl)) found.push(`the URL is now ${url.includes(c.urlIncludes) ? url : w.seenUrl}`);
      if (c.newTab) {
        for (const t of await env.newTabs(w)) found.push(`a new tab opened: [${t.id}] ${t.title ? `"${t.title}" ` : ""}${t.url || t.pendingUrl || ""}`);
      }
      if (PAGE_KEYS.some((k) => c[k])) {
        const r = await env.checkPage(w.tabId, c).catch(() => null);
        if (r) {
          if (r.text) found.push(`"${c.text}" appeared${r.text === true ? "" : ` in ${r.text}`}`);
          if (r.textGone) found.push(`"${c.textGone}" went away`);
          if (r.selector) found.push(`${c.selector} appeared${r.selector === true ? "" : `: ${r.selector}`}`);
          if (r.selectorGone) found.push(`${c.selectorGone} went away`);
        }
      }
      if (c.message) {
        const answer = w.answer ?? (await env.card.state(w.tabId).catch(() => null));
        if (answer?.status === "continue") found.push(`the user clicked Done${answer.note ? `. Their note: "${answer.note}"` : ""}`);
        else if (answer?.status === "cancelled") found.push(`the user clicked Cancel${answer.note ? `. Their note: "${answer.note}"` : ""}`);
        else if (!answer && !found.length) {
          // No card on the page: first time, or the page navigated. Put it (back) up.
          await env.card.show(w.tabId, c.message).then(() => { w.cardShown = true; }).catch(() => {});
        }
      }
    }
    if (!found.length) return null;
    w.hit = { at: env.now(), what: found };
    if (w.conds.message) await env.card.close(w.tabId).catch(() => {});
    persist();
    env.onChange?.(w);
    return w.hit;
  }

  async function tick() {
    const now = env.now();
    for (const w of [...watches.values()]) {
      if (w.hit) {
        // A result nobody came back for is dropped after a while.
        if (now - w.hit.at > 10 * 60000) { watches.delete(w.id); persist(); }
        continue;
      }
      if (now >= w.expiresAt) { await end(w, "expired"); continue; }
      await evaluate(w).catch(() => {});
    }
  }

  // The background tick runs only while there are watches. env.every(fn, ms)
  // returns a stop function (setInterval in the service worker; tests drive tick() themselves).
  const every = env.every ?? ((fn, ms) => { const h = setInterval(fn, ms); return () => clearInterval(h); });
  let stopTicking = null;
  let busy = false;
  function startTicking() {
    if (ticking) return;
    ticking = true;
    stopTicking = every(async () => {
      if (busy) return;
      busy = true;
      try { await tick(); } catch {} finally { busy = false; }
      if (!watches.size) { stopTicking?.(); ticking = false; }
    }, TICK_MS);
  }

  async function end(w, why) {
    watches.delete(w.id);
    if (w.conds.message) await env.card.close(w.tabId).catch(() => {});
    persist();
    env.onChange?.({ ...w, ended: why });
  }

  /** Start a watch on tab for owner. Returns the watch. */
  async function arm(args, owner, tab) {
    const conds = parseConditions(args);
    const lifeMin = Math.min(LIFE_MAX_MIN, Math.max(1, Number(args.forMinutes) || LIFE_DEFAULT_MIN));
    // Too many: drop the oldest ones of this owner first.
    if (watches.size >= MAX_WATCHES) {
      const oldest = [...watches.values()].sort((a, b) => a.createdAt - b.createdAt)[0];
      await end(oldest, "replaced");
    }
    const w = {
      id: `w${nextId++}`, owner, tabId: tab.id, conds,
      baseline: { url: tab.url || "", maxTabId: await env.newestTabId(), windowId: tab.windowId },
      createdAt: env.now(), expiresAt: env.now() + lifeMin * 60000, hit: null,
    };
    watches.set(w.id, w);
    persist();
    env.onChange?.(w);
    startTicking();
    return w;
  }

  function find(id, owner) {
    const w = watches.get(String(id));
    if (!w || (w.owner ?? null) !== (owner ?? null)) return null;
    return w;
  }

  /**
   * Wait on a watch for one slice. Returns { status: "changed" | "waiting" | "expired", text }.
   */
  async function wait(w, sliceMs) {
    const until = Math.min(env.now() + sliceMs, w.expiresAt);
    for (;;) {
      const hit = await evaluate(w);
      if (hit) {
        watches.delete(w.id);
        persist();
        return { status: "changed", text: `Changed after ${fmtDuration(hit.at - w.createdAt)}: ${hit.what.join("; ")}.` };
      }
      if (env.now() >= w.expiresAt) {
        await end(w, "expired");
        return { status: "expired", text: `Watch ${w.id} ended after ${fmtDuration(w.expiresAt - w.createdAt)} without a change (it was waiting for ${describeConditions(w.conds)}). Arm a new one if you still need to wait.` };
      }
      if (env.now() >= until) {
        return {
          status: "waiting",
          text: `Still waiting for ${describeConditions(w.conds)} (watch ${w.id}, ${fmtDuration(env.now() - w.createdAt)} so far, ends in ${fmtDuration(w.expiresAt - env.now())}). Nothing has changed yet. Call browser_watch with {"id":"${w.id}"} to keep waiting.`,
        };
      }
      await env.sleep(Math.min(TICK_MS, until - env.now()));
    }
  }

  async function cancel(w) { await end(w, "cancelled"); }

  return { arm, wait, cancel, find, restore, sawUrl, cardAnswered, tick, list: () => [...watches.values()] };
}
