/**
 * panel/agent.js: the side panel's "Act" mode.
 *
 * A simple observe -> decide -> act loop on top of the same tools MCP clients
 * use. Each step the model sees the task, what it has done so far and a fresh
 * page outline with element refs, and answers with one JSON action, or with a
 * short list of actions to run back to back on the same page (filling a form
 * and submitting it is one decision, not seven). The list stops early when an
 * action fails or the page changes, and the model looks again.
 */

import { FOLLOW_UP_RULE, conversationSection } from "./conversation.js";

const ACTING = new Set([
  "browser_click", "browser_type", "browser_fill_form", "browser_select_option", "browser_press_key",
  "browser_drag", "browser_navigate", "browser_handle_dialog", "browser_tabs",
]);

const MAX_BATCH = 8;
const REFRESH = 8; // with short prompts, the full prompt again every this many steps

// A result that means the outline the model planned from is out of date.
const PAGE_CHANGED = /Refs from before are no longer valid|opened a new tab|A JavaScript (alert|confirm|prompt|beforeunload) opened|Opened tab \[|Working tab is now|The tab closed/;

const ALLOWED = new Set([
  ...ACTING, "browser_hover", "browser_scroll", "browser_wait_for", "browser_find", "browser_get_text",
  "browser_handoff", "browser_console", "browser_network", "browser_snapshot",
]);

const SYSTEM = `You are planning actions in the user's real Chrome browser for Periscope, a Chrome extension.
Periscope performs every action itself and tells you the result. You do not call any tools and you do not need browser tools of your own: you only write the next action as JSON, and Periscope does it.
Each turn you get the TASK, what you already did, the OPEN TABS and the PAGE OUTLINE of the tab you are working in.
Reply with exactly ONE JSON object and nothing else:
  {"thought": "<one short sentence>", "tool": "<tool>", "args": { ... }}
or, to take several steps on this page in one go (much faster):
  {"thought": "...", "actions": [{"tool": "<tool>", "args": { ... }}, {"tool": "<tool>", "args": { ... }}]}
or, when the task is complete and you have checked the result:
  {"thought": "...", "done": "<short summary for the user, Markdown allowed>"}
or, when only the user can answer something:
  {"thought": "...", "ask": "<question for the user>"}
or, to keep a fact for later (no tool runs; you get the next turn straight away):
  {"thought": "...", "remember": "<fact>"}

Actions Periscope can perform (use refs like "e12", or "f2:e12" inside a frame, from the latest PAGE OUTLINE):
- browser_click {"ref"}                       click a button, link, checkbox, tab...
- browser_type {"ref","text","submit"?}        replace the text in a field; submit=true presses Enter
- browser_type {"text","submit"?}               no ref: type into whatever has focus (a terminal you clicked into)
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
- When the next steps are clear from this outline, send them together in "actions" (up to ${MAX_BATCH}): for example fill the fields, click Submit, then browser_wait_for the confirmation. Put anything that loads another page or opens a tab last. If one fails or the page changes, the rest are skipped and you get a fresh outline. Send one action when you need to see its result before deciding.
- When more steps will follow this reply, add "next": a few words on what you expect to do after it (for example "check the confirmation"). The user sees it while you work.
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

const AGAIN = `

Your previous reply was not the JSON action. You do not need browser tools: Periscope performs the action you write. Reply with ONLY one JSON object, for example {"thought": "Open the form", "tool": "browser_click", "args": {"ref": "e3"}}.`;

const TITLE_RULE = `NAME THIS TASK: add "title" to this reply: 2 to 5 words naming what the user wants done, in their language, like a chat title (for example "Security VPN ticket" or "Compare laptop prices"). Do not repeat the request word for word.`;

/** A model-made title, tidied for a tab group and a chat list: one short line, no quotes. */
export function cleanTitle(t) {
  const s = String(t ?? "").replace(/[\r\n\t]+/g, " ").replace(/^["'\s]+|["'.\s]+$/g, "").replace(/\s+/g, " ").trim();
  if (!s) return "";
  if (s.length <= 32) return s;
  const cut = s.slice(0, 32);
  // Cut at a word, and do not end on a small word ("Ticket for the").
  return (cut.includes(" ") ? cut.slice(0, cut.lastIndexOf(" ")) : cut).trim().replace(/(\s+(a|an|the|for|of|to|and|on|in|with|at|by|from))+$/i, "");
}

/**
 * The "thought" of a reply that is still arriving, so the panel can show what
 * the model is about to do before the whole JSON is there. "" until it starts.
 */
export function partialThought(text) {
  const m = /"thought"\s*:\s*"((?:[^"\\]|\\.)*)/.exec(String(text ?? ""));
  if (!m) return "";
  const raw = m[1].replace(/\\u[0-9a-fA-F]{0,3}$|\\$/, ""); // an escape cut off by the stream
  try { return JSON.parse(`"${raw}"`); } catch { return raw; }
}

/**
 * What each ref in a page outline is, in words: 'button "Create ticket"'. Steps
 * shown to the user name the element, not "element e12".
 */
export function refLabels(outline) {
  const map = new Map();
  for (const line of String(outline ?? "").split("\n")) {
    const ref = /\[ref=((?:f\d+:)?e\d+)\]/.exec(line)?.[1];
    if (!ref) continue;
    const m = /^\s*-\s*([A-Za-z]+)(?:\s+"((?:[^"\\]|\\.)*)")?/.exec(line);
    if (!m) continue;
    const name = (m[2] ?? "").trim();
    map.set(ref, name ? `${m[1]} "${name.length > 40 ? `${name.slice(0, 40)}…` : name}"` : m[1]);
  }
  return map;
}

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
          if (obj && (obj.tool || Array.isArray(obj.actions) || obj.done || obj.ask || obj.remember)) return obj;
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
 * @param {(prompt:string, signal:AbortSignal, fullPrompt?:string, onPartial?:(textSoFar:string)=>void)=>Promise<string>} o.askChat
 * @param {(evt:object)=>void} o.onEvent      progress for the UI: observe and thinking (with hint, what the
 *   model said it would do next), thought (its sentence, while the reply streams), plan (a list of actions,
 *   before the first runs), act, result, skipped (actions of a list that did not run), title, remember, done, ask
 * @param {(step:object)=>Promise<boolean>} o.confirm  asked before acting tools when confirmation is on
 * @param {boolean} o.confirmActions
 * @param {AbortSignal} o.signal
 * @param {()=>string[]} [o.takeSteer]  messages the user sent while the task runs (steering)
 * @param {object[]} [o.memory]  saved facts (see memory.js), listed in the prompt
 * @param {(text:string)=>Promise<boolean>} [o.remember]  saves a fact the model asked to keep; false when it was refused
 * @param {boolean} [o.wantTitle]  ask for a short name for the task with the first reply (onEvent kind "title")
 * @param {()=>void} [o.resetSession]  start a fresh CLI session (when the current one keeps refusing)
 * @param {boolean} [o.continuation]  the CLI session keeps earlier turns: after the first step, send only
 *   what changed (the task, progress and page are always included) and pass the full prompt as a fallback
 *   for when the session turns out to be new; askChat(prompt, signal, fullPrompt)
 */
export async function runAgent({ task, context = "", memory = [], remember = async () => false, callTool, askChat, onEvent, confirm, confirmActions, signal, takeSteer = () => [], maxSteps = 60, continuation = false, resetSession = null, wantTitle = false }) {
  // 0 (or anything not a positive number) means no step limit; the repeat guard below still stops loops.
  const limit = Number(maxSteps) > 0 ? Math.floor(Number(maxSteps)) : Infinity;
  const history = [];
  const updates = []; // the user's steering messages, oldest first
  let lastResult = "";
  let hint = ""; // what the model expected to do next, shown while it decides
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

    onEvent({ kind: "observe", step, hint });
    const [snap, tabs] = await Promise.all([
      callTool("browser_snapshot", { filter: "interactive", maxChars: 12000 }),
      callTool("browser_tabs", { action: "list" }),
    ]);
    const outline = snap.isError ? `(could not read the page: ${textOf(snap)})` : textOf(snap);
    const names = refLabels(outline);
    const openTabs = tabs.isError ? `(could not list tabs: ${textOf(tabs)})` : textOf(tabs);

    // The rules, memory and earlier conversation are the same every step. In a
    // session that already has them, later steps leave them out (and resend
    // everything every REFRESH steps, in case the CLI trimmed its context).
    const body = [
      `TASK: ${task}`,
      wantTitle && step === 1 ? TITLE_RULE : "",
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
    ];
    const join = (lines) => lines.filter((l) => l !== "").join("\n");
    const full = join([SYSTEM, "", conversationSection(context, memory), ...body]);
    const short = continuation && step > 1 && (step - 1) % REFRESH !== 0
      ? join(["(Same task, rules and reply format as your earlier turns in this conversation.)", ...body])
      : null;
    const prompt = short ?? full;

    onEvent({ kind: "thinking", step, hint });
    let said = "";
    const onPartial = (soFar) => {
      const t = partialThought(soFar);
      if (t && t !== said) { said = t; onEvent({ kind: "thought", step, text: t }); }
    };
    let raw;
    try { raw = await askChat(prompt, signal, short ? full : undefined, onPartial); }
    catch (err) { if (signal.aborted) return { stopped: true }; return { error: err.message }; }
    if (signal.aborted) return { stopped: true };

    let action = extractJson(raw);
    if (!action && !signal.aborted) {
      // Usually the model thought it had to run browser tools itself and said it
      // cannot. Say again how this works; if the session still refuses, its
      // earlier refusal is part of its context, so try once in a fresh session.
      raw = await askChat(full + AGAIN, signal, undefined, onPartial).catch(() => "");
      action = extractJson(raw);
      if (!action && resetSession && !signal.aborted) {
        resetSession();
        raw = await askChat(full, signal, undefined, onPartial).catch(() => "");
        action = extractJson(raw);
      }
      if (signal.aborted) return { stopped: true };
      if (!action) return { error: `The model did not return an action. Reply started with: ${String(raw).slice(0, 200)}` };
    }

    hint = typeof action.next === "string" ? action.next.replace(/\s+/g, " ").trim().slice(0, 80) : "";

    // A short name for the task, from its first reply: it names the tab group and the chat.
    if (wantTitle && action.title) {
      const title = cleanTitle(action.title);
      if (title) { onEvent({ kind: "title", title }); wantTitle = false; }
    }

    // The user steered while the model was deciding: that decision did not
    // know about it, so decide again instead of acting on it.
    if (pullSteer()) continue;

    if (action.remember) {
      const fact = String(action.remember).trim();
      const saved = await remember(fact);
      onEvent({ kind: "remember", step, text: fact, ok: saved });
      history.push(saved ? `Remembered: ${fact.slice(0, 160)}` : `Not remembered (empty or looks like a secret): ${fact.slice(0, 60)}`);
      if (!action.tool && !Array.isArray(action.actions) && !action.done && !action.ask) continue;
    }

    if (action.done) { onEvent({ kind: "done", step, thought: action.thought, summary: action.done }); return { done: action.done }; }
    if (action.ask) { onEvent({ kind: "ask", step, thought: action.thought, question: action.ask }); return { ask: action.ask }; }

    const batch = (Array.isArray(action.actions) ? action.actions : [{ tool: action.tool, args: action.args }])
      .filter((a) => a && typeof a === "object" && a.tool)
      .slice(0, MAX_BATCH);
    if (!batch.length) { lastResult = "ERROR: the reply had no action to run."; history.push("(empty action list)"); continue; }
    // Show the whole list before the first action runs, so the user sees what is coming.
    if (batch.length > 1) onEvent({ kind: "plan", step, actions: batch.map((a) => ({ tool: String(a.tool), args: a.args && typeof a.args === "object" ? a.args : {}, label: names.get(a.args?.ref) })) });

    const results = [];
    let stop = null; // why the rest of the list was skipped
    for (let k = 0; k < batch.length; k++) {
      if (signal.aborted) return { stopped: true };
      const tool = String(batch[k].tool);
      const args = batch[k].args && typeof batch[k].args === "object" ? batch[k].args : {};
      const n = batch.length > 1 ? `${k + 1}. ` : "";
      if (!ALLOWED.has(tool)) {
        results.push(`${n}ERROR: ${tool} is not an available tool.`);
        history.push(`${tool} -> not available`);
        stop = "an action was not available";
        break;
      }

      const stepInfo = { kind: "act", step, tool, args, label: names.get(args.ref), thought: k === 0 ? action.thought : "" };
      if (confirmActions && ACTING.has(tool)) {
        onEvent({ ...stepInfo, kind: "confirm" });
        const ok = await confirm(stepInfo);
        if (!ok) { onEvent({ kind: "stopped", step, reason: "You declined the action." }); return { stopped: true }; }
      }

      onEvent(stepInfo);
      const result = await callTool(tool, args);
      const rtext = textOf(result).slice(0, 1200);
      onEvent({ kind: "result", step, tool, ok: !result.isError, text: rtext });
      results.push(`${n}${result.isError ? "ERROR: " : ""}${batch.length > 1 ? rtext.split("\n").slice(0, 6).join("\n") : rtext}`);
      history.push(`${tool} ${JSON.stringify(args).slice(0, 160)} -> ${result.isError ? "FAILED: " : ""}${rtext.split("\n")[0].slice(0, 160)}`);

      const outcome = `${tool}:${rtext.split("\n")[0]}`;
      recent.push(outcome);
      if (recent.length > 8) recent.shift();
      repeats = recent.filter((o) => o === outcome).length - 1;
      if (repeats >= 3) {
        onEvent({ kind: "stopped", step, reason: "repeating" });
        return { error: `I did the same thing ${repeats + 1} times ("${rtext.split("\n")[0].slice(0, 120)}") without getting further, so I stopped. The page may be waiting for you (a sign-in or a pop-up), or the next step is somewhere I cannot see.` };
      }
      if (k === batch.length - 1) break;
      if (result.isError) { stop = "an action failed"; break; }
      if (PAGE_CHANGED.test(rtext)) { stop = "the page changed"; break; }
      if (pullSteer()) { stop = "you sent an update"; break; }
    }
    const skipped = batch.length - results.length;
    if (skipped > 0) onEvent({ kind: "skipped", step, count: skipped, reason: stop });
    lastResult = results.join("\n") + (stop && skipped ? `\n(${skipped} more action${skipped === 1 ? " was" : "s were"} skipped because ${stop}; look at the new outline before going on.)` : "");
  }
  return { error: `Stopped after ${limit} steps without finishing. You can raise the step limit in Settings.` };
}

export { ACTING };
