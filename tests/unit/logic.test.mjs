// Pure logic shared by the extension: redaction, Markdown safety, agent parsing.
import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
await import(pathToFileURL(path.join(REPO, "extension", "security.js")));
const { renderMarkdown } = await import(pathToFileURL(path.join(REPO, "extension", "panel", "markdown.js")));
const Sec = globalThis.PeriscopeSecurity;

test("redaction removes common secret shapes", () => {
  const cases = [
    "Authorization: Bearer abcdefghijklmnopqrstuvwxyz012345",
    "token ghp_abcdefghijklmnopqrstuvwxyz0123456789",
    "key sk-live-abcdefghijklmnopqrstuvwx",
    "jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJqYW5lIn0.c2lnbmF0dXJlc2lnbmF0dXJl",
    "aws AKIAABCDEFGHIJKLMNOP",
    '{"password":"hunter2hunter2"}',
  ];
  for (const c of cases) assert.match(Sec.redactString(c), /\[REDACTED\]/, c);
  assert.equal(Sec.redactString("nothing secret here"), "nothing secret here");
});

test("header redaction always hides credentials", () => {
  const h = Sec.redactHeaders({ Authorization: "x", Cookie: "a=b", "Content-Type": "application/json" });
  assert.equal(h.Authorization, "[REDACTED]");
  assert.equal(h.Cookie, "[REDACTED]");
  assert.equal(h["Content-Type"], "application/json");
});

test("markdown escapes HTML and only links http(s)", () => {
  const html = renderMarkdown('<img src=x onerror=alert(1)> [x](javascript:alert(1)) [ok](https://example.com) **b**');
  assert.ok(!html.includes("<img"), html);
  assert.ok(!html.includes('href="javascript'), html);
  assert.ok(html.includes('href="https://example.com"'));
  assert.ok(html.includes("<strong>b</strong>"));
});

test("markdown renders code, lists and tables", () => {
  const html = renderMarkdown("```js\nconst a = '<b>';\n```\n- one\n- two\n\n| a | b |\n| --- | --- |\n| 1 | 2 |");
  assert.ok(html.includes("&lt;b&gt;"));
  assert.ok(html.includes("<ul><li>one</li><li>two</li></ul>"));
  assert.ok(html.includes("<th>a</th>") && html.includes("<td>2</td>"));
});

test("agent accepts JSON wrapped in prose or code fences", async () => {
  // agent.js is an ES module with no browser dependencies at import time.
  const mod = await import(pathToFileURL(path.join(REPO, "extension", "panel", "agent.js")));
  assert.ok(mod.runAgent);
  const events = [];
  const replies = [
    'Sure! ```json\n{"thought":"type","tool":"browser_type","args":{"ref":"e1","text":"hi { there }"}}\n```',
    'Done: {"thought":"ok","done":"All set."}',
  ];
  let n = 0;
  const res = await mod.runAgent({
    task: "t",
    signal: new AbortController().signal,
    callTool: async (name) => ({ content: [{ type: "text", text: name === "browser_snapshot" ? "- textbox [ref=e1]" : "Typed." }] }),
    askChat: async () => replies[n++],
    onEvent: (e) => events.push(e.kind),
    confirm: async () => true,
    confirmActions: false,
  });
  assert.equal(res.done, "All set.");
  assert.ok(events.includes("act") && events.includes("result"));
});

test("agent stops when a confirmation is declined", async () => {
  const mod = await import(pathToFileURL(path.join(REPO, "extension", "panel", "agent.js")));
  let called = false;
  const res = await mod.runAgent({
    task: "t",
    signal: new AbortController().signal,
    callTool: async (name) => { if (name === "browser_click") called = true; return { content: [{ type: "text", text: "" }] }; },
    askChat: async () => '{"tool":"browser_click","args":{"ref":"e2"}}',
    onEvent: () => {},
    confirm: async () => false,
    confirmActions: true,
  });
  assert.equal(res.stopped, true);
  assert.equal(called, false);
});

test("steering: a message sent mid-task reaches the next step, and a decision made without it is not acted on", async () => {
  const mod = await import(pathToFileURL(path.join(REPO, "extension", "panel", "agent.js")));
  const prompts = [];
  const clicks = [];
  const inbox = [];
  const res = await mod.runAgent({
    task: "Create a ticket for Ada",
    signal: new AbortController().signal,
    callTool: async (name, args) => { if (name === "browser_click") clicks.push(args.ref); return { content: [{ type: "text", text: name === "browser_snapshot" ? "- button \"Save\" [ref=e1]" : "ok" }] }; },
    askChat: async (prompt) => {
      prompts.push(prompt);
      // The user steers while the model decides its first step.
      if (prompts.length === 1) { inbox.push("Use Grace, not Ada"); return '{"thought":"save","tool":"browser_click","args":{"ref":"e1"}}'; }
      return '{"thought":"switched","done":"Done for Grace."}';
    },
    takeSteer: () => inbox.splice(0),
    onEvent: () => {},
    confirm: async () => true,
    confirmActions: false,
  });
  assert.equal(res.done, "Done for Grace.");
  assert.deepEqual(clicks, [], "the click decided before the update must not run");
  assert.ok(!prompts[0].includes("USER UPDATES (sent"));
  assert.match(prompts[1], /USER UPDATES \(sent[\s\S]*- Use Grace, not Ada/);
});

test("agent stops when the same action keeps giving the same result", async () => {
  const mod = await import(pathToFileURL(path.join(REPO, "extension", "panel", "agent.js")));
  let clicks = 0;
  const res = await mod.runAgent({
    task: "Open the course",
    signal: new AbortController().signal,
    callTool: async (name) => {
      if (name === "browser_click") clicks++;
      return { content: [{ type: "text", text: name === "browser_snapshot" ? "- link \"Go to activity\" [ref=e7]" : "Clicked link \"Go to activity\"." }] };
    },
    askChat: async () => '{"thought":"open it","tool":"browser_click","args":{"ref":"e7"}}',
    onEvent: () => {},
    confirm: async () => true,
    confirmActions: false,
  });
  assert.match(res.error ?? "", /same thing 4 times/);
  assert.equal(clicks, 4);
});

test("a follow-up Act task sees the earlier conversation", async () => {
  const mod = await import(pathToFileURL(path.join(REPO, "extension", "panel", "agent.js")));
  const prompts = [];
  const run = (context) => mod.runAgent({
    task: "yes, view the details",
    context,
    signal: new AbortController().signal,
    callTool: async () => ({ content: [{ type: "text", text: "- link \"Patel, Preet\" [ref=e3]" }] }),
    askChat: async (p) => { prompts.push(p); return '{"thought":"ok","done":"Done."}'; },
    onEvent: () => {},
    confirm: async () => true,
    confirmActions: false,
  });
  await run("User: Refer Preet for job 133096\nAssistant: I need Preet's email.");
  await run("");
  assert.match(prompts[0], /CONVERSATION SO FAR[\s\S]*Refer Preet for job 133096[\s\S]*TASK: yes, view the details/);
  assert.ok(!prompts[1].includes("CONVERSATION SO FAR (earlier"), "no context section when there is no earlier chat");
  assert.match(prompts[0], /newest message may be a short follow-up/, "the shared follow-up rule is in the Act prompt");
});
