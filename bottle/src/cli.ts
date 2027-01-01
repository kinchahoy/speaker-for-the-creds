#!/usr/bin/env node
import { spawn, spawnSync } from "node:child_process";
import { closeSync, existsSync, openSync, readFileSync, statSync } from "node:fs";
import { hostname } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { hc as honoClient, type InferResponseType } from "hono/client";
import { Command, InvalidArgumentError, Option } from "commander";
import { z } from "zod";
import { attach } from "./sandbox.ts";
import { bottlePid, type ControlApi } from "./server.ts";
import { registerHost } from "./speaker.ts";
import { bottleHome, configPathFromEnv, controlOrigin, findModel, loadConfig, modelSwitcher, plugins, type Config } from "./config.ts";
import { givenAtLaunch, loadAgentFiles } from "./grants.ts";
import { loadCatalog } from "./pi.ts";
import { local, scheduleInfo } from "./standing.ts";
import { closed, finishedAgents } from "./agents.ts";

/** The owner's terminal client: `bottle run | ls | attach | stop | down | serve | build | register | templates`. */
type Agent = InferResponseType<ReturnType<typeof honoClient<ControlApi>>["api"]["state"]["$get"]>["agents"][number];

// mise names the task it runs; installed on PATH, the command is plain `bottle`.
const SELF = process.env.MISE_TASK_NAME === undefined ? "bottle" : "mise run bottle";
const root = resolve(import.meta.dirname, "../..");
const configPath = configPathFromEnv();

/** Runs a host command in the foreground (the service, or the image build script) and exits with its status. */
const runHere = (file: string, args: string[]) => {
  const child = spawn(file, args, { stdio: "inherit" });
  // The terminal's Ctrl-C reaches the child too; stay alive until it has cleaned up, and pass on a TERM.
  process.on("SIGINT", () => {});
  process.on("SIGTERM", () => child.kill("SIGTERM"));
  child.on("error", (error) => {
    console.error(`error: could not run ${file}: ${error.message}`);
    process.exit(1);
  });
  child.on("exit", (code) => process.exit(code ?? 1));
};

const home = bottleHome();
const logFile = join(home, "bottle.log");
const START_WAIT_MS = 60_000;
const ATTACHABLE = ["starting", "idle", "busy", "reconfiguring", "pi-exited"];
const attachCommand = (id: string) => (SELF === "bottle" ? `bottle attach ${id}` : `cd '${root}' && ${SELF} attach ${id}`);

/** What the owner reads after Pi quits: the agent (its VM, files, and grants) is still up; only Pi is not. */
const piQuit = (id: string) =>
  `Pi quit, but agent ${id} is still running: its VM, files, and grants are kept. ${SELF} attach ${id} restarts Pi on the same session; ${SELF} stop ${id} archives the agent and shuts its VM down.`;

/** Whether Pi still runs in the guest: its zmx session ends when Pi exits (the owner quit it). */
const piRunning = (agent: Agent) => {
  const check = attach(agent.sessionId, ["sh", "-c", "zmx list --short | grep -qx pi"]);
  return spawnSync(check.file, check.args).status === 0;
};

const joinAgent = async (agent: Agent, byId: (id: string) => Promise<Agent | undefined>, detached?: () => Promise<void> | void) => {
  await attachHere(agent);
  const after = await byId(agent.id);
  if (!after || closed(after))
    return void console.log(`${agent.id} is ${after ? label(after.state) : "gone"}. Archive: ${after?.outputDir ?? agent.outputDir}`);
  if (!piRunning(after)) return void console.log(piQuit(agent.id));
  if (detached) await detached();
  else console.log(`Detached; ${agent.id} keeps running.`);
};

/** Pi's terminal in the VM, here; resolves when the owner detaches (Ctrl-\\) or Pi's session ends. */
const attachHere = (agent: Agent) =>
  new Promise<void>((done, fail) => {
    console.error(`Attaching to ${agent.name} (${agent.id}). Ctrl-\\ or closing the terminal detaches, and Pi keeps running.`);
    const terminal = attach(agent.sessionId, ["zmx", "attach", "pi"]);
    const child = spawn(terminal.file, terminal.args, { stdio: "inherit" });
    child.on("error", (error) => fail(new Error(`cannot start the terminal: ${error.message}`)));
    child.on("exit", () => done());
  });

const isUp = (control: string) =>
  fetch(`${control}/api/state`, { signal: AbortSignal.timeout(2_000) }).then(
    (response) => response.ok,
    () => false,
  );

/** Starts the service detached in its own session (it outlives this terminal, Herdr panes included) and waits until the control API answers. */
const startBottle = async (control: string) => {
  console.log(`Starting bottle (log ${logFile})`);
  const logStart = existsSync(logFile) ? statSync(logFile).size : 0;
  const out = openSync(logFile, "a", 0o600);
  const child = spawn(process.execPath, [join(import.meta.dirname, "server.ts")], {
    detached: true,
    stdio: ["ignore", out, out],
    env: { ...process.env, BOTTLE_AUTOSTART: "1" },
  });
  child.unref();
  closeSync(out);
  let exited: number | null | undefined;
  child.once("exit", (code) => (exited = code));
  for (const deadline = Date.now() + START_WAIT_MS; !(await isUp(control)); await sleep(1_000))
    if (exited !== undefined || Date.now() > deadline) {
      const tail = readFileSync(logFile, "utf8").slice(logStart).trimEnd().split("\n").slice(-20).join("\n");
      throw new Error(`bottle ${exited !== undefined ? `exited (code ${exited})` : "did not answer within a minute"}. From ${logFile}:\n${tail}`);
    }
};

/** Stops the bottle that recorded its pid; its shutdown archives open agents first. */
const stopBottle = async () => {
  const pid = bottlePid(home);
  if (!pid) return void console.log("bottle was not running");
  process.kill(pid, "SIGTERM");
  console.log(`Stopping bottle (pid ${pid}); open agents are archived first`);
  while (bottlePid(home)) await sleep(500);
  console.log("bottle stopped");
};

const age = (startedAt: string) => {
  const minutes = Math.max(0, Math.floor((Date.now() - Date.parse(startedAt)) / 60_000));
  return minutes < 60 ? `${minutes}m` : `${Math.floor(minutes / 60)}h${String(minutes % 60).padStart(2, "0")}m`;
};

/** Untrusted text on one line: control characters (terminal escapes included) and runs of whitespace become one space; cut to `max`. */
const clean = (text: string, max = 100) =>
  text
    .replace(/[\p{Cc}\s]+/gu, " ")
    .trim()
    .slice(0, max);
const label = (state: string) => state.replaceAll("-", " ");

/** Prints aligned columns (header first); `below` gives the indented lines that follow data row `at`. */
const table = (rows: string[][], below: (at: number) => string[] = () => []) => {
  const widths = rows[0]!.map((_, column) => Math.max(...rows.map((row) => row[column]!.length)));
  rows.forEach((row, at) => {
    console.log(
      row
        .map((cell, column) => cell.padEnd(widths[column]!))
        .join("  ")
        .trimEnd(),
    );
    for (const line of below(at - 1)) console.log(`    ${line}`);
  });
};

/** The config and the service's control API; every failure names what to do. */
const connect = () => {
  let config: Config;
  try {
    config = loadConfig(configPath);
  } catch (error) {
    throw new Error(`cannot load ${configPath}: ${(error as Error).message.split("\n").join(" ")}`);
  }
  const control = controlOrigin(config);
  const controlApi = honoClient<ControlApi>(control).api;

  const api = async <R extends { ok: boolean; status: number; json(): Promise<unknown> }>(request: Promise<R>): Promise<Awaited<ReturnType<R["json"]>>> => {
    let response: R;
    try {
      response = await request;
    } catch (error) {
      const cause = (error as { cause?: { code?: string } }).cause?.code ?? (error as Error).message;
      throw new Error(`cannot reach bottle at ${control} (${cause}); it is not running. \`${SELF} run\` starts it. Config: ${configPath}`);
    }
    const payload = (await response.json().catch(() => ({}))) as { message?: string; next?: string };
    if (!response.ok) throw new Error([payload.message ?? `HTTP ${response.status} from ${control}`, payload.next].filter(Boolean).join(". "));
    return payload as Awaited<ReturnType<R["json"]>>;
  };
  const agents = async (): Promise<Agent[]> => (await api(controlApi.state.$get())).agents;
  const byId = async (id: string) => (await agents()).find((agent) => agent.id === id);

  /** No id: the only open agent. Otherwise exact id or name first, then unique id or name prefix. */
  const resolveAgent = async (wanted = ""): Promise<Agent> => {
    const all = await agents();
    if (!wanted.trim()) {
      const open = all.filter((agent) => !closed(agent));
      if (open.length === 1) return open[0]!;
      throw new Error(
        `${open.length ? `${open.length} agents are open (${open.map((agent) => agent.id).join(", ")}); name one` : "no agent is open"}. See \`${SELF} ls\``,
      );
    }
    const exact = all.filter((agent) => agent.id === wanted || agent.name === wanted);
    const matches = exact.length > 0 ? exact : all.filter((agent) => agent.id.startsWith(wanted) || agent.name.startsWith(wanted));
    if (matches.length === 1) return matches[0]!;
    throw new Error(
      matches.length
        ? `"${wanted}" matches ${matches.length} agents (${matches.map((agent) => agent.id).join(", ")}). Use a longer id`
        : `no agent matches "${wanted}". See \`${SELF} ls\``,
    );
  };
  return { config, control, controlApi, api, agents, byId, resolveAgent };
};

const program = new Command(SELF)
  .description("The owner's terminal client for the bottle service.")
  .exitOverride((error) => process.exit(error.exitCode === 1 ? 2 : error.exitCode)); // usage errors exit 2

program
  .command("run")
  .helpGroup("Run/join:")
  .description("Start an agent and attach to its Pi terminal (Ctrl-\\ detaches); with a prompt it runs once and archives when Pi writes /output/DONE")
  .argument("[prompt]", "what the agent should do; none opens Pi for you to type")
  .option("-d, --detach", "do not attach: print the attach command and return (the agent is unattended)")
  .option("-t, --template <name>", "template (see `templates`); its file body is the prompt when none is given", "builder")
  .option("-m, --model <id|alias>", "model role, id or alias; default: the template's model")
  .option(
    "-f, --folder <share[:rw]>",
    "ask for a speaker share on the launch card (repeatable): read-only at /input/<share>, with :rw at /space/<share>",
    (spec: string, all: string[] = []) => [...all, spec],
  )
  .option("--name <name>", "agent name")
  .option("--hours <n>", "wall-clock deadline in hours from launch", (text) => {
    const hours = z.coerce.number().positive().safeParse(text);
    if (!hours.success) throw new InvalidArgumentError("a positive number of hours");
    return hours.data;
  })
  .option("--compact-at <tokens>", "compact Pi's context past this many tokens (the model needs a contextWindow)", (text) => {
    const tokens = z.coerce.number().int().positive().safeParse(text);
    if (!tokens.success) throw new InvalidArgumentError("a positive number of tokens");
    return tokens.data;
  })
  .addOption(new Option("--attended", "Pi may ask questions even when detached").conflicts("unattended"))
  .option("--unattended", "Pi records assumptions instead of asking, even when attached")
  .action(async (prompt: string | undefined, values) => {
    const { config, control, controlApi, api, byId } = connect();
    const { template, name, model, hours, compactAt } = values;
    // Attached unless asked otherwise or there is no terminal to attach; an agent nobody watches is unattended.
    const detach = values.detach || !(process.stdin.isTTY && process.stdout.isTTY);
    const attended = values.attended ? true : values.unattended || detach ? false : undefined;
    console.log(`Connecting to bottle at ${control} (speaker ${config.speaker.url})`);
    if (!(await isUp(control))) await startBottle(control);
    const { id, outputDir } = await api(
      controlApi.agents.$post({ json: { name, template, model, prompt, attended, hours, compactAt, shares: values.folder } }),
    );
    let agent = await byId(id);
    const request = agent?.pendingRequests[0]?.id;
    console.log(
      `${agent?.state === "awaiting-grant" ? "Waiting for approval" : "Starting"}: ${id} (${clean(agent?.title ?? agent?.name ?? name ?? template)}), ${template}, ${clean(agent?.model ?? model ?? "default model")}`,
    );
    if (request) console.log(`  Approve: ${config.speaker.url}/admin#request-${request}`);
    if (detach) console.log(`  Attach:  ${attachCommand(id)}`);
    // Many owners meet /output and DONE here first: say where the files land and what ends the run.
    console.log(
      `  Files:   ${join(config.outputRoot, outputDir, "artifacts")} (the VM's /output, live)${prompt ? "; the agent writes /output/DONE when finished, and bottle then archives the run" : ""}`,
    );
    if (detach) return void (await plugins(config).hooks.callHook("client:detached", id, config.outputRoot));
    while (agent?.state === "awaiting-grant") {
      await sleep(2_000);
      agent = await byId(id);
    }
    if (!agent || !ATTACHABLE.includes(agent.state)) throw new Error(`agent ${id} is ${agent?.state ?? "gone"}; see ${SELF} ls`);
    await joinAgent(agent, byId, async () => {
      console.log(`Detached; ${id} keeps running. Attach: ${attachCommand(id)}`);
      await plugins(config).hooks.callHook("client:detached", id, config.outputRoot);
    });
  });

program
  .command("attach")
  .helpGroup("Run/join:")
  .description("Open an agent's Pi terminal; Ctrl-\\ detaches and leaves Pi running")
  .argument("[id|name]", "default: the only open agent")
  .action(async (wanted?: string) => {
    const { controlApi, api, byId, resolveAgent } = connect();
    const agent = await resolveAgent(wanted);
    if (!ATTACHABLE.includes(agent.state)) throw new Error(`agent ${agent.id} is ${agent.state}, so it has no terminal to attach to`);
    // Resuming restarts Pi when it has quit; otherwise Pi is still running on its live session.
    await api(controlApi.agents[":id"].resume.$post({ param: { id: agent.id } }));
    await joinAgent(agent, byId);
  });

program
  .command("stop")
  .helpGroup("Run/join:")
  .description("Close an agent and archive its artifacts and transcript")
  .argument("[id|name]", "default: the only open agent")
  .action(async (wanted?: string) => {
    const { config, controlApi, api, resolveAgent } = connect();
    const agent = await resolveAgent(wanted);
    await api(controlApi.agents[":id"].close.$post({ param: { id: agent.id } }));
    console.log(`Closing and archiving ${agent.id} (${clean(agent.name)}) into ${config.outputRoot}. \`${SELF} ls\` shows when it is done.`);
  });

program
  .command("ls")
  .helpGroup("Inspect:")
  .description("List live agents, and the last finished ones")
  .option("--json", "print JSON")
  .action(async ({ json }) => {
    const { config, control, controlApi, api } = connect();
    // The control API's state as it is, for the Herdr mod when bottle is on another machine.
    if (json) return void console.log(JSON.stringify(await api(controlApi.state.$get())));
    const state = (await isUp(control)) ? await api(controlApi.state.$get()) : undefined;
    const list: Agent[] = state?.agents ?? [];
    console.log(state ? `speaker: ${state.speaker}` : `bottle is not running (${control}); start an agent with: ${SELF} run "<prompt>"`);
    if (list.length > 0)
      table(
        [
          ["ID", "TASK", "STATE", "MODEL", "AGE"],
          ...list.map((agent) => [
            agent.id,
            clean(agent.title ? `${agent.title} (${agent.name})` : agent.name),
            agent.done ? "done" : label(agent.state),
            clean(agent.model ?? "-"),
            agent.startedAt ? age(agent.startedAt) : "-",
          ]),
        ],
        (at) => {
          const agent = list[at];
          if (!agent) return [];
          return [
            ...(closed(agent) || !agent.summary ? [] : [`Latest: ${clean(agent.summary)}`]),
            ...agent.pendingRequests.flatMap((request) => [
              `Request ${request.id}: ${clean(request.what)} (${clean(request.reason)})`,
              `Approve: ${config.speaker.url}/admin#request-${request.id}`,
            ]),
            ...(agent.launchGrants.length ? [`Launch-held: ${agent.launchGrants.join(", ")}`] : []),
          ];
        },
      );
    const finished = finishedAgents(config.outputRoot);
    if (finished.length > 0) {
      console.log("\nFinished:");
      table([["ID", "TASK", "OUTCOME", "ARCHIVE"], ...finished.map(({ id, name, state, outputDir }) => [id, clean(name), label(state), outputDir])]);
    }
  });

program
  .command("templates")
  .helpGroup("Inspect:")
  .description("List the launch templates and the models (with aliases); works without bottle running")
  .option("--json", "print JSON")
  .action(async ({ json }) => {
    const { config } = connect();
    const { extensions } = loadCatalog(config);
    const templates = loadAgentFiles(config.agentsDir).map((template) => ({
      id: template.id,
      label: template.label,
      file: template.file,
      // The model behind a role, which the Herdr launch form preselects.
      ...(template.model && { model: config.roles[template.model] ?? template.model }),
      ...(template.model && config.roles[template.model] && { role: template.model }),
      mode: template.mode,
      ...scheduleInfo(template),
      ...(template.compactAt && { compactAt: template.compactAt }),
      ...(template.until && { until: template.until }),
      // What the template gives at launch without a speaker card; the Herdr launch form shows it.
      extensions: givenAtLaunch(template, extensions).map((id) => `ext:${id}`),
      want: template.want,
    }));
    const models = (
      await Promise.all(
        plugins(config).sources.map(async (source) => {
          const up = (await source.up?.()) ?? true;
          return source.models.map(({ id, alias, label }) => ({ id, alias, label, local: Boolean(source.up), up }));
        }),
      )
    ).flat();
    if (json) return void console.log(JSON.stringify({ templates, models, roles: config.roles }));
    table([
      ["TEMPLATE", "DEFAULT MODEL", "NEXT", "DESCRIPTION"],
      ...templates.map((entry) => [
        entry.id,
        entry.role ? `${entry.model} (${entry.role})` : (entry.model ?? "-"),
        entry.nextRun ? local(new Date(entry.nextRun)) : "-",
        entry.label,
      ]),
    ]);
    console.log();
    table([
      ["ALIAS", "MODEL", "DESCRIPTION", "AVAILABILITY"],
      ...models.map((entry) => [entry.alias ?? "-", entry.id, entry.label, entry.local ? (entry.up ? "up" : "down") : "-"]),
    ]);
    const roles = Object.entries(config.roles);
    if (roles.length) {
      console.log();
      table([["ROLE", "MODEL"], ...roles.map(([role, target]) => [role, findModel(config, target)!.id])]);
    }
  });

program
  .command("model")
  .helpGroup("Inspect:")
  .description("Show or switch the active local model (requires a switchable plugin such as local-llama)")
  .argument("[name]", "preset id to load")
  .option("--force", "switch even if an open bottle agent or active slot is using another model")
  .option("--json", "print JSON")
  .action(async (name: string | undefined, { force, json }: { force?: boolean; json?: boolean }) => {
    const { config, control, controlApi, api } = connect();
    let state: {
      up: boolean;
      active?: string;
      busy?: boolean;
      holders: { id: string; name: string; model: string }[];
      lockReason?: string;
      models: { id: string; label: string; status: string }[];
    };
    if (await isUp(control)) {
      state = name
        ? await api(controlApi["local-model"].$post({ json: { model: name, ...(force && { force }) } }))
        : await api(controlApi["local-model"].$get());
    } else {
      const switcher = modelSwitcher(config);
      if (!switcher) throw new Error("no switchable local model plugin is enabled in config.json");
      if (name) await switcher.switchTo(name, { force });
      const raw = await switcher.status();
      const lockReason = raw.busy ? (raw.busyReason ?? `serving a request on ${raw.active}`) : undefined;
      state = { ...raw, holders: [], ...(lockReason && { lockReason }) };
    }
    if (json) return void console.log(JSON.stringify(state));
    if (!state.up) return void console.log("local model server is not answering");
    console.log(`active: ${state.active ?? "none"}${state.lockReason ? ` (locked: ${state.lockReason})` : ""}`);
    table([["PRESET", "STATUS", "LABEL"], ...state.models.map((m) => [m.id, m.status, m.label])]);
  });

program
  .command("register")
  .helpGroup("Host operations:")
  .description("Register this host as a speaker sandbox host")
  .option("--name <name>", "host name (default: this machine's)")
  .action(async ({ name = hostname() }) => {
    const { config } = connect();
    const id = await registerHost(config, configPath, name);
    console.log(`Registered sandbox host "${name}". Approve it at ${config.speaker.url}/admin#host-${id}, then launch an agent with \`${SELF} run\`.`);
  });

program
  .command("serve")
  .helpGroup("Host operations:")
  .description("Run the bottle service in the foreground; Ctrl-C stops it")
  .action(() => runHere(process.execPath, [join(import.meta.dirname, "server.ts")]));

program.command("down").helpGroup("Host operations:").description("Stop bottle; its open agents are archived first").action(stopBottle);

program
  .command("build")
  .helpGroup("Host operations:")
  .description("Build the guest image into microsandbox and the Pi tree into piRoot; `build pi` or `build guest` builds one")
  .allowUnknownOption()
  .argument("[args...]")
  .action((args: string[]) => runHere(join(import.meta.dirname, "..", "guest/build.sh"), args));

program
  .command("pull")
  .helpGroup("Host operations:")
  .description("Pull prebuilt guest image and Pi tree from GHCR into microsandbox and piRoot (faster than `build`)")
  .allowUnknownOption()
  .argument("[args...]")
  .action((args: string[]) => runHere(join(import.meta.dirname, "..", "guest/build.sh"), ["pull", ...args]));

try {
  await program.parseAsync();
} catch (error) {
  console.error(`error: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}
