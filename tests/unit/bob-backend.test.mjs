// Bob Shell 2.x backend: invocation and stream-json parsing.
import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const require = createRequire(import.meta.url);
const bob = require(path.join(REPO, "native-host", "backends", "bob.js"));
const { versionAtLeast, parseShellEnv } = require(path.join(REPO, "native-host", "chat.js"));

function feed(lines) {
  let text = "";
  let error = null;
  const p = bob.parser((t) => { text += t; }, (e) => { error = e; });
  for (const l of lines) p.line(JSON.stringify(l));
  return { text, error };
}

test("invocation uses the Bob Shell 2 headless command, prompt on stdin", () => {
  const { args, stdin } = bob.invocation("PROMPT");
  assert.deepEqual(args.slice(0, 3), ["run", "-f", "stream-json"]);
  assert.equal(stdin, "PROMPT");
  for (const removed of ["-o", "--chat-mode", "--approval-mode", "--hide-intermediary-output", "-p"]) {
    assert.ok(!args.includes(removed), `${removed} does not exist in Bob Shell 2`);
  }
});

test("headless runs are pinned to ask mode with risky tool groups off", () => {
  const { args } = bob.invocation("PROMPT");
  assert.equal(args[args.indexOf("--mode") + 1], "ask");
  assert.ok(args.includes("--disable-mcp"));
  assert.ok(args.includes("--disable-subagents"));
  const groups = args[args.indexOf("--disable-tool-groups") + 1].split(",");
  for (const g of ["edit", "execute", "browser", "artifact", "subtask", "subagent", "mode", "todo"]) {
    assert.ok(groups.includes(g), `${g} is disabled`);
  }
  assert.ok(!args.includes("PROMPT"), "page text never goes on the command line");
});

test("drops Bob 2 reasoning chunks", () => {
  const r = feed([
    { type: "message", role: "assistant", content: "The user wants a summary", isReasoning: true },
    { type: "message", role: "assistant", content: "It is ", delta: true },
    { type: "message", role: "assistant", content: "Still thinking", isReasoning: true, delta: true },
    { type: "message", role: "assistant", content: "a demo.", delta: true },
    { type: "result", status: "success" },
  ]);
  assert.equal(r.text, "It is a demo.");
});

test("streams assistant message content, skipping the echoed prompt and thinking", () => {
  const r = feed([
    { type: "message", role: "user", content: "What is this page?" },
    { type: "message", role: "assistant", content: "<thinking>let me look", delta: true },
    { type: "message", role: "assistant", content: " closer</thinking>", delta: true },
    { type: "message", role: "assistant", content: "It is ", delta: true },
    { type: "message", role: "assistant", content: "a demo.", delta: true },
    { type: "result", status: "success" },
  ]);
  assert.equal(r.text, "It is a demo.");
  assert.equal(r.error, null);
});

test("uses the attempt_completion result when nothing was streamed", () => {
  const r = feed([
    { type: "message", role: "user", content: "q" },
    { type: "tool_use", tool_id: "t1", tool_name: "attempt_completion", parameters: {} },
    { type: "tool_result", tool_id: "t1", status: "success", output: "Final answer." },
    { type: "result", status: "success" },
  ]);
  assert.equal(r.text, "Final answer.");
});

test("uses the final result event when it is the only place the answer is", () => {
  assert.equal(feed([{ type: "result", subtype: "success", result: "Only here." }]).text, "Only here.");
});

test("reports error results", () => {
  assert.match(feed([{ type: "result", status: "error", error: "Invalid or expired API key" }]).error, /expired/);
  assert.match(feed([{ type: "error", message: "boom" }]).error, /boom/);
});

test("a missing or expired API key is recognised and explained", () => {
  assert.ok(bob.authError.test("Error: Request Failed. Invalid or expired API key."));
  assert.ok(bob.authError.test("Error: Bob API key is required. Set BOB_API_KEY environment variable."));
  assert.deepEqual(bob.requiredEnv, ["BOB_API_KEY"]);
  assert.match(bob.authHelp, /BOB_API_KEY/);
});

test("the login shell environment is read between markers, without shell noise", () => {
  const out = `zsh: no job control\n__m__${JSON.stringify({ BOB_API_KEY: "k", PATH: "/a:/b", PWD: "/x", SHLVL: "2" })}__m__\n`;
  assert.deepEqual(parseShellEnv(out, "__m__"), { BOB_API_KEY: "k", PATH: "/a:/b" });
  assert.deepEqual(parseShellEnv("the profile printed nothing useful", "__m__"), {});
  assert.deepEqual(parseShellEnv("__m__{broken__m__", "__m__"), {});
});

test("version check refuses Bob Shell 1.x", () => {
  assert.equal(bob.minVersion, "2.0.0");
  assert.equal(versionAtLeast("2.0.5", bob.minVersion), true);
  assert.equal(versionAtLeast("2.0.5\ncommit: 2dc180906", bob.minVersion), true);
  assert.equal(versionAtLeast("1.0.0", bob.minVersion), false);
});
