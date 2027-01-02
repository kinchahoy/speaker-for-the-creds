import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { Cron } from "croner";
import cronstrue from "cronstrue";
import { z } from "zod";
import type { Agents, ArchivedRun } from "./agents.ts";
import type { AgentFile } from "./grants.ts";

/** A scheduled file's speaker identity, kept across runs so the grants the owner approved once carry over. It holds an agent token, so the file is private. */
const Identities = z.record(z.string(), z.object({ speakerAgentId: z.string(), agentToken: z.string(), granted: z.boolean().optional() }));
export const identityStore = (path: string) => {
  const all = () => (existsSync(path) ? Identities.parse(JSON.parse(readFileSync(path, "utf8"))) : {});
  const save = (next: z.infer<typeof Identities>) => writeFileSync(path, JSON.stringify(next, null, 2), { mode: 0o600 });
  return {
    all,
    get: (id: string) => all()[id],
    set: (id: string, identity: z.infer<typeof Identities>[string]) => save({ ...all(), [id]: identity }),
    drop: (id: string) => save(Object.fromEntries(Object.entries(all()).filter(([key]) => key !== id))),
  };
};

export const local = (date: Date) => date.toLocaleString("sv-SE").slice(0, 16);
const zone = (date: Date) =>
  new Intl.DateTimeFormat("en", { timeZoneName: "short" }).formatToParts(date).find((part) => part.type === "timeZoneName")?.value ?? "";
const human = (cron: string) => cronstrue.toString(cron).replace(/^./, (c) => c.toLowerCase());

/** The first user message of a standing run: which run this is and how the last three went, from the archives of the same name (newest first). */
export const runBlock = (file: AgentFile, past: ArchivedRun[], now = new Date(), event?: string) => {
  const last = past.slice(0, 3).map((run, index) => {
    const minutes = Math.round((Date.parse(run.closedAt) - Date.parse(run.startedAt ?? run.closedAt)) / 60_000);
    const when = local(new Date(run.startedAt ?? run.closedAt)).slice(11);
    const calls = run.modelRequests === undefined ? "" : `, ${run.modelRequests} model calls`;
    return `- #${past.length - index} ${when}, ${minutes} min, ${run.done ? "DONE" : "no DONE"}${calls}${run.summary ? `: ${run.summary}` : ""}`;
  });
  return [
    `${event ? "Event" : "Scheduled"} run ${past.length + 1} of ${file.id} (${event ?? human(file.schedule!)}), started ${local(now)} ${zone(now)}.`,
    ...(last.length ? ["Last runs:", ...last] : []),
  ].join("\n");
};

/** What the CLI shows for a scheduled file. */
export const scheduleInfo = (file: AgentFile) =>
  file.schedule
    ? { schedule: file.schedule, scheduleText: cronstrue.toString(file.schedule), nextRun: new Cron(file.schedule).nextRun()?.toISOString() ?? null }
    : {};

/** True until the day (or time) in `until` has passed. */
export const active = (file: AgentFile, now: Date) => !file.until || Date.parse(file.until) > now.getTime();

type Listener = { keepAlive: () => boolean; stop: () => void; reads?: (resources?: string[]) => void };
export type Subscribe = (path: string) => Promise<Response>;

/** Only the first snapshot may prompt the owner. A revoke or lost link aborts all streams for this grant. */
export const triggerHost = (agents: Agents): TriggerHost => ({
  templates: agents.templates,
  wake: agents.wake.bind(agents),
  watch(resource, reason, listen) {
    let asked = false;
    let stream: AbortController | undefined;
    const stop = () => {
      stream?.abort();
      stream = undefined;
    };
    return {
      keepAlive: () => true,
      stop,
      reads(resources) {
        if (!resources) return stop();
        const allowed = resources.includes(resource);
        if (!asked && !allowed)
          void agents.speaker.request({ want: [`${resource}.read`], duration: "30d", reason }).catch((error: Error) => console.error(error.message));
        asked = true;
        if (!allowed) return stop();
        if (stream) return;
        stream = new AbortController();
        const { signal } = stream;
        listen((path) => agents.speaker.subscribe(resource, path, signal), signal);
      },
    };
  },
});
type TriggerHost = Pick<Agents, "templates" | "wake"> & {
  watch(resource: string, reason: string, listen: (subscribe: Subscribe, signal: AbortSignal) => void): Listener;
};
export type Trigger = (host: TriggerHost) => Listener;

/** Agent files opt into the built-in trigger. Read them anew each minute so edits take effect. */
export const cron: Trigger = ({ templates, wake }) => {
  const job = new Cron("* * * * *", { protect: true, catch: (error) => console.error("scheduler:", error) }, async () => {
    const minute = new Date(Math.floor(Date.now() / 60_000) * 60_000);
    for (const file of templates()) if (file.schedule && new Cron(file.schedule).match(minute)) await wake(file.id);
  });
  return { keepAlive: () => templates().some((file) => file.schedule), stop: () => job.stop() };
};
