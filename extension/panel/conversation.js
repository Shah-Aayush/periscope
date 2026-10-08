/**
 * panel/conversation.js: how a tab's chat is handed to the model, shared by
 * Ask (panel/app.js) and Act (panel/agent.js), so a follow-up in either mode
 * ("yes, go on", an answer to a question) continues the same goal. Saved
 * memory (panel/memory.js) goes in the same section.
 */

import { section } from "./memory.js";

/** Rule both prompts carry. */
export const FOLLOW_UP_RULE = "The newest message may be a short follow-up to the conversation so far (in Ask or Act mode): keep working toward the goal the user set earlier, use what was already found, and never ask again for something already given.";

/** Earlier turns as text. Act turns also list the steps taken. */
export function formatConversation(messages, { maxTurns = 10, maxChars = 1500, maxSteps = 8 } = {}) {
  return messages.slice(-maxTurns).filter((m) => m.text || m.steps?.length).map((m) => {
    if (m.role === "user") return `User: ${m.text.slice(0, maxChars)}`;
    const steps = (m.steps ?? []).slice(-maxSteps).map((s) => `  - ${String(s.title).split("\n")[0].slice(0, 160)}`).join("\n");
    return `Assistant: ${(m.text || "").slice(0, maxChars)}${steps ? `\n  Steps taken:\n${steps}` : ""}`;
  }).join("\n");
}

/** The prompt section for saved memory and earlier turns ("" when there are none). */
export function conversationSection(history, memory = []) {
  return section(memory) + (history ? `CONVERSATION SO FAR (earlier in this chat; the newest message comes after it):\n${history}\n` : "");
}
