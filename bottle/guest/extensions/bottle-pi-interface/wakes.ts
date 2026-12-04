import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/** Scheduled wakes (pi-cc-loop): each one costs a whole model run, so it sees only what it needs. */

/** The custom message pi-cc-loop starts a scheduled run with (a cron job's fire or a self-paced /loop tick). */
const WAKE = "pi-cc-loop-tick";

/** Whether this run is a scheduled wake. */
export const isWake = (event: { messageType?: string; message?: { customType?: string } }) =>
  event.messageType === "custom" && event.message?.customType === WAKE;

/**
 * Each scheduled wake starts from a fresh context: the model gets the session's opening (briefing, owner prompt) and
 * the latest wake onward, not every earlier wake. The session file and the owner's view keep the whole history.
 */
export const wakeContext = (pi: ExtensionAPI) =>
  pi.on("context", (event) => {
    const opening = event.messages.findIndex((message) => message.role === "assistant");
    const wake = event.messages.findLastIndex((message) => message.role === "custom" && message.customType === WAKE);
    if (opening >= 0 && wake > opening) return { messages: [...event.messages.slice(0, opening), ...event.messages.slice(wake)] };
  });
