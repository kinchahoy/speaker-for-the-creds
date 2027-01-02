import { readdirSync, readFileSync } from "node:fs";
import { BlockList, isIPv4 } from "node:net";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import { durationNames, grantInputSchema, type ErrorCode } from "../../speaker/grants.ts";
import type { GrantInput } from "../../speaker/kinds/types.ts";

const Limits = z
  .object({
    cpus: z.number().int().min(1),
    memoryMiB: z.number().int().min(128),
    rootfsGiB: z.number().int().min(1),
    workGiB: z.number().int().min(1),
    maxRuntimeHours: z.number().positive(),
    /** Spend cap: model requests per agent. */
    maxModelRequests: z.number().int().positive().optional(),
    /** Spend cap: model tokens per agent. */
    maxModelTokens: z.number().int().positive().optional(),
  })
  .strict();

/**
 * A launch template is the runtime profile speaker does not decide (VM limits) plus what the agent starts
 * with: a `want` list of items and groups, named by its `label` and asked for over `duration`. Speaker shows that as the
 * agent's first request; the agent starts at once and works on whatever needs no new access while the owner decides.
 */
export const Template = z
  .object({
    id: z.string().regex(/^[a-z0-9-]+$/),
    /** What the agent is, as the owner would say it: the label on the agent's request card. */
    label: z.string().min(1).max(120),
    limits: Limits,
    /** The default model (an id or alias) when the launch names none. */
    model: z.string().min(1).optional(),
    /** Capabilities and groups the agent asks for at launch (for example `group:developer`, `site:pypi.org`, `notes.read`, or a structured grant object). */
    want: z.array(grantInputSchema).max(50).default([]),
    /** How long the first request asks for. */
    duration: z.enum(durationNames).default("2h"),
    /** Standing-agent fields, acted on by the scheduler: a 5-field cron, a fresh or resumed session per run, a compaction token threshold, and the last day it runs. */
    schedule: z
      .string()
      .regex(/^\S+( \S+){4}$/, "a 5-field cron")
      .optional(),
    mode: z.enum(["fresh", "resume"]).default("fresh"),
    compactAt: z.number().int().positive().optional(),
    until: z.iso.datetime({ local: true }).or(z.iso.date()).optional(),
  })
  .strict();
export type Template = z.infer<typeof Template>;

/** An agent file: a template (id from the filename) with the file's own path and its body as the default prompt. */
export type AgentFile = Template & { file: string; prompt?: string };

/** Reads every `<id>.md` in the folder: YAML frontmatter between `---` fences is the template, the rest is the default prompt. Throws naming the bad file. */
export const loadAgentFiles = (dir: string): AgentFile[] => {
  const files = readdirSync(expandHome(dir))
    .filter((name) => name.endsWith(".md"))
    .sort();
  if (!files.length) throw new Error(`no agent files (<id>.md) in ${dir}; run mise run init bottle or add one`);
  return files.map((name) => {
    const file = join(expandHome(dir), name);
    try {
      const [, front, body] = /^---\n([\s\S]*?)\n---[ \t]*(?:\n([\s\S]*))?$/.exec(readFileSync(file, "utf8").replaceAll("\r\n", "\n")) ?? [];
      if (front === undefined) throw new Error("it must start with a --- frontmatter block");
      const prompt = body?.trim();
      return { ...Template.parse({ ...(parseYaml(front) as object), id: basename(name, ".md") }), file, ...(prompt && { prompt }) };
    } catch (error) {
      throw new Error(`agent file ${file}: ${(error as Error).message}`);
    }
  });
};

/** The error code for each status bottle answers with, the same codes speaker uses (see `errorBody`). */
export const codes = {
  400: "invalid",
  401: "denied",
  403: "denied",
  404: "not_found",
  409: "conflict",
  413: "invalid",
  429: "rate_limited",
  500: "internal_error",
  502: "upstream_unavailable",
} as const satisfies Record<number, ErrorCode>;

/** A failure with the HTTP status the control API answers it with: 400 bad input, 404 unknown agent, 409 wrong state, 502 speaker failed. */
export class StatusError extends Error {
  readonly status: 400 | 404 | 409 | 502;
  readonly next?: string;
  constructor(status: StatusError["status"], message: string, next?: string) {
    super(message);
    this.status = status;
    if (next !== undefined) this.next = next;
  }
}

const extIdOf = (item: GrantInput) =>
  typeof item === "string"
    ? item.startsWith("ext:")
      ? item.slice(4)
      : undefined
    : item.resource === "ext" && typeof item.id === "string"
      ? item.id
      : undefined;

/**
 * The extensions a template gives at launch without a card: the owner wrote the template and started it, so that is the
 * decision. Only extensions that bring no sites; anything that opens the network or reaches a service still asks speaker.
 */
export const givenAtLaunch = (template: Template, extensions: Record<string, { sites: string[] }>) =>
  template.want.flatMap((item) => {
    const id = extIdOf(item);
    return id && extensions[id]?.sites.length === 0 ? [id] : [];
  });

/** The agent's first request to speaker, from its template's want list (less what launch gives, plus items the launch itself needs); none if empty. */
export const launchRequest = (template: Template, agentId: string, extra: GrantInput[] = [], given: string[] = []) => {
  const kept = template.want.filter((item) => {
    const id = extIdOf(item);
    return !id || !given.includes(id);
  });
  const want: GrantInput[] = [];
  const seen = new Set<string>();
  for (const item of [...kept, ...extra]) {
    const k = typeof item === "string" ? `s:${item}` : `o:${JSON.stringify(item)}`;
    if (!seen.has(k)) {
      seen.add(k);
      want.push(item);
    }
  }
  return want.length
    ? { agentId, want, reason: `launch template ${template.id}: ${template.label}`, duration: template.duration, template: template.id }
    : undefined;
};

/** An entry carries its own expiry; every use compares it with the current time. */
export type Timed = { expiresAt: string | null };
export const unexpired = <T extends Timed>(entries: T[]) => entries.filter((entry) => entry.expiresAt === null || Date.parse(entry.expiresAt) > Date.now());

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

/** Speaker owns approvals and the grant grammar (speaker/grants.ts); bottle adds the stricter shape of a site ref. */
const host = z.hostname().refine((value) => value === value.toLowerCase());
export const siteRef = z.union([
  host,
  z
    .string()
    .startsWith("*.")
    .refine((value) => host.safeParse(value.slice(2)).success),
]);
/** An `http` grant with `hosts` arrives with the hosts speaker's proxy terminates. */
export const proxyHosts = z.array(siteRef).min(1);

/** Guests may use only the agent-facing speaker API and resource proxy. */
/** `modelServices`: the speaker resources behind hosted models, reached only through the model door (its cap and model-calls.jsonl). */
export const speakerRequestAllowed = (speaker: URL, url: URL, method: string, modelServices: string[]) => {
  if (url.origin !== speaker.origin) return false;
  const path = url.pathname;
  if (path.startsWith("/_speaker/"))
    return (
      (method === "GET" && /^\/_speaker\/(health|catalog|help\/[a-zA-Z0-9_-]+)$/.test(path)) ||
      (method === "GET" && /^\/_speaker\/(requests|secrets)\/[a-zA-Z0-9_-]+$/.test(path)) ||
      (method === "POST" && (path === "/_speaker/requests" || /^\/_speaker\/browser\/[a-zA-Z0-9_-]+$/.test(path)))
    );
  const service = /^\/([a-zA-Z0-9_-]+)(?:\/|$)/.exec(path)?.[1];
  return service !== undefined && service !== "admin" && !modelServices.includes(service) && !path.startsWith("/_");
};

/** `~` is the owner's home (for `agentSpace`). */
export const expandHome = (path: string) => (path === "~" || path.startsWith("~/") ? homedir() + path.slice(1) : path);
