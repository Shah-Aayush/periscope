/**
 * panel/memory.js: facts the user asked the assistant to keep.
 *
 * Stored in chrome.storage.local (this browser only), listed and deletable in
 * Settings, and added to every Ask and Act prompt. Nothing here touches chrome
 * at import time, so the pure helpers can be tested without a browser.
 */

export const MEMORY_KEY = "periscopeMemory";
export const MAX_ITEMS = 200;
export const MAX_CHARS = 500; // per fact
const PROMPT_CHARS = 4000; // all facts in one prompt

/** Rule for Ask prompts: Act uses the "remember" action instead. */
export const REMEMBER_RULE = 'If the user asks you to remember something, answer as usual and end your reply with one line per fact, each starting with "REMEMBER: ". Never include passwords, keys or card numbers.';

const SECRET_WORDS = /\b(?:password|passwd|passcode|pwd|pin|cvv|cvc|otp|secret|api[ _-]?key|token)\b\s*(?:is|are|was|=|:)/i;

function luhn(digits) {
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let d = Number(digits[digits.length - 1 - i]);
    if (i % 2) { d *= 2; if (d > 9) d -= 9; }
    sum += d;
  }
  return sum % 10 === 0;
}

/** True for text that looks like a password, an API key or token, or a card number. */
export function looksSecret(text) {
  const t = String(text ?? "");
  const cards = t.match(/\b\d(?:[ -]?\d){12,18}\b/g) ?? [];
  if (SECRET_WORDS.test(t) || cards.some((c) => luhn(c.replace(/\D/g, "")))) return true;
  const scrub = globalThis.PeriscopeSecurity?.redactString;
  return !!scrub && scrub(t) !== t;
}

/** The prompt section for saved facts ("" when there are none). Newest first, cut at the size cap. */
export function section(items) {
  const lines = [];
  let used = 0;
  for (const it of items ?? []) {
    const line = `- ${String(it.text).replace(/\s+/g, " ")}`;
    if (used + line.length + 1 > PROMPT_CHARS) break;
    lines.push(line);
    used += line.length + 1;
  }
  return lines.length ? `MEMORY (facts the user asked you to keep; use them when relevant):\n${lines.join("\n")}\n` : "";
}

/** Split "REMEMBER: ..." lines off an Ask answer: { text: what to show, facts: what to keep }. */
export function takeRemember(answer) {
  const facts = [];
  const text = String(answer ?? "").split("\n").filter((line) => {
    const m = line.match(/^\s*REMEMBER:\s*(.*\S)\s*$/);
    if (m) facts.push(m[1]);
    return !m;
  }).join("\n").trimEnd();
  return { text, facts };
}

export async function load() {
  const r = await chrome.storage.local.get(MEMORY_KEY).catch(() => ({}));
  return (Array.isArray(r[MEMORY_KEY]) ? r[MEMORY_KEY] : []).filter((it) => it && typeof it.text === "string");
}

const save = (items) => chrome.storage.local.set({ [MEMORY_KEY]: items.slice(0, MAX_ITEMS) });

/** Keep a fact. False when it is empty or looks like a secret. */
export async function add(text) {
  const fact = String(text ?? "").trim().slice(0, MAX_CHARS);
  if (!fact || looksSecret(fact)) return false;
  const items = (await load()).filter((it) => it.text.toLowerCase() !== fact.toLowerCase());
  items.unshift({ id: `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`, text: fact, ts: Date.now() });
  await save(items);
  return true;
}

export async function remove(id) {
  await save((await load()).filter((it) => it.id !== id));
}

export async function clear() {
  await chrome.storage.local.remove(MEMORY_KEY);
}
