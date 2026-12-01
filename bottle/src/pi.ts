import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { FIXED_GUIDANCE, piToolNames, type GrantChange } from "../guest/extensions/reply.ts";
import type { Config } from "./config.ts";
import type { Guest } from "./sandbox.ts";

/**
 * An MCP server that runs inside the VM from an image-local command. Remote and hosted MCP servers are not catalog
 * entries: they are speaker services (`<service>.read` / `.full`), reached at `$SPEAKER_URL/<service>`.
 */
const McpEntry = z
  .object({
    label: z.string().min(1),
    transport: z.literal("stdio", "only MCP servers that run inside the VM are catalog entries; add remote ones as speaker services"),
    command: z.string().startsWith("/", "an MCP command is an image-local absolute path"),
    args: z.array(z.string()),
    tools: z.array(z.string().regex(/^[a-z0-9_-]+$/)).min(1),
    write: z.boolean(),
  })
  .strict();

const RESERVED_FILES = new Set(["models.json", "settings.json", "mcp.json", "SYSTEM.md", "proper-base.json"]);

export const Catalog = z
  .object({
    mcps: z.record(z.string().regex(/^[a-z0-9-]+$/), McpEntry),
    /** Opt-in Pi extensions; an approved `ext:<id>` grant names one of these ids. */
    extensions: z.record(
      z.string().regex(/^[a-z0-9][a-z0-9-]*$/),
      z
        .object({
          label: z.string().min(1),
          guestPath: z.string().startsWith("/", "an extension lives in the Pi tree"),
          description: z.string().min(1),
          /** The tools the extension registers; `--tools` is an allowlist, so unlisted tools stay hidden. */
          tools: z.array(z.string().regex(/^[A-Za-z0-9_-]+$/)),
          /** Hosts the extension itself contacts; bottle opens them while ext:<id> is granted. */
          sites: z.array(z.string().min(1)),
          /** Guidance appended to the system prompt while the extension is loaded. */
          note: z.string().min(1).optional(),
          /**
           * Config files for the extension, written only into agents that load it. A key is a file name under the guest's
           * ~/.pi/agent; a string value is written as is, anything else as JSON.
           */
          files: z
            .record(
              z
                .string()
                .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, "a config file name has no directory part")
                .refine((name) => !RESERVED_FILES.has(name), "that file is bottle's own Pi configuration"),
              z.unknown(),
            )
            .optional(),
        })
        .strict(),
    ),
  })
  .strict()
  .superRefine((catalog, context) => {
    for (const [id, entry] of Object.entries(catalog.mcps)) {
      if (new Set(entry.tools).size !== entry.tools.length)
        context.addIssue({
          code: "custom",
          path: ["mcps", id, "tools"],
          message: "an MCP catalog entry repeats a tool",
        });
    }
  });

export type Catalog = z.infer<typeof Catalog>;

/** The Pi tree's list of its linked plugins (written by the Pi build, so it always matches the tree the VMs mount). */
const manifestPath = (config: Config) => `${config.piRoot}/plugins.manifest`;

/** Reads and validates the repository's catalog.json (it describes the Pi tree built from this repository); every extension's guestPath must exist in the tree, per its manifest. */
const catalogPath = fileURLToPath(new URL("../catalog.json", import.meta.url));
export const loadCatalog = (config: Config): Catalog => {
  const catalog = Catalog.parse(JSON.parse(readFileSync(catalogPath, "utf8")));
  let manifest: Set<string>;
  try {
    manifest = new Set(readFileSync(manifestPath(config), "utf8").split("\n"));
  } catch {
    throw new Error(`${manifestPath(config)} is missing, so the catalog cannot be checked against the Pi tree. Fix: run bottle build pi`);
  }
  for (const [id, { guestPath }] of Object.entries(catalog.extensions))
    if (!manifest.has(guestPath))
      throw new Error(
        `catalog extension "${id}" names ${guestPath}, which is not in the Pi tree (${config.piRoot}). ` +
          `Fix: correct guestPath in ${catalogPath}, or pin the package in guest/pi-package.json and run bottle build pi`,
      );
  return catalog;
};

const SESSION = "/work/.pi-session/agent.jsonl";
// Every declared tool costs its declaration on every model call. grep, find and ls stay off (bash with rg and fdfind does
// the same); so do pi-subagents' bg_wait and subagent_supervisor. pi-subagents is always on in the image: `subagent` is
// declared once the agent calls its small loader, subagents_enable (writeGuestConfig sets that mode).
// request-capability.ts shortens long descriptions and keeps each original in /work/.tools.
const BUILT_IN_TOOLS = "read,bash,edit,write,request_capability,subagents_enable,subagent";

/** Hosted providers listed in models.json work once the agent holds its model's scope of their speaker service (agents.ts `#modelService`). */
export const availableModels = (config: Config) => [
  ...config.localModel.models.map((model) => ({
    id: `local/${model.id}`,
    alias: model.alias,
    label: `${model.label} (host-local)`,
  })),
  ...config.hostedProviders.flatMap((provider) =>
    provider.models.map((model) => ({
      id: `${provider.id}/${model.id}`,
      alias: model.alias,
      label: `${model.label} (${provider.id})`,
    })),
  ),
];

const modelIds = (models: Config["localModel"]["models"]) =>
  models.map(({ id, contextWindow, openRouterRouting }) => ({
    id,
    ...(contextWindow && { contextWindow }),
    ...(openRouterRouting && { compat: { openRouterRouting } }),
  }));

const modelsJson = (config: Config) => ({
  providers: {
    ...(config.localModel.upstream && {
      local: {
        baseUrl: `http://${config.localModel.guestHost}/v1`,
        api: "openai-completions",
        apiKey: "local",
        compat: { supportsDeveloperRole: false, supportsReasoningEffort: false },
        models: modelIds(config.localModel.models),
      },
    }),
    ...Object.fromEntries(
      config.hostedProviders.map((provider) => [
        provider.id,
        {
          // The guest's model endpoint sends /hosted/<id>/... to the provider's speaker service, with the agent's own
          // agent token in place of this key; speaker adds the real one.
          baseUrl: `http://${config.localModel.guestHost}/hosted/${provider.id}`,
          api: provider.api,
          apiKey: "speaker-service",
          models: modelIds(provider.models),
        },
      ]),
    ),
  },
});

/** Pi's whole system prompt (SYSTEM.md replaces Pi's default: its own docs, and a tool list the tool declarations repeat),
 * so it goes with every model call. Fixed, so a restart keeps the prompt cache. */
export const SYSTEM_PROMPT =
  "You are a coding agent in a disposable VM. Your briefing is the first message; reread /etc/bottle/briefing.md if it is out of view.";

/**
 * What the agent cannot find out cheaply for itself: where things are, who is there, how access works. Sent once as the
 * session's first message and kept at /etc/bottle/briefing.md. It states facts and leaves the conduct of the task to the agent.
 */
export const briefing = (agent: { name: string; attended: boolean; prompt?: string; folders?: string[] }, catalog: Catalog, extIds: string[]) => {
  const launched = (agent.folders ?? []).filter((mount) => !["/space/current", "/input/archived-ignore"].includes(mount));
  const notes = extIds.flatMap((id) => {
    const note = catalog.extensions[id]?.note;
    return note ? ["", `## Extension ${id}`, "", note] : [];
  });
  return [
    `# Task: ${agent.name}`,
    "",
    `You run in a disposable micro-VM. ${agent.attended ? "The owner is at this terminal; `ask_user_question` asks them." : "Nobody is at this terminal."}`,
    "",
    "- `/work`: scratch. It holds this session and is destroyed when the task closes.",
    "- `/output`: kept for the owner. `/output/NOTES.md` is where the owner looks for assumptions, blockers and unfinished work.",
    ...(agent.prompt ? ["- Writing `/output/DONE` (one line on what was delivered) ends the task; the VM is then archived."] : []),
    "- `/space/<name>`: the owner's read-write folders, which outlive this agent and may be shared with other agents. `/input/<name>`: read-only ones.",
    ...(agent.folders?.includes("/space/current")
      ? ["- `/space/current` is yours and outlives this agent. `/input/archived-ignore` is the read-only history of every agent."]
      : []),
    ...(launched.length ? [`- Given at launch: ${launched.map((mount) => `\`${mount}\``).join(", ")}.`] : []),
    "- `/opt/locally-available-tools.md`: what is installed (Python through uv, Node, a browser). Anything else comes from a package registry (`uv add`, `pnpm add`).",
    "- `/work/.tools/<name>.md`: the full description of a tool whose declaration is one line.",
    "- `subagents_enable` loads `subagent`: at most 2 children per call, in this VM, with your access, model and model-request budget.",
    "",
    "## Access",
    "",
    ...FIXED_GUIDANCE.split("\n").map((line) => `- ${line}`),
    ...notes,
  ].join("\n");
};

/** The attended-mode extension. It is presence, not access, so it comes from the launch mode instead of a grant. */
export const ASK_USER_EXTENSION = {
  guestPath: "/opt/pi/plugins/rpiv-ask-user-question",
  tools: ["ask_user_question"],
};

/** Curated servers are small, so Pi declares their tools directly; its default `codemode` exposure hides them behind a tool we do not grant. */
const mcpServers = (catalog: Catalog, ids: string[]) =>
  Object.fromEntries(
    ids.map((id) => {
      const entry = catalog.mcps[id];
      if (!entry) throw new Error(`unknown MCP server ${id}`);
      return [id, { command: entry.command, args: entry.args, description: entry.label, exposure: "direct" }];
    }),
  );

/** Writes the whole trusted guest configuration to a host directory mounted read-only at /etc/bottle. */
export const writeGuestConfig = (
  directory: string,
  config: Config,
  catalog: Catalog,
  agent: { name: string; model: string; prompt?: string; attended: boolean; folders?: string[] },
  mcpIds: string[],
  extIds: string[],
) => {
  mkdirSync(`${directory}/extensions`, { recursive: true });
  rmSync(`${directory}/agent-files`, { recursive: true, force: true });
  // pi-subagents declares only its loader until the agent calls it, whatever the model ("auto" would declare `subagent` at once).
  mkdirSync(`${directory}/agent-files/extensions/subagent`, { recursive: true });
  writeFileSync(`${directory}/agent-files/extensions/subagent/config.json`, JSON.stringify({ toolActivation: "dynamic" }));
  if (agent.prompt) writeFileSync(`${directory}/prompt.md`, agent.prompt);
  copyFileSync(`${import.meta.dirname}/../guest/extensions/request-capability.ts`, `${directory}/extensions/request-capability.ts`);
  copyFileSync(`${import.meta.dirname}/../guest/extensions/reply.ts`, `${directory}/extensions/reply.ts`);
  const writeJson = (name: string, value: unknown) => writeFileSync(`${directory}/${name}`, JSON.stringify(value, null, 2));
  writeJson("models.json", modelsJson(config));
  // enabledModels: Pi's startup choice and Ctrl+P cycling offer only the models this bottle configures.
  // subagents.modelScope: pi-subagents refuses any child model but the agent's own.
  // tuiMode regular: Pi's history goes to the terminal's own scrollback, which zmx keeps and replays on attach.
  writeJson("settings.json", {
    tuiMode: "regular",
    packages: [],
    defaultProjectTrust: "never",
    enabledModels: availableModels(config).map(({ id }) => id),
    subagents: { modelScope: { enforce: true, strict: true, allow: ["inherit"] } },
  });
  // proper-base is always on for session titles; its proactive subagent delegation is not wanted in a bottle.
  writeJson("proper-base.json", { proactiveDelegation: false });
  writeFileSync(`${directory}/SYSTEM.md`, SYSTEM_PROMPT);
  writeFileSync(`${directory}/briefing.md`, briefing(agent, catalog, extIds));
  writeJson("mcp.json", { mcpServers: mcpServers(catalog, mcpIds) });

  const [provider, ...model] = agent.model.split("/");
  // `--tools` filters MCP tools only when it names them, so each granted tool is listed by its Pi name.
  const mcpTools = mcpIds.flatMap((id) => piToolNames(`mcp:${id}`, { mcp: catalog.mcps }));
  const extensions: { guestPath: string; tools: string[]; files?: Record<string, unknown> }[] = [
    ...(agent.attended ? [ASK_USER_EXTENSION] : []),
    ...extIds.map((id) => {
      const entry = catalog.extensions[id];
      if (!entry) throw new Error(`unknown extension ${id}`);
      return entry;
    }),
  ];
  // Only a loaded extension's config reaches the guest; pi-launch copies the directory into ~/.pi/agent.
  for (const entry of extensions)
    for (const [name, content] of Object.entries(entry.files ?? {}))
      writeFileSync(`${directory}/agent-files/${name}`, typeof content === "string" ? content : JSON.stringify(content, null, 2));
  const args = [
    "--provider",
    provider,
    "--model",
    model.join("/"),
    "--session",
    SESSION,
    "--tools",
    [BUILT_IN_TOOLS, ...extensions.flatMap((entry) => entry.tools), ...mcpTools].join(","),
    "--no-extensions",
    "--no-skills",
    "--no-prompt-templates",
    "--no-themes",
    "--no-context-files",
    "--no-approve",
    "-e",
    "/etc/bottle/extensions/request-capability.ts",
    // `--no-extensions` also disables Pi's built-in MCP, so an MCP grant loads it explicitly.
    ...(mcpIds.length ? ["-e", "builtin:mcp"] : []),
    ...extensions.flatMap((entry) => ["-e", entry.guestPath]),
  ];
  writeFileSync(`${directory}/args`, `${args.join("\n")}\n`);
};

/** The ext:/mcp: loadout change a Pi restart brings, for the guest to tell the agent. Tool names are the ones Pi registers. */
export const grantChange = (catalog: Catalog, id: number, before: string[], after: string[]): GrantChange => {
  const tools = (items: string[]) => items.flatMap((item) => piToolNames(item, { mcp: catalog.mcps, extensions: catalog.extensions }));
  const added = after.filter((item) => !before.includes(item));
  const removed = before.filter((item) => !after.includes(item));
  return { id, added, removed, tools: { added: tools(added), removed: tools(removed) } };
};

export const writeGrantChange = (directory: string, change: GrantChange) => writeFileSync(`${directory}/change.json`, JSON.stringify(change, null, 2));

type CommandResult = Awaited<ReturnType<Guest["exec"]>>;
const checked = async (operation: string, promise: Promise<CommandResult>) => {
  const result = await promise;
  if (result.exitCode !== 0) throw new Error(`${operation} failed (${result.exitCode}): ${result.stderr || result.stdout}`.trim());
  return result;
};

/**
 * Pi runs in the guest's zmx session `pi`, which holds its terminal (screen and scrollback) while nobody is attached and
 * ends when Pi exits. With no terminal of its own, `zmx attach` starts the session and returns.
 */
const launch = "zmx attach pi /usr/local/bin/pi-launch </dev/null >/dev/null";
/**
 * True while a live pi process exists. A pi that has died stays a zombie (the guest's init never reaps it), so `pgrep` alone
 * would wait forever. Pi names itself `pi` only once loaded; on a cold disk it runs for a while as node with
 * /usr/local/bin/pi in its arguments, and before that pi-launch is still copying its config; all three count. Shells named
 * `sh` never count: the restart's own `sh -c` names pi-launch in its command line and would otherwise wait on itself forever.
 */
const alive = "ps -eo stat=,comm=,args= | grep -v '^Z' | grep -vE '^[^ ]+ +sh ' | grep -qE '^[^ ]+ +pi |/usr/local/bin/p[i]( |-launch)'";
/** pi-launch sends Pi's stderr here, since the zmx session's terminal is gone once Pi exits. */
const stderrLog = "/run/pi.err";
const running = async (guest: Guest) => (await guest.exec(alive)).exitCode === 0;
/** True once Pi has loaded: it renames its process `pi` then (a zombie does not count). */
const loadedCheck = "ps -C pi -o stat= | grep -qv '^Z'";
/**
 * Waits for a new Pi to load, then watches it briefly: a Pi that dies right after launch (a bad extension path, a crashing
 * extension) still leaves zmx's exit code 0. Loading takes as long as the guest's disk needs, so only the short watch is fixed.
 */
const settled = async (operation: string, guest: Guest) => {
  const died = async () => {
    const log = (await guest.exec(`tail -c 1500 ${stderrLog} 2>/dev/null`)).stdout.trim();
    return new Error(`${operation}: Pi exited right after launch${log ? `: ${log}` : " (no stderr was captured)"}`);
  };
  const deadline = Date.now() + pi.loadMs;
  while ((await guest.exec(loadedCheck)).exitCode !== 0) {
    if (!(await running(guest))) throw await died();
    if (Date.now() > deadline) throw new Error(`${operation}: Pi did not finish loading within ${pi.loadMs / 1000} s`);
    await delay(100);
  }
  for (let waited = 0; waited < pi.settleMs; waited += 250) {
    await delay(Math.min(250, pi.settleMs - waited));
    if (!(await running(guest))) throw await died();
  }
};
export const pi = {
  /** How long a new Pi may take to load (a cold guest disk is slow). */
  loadMs: 60_000,
  /** How long a loaded Pi must then stay up before a start or restart counts. */
  settleMs: 1_000,
  start: async (guest: Guest) => {
    await checked("Pi start", guest.exec(launch));
    await settled("Pi start", guest);
  },
  /** Restarting re-reads the regenerated args, and Pi resumes the same agent-local session file. `zmx kill` ends what is left of the old session, so the launch starts a new one. */
  restart: async (guest: Guest) => {
    await checked("Pi restart", guest.exec(`pkill -x pi; while ${alive}; do sleep 0.1; done; zmx kill pi 2>/dev/null; ${launch}`));
    await settled("Pi restart", guest);
  },
  /** Pi shuts down on SIGTERM as it does on /quit. */
  quit: (guest: Guest) => guest.exec("pkill -x pi"),
  running,
  kill: (guest: Guest) => guest.exec("pkill -9 -x pi || true"),
  /** The transcript improves archive browsing, but an exporter failure never discards the session or artifacts. */
  export: (guest: Guest) => guest.exec(`pi --export ${SESSION} /work/transcript.html || true`),
};
