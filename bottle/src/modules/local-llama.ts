import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import { StatusError } from "../grants.ts";
import { defineModule, type LocalModelStatus, type ModelSwitchState } from "../module.ts";
import { createLocalUpstream, localModelSchema } from "./local-model.ts";

type LlamaModelRow = {
  id?: string;
  source?: string;
  status?: { value?: string; active_requests?: number; idle_ms?: number };
};
type LlamaSlot = { is_processing?: boolean };

const normalizeStatus = (value?: string): LocalModelStatus["status"] =>
  value === "loaded" || value === "loading" || value === "sleeping" ? value : "unloaded";

const formatAge = (ms: number) => (ms < 60_000 ? `${Math.max(1, Math.round(ms / 1_000))}s` : `${Math.round(ms / 60_000)}m`);

const localLlamaSchema = localModelSchema
  .extend({
    /** Optional soft-lock window (seconds) after the last request on the active model; blocks switching unless forced. */
    cooldownSeconds: z.number().nonnegative().default(0),
  })
  .strict();

/**
 * A llama.cpp router-mode server (`llama-server --models-preset ...`) on the owner's machines.
 * Reuses local-model's upstream/wake/routing and adds preset discovery, `/slots` + `active_requests`/`idle_ms` busy detection, and `POST /models/load`.
 */
export default defineModule({
  schema: localLlamaSchema,
  create: (options) => {
    const { base, ready, modelSource, hooks } = createLocalUpstream(options);
    const labels = new Map(options.models.map(({ id, label }) => [id, label]));
    const fallback = (): LocalModelStatus[] => options.models.map(({ id, label }) => ({ id, label, status: "unloaded" }));

    const status = async (): Promise<ModelSwitchState> => {
      let rows: LlamaModelRow[];
      try {
        const res = await fetch(`${base}/models`, { signal: AbortSignal.timeout(2_000) });
        if (!res.ok) return { up: false, upstream: options.upstream, models: fallback() };
        const body = (await res.json()) as { data?: LlamaModelRow[] };
        rows = Array.isArray(body.data) ? body.data : [];
      } catch {
        return { up: false, upstream: options.upstream, models: fallback() };
      }

      const presets = rows.some((row) => row.source === "preset") ? rows.filter((row) => row.source === "preset") : rows;
      const models: LocalModelStatus[] = presets
        .filter((row): row is LlamaModelRow & { id: string } => typeof row.id === "string" && row.id.length > 0)
        .map((row) => ({
          id: row.id,
          label: labels.get(row.id) ?? row.id,
          status: normalizeStatus(row.status?.value),
        }));

      const activeEntry = models.find((m) => m.status === "loaded" || m.status === "loading");
      const activeRow = activeEntry ? presets.find((row) => row.id === activeEntry.id) : undefined;
      const activeRequests = activeRow?.status?.active_requests ?? 0;
      const idleMs = typeof activeRow?.status?.idle_ms === "number" ? activeRow.status.idle_ms : undefined;

      let inferencing = activeRequests > 0;
      let busy = inferencing;
      let busyReason = activeRequests > 0 ? `serving ${activeRequests} request${activeRequests > 1 ? "s" : ""} on ${activeEntry?.id}` : undefined;
      if (!busy && activeEntry?.status === "loaded") {
        try {
          const slotsRes = await fetch(`${base}/slots?model=${encodeURIComponent(activeEntry.id)}`, { signal: AbortSignal.timeout(2_000) });
          if (slotsRes.ok) {
            const slots = (await slotsRes.json()) as LlamaSlot[];
            if (Array.isArray(slots) && slots.some((slot) => slot.is_processing === true)) {
              inferencing = true;
              busy = true;
              busyReason = `serving a request on ${activeEntry.id}`;
            }
          }
        } catch {
          // If /slots is disabled or unreachable, fall back to active_requests / llama-server's own in-flight guard.
        }
      }
      if (!busy && activeEntry?.status === "loaded" && options.cooldownSeconds > 0 && idleMs !== undefined && idleMs < options.cooldownSeconds * 1_000) {
        busy = true;
        busyReason = `${activeEntry.id} used ${formatAge(idleMs)} ago`;
      }

      return {
        up: true,
        upstream: options.upstream,
        ...(activeEntry && { active: activeEntry.id }),
        inferencing,
        busy,
        ...(busyReason && { busyReason }),
        ...(idleMs !== undefined && { idleMs }),
        models,
      };
    };

    const switchTo = async (model: string, opts?: { force?: boolean }) => {
      if (!(await ready())) throw new StatusError(502, `local llama server ${options.upstream} is not answering`);
      const current = await status();
      const target = current.models.find((m) => m.id === model);
      if (!target) {
        const names = current.models.map((m) => m.id).join(", ");
        throw new StatusError(400, `unknown llama preset "${model}"${names ? `; available: ${names}` : ""}`);
      }
      if (target.status === "loaded") return;
      if (target.status !== "loading") {
        if (current.busy && !opts?.force)
          throw new StatusError(409, `${current.busyReason ?? `local llama server is busy on ${current.active}`}; wait or pass --force`);

        const res = await fetch(`${base}/models/load`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ model }),
          signal: AbortSignal.timeout(30_000),
        }).catch((error: Error) => {
          throw new StatusError(502, `could not reach llama server ${options.upstream}: ${error.message}`);
        });
        if (!res.ok) {
          const text = (await res.text()).trim();
          let message = text;
          try {
            const parsed = JSON.parse(text) as { error?: { message?: string } | string; message?: string };
            message = (typeof parsed.error === "string" ? parsed.error : parsed.error?.message) ?? parsed.message ?? text;
          } catch {}
          throw new StatusError(res.status === 404 ? 404 : 502, message || `llama server answered ${res.status}`);
        }
      }

      // POST /models/load spawns the child asynchronously; wait until llama-server reports it loaded.
      for (const deadline = Date.now() + 120_000; Date.now() < deadline; await sleep(1_000)) {
        const next = await status();
        const entry = next.models.find((m) => m.id === model);
        if (entry?.status === "loaded") return;
        if (!next.up || entry?.status === "unloaded") throw new StatusError(502, `llama server failed to load "${model}"`);
      }
      throw new StatusError(502, `timed out waiting for llama server to load "${model}"`);
    };

    return {
      models: {
        ...modelSource,
        switcher: { prefix: "local/", status, switchTo },
      },
      hooks: {
        ...hooks,
        "agent:launch:before": async ({ model }) => {
          if (model.startsWith("local/")) await switchTo(model.slice("local/".length));
        },
      },
    };
  },
});
