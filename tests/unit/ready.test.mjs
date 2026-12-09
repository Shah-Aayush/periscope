// Page readiness (extension/bg/ready.js): reads wait for a settled page, with a cap.
import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const { waitForReady, countPending, readinessNote } = await import(pathToFileURL(path.join(REPO, "extension", "bg", "ready.js")));

/** A fake clock and a scripted page: page(t) gives the page's state at time t. */
function harness(page, pendingAt = () => 0) {
  let t = 0;
  let probes = 0;
  return {
    get probes() { return probes; },
    opts: {
      now: () => t,
      sleep: async (ms) => { t += ms; },
      probe: async () => { probes++; return page(t); },
      pending: () => pendingAt(t),
    },
  };
}

test("an idle page answers on the first poll, with no sleep", async () => {
  const h = harness(() => ({ readyState: "complete", sinceMutationMs: 60000, elements: 120 }));
  const r = await waitForReady(h.opts);
  assert.equal(r.ready, true);
  assert.equal(r.waitedMs, 0);
  assert.equal(h.probes, 1);
  assert.equal(readinessNote(r), "");
});

test("a single-page app's shell waits for its fetch and the content it renders", async () => {
  // The shell is there at once; the API answers at 1200 ms; content renders at 1250 ms.
  const lastChange = (t) => (t < 1250 ? Math.min(t, 50) : 1250);
  const h = harness(
    (t) => ({ readyState: "complete", sinceMutationMs: t - lastChange(t), elements: t < 1250 ? 4 : 300 }),
    (t) => (t < 1200 ? 1 : 0),
  );
  const r = await waitForReady(h.opts);
  assert.equal(r.ready, true);
  assert.ok(r.waitedMs >= 1750 && r.waitedMs < 1900, `waited ${r.waitedMs}`);
  assert.equal(r.elements, 300);
});

test("a page that is done loading but keeps changing (a ticker) is read after 1.5 s, not at the cap", async () => {
  const h = harness((t) => ({ readyState: "complete", sinceMutationMs: t % 100, elements: 37 }));
  const r = await waitForReady({ ...h.opts, capMs: 5000 });
  assert.equal(r.ready, true);
  assert.equal(r.changing, true);
  assert.ok(r.waitedMs >= 1500 && r.waitedMs < 1700, `waited ${r.waitedMs}`);
  assert.equal(readinessNote(r), "");
});

test("a page still parsing and changing is read at the cap, and the note says so plainly", async () => {
  const h = harness((t) => ({ readyState: "loading", sinceMutationMs: t % 100, elements: 37 }));
  const r = await waitForReady({ ...h.opts, capMs: 3000 });
  assert.equal(r.ready, false);
  assert.ok(r.waitedMs >= 3000 && r.waitedMs < 3200);
  const note = readinessNote(r);
  assert.match(note, /still loading after 3 s \(37 elements so far\)/);
});

test("a request that never returns gives 'still loading' with the count", async () => {
  const h = harness(() => ({ readyState: "complete", sinceMutationMs: 9000, elements: 3 }), () => 2);
  const r = await waitForReady({ ...h.opts, capMs: 2000 });
  assert.equal(r.ready, false);
  assert.match(readinessNote(r), /still loading after 2 s \(3 elements so far, 2 requests still open\)/);
});

test("a page still parsing is not ready even when quiet", async () => {
  const h = harness((t) => ({ readyState: t < 400 ? "loading" : "interactive", sinceMutationMs: 5000, elements: 10 }));
  const r = await waitForReady(h.opts);
  assert.equal(r.ready, true);
  assert.ok(r.waitedMs >= 400);
});

test("an open JavaScript dialog ends the wait at once", async () => {
  const h = harness(() => ({ blocked: true }));
  const r = await waitForReady(h.opts);
  assert.equal(r.ready, true);
  assert.equal(r.blocked, true);
  assert.equal(r.waitedMs, 0);
});

test("a page that cannot be asked (navigating) is retried until the cap", async () => {
  const h = harness((t) => (t < 600 ? null : { readyState: "complete", sinceMutationMs: 800, elements: 9 }));
  const r = await waitForReady(h.opts);
  assert.equal(r.ready, true);
  assert.ok(r.waitedMs >= 600);
});

test("only recent content requests count as pending", () => {
  const now = 100000;
  const entries = [
    { type: "xmlhttprequest", ts: now - 300 }, // counts
    { type: "script", ts: now - 50 }, // counts
    { type: "image", ts: now - 10 }, // images do not change the DOM
    { type: "websocket", ts: now - 10 }, // long-lived by nature
    { type: "xmlhttprequest", ts: now - 60000 }, // long poll or stream
  ];
  assert.equal(countPending(entries, now), 2);
  assert.equal(countPending([], now), 0);
  assert.equal(countPending(undefined, now), 0);
});
