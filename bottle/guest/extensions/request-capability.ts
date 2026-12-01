import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { Type } from "@earendil-works/pi-ai";
import { defineTool, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  accessBlock,
  askList,
  changeLines,
  changeMessage,
  filedText,
  known,
  needsRestart,
  pendingKey,
  reply,
  serviceOf,
  toolDescription,
  type CatalogView,
  type Decision,
  type GrantChange,
  type Known,
} from "./reply.ts";

const control = { url: process.env.BOTTLE_CONTROL!, token: process.env.BOTTLE_TOKEN! };
// SPEAKER_TOKEN is a placeholder; the host's speaker door adds the agent's token (and the agent's SSH public key,
// which the host provisions, to every request body).
const speaker = { url: `${process.env.SPEAKER_URL}/_speaker`, token: process.env.SPEAKER_TOKEN! };
const PROMPT = "/etc/bottle/prompt.md";
/** The custom message pi-cc-loop starts a scheduled run with (a cron job's fire or a self-paced /loop tick). */
const WAKE = "pi-cc-loop-tick";
/** Rules, folders, tools and grants: sent once as the session's first message (Pi's system prompt holds one line). */
const BRIEFING = "/etc/bottle/briefing.md";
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
/** What the agent was last told about its access (reply.ts `Known`), kept so a Pi restart neither repeats nor loses a change. */
const KNOWN = "/work/.speaker/known.json";
const FILE_WAIT_S = 3;
/** How often the guest looks for decisions and access changes in speaker's catalog. */
const FOLLOW_MS = 5_000;
/** Bottle's note of what the last restart changed, and the last change this guest told the agent about (/etc/bottle is read-only). */
const CHANGE = "/etc/bottle/change.json";
const REPORTED = "/work/.speaker/last-change-id";
const APPLY_POLL_MS = 2_000;
const APPLY_MAX_MS = 120_000;
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

class SpeakerError extends Error {
  constructor(
    readonly status: number,
    readonly body: Record<string, any>,
  ) {
    super(JSON.stringify(body));
  }
}

/** `wait` holds the reply for up to that many seconds (speaker's Speaker-Wait header). */
const call = async (to: { url: string; token: string }, method: "GET" | "POST", path: string, body?: unknown, signal?: AbortSignal, wait?: number) => {
  const response = await fetch(`${to.url}/${path}`, {
    method,
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${to.token}`,
      ...(wait ? { "speaker-wait": String(wait) } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal,
  });
  const result = (await response.json()) as Record<string, any>;
  if (!response.ok) throw new SpeakerError(response.status, result);
  return result;
};

/** The last assistant text, first 400 characters. `bottle ls` shows it in the LAST MESSAGE column. */
const lastMessage = (entries: { type: string; message?: { role?: string; content?: unknown } }[]) => {
  const content = entries.filter((entry) => entry.type === "message" && entry.message?.role === "assistant").at(-1)?.message?.content;
  const text =
    typeof content === "string"
      ? content
      : Array.isArray(content)
        ? (content as { type: string; text?: string }[])
            .filter((part) => part.type === "text")
            .map((part) => part.text ?? "")
            .join("\n")
        : "";
  // proper-base has the first reply end with a <session_title> line; that is the title, not the message.
  return text.replace(/\s*<session_title>[\s\S]*$/i, "").slice(0, 400);
};

/**
 * Reports progress to bottle and asks speaker for items on the agent's behalf. The owner
 * approves each request in speaker; nothing here grants access.
 */
export default async function (pi: ExtensionAPI) {
  const report = (busy: boolean, summary?: string, title?: string) =>
    void call(control, "POST", "guest/status", { busy, summary, title }).catch(() => undefined);
  // A run spans every model and tool step; Pi settles only when it will not continue on its own.
  let idle = true;
  pi.on("agent_start", () => {
    idle = false;
    report(true);
  });
  pi.on("agent_settled", (_event, ctx) => {
    idle = true;
    report(false, lastMessage(ctx.sessionManager.getBranch()), ctx.sessionManager.getSessionName());
  });
  // Pi's session name (set by the always-on proper-base, or /name) is the task title the owner sees beside the agent.
  pi.on("session_info_changed", (event) => event.name && report(!idle, undefined, event.name));
  let told: Known = existsSync(KNOWN) ? JSON.parse(readFileSync(KNOWN, "utf8")) : { pending: {}, held: [] };
  /** Bumped when the tool changes `told`, so a look at the catalog that began before it is dropped. */
  let filed = 0;
  const remember = (next: Known) => {
    told = next;
    mkdirSync("/work/.speaker", { recursive: true });
    writeFileSync(KNOWN, JSON.stringify(told));
  };
  /** Wakes an idle agent for news it can act on; a mere ending waits for its next turn. */
  const tell = (text: string, wake = true) => {
    if (!idle) pi.sendUserMessage(text, { deliverAs: "steer" });
    else if (!wake) pi.sendMessage({ customType: "speaker", content: text, display: true }, { deliverAs: "nextTurn" });
    else {
      idle = false;
      pi.sendUserMessage(text);
    }
  };
  /** Speaker's catalog without the model's provider service: bottle holds that grant for the model door, and the agent cannot call it. */
  const fetchCatalog = async (signal?: AbortSignal) => {
    const view = (await call(speaker, "GET", "catalog", undefined, signal)) as CatalogView;
    const model = process.env.BOTTLE_MODEL_SERVICE;
    if (!model) return view;
    const keep = (items?: string[]) => items?.filter((item) => serviceOf(item) !== model);
    delete view.services?.[model];
    view.grants = view.grants?.filter((grant) => serviceOf(grant.item) !== model);
    view.requests = view.requests
      ?.map((request) => ({
        ...request,
        want: keep(request.want)!,
        granted: keep(request.granted),
        applying: keep(request.applying),
        denied: keep(request.denied),
      }))
      .filter((request) => request.want.length);
    return view;
  };
  /** Each held service's notes (GET /_speaker/help/<service>), by service. */
  const notes = async (items: string[], signal?: AbortSignal) => {
    const help: Record<string, string> = {};
    for (const service of new Set(items.map(serviceOf).filter(Boolean))) {
      const response = await fetch(`${speaker.url}/help/${service}`, { headers: { authorization: `Bearer ${speaker.token}` }, signal });
      if (response.ok) help[service] = (await response.text()).replace(/^# .*\n+/, "").trim();
    }
    return help;
  };
  /** The tool's reply for a request decided at once, after waiting (up to 2 minutes) for items that apply at once to be in force. */
  const settle = async (decision: Decision & { id?: string }, signal: AbortSignal | undefined) => {
    // Speaker lists a granted item under `applying` until the sandbox reports it in force (ext: and mcp: stay there until Pi restarts).
    const granted = [...(decision.granted ?? []), ...(decision.applying ?? [])];
    const waitFor = granted.filter((item) => !needsRestart(item));
    const applying = (view: CatalogView) => (view.grants ?? []).filter((grant) => grant.applying && waitFor.includes(grant.item)).map((grant) => grant.item);
    let catalog = await fetchCatalog(signal);
    for (const start = Date.now(); applying(catalog).length && Date.now() - start < APPLY_MAX_MS;) {
      await sleep(APPLY_POLL_MS);
      catalog = await fetchCatalog(signal);
    }
    filed++;
    // The look at the catalog during the call's hold may have noted this request as pending; the reply tells this
    // decision, so the next look must not tell it again.
    const { [decision.id ?? ""]: _told, ...pending } = told.pending;
    remember({ pending, held: known(catalog).held });
    const late = applying(catalog);
    return (
      reply({ ...decision, granted }, catalog, await notes(granted, signal)) + (late.length ? `\nNot in force yet after 2 minutes: ${late.join(", ")}.` : "")
    );
  };
  /** Tells the agent each decision and every other change to its access (the owner's own grants in /admin, revokes, expiries). */
  let following = false;
  let waitingSince: number | undefined;
  const follow = async () => {
    if (following) return;
    following = true;
    for (;;) {
      await sleep(FOLLOW_MS);
      try {
        const seen = filed;
        const catalog = await fetchCatalog();
        // Items that apply in the VM are announced once in force, so the message is true when read; after 2 minutes, anyway.
        const fresh = (catalog.grants ?? []).filter((grant) => !told.held.includes(grant.item));
        if (!fresh.some((grant) => grant.applying && !needsRestart(grant.item))) waitingSince = undefined;
        else if (Date.now() - (waitingSince ??= Date.now()) < APPLY_MAX_MS) continue;
        const help = changeLines(told, catalog).length ? await notes(fresh.map((grant) => grant.item)) : {};
        if (seen !== filed) continue;
        const lines = changeLines(told, catalog, help);
        remember(known(catalog));
        if (lines.length)
          tell(
            `[speaker] ${lines.join("\n")}\n\n${accessBlock(catalog)}`,
            lines.some((line) => !line.startsWith("Ended:")),
          );
      } catch {
        // Speaker or the door is unreachable for now; the next look tries again.
      }
    }
  };
  // The access block rides on the briefing and on a restart's change message, so the model reads it once per run, not in every call.
  const withAccess = (text: string) =>
    fetchCatalog().then(
      (catalog) => `${text}\n\n${accessBlock(catalog)}`,
      () => text,
    );
  // Skills are off in a bottle (--no-skills), but extension packages still list theirs, and proper-base adds a block on
  // loading them: drop both, so the system prompt stays SYSTEM.md. Runs after the always-on extensions (loaded first).
  // The tools a grant brought at this restart. An extension with a loader (pi-web-access's web_enable) keeps them out of
  // a session that began without it, so the next run makes them active, after every extension's session_start.
  let granted: string[] = [];
  pi.on("before_agent_start", async (event) => {
    if (granted.length) pi.setActiveTools([...new Set([...pi.getActiveTools(), ...granted.splice(0)])]);
    event.systemPromptOptions.skills = [];
    delete event.systemPromptOptions.sections.proper_base_skills;
    // A wake sees no access news from before it (see "context"), so it starts with the access block as it is now.
    if (event.messageType === "custom" && event.message.customType === WAKE)
      return fetchCatalog().then(
        (catalog) => ({ message: { customType: "speaker", content: accessBlock(catalog), display: false } }),
        () => undefined,
      );
  });
  // Each scheduled wake starts from a fresh context: the model gets the session's opening (briefing, owner prompt) and
  // the latest wake onward, not every earlier wake. The session file and the owner's view keep the whole history.
  pi.on("context", (event) => {
    const opening = event.messages.findIndex((message) => message.role === "assistant");
    const wake = event.messages.findLastIndex((message) => message.role === "custom" && message.customType === WAKE);
    if (opening >= 0 && wake > opening) return { messages: [...event.messages.slice(0, opening), ...event.messages.slice(wake)] };
  });
  pi.on("session_start", async (_event, ctx) => {
    report(false);
    // A fresh session gets the briefing once: with the owner's one-shot prompt it starts the run; without one it waits
    // for the owner's first message. It shows what the agent holds, what waits for the owner (the launch request) and what
    // it can ask for, with the notes of each held service. A restart resumes without replaying either.
    if (!ctx.sessionManager.getBranch().some((entry) => entry.type === "message")) {
      let brief = readFileSync(BRIEFING, "utf8");
      try {
        const catalog = await fetchCatalog();
        remember(known(catalog));
        const help = await notes(told.held);
        brief += [
          "",
          ...Object.entries(help).map(([service, text]) => `## Service ${service}\n\n${text}\n`),
          `## Access now\n\n${accessBlock(catalog)}\n\nYou can ask for:\n${askList(catalog)}`,
        ].join("\n");
      } catch {
        brief += "\n\nSpeaker did not answer at start. `request_capability` with `want: []` lists what you hold and can ask for.";
      }
      if (existsSync(PROMPT)) tell(`${brief}\n\n## Owner prompt\n\n${readFileSync(PROMPT, "utf8")}`);
      else pi.sendMessage({ customType: "bottle-briefing", content: brief, display: false }, { deliverAs: "nextTurn" });
    }
    // After a restart that changed ext:/mcp: grants, tell the agent once what loaded, what did not and what is gone.
    else if (existsSync(CHANGE)) {
      const change = JSON.parse(readFileSync(CHANGE, "utf8")) as GrantChange;
      if (change.id > (existsSync(REPORTED) ? Number(readFileSync(REPORTED, "utf8")) : 0)) {
        mkdirSync("/work/.speaker", { recursive: true });
        writeFileSync(REPORTED, String(change.id));
        granted = change.tools.added;
        void withAccess(
          changeMessage(
            change,
            pi.getAllTools().map((tool) => tool.name),
          ),
        ).then((text) => tell(text));
      }
    }
    void follow();
  });

  pi.registerTool(
    defineTool({
      name: "request_capability",
      label: "Request capability",
      description: toolDescription,
      prepareLoadout: ({ declared }) => {
        mkdirSync(TOOL_DOCS, { recursive: true });
        for (const tool of declared) if (tool.name in SHORT_DESCRIPTIONS) writeFileSync(`${TOOL_DOCS}/${tool.name}.md`, tool.description);
        return { descriptions: SHORT_DESCRIPTIONS };
      },
      parameters: Type.Object({
        want: Type.Array(Type.String(), { description: "Items, written as in the list an empty want returns." }),
        reason: Type.Optional(Type.String({ description: "One sentence for the owner." })),
        duration: Type.Optional(Type.Union(["30m", "1h", "2h", "1d", "30d"].map((v) => Type.Literal(v)))),
      }),
      async execute(_id, params, signal) {
        const done = (text: string, details: object = {}) => ({ content: [{ type: "text" as const, text }], details });
        if (!params.want.length) {
          const view = await fetchCatalog(signal);
          return done(`${accessBlock(view)}\n\nYou can ask for:\n${askList(view)}`);
        }
        // Optional only so `want: []` needs neither; a real request has both.
        if (!params.reason || !params.duration) return done("Not requested: reason and duration are required when want is not empty.");
        const key = pendingKey(params.want);
        const waiting = Object.entries(told.pending).find(([, want]) => pendingKey(want) === key);
        if (waiting) return done(filedText(waiting[0], true));
        let decision: Decision & { id?: string };
        try {
          decision = (await call(speaker, "POST", "requests", params, signal, FILE_WAIT_S)) as typeof decision;
        } catch (error) {
          if (error instanceof SpeakerError && error.status === 400)
            return done(`Not requested: ${error.body.message ?? error.message}\n\nYou can ask for:\n${askList(await fetchCatalog(signal))}`);
          throw error;
        }
        if (decision.status !== "pending") return done(await settle(decision, signal), decision);
        filed++;
        remember({ ...told, pending: { ...told.pending, [decision.id ?? "(no id)"]: params.want } });
        return done(filedText(decision.id ?? "(no id)"), decision);
      },
    }),
  );
}
