// `mise run init speaker | bottle [flags]`: first-time setup. Every flag is declared here once; --help prints them.
import { spawnSync } from "node:child_process";
import { accessSync, constants, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { homedir, platform } from "node:os";
import { join } from "node:path";
import { parseEnv } from "node:util";
import { Command } from "commander";
import { initBottle } from "./bottle/init.ts";
import { configPathFromEnv, loadConfig, microsandboxHome } from "./bottle/src/config.ts";
import { readHostToken } from "./bottle/src/speaker.ts";
import { initPacks } from "./speaker/packs.ts";
import { fail, initSpeaker, installDir } from "./speaker/init.ts";

const program = new Command("mise run init").description(
  "First-time setup. Everything on one computer: quickstart. Speaker and bottle on different computers: speaker on one, bottle on the other. Scripts pass --yes and the flags.",
);

program
  .command("speaker")
  .description("only speaker, run without Docker: owner password, the address others reach it at, and ~/speaker/.env")
  .option("--yes", "take every default, so scripts never prompt (needs --password-stdin)")
  .option("--data-dir <dir>", "where speaker keeps its data (keys, settings)", join(homedir(), ".local", "share", "speaker"))
  .option("--port <n>", "web port: the admin page and agents use it", "3000")
  .option("--proxy-port <n>", "secrets proxy port: agents send HTTPS here to use secrets", "3128")
  .option("--ssh-port <n>", "SSH jump server port: SSH and folders go through it", "2222")
  .option("--address <ip>", "address agents and VMs use to reach this machine (default: its LAN address)")
  .option("--public-url <url>", "URL opened in the browser, when speaker is behind a reverse proxy")
  .option("--trusted-proxy <ip>", "the reverse proxy's IP address or name")
  .option("--unlock <how>", "how speaker unlocks after a restart: password, keyfile, tpm or keychain (default: password)")
  .option("--password-stdin", "read the owner password from standard input")
  .option("--env-path <file>", "where to write the settings", join(installDir(), ".env"))
  .action(initSpeaker);

program
  .command("packs")
  .description("only the packs: agent files, speaker resources and bottle plugins, into the install folder (SPEAKER_HOME, default ~/speaker)")
  .option("--yes", "take every default: the local-folder pack, sharing <install folder>/shared")
  .option("--dir <dir>", "the install folder")
  .option("--packs <ids>", "comma-separated pack ids, such as local-folder,obsidian")
  .option("--folder <dir>", "local-folder pack: the folder to share")
  .action(initPacks);

program
  .command("bottle")
  .description("only bottle, on the computer that runs the agents' VMs: host checks, speaker's URL and the model, in ~/speaker/bottle/config.json")
  .option("--yes", "take every default, so scripts never prompt (needs --speaker-url and --model-endpoint)")
  .option("--speaker-url <url>", "speaker's URL from this machine: http://127.0.0.1:3000 when speaker runs here, else e.g. http://192.168.1.10:3000")
  .option("--model-endpoint <host:port>", "the local model server, an OpenAI-compatible host:port, or none for hosted models only")
  .option("--model-api-key <key>", "the local model server's API key, if it demands one")
  .option("--context-window <tokens>", "local model context size. With --model, skip discovery and configure offline")
  .option("--model <id>", "the model to use (needed under --yes when the server lists several)")
  .option("--link", "link bottle into ~/.local/bin, so it runs from any folder (the Herdr mod needs it)")
  .action(initBottle);

// Each check returns its "ok" text or throws "<what>. Fix: <how>". Read-only: nothing is started, registered or changed, and no token is printed.
const here = import.meta.dirname;
const speakerEnv = () => {
  const file = join(installDir(), ".env");
  return existsSync(file) ? parseEnv(readFileSync(file, "utf8")) : fail(`${file} is missing`, "run mise run init quickstart");
};
const health = async () => {
  const env = speakerEnv();
  const response = await fetch(`http://127.0.0.1:${env.PORT ?? 3000}/_speaker/health`, { signal: AbortSignal.timeout(3_000) }).catch(() => undefined);
  return { env, up: response?.ok ? ((await response.json()) as { locked: boolean }) : undefined };
};
const portFree = (port: number) =>
  new Promise<boolean>((resolve) => {
    const server = createServer().once("error", () => resolve(false));
    server.listen(port, "127.0.0.1", () => server.close(() => resolve(true)));
  });

const guestLoaded = (config: ReturnType<typeof loadConfig>) => {
  const images =
    spawnSync(join(here, "bottle/node_modules/.bin/msb"), ["image", "ls"], { encoding: "utf8", env: { ...process.env, MSB_HOME: microsandboxHome() } })
      .stdout ?? "";
  return images.split("\n").some((line) => line.split(/\s+/)[0]?.split(":")[0] === config.guestImage);
};

type Check = [string, () => Promise<string>];
const speakerChecks: Check[] = [
  [
    "docker",
    async () =>
      spawnSync("docker", ["info"], { stdio: "ignore" }).status === 0
        ? "Docker is running"
        : fail("Docker is not running", "start Docker (bottle build and the speaker container need it)"),
  ],
  [
    "ports",
    async () => {
      const { env, up } = await health();
      const ports = [env.PORT ?? 3000, env.PROXY_PORT, env.SSH_PORT].filter((port) => port !== undefined).map(Number);
      if (up) return `ports ${ports.join(", ")} belong to the running speaker`;
      for (const port of ports)
        if (!(await portFree(port)))
          fail(
            `port ${port} is in use and speaker is not answering on it`,
            `stop what uses it, or change PORT, PROXY_PORT or SSH_PORT in ${join(installDir(), ".env")}`,
          );
      return `ports ${ports.join(", ")} are free`;
    },
  ],
  [
    "speaker",
    async () => {
      const { env, up } = await health();
      if (!up) return fail(`speaker does not answer on port ${env.PORT ?? 3000}`, "mise run speaker:up (Docker), or mise run init quickstart");
      return up.locked ? fail("speaker is locked", `sign in at ${env.PUBLIC_URL}/admin`) : "speaker is reachable and unlocked";
    },
  ],
];
const bottleChecks = (config: ReturnType<typeof loadConfig>): Check[] => [
  [
    "kvm",
    async () => {
      if (platform() === "darwin")
        return spawnSync("sysctl", ["-n", "kern.hv_support"], { stdio: "ignore" }).status === 0
          ? "hardware virtualization is available"
          : fail("hardware virtualization is not available", "use a Mac with Hypervisor.framework");
      try {
        accessSync("/dev/kvm", constants.R_OK | constants.W_OK);
      } catch {
        fail("/dev/kvm is missing or not accessible", "sudo usermod -aG kvm $USER, then log in again (WSL: wsl --shutdown)");
      }
      return "/dev/kvm is usable";
    },
  ],
  [
    "guest image",
    async () => {
      return guestLoaded(config)
        ? `guest image ${config.guestImage} is loaded`
        : fail(`guest image ${config.guestImage} is not loaded`, "mise run bottle pull (or mise run bottle build)");
    },
  ],
  [
    "host approval",
    async () => {
      let token: string;
      try {
        token = readHostToken(config);
      } catch {
        return fail("this machine is not registered with speaker", "mise run bottle register");
      }
      const response = await fetch(`${config.speaker.url}/_speaker/hosts/self`, {
        headers: { authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(5_000),
      }).catch(() => undefined);
      return response?.ok
        ? "speaker has approved this machine as a sandbox host"
        : fail(
            `speaker did not accept this host (${response?.status ?? "no answer"})`,
            `approve it in ${config.speaker.url}/admin, or sign in there if speaker is locked`,
          );
    },
  ],
];

const runChecks = async () => {
  const configPath = configPathFromEnv();
  const bottle = existsSync(configPath) ? loadConfig(configPath) : undefined;
  for (const [name, run] of [...speakerChecks, ...(bottle ? bottleChecks(bottle) : [])])
    try {
      console.log(`ok    ${name}: ${await run()}`);
    } catch (error) {
      console.log(`FAIL  ${name}: ${(error as Error).message}`);
      process.exitCode = 1;
    }
  if (!bottle) console.log(`skip  bottle: not set up (${configPath} is missing); mise run init bottle`);
};

program.command("check").description("changes nothing: tests Docker, speaker and (if set up) bottle, and prints the fix for each failure").action(runChecks);

// One command for a single laptop. Each step is skipped when its result exists, so rerunning after the owner acts in /admin continues where it stopped.
program
  .command("quickstart")
  .description("everything on this computer: speaker (in Docker), bottle and the starter packs, then check; run it again after each step in /admin")
  .action(async () => {
    const step = (...args: string[]) => spawnSync(process.execPath, args, { stdio: "inherit" }).status === 0 || process.exit(1);
    const init = (...args: string[]) => step(join(here, "init.ts"), ...args);
    const cli = join(here, "bottle/src/cli.ts");
    const envFile = join(installDir(), ".env");
    // Speaker runs in Docker here, because the shared-folder starter is served from inside its container; the owner sets the password in /admin.
    if (!existsSync(envFile)) {
      mkdirSync(installDir(), { recursive: true });
      writeFileSync(envFile, "# Written by `mise run init quickstart`.\nPUBLIC_URL=http://127.0.0.1:3000\nPORT=3000\nPROXY_PORT=3128\nSSH_PORT=2222\n", { mode: 0o600 });
    }
    const env = speakerEnv();
    const configPath = configPathFromEnv();
    if (!existsSync(configPath)) {
      init("bottle", "--speaker-url", `http://127.0.0.1:${env.PORT ?? 3000}`);
      init("packs");
    }
    const { up } = await health();
    if (!up) {
      if (spawnSync("mise", ["run", "speaker:up"], { cwd: here, stdio: "inherit" }).status !== 0) process.exit(1);
      return console.log(`Started speaker. Open ${env.PUBLIC_URL}/admin and set (or enter) the owner password, then run mise run init quickstart again.`);
    }
    if (up.locked) return console.log(`Speaker is locked: sign in at ${env.PUBLIC_URL}/admin, then run mise run init quickstart again.`);
    const config = loadConfig(configPath);
    if (!existsSync(join(config.stateRoot, "speaker.token"))) {
      if (!guestLoaded(config)) step(cli, "pull");
      step(cli, "register");
      return console.log("Approve this machine in /admin (link above), then run mise run init quickstart again.");
    }
    await runChecks();
  });

try {
  await program.parseAsync();
} catch (error) {
  console.error(`error: ${(error as Error).message}`);
  process.exitCode = 1;
}
