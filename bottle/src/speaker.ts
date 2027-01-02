import { createHash, randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { hc as honoClient } from "hono/client";
import { WebSocket } from "undici";
import { z } from "zod";
import { durationNames } from "../../speaker/grants.ts";
import type { RunFailure } from "../../speaker/host-link.ts";
import type { GrantInput } from "../../speaker/kinds/types.ts";
import { type Table, transition } from "../../speaker/lifecycle.ts";
import type { SpeakerApi } from "../../speaker/api.ts";
import type { Config } from "./config.ts";
import type { Catalog } from "./pi.ts";

const GrantSpec = z.object({
  resource: z.string(),
  action: z.string(),
  params: z.record(z.string(), z.union([z.string(), z.array(z.string())])),
  max: z.number().int().positive().optional(),
});

/** Speaker sends the structured grant and its display key for one agent. */
const Grant = z.object({
  id: z.string(),
  agentId: z.string(),
  item: z.string(),
  grant: GrantSpec,
  expiresAt: z.string().nullable(),
  /** An `http` grant names the hosts speaker's proxy terminates (never the credentials). */
  proxyHosts: z.array(z.string().toLowerCase()).optional(),
  /** A `folder` grant names its share, whether it is writable, and optional subpath. */
  share: z.string().optional(),
  writable: z.boolean().optional(),
  subpath: z.string().optional(),
});
export type Grant = z.infer<typeof Grant>;

const RequestStatus = z.object({ id: z.string(), status: z.enum(["pending", "decided", "granted"]) });
const Snapshot = z.object({
  type: z.literal("snapshot"),
  hostReads: z.array(z.string()),
  grants: z.array(Grant),
  requests: z.array(RequestStatus.extend({ agentId: z.string(), what: z.string(), reason: z.string() })),
  ready: z.array(z.string()),
});
export type Snapshot = Omit<z.infer<typeof Snapshot>, "type"> & { silent?: boolean };
const SpeakerAgent = z.object({ id: z.string(), token: z.string() }).transform(({ id, token }) => ({ id, agentToken: token }));
/** `template`: identifies the launch template on the card. */
type RequestBody = { agentId?: string; want: GrantInput[]; reason: string; duration: (typeof durationNames)[number]; sshKey?: string; template?: string };

/** `bottle register` writes the sandbox host token that speaker's owner approved. */
export const readHostToken = (config: Config) => {
  const path = `${config.stateRoot}/speaker.token`;
  if (!existsSync(path)) throw new Error(`${path} is missing; run "bottle register"`);
  return z
    .string()
    .trim()
    .regex(/^[0-9a-f]{64}$/, `${path} is not a host token; run "bottle register"`)
    .parse(readFileSync(path, "utf8"));
};

/** Speaker's typed client: a wrong path or body shape fails `tsc`. */
export const speakerApi = (config: Config, token?: string) =>
  honoClient<SpeakerApi>(config.speaker.url, {
    // A fresh signal per call: one shared AbortSignal.timeout fires once and then aborts every later call at once.
    fetch: (input: Parameters<typeof fetch>[0], init?: RequestInit) => fetch(input, { ...init, signal: init?.signal ?? AbortSignal.timeout(10_000) }),
    headers: token === undefined ? {} : { authorization: `Bearer ${token}` },
  })._speaker;

const detailOf = async (res: Pick<Response, "text">) => {
  const raw = await res.text().catch(() => "");
  try {
    return (JSON.parse(raw) as { message?: string }).message || raw;
  } catch {
    return raw;
  }
};
const checked = async <R extends Pick<Response, "ok" | "status" | "text">>(what: string, res: R) => {
  if (!res.ok) throw new Error(`speaker ${what} returned ${res.status}: ${await detailOf(res)}`);
  return res;
};

const Registered = z.object({ id: z.string(), proxyPort: z.number().optional(), sshPort: z.number() });

/**
 * Registers this machine as a sandbox host: writes a fresh token to the state directory, asks speaker to list the host
 * for the owner's approval, and records speaker's proxy and SSH ports (which its reply carries) in config.json.
 * Returns the id the owner sees in speaker /admin.
 */
export const registerHost = async (config: Config, configPath: string, name: string) => {
  const token = randomBytes(32).toString("hex");
  const response = await checked(
    "POST hosts",
    await speakerApi(config)
      .hosts.$post({
        json: { name, kinds: ["secret", "site", "folder", "mcp", "ext", "schedule"], tokenHash: createHash("sha256").update(token).digest("hex") },
      })
      .catch((error: Error & { cause?: { code?: string } }) => {
        throw new Error(`cannot reach speaker at ${config.speaker.url} (${error.cause?.code ?? error.message}); is it running?`);
      }),
  );
  const { id, proxyPort, sshPort } = Registered.parse(await response.json());
  writeFileSync(`${config.stateRoot}/speaker.token`, token, { mode: 0o600 });
  const file = z.looseObject({}).parse(JSON.parse(readFileSync(configPath, "utf8")));
  file.speaker = { url: config.speaker.url, proxyPort, sshPort };
  writeFileSync(configPath, `${JSON.stringify(file, null, 2)}\n`);
  return id;
};

export const speakerClient = (config: Config, hostToken: string) => {
  const api = speakerApi(config, hostToken);
  const json = async <R extends Pick<Response, "ok" | "status" | "text" | "json">>(what: string, call: Promise<R>) => (await checked(what, await call)).json();
  return {
    /** `launched`: the extensions the template gave at launch; `template`: the launch template id. */
    createAgent: async (label: string, agent: string, launched: string[] = [], template?: string, startupNeeds?: GrantInput[]) =>
      SpeakerAgent.parse(
        await json(
          "POST hosts/agents",
          api.hosts.agents.$post({ json: { label, agent, launched, ...(template ? { template } : {}), ...(startupNeeds?.length ? { startupNeeds } : {}) } }),
        ),
      ),
    subscribe: (resource: string, path: string, signal: AbortSignal) =>
      fetch(new URL(`/${resource}/${path}`, config.speaker.url), {
        headers: { authorization: `Bearer ${hostToken}`, accept: "text/event-stream" },
        redirect: "error",
        signal,
      }),
    deleteAgent: async (id: string) => json(`DELETE hosts/agents/${id}`, api.hosts.agents[":id"].$delete({ param: { id } })),
    request: async (body: RequestBody) => RequestStatus.parse(await json("POST requests", api.requests.$post({ json: body }))),
  };
};

/** Speaker's proxy certificate authority: secret hosts are TLS-terminated there, so the guest and bottle's tunnel must trust it. */
export const speakerCa = async (config: Config) => {
  const response = await speakerApi(config)["proxy"]["ca.pem"].$get();
  if (!response.ok) throw new Error(`speaker's proxy certificate is unavailable (HTTP ${response.status}); is speaker unlocked?`);
  return response.text();
};

/** What this host's catalog offers, for speaker's list of what an agent may ask for and its checks of `mcp:` and `ext:` items. */
const catalogReport = (catalog: Catalog) => ({
  mcps: Object.entries(catalog.mcps).map(([id, { label, tools }]) => ({ id, label, tools })),
  extensions: Object.entries(catalog.extensions).map(([id, { label, description, tools, sites }]) => ({ id, label, description, tools, sites })),
});

/** When bottle has not heard from speaker for this long it can no longer hear a revoke, so every grant is dropped until speaker is back. */
const DROP_MS = 30_000;

type LinkState = "reconnecting" | "connected" | "stopped";
type LinkEvent = "open" | "close" | "stop";
const linkTable: Table<LinkState, LinkEvent> = {
  reconnecting: { open: "connected", close: "reconnecting", stop: "stopped" },
  connected: { close: "reconnecting", stop: "stopped" },
  stopped: { stop: "stopped" },
};

/**
 * Holds the sandbox host WebSocket, reconnecting for ever. Each snapshot replaces the grant set and request statuses.
 * After `dropMs` without a word from speaker every grant is dropped until the next snapshot. A unified `state` message
 * (catalog, applied ids, titles) is sent on connect and whenever any of those fields change. `status()` is one line for people; it is logged when the link changes state.
 */
export const watchGrants = (
  config: Config,
  hostToken: string,
  onSnapshot: (snapshot: Snapshot) => void,
  catalog: Catalog = { mcps: {}, extensions: {} },
  { dropMs = DROP_MS, retryMs = 5_000 } = {},
) => {
  const url = new URL("/_speaker/hosts/ws", config.speaker.url);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  let socket: WebSocket | undefined;
  let timer: NodeJS.Timeout | undefined;
  let heardAt = Date.now();
  let dropped = false;
  let applied: string[] = [];
  let titles: Record<string, string> = {};
  let sent = "";
  let state: LinkState = "reconnecting";
  let since = new Date();
  let lastError = "not connected yet";
  const status = () =>
    state === "connected"
      ? `connected to ${config.speaker.url}`
      : state === "stopped"
        ? "stopped"
        : `reconnecting since ${since.toLocaleTimeString()}: ${lastError}`;
  const move = (event: LinkEvent) => {
    const next = transition("speaker link", linkTable, state, event);
    if (next === state) return;
    state = next;
    since = new Date();
    if (state !== "stopped") console.log(`speaker: ${status()}`);
  };
  const sendState = () => {
    const message = JSON.stringify({ type: "state", catalog: catalogReport(catalog), applied: [...applied].sort(), titles });
    if (socket?.readyState === WebSocket.OPEN && message !== sent) socket.send((sent = message));
  };
  const open = () => {
    socket = new WebSocket(url, { headers: { authorization: `Bearer ${hostToken}` } });
    socket.onopen = () => {
      if (state === "stopped") return;
      move("open");
      sent = "";
      sendState();
    };
    socket.onmessage = (event) => {
      heardAt = Date.now();
      dropped = false;
      onSnapshot(Snapshot.parse(JSON.parse(String(event.data))));
    };
    socket.onerror = (event) => {
      lastError = (event as ErrorEvent).message || "connection failed";
    };
    const isStopped = () => state === "stopped";
    socket.onclose = async () => {
      if (isStopped()) return;
      // Why: speaker says so itself when it is locked or does not know this host; no answer means it is down.
      const answer = await speakerApi(config, hostToken)
        .hosts.self.$get()
        .catch(() => undefined);
      if (isStopped()) return;
      if (answer && !answer.ok) lastError = (await detailOf(answer)) || `speaker answered HTTP ${answer.status}`;
      move("close");
      timer = setTimeout(open, retryMs);
    };
  };
  const dropTimer = setInterval(
    () => {
      if (dropped || Date.now() - heardAt < dropMs) return;
      dropped = true;
      console.error(`no word from speaker for ${dropMs / 1000} s; all grants dropped until it is back`);
      onSnapshot({ silent: true, hostReads: [], grants: [], requests: [], ready: [] });
    },
    Math.min(1_000, dropMs / 4),
  ).unref();
  open();
  const report = (grantIds: string[]) => ((applied = grantIds), sendState());
  /** Replaces the catalog this host offers and reports it at once. */
  const setCatalog = (next: Catalog) => ((catalog = next), sendState());
  /** Reports each agent's title (by speaker agent id), on connect and whenever one changes. */
  const setTitles = (next: Record<string, string>) => ((titles = next), sendState());
  const stop = () => {
    move("stop");
    clearInterval(dropTimer);
    clearTimeout(timer);
    socket?.close();
  };
  const failed = (label: string, reason: RunFailure["reason"]) => {
    if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: "run_failed", label, reason } satisfies RunFailure));
    else console.error(`Could not alert Speaker about ${label} (${reason}): ${status()}`);
  };
  return Object.assign(report, { stop, status, catalog: setCatalog, titles: setTitles, failed });
};
