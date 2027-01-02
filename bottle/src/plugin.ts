import { z } from "zod";
import type { GrantInput } from "../../speaker/kinds/types.ts";
import type { Agent, Agents } from "./agents.ts";

/**
 * What a bottle plugin is: optional model sources and hooks, built from its own block under `plugins` in config.json.
 * A plugin is on when config.json has its block. The registry is `pluginSchemas` in config.ts.
 */
/** Appends to an agent's event log, keeping the newest 2,000. Here, not in sandbox.ts, so plugins need not import it. */
export const note = (live: { events: { at: string; text: string }[] }, text: string) => {
  live.events.push({ at: new Date().toISOString(), text });
  if (live.events.length > 2_000) live.events.splice(0, live.events.length - 2_000);
};

export type Plugin = { models?: ModelSource; hooks?: Partial<Hooks> };

/** Lifecycle points a plugin can hook. A `before` hook that throws stops the action; hooks run in pluginSchemas order (config.ts), whatever the order in config.json. */
export type Hooks = {
  "host:reads": (agents: Agents, resources: string[] | undefined) => void;
  "service:start": () => void | Promise<void>;
  "service:stop": () => void | Promise<void>;
  "agent:launch:before": (launch: { model: string }) => void | Promise<void>;
  "agent:launch:after": (agent: Agent) => void | Promise<void>;
  /** After Pi stops and before the archive is written; `piRan` is false for an agent whose Pi never started. */
  "agent:archive:before": (agent: Agent, piRan: boolean) => void | Promise<void>;
  "agent:archive:after": (agent: Agent) => void | Promise<void>;
  /** In the owner's CLI: an agent was left running detached. */
  "client:detached": (id: string, outputRoot: string) => void | Promise<void>;
};

/** A model this bottle offers: Pi's id (`<provider>/<model>`), an alias for -m, and a label. */
export type Model = { id: string; alias?: string; label: string; contextWindow?: number };

/** Where the model door sends a guest path, or why it refuses; `undefined` when the path is not this source's. */
export type Route = { target: URL; headers?: Record<string, string>; revive?: () => Promise<boolean> } | { refuse: string };

export type LocalModelStatus = {
  id: string;
  label: string;
  status: "loaded" | "loading" | "unloaded" | "sleeping";
};

export type ModelSwitchState = {
  up: boolean;
  upstream?: string;
  active?: string;
  inferencing?: boolean;
  busy?: boolean;
  busyReason?: string;
  models: LocalModelStatus[];
};

type ModelSwitcher = {
  /** Model id prefix in Pi / agents (e.g. "local/") used to match open agents against this source. */
  prefix: string;
  status: () => Promise<ModelSwitchState>;
  switchTo: (model: string, opts?: { force?: boolean }) => Promise<void>;
};

export type ModelSource = {
  models: Model[];
  /** Pi's models.json providers; `host` is the guest's model endpoint. */
  providers: (host: string) => Record<string, object>;
  route: (path: string, speaker: { url: string; agentToken: string }) => Route | undefined;
  /** The speaker capabilities an agent on `model` needs before Pi starts. */
  grants?: (model: string) => GrantInput[];
  /** Speaker services only the model door may reach. */
  services?: string[];
  /** Whether the models answer now; a source without it is always up. */
  up?: () => Promise<boolean>;
  /** Optional active-model inspection and switching (e.g. llama-server router mode). */
  switcher?: ModelSwitcher;
};

export const ModelEntry = z
  .object({
    id: z.string().min(1),
    label: z.string().min(1).optional(),
    // Tokens the model accepts, for Pi's context meter and compaction; Pi assumes 128k for a model it does not know.
    contextWindow: z.number().int().positive().optional(),
    // A short name for -m and templates, unique across all models.
    alias: z
      .string()
      .regex(/^[a-z0-9-]+$/, "a model alias uses lowercase letters, digits, and dashes")
      .optional(),
    // OpenRouter only: its `provider` routing preferences, sent with every call (for example { "only": ["deepinfra/fp8"] }
    // pins the model to one upstream endpoint).
    openRouterRouting: z.record(z.string(), z.unknown()).optional(),
  })
  .transform((entry) => ({ ...entry, label: entry.label ?? entry.id }));
export type ModelEntry = z.infer<typeof ModelEntry>;

/** Names exposed by the CLI and the guest use the same provider prefix. */
export const namedModels = (provider: string, models: ModelEntry[], labelSuffix = provider): Model[] =>
  models.map(({ id, alias, label, contextWindow }) => ({ id: `${provider}/${id}`, alias, label: `${label} (${labelSuffix})`, contextWindow }));

/** Pi's models.json entries for a source's models. */
export const piModels = (models: ModelEntry[]) =>
  models.map(({ id, contextWindow, openRouterRouting }) => ({
    id,
    ...(contextWindow && { contextWindow }),
    ...(openRouterRouting && { compat: { openRouterRouting } }),
  }));

export const unique = (values: string[]) => new Set(values).size === values.length;

/** A plugin: its config block's schema and how to build it from that block. */
export const definePlugin = <S extends z.ZodType>(plugin: { schema: S; create: (options: z.infer<S>) => Plugin }) => plugin;
