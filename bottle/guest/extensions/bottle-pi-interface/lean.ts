import { mkdirSync, writeFileSync } from "node:fs";

/** Token savings that do not change what the agent can do. */

/** Every declared tool's description goes with every model call, so the long ones are declared as one line; TOOL_DOCS keeps each original. */
const SHORT_DESCRIPTIONS: Record<string, string> = {
  read: "Read a file or image; offset/limit for long files.",
  bash: "Run a shell command.",
  edit: "Replace exact, unique text in one file.",
  write: "Create or overwrite a file.",
  cron_create:
    "Schedule a prompt on a 5-field cron in local time (M H DoM Mon DoW); recurring unless recurring: false. Returns the job id and its real next run.",
  cron_list: "List scheduled jobs: ids, schedules, next run times, prompts.",
  cron_delete: "Cancel a scheduled job or a self-paced /loop by id.",
  schedule_wakeup: "In a self-paced /loop only: as the turn's last and only call, set the next run (delaySeconds, reason), or stop: true to end it.",
  Monitor:
    "Run a shell command in the background. Each line it prints reaches you as a message while you work, until it exits, timeout_ms passes or monitor_stop.",
};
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
