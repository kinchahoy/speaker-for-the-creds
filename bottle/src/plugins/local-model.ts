import { execFile } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { z } from "zod";
import { render } from "../../guest/extensions/bottle-pi-interface/prompts.ts";
import { privateIPv4 } from "../config.ts";
import { StatusError } from "../grants.ts";
import { definePlugin, ModelEntry, piModels, unique } from "../plugin.ts";

/** Why a local model server address is not usable, or undefined when it is: one loopback, RFC1918, or Tailscale IPv4 host:port. */
export const localModelProblem = (upstream: string) => {
  const [host, port] = upstream.split(":");
  return /^[^:]+:\d{1,5}$/.test(upstream) && +port! >= 1 && +port! <= 65_535 && (host === "localhost" || privateIPv4(host!))
    ? undefined
    : "must be one loopback, RFC1918, or Tailscale IPv4 host:port endpoint (no http://, no path)";
};

export const localModelSchema = z
  .object({
    upstream: z.string().refine((value) => !localModelProblem(value), "local-model.upstream must be one loopback, RFC1918, or Tailscale IPv4 host:port"),
    models: z
      .array(ModelEntry)
      .min(1)
      .refine((models) => unique(models.map(({ id }) => id)), "local-model repeats a model id"),
    /** For a server that demands a key (Unsloth Studio, `llama-server --api-key`). Sent from the host; the VM never sees it. */
    apiKey: z.string().min(1).optional(),
    wake: z.object({ command: z.string().min(1), waitSeconds: z.number().positive().default(180) }).optional(),
  })
  .strict();

type LocalModelOptions = z.infer<typeof localModelSchema>;

/** Shared upstream probe, wake-once, same-origin route, and Pi `local` provider used by local model plugins. */
export const createLocalUpstream = ({ upstream, models, wake, apiKey }: LocalModelOptions) => {
  const base = `http://${upstream}`;
  const headers: Record<string, string> = apiKey ? { authorization: `Bearer ${apiKey}` } : {};
  const up = () =>
    fetch(`${base}/v1/models`, { headers, signal: AbortSignal.timeout(2_000) }).then(
      (response) => response.ok,
      () => false,
    );
  // Calls that arrive during a wake share it, so the command runs once.
  let waking: Promise<boolean> | undefined;
  const ready = (): Promise<boolean> =>
    (waking ??= (async () => {
      if (await up()) return true;
      if (!wake) return false;
      console.log(`local model server ${upstream} is not answering; waking it`);
      await promisify(execFile)("sh", ["-c", wake.command], { timeout: 30_000 }).catch((error: Error) =>
        console.error(`local-model wake failed: ${error.message}`),
      );
      for (const deadline = Date.now() + wake.waitSeconds * 1_000; Date.now() < deadline; await sleep(3_000)) if (await up()) return true;
      return false;
    })().finally(() => (waking = undefined)));

  const modelSource = {
    models: models.map(({ id, alias, label, contextWindow }) => ({ id: `local/${id}`, alias, label: `${label} (host-local)`, contextWindow })),
    providers: (host: string) => ({
      local: {
        baseUrl: `http://${host}/v1`,
        api: "openai-completions",
        apiKey: "local",
        compat: { supportsDeveloperRole: false, supportsReasoningEffort: false },
        models: piModels(models),
      },
    }),
    // Only the host manages model presets and slots.
    route: (path: string) => {
      if (path.startsWith("/hosted/")) return undefined;
      const target = new URL(path, base);
      if (target.origin !== new URL(base).origin) return { refuse: render("http-one-host") };
      if (!["/v1/chat/completions", "/v1/completions", "/v1/responses", "/v1/embeddings", "/v1/models"].includes(target.pathname)) return undefined;
      return { target, headers, ...(wake && { revive: async () => !(await up()) && ready() }) };
    },
    up,
  };

  const hooks = {
    "agent:launch:before": async ({ model }: { model: string }) => {
      if (model.startsWith("local/") && !(await ready()))
        throw new StatusError(400, `the local model server ${upstream} is not answering; start it or pick another model with -m`);
    },
  };

  return { base, headers, up, ready, modelSource, hooks };
};

/**
 * A model server on the owner's own machines, as Pi's `local` provider. Needs no grant. With `wake`, a server that sleeps
 * when idle is woken by a shell command (for example a Home Assistant webhook): before a launch on a local model, and
 * when a call fails to reach it, so the agent sees one slow call and a running server is never probed.
 */
export default definePlugin({
  schema: localModelSchema,
  create: (options) => {
    const { modelSource, hooks } = createLocalUpstream(options);
    return { models: modelSource, hooks };
  },
});
