import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { serve } from "@hono/node-server";
import { Hono, type ErrorHandler } from "hono";
import { bearerAuth } from "hono/bearer-auth";
import { HTTPException } from "hono/http-exception";
import { validator } from "hono/validator";
import { z } from "zod";
import { reconcile } from "./sandbox.ts";
import { bottleHome, configPathFromEnv, loadConfig, modelSwitcher, plugins, type Config } from "./config.ts";
import { errorBody } from "../../speaker/grants.ts";
import { codes, StatusError } from "./grants.ts";
import { loadCatalog } from "./pi.ts";
import { readHostToken } from "./speaker.ts";
import { startScheduler } from "./standing.ts";
import { closed, finishedAgents, Agents, type Agent } from "./agents.ts";

type Env = { Variables: { agent: Agent } };

const NewAgent = z
  .object({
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
  })
  .strict();

/** Every error answers speaker's shape, `{ error, message, next? }`: a StatusError or Hono's own HTTPException (a bad token, malformed JSON) carries its status, bad input is 400, anything else 500. */
export const failure: ErrorHandler = (error, context) => {
  const status = (
    error instanceof StatusError || error instanceof HTTPException ? error.status : error instanceof z.ZodError ? 400 : 500
  ) as keyof typeof codes;
  const message = error instanceof z.ZodError ? z.prettifyError(error) : error.message;
  const next = error instanceof StatusError ? error.next : undefined;
  return context.json(errorBody(codes[status], message, next === undefined ? {} : { next }), status);
};

/** The owner's CLI drives this API. Browsers carry an Origin header, so any request with one is refused. */
export const startControl = (config: Config, agents: Agents) => {
  const expectedHost = `${config.bindHost}:${config.controlPort}`;
  const app = new Hono();

  app.use(async (context, next) => {
    if (context.req.header("origin") || context.req.header("host") !== expectedHost)
      return context.json(errorBody("denied", "this request is not from the bottle CLI", { next: "use the bottle CLI: bottle help" }), 403);
    await next();
  });

  const listAgents = () =>
    agents.list().map((agent) => ({
      id: agent.id,
      name: agent.name,
      template: agent.templateId,
      state: agent.state,
      attended: agent.attended,
      model: agent.model,
      outputDir: basename(agent.outputDir),
      startedAt: agent.startedAt,
      sessionId: agent.guest.sessionId,
      speakerAgentId: agent.speakerAgentId,
      pendingRequests: agents.pendingRequests(agent),
      launchGrants: agent.launchExt.map((id) => `ext:${id}`),
      done: agents.done(agent),
      summary: agent.lastMessage,
      title: agent.title,
    }));

  const localModelState = async () => {
    const switcher = modelSwitcher(config);
    if (!switcher) throw new StatusError(404, "no switchable local model plugin is enabled");
    const state = await switcher.status();
    const holders = agents
      .list()
      .filter((agent) => !closed(agent) && agent.model.startsWith(switcher.prefix))
      .map((agent) => ({ id: agent.id, name: agent.name, model: agent.model.slice(switcher.prefix.length) }));
    const lockReason = holders.length
      ? `open agent${holders.length > 1 ? "s" : ""}: ${holders.map((h) => `${h.name} (${h.model})`).join(", ")}`
      : state.busy
        ? (state.busyReason ?? `serving a request on ${state.active}`)
        : undefined;
    return { ...state, holders, ...(lockReason && { lockReason }) };
  };

  const routes = app
    .get("/api/state", (context) =>
      context.json({
        agents: listAgents(),
        speaker: agents.speakerStatus(),
        finished: finishedAgents(config.outputRoot),
        // Where archives are on the bottle machine itself: outputRoot, or BOTTLE_HOST_OUTPUT when bottle runs in a container.
        // It stays in this process: the guest's environment and /etc/bottle are built from explicit values only.
        archives: process.env.BOTTLE_HOST_OUTPUT || config.outputRoot,
        hasModelSwitcher: Boolean(modelSwitcher(config)),
      }),
    )
    .get("/api/local-model", async (context) => context.json(await localModelState()))
    .post(
      "/api/local-model",
      validator("json", (body) =>
        z
          .object({ model: z.string().min(1), force: z.boolean().optional() })
          .strict()
          .parse(body),
      ),
      async (context) => {
        const switcher = modelSwitcher(config);
        if (!switcher) throw new StatusError(404, "no switchable local model plugin is enabled");
        const { model, force } = context.req.valid("json");
        const holders = agents
          .list()
          .filter((agent) => !closed(agent) && agent.model.startsWith(switcher.prefix) && agent.model !== `${switcher.prefix}${model}`);
        if (holders.length && !force)
          throw new StatusError(
            409,
            `local model is locked by ${holders.map((a) => `${a.name} (${a.model.slice(switcher.prefix.length)})`).join(", ")}; stop them or pass --force`,
          );
        await switcher.switchTo(model, { force });
        return context.json(await localModelState());
      },
    )
    .post(
      "/api/agents",
      validator("json", (body) => NewAgent.parse(body)),
      async (context) => context.json(await agents.create(context.req.valid("json")).then(({ id, outputDir }) => ({ id, outputDir: basename(outputDir) }))),
    )
    .post("/api/agents/:id/resume", async (context) => context.json({ resumed: await agents.resume(agents.get(context.req.param("id"))) }))
    .post("/api/agents/:id/close", (context) => {
      const agent = agents.get(context.req.param("id"));
      if (closed(agent)) throw new StatusError(409, `agent ${agent.id} is already ${agent.state}`);
      agents.close(agent).catch((error: Error) => console.error(`archive of ${agent.id} failed: ${error.message}`)); // the state records it
      return context.json({ closing: agent.id }, 202);
    })
    .onError(failure);
  serve({ fetch: app.fetch, hostname: config.bindHost, port: config.controlPort });
  console.log(`control  http://${expectedHost}`);
  return routes;
};
export type ControlApi = ReturnType<typeof startControl>;

/** The mapped guest endpoint only accepts an agent token and only reports status. */
const startGuestListener = (config: Config, agents: Agents) => {
  const app = new Hono<Env>();

  app.use(
    bearerAuth<Env>({
      verifyToken: (token, context) => {
        const agent = agents.byGuestToken.get(token);
        if (agent) context.set("agent", agent);
        return agent !== undefined;
      },
    }),
  );

  app.post(
    "/guest/status",
    validator("json", (body) =>
      z
        .object({
          busy: z.boolean(),
          summary: z.string().max(400).optional(),
          title: z
            .string()
            .trim()
            .min(1)
            .max(60)
            .refine((t) => !/\p{Cc}/u.test(t), "title has control characters")
            .optional(),
        })
        .strict()
        .parse(body),
    ),
    (context) => {
      const agent = context.get("agent");
      const { busy, summary, title } = context.req.valid("json");
      agents.report(agent, busy);
      if (summary) agent.lastMessage = summary;
      if (title && title !== agent.title) {
        agent.title = title;
        agents.reportTitles();
      }
      return context.json({ state: agent.state });
    },
  );

  app.onError(failure);
  const server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: config.guestPort });
  console.log(`guest    127.0.0.1:${config.guestPort}`);
  return server;
};

/** Starts the trusted service: catalog, launch templates, agent manager, and both listeners. */
const startService = (config: Config) => {
  const catalog = loadCatalog(config);
  const agents = new Agents(config, catalog, readHostToken(config));
  startControl(config, agents);
  startGuestListener(config, agents);
  startScheduler(agents);
  console.log(
    `templates ${agents
      .templates()
      .map(({ id }) => id)
      .join(" ")}`,
  );
  console.log(`plugins  ${Object.keys(config.plugins).join(" ")}`);
  return { agents };
};

/** The pid in <home>/bottle.pid when that process is alive: the running service, for `bottle down` and the second-start check. */
export const bottlePid = (home: string) => {
  const pidFile = join(home, "bottle.pid");
  const pid = existsSync(pidFile) ? z.coerce.number().int().positive().safeParse(readFileSync(pidFile, "utf8")).data : undefined;
  try {
    // In a fresh container a stale file's pid can be this very process or its parent (tini, sh): neither is a running bottle.
    return pid !== undefined && pid !== process.pid && pid !== process.ppid && process.kill(pid, 0) ? pid : undefined;
  } catch {
    return undefined;
  }
};

if (import.meta.main) {
  const home = bottleHome();
  const running = bottlePid(home);
  if (running) {
    console.error(`bottle is already running (pid ${running})`);
    process.exit(1);
  }
  // microsandbox refuses storage another account could write to; keep everything it and we create private.
  process.umask(0o077);
  const configPath = configPathFromEnv();
  if (!existsSync(configPath)) {
    console.error(`${configPath} is missing. Fix: run mise run init bottle`);
    process.exit(1);
  }
  const config = loadConfig(configPath);
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const pidFile = join(home, "bottle.pid");
  writeFileSync(pidFile, `${process.pid}\n`);
  process.on("exit", () => rmSync(pidFile, { force: true }));
  const staleSessions = await reconcile();
  if (staleSessions) console.log(`removed ${staleSessions} microsandbox VMs a crashed service left behind`);
  const { agents } = startService(config);
  await plugins(config).hooks.callHook("service:start");

  process.on("SIGHUP", () => {
    try {
      agents.reloadCatalog(loadCatalog(config));
      console.log("catalog reloaded");
    } catch (error) {
      console.error(`catalog not reloaded, the previous one stays: ${(error as Error).message}`);
    }
  });

  // Started on demand by `bottle run` (BOTTLE_AUTOSTART): stop through the normal shutdown once idle long enough.
  if (process.env.BOTTLE_AUTOSTART) {
    let idleSince = Date.now();
    setInterval(() => {
      // A standing agent's schedule needs bottle up, so it never idles out.
      if (config.plugins["home-assistant-events"] || agents.list().some((agent) => !closed(agent)) || agents.templates().some((agent) => agent.schedule))
        idleSince = Date.now();
      else if (Date.now() - idleSince >= config.idleStopMinutes * 60_000) {
        console.log(`no open agents for ${config.idleStopMinutes} minutes; stopping`);
        process.kill(process.pid, "SIGTERM");
      }
    }, 30_000).unref();
  }

  let shuttingDown = false;
  for (const signal of ["SIGINT", "SIGTERM"] as const)
    process.on(signal, async () => {
      if (shuttingDown) return;
      shuttingDown = true;
      for (const agent of agents.list()) await agents.close(agent).catch((error: Error) => console.error(`archive of ${agent.id} failed: ${error.message}`));
      await plugins(config).hooks.callHook("service:stop");
      process.exit(process.exitCode ?? 0);
    });
}
