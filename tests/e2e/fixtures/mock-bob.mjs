#!/usr/bin/env node
// Stand-in for the Bob Shell 2.x CLI in tests: `bob --version` and
// `bob run -f stream-json` with the prompt on stdin, producing the same kind of
// event stream (echoed user message, streamed assistant messages, a result).
// Options Bob Shell 2 removed are rejected the way it rejects them.
//
// Replies:
//   - Act-mode prompts ("Your JSON:"): the Nth entry of the JSON array in
//     $PERISCOPE_MOCK_PLAN for step N. "@Label" becomes the ref of the element
//     whose outline line contains "Label".
//   - "MOCK_ENV:NAME": the value of environment variable NAME, as the CLI sees it.
//   - "MOCK_SLOW:ms" anywhere in the prompt (or $PERISCOPE_MOCK_DELAY_MS): wait that long
//     before answering. $PERISCOPE_MOCK_STREAM_MS paces the streamed reply (default 12).
//   - Act prompts whose USER UPDATES contain "MOCK_STEER_DONE": finish at once ("Steered").
//   - "MOCK_PLAN:name" in an Act task: use fixtures/plan-name.json instead of $PERISCOPE_MOCK_PLAN.
//   - Anything else: the Markdown in $PERISCOPE_MOCK_ANSWER, or a short default.
import fs from "node:fs";

const argv = process.argv.slice(2);
if (argv.includes("--version") || argv.includes("-v")) { console.log("2.0.5-mock"); process.exit(0); }
const removed = argv.find((a) => ["-o", "--chat-mode", "--approval-mode", "--hide-intermediary-output"].includes(a));
if (removed || argv[0] !== "run" || !argv.includes("stream-json")) {
  console.error(`error: Invalid argument — unknown option '${removed ?? argv[0] ?? ""}'`);
  process.exit(1);
}

let prompt = "";
process.stdin.on("data", (d) => { prompt += d; });
process.stdin.on("end", async () => {
  const out = (o) => process.stdout.write(`${JSON.stringify({ timestamp: new Date().toISOString(), ...o })}\n`);
  out({ type: "message", role: "user", content: prompt.slice(0, 200) });
  let reply;
  if (prompt.includes("Your JSON:") && process.env.PERISCOPE_MOCK_PLAN) {
    const named = prompt.match(/MOCK_PLAN:([\w-]+)/)?.[1]; // a task can pick fixtures/plan-<name>.json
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
    await new Promise((r) => setTimeout(r, 400));
  } else if (/MOCK_ENV:(\w+)/.test(prompt)) {
    const name = prompt.match(/MOCK_ENV:(\w+)/)[1];
    reply = `${name}=${process.env[name] ?? "(unset)"}`;
  } else if (process.env.PERISCOPE_MOCK_ANSWER) {
    reply = fs.readFileSync(process.env.PERISCOPE_MOCK_ANSWER, "utf8");
  } else {
    reply = prompt.match(/MOCK_REPLY:(.*)/)?.[1]?.trim() ?? `Mock Bob here. I read ${prompt.length} characters of context.`;
  }
  const slow = Number(prompt.match(/MOCK_SLOW:(\d+)/)?.[1] ?? process.env.PERISCOPE_MOCK_DELAY_MS ?? 0);
  if (slow) await new Promise((r) => setTimeout(r, slow));
  out({ type: "message", role: "assistant", content: "<thinking>planning the answer</thinking>", delta: true });
  const pace = Number(process.env.PERISCOPE_MOCK_STREAM_MS ?? 12);
  for (const piece of reply.match(/[\s\S]{1,12}/g) ?? []) {
    out({ type: "message", role: "assistant", content: piece, delta: true });
    await new Promise((r) => setTimeout(r, pace));
  }
  out({ type: "result", status: "success", stats: {} });
  process.exit(0);
});
