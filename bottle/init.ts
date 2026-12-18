// `mise run init bottle`: first-time setup. Checks the host, asks speaker's URL and the model server, writes
// ~/.bottle/config.json and prints the next steps (build, register, approve). Every question has a flag (`--help`).
import { spawnSync } from "node:child_process";
import {
  accessSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  statfsSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, platform, totalmem } from "node:os";
import { dirname, join } from "node:path";
import * as p from "@clack/prompts";
import { z } from "zod";
import { bottleHome, configPathFromEnv, microsandboxHome, validateConfig } from "./src/config.ts";
// After config.ts: local-model.ts imports config.ts, which registers local-model.ts.
import { localModelProblem } from "./src/modules/local-model.ts";
import { answered, ask, fail, ok } from "../speaker/init.ts";

export type BottleFlags = { yes?: boolean; speakerUrl?: string; modelEndpoint?: string; modelApiKey?: string; model?: string; link?: boolean };

const here = import.meta.dirname;
const MIN_FREE_GIB = 20;

const command = (cmd: string, args: string[]) => spawnSync(cmd, args, { stdio: "ignore" }).status === 0;

/** Links `bottle` into ~/.local/bin, so the Herdr mod, Herdr's + menu and the owner can type `bottle` anywhere. */
const linkCli = () => {
  const dir = join(homedir(), ".local", "bin");
  const link = join(dir, "bottle");
  const cli = join(here, "src", "cli.ts");
  const found = lstatSync(link, { throwIfNoEntry: false });
  if (!found) {
    mkdirSync(dir, { recursive: true });
    symlinkSync(cli, link);
  } else if (!(found.isSymbolicLink() && readlinkSync(link) === cli))
    fail(`${link} exists and is not this checkout's CLI`, `remove it, then link ${cli} there`);
  ok(`bottle is linked at ${link}. Outside this repository it needs a global node (mise use -g node@latest) and ${dir} on PATH.`);
};

const checkHost = () => {
  if (platform() === "darwin") {
    if (!command("sysctl", ["-n", "kern.hv_support"])) fail("hardware virtualization is not available", "use a Mac with Hypervisor.framework support");
  } else {
    try {
      accessSync("/dev/kvm", constants.R_OK | constants.W_OK);
    } catch {
      fail("/dev/kvm is missing or not accessible", "sudo usermod -aG kvm $USER, then log in again (WSL: wsl --shutdown)");
    }
  }
  if (!command("docker", ["info"])) fail("the Docker daemon is not reachable", "install Docker and start it (`bottle build` needs it)");
};

const speakerUrlProblem = (value: string) => {
  let host: string;
  try {
    host = new URL(value).hostname;
  } catch {
    return "Enter a full URL such as http://192.168.1.10:3000";
  }
  // bottle, not the VM, calls speaker, so loopback is right when both run on this machine.
  return host === "0.0.0.0" ? "0.0.0.0 is not an address to call; use http://127.0.0.1:<port> on this machine, or its LAN address" : undefined;
};

const Models = z.object({ data: z.array(z.object({ id: z.string() })) });
const Props = z.object({ default_generation_settings: z.object({ n_ctx: z.number().int().positive() }) });

async function askText(
  given: string | undefined,
  yes: boolean,
  message: string,
  validate: (v: string) => string | undefined,
  missing: [string, string],
  invalid: (v: string, p: string) => [string, string],
  norm = (s: string) => s.trim(),
) {
  const raw = await ask(given, yes, undefined, () => p.text({ message, validate: (v) => validate(norm(v ?? "")) }));
  const value = norm(raw ?? fail(...missing));
  const problem = given !== undefined ? validate(value) : undefined;
  return problem ? fail(...invalid(value, problem)) : value;
}

async function pickModel(endpoint: string, wanted: string | undefined, yes: boolean, apiKey: string | undefined) {
  const url = `http://${endpoint}/v1/models`;
  const get = (key: string | undefined) => fetch(url, { headers: key ? { authorization: `Bearer ${key}` } : {}, signal: AbortSignal.timeout(5_000) });
  const unanswered = () => fail(`the model server did not answer ${url} with a model list`, "start it, or correct the host:port (an OpenAI-compatible server)");
  let response = await get(apiKey).catch(unanswered);
  if (response.status === 401 && !apiKey && !yes) {
    apiKey = answered(await p.password({ message: "The model server wants an API key" }));
    response = await get(apiKey).catch(unanswered);
  }
  if (response.status === 401) fail(`${url} refused the API key`, "pass the server's key with --model-api-key");
  const listed = await response
    .json()
    .then((body) => Models.parse(body).data.map((entry) => entry.id))
    .catch(unanswered);
  if (listed.length === 0) fail(`${url} lists no models`, "load a model on that server");
  const chosen = (model: string) => ({ model, apiKey });
  if (wanted !== undefined)
    return listed.includes(wanted) ? chosen(wanted) : fail(`${endpoint} does not serve model ${wanted}`, `use one of: ${listed.join(", ")}`);
  if (listed.length === 1) return chosen(listed[0]!);
  if (yes) fail(`${endpoint} serves several models (${listed.join(", ")})`, "pass --model <id>");
  return chosen(
    answered(
      await p.autocomplete({
        message: `Model (${listed.length} available; type to filter, arrows move, Enter picks the highlighted one)`,
        maxItems: 8,
        options: listed.map((id) => ({ value: id, label: id })),
      }),
    ),
  );
}

// llama.cpp reports the context it actually serves; other servers may not. Asking a router loads the model, which takes a while.
const contextWindow = (endpoint: string, model: string, apiKey: string | undefined) =>
  fetch(`http://${endpoint}/props?model=${encodeURIComponent(model)}`, {
    headers: apiKey ? { authorization: `Bearer ${apiKey}` } : {},
    signal: AbortSignal.timeout(180_000),
  })
    .then(async (response) => Props.parse(await response.json()).default_generation_settings.n_ctx)
    .catch(() => undefined);

export async function initBottle(flags: BottleFlags) {
  const yes = flags.yes ?? false;
  const configPath = configPathFromEnv();
  if (existsSync(configPath)) throw new Error(`already set up: edit ${configPath}, or delete it to start over`);
  p.intro("bottle setup");
  const home = bottleHome();
  // microsandbox keeps unix sockets under the home, and socket paths are capped near 104 bytes.
  if (home.length > 60) fail(`${home} is too long a path for bottle's unix sockets`, "set BOTTLE_HOME to a shorter folder");
  // microsandbox derives socket paths about 51 bytes longer than its home, and macOS caps them below 104.
  if (microsandboxHome().length > 50)
    fail(`${microsandboxHome()} is too long a path for microsandbox's unix sockets`, "set MSB_HOME (or BOTTLE_HOME) to a shorter folder");
  checkHost();
  ok("KVM access and Docker are available.");

  const [stateRoot, outputRoot, piRoot] = ["state", "output", "pi"].map((name) => join(home, name));
  for (const directory of [home, stateRoot, outputRoot, piRoot]) mkdirSync(directory, { recursive: true, mode: 0o700 });
  // The guest image and VM disks need room, and microsandbox refuses a folder with a group- or world-writable ancestor.
  const msbHome = microsandboxHome();
  let diskMount: string | undefined;
  for (let directory = msbHome; ; directory = dirname(directory)) {
    const stat = statSync(directory, { throwIfNoEntry: false });
    if (stat) {
      diskMount ??= directory;
      if (stat.mode & 0o022 && !(stat.mode & 0o1000)) fail(`microsandbox refuses ${directory}: it is group- or world-writable`, `chmod go-w ${directory}`);
    }
    if (directory === dirname(directory)) break;
  }
  const disk = statfsSync(diskMount!);
  const freeGiB = (disk.bavail * disk.bsize) / 1024 ** 3;
  if (freeGiB < MIN_FREE_GIB)
    fail(
      `${msbHome} has ${freeGiB.toFixed(1)} GiB free and the guest image and VMs need ${MIN_FREE_GIB}`,
      "free space there, or set MSB_HOME to a folder on a larger filesystem",
    );

  const speakerUrl = await askText(
    flags.speakerUrl,
    yes,
    "Speaker's URL from this machine (http://127.0.0.1:3000 when speaker runs here, else for example http://192.168.1.10:3000)",
    speakerUrlProblem,
    ["--yes needs speaker's URL", "pass --speaker-url"],
    (value, problem) => [`speaker URL ${value} is not usable`, problem],
    (s) => s.trim().replace(/\/$/, ""),
  );

  // "none" declines a local model: the agents then think only with hosted models (OpenRouter, Claude, OpenAI), whose
  // keys the owner enters on their speaker services.
  const endpoint = await askText(
    flags.modelEndpoint,
    yes,
    "Local model server: host:port of an OpenAI-compatible server on this network (for example 192.168.1.20:8080), or none for hosted models only",
    (v) => (v === "none" ? undefined : localModelProblem(v)),
    ["--yes needs the model server", "pass --model-endpoint host:port, or --model-endpoint none"],
    (value, problem) => [`the model server ${value} ${problem}`, "pass --model-endpoint host:port, or none"],
  );
  const picked = endpoint === "none" ? undefined : await pickModel(endpoint, flags.model, yes, flags.modelApiKey);
  const model = picked?.model;

  const example = JSON.parse(readFileSync(join(here, "config.example.json"), "utf8"));
  const config = { ...example, bindHost: "127.0.0.1", speaker: { ...example.speaker, url: speakerUrl }, stateRoot, outputRoot, piRoot };
  const local = example.modules["local-model"];
  const known = local.models.some((entry: { id: string }) => entry.id === model);
  if (model) {
    const window = await contextWindow(endpoint, model, picked?.apiKey);
    if (!window) p.log.warn(`${endpoint} did not report a context size: set contextWindow on the model in config.json, or Pi assumes 128k.`);
    const entry = known ? local.models.find((m: { id: string }) => m.id === model) : { id: model, label: model };
    config.modules["local-model"] = { upstream: endpoint, models: [{ ...entry, contextWindow: window }], apiKey: picked?.apiKey };
    // A 16 GB machine holding a local model has room for one VM beside it.
    if (totalmem() < 17 * 1024 ** 3) config.maxAgents = 1;
  } else delete config.modules["local-model"];
  try {
    validateConfig(config);
  } catch (error) {
    fail(`these settings are not valid: ${(error as Error).message}`, "correct the answer");
  }
  // The starter agent files, copied once: edit them freely. The chosen local model is each one's default (a fresh speaker holds no key for the hosted ones; -m picks those).
  const agentsDir = join(home, "agents");
  if (!existsSync(agentsDir) || !readdirSync(agentsDir).length) {
    mkdirSync(agentsDir, { recursive: true });
    for (const name of readdirSync(join(here, "agents"))) {
      const text = readFileSync(join(here, "agents", name), "utf8");
      writeFileSync(join(agentsDir, name), model ? text.replace(/^---\n/, `---\nmodel: local/${model}\n`) : text);
    }
  }
  config.agentsDir = agentsDir;
  writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600, flag: "wx" });
  // The shared folder the starter templates mount read-write into every agent.
  mkdirSync(join(homedir(), "agent-space"), { recursive: true });
  ok(
    `Wrote ${configPath} and the example agent files in ${agentsDir}; state and output are under ${home}. Each agent keeps its own folder under ~/agent-space.`,
  );
  if (flags.link) linkCli();

  p.log.info(
    [
      "Next:",
      "  1. mise run bottle build      builds the guest image and Pi (about 10 GiB and several minutes the first time)",
      "  2. mise run bottle register   registers this machine with speaker (speaker must be running and signed in)",
      `  3. approve the sandbox host at ${speakerUrl}/admin (register prints the link)`,
      `  4. mise run bottle run${model ? "" : " -m openrouter/<model>"} "<prompt>"   bottle starts on demand and stops 10 minutes after its last agent`,
      `The agent works in a VM; its /output is ${outputRoot}/<date>--<template>--<id>/artifacts on this machine.`,
      "A run with a prompt ends when the agent writes /output/DONE; one without waits for `mise run bottle stop`.",
    ].join("\n"),
  );
  p.outro("bottle is set up.");
}
