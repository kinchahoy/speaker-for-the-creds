import { mkdirSync, writeFileSync } from "node:fs";
import { render } from "./prompts.ts";

/** Token savings that do not change what the agent can do. */

/** Every declared tool's description goes with every model call, so the long ones are declared as one line; TOOL_DOCS keeps each original. */
const SHORT_DESCRIPTIONS: Record<string, string> = Object.fromEntries(
  ["read", "bash", "edit", "write", "cron_create", "cron_list", "cron_delete", "schedule_wakeup", "Monitor"].map((name) => [name, render(`tool-${name}`)]),
);
const TOOL_DOCS = "/work/.tools";

/** The tool loadout with the long descriptions cut to one line; each original is kept in TOOL_DOCS for the agent to read. */
export const prepareLoadout = ({ declared }: { declared: readonly { name: string; description: string }[] }) => {
  mkdirSync(TOOL_DOCS, { recursive: true });
  for (const tool of declared) if (tool.name in SHORT_DESCRIPTIONS) writeFileSync(`${TOOL_DOCS}/${tool.name}.md`, tool.description);
  return { descriptions: SHORT_DESCRIPTIONS };
};

/**
 * Skills are off in a bottle (--no-skills), but extension packages still list theirs, and proper-base adds a block on
 * loading them: drop both, so the system prompt stays SYSTEM.md. Runs after the always-on extensions (loaded first).
 */
export const leanPrompt = (options: { skills?: unknown[]; sections: Record<string, unknown> }) => {
  options.skills = [];
  delete options.sections.proper_base_skills;
};
