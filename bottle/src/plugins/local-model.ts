import { execFile } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { z } from "zod";
import { render } from "../../guest/extensions/bottle-pi-interface/prompts.ts";
import { privateIPv4, StatusError } from "../grants.ts";
import { definePlugin, ModelEntry, namedModels, piModels, unique, type ModelSource } from "../plugin.ts";

/** Why a local model server address is not usable, or undefined when it is: one loopback, RFC1918, or Tailscale IPv4 host:port. */
export const localModelProblem = (upstream: string) => {
  const [host, port] = upstream.split(":");
  return /^[^:]+:\d{1,5}$/.test(upstream) && +port! >= 1 && +port! <= 65_535 && (host === "localhost" || privateIPv4(host!))
    ? undefined
    : "must be one loopback, RFC1918, or Tailscale IPv4 host:port endpoint (no http://, no path)";
};

const localModelSchema = z.strictObject({
  upstream: z.string().refine((value) => !localModelProblem(value), "local-model.upstream must be one loopback, RFC1918, or Tailscale IPv4 host:port"),
  models: z
    .array(ModelEntry)
    .min(1)
    .refine((models) => unique(models.map(({ id }) => id)), "local-model repeats a model id"),
  /** For a server that demands a key (Unsloth Studio, `llama-server --api-key`). Sent from the host; the VM never sees it. */
  apiKey: z.string().min(1).optional(),
  wake: z.object({ command: z.string().min(1), waitSeconds: z.number().positive().default(180) }).optional(),
});

type LocalModelOptions = z.infer<typeof localModelSchema>;

/** Host-only requests for model discovery, readiness and switching. */
export const localRequest = (upstream: string, apiKey?: string) => {
  const headers: Record<string, string> = apiKey ? { authorization: `Bearer ${apiKey}` } : {};
  const base = new URL(`http://${upstream}`);
  const request = (path: string, timeout: number | AbortSignal = 2_000, body?: object) =>
    fetch(`${base.origin}${path}`, {
      headers,
      signal: typeof timeout === "number" ? AbortSignal.timeout(timeout) : timeout,
      ...(body && { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify(body) }),
    });
  return { headers, base, request };
};
type LocalRequest = ReturnType<typeof localRequest>["request"];

/** All local providers share the Pi route and wake command. Only a router needs a switcher. */
export const localPlugin = ({
  contextWindow,
  switcher: createSwitcher,
}: {
  contextWindow?: (request: LocalRequest, model: string) => Promise<number | undefined>;
  switcher?: (options: LocalModelOptions, request: LocalRequest, ready: () => Promise<boolean>) => NonNullable<ModelSource["switcher"]>;
} = {}) => ({
  contextWindow,
  ...definePlugin({
    schema: localModelSchema,
    create(options) {
      const { upstream, models, wake, apiKey } = options;
      const { base, headers, request } = localRequest(upstream, apiKey);
      const up = () =>
        request("/v1/models").then(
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

      const switcher = createSwitcher?.(options, request, ready);
      return {
        models: {
          switcher,
          models: namedModels("local", models, "host-local"),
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
            if (target.origin !== base.origin) return { refuse: render("http-one-host") };
            if (!["/v1/chat/completions", "/v1/completions", "/v1/responses", "/v1/embeddings", "/v1/models"].includes(target.pathname)) return undefined;
            return { target, headers, ...(wake && { revive: async () => !(await up()) && ready() }) };
          },
          up,
        },
        hooks: {
          "agent:launch:before": async ({ model }) => {
            if (!model.startsWith("local/")) return;
            if (switcher) return switcher.switchTo(model.slice(switcher.prefix.length));
            if (!(await ready())) throw new StatusError(400, `the local model server ${upstream} is not answering; start it or pick another model with -m`);
          },
        },
      };
    },
  }),
});

export default localPlugin();
