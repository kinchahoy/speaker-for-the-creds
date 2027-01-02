import { createHash, randomBytes } from "node:crypto";
import { appendFileSync, copyFileSync, createReadStream, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { open, statfs } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { hostname } from "node:os";
import { dirname, join } from "node:path";
import { stringify as stringifyYaml } from "yaml";
import { z } from "zod";
import { transition } from "../../speaker/lifecycle.ts";
import { availableModels, findModel, modelServices, modelSwitcher, plugins, type Config } from "./config.ts";
import { note } from "./plugin.ts";
import { boot, type Boot, type Guest, type Live } from "./sandbox.ts";
import { active, runBlock, identityStore, triggerHost, type Trigger } from "./standing.ts";
import { expandHome, givenAtLaunch, loadAgentFiles, launchRequest, type AgentFile, proxyHosts, siteRef, StatusError, unexpired } from "./grants.ts";
import { grantChange, pi, sessionPath, writeGrantChange, writeGuestConfig, type Catalog } from "./pi.ts";
import { speakerCa, speakerClient, watchGrants, type Grant, type Snapshot } from "./speaker.ts";

/**
 * An agent's lifecycle. `starting` until Pi first runs, or `awaiting-grant` while a one-shot agent waits for its hosted
 * model's speaker service grant (Pi has not started); then `idle` and `busy` as the guest reports; `reconfiguring` while Pi restarts with
 * new MCP servers or extensions; `closing` while it is archived. `start-failed` means Pi never started; `pi-exited` means Pi quit on its own and attach restarts it; `pi-down` means
 * a restart failed after Pi had run, so it has a transcript to export. A failed close ends in `failed-archive` with the
 * work tree kept.
 */
const agentTable = {
  starting: { ready: "idle", wait: "awaiting-grant", fail: "start-failed", close: "closing" },
  "awaiting-grant": { start: "starting", close: "closing" },
  idle: { work: "busy", rest: "idle", reconfigure: "reconfiguring", exit: "pi-exited", close: "closing" },
  busy: { work: "busy", rest: "idle", exit: "pi-exited", close: "closing" },
  reconfiguring: { ready: "idle", fail: "pi-down", close: "closing" },
  "pi-down": { close: "closing" },
  "pi-exited": { resume: "idle", close: "closing" },
  "start-failed": { close: "closing" },
  closing: { archive: "archived", archiveFailed: "failed-archive" },
  archived: {},
  "failed-archive": {},
} as const;
type AgentState = keyof typeof agentTable;
type AgentEvent = { [S in AgentState]: keyof (typeof agentTable)[S] }[AgentState];
export const closed = (agent: Pick<Agent, "state">) => ["closing", "archived", "failed-archive"].includes(agent.state);

const ArchivedAgent = z.object({
  id: z.string(),
  name: z.string(),
  state: z.string(),
  model: z.string(),
  closedAt: z.string(),
  startedAt: z.string().optional(),
  modelRequests: z.number().optional(),
  done: z.boolean().optional(),
  summary: z.string().optional(),
});
export type ArchivedRun = z.infer<typeof ArchivedAgent>;
/** The newest finished agents, read from their archive folders (<time>--<name>--<id>): each one's final agent.json plus its folder's name under outputRoot. */
export const finishedAgents = (outputRoot: string, count = 5) =>
  readdirSync(outputRoot)
    .sort()
    .reverse()
    .flatMap((folder) => {
      const outputDir = join(outputRoot, folder);
      try {
        return [{ ...ArchivedAgent.parse(JSON.parse(readFileSync(join(outputDir, "_control", "agent.json"), "utf8"))), outputDir: folder }];
      } catch {
        return []; // a live agent's folder has no agent.json yet
      }
    })
    .slice(0, count);
/** Standing runs reuse one speaker identity per agent file, and an agent that got its own schedule keeps its identity too. */
const keepsIdentity = (agent: Pick<Agent, "standing" | "scheduled">) => agent.standing !== undefined || Boolean(agent.scheduled);

/** Pi never ran in these states, so there is no session to quit or export. */
const neverRan = (agent: Pick<Agent, "state">) => agent.state === "start-failed" || agent.state === "awaiting-grant";

export type Agent = {
  id: string;
  name: string;
  slug: string;
  state: AgentState;
  templateId: string;
  /** The owner answers questions at the terminal; see attendedFor. */
  attended: boolean;
  model: string;
  /** Bottle's per-agent token for the guest's control calls (the guest sees it as BOTTLE_TOKEN). */
  guestToken: string;
  speakerAgentId: string;
  /** The agent's token at speaker. It stays on the host: the guest only has a placeholder for it (SPEAKER_TOKEN). */
  agentToken: string;
  startedAt: string;
  deadline: string;
  workDir: string;
  outputDir: string;
  guestConfigDir: string;
  prompt?: string;
  /** A standing agent's own prompt (the agent file's body), in Pi's system prompt; set for scheduled runs, which reuse one speaker identity per file. */
  standing?: string;
  /** The scheduler takes over failure reporting once create returns, after any startup cleanup. */
  onFailure?: (reason: "Ended without DONE" | "Could not archive") => void;
  /** Set once the agent's schedule grant became an agent file: its speaker identity outlives this run. */
  scheduled?: boolean;
  /** Pi's session file, as the guest and the host see it: in the agent's space for a resumed standing run, else in the VM's work folder. */
  session: { guest: string; host: string };
  transcript?: boolean;
  lastMessage?: string;
  /** A short task title: what Pi named its session. */
  title?: string;
  /** The deadline and the DONE watch; the close path clears them. */
  timers: Set<NodeJS.Timeout>;
  /** Work in flight, shared by concurrent callers: the archive and the next Pi restart. */
  jobs: { close?: Promise<void>; restart?: Promise<void> };
  /** The latest speaker snapshot for this agent's speaker record. */
  grants: Grant[];
  /** The MCP servers Pi started with. */
  mcpRunning: string[];
  /** The catalog extensions Pi started with. */
  extRunning: string[];
  /** Extensions the template gave at launch, outside speaker (see givenAtLaunch); Pi always loads them. */
  launchExt: string[];
  /** The id of the latest grant change written for the guest (see grantChange). */
  changeId: number;
  live: Live;
  guest: Guest;
};

type Entry = { path: string; bytes?: number; sha256?: string; type: "file" | "directory" | "symlink" | "other" };
// Only inspect guest files after the VM has stopped. Hash one file at a time, including sparse files.
async function walk(root: string, prefix = "", files: Entry[] = []) {
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const path = join(root, entry.name);
    const relative = join(prefix, entry.name);
    if (entry.isDirectory()) {
      files.push({ path: relative, type: "directory" });
      await walk(path, relative, files);
    } else if (entry.isFile()) {
      const hash = createHash("sha256");
      for await (const chunk of createReadStream(path)) hash.update(chunk);
      files.push({ path: relative, bytes: lstatSync(path).size, sha256: hash.digest("hex"), type: "file" });
    } else files.push({ path: relative, type: entry.isSymbolicLink() ? "symlink" : "other" });
  }
  return files;
}

const regular = (path: string) => lstatSync(path, { throwIfNoEntry: false })?.isFile();

/**
 * Writes a closed agent's trusted records into `<outputDir>/_control`: the Pi session, agent.json,
 * policy-events.jsonl and the artifacts manifest. (The model door has already appended model-calls.jsonl there.)
 */
async function writeArchive(agent: Agent, status: "archived" | "failed-archive", error?: string) {
  const control = `${agent.outputDir}/_control`;
  const closedAt = new Date().toISOString();
  const copy = (path: string, name: string) => {
    // The guest can replace the session directory itself with a link.
    const stat = lstatSync(dirname(path), { throwIfNoEntry: false })?.isDirectory() && lstatSync(path, { throwIfNoEntry: false });
    if (!stat || !stat.isFile() || stat.size > 256 * 1024 ** 2) note(agent.live, `Skipped ${name}: unavailable, non-regular or over 256 MiB`);
    else copyFileSync(path, join(control, name));
  };
  copy(agent.session.host, "pi-session.jsonl");
  if (agent.transcript) copy(join(agent.workDir, "transcript.html"), "transcript.html");
  const lines = (records: object[]) => records.map((record) => JSON.stringify(record)).join("\n");
  const { id, name, slug, templateId, attended, speakerAgentId, model, startedAt, deadline } = agent;
  const doneFile = `${agent.outputDir}/artifacts/DONE`;
  const done = Boolean(regular(doneFile));
  let message = agent.lastMessage ?? "";
  if (done) {
    await using file = await open(doneFile);
    const { buffer, bytesRead } = await file.read(Buffer.alloc(4096));
    message = buffer.toString("utf8", 0, bytesRead);
  }
  const summary = message.trim().split("\n")[0]!.slice(0, 100);
  const modelRequests = agent.live.modelRequests;
  const record = {
    id,
    name,
    slug,
    state: status,
    templateId,
    attended,
    speakerAgentId,
    model,
    startedAt,
    deadline,
    closedAt,
    modelRequests,
    done,
    summary,
    ...(error ? { error } : {}),
  };
  writeFileSync(`${control}/agent.json`, JSON.stringify(record, null, 2));
  writeFileSync(`${control}/policy-events.jsonl`, lines(agent.live.events));
  const manifest = { closed: status === "archived", files: await walk(`${agent.outputDir}/artifacts`), ...(error ? { error } : {}) };
  writeFileSync(`${control}/manifest.json`, JSON.stringify(manifest, null, 2));
  return done;
}

const slugify = (name: string) =>
  name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 32) || "agent";
const stamp = (date: Date) => date.toISOString().slice(0, 16).replace("T", "_").replace(":", "");
const differs = (wanted: string[], running: string[]) => wanted.length !== running.length || wanted.some((id) => !running.includes(id));

type GrantKind = "http" | "folder" | "site" | "ext" | "mcp";
const grantKind = ({ share, grant: { resource } }: Grant): GrantKind => {
  if (share !== undefined) return "folder";
  return resource === "site" || resource === "ext" || resource === "mcp" ? resource : "http";
};

const param = ({ grant }: Grant, key: string) => {
  const value = grant.params[key];
  return typeof value === "string" ? value : "";
};
const grantParamId = (grant: Grant) => param(grant, "id");

/**
 * The grants in effect for an agent, as speaker should hear them: site, http and folder grants apply the moment they
 * are installed; an MCP server or extension only once Pi has restarted with it.
 */
const inForce = (grants: Grant[], running: { mcp: string[]; ext: string[] }) =>
  unexpired(grants)
    .filter((grant) => {
      const kind = grantKind(grant);
      return (kind !== "mcp" || running.mcp.includes(grantParamId(grant))) && (kind !== "ext" || running.ext.includes(grantParamId(grant)));
    })
    .map((grant) => grant.id);

/** Speaker failing is not the owner's mistake: it answers 502. */
const upstream = <T>(call: Promise<T>) =>
  call.catch((error: Error) => {
    throw new StatusError(502, error.message);
  });

/** A model role, id or alias (default: the first configured model) as its full id; unknown names fail with the choices. */
const resolveModel = (config: Config, wanted?: string) => {
  const models = availableModels(config);
  if (wanted === undefined) return models[0]!;
  const found = findModel(config, wanted);
  if (!found)
    throw new StatusError(
      400,
      `model ${wanted} is not configured; use one of: ${[...Object.keys(config.roles), ...models.map((entry) => (entry.alias ? `${entry.alias} (${entry.id})` : entry.id))].join(", ")}`,
    );
  return found;
};

export const NewAgent = z.strictObject({
  name: z.string().min(1).max(80).optional(),
  template: z.string(),
  model: z.string().optional(),
  /** A one-shot launch: the service submits this prompt once Pi is ready. */
  prompt: z.string().trim().min(1).max(20_000).optional(),
  /** Whether the owner is at the terminal to answer questions; defaults to attended (the CLI sends false for a detached run). */
  attended: z.boolean().optional(),
  /** Calendar hours until the service archives the agent; the template's maxRuntimeHours caps it. */
  hours: z.number().positive().optional(),
  /** Compact Pi's context once it passes this many tokens (needs the model's contextWindow); the template's compactAt is the default. */
  compactAt: z.number().int().positive().optional(),
  /** Speaker shares to ask for on the launch card, `<share>[:rw]`. */
  shares: z
    .array(z.string().regex(/^[a-zA-Z0-9_-]+(:rw)?$/, "a share name, optionally :rw"))
    .max(10)
    .optional(),
});

export class Agents {
  readonly byId = new Map<string, Agent>();
  readonly byGuestToken = new Map<string, Agent>();
  readonly #report: ReturnType<typeof watchGrants>;
  readonly #boot: Boot;
  readonly #triggers: ReturnType<Trigger>[];
  #requests: Snapshot["requests"] = [];
  readonly #identities: ReturnType<typeof identityStore>;
  #ready = new Set<string>();
  #grants: Grant[] = [];
  readonly speaker: ReturnType<typeof speakerClient>;
  readonly config: Config;
  catalog: Catalog;

  /** `vm` starts an agent's VM; tests pass a stand-in. */
  constructor(config: Config, catalog: Catalog, hostToken: string, vm: Boot = boot) {
    this.config = config;
    this.catalog = catalog;
    this.#boot = vm;
    this.speaker = speakerClient(config, hostToken);
    this.#identities = identityStore(`${config.stateRoot}/standing.json`);
    const host = triggerHost(this);
    this.#triggers = plugins(config).triggers.map((start) => start(host));
    this.#report = watchGrants(config, hostToken, (snapshot) => this.#onSnapshot(snapshot), catalog);
  }

  list = () => [...this.byId.values()];
  /** The agent files, read from agentsDir on every call so edits apply without a restart. */
  templates = () => loadAgentFiles(this.config.agentsDir);
  /** Swaps in a re-read catalog and tells speaker. Running agents keep the extensions they loaded; grants are applied against the new catalog from the next snapshot. */
  reloadCatalog = (catalog: Catalog) => {
    this.catalog = catalog;
    this.#report.catalog(catalog);
  };
  keepAlive = () => this.occupied().length > 0 || this.#triggers.some((t) => t.keepAlive());
  stopTriggers = () => this.#triggers.splice(0).forEach((trigger) => trigger.stop());
  stop = () => {
    this.stopTriggers();
    this.#report.stop();
  };
  /** One line on the link to speaker. */
  speakerStatus = () => this.#report.status();
  get = (id: string) => {
    const agent = this.byId.get(id);
    if (!agent) throw new StatusError(404, `no active agent ${id}`);
    return agent;
  };
  #move = (agent: Agent, event: AgentEvent) => {
    agent.state = transition<AgentState, AgentEvent>("agent", agentTable, agent.state, event);
  };
  /** Sends speaker each agent's title; it only goes out when a title changed. */
  reportTitles = () => this.#report.titles(Object.fromEntries(this.list().flatMap((agent) => (agent.title ? [[agent.speakerAgentId, agent.title]] : []))));
  /** The guest reports Pi working or resting; only an idle or busy agent follows it. */
  report = (agent: Agent, busy: boolean) => {
    if (agent.state === "idle" || agent.state === "busy") this.#move(agent, busy ? "work" : "rest");
  };

  // Reserve a slot and name before waiting for a cold model or VM. Events and the clock can arrive together.
  #launching = new Set<Pick<Agent, "id" | "name" | "slug" | "model">>();
  occupied = (includeClosing = false) => [
    ...this.#launching,
    ...this.list().filter((agent) => !closed(agent) || (includeClosing && agent.state === "closing")),
  ];

  async create(input: z.infer<typeof NewAgent> & { standing?: AgentFile }): Promise<Agent> {
    const occupied = this.occupied();
    if (occupied.length >= this.config.maxAgents) throw new StatusError(409, `already running ${this.config.maxAgents} agents`);
    const template = input.standing ?? this.templates().find(({ id }) => id === input.template);
    if (!template) throw new StatusError(400, `no template ${input.template}`);
    const name = input.name ?? template.id;
    const { id: model, contextWindow } = resolveModel(this.config, input.model ?? template.model);
    const switcher = modelSwitcher(this.config);
    if (switcher && model.startsWith(switcher.prefix)) {
      const conflict = occupied.find((agent) => agent.model.startsWith(switcher.prefix) && agent.model !== model);
      if (conflict)
        throw new StatusError(409, `local model is locked to ${conflict.model.slice(switcher.prefix.length)} by agent ${conflict.name} (${conflict.id})`);
    }
    const slug = slugify(name);
    // Two live agents with one name would share /space/current read-write.
    const sameName = occupied.find((agent) => agent.slug === slug);
    if (sameName) throw new StatusError(409, `agent ${sameName.name} (${sameName.id}) is already running under the name ${slug}; stop it or pass --name`);
    const id = randomBytes(4).toString("hex");
    using slot = new DisposableStack();
    const reservation = { id, name, slug, model };
    this.#launching.add(reservation);
    slot.defer(() => this.#launching.delete(reservation));
    const prompt = input.prompt ?? template.prompt;
    const standing = input.standing ? (template.prompt ?? "") : undefined;
    const attended = input.attended ?? true;
    const compactAt = input.compactAt ?? template.compactAt;
    if (compactAt !== undefined && (!contextWindow || compactAt >= contextWindow))
      throw new StatusError(
        400,
        contextWindow
          ? `compactAt ${compactAt} must be below the model's contextWindow ${contextWindow}`
          : `compactAt needs a contextWindow for ${model} in the bottle config`,
      );
    const resume = Boolean(input.standing) && template.mode === "resume";
    if (resume && !this.config.agentSpace)
      throw new StatusError(400, `${template.id} has mode: resume, which keeps Pi's session in the agent space; set agentSpace in the bottle config`);
    const modelNeeds = this.#modelService(model);
    const startupNeeds = prompt ? modelNeeds : [];
    await plugins(this.config).hooks.callHook("agent:launch:before", { model });
    // The agent space: this agent's own folder (by name, so a relaunch finds its state) read-write, every agent's read-only.
    const space = this.config.agentSpace && expandHome(this.config.agentSpace);
    if (space) mkdirSync(`${space}/${slug}/.pi`, { recursive: true });
    // Every other folder is a speaker share (`folder:<share>`), asked for on the launch card and mounted by its grant.
    const folders = space
      ? [
          { path: `${space}/${slug}`, writable: true, mount: "/space/current" },
          { path: space, writable: false, mount: "/input/archived-ignore" },
        ]
      : [];
    const shareItems = (input.shares ?? []).map((share) => {
      const [name, mode] = share.split(":");
      return `${name}.${mode === "rw" ? "write" : "read"}`;
    });
    const launchExt = givenAtLaunch(template, this.catalog.extensions);
    const hours = input.hours ?? template.limits.maxRuntimeHours;
    if (hours > template.limits.maxRuntimeHours)
      throw new StatusError(400, `template ${template.id} limits an agent to ${template.limits.maxRuntimeHours} hours`);
    for (const [root, GiB, label] of [
      [this.config.stateRoot, template.limits.workGiB, "state"],
      [this.config.outputRoot, 1, "output"],
    ] as const) {
      const disk = await statfs(root);
      if (disk.bavail * disk.bsize < GiB * 1024 ** 3) throw new Error(`the ${label} filesystem has less than ${GiB} GiB free`);
    }

    const workDir = `${this.config.stateRoot}/agents/${id}/work`;
    const guestConfigDir = `${this.config.stateRoot}/agents/${id}/guest-config`;
    const outputDir = `${this.config.outputRoot}/${stamp(new Date())}--${slug}--${id}`;
    for (const dir of [`${workDir}/.pi-session`, `${outputDir}/artifacts`, `${outputDir}/_control`]) mkdirSync(dir, { recursive: true });
    const live: Live = {
      hosts: [],
      proxyHosts: [],
      shares: new Map(),
      events: [],
      modelRequests: 0,
      maxModelRequests: template.limits.maxModelRequests,
      modelTokens: 0,
      maxModelTokens: template.limits.maxModelTokens,
      modelCapNoted: false,
    };
    note(live, `agent launched ${attended ? "attended" : "unattended"} from template ${template.id}`);
    for (const folder of folders) note(live, `mounted ${folder.path} at ${folder.mount} ${folder.writable ? "read-write" : "read-only"}`);
    if (launchExt.length) note(live, `given at launch by template ${template.id}: ${launchExt.map((id) => `ext:${id}`).join(", ")}`);
    const guestToken = randomBytes(24).toString("hex");
    // The agent's label is the agent as the owner would say it: the launch name, else the template's label.
    const reused = input.standing ? this.#identities.get(template.id) : undefined;
    const speakerAgent = reused
      ? { id: reused.speakerAgentId, agentToken: reused.agentToken }
      : await upstream(
          this.speaker.createAgent(
            input.name ?? template.label,
            `${model} · Pi on ${hostname()}`,
            launchExt.map((id) => `ext:${id}`),
            template.id,
            startupNeeds,
          ),
        );
    if (input.standing && !reused) this.#identities.set(template.id, { speakerAgentId: speakerAgent.id, agentToken: speakerAgent.agentToken });
    // A reused identity may already hold ext/mcp grants: start Pi with them so the first snapshot changes nothing.
    const held = this.#mine(this.#grants, { speakerAgentId: speakerAgent.id, live });
    const loadout = this.#desired({ grants: held, launchExt });
    let guest: Guest;
    try {
      // Speaker's proxy certificate, fetched once for the guest's trust store.
      const ca = this.config.speaker.proxyPort === undefined ? undefined : await upstream(speakerCa(this.config));
      writeGuestConfig(
        guestConfigDir,
        this.config,
        this.catalog,
        {
          name,
          model,
          prompt,
          standing,
          resume,
          reserveTokens: compactAt && contextWindow ? contextWindow - compactAt : undefined,
          attended,
          folders: folders.map((folder) => folder.mount),
        },
        loadout.mcp,
        loadout.ext,
      );
      guest = await this.#boot(
        this.config,
        live,
        template.limits,
        { work: workDir, artifacts: `${outputDir}/artifacts`, guestConfig: guestConfigDir, modelCalls: `${outputDir}/_control/model-calls.jsonl`, folders },
        {
          BOTTLE_TOKEN: guestToken,
          PI_OFFLINE: "1",
          PI_TELEMETRY: "0",
          PI_SKIP_VERSION_CHECK: "1",
          PI_PROGRAM_STATUS: "1",
          // pi-subagents, always on in the image, kept small: 2 children per delegation and no nesting. pi.ts holds their model to the agent's own.
          PI_SUBAGENT_MAX_SPAWNS_PER_RUN: "2",
          PI_SUBAGENT_MAX_DEPTH: "1",
          // The model's provider service, which the guest leaves out of what it shows the agent (the grant is bottle's).
          BOTTLE_MODEL_SERVICE: (() => {
            const firstModelGrant = this.#modelService(model)[0];
            return typeof firstModelGrant === "string" ? (firstModelGrant.split(".")[0] ?? "") : (firstModelGrant?.resource ?? "");
          })(),
        },
        { url: this.config.speaker.url, agentToken: speakerAgent.agentToken, ca },
      );
    } catch (error) {
      rmSync(`${this.config.stateRoot}/agents/${id}`, { recursive: true, force: true });
      rmSync(outputDir, { recursive: true, force: true });
      if (!input.standing) await this.speaker.deleteAgent(speakerAgent.id).catch(() => undefined); // the boot error is the one to report
      throw error;
    }

    const agent: Agent = {
      id,
      name,
      slug,
      state: "starting",
      templateId: template.id,
      attended,
      prompt,
      ...(standing !== undefined && { standing }),
      session: resume
        ? { guest: sessionPath(true), host: `${space}/${slug}/.pi/session.jsonl` }
        : { guest: sessionPath(false), host: `${workDir}/.pi-session/agent.jsonl` },
      model,
      guestToken,
      speakerAgentId: speakerAgent.id,
      agentToken: speakerAgent.agentToken,
      startedAt: new Date().toISOString(),
      deadline: new Date(Date.now() + hours * 3_600_000).toISOString(),
      workDir,
      outputDir,
      guestConfigDir,
      timers: new Set(),
      jobs: {},
      grants: held,
      mcpRunning: loadout.mcp,
      extRunning: loadout.ext,
      launchExt,
      changeId: 0,
      live,
      guest,
    };
    slot.dispose();
    this.byId.set(id, agent);
    this.byGuestToken.set(guestToken, agent);
    // A launch prompt is sent once, to a fresh session: if the hosted model's service were not granted yet, that first
    // turn would fail for good. Pi then starts when the grant arrives (see #startWhenGranted).
    const awaitGrant = startupNeeds.length > 0;
    try {
      // The template's want list is the agent's first request. A hosted model's speaker service is asked for here too.
      const first = launchRequest(template, agent.speakerAgentId, [...modelNeeds, ...shareItems], launchExt);
      // Speaker skips items a reused identity already holds (and answers "granted" with no card when all are).
      if (first) await upstream(this.speaker.request({ ...first, ...(guest.sshKey ? { sshKey: guest.sshKey } : {}) }));
      if (!awaitGrant) await pi.start(guest);
    } catch (error) {
      note(live, `Pi start failed: ${(error as Error).message}`);
      if (agent.state === "starting") this.#move(agent, "fail"); // a stop during the launch already owns the agent
      await this.close(agent).catch(() => undefined); // the launch error is the one the owner needs
      throw error;
    }
    if (agent.state !== "starting") return agent; // a stop during the launch already owns the agent
    this.#move(agent, awaitGrant ? "wait" : "ready");
    // The grant may have come in a snapshot while the agent was still starting.
    this.#startWhenGranted(agent);
    if (prompt) {
      note(live, `owner launch prompt queued; archival at ${agent.deadline}`);
      // A one-shot agent ends when the agent writes DONE to /output; the archive records it.
      agent.timers.add(
        setInterval(() => {
          if (!this.done(agent)) return;
          note(live, "agent wrote DONE");
          this.close(agent).catch(() => undefined); // close records a failed archive in the agent state
        }, 15_000).unref(),
      );
    }
    this.#apply(agent);
    // Pi can exit on its own (a crash, /quit) and then reports nothing, so an agent would stay busy forever: check, and say so.
    agent.timers.add(
      setInterval(async () => {
        const watching = () => (agent.state === "idle" || agent.state === "busy") && !agent.jobs.restart;
        if (!watching() || (await pi.running(guest).catch(() => true)) || !watching()) return; // a restart or close during the await owns the agent
        note(live, "Pi exited");
        agent.lastMessage = "Pi exited; attach to restart it on the same session";
        this.#move(agent, "exit");
      }, 30_000).unref(),
    );
    agent.timers.add(
      setTimeout(() => {
        note(live, "deadline reached");
        this.close(agent).catch(() => undefined);
      }, hours * 3_600_000).unref(),
    );
    await plugins(this.config).hooks.callHook("agent:launch:after", agent);
    return agent;
  }

  /** The speaker items an agent on `model` needs before Pi starts (a hosted model's scope of its provider's service). */
  #modelService = (model: string) => plugins(this.config).sources.flatMap((source) => source.grants?.(model) ?? []);

  /** Whether bottle can enforce a grant: speaker's grants are checked against what this host offers. */
  #supported = (grant: Grant) => {
    const kind = grantKind(grant);
    const checks: Record<GrantKind, () => boolean> = {
      http: () => !grant.proxyHosts?.length || proxyHosts.safeParse(grant.proxyHosts).success,
      folder: () => Boolean(grant.share),
      site: () => siteRef.safeParse(param(grant, "host")).success,
      mcp: () => Object.hasOwn(this.catalog.mcps, grantParamId(grant)),
      ext: () => Object.hasOwn(this.catalog.extensions, grantParamId(grant)),
    };
    return checks[kind]();
  };

  /** The grants in a snapshot that belong to this agent and that bottle supports. */
  #mine(grants: Grant[], agent: Pick<Agent, "speakerAgentId" | "live">) {
    return grants.filter((grant) => {
      if (grant.agentId !== agent.speakerAgentId || grant.grant.resource === "schedule") return false;
      const supported = this.#supported(grant);
      if (!supported) note(agent.live, `skipped unsupported grant ${grant.id}: ${grant.item}`);
      return supported;
    });
  }

  /** Replaces every agent's grants with a speaker snapshot, then reports what is in effect. */
  #onSnapshot({ grants, requests, ready, silent, hostReads }: Snapshot) {
    for (const trigger of this.#triggers) trigger.reads?.(silent ? undefined : hostReads);
    this.#requests = requests;
    this.#ready = new Set(ready);
    this.#grants = grants;
    for (const agent of this.byId.values()) {
      const mine = this.#mine(grants, agent);
      const key = (set: Grant[]) => JSON.stringify(set.map((grant) => grant.id).sort());
      if (key(mine) !== key(agent.grants)) {
        appendFileSync(`${agent.outputDir}/_control/grants.jsonl`, `${JSON.stringify({ at: new Date().toISOString(), grants: mine })}\n`);
        note(agent.live, `grants now: ${mine.map((grant) => grant.item).join(", ") || "none"}`);
      }
      agent.grants = mine;
      this.#apply(agent);
      this.#startWhenGranted(agent);
    }
    this.#reportApplied();
    if (!silent) this.#schedules(grants);
  }

  /**
   * A schedule grant on a live agent becomes the agent file `<name>.md`: the agent's template, the schedule, and its launch
   * prompt as the body. The agent's speaker identity is kept for the scheduler, so its grants (this one too) carry over. When
   * the grant is gone from speaker's snapshot, bottle deletes the file it wrote and forgets the identity. Only real snapshots can revoke schedules.
   */
  #schedules(grants: Grant[]) {
    const live = grants.filter((grant) => grant.grant.resource === "schedule");
    for (const agent of this.byId.values())
      for (const grant of live.filter((entry) => entry.agentId === agent.speakerAgentId && !this.#scheduleSeen.has(entry.id))) {
        this.#scheduleSeen.add(grant.id);
        try {
          this.#writeSchedule(agent, grant);
        } catch (error) {
          note(agent.live, `schedule refused: ${(error as Error).message}`);
        }
      }
    for (const [id, identity] of Object.entries(this.#identities.all()))
      if (identity.granted && !live.some((grant) => grant.agentId === identity.speakerAgentId)) {
        rmSync(join(expandHome(this.config.agentsDir), `${id}.md`), { force: true });
        this.#identities.drop(id);
        console.log(`schedule for ${id} ended: its grant is gone, so the agent file was deleted`);
      }
  }

  #scheduleSeen = new Set<string>();

  #writeSchedule(agent: Agent, grant: Grant) {
    const { cron, compactAt } = grant.grant.params;
    if (agent.standing !== undefined) throw new Error("a scheduled run is already on a schedule");
    if (!agent.prompt) throw new Error("the agent had no launch prompt, so there is nothing to run on a schedule");
    if (!Array.isArray(cron)) throw new Error("the grant has no cron");
    const file = join(expandHome(this.config.agentsDir), `${agent.slug}.md`);
    if (existsSync(file)) throw new Error(`${agent.slug}.md already exists in the agents folder`);
    const { id: _id, file: _file, prompt: _prompt, ...template } = this.templates().find((entry) => entry.id === agent.templateId)!;
    const front = {
      ...template,
      schedule: cron.join(" "),
      mode: grant.grant.params.mode === "resume" ? "resume" : "fresh",
      ...(compactAt && { compactAt: Number(compactAt) }),
      ...(grant.expiresAt && { until: grant.expiresAt }),
    };
    writeFileSync(file, `---\n${stringifyYaml(front)}---\n\n${agent.prompt}\n`);
    this.#identities.set(agent.slug, { speakerAgentId: agent.speakerAgentId, agentToken: agent.agentToken, granted: true });
    agent.scheduled = true;
    note(agent.live, `scheduled: ${agent.slug}.md written (${front.schedule}, ${front.mode}); this run ends as usual`);
  }

  /** Reports to speaker which grants are in force (see inForce). */
  #reportApplied() {
    this.#report(this.list().flatMap((agent) => inForce(agent.grants, { mcp: agent.mcpRunning, ext: agent.extRunning })));
  }

  /** An agent awaiting its hosted model's service starts Pi once speaker shows the grant. */
  #startWhenGranted(agent: Agent) {
    if (agent.state !== "awaiting-grant") return;
    if (this.#ready.has(agent.speakerAgentId)) void this.#restartAtIdle(agent);
  }

  #granted = (grants: Grant[], kind: GrantKind) => grants.filter((grant) => grantKind(grant) === kind);
  /** The host-side policy derived from one validated speaker snapshot. */
  #desired(agent: Pick<Agent, "grants" | "launchExt">) {
    const grants = unexpired(agent.grants);
    const ofKind = (kind: GrantKind) => this.#granted(grants, kind);
    const reserved = modelServices(this.config);
    const mcp = ofKind("mcp").map(grantParamId);
    const ext = ofKind("ext").map(grantParamId);
    const known = <T>(ids: string[], entries: Record<string, T>) => [...new Set(ids)].filter((id) => Object.hasOwn(entries, id));
    const shares = new Map<string, { expiresAt: string | null; writable: boolean }>();
    for (const grant of ofKind("folder")) {
      const share = grant.share!;
      const writable = Boolean(grant.writable);
      if (!shares.has(share) || writable) shares.set(share, { expiresAt: grant.expiresAt, writable });
    }
    return {
      proxyHosts: ofKind("http")
        .filter((grant) => grant.proxyHosts?.length && !reserved.includes(grant.grant.resource))
        .map((grant) => ({ name: grant.grant.resource, hosts: proxyHosts.parse(grant.proxyHosts), expiresAt: grant.expiresAt })),
      // Extension grants also open egress to their declared sites; proxy hosts go through Speaker's proxy instead.
      hosts: [
        ...ofKind("site").map((grant) => ({ host: param(grant, "host"), expiresAt: grant.expiresAt })),
        ...ofKind("ext").flatMap((grant) => (this.catalog.extensions[grantParamId(grant)]?.sites ?? []).map((host) => ({ host, expiresAt: grant.expiresAt }))),
      ],
      shares,
      mcp: known(mcp, this.catalog.mcps),
      ext: known([...(agent.launchExt ?? []), ...ext], this.catalog.extensions),
    };
  }

  /** Replaces the live agent view from one desired policy. Egress, mounts, and Pi's next config share the same snapshot. */
  #apply(agent: Agent) {
    const desired = this.#desired(agent);
    agent.live.proxyHosts = desired.proxyHosts;
    agent.live.hosts = desired.hosts;
    agent.live.shares = desired.shares;
    // Pi loads MCP servers and extensions only at start, so a changed set restarts it at the next idle boundary.
    const changed = differs(desired.mcp, agent.mcpRunning) || differs(desired.ext, agent.extRunning);
    if (changed && (agent.state === "idle" || agent.state === "busy")) void this.#restartAtIdle(agent);
  }

  /** An event can start an owner-written file, never a schedule created by an agent's grant. */
  async wake(id: string, event?: string) {
    const trigger = event ? `event ${event}` : "scheduled run";
    try {
      const file = this.templates().find((file) => file.id === id);
      if (!file || (event && this.#identities.get(id)?.granted)) throw new Error(`no owner-written agent file for ${id}`);
      if ((!event && !file.schedule) || !active(file, new Date())) return;
      const slug = slugify(id);
      if (this.occupied(true).some((agent) => agent.slug === slug)) return console.log(`${trigger} of ${id} skipped: the last one is still running`);
      const past = finishedAgents(this.config.outputRoot, Infinity).filter(({ name }) => name === id);
      const input = { template: id, attended: false, standing: file, prompt: runBlock(file, past, new Date(), event) };
      const agent = await this.create(input).catch((error: Error) => {
        if (!/returned 404/.test(error.message)) throw error;
        this.#identities.drop(id);
        return this.create(input);
      });
      agent.onFailure = (reason) => this.#report.failed(id, reason);
      console.log(`${trigger} of ${id} started`);
    } catch (error) {
      console.error(`${trigger} of ${id} failed: ${(error as Error).message}`);
      this.#report.failed(id, "Could not start");
    }
  }

  /** Pi requests access from speaker directly; snapshots carry each request's status. */
  pendingRequests = (agent: Agent) =>
    this.#requests
      .filter((request) => request.agentId === agent.speakerAgentId && request.status === "pending")
      .map(({ id, what, reason }) => ({ id, what, reason }));

  done = (agent: Agent) => Boolean(regular(`${agent.outputDir}/artifacts/DONE`));

  /** Restarts Pi at the next idle boundary with the current configuration; an agent still awaiting its model's grant starts Pi for the first time. */
  #restartAtIdle(agent: Agent) {
    const run =
      agent.jobs.restart ??
      (async () => {
        while (agent.state === "busy" || agent.state === "starting") await delay(250);
        const first = agent.state === "awaiting-grant";
        if (agent.state !== "idle" && !first) return;
        this.#move(agent, first ? "start" : "reconfigure");
        // A close may begin while Pi restarts; the restart then leaves the state alone.
        const working = first ? "starting" : "reconfiguring";
        const { mcp: mcpIds, ext: extIds } = this.#desired(agent);
        try {
          writeGuestConfig(agent.guestConfigDir, this.config, this.catalog, agent, mcpIds, extIds);
          const items = (mcp: string[], ext: string[]) => [...mcp.map((id) => `mcp:${id}`), ...ext.map((id) => `ext:${id}`)];
          const change = grantChange(this.catalog, agent.changeId + 1, items(agent.mcpRunning, agent.extRunning), items(mcpIds, extIds));
          if (change.added.length || change.removed.length) {
            writeGrantChange(agent.guestConfigDir, change);
            agent.changeId = change.id;
          }
          await (first ? pi.start(agent.guest) : pi.restart(agent.guest));
        } catch (error) {
          note(agent.live, `Pi ${first ? "start" : "restart"} failed: ${(error as Error).message}`);
          if (agent.state === working) this.#move(agent, "fail");
          return;
        }
        agent.mcpRunning = mcpIds;
        agent.extRunning = extIds;
        note(agent.live, `Pi ${first ? "started" : "resumed"} with MCP servers: ${mcpIds.join(", ") || "none"}; extensions: ${extIds.join(", ") || "none"}`);
        if (agent.state === working) this.#move(agent, "ready");
      })().finally(() => {
        agent.jobs.restart = undefined;
      });
    agent.jobs.restart = run;
    // Grants may have changed during the restart; apply them again and report the new in-effect set.
    return run.then(() => {
      this.#apply(agent);
      this.#reportApplied();
    });
  }

  /** Starts Pi again on the agent's session when the owner had quit it; true when it had to. */
  async resume(agent: Agent) {
    if (!["idle", "busy", "pi-exited"].includes(agent.state)) throw new StatusError(409, `agent ${agent.id} is ${agent.state}`);
    if (await pi.running(agent.guest)) return false;
    const { mcp, ext } = this.#desired(agent);
    writeGuestConfig(agent.guestConfigDir, this.config, this.catalog, agent, mcp, ext);
    await pi.restart(agent.guest);
    agent.mcpRunning = mcp;
    agent.extRunning = ext;
    this.#reportApplied();
    if (agent.state === "pi-exited") {
      this.#move(agent, "resume");
      agent.lastMessage = undefined;
    }
    note(agent.live, "Pi restarted after the owner quit it");
    return true;
  }

  /** Close writes trusted records before it removes only the disposable agent work tree. */
  close(agent: Agent): Promise<void> {
    agent.jobs.close ??= this.#close(agent).finally(() => {
      agent.jobs.close = undefined;
    });
    return agent.jobs.close;
  }

  async #close(agent: Agent) {
    if (!this.byId.has(agent.id) || closed(agent)) return;
    // An agent whose Pi never started has no guest session to stop or export; an agent whose Pi went down has a transcript.
    const started = !neverRan(agent);
    this.#move(agent, "close");
    for (const timer of agent.timers) clearTimeout(timer);
    note(agent.live, "owner began archival");
    let stopped = false;
    let done: boolean;
    try {
      try {
        if (started) await pi.quit(agent.guest);
        await plugins(this.config).hooks.callHook("agent:archive:before", agent, started);
      } finally {
        await agent.guest.close();
        stopped = true;
      }
      done = await writeArchive(agent, "archived");
      if (!keepsIdentity(agent)) await this.speaker.deleteAgent(agent.speakerAgentId);
      rmSync(`${this.config.stateRoot}/agents/${agent.id}`, { recursive: true, force: true });
      this.byId.delete(agent.id);
      this.byGuestToken.delete(agent.guestToken);
      this.#move(agent, "archive");
      await plugins(this.config).hooks.callHook("agent:archive:after", agent);
    } catch (error) {
      agent.onFailure?.("Could not archive");
      const message = (error as Error).message;
      note(agent.live, `archive failed: ${message}`);
      this.#move(agent, "archiveFailed");
      // The VM and its speaker identity must not outlive the agent; the work tree stays for the owner.
      try {
        if (stopped) await writeArchive(agent, "failed-archive", message);
      } finally {
        if (!keepsIdentity(agent)) await this.speaker.deleteAgent(agent.speakerAgentId).catch(() => undefined);
      }
      throw error;
    }
    if (!done) agent.onFailure?.("Ended without DONE");
  }
}
