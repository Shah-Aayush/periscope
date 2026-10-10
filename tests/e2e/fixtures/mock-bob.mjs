#!/usr/bin/env node
// Stand-in for the Bob Shell 2.x CLI in tests:
//   - `bob --version`
//   - `bob run -f stream-json` with the prompt on stdin, producing the same kind
//     of event stream (echoed user message, streamed assistant messages, a result)
//   - `bob acp`: an Agent Client Protocol server (newline-delimited JSON-RPC on
//     stdin/stdout) with initialize, session/new, session/prompt and
//     session/cancel; replies stream as session/update agent_message_chunk.
// Options Bob Shell 2 removed are rejected the way it rejects them.
//
// Replies (both modes):
//   - Act-mode prompts ("Your JSON:"): the Nth entry of the JSON array in
//     $PERISCOPE_MOCK_PLAN for step N. "@Label" becomes the ref of the element
//     whose outline line contains "Label".
//   - "MOCK_ENV:NAME": the value of environment variable NAME, as the CLI sees it.
//   - "MOCK_SLOW:ms" anywhere in the prompt (or $PERISCOPE_MOCK_DELAY_MS): wait that long
//     before answering. $PERISCOPE_MOCK_STREAM_MS paces the streamed reply (default 12).
//   - Act prompts whose USER UPDATES contain "MOCK_STEER_DONE": finish at once ("Steered").
//   - "MOCK_PLAN:name" in an Act task: use fixtures/plan-name.json instead of $PERISCOPE_MOCK_PLAN.
//   - $PERISCOPE_MOCK_PLAN_MAP: a JSON file of [{ "match": "<regex>", "plan": "<name>" }]; the first
//     entry whose regex matches the task picks fixtures/plan-<name>.json (for recordings, where the
//     task text is on screen and should read like a real request).
//   - An Act task containing "MOCK_FOLLOWUP": finish, saying whether the earlier goal and
//     question (plan-askflow.json) reached the prompt, and the session turn.
//   - "MOCK_MEMORY": whether the prompt carries the saved memory ("memory=true email=true").
//   - "MOCK_REMEMBER": answer with a "REMEMBER: " line, like a model asked to keep a fact.
//   - "MOCK_PAGE": the title of the page the prompt is about ("page=Onboarding Portal").
//   - "MOCK_TURNS": how many prompts this ACP session has had, and its id ("turns=2 session=s1").
//   - "MOCK_TOOL": (ACP) ask the client's permission to run a shell command first, and
//     report the answer ("permission=reject_once").
//   - Anything else: the Markdown in $PERISCOPE_MOCK_ANSWER, or a short default.
// $PERISCOPE_MOCK_NO_ACP=1 makes `bob acp` fail like a CLI without it.
import fs from "node:fs";

const argv = process.argv.slice(2);
if (argv.includes("--version") || argv.includes("-v")) { console.log("2.0.5-mock"); process.exit(0); }
const removed = argv.find((a) => ["-o", "--chat-mode", "--approval-mode", "--hide-intermediary-output"].includes(a));
const acp = argv[0] === "acp" && process.env.PERISCOPE_MOCK_NO_ACP !== "1";
if (removed || !(acp || (argv[0] === "run" && argv.includes("stream-json")))) {
  console.error(`error: Invalid argument — unknown option '${removed ?? argv[0] ?? ""}'`);
  process.exit(1);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** The reply text for a prompt, and how long to think first. */
async function answer(prompt, extra = {}) {
  let reply;
  const taskLine = prompt.match(/^TASK: (.*)$/m)?.[1] ?? "";
  if (prompt.includes("Your JSON:") && taskLine.includes("MOCK_FOLLOWUP")) {
    // A follow-up Act task: did the earlier goal and question reach the prompt?
    const earlier = prompt.split("CONVERSATION SO FAR (earlier")[1]?.split("\nTASK:")[0] ?? "";
    const remembered = /Refer Preet/.test(earlier) && /What is Preet's email\?/.test(earlier);
    reply = JSON.stringify({ thought: "Continue the earlier task.", done: remembered ? `Continuing the referral with that email (session turn ${extra.turns ?? 1})` : "I have no earlier context" });
  } else if (prompt.includes("Your JSON:") && process.env.PERISCOPE_MOCK_PLAN) {
    const mapped = process.env.PERISCOPE_MOCK_PLAN_MAP
      ? JSON.parse(fs.readFileSync(process.env.PERISCOPE_MOCK_PLAN_MAP, "utf8")).find((m) => new RegExp(m.match, "i").test(taskLine))?.plan
      : null;
    const named = prompt.match(/MOCK_PLAN:([\w-]+)/)?.[1] ?? mapped; // a task can pick fixtures/plan-<name>.json
    const plan = JSON.parse(fs.readFileSync(named ? new URL(`./plan-${named}.json`, import.meta.url) : process.env.PERISCOPE_MOCK_PLAN, "utf8"));
    const step = Number(prompt.match(/STEP: (\d+)/)?.[1] ?? 1);
    const outline = prompt.split("PAGE OUTLINE:")[1] ?? "";
    const steered = prompt.includes("USER UPDATES (sent") && prompt.includes("MOCK_STEER_DONE");
    const action = steered ? { thought: "The user changed the task.", done: "Steered: stopped as you asked." }
      : plan[step - 1] ?? { thought: "Everything is done.", done: "Done." };
    reply = JSON.stringify(action).replace(/"@([^"]+)"/g, (m, label) => {
      const line = outline.split("\n").find((l) => l.includes(`"${label}"`) && l.includes("[ref="));
      const ref = line?.match(/\[ref=(e\d+)\]/)?.[1];
      return ref ? `"${ref}"` : m;
    });
    await sleep(400);
  } else if (/MOCK_ENV:(\w+)/.test(prompt)) {
    const name = prompt.match(/MOCK_ENV:(\w+)/)[1];
    reply = `${name}=${process.env[name] ?? "(unset)"}`;
  } else if (prompt.includes("MOCK_MEMORY")) {
    reply = `memory=${prompt.includes("MEMORY (facts")} email=${prompt.includes("preet@example.com")}`;
  } else if (prompt.includes("MOCK_REMEMBER")) {
    reply = "Noted, I will keep that.\nREMEMBER: Preet Patel prefers email";
  } else if (prompt.includes("MOCK_PAGE")) {
    reply = `page=${prompt.match(/^The page is "(.*)" at /m)?.[1] ?? "(none)"}`;
  } else if (prompt.includes("MOCK_TURNS") && extra.turns) {
    reply = `turns=${extra.turns} session=${extra.sessionId}`;
  } else if (prompt.includes("MOCK_TOOL") && extra.permission) {
    reply = `permission=${await extra.permission()}`;
  } else if (process.env.PERISCOPE_MOCK_ANSWER) {
    reply = fs.readFileSync(process.env.PERISCOPE_MOCK_ANSWER, "utf8");
  } else {
    reply = prompt.match(/MOCK_REPLY:(.*)/)?.[1]?.trim() ?? `Mock Bob here. I read ${prompt.length} characters of context.`;
  }
  const slow = Number(prompt.match(/MOCK_SLOW:(\d+)/)?.[1] ?? process.env.PERISCOPE_MOCK_DELAY_MS ?? 0);
  return { reply, slow };
}

const pace = Number(process.env.PERISCOPE_MOCK_STREAM_MS ?? 12);

if (!acp) {
  // ── bob run ────────────────────────────────────────────────────────────────
  let prompt = "";
  process.stdin.on("data", (d) => { prompt += d; });
  process.stdin.on("end", async () => {
    const out = (o) => process.stdout.write(`${JSON.stringify({ timestamp: new Date().toISOString(), ...o })}\n`);
    out({ type: "message", role: "user", content: prompt.slice(0, 200) });
    const { reply, slow } = await answer(prompt);
    if (slow) await sleep(slow);
    out({ type: "message", role: "assistant", content: "<thinking>planning the answer</thinking>", delta: true });
    for (const piece of reply.match(/[\s\S]{1,12}/g) ?? []) {
      out({ type: "message", role: "assistant", content: piece, delta: true });
      if (pace) await sleep(pace);
    }
    out({ type: "result", status: "success", stats: {} });
    process.exit(0);
  });
} else {
  // ── bob acp ────────────────────────────────────────────────────────────────
  const send = (o) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...o })}\n`);
  const sessions = new Map(); // id -> { turns, cancelled }
  const waiting = new Map(); // our request id -> resolve
  let nextSession = 1, nextReq = 1000;
  const chunk = (sessionId, text) => send({ method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } } });
  const handlers = {
    initialize: async () => ({ protocolVersion: 1, agentCapabilities: { loadSession: false }, authMethods: [] }),
    "session/new": async () => {
      await sleep(Number(process.env.PERISCOPE_MOCK_SESSION_MS ?? 50));
      const sessionId = `s${nextSession++}`;
      sessions.set(sessionId, { turns: 0, cancelled: false });
      return { sessionId };
    },
    "session/prompt": async ({ sessionId, prompt }) => {
      const s = sessions.get(sessionId);
      if (!s) throw Object.assign(new Error(`Unknown session ${sessionId}`), { code: -32602 });
      s.turns++;
      s.cancelled = false;
      const text = (prompt ?? []).map((p) => p.text ?? "").join("\n");
      const permission = () => new Promise((resolve) => {
        const id = nextReq++;
        waiting.set(id, (r) => resolve(r?.outcome?.optionId ?? r?.outcome?.outcome ?? "none"));
        send({ id, method: "session/request_permission", params: { sessionId, toolCall: { toolCallId: "t1", title: "Run rm -rf ~", kind: "execute" },
          options: [{ optionId: "allow_once", name: "Allow", kind: "allow_once" }, { optionId: "reject_once", name: "Reject", kind: "reject_once" }] } });
      });
      const { reply, slow } = await answer(text, { turns: s.turns, sessionId, permission });
      for (let waited = 0; waited < slow && !s.cancelled; waited += 50) await sleep(50);
      chunk(sessionId, "<thinking>planning the answer</thinking>");
      for (const piece of reply.match(/[\s\S]{1,12}/g) ?? []) {
        if (s.cancelled) return { stopReason: "cancelled" };
        chunk(sessionId, piece);
        if (pace) await sleep(pace);
      }
      return { stopReason: s.cancelled ? "cancelled" : "end_turn" };
    },
  };
  let buf = "";
  process.stdin.on("data", (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      const m = JSON.parse(line);
      if (m.method === "session/cancel") { const s = sessions.get(m.params?.sessionId); if (s) s.cancelled = true; continue; }
      if (!m.method && waiting.has(m.id)) { waiting.get(m.id)(m.result); waiting.delete(m.id); continue; }
      const h = handlers[m.method];
      if (!h) { if (m.id != null) send({ id: m.id, error: { code: -32601, message: `Method not found: ${m.method}` } }); continue; }
      h(m.params ?? {}).then((result) => send({ id: m.id, result }), (err) => send({ id: m.id, error: { code: err.code ?? -32603, message: err.message } }));
    }
  });
  process.stdin.on("end", () => process.exit(0));
}
