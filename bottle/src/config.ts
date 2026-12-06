import { readFileSync, statSync } from "node:fs";
import { BlockList, isIPv4 } from "node:net";
import { homedir, networkInterfaces } from "node:os";
import { isAbsolute, join } from "node:path";
import { z } from "zod";
import { createHooks, type Hookable } from "hookable";
import { Template } from "./grants.ts";
import { unique, type Hooks, type ModelSource, type Module } from "./module.ts";
import herdr from "./modules/herdr.ts";
import hostedModels from "./modules/hosted-models.ts";
import localLlama from "./modules/local-llama.ts";
import localModel from "./modules/local-model.ts";
import transcriptExport from "./modules/transcript-export.ts";

const port = z.number().int().min(1).max(65_535);
/** The module registry: a module is on when config.json's `modules` has its block. */
const moduleSchemas = {
  "hosted-models": hostedModels,
  "local-model": localModel,
  "local-llama": localLlama,
  herdr,
  "transcript-export": transcriptExport,
};

const ConfigFile = z
  .object({
    bindHost: z.string(),
    controlPort: port,
    guestPort: port,
    maxAgents: z.number().int().min(1).max(3),
    guestImage: z.string().min(1),
    // proxyPort is speaker's PROXY_PORT: where requests to a granted secret's hosts go so speaker can insert the secret.
    // sshPort is speaker's SSH_PORT: where the guest reaches the jump server for `folder:` grants.
    speaker: z.object({ url: z.url(), proxyPort: port, sshPort: port }),
    stateRoot: z.string(),
    // The Pi tree (`bottle build pi` writes it; a container deployment mounts the Pi image there): mounted read-only at /opt/pi.
    piRoot: z.string(),
    outputRoot: z.string(),
    // Host folder (`~/` allowed) with one folder per agent name: each agent gets its own read-write at /space/current and the
    // whole folder read-only at /input/archived-ignore. Leave it out for no agent space.
    agentSpace: z.string().optional(),
    // The guest's model endpoint, a name only the VM resolves; the model door behind it serves every model source.
    modelHost: z.hostname().refine((value) => value === value.toLowerCase(), "modelHost must be lowercase"),
    // The modules this bottle runs, each with its own options: see src/modules/. Parsing puts them in moduleSchemas order.
    modules: z
      .object(
        Object.fromEntries(Object.entries(moduleSchemas).map(([name, module]) => [name, module.schema.optional()])) as {
          [name in keyof typeof moduleSchemas]: z.ZodOptional<(typeof moduleSchemas)[name]["schema"]>;
        },
      )
      .strict(),
    // What `bottle run -t <id>` launches: VM limits, the items asked for at launch, and the folders mounted.
    templates: z.array(Template).min(1),
    // A bottle that `run` started stops itself once no agent has been open for this long; `serve` never does.
    idleStopMinutes: z.number().positive().default(10),
  })
  .strict()
  .superRefine((config, ctx) => {
    const fail = (message: string) => ctx.addIssue({ code: "custom", message });
    // Loopback, RFC1918, and the Tailscale CGNAT range are the only addresses this service binds.
    if (!privateIPv4(config.bindHost)) fail(`bindHost must be one exact loopback, RFC1918, or Tailscale IPv4 address; config.json has "${config.bindHost}"`);
    else if (!Object.values(networkInterfaces()).some((entries) => entries?.some((entry) => entry.address === config.bindHost)))
      fail(`bindHost is not configured on this host: ${config.bindHost}`);
    if (config.controlPort === config.guestPort) fail("control and guest ports must be distinct");
    if (config.modules["local-model"] && config.modules["local-llama"]) fail("turn on either local-model or local-llama, not both");
    if (new Set(config.templates.map(({ id }) => id)).size !== config.templates.length) fail("templates repeat an id");
  });

export type Config = z.infer<typeof ConfigFile>;

export const PRIVATE_SUBNETS = [
  ["127.0.0.0", 8],
  ["10.0.0.0", 8],
  ["172.16.0.0", 12],
  ["192.168.0.0", 16],
  ["100.64.0.0", 10], // Tailscale
] as const;
const lan = new BlockList();
for (const [network, prefix] of PRIVATE_SUBNETS) lan.addSubnet(network, prefix, "ipv4");
/** One loopback, RFC1918, or Tailscale IPv4 address: the only addresses bottle binds or sends a model call to. */
export const privateIPv4 = (ip: string) => isIPv4(ip) && lan.check(ip);

const assertDirectory = (label: string, path: string) => {
  if (!isAbsolute(path)) throw new Error(`${label} must be an absolute path`);
  if (!statSync(path, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`${label} must name an existing directory: ${path}`);
};

const loaded = new WeakMap<Config, { sources: ModelSource[]; hooks: Hookable<Hooks> }>();
/** The modules config.json turns on, built once per config: their model sources and their hooks, in moduleSchemas order. */
export const modules = (config: Config) => {
  if (!loaded.has(config)) {
    const built = Object.entries(config.modules).map(([name, options]) =>
      (moduleSchemas[name as keyof typeof moduleSchemas].create as (options: unknown) => Module)(options),
    );
    const hooks = createHooks<Hooks>();
    for (const module of built) if (module.hooks) hooks.addHooks(module.hooks);
    loaded.set(config, { sources: built.flatMap((module) => module.models ?? []), hooks });
  }
  return loaded.get(config)!;
};

/** Every model this bottle offers, with the source that serves it. */
export const availableModels = (config: Config) => modules(config).sources.flatMap((source) => source.models.map((model) => ({ ...model, source })));

/** The active model switcher when an enabled module provides one (for example `local-llama`). */
export const modelSwitcher = (config: Config) => modules(config).sources.find((source) => source.switcher)?.switcher;

export const validateConfig = (data: unknown): Config => {
  const config = ConfigFile.parse(data);
  assertDirectory("stateRoot", config.stateRoot);
  assertDirectory("outputRoot", config.outputRoot);
  assertDirectory("piRoot", config.piRoot);
  const models = availableModels(config);
  if (!models.length) throw new Error("no models: turn on hosted-models, local-model, or local-llama");
  if (!unique(models.flatMap((model) => model.alias ?? []))) throw new Error("model aliases must be unique");
  return config;
};

/** Parse the owner-owned file before the service ever opens a network listener. */
export const loadConfig = (path: string): Config => validateConfig(JSON.parse(readFileSync(path, "utf8")));

/** Everything bottle keeps lives in one folder: BOTTLE_HOME, else ~/.bottle. */
export const bottleHome = (env: NodeJS.ProcessEnv = process.env) => env.BOTTLE_HOME || join(homedir(), ".bottle");

/** The config file path: BOTTLE_CONFIG, else <home>/config.json. */
export const configPathFromEnv = (env: NodeJS.ProcessEnv = process.env) => env.BOTTLE_CONFIG || join(bottleHome(env), "config.json");

/** microsandbox's own folder (images, VM disks, its unix sockets): MSB_HOME, else <home>/microsandbox. */
export const microsandboxHome = (env: NodeJS.ProcessEnv = process.env) => env.MSB_HOME || join(bottleHome(env), "microsandbox");

export const controlOrigin = (config: Config) => `http://${config.bindHost}:${config.controlPort}`;
