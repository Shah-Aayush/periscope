// Frames (extension/bg/frames.js): frame refs, where each frame sits, focus across frames, putting outlines together.
import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const F = await import(pathToFileURL(path.join(REPO, "extension", "bg", "frames.js")));

// A top page with a console frame (tag A) holding a terminal frame (tag B), and a hidden frame (tag C).
function page({ topActive = null, consoleActive = null, termActive = null } = {}) {
  return [
    { frameId: 0, documentId: "D0", name: "", info: { tag: null, active: topActive, children: [
      { tag: "A", x: 10, y: 100, width: 600, height: 400, visible: true },
      { tag: "C", x: 0, y: 0, width: 0, height: 0, visible: false },
    ] } },
    { frameId: 7, documentId: "D7", name: "f1", info: { tag: "A", active: consoleActive, children: [{ tag: "B", x: 20, y: 30, width: 300, height: 200, visible: true }] } },
    { frameId: 9, documentId: "D9", name: "f2", info: { tag: "B", active: termActive, children: [] } },
    { frameId: 4, documentId: "D4", name: "f3", info: { tag: "C", active: null, children: [] } },
  ];
}

test("refs name their frame, and anything else is not a ref", () => {
  assert.deepEqual(F.parseRef("e12"), { frame: null, ref: "e12" });
  assert.deepEqual(F.parseRef("f3:e12"), { frame: "f3", ref: "e12" });
  assert.deepEqual(F.parseRef("ref=f3:e12"), { frame: "f3", ref: "e12" });
  for (const bad of ["", "12", "f3", "f3:", "x:e1", "e1 e2", "#id", null]) assert.equal(F.parseRef(bad), null, String(bad));
});

test("a frame's name belongs to one document: a reloaded frame gets a new one, never an old one back", () => {
  const names = F.createFrameNames();
  assert.equal(names.nameOf(5, "docA"), "f1");
  assert.equal(names.nameOf(5, "docB"), "f2");
  assert.equal(names.nameOf(5, "docA"), "f1", "stable for the same document");
  assert.equal(names.nameOf(6, "docZ"), "f1", "per tab");
  assert.equal(names.documentOf(5, "f2"), "docB");
  assert.equal(names.count(5), 2);
  names.prune(5, ["docB", "docC"]);
  assert.equal(names.documentOf(5, "f1"), null, "a document that is gone has no name");
  assert.equal(names.nameOf(5, "docC"), "f3", "names are not reused");
  // The state is plain data, so it survives a service worker restart.
  const again = F.createFrameNames(JSON.parse(JSON.stringify(names.state())));
  assert.equal(again.documentOf(5, "f3"), "docC");
  assert.equal(again.nameOf(5, "docD"), "f4");
  again.dropTab(5);
  assert.equal(again.documentOf(5, "f3"), null);
});

test("frames are placed in the top page's viewport, nested ones included", () => {
  const placed = F.placeFrames(page());
  assert.deepEqual(placed.get("D0").offset, { x: 0, y: 0 });
  assert.deepEqual(placed.get("D7").offset, { x: 10, y: 100 });
  assert.deepEqual(placed.get("D9").offset, { x: 30, y: 130 }, "a frame in a frame adds both offsets");
  assert.deepEqual(placed.get("D9").chain.map((c) => c.tag), [null, "A", "B"]);
  assert.equal(placed.get("D4").visible, false, "a display:none frame is placed but not visible");
});

test("a frame no parent claims is not placed, and a loop of claims does not hang", () => {
  const frames = page();
  frames[2].info.tag = "unknown";
  assert.equal(F.placeFrames(frames).has("D9"), false);
  const loop = [
    { frameId: 0, documentId: "T", info: { tag: null, children: [] } },
    { frameId: 1, documentId: "X", info: { tag: "x", children: [{ tag: "y", x: 0, y: 0, width: 1, height: 1, visible: true }] } },
    { frameId: 2, documentId: "Y", info: { tag: "y", children: [{ tag: "x", x: 0, y: 0, width: 1, height: 1, visible: true }] } },
  ];
  const placed = F.placeFrames(loop);
  assert.equal(placed.size, 1);
});

test("the frame map tells each frame which children are read on their own, and which are blocked", () => {
  const frames = page();
  const map = F.frameMap(frames, F.placeFrames(frames), (f) => f.frameId === 9);
  assert.deepEqual(map, { A: "f1", B: "blocked", C: "f3" });
});

test("a frame inside a blocked frame is blocked too, even with no site of its own", () => {
  const frames = page();
  frames[1].info.url = "https://pay.blocked.test/checkout";
  frames[2].info.url = "about:srcdoc";
  frames[3].info.url = "https://ok.test/";
  F.markBlocked(frames, F.placeFrames(frames), (u) => u.includes("blocked.test"));
  assert.deepEqual(frames.map((f) => f.blocked), [false, true, true, false]);
});

test("page text cannot pass for a frame marker", () => {
  const outputs = new Map([["f1", "- secret frame content"]]);
  assert.equal(F.stitchOutline('- text: look \u0000f1\u0000 here', outputs), '- text: look \u0000f1\u0000 here');
  assert.equal(F.stitchText("Before \u0000f1\u0000 after", outputs), "Before \u0000f1\u0000 after");
});

test("keyboard focus is followed through frames to the element that has it", () => {
  const term = { label: 'textbox "Terminal input"', ref: "e2", editable: true };
  const f = F.focusedElement(page({ topActive: { frame: "A" }, consoleActive: { frame: "B" }, termActive: term }));
  assert.equal(f.frame.name, "f2");
  assert.equal(f.active, term);
  const none = F.focusedElement(page());
  assert.equal(none.frame.frameId, 0);
  assert.equal(none.active, null, "nothing has focus");
  const lost = F.focusedElement(page({ topActive: { frame: "Z" } }));
  assert.equal(lost.unknown, true, "focus inside a frame Periscope cannot read");
});

test("outlines: each frame's outline goes under its iframe line, indented, nested frames too", () => {
  const top = ['- heading "Console"', '- iframe "Main" [frame=f1]', "\u0000f1\u0000  ", "- text: footer"].join("\n");
  const outputs = new Map([
    ["f1", ['- button "Launch" [ref=f1:e1]', '- iframe "Shell" [frame=f2]', "\u0000f2\u0000  "].join("\n")],
    ["f2", "- textbox \"Terminal input\" [ref=f2:e1]"],
  ]);
  assert.equal(F.stitchOutline(top, outputs), [
    '- heading "Console"',
    '- iframe "Main" [frame=f1]',
    '  - button "Launch" [ref=f1:e1]',
    '  - iframe "Shell" [frame=f2]',
    '    - textbox "Terminal input" [ref=f2:e1]',
    "- text: footer",
  ].join("\n"));
  assert.match(F.stitchOutline("\u0000f9\u0000  ", new Map()), /^ {2}- \(this frame could not be read\)$/);
});

test("text: a frame's text is set off where its iframe is", () => {
  const out = F.stitchText("# Page\n\n\u0000f1\u0000\n\nAfter", new Map([["f1", "## Key pairs\n\nNo key pair imported."]]), (n) => `Frame ${n} "Key pairs"`);
  assert.equal(out, '# Page\n\n[Frame f1 "Key pairs"]\n\n## Key pairs\n\nNo key pair imported.\n\n[End of frame f1]\n\nAfter');
  assert.equal(F.stitchText("\u0000f2\u0000", new Map()), "[Frame f2: could not be read]");
});

test("markers never reach the agent, even cut in half", () => {
  assert.equal(F.stripMarkers("a\u0000f1\u0000  b\u0000f2"), "ab");
  assert.equal(F.clampLines("one\ntwo\nthree", 9, "(cut)"), "one\ntwo\n(cut)");
  assert.equal(F.clampLines("short", 100, "(cut)"), "short");
});
