#!/usr/bin/env node
// Stand-in for the Bob Shell CLI in tests. Supports `bob --version` and
// `bob -o stream-json` with the prompt on stdin, streaming like the real CLI.
//
// Replies:
//   - Act-mode prompts ("Your JSON:"): the Nth entry of the JSON array in
//     $PERISCOPE_MOCK_PLAN for step N. "@Label" becomes the ref of the element
//     whose outline line contains "Label".
//   - Anything else: the Markdown in $PERISCOPE_MOCK_ANSWER, or a short default.
import fs from "node:fs";

if (process.argv.includes("--version")) { console.log("bob 0.0.0-mock"); process.exit(0); }

let prompt = "";
process.stdin.on("data", (d) => { prompt += d; });
process.stdin.on("end", async () => {
  const say = (content) => process.stdout.write(`${JSON.stringify({ type: "message", role: "assistant", delta: true, content })}\n`);
  let reply;
  if (prompt.includes("Your JSON:") && process.env.PERISCOPE_MOCK_PLAN) {
    const plan = JSON.parse(fs.readFileSync(process.env.PERISCOPE_MOCK_PLAN, "utf8"));
    const step = Number(prompt.match(/STEP: (\d+)/)?.[1] ?? 1);
    const outline = prompt.split("PAGE OUTLINE:")[1] ?? "";
    const action = plan[step - 1] ?? { thought: "Everything is done.", done: "Done." };
    reply = JSON.stringify(action).replace(/"@([^"]+)"/g, (m, label) => {
      const line = outline.split("\n").find((l) => l.includes(`"${label}"`) && l.includes("[ref="));
      const ref = line?.match(/\[ref=(e\d+)\]/)?.[1];
      return ref ? `"${ref}"` : m;
    });
    await new Promise((r) => setTimeout(r, 400));
  } else if (process.env.PERISCOPE_MOCK_ANSWER) {
    reply = fs.readFileSync(process.env.PERISCOPE_MOCK_ANSWER, "utf8");
  } else {
    reply = prompt.match(/MOCK_REPLY:(.*)/)?.[1]?.trim() ?? `Mock Bob here. I read ${prompt.length} characters of context.`;
  }
  for (const piece of reply.match(/[\s\S]{1,12}/g) ?? []) { say(piece); await new Promise((r) => setTimeout(r, 12)); }
  process.exit(0);
});
