/**
 * panel/agent.js: the side panel's "Act" mode.
 *
 * A simple observe -> decide -> act loop on top of the same tools MCP clients
 * use. Each step the model sees the task, what it has done so far and a fresh
 * page outline with element refs, and answers with one JSON action.
 */

import { FOLLOW_UP_RULE, conversationSection } from "./conversation.js";

const ACTING = new Set([
  "browser_click", "browser_type", "browser_fill_form", "browser_select_option", "browser_press_key",
  "browser_drag", "browser_navigate", "browser_handle_dialog", "browser_tabs",
]);

const ALLOWED = new Set([
  ...ACTING, "browser_hover", "browser_scroll", "browser_wait_for", "browser_find", "browser_get_text",
  "browser_handoff", "browser_console", "browser_network", "browser_snapshot",
]);

const SYSTEM = `You are an AI agent operating the user's real Chrome tab through tools.
Each turn you get the TASK, what you already did, the OPEN TABS and the PAGE OUTLINE of the tab you are working in.
Reply with exactly ONE JSON object and nothing else:
  {"thought": "<one short sentence>", "tool": "<tool>", "args": { ... }}
or, when the task is complete and you have checked the result:
  {"thought": "...", "done": "<short summary for the user, Markdown allowed>"}
or, when only the user can answer something:
  {"thought": "...", "ask": "<question for the user>"}
or, to keep a fact for later (no tool runs; you get the next turn straight away):
  {"thought": "...", "remember": "<fact>"}

Tools (use refs like "e12" from the latest PAGE OUTLINE):
- browser_click {"ref"}                       click a button, link, checkbox, tab...
- browser_type {"ref","text","submit"?}        replace the text in a field; submit=true presses Enter
- browser_fill_form {"fields":[{"ref","value"}]}  several fields at once; value true/false for checkboxes
- browser_select_option {"ref","values":[...]} pick from a <select>
- browser_press_key {"key"}                    e.g. "Enter", "Escape", "Tab", "Control+A"
- browser_hover {"ref"}                        open hover menus
- browser_scroll {"direction":"down"} or {"ref"}  reveal more of the page
- browser_navigate {"url"}                     go to a URL, or "back"
- browser_wait_for {"text"} or {"timeMs"}      wait for something to appear
- browser_find {"query","tabId"?}              search the page for text when the outline is truncated
- browser_get_text {"tabId"?}                  read the full page text
- browser_tabs {"action":"new","url"}          open a new tab (it becomes the tab you work in)
- browser_tabs {"action":"list"} / {"action":"select","tabId":123}  see open tabs, or switch to one
- browser_tabs {"action":"close","tabId":123}  close a tab. Close only tabs you opened.
- browser_handle_dialog {"accept":true}        answer an alert/confirm dialog
- browser_handoff {"message"}                  ask the user to do something themselves and wait
- browser_console {"level":"error"} / browser_network {"status":"failed"}  debugging info

Rules:
- One action per reply. You will get a fresh outline after it.
- USER UPDATES, when present, are messages the user sent while you worked. Follow them over the TASK.
- ${FOLLOW_UP_RULE} The TASK is that newest message.
- Work on your own until the whole task is done. Do not stop to report progress or to confirm the next step; report once, with "done", after checking the result.
- When something fails or is missing, find another way first: look on other pages or tabs, search the page, go back, or try a different control. Use "ask" only when you cannot continue without the user: a value that is on no page you can reach, or an irreversible step the user did not ask for. Sign-ins, MFA and CAPTCHAs go to browser_handoff, not "ask".
- Read tools take "tabId" (from OPEN TABS) to read another tab without switching to it. Click and type only in your working tab.
- OPEN TABS lists your task's tabs first (they sit in its own tab group), then the user's other tabs. Work in your task's tabs; read the others when useful, and act in them only when the task is about them. Never act in a tab another task is working in; open your own instead.
- Only use refs that appear in the latest outline. If what you need is not there, scroll or use browser_find.
- Never type passwords, card numbers or one-time codes, and never solve CAPTCHAs: use browser_handoff.
- Before anything irreversible that the task did not clearly ask for (delete, pay, send, publish), use "ask".
- If an action failed, read the error and change approach instead of repeating it.
- Use "remember" when the user asks you to keep something for later, or for details they will clearly need again (for example a person's name, email and phone for referrals). Never remember passwords, keys or card numbers.
- Check the page actually shows the result before replying "done".`;

function extractJson(text) {
  const s = String(text ?? "");
  for (let start = s.indexOf("{"); start !== -1; start = s.indexOf("{", start + 1)) {
    let depth = 0, inStr = false, esc = false;
    for (let i = start; i < s.length; i++) {
      const ch = s[i];
      if (inStr) { if (esc) esc = false; else if (ch === "\\") esc = true; else if (ch === '"') inStr = false; continue; }
      if (ch === '"') inStr = true;
      else if (ch === "{") depth++;
      else if (ch === "}" && --depth === 0) {
        try {
          const obj = JSON.parse(s.slice(start, i + 1));
          if (obj && (obj.tool || obj.done || obj.ask || obj.remember)) return obj;
        } catch {}
        break;
      }
    }
  }
  return null;
}

const textOf = (r) => (r?.content ?? []).filter((c) => c.type === "text").map((c) => c.text).join("\n");

/**
 * @param {object} o
 * @param {string} o.task
 * @param {string} [o.context]  earlier turns of this chat, for follow-up tasks
 * @param {(name:string,args:object)=>Promise<object>} o.callTool
 * @param {(prompt:string, signal:AbortSignal)=>Promise<string>} o.askChat
 * @param {(evt:object)=>void} o.onEvent      progress for the UI
 * @param {(step:object)=>Promise<boolean>} o.confirm  asked before acting tools when confirmation is on
 * @param {boolean} o.confirmActions
 * @param {AbortSignal} o.signal
 * @param {()=>string[]} [o.takeSteer]  messages the user sent while the task runs (steering)
 * @param {object[]} [o.memory]  saved facts (see memory.js), listed in the prompt
 * @param {(text:string)=>Promise<boolean>} [o.remember]  saves a fact the model asked to keep; false when it was refused
 */
export async function runAgent({ task, context = "", memory = [], remember = async () => false, callTool, askChat, onEvent, confirm, confirmActions, signal, takeSteer = () => [], maxSteps = 60 }) {
  // 0 (or anything not a positive number) means no step limit; the repeat guard below still stops loops.
  const limit = Number(maxSteps) > 0 ? Math.floor(Number(maxSteps)) : Infinity;
  const history = [];
  const updates = []; // the user's steering messages, oldest first
  let lastResult = "";
  // Outcomes of recent steps, to notice going in circles. Refs can change
  // between snapshots, so this compares what happened, not the arguments.
  const recent = [];
  let repeats = 0;
  const pullSteer = () => {
    const fresh = takeSteer().filter((t) => String(t).trim());
    for (const text of fresh) { updates.push(text); history.push(`The user said: ${text}`); onEvent({ kind: "steer", text }); }
    return fresh.length > 0;
  };

  for (let step = 1; step <= limit; step++) {
    if (signal.aborted) return { stopped: true };
    pullSteer();

    onEvent({ kind: "observe", step });
    const snap = await callTool("browser_snapshot", { filter: "interactive", maxChars: 12000 });
    const outline = snap.isError ? `(could not read the page: ${textOf(snap)})` : textOf(snap);
    const tabs = await callTool("browser_tabs", { action: "list" });
    const openTabs = tabs.isError ? `(could not list tabs: ${textOf(tabs)})` : textOf(tabs);

    const prompt = [
      SYSTEM,
      "",
      conversationSection(context, memory),
      `TASK: ${task}`,
      updates.length ? `USER UPDATES (sent while you worked; they change the task, follow the newest where they conflict):\n${updates.map((u) => `- ${u}`).join("\n")}` : "",
      limit === Infinity ? `STEP: ${step}` : `STEP: ${step} of ${limit}`,
      history.length ? `DONE SO FAR:\n${history.slice(-12).map((h, i) => `${history.length - Math.min(12, history.length) + i + 1}. ${h}`).join("\n")}` : "DONE SO FAR: nothing yet",
      lastResult ? `LAST RESULT: ${lastResult}` : "",
      repeats >= 2 ? "WARNING: you repeated the same action several times without progress. Try something different." : "",
      "",
      `OPEN TABS (the one marked "(working)" is the tab of the PAGE OUTLINE):\n${openTabs}`,
      "",
      `PAGE OUTLINE:\n${outline}`,
      "",
      "Your JSON:",
    ].filter((l) => l !== "").join("\n");

    onEvent({ kind: "thinking", step });
    let raw;
    try { raw = await askChat(prompt, signal); }
    catch (err) { if (signal.aborted) return { stopped: true }; return { error: err.message }; }
    if (signal.aborted) return { stopped: true };

    let action = extractJson(raw);
    if (!action) {
      raw = await askChat(`${prompt}\n\nYour previous reply was not valid JSON. Reply with ONLY the JSON object.`, signal).catch(() => "");
      action = extractJson(raw);
      if (!action) return { error: `The model did not return a valid action. Reply started with: ${String(raw).slice(0, 200)}` };
    }

    // The user steered while the model was deciding: that decision did not
    // know about it, so decide again instead of acting on it.
    if (pullSteer()) continue;

    if (action.remember) {
      const fact = String(action.remember).trim();
      const saved = await remember(fact);
      onEvent({ kind: "remember", step, text: fact, ok: saved });
      history.push(saved ? `Remembered: ${fact.slice(0, 160)}` : `Not remembered (empty or looks like a secret): ${fact.slice(0, 60)}`);
      if (!action.tool && !action.done && !action.ask) continue;
    }

    if (action.done) { onEvent({ kind: "done", step, thought: action.thought, summary: action.done }); return { done: action.done }; }
    if (action.ask) { onEvent({ kind: "ask", step, thought: action.thought, question: action.ask }); return { ask: action.ask }; }

    const tool = String(action.tool);
    const args = action.args && typeof action.args === "object" ? action.args : {};
    if (!ALLOWED.has(tool)) {
      lastResult = `ERROR: ${tool} is not an available tool.`;
      history.push(`${tool} -> not available`);
      continue;
    }

    const stepInfo = { kind: "act", step, tool, args, thought: action.thought };
    if (confirmActions && ACTING.has(tool)) {
      onEvent({ ...stepInfo, kind: "confirm" });
      const ok = await confirm(stepInfo);
      if (!ok) { onEvent({ kind: "stopped", step, reason: "You declined the action." }); return { stopped: true }; }
    }

    onEvent(stepInfo);
    const result = await callTool(tool, args);
    const rtext = textOf(result).slice(0, 1200);
    onEvent({ kind: "result", step, tool, ok: !result.isError, text: rtext });
    lastResult = `${result.isError ? "ERROR: " : ""}${rtext}`;
    history.push(`${tool} ${JSON.stringify(args).slice(0, 160)} -> ${result.isError ? "FAILED: " : ""}${rtext.split("\n")[0].slice(0, 160)}`);

    const outcome = `${tool}:${rtext.split("\n")[0]}`;
    recent.push(outcome);
    if (recent.length > 8) recent.shift();
    repeats = recent.filter((o) => o === outcome).length - 1;
    if (repeats >= 3) {
      onEvent({ kind: "stopped", step, reason: "repeating" });
      return { error: `I did the same thing ${repeats + 1} times ("${rtext.split("\n")[0].slice(0, 120)}") without getting further, so I stopped. The page may be waiting for you (a sign-in or a pop-up), or the next step is somewhere I cannot see.` };
    }
  }
  return { error: `Stopped after ${limit} steps without finishing. You can raise the step limit in Settings.` };
}

export { ACTING };
