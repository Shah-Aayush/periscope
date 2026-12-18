/**
 * bg/frames.js: the frame tree of a tab, as the tools see it.
 *
 * The page runtime (content-agent.js) runs in every frame, cross-origin ones
 * included. Each frame reports its own tag (given by its parent frame), the
 * tags and boxes of its child frames, and what has focus in it (frameInfo).
 * From those reports this module works out, with no Chrome APIs so it can be
 * tested on its own:
 *   - which frame is the child of which, and where each frame sits in the top
 *     page's viewport (to turn a point inside a frame into a click position)
 *   - which element has focus across frames (for typing without a ref)
 *   - how to put the frames' outlines and text together into one result
 *
 * Refs inside a frame carry the frame's name: "f3:e12". The top page's refs
 * have none ("e12"), as before. A name belongs to one document of one frame,
 * so a ref taken before an iframe navigated fails clearly instead of
 * pointing at an element of the new document.
 */

/** "f3:e12" -> { frame: "f3", ref: "e12" }; "e12" -> { frame: null, ref: "e12" }; null if malformed. */
export function parseRef(ref) {
  const m = /^(?:ref=)?(?:(f\d+):)?(e\d+)$/.exec(String(ref ?? "").trim());
  return m ? { frame: m[1] ?? null, ref: m[2] } : null;
}

/**
 * Names for frame documents: "f1", "f2"... per tab, in the order they were
 * first seen. The top frame has none. state is a plain object so it can be
 * saved (chrome.storage.session) and survive a service worker restart.
 */
export function createFrameNames(state = {}) {
  const tabs = state; // { [tabId]: { next, docs: { [documentId]: "f3" } } }
  return {
    nameOf(tabId, documentId) {
      const t = (tabs[tabId] ??= { next: 1, docs: {} });
      return (t.docs[documentId] ??= `f${t.next++}`);
    },
    documentOf(tabId, name) {
      const docs = tabs[tabId]?.docs ?? {};
      for (const [doc, n] of Object.entries(docs)) if (n === name) return doc;
      return null;
    },
    count: (tabId) => Object.keys(tabs[tabId]?.docs ?? {}).length,
    /** Forget documents that are gone, keeping the counter (names are never reused). */
    prune(tabId, liveDocumentIds) {
      const t = tabs[tabId];
      if (!t) return;
      const live = new Set(liveDocumentIds);
      for (const doc of Object.keys(t.docs)) if (!live.has(doc)) delete t.docs[doc];
    },
    dropTab(tabId) { delete tabs[tabId]; },
    state: () => tabs,
  };
}

/**
 * Place every frame. frames: [{ frameId, documentId, name, info }] where info
 * is the frame's frameInfo() ({ tag, children: [{ tag, x, y, width, height, visible }], active }).
 * Returns a Map documentId -> { frame, parent, offset: {x, y}, box, visible, chain }
 * for the top frame and every frame whose parent is known; chain lists the
 * frames from the top down to this one, with the tag each parent knows it by.
 */
export function placeFrames(frames) {
  const top = frames.find((f) => f.frameId === 0);
  const owner = new Map(); // child tag -> { parent frame, box }
  for (const f of frames) for (const c of f.info?.children ?? []) owner.set(c.tag, { parent: f, box: c });
  const placed = new Map();
  if (top) placed.set(top.documentId, { frame: top, parent: null, offset: { x: 0, y: 0 }, box: null, visible: true, chain: [{ frame: top, tag: null }] });
  const place = (f, seen = new Set()) => {
    if (placed.has(f.documentId)) return placed.get(f.documentId);
    if (seen.has(f.documentId) || !f.info?.tag) return null;
    seen.add(f.documentId);
    const link = owner.get(f.info.tag);
    if (!link || link.parent === f) return null;
    const up = place(link.parent, seen);
    if (!up) return null;
    const p = {
      frame: f, parent: link.parent, box: link.box,
      offset: { x: up.offset.x + link.box.x, y: up.offset.y + link.box.y },
      visible: up.visible && link.box.visible !== false,
      chain: [...up.chain, { frame: f, tag: f.info.tag }],
    };
    placed.set(f.documentId, p);
    return p;
  };
  for (const f of frames) place(f);
  return placed;
}

/**
 * Mark frames the user blocked: a frame on a blocked site, and every frame
 * inside one (an about:blank or srcdoc frame has no site of its own, but it
 * is the blocked site's content). blockedUrl(url) says whether a URL's site
 * is blocked. Sets f.blocked on each frame and returns frames.
 */
export function markBlocked(frames, placed, blockedUrl) {
  for (const f of frames) {
    const p = placed.get(f.documentId);
    const chain = p ? p.chain.map((c) => c.frame) : [f];
    f.blocked = f.frameId !== 0 && chain.some((x) => x.frameId !== 0 && blockedUrl(x.info?.url ?? ""));
  }
  return frames;
}

/**
 * Which child frames each frame should leave to the service worker, as the
 * page runtime expects it: { tag: name | "blocked" }. Only frames that can be
 * read (they answered) are listed; blocked ones are listed as "blocked".
 */
export function frameMap(frames, placed, isBlocked = () => false) {
  const map = {};
  for (const f of frames) {
    if (f.frameId === 0 || !f.info?.tag || !placed.has(f.documentId)) continue;
    map[f.info.tag] = isBlocked(f) ? "blocked" : f.name;
  }
  return map;
}

/**
 * Where keyboard input goes: follow each frame's focused <iframe> down to the
 * frame whose focus is on an element. Returns { frame, active } (active null
 * when nothing has focus there), or { unknown: true, frame } when focus is in
 * a frame Periscope cannot read.
 */
export function focusedElement(frames) {
  const byTag = new Map(frames.filter((f) => f.info?.tag).map((f) => [f.info.tag, f]));
  let f = frames.find((x) => x.frameId === 0);
  for (let depth = 0; f && depth < 20; depth++) {
    const a = f.info?.active;
    if (!a?.frame) return { frame: f, active: a ?? null };
    const child = byTag.get(a.frame);
    if (!child) return { unknown: true, frame: f };
    f = child;
  }
  return { frame: f ?? null, active: null };
}

// A marker is a whole line (outline) or a whole paragraph (text), never part of one.
const MARKER = /^\u0000(f\d+)\u0000( *)$/;

/**
 * Put child frames' outlines in place. Each frame's outline marks where a
 * child frame goes with a line "\0f3\0<indent>". outputs: Map name -> text
 * (missing: the frame could not be read). Nested frames are expanded too.
 */
export function stitchOutline(text, outputs, seen = new Set()) {
  const out = [];
  for (const line of String(text).split("\n")) {
    const m = MARKER.exec(line);
    if (!m) { out.push(line); continue; }
    const [, name, indent] = m;
    const child = outputs.get(name);
    if (child == null || seen.has(name)) { out.push(`${indent}- (this frame could not be read)`); continue; }
    const inner = stitchOutline(child, outputs, new Set([...seen, name]));
    for (const l of inner.split("\n")) if (l.trim()) out.push(indent + l);
  }
  return out.join("\n");
}

/**
 * Put child frames' text in place (browser_get_text). A marker is a paragraph
 * of its own; describe(name) gives the frame's heading line.
 */
export function stitchText(text, outputs, describe = (n) => `Frame ${n}`, seen = new Set()) {
  return String(text).split("\n\n").map((para) => {
    const m = MARKER.exec(para);
    if (!m) return para;
    const name = m[1];
    const child = outputs.get(name);
    if (child == null || seen.has(name)) return `[${describe(name)}: could not be read]`;
    const inner = stitchText(child, outputs, describe, new Set([...seen, name])).trim();
    return inner ? `[${describe(name)}]\n\n${inner}\n\n[End of frame ${name}]` : `[${describe(name)}: empty]`;
  }).join("\n\n");
}

/** Leftover markers (cut by truncation) must never reach the agent. */
export function stripMarkers(text) {
  return String(text).replace(/\u0000(f\d+)?\u0000? */g, "");
}

/** Cut an outline to maxChars on a line boundary. */
export function clampLines(text, maxChars, note) {
  if (text.length <= maxChars) return text;
  const cut = text.slice(0, maxChars);
  const nl = cut.lastIndexOf("\n");
  return `${nl > 0 ? cut.slice(0, nl) : cut}\n${note}`;
}
