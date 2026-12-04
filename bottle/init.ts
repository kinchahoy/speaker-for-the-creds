// `mise run init bottle`: first-time setup. Checks the host, asks speaker's URL and the model server, writes
// ~/.bottle/config.json and prints the next steps (build, register, approve). Every question has a flag (`--help`).
import { spawnSync } from "node:child_process";
import { accessSync, constants, existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, statfsSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, platform } from "node:os";
import { dirname, join } from "node:path";
import * as p from "@clack/prompts";
import { z } from "zod";
import { bottleHome, configPathFromEnv, microsandboxHome, validateConfig } from "./src/config.ts";
// After config.ts: local-model.ts imports config.ts, which registers local-model.ts.
import { localModelProblem } from "./src/modules/local-model.ts";
import { answered, ask, fail, ok } from "../speaker/init.ts";

// The one place that resolves commander for the root init.ts, which has no dependencies of its own.

export type BottleFlags = { yes?: boolean; speakerUrl?: string; modelEndpoint?: string; model?: string; link?: boolean };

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

/** The first existing directory at or above the path: where a new home would be created. */
const existingAncestor = (path: string): string => (existsSync(path) ? path : existingAncestor(dirname(path)));

const speakerUrlProblem = (value: string) => {
  let host: string;
  try {
    host = new URL(value).hostname;
  } catch {
    return "Enter a full URL such as http://192.168.1.10:3000";
  }
  return host === "localhost" || host === "0.0.0.0" || host === "[::1]" || host.startsWith("127.")
    ? "A VM cannot reach a loopback address; use this machine's LAN address, for example http://192.168.1.10:3000"
    : undefined;
};

const Models = z.object({ data: z.array(z.object({ id: z.string() })) });

async function pickModel(endpoint: string, wanted: string | undefined, yes: boolean) {
  const url = `http://${endpoint}/v1/models`;
  const listed = await fetch(url, { signal: AbortSignal.timeout(5_000) })
    .then(async (response) => Models.parse(await response.json()).data.map((entry) => entry.id))
    .catch(() => fail(`the model server did not answer ${url} with a model list`, "start it, or correct the host:port (an OpenAI-compatible server)"));
  if (listed.length === 0) fail(`${url} lists no models`, "load a model on that server");
  if (wanted !== undefined) return listed.includes(wanted) ? wanted : fail(`${endpoint} does not serve model ${wanted}`, `use one of: ${listed.join(", ")}`);
  if (listed.length === 1) return listed[0]!;
  if (yes) fail(`${endpoint} serves several models (${listed.join(", ")})`, "pass --model <id>");
  return answered(
    await p.autocomplete({
      message: `Model (${listed.length} available; type to filter, arrows move, Enter picks the highlighted one)`,
      maxItems: 8,
      options: listed.map((id) => ({ value: id, label: id })),
    }),
  );
}

export async function initBottle(flags: BottleFlags) {
  const yes = flags.yes ?? false;
  const configPath = configPathFromEnv();
  if (existsSync(configPath)) throw new Error(`already set up: edit ${configPath}, or delete it to start over`);
  p.intro("bottle setup");
  const home = bottleHome();
  // microsandbox keeps unix sockets under the home, and socket paths are capped near 104 bytes.
  if (home.length > 60) fail(`${home} is too long a path for bottle's unix sockets`, "set BOTTLE_HOME to a shorter folder");
  checkHost();
  ok("KVM access and Docker are available.");

  const [stateRoot, outputRoot, piRoot] = ["state", "output", "pi"].map((name) => join(home, name));
  for (const directory of [home, stateRoot, outputRoot, piRoot]) mkdirSync(directory, { recursive: true, mode: 0o700 });
  // The guest image and VM disks need room, and microsandbox refuses a folder with a group- or world-writable ancestor.
  const msbHome = microsandboxHome();
  const disk = statfsSync(existingAncestor(msbHome));
  const freeGiB = (disk.bavail * disk.bsize) / 1024 ** 3;
  if (freeGiB < MIN_FREE_GIB)
    fail(
      `${msbHome} has ${freeGiB.toFixed(1)} GiB free and the guest image and VMs need ${MIN_FREE_GIB}`,
      "free space there, or set MSB_HOME to a folder on a larger filesystem",
    );
  for (let directory = msbHome; ; directory = dirname(directory)) {
    const mode = statSync(directory, { throwIfNoEntry: false })?.mode ?? 0;
    if (mode & 0o022 && !(mode & 0o1000)) fail(`microsandbox refuses ${directory}: it is group- or world-writable`, `chmod go-w ${directory}`);
    if (directory === dirname(directory)) break;
  }

  const speakerUrl =
    (
      await ask(flags.speakerUrl, yes, undefined, () =>
        p.text({
          message: "Speaker's URL as the VMs see it; bottle asks speaker before granting any access",
          placeholder: "http://192.168.1.10:3000",
          validate: (v) => speakerUrlProblem(v ?? ""),
        }),
      )
    )?.replace(/\/$/, "") ?? fail("--yes needs speaker's URL", "pass --speaker-url");
  const urlProblem = speakerUrlProblem(speakerUrl);
  if (urlProblem) fail(`speaker URL ${speakerUrl} is not usable`, urlProblem);

  // "none" declines a local model: the agents then think only with hosted models (OpenRouter, Claude, OpenAI), whose
  // keys the owner enters on their speaker services.
  const endpoint =
    (
      await ask(flags.modelEndpoint, yes, undefined, () =>
        p.text({
          message:
            "Local model server: host:port of an OpenAI-compatible server on this network (for example 192.168.1.20:8080), or none for hosted models only",
          validate: (v) => (v?.trim() === "none" ? undefined : localModelProblem(v?.trim() ?? "")),
        }),
      )
    )?.trim() ?? fail("--yes needs the model server", "pass --model-endpoint host:port, or --model-endpoint none");
  const endpointProblem = endpoint === "none" ? undefined : localModelProblem(endpoint);
  if (endpointProblem) fail(`the model server ${endpoint} ${endpointProblem}`, "pass --model-endpoint host:port, or none");
  const model = endpoint === "none" ? undefined : await pickModel(endpoint, flags.model, yes);

  const example = JSON.parse(readFileSync(join(here, "config.example.json"), "utf8"));
  const config = { ...example, bindHost: "127.0.0.1", speaker: { ...example.speaker, url: speakerUrl }, stateRoot, outputRoot, piRoot };
  const local = example.modules["local-model"];
  const known = local.models.some((entry: { id: string }) => entry.id === model);
  if (model) config.modules["local-model"] = { upstream: endpoint, models: known ? local.models : [{ id: model, label: model }] };
  else delete config.modules["local-model"];
  try {
    validateConfig(config);
  } catch (error) {
    fail(`these settings are not valid: ${(error as Error).message}`, "correct the answer");
  }
  writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600, flag: "wx" });
  // The shared folder the starter templates mount read-write into every agent.
  mkdirSync(join(homedir(), "agent-space"), { recursive: true });
  ok(`Wrote ${configPath}; state and output are under ${home}. Each agent keeps its own folder under ~/agent-space.`);
  if (flags.link) linkCli();

  p.log.info(
    [
      "Next:",
      "  1. mise run bottle build      builds the guest image and Pi (about 10 GiB and several minutes the first time)",
      "  2. mise run bottle register   registers this machine with speaker (speaker must be running and signed in)",
      `  3. approve the sandbox host at ${speakerUrl}/admin (register prints the link)`,
      `  4. mise run bottle run${model ? "" : " -m openrouter/<model>"} "<prompt>"   bottle starts on demand and stops 10 minutes after its last agent`,
    ].join("\n"),
  );
  p.outro("bottle is set up.");
}
