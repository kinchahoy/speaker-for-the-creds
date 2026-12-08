import { createHash, randomBytes } from "node:crypto";
import { appendFileSync, copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { statfs } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { hostname } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import type { GrantInput } from "../../speaker/kinds/types.ts";
import { type Table, transition } from "../../speaker/lifecycle.ts";
import { availableModels, modelSwitcher, modules, type Config } from "./config.ts";
import { note } from "./module.ts";
import { boot, type Boot, type Guest, type Live } from "./sandbox.ts";
import { expandHome, givenAtLaunch, launchRequest, proxyHosts, refOf, siteRef, StatusError, unexpired } from "./grants.ts";
import { grantChange, pi, writeGrantChange, writeGuestConfig, type Catalog } from "./pi.ts";
import { speakerCa, speakerClient, watchGrants, type Grant, type Snapshot } from "./speaker.ts";

/**
 * An agent's lifecycle. `starting` until Pi first runs, or `awaiting-grant` while a one-shot agent waits for its hosted
 * model's speaker service grant (Pi has not started); then `idle` and `busy` as the guest reports; `reconfiguring` while Pi restarts with
 * new MCP servers or extensions; `closing` while it is archived. `start-failed` means Pi never started; `pi-down` means
 * a restart failed after Pi had run, so it has a transcript to export. A failed close ends in `failed-archive` with the
 * work tree kept.
 */
export type AgentState =
  | "starting"
  | "awaiting-grant"
  | "idle"
  | "busy"
  | "reconfiguring"
  | "pi-down"
  | "start-failed"
  | "closing"
  | "archived"
  | "failed-archive";
type AgentEvent = "ready" | "wait" | "start" | "work" | "rest" | "reconfigure" | "fail" | "close" | "archive" | "archiveFailed";
const agentTable: Table<AgentState, AgentEvent> = {
  starting: { ready: "idle", wait: "awaiting-grant", fail: "start-failed", close: "closing" },
  "awaiting-grant": { start: "starting", close: "closing" },
  idle: { work: "busy", rest: "idle", reconfigure: "reconfiguring", close: "closing" },
  busy: { work: "busy", rest: "idle", close: "closing" },
  reconfiguring: { ready: "idle", fail: "pi-down", close: "closing" },
  "pi-down": { close: "closing" },
  "start-failed": { close: "closing" },
  closing: { archive: "archived", archiveFailed: "failed-archive" },
  archived: {},
  "failed-archive": {},
};
const piExited = "Pi exited; attach to restart it on the same session";
export const closed = (agent: Pick<Agent, "state">) => ["closing", "archived", "failed-archive"].includes(agent.state);

const ArchivedAgent = z.object({ id: z.string(), name: z.string(), state: z.string(), model: z.string(), closedAt: z.string() });
/** The newest finished agents, read from their archive folders (<time>--<name>--<id>): each one's final agent.json plus its folder's name under outputRoot. */
export const finishedAgents = (outputRoot: string, count = 5) =>
  readdirSync(outputRoot)
    .sort()
    .reverse()
    .flatMap((folder) => {
      const outputDir = join(outputRoot, folder);
      try {
        const { id, name, state, model, closedAt } = ArchivedAgent.parse(JSON.parse(readFileSync(join(outputDir, "_control", "agent.json"), "utf8")));
        return [{ id, name, state, model, closedAt, outputDir: folder }];
      } catch {
        return []; // a live agent's folder has no agent.json yet
      }
    })
    .slice(0, count);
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
/** Agent-created links never make the trusted archiver follow paths outside artifacts. */
const walk = (root: string, prefix = ""): Entry[] =>
  readdirSync(root, { withFileTypes: true }).flatMap((entry): Entry[] => {
    const path = `${root}/${entry.name}`;
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) return [{ path: relative, type: "directory" }, ...walk(path, relative)];
    if (entry.isFile())
      return [{ path: relative, bytes: lstatSync(path).size, sha256: createHash("sha256").update(readFileSync(path)).digest("hex"), type: "file" }];
    return [{ path: relative, type: entry.isSymbolicLink() ? "symlink" : "other" }];
  });

/**
 * Writes a closed agent's trusted records into `<outputDir>/_control`: the Pi session, agent.json,
 * policy-events.jsonl and the artifacts manifest. (The model door has already appended model-calls.jsonl there.)
 */
function writeArchive(agent: Agent, status: "archived" | "failed-archive", error?: string) {
  const control = `${agent.outputDir}/_control`;
  const closedAt = new Date().toISOString();
  const session = `${agent.workDir}/.pi-session/agent.jsonl`;
  if (existsSync(session)) copyFileSync(session, `${control}/pi-session.jsonl`);
  else note(agent.live, "Pi session file was unavailable during archival");
  const lines = (records: object[]) => records.map((record) => JSON.stringify(record)).join("\n");
  const { id, name, slug, templateId, attended, speakerAgentId, model, startedAt, deadline } = agent;
  const record = { id, name, slug, state: status, templateId, attended, speakerAgentId, model, startedAt, deadline, closedAt, ...(error ? { error } : {}) };
  writeFileSync(`${control}/agent.json`, JSON.stringify(record, null, 2));
  writeFileSync(`${control}/policy-events.jsonl`, lines(agent.live.events));
  const manifest = { closed: status === "archived", files: walk(`${agent.outputDir}/artifacts`), ...(error ? { error } : {}) };
  writeFileSync(`${control}/manifest.json`, JSON.stringify(manifest, null, 2));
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
const grantKind = (grant: Grant): GrantKind => {
  if (grant.share !== undefined) return "folder";
  const res = grant.grant?.resource;
  if (res === "site" || grant.item.startsWith("site:")) return "site";
  if (res === "ext" || grant.item.startsWith("ext:")) return "ext";
  if (res === "mcp" || grant.item.startsWith("mcp:")) return "mcp";
  return "http";
};
const grantHost = (grant: Grant) => (typeof grant.grant?.params.host === "string" ? grant.grant.params.host : refOf(grant.item));
const grantParamId = (grant: Grant) => (typeof grant.grant?.params.id === "string" ? grant.grant.params.id : refOf(grant.item));

/**
 * The grants in effect for an agent, as speaker should hear them: site, http and folder grants apply the moment they
 * are installed; an MCP server or extension only once Pi has restarted with it.
 */
export const inForce = (grants: Grant[], running: { mcp: string[]; ext: string[] }) =>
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

/** A model id or alias (default: the first configured model) as its full id; unknown names fail with the choices. */
export const resolveModel = (config: Config, wanted?: string) => {
  const models = availableModels(config);
  if (wanted === undefined) return models[0]!.id;
  const found = models.find((entry) => entry.id === wanted || entry.alias === wanted);
  if (!found)
    throw new StatusError(
      400,
      `model ${wanted} is not configured; use one of: ${models.map((entry) => (entry.alias ? `${entry.alias} (${entry.id})` : entry.id)).join(", ")}`,
    );
  return found.id;
};

export class Agents {
  readonly byId = new Map<string, Agent>();
  readonly byGuestToken = new Map<string, Agent>();
  readonly #report: ReturnType<typeof watchGrants>;
  readonly #boot: Boot;
  #requests: Snapshot["requests"] = [];
  readonly speaker: ReturnType<typeof speakerClient>;
  readonly config: Config;
  catalog: Catalog;

  /** `vm` starts an agent's VM; tests pass a stand-in. */
  constructor(config: Config, catalog: Catalog, hostToken: string, vm: Boot = boot) {
    this.config = config;
    this.catalog = catalog;
    this.#boot = vm;
    this.speaker = speakerClient(config, hostToken);
    this.#report = watchGrants(config, hostToken, (snapshot) => this.#onSnapshot(snapshot), catalog, {
      // Through the normal shutdown, which archives the agents.
      onGone: (why) => (console.error(`stopping bottle: ${why}`), (process.exitCode = 1), process.kill(process.pid, "SIGTERM")),
    });
  }

  list = () => [...this.byId.values()];
  /** Swaps in a re-read catalog and tells speaker. Running agents keep the extensions they loaded; grants are applied against the new catalog from the next snapshot. */
  reloadCatalog = (catalog: Catalog) => {
    this.catalog = catalog;
    this.#report.catalog(catalog);
  };
  /** Closes the connection to speaker (the agents stay as they are). */
  stop = () => this.#report.stop();
  /** One line on the link to speaker. */
  speakerStatus = () => this.#report.status();
  get = (id: string) => {
    const agent = this.byId.get(id);
    if (!agent) throw new StatusError(404, `no active agent ${id}`);
    return agent;
  };
  #move = (agent: Agent, event: AgentEvent) => {
    agent.state = transition("agent", agentTable, agent.state, event);
  };
  /** Sends speaker each agent's title; it only goes out when a title changed. */
  reportTitles = () => this.#report.titles(Object.fromEntries(this.list().flatMap((agent) => (agent.title ? [[agent.speakerAgentId, agent.title]] : []))));
  /** The guest reports Pi working or resting; only an idle or busy agent follows it. */
  report = (agent: Agent, busy: boolean) => {
    if (agent.state === "idle" || agent.state === "busy") this.#move(agent, busy ? "work" : "rest");
  };

  async create(input: {
    name?: string;
    template: string;
    model?: string;
    prompt?: string;
    attended?: boolean;
    hours?: number;
    shares?: string[];
  }): Promise<Agent> {
    // Closed and failed-archive agents stay listed for the owner but no longer hold a slot.
    if (this.list().filter((agent) => !closed(agent)).length >= this.config.maxAgents)
      throw new StatusError(409, `already running ${this.config.maxAgents} agents`);
    const template = this.config.templates.find(({ id }) => id === input.template);
    if (!template) throw new StatusError(400, `no template ${input.template}`);
    const attended = input.attended ?? true;
    const name = input.name ?? template.id;
    const model = resolveModel(this.config, input.model ?? template.model);
    const switcher = modelSwitcher(this.config);
    if (switcher && model.startsWith(switcher.prefix)) {
      const conflict = this.list().find((agent) => !closed(agent) && agent.model.startsWith(switcher.prefix) && agent.model !== model);
      if (conflict)
        throw new StatusError(409, `local model is locked to ${conflict.model.slice(switcher.prefix.length)} by open agent ${conflict.name} (${conflict.id})`);
    }
    await modules(this.config).hooks.callHook("agent:launch:before", { model });
    const slug = slugify(name);
    // The agent space: this agent's own folder (by name, so a relaunch finds its state) read-write, every agent's read-only.
    const space = this.config.agentSpace && expandHome(this.config.agentSpace);
    if (space) mkdirSync(`${space}/${slug}`, { recursive: true });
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

    const id = randomBytes(4).toString("hex");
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
    const speakerAgent = await upstream(
      this.speaker.createAgent(
        input.name ?? template.label,
        `${model} · Pi on ${hostname()}`,
        launchExt.map((id) => `ext:${id}`),
        template.id,
      ),
    );
    let guest: Guest;
    try {
      // Speaker's proxy certificate, fetched once for the guest's trust store.
      const ca = await upstream(speakerCa(this.config));
      writeGuestConfig(
        guestConfigDir,
        this.config,
        this.catalog,
        { name, model, prompt: input.prompt, attended, folders: folders.map((folder) => folder.mount) },
        [],
        launchExt,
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
          // pi-cc-loop: recurring jobs end by maxFires or the agent's deadline, not after its default 7 days.
          PI_LOOP_MAX_AGE_DAYS: "0",
          // A recurring job runs late by a fixed share of its period (from its id): at most 2.9 minutes for a daily job, 22 s
          // for a 3-hourly one. pi-cc-loop's default (half the period, up to 30 minutes) ran a 07:30 daily job at 08:00.
          PI_LOOP_JITTER: "0.002",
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
      await this.speaker.deleteAgent(speakerAgent.id).catch(() => undefined); // the boot error is the one to report
      throw error;
    }

    const agent: Agent = {
      id,
      name,
      slug,
      state: "starting",
      templateId: template.id,
      attended,
      prompt: input.prompt,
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
      grants: [],
      mcpRunning: [],
      extRunning: launchExt,
      launchExt,
      changeId: 0,
      live,
      guest,
    };
    this.byId.set(id, agent);
    this.byGuestToken.set(guestToken, agent);
    // A launch prompt is sent once, to a fresh session: if the hosted model's service were not granted yet, that first
    // turn would fail for good. Pi then starts when the grant arrives (see #startWhenGranted).
    const awaitGrant = Boolean(input.prompt) && this.#modelService(model).length > 0;
    try {
      // The template's want list is the agent's first request. A hosted model's speaker service is asked for here too.
      const first = launchRequest(template, agent.speakerAgentId, [...this.#modelService(model), ...shareItems], launchExt);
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
    if (input.prompt) {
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
        const watching = () => (agent.state === "idle" || agent.state === "busy") && !agent.jobs.restart && agent.lastMessage !== piExited;
        if (!watching() || (await pi.running(guest).catch(() => true)) || !watching()) return; // a restart or close during the await owns the agent
        note(live, "Pi exited");
        agent.lastMessage = piExited;
        this.#move(agent, "rest");
      }, 30_000).unref(),
    );
    agent.timers.add(
      setTimeout(() => {
        note(live, "deadline reached");
        this.close(agent).catch(() => undefined);
      }, hours * 3_600_000).unref(),
    );
    await modules(this.config).hooks.callHook("agent:launch:after", agent);
    return agent;
  }

  /** The speaker items an agent on `model` needs before Pi starts (a hosted model's scope of its provider's service). */
  #modelService = (model: string) => modules(this.config).sources.flatMap((source) => source.grants?.(model) ?? []);

  /** Whether bottle can enforce a grant: speaker's grants are checked against what this host offers. */
  #supported = (grant: Grant) => {
    const kind = grantKind(grant);
    const checks: Record<GrantKind, () => boolean> = {
      http: () => !grant.proxyHosts?.length || proxyHosts.safeParse(grant.proxyHosts).success,
      folder: () => Boolean(grant.share),
      site: () => siteRef.safeParse(grantHost(grant)).success,
      mcp: () => Object.hasOwn(this.catalog.mcps, grantParamId(grant)),
      ext: () => Object.hasOwn(this.catalog.extensions, grantParamId(grant)),
    };
    return checks[kind]();
  };

  /** Replaces every agent's grants with a speaker snapshot, then reports what is in effect. */
  #onSnapshot({ grants, requests }: Snapshot) {
    this.#requests = requests;
    for (const agent of this.byId.values()) {
      const mine = grants.filter((grant) => {
        if (grant.agentId !== agent.speakerAgentId) return false;
        const supported = this.#supported(grant);
        if (!supported) note(agent.live, `skipped unsupported grant ${grant.id}: ${grant.item}`);
        return supported;
      });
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
  }

  /** Reports to speaker which grants are in force (see inForce). */
  #reportApplied() {
    this.#report(this.list().flatMap((agent) => inForce(agent.grants, { mcp: agent.mcpRunning, ext: agent.extRunning })));
  }

  /** An agent awaiting its hosted model's service starts Pi once speaker shows the grant. */
  #startWhenGranted(agent: Agent) {
    if (agent.state !== "awaiting-grant") return;
    const liveGrants = this.#granted(agent, "http");
    const matches = (req: GrantInput) => {
      if (typeof req === "string") return liveGrants.some((g) => g.item === req);
      const { resource, action, max: _max, ...params } = req;
      return liveGrants.some(
        (g) =>
          g.grant?.resource === resource &&
          g.grant.action === action &&
          Object.entries(params).every(([k, v]) => g.grant?.params[k] === undefined || JSON.stringify(g.grant.params[k]) === JSON.stringify(v)),
      );
    };
    if (this.#modelService(agent.model).every(matches)) void this.#restartAtIdle(agent);
  }

  #granted = (agent: Agent, kind: GrantKind) => unexpired(agent.grants).filter((grant) => grantKind(grant) === kind);
  #wanted = (agent: Agent, kind: "mcp" | "ext") => {
    const known = kind === "mcp" ? this.catalog.mcps : this.catalog.extensions;
    const granted = this.#granted(agent, kind).map(grantParamId);
    return [...new Set([...(kind === "ext" ? agent.launchExt : []), ...granted])].filter((id) => known[id]);
  };

  /** Moves the live agent view to its grants. Hosts and shares are replaced as a whole, so no grant outlives its snapshot. */
  #apply(agent: Agent) {
    agent.live.proxyHosts = this.#granted(agent, "http")
      .filter((grant) => grant.proxyHosts?.length)
      .map((grant) => ({
        name: grant.grant?.resource ?? grant.item.split(".")[0]!,
        hosts: proxyHosts.parse(grant.proxyHosts),
        expiresAt: grant.expiresAt,
      }));
    // Extension grants also open egress to the sites they declare; proxyHosts go through speaker's proxy instead.
    agent.live.hosts = [
      ...this.#granted(agent, "site").map((grant) => ({ host: grantHost(grant), expiresAt: grant.expiresAt })),
      ...this.#granted(agent, "ext").flatMap((grant) =>
        (this.catalog.extensions[grantParamId(grant)]?.sites ?? []).map((host) => ({ host, expiresAt: grant.expiresAt })),
      ),
    ];
    agent.live.shares.clear();
    for (const grant of this.#granted(agent, "folder")) {
      const share = grant.share!;
      const writable = Boolean(grant.writable);
      if (!agent.live.shares.has(share) || writable) agent.live.shares.set(share, { expiresAt: grant.expiresAt, writable });
    }
    // Pi loads MCP servers and extensions only at start, so a changed set restarts it at the next idle boundary.
    const changed = differs(this.#wanted(agent, "mcp"), agent.mcpRunning) || differs(this.#wanted(agent, "ext"), agent.extRunning);
    if (changed && (agent.state === "idle" || agent.state === "busy")) void this.#restartAtIdle(agent);
  }

  /** Pi requests access from speaker directly; snapshots carry each request's status. */
  pendingRequests = (agent: Agent) =>
    this.#requests
      .filter((request) => request.agentId === agent.speakerAgentId && request.status === "pending")
      .map(({ id, what, reason }) => ({ id, what, reason }));

  done = (agent: Agent) => existsSync(`${agent.outputDir}/artifacts/DONE`);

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
        const mcpIds = this.#wanted(agent, "mcp");
        const extIds = this.#wanted(agent, "ext");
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
    if (!["idle", "busy"].includes(agent.state)) throw new StatusError(409, `agent ${agent.id} is ${agent.state}`);
    if (await pi.running(agent.guest)) return false;
    await pi.restart(agent.guest);
    if (agent.lastMessage === piExited) agent.lastMessage = undefined;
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
    try {
      if (started) await pi.quit(agent.guest);
      await modules(this.config).hooks.callHook("agent:archive:before", agent, started);
      writeArchive(agent, "archived");
      await agent.guest.close();
      await this.speaker.deleteAgent(agent.speakerAgentId);
      rmSync(`${this.config.stateRoot}/agents/${agent.id}`, { recursive: true, force: true });
      this.byId.delete(agent.id);
      this.byGuestToken.delete(agent.guestToken);
      this.#move(agent, "archive");
      await modules(this.config).hooks.callHook("agent:archive:after", agent);
    } catch (error) {
      const message = (error as Error).message;
      note(agent.live, `archive failed: ${message}`);
      this.#move(agent, "archiveFailed");
      // The VM and its speaker identity must not outlive the agent; the work tree stays for the owner.
      try {
        writeArchive(agent, "failed-archive", message);
      } finally {
        await Promise.allSettled([agent.guest.close(), this.speaker.deleteAgent(agent.speakerAgentId)]);
      }
      throw error;
    }
  }
}
