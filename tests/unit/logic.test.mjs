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

test("every Act step lists the open tabs next to the outline of the working tab", async () => {
  const mod = await import(pathToFileURL(path.join(REPO, "extension", "panel", "agent.js")));
  const prompts = [];
  const calls = [];
  const res = await mod.runAgent({
    task: "compare the two pages",
    signal: new AbortController().signal,
    callTool: async (name, args) => {
      calls.push([name, args.action]);
      return { content: [{ type: "text", text: name === "browser_tabs" ? "2 tabs:\n- [11] Jobs https://a.example (working)\n- [12] Referral form https://b.example" : "- link \"Jobs\" [ref=e1]" }] };
    },
    askChat: async (p) => { prompts.push(p); return '{"thought":"ok","done":"Done."}'; },
    onEvent: () => {},
    confirm: async () => true,
    confirmActions: false,
  });
  assert.equal(res.done, "Done.");
  assert.deepEqual(calls, [["browser_snapshot", undefined], ["browser_tabs", "list"]]);
  assert.match(prompts[0], /OPEN TABS[^\n]*\n2 tabs:\n- \[11\] Jobs[^\n]*\(working\)\n- \[12\] Referral form[\s\S]*PAGE OUTLINE:\n- link "Jobs"/);
  assert.match(prompts[0], /browser_tabs \{"action":"close","tabId":123\}[^\n]*Close only tabs you opened/);
  assert.match(prompts[0], /browser_get_text \{"tabId"\?\}/);
});

test("a remember action saves the fact without running a tool, then the task carries on", async () => {
  const mod = await import(pathToFileURL(path.join(REPO, "extension", "panel", "agent.js")));
  const prompts = [];
  const tools = [];
  const kept = [];
  const events = [];
  const replies = [
    '{"thought":"The user will need this again.","remember":"Preet Patel: preet@example.com"}',
    '{"thought":"finished","done":"Referred Preet."}',
  ];
  let n = 0;
  const res = await mod.runAgent({
    task: "Refer Preet Patel (preet@example.com) for job 133096",
    signal: new AbortController().signal,
    callTool: async (name) => { tools.push(name); return { content: [{ type: "text", text: "ok" }] }; },
    askChat: async (p) => { prompts.push(p); return replies[n++]; },
    remember: async (text) => { kept.push(text); return true; },
    onEvent: (e) => events.push(e),
    confirm: async () => true,
    confirmActions: false,
  });
  assert.equal(res.done, "Referred Preet.");
  assert.deepEqual(kept, ["Preet Patel: preet@example.com"]);
  assert.deepEqual([...new Set(tools)].sort(), ["browser_snapshot", "browser_tabs"], "no tool runs for a remember action");
  assert.equal(tools.length, 4, "each of the two steps only observed the page and the tabs");
  assert.match(prompts[1], /DONE SO FAR:\n1\. Remembered: Preet Patel: preet@example\.com/);
  assert.ok(events.some((e) => e.kind === "remember" && e.ok && e.text.startsWith("Preet")));
  assert.ok(!events.some((e) => e.kind === "act"));
});

test("a remember action the store refuses is reported to the model", async () => {
  const mod = await import(pathToFileURL(path.join(REPO, "extension", "panel", "agent.js")));
  const prompts = [];
  const replies = ['{"remember":"password is hunter2"}', '{"done":"ok"}'];
  let n = 0;
  await mod.runAgent({
    task: "t",
    signal: new AbortController().signal,
    callTool: async () => ({ content: [{ type: "text", text: "ok" }] }),
    askChat: async (p) => { prompts.push(p); return replies[n++]; },
    remember: async () => false,
    onEvent: () => {},
    confirm: async () => true,
    confirmActions: false,
  });
  assert.match(prompts[1], /Not remembered \(empty or looks like a secret\)/);
});

test("Act honours the step limit, and 0 means no limit", async () => {
  const mod = await import(pathToFileURL(path.join(REPO, "extension", "panel", "agent.js")));
  // Each step clicks a different ref and gets a different result, so the repeat guard never fires.
  const run = (maxSteps, doneAt) => {
    const prompts = [];
    let n = 0;
    return mod.runAgent({
      task: "t",
      maxSteps,
      signal: new AbortController().signal,
      callTool: async (name, args) => ({ content: [{ type: "text", text: name === "browser_click" ? `clicked ${args.ref}` : "- button [ref=e1]" }] }),
      askChat: async (p) => { prompts.push(p); n++; return n >= doneAt ? '{"done":"finished"}' : `{"tool":"browser_click","args":{"ref":"e${n}"}}`; },
      onEvent: () => {},
      confirm: async () => true,
      confirmActions: false,
    }).then((res) => ({ res, prompts }));
  };
  const capped = await run(3, 99);
  assert.match(capped.res.error, /Stopped after 3 steps/);
  assert.equal(capped.prompts.length, 3);
  assert.match(capped.prompts[0], /STEP: 1 of 3/);

  const open = await run(0, 75);
  assert.equal(open.res.done, "finished");
  assert.equal(open.prompts.length, 75);
  assert.match(open.prompts[70], /STEP: 71\n/);
});

test("Act runs a list of actions from one reply, in order, as one step", async () => {
  const mod = await import(pathToFileURL(path.join(REPO, "extension", "panel", "agent.js")));
  const calls = [];
  const prompts = [];
  const replies = [
    JSON.stringify({ thought: "fill and submit", actions: [
      { tool: "browser_type", args: { ref: "e1", text: "Ada" } },
      { tool: "browser_type", args: { ref: "e2", text: "ada@example.com" } },
      { tool: "browser_click", args: { ref: "e3" } },
    ] }),
    '{"done":"sent"}',
  ];
  let n = 0;
  const res = await mod.runAgent({
    task: "t",
    signal: new AbortController().signal,
    callTool: async (name, args) => { if (name !== "browser_snapshot" && name !== "browser_tabs") calls.push(`${name} ${args.ref}`); return { content: [{ type: "text", text: name === "browser_click" ? "Clicked." : "Typed." }] }; },
    askChat: async (p) => { prompts.push(p); return replies[n++]; },
    onEvent: () => {},
    confirm: async () => true,
    confirmActions: false,
  });
  assert.equal(res.done, "sent");
  assert.deepEqual(calls, ["browser_type e1", "browser_type e2", "browser_click e3"]);
  assert.equal(prompts.length, 2, "one decision for the whole list");
  assert.match(prompts[1], /STEP: 2 of/);
  assert.match(prompts[1], /LAST RESULT: 1\. Typed\.\n2\. Typed\.\n3\. Clicked\./);
});

test("an action list stops when an action fails or the page changes", async () => {
  const mod = await import(pathToFileURL(path.join(REPO, "extension", "panel", "agent.js")));
  const run = async (results) => {
    const calls = [];
    const prompts = [];
    const replies = [JSON.stringify({ actions: [
      { tool: "browser_click", args: { ref: "e1" } },
      { tool: "browser_click", args: { ref: "e2" } },
      { tool: "browser_click", args: { ref: "e3" } },
    ] }), '{"done":"ok"}'];
    let n = 0;
    await mod.runAgent({
      task: "t",
      signal: new AbortController().signal,
      callTool: async (name, args) => {
        if (name !== "browser_click") return { content: [{ type: "text", text: "- button [ref=e1]" }] };
        calls.push(args.ref);
        return results[args.ref] ?? { content: [{ type: "text", text: "Clicked." }] };
      },
      askChat: async (p) => { prompts.push(p); return replies[n++]; },
      onEvent: () => {},
      confirm: async () => true,
      confirmActions: false,
    });
    return { calls, prompt: prompts[1] };
  };
  const failed = await run({ e1: { content: [{ type: "text", text: "Button is disabled." }], isError: true } });
  assert.deepEqual(failed.calls, ["e1"]);
  assert.match(failed.prompt, /1\. ERROR: Button is disabled\.\n\(2 more actions were skipped because an action failed/);
  const moved = await run({ e2: { content: [{ type: "text", text: "Clicked. Page is now \"Next\" https://x.test/next. Refs from before are no longer valid; take a new snapshot." }] } });
  assert.deepEqual(moved.calls, ["e1", "e2"]);
  assert.match(moved.prompt, /\(1 more action was skipped because the page changed/);
});

test("in a kept session, later steps leave out the fixed rules but keep the task, with the full prompt as fallback", async () => {
  const mod = await import(pathToFileURL(path.join(REPO, "extension", "panel", "agent.js")));
  const sent = [];
  let n = 0;
  await mod.runAgent({
    task: "Book the room",
    memory: [{ id: "a", text: "Room 4 is quiet", ts: 1 }],
    continuation: true,
    maxSteps: 0,
    signal: new AbortController().signal,
    callTool: async (name, args) => ({ content: [{ type: "text", text: name === "browser_click" ? `clicked ${args.ref}` : "- button [ref=e1]" }] }),
    askChat: async (prompt, _signal, full) => { sent.push({ prompt, full }); n++; return n >= 10 ? '{"done":"ok"}' : `{"tool":"browser_click","args":{"ref":"e${n}"}}`; },
    onEvent: () => {},
    confirm: async () => true,
    confirmActions: false,
  });
  const rules = /Actions Periscope can perform/;
  assert.match(sent[0].prompt, rules);
  assert.equal(sent[0].full, undefined, "the first step sends everything");
  for (const i of [1, 2, 7]) {
    assert.doesNotMatch(sent[i].prompt, rules);
    assert.doesNotMatch(sent[i].prompt, /Room 4 is quiet/);
    assert.match(sent[i].prompt, /TASK: Book the room/);
    assert.match(sent[i].prompt, /DONE SO FAR:/);
    assert.match(sent[i].prompt, /PAGE OUTLINE:/);
    assert.match(sent[i].full, rules);
    assert.match(sent[i].full, /Room 4 is quiet/);
  }
  assert.match(sent[8].prompt, rules, "step 9 sends everything again");
  assert.equal(sent[8].full, undefined);
});

test("without a kept session every step sends the full prompt", async () => {
  const mod = await import(pathToFileURL(path.join(REPO, "extension", "panel", "agent.js")));
  const sent = [];
  let n = 0;
  await mod.runAgent({
    task: "t",
    signal: new AbortController().signal,
    callTool: async (name, args) => ({ content: [{ type: "text", text: name === "browser_click" ? `clicked ${args.ref}` : "- button [ref=e1]" }] }),
    askChat: async (prompt, _signal, full) => { sent.push({ prompt, full }); n++; return n >= 3 ? '{"done":"ok"}' : `{"tool":"browser_click","args":{"ref":"e${n}"}}`; },
    onEvent: () => {},
    confirm: async () => true,
    confirmActions: false,
  });
  assert.ok(sent.every((s) => /Actions Periscope can perform/.test(s.prompt) && s.full === undefined));
});

test("a model that says it has no browser tools is told how it works, then tried in a fresh session", async () => {
  const mod = await import(pathToFileURL(path.join(REPO, "extension", "panel", "agent.js")));
  const refusal = "I need to be transparent with you: I am Bob, a software engineering AI assistant. I do not have browser automation tools.";
  const prompts = [];
  let resets = 0;
  const res = await mod.runAgent({
    task: "Open the form",
    signal: new AbortController().signal,
    callTool: async () => ({ content: [{ type: "text", text: "- button [ref=e3]" }] }),
    // The session keeps refusing until it is replaced.
    askChat: async (p) => { prompts.push(p); return resets ? '{"done":"opened"}' : refusal; },
    resetSession: () => { resets++; },
    onEvent: () => {},
    confirm: async () => true,
    confirmActions: false,
  });
  assert.equal(res.done, "opened");
  assert.equal(resets, 1);
  assert.match(prompts[0], /Periscope performs every action itself/);
  assert.match(prompts[1], /You do not need browser tools: Periscope performs the action you write/);
  assert.match(prompts[2], /Actions Periscope can perform/);
});

test("a new task asks the model for a short title with its first reply, once", async () => {
  const mod = await import(pathToFileURL(path.join(REPO, "extension", "panel", "agent.js")));
  const prompts = [];
  const events = [];
  const replies = [
    JSON.stringify({ title: '"Security VPN ticket for the whole floor team."', tool: "browser_click", args: { ref: "e1" } }),
    JSON.stringify({ title: "Something else", done: "ok" }),
  ];
  let n = 0;
  await mod.runAgent({
    task: "Create a high priority ticket for Grace Hopper about the VPN",
    wantTitle: true,
    signal: new AbortController().signal,
    callTool: async () => ({ content: [{ type: "text", text: "ok" }] }),
    askChat: async (p) => { prompts.push(p); return replies[n++]; },
    onEvent: (e) => events.push(e),
    confirm: async () => true,
    confirmActions: false,
  });
  assert.match(prompts[0], /NAME THIS TASK/);
  assert.doesNotMatch(prompts[1], /NAME THIS TASK/);
  assert.deepEqual(events.filter((e) => e.kind === "title").map((e) => e.title), ["Security VPN ticket"]);
  assert.equal(mod.cleanTitle("  Compare laptop prices.  "), "Compare laptop prices");
  assert.equal(mod.cleanTitle(""), "");
});

test("a follow-up task keeps its name (no title requested)", async () => {
  const mod = await import(pathToFileURL(path.join(REPO, "extension", "panel", "agent.js")));
  const prompts = [];
  await mod.runAgent({
    task: "yes, go ahead",
    signal: new AbortController().signal,
    callTool: async () => ({ content: [{ type: "text", text: "ok" }] }),
    askChat: async (p) => { prompts.push(p); return '{"done":"ok"}'; },
    onEvent: () => {},
    confirm: async () => true,
    confirmActions: false,
  });
  assert.doesNotMatch(prompts[0], /NAME THIS TASK/);
});

test("the model's thought is read from a reply that is still arriving", async () => {
  const { partialThought } = await import(pathToFileURL(path.join(REPO, "extension", "panel", "agent.js")));
  assert.equal(partialThought(""), "");
  assert.equal(partialThought('{"thou'), "");
  assert.equal(partialThought('{"thought": "I\'ll fill in'), "I'll fill in");
  assert.equal(partialThought('{"thought":"Say \\"hi\\" th'), 'Say "hi" th');
  assert.equal(partialThought('{"thought":"cut off\\'), "cut off");
  assert.equal(partialThought('{"thought":"caf\\u00e9 \\u00'), "café ");
  assert.equal(partialThought('{"thought":"Open it.","tool":"browser_click"}'), "Open it.");
});

test("Act tells the panel what it is doing: its thought as it streams, what is next, and what is queued", async () => {
  const mod = await import(pathToFileURL(path.join(REPO, "extension", "panel", "agent.js")));
  const events = [];
  const replies = [
    JSON.stringify({ thought: "Fill and submit the form.", next: "check the confirmation", actions: [
      { tool: "browser_type", args: { ref: "e1", text: "Ada" } },
      { tool: "browser_click", args: { ref: "e2" } },
      { tool: "browser_click", args: { ref: "e3" } },
    ] }),
    JSON.stringify({ thought: "The page confirms it.", done: "ok" }),
  ];
  let n = 0;
  await mod.runAgent({
    task: "t",
    signal: new AbortController().signal,
    callTool: async (name, args) => (name === "browser_click" && args.ref === "e2"
      ? { content: [{ type: "text", text: "That button is disabled." }], isError: true }
      : { content: [{ type: "text", text: "ok" }] }),
    // The reply arrives in pieces, like a streamed answer.
    askChat: async (_p, _s, _full, onPartial) => { const r = replies[n++]; for (let i = 12; i < r.length; i += 12) onPartial(r.slice(0, i)); onPartial(r); return r; },
    onEvent: (e) => events.push(e),
    confirm: async () => true,
    confirmActions: false,
  });
  const kinds = events.map((e) => e.kind);
  const thoughts = events.filter((e) => e.kind === "thought" && e.step === 1).map((e) => e.text);
  assert.ok(thoughts.length > 1 && thoughts.at(-1) === "Fill and submit the form.", `streamed: ${JSON.stringify(thoughts)}`);
  assert.ok(kinds.indexOf("thought") < kinds.indexOf("plan") && kinds.indexOf("plan") < kinds.indexOf("act"), kinds.join(","));
  assert.deepEqual(events.find((e) => e.kind === "plan").actions.map((a) => a.tool), ["browser_type", "browser_click", "browser_click"]);
  assert.deepEqual(events.find((e) => e.kind === "skipped"), { kind: "skipped", step: 1, count: 1, reason: "an action failed" });
  // While it decides step 2, the panel can say what it expected to do next.
  assert.equal(events.find((e) => e.kind === "thinking" && e.step === 1).hint, "");
  assert.equal(events.find((e) => e.kind === "thinking" && e.step === 2).hint, "check the confirmation");
});

test("steps name the element they act on, from the page outline", async () => {
  const mod = await import(pathToFileURL(path.join(REPO, "extension", "panel", "agent.js")));
  const outline = [
    '- heading "New ticket" [level=2]',
    '  - textbox "Your name" [ref=e1]',
    '  - button "Create ticket" [ref=e12]',
    '  - link "A very long link name that goes on and on past forty characters" [ref=e13]',
    "  - checkbox [ref=e14]",
    '  - iframe "Console" [frame=f2] http://example.test/',
    '    - button "Import key pair" [ref=f2:e3]',
  ].join("\n");
  const names = mod.refLabels(outline);
  assert.equal(names.get("f2:e3"), 'button "Import key pair"', "refs inside a frame are named too");
  assert.equal(names.get("e1"), 'textbox "Your name"');
  assert.equal(names.get("e12"), 'button "Create ticket"');
  assert.equal(names.get("e13"), 'link "A very long link name that goes on and o…"');
  assert.equal(names.get("e14"), "checkbox");
  // The events carry it, so the panel can say: Click button "Create ticket".
  const events = [];
  const replies = [JSON.stringify({ actions: [{ tool: "browser_type", args: { ref: "e1", text: "Ada" } }, { tool: "browser_click", args: { ref: "e12" } }] }), '{"done":"ok"}'];
  let n = 0;
  await mod.runAgent({
    task: "t",
    signal: new AbortController().signal,
    callTool: async (name) => ({ content: [{ type: "text", text: name === "browser_snapshot" ? outline : "ok" }] }),
    askChat: async () => replies[n++],
    onEvent: (e) => events.push(e),
    confirm: async () => true,
    confirmActions: false,
  });
  assert.deepEqual(events.find((e) => e.kind === "plan").actions.map((a) => a.label), ['textbox "Your name"', 'button "Create ticket"']);
  assert.deepEqual(events.filter((e) => e.kind === "act").map((e) => e.label), ['textbox "Your name"', 'button "Create ticket"']);
});

test("saved memory is part of the Act prompt", async () => {
  const mod = await import(pathToFileURL(path.join(REPO, "extension", "panel", "agent.js")));
  const prompts = [];
  await mod.runAgent({
    task: "Refer him",
    memory: [{ id: "a", text: "Preet Patel: preet@example.com", ts: 1 }],
    signal: new AbortController().signal,
    callTool: async () => ({ content: [{ type: "text", text: "ok" }] }),
    askChat: async (p) => { prompts.push(p); return '{"done":"ok"}'; },
    onEvent: () => {},
    confirm: async () => true,
    confirmActions: false,
  });
  assert.match(prompts[0], /MEMORY \(facts the user asked you to keep; use them when relevant\):\n- Preet Patel: preet@example\.com\n[\s\S]*TASK: Refer him/);
});
