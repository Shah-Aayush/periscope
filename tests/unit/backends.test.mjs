// Chat backend parsers, fed the output shapes their CLIs document.
import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createRequire } from "node:module";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const require = createRequire(import.meta.url);
const backend = (id) => require(path.join(REPO, "native-host", "backends", `${id}.js`));

function feed(b, lines) {
  let text = "";
  let error = null;
  const p = b.parser((t) => { text += t; }, (e) => { error = e; });
  for (const l of lines) p.line(typeof l === "string" ? l : JSON.stringify(l));
  p.end?.();
  return { text, error };
}

test("claude: streams text_delta events and ignores the duplicate final result", () => {
  const r = feed(backend("claude"), [
    { type: "system", subtype: "init" },
    { type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "Hel" } } },
    { type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "lo" } } },
    { type: "result", subtype: "success", is_error: false, result: "Hello" },
  ]);
  assert.equal(r.text, "Hello");
});

test("claude: falls back to the final result when nothing streamed, and reports errors", () => {
  assert.equal(feed(backend("claude"), [{ type: "result", is_error: false, result: "Only final" }]).text, "Only final");
  assert.match(feed(backend("claude"), [{ type: "result", is_error: true, subtype: "error_max_turns", result: "" }]).error, /max_turns/);
});

test("claude: the prompt goes in argv and limits the run to one turn", () => {
  const { args } = backend("claude").invocation("PROMPT");
  assert.ok(args.includes("PROMPT") && args.includes("--max-turns"));
});

test("codex: agent_message items, including the older assistant_message shape", () => {
  const r = feed(backend("codex"), [
    { type: "thread.started" },
    { type: "item.completed", item: { type: "reasoning", text: "thinking" } },
    { type: "item.completed", item: { type: "agent_message", text: "Answer one. " } },
    { type: "item.completed", item: { item_type: "assistant_message", text: "Answer two." } },
    { type: "turn.completed" },
  ]);
  assert.equal(r.text, "Answer one. Answer two.");
  assert.match(feed(backend("codex"), [{ type: "turn.failed", error: { message: "boom" } }]).error, /boom/);
});

test("gemini: single JSON object, even with a banner line before it", () => {
  const r = feed(backend("gemini"), ["Loaded cached credentials.", '{"response": "Hi there", "stats": {}}']);
  assert.equal(r.text, "Hi there");
  assert.match(feed(backend("gemini"), ['{"error": {"message": "quota"}}']).error, /quota/);
});

test("plain-text backends stream stdout as is", () => {
  for (const id of ["llm", "ollama"]) {
    const b = backend(id);
    assert.equal(b.plainText, true);
    assert.equal(b.invocation("hi", { model: "m" }).stdin, "hi");
  }
  assert.deepEqual(backend("ollama").invocation("x", { model: "llama3.2" }).args.slice(0, 2), ["run", "llama3.2"]);
});

test("runChat refuses to put a prompt through cmd.exe", { skip: process.platform !== "win32" }, () => {
  const { runChat } = require(path.join(REPO, "native-host", "chat.js"));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pc-"));
  const shim = path.join(dir, "claude.cmd");
  fs.writeFileSync(shim, "@echo off\r\necho should-not-run\r\n");
  let err = null;
  const child = runChat({ backend: backend("claude"), path: shim }, "hello & calc", { onChunk() {}, onDone() {}, onError(e) { err = e; } });
  assert.equal(child, null);
  assert.match(err, /cannot safely receive a prompt/);
});
