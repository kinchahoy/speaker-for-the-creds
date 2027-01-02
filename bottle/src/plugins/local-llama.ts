import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import { StatusError } from "../grants.ts";
import type { LocalModelStatus, ModelSwitchState } from "../plugin.ts";
import { localPlugin } from "./local-model.ts";

const Props = z.object({ default_generation_settings: z.object({ n_ctx: z.number().int().positive() }) });
type LlamaModelRow = {
  id?: string;
  source?: string;
  status?: { value?: string; active_requests?: number };
};
type LlamaSlot = { is_processing?: boolean };

const normalizeStatus = (value?: string): LocalModelStatus["status"] =>
  value === "loaded" || value === "loading" || value === "sleeping" ? value : "unloaded";

export default localPlugin({
  // Asking a router for its context window loads the model, which takes a while.
  contextWindow: (request, model) =>
    request(`/props?model=${encodeURIComponent(model)}`, 180_000)
      .then(async (response) => Props.parse(await response.json()).default_generation_settings.n_ctx)
      .catch(() => undefined),
  switcher(options, request, ready) {
    const labels = new Map(options.models.map(({ id, label }) => [id, label]));

    const readPresets = async () => {
      const res = await request("/models");
      if (!res.ok) throw new Error(`llama /models answered ${res.status}`);
      const { data } = (await res.json()) as { data?: LlamaModelRow[] };
      const rows = Array.isArray(data) ? data : [];
      return rows.some((row) => row.source === "preset") ? rows.filter((row) => row.source === "preset") : rows;
    };

    const status = async (): Promise<ModelSwitchState> => {
      const presets = await readPresets().catch(() => undefined);
      if (!presets) return { up: false, upstream: options.upstream, models: [] };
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
      let busyReason = activeRequests > 0 ? `serving ${activeRequests} request${activeRequests > 1 ? "s" : ""} on ${activeEntry?.id}` : undefined;
      if (!busyReason && activeEntry?.status === "loaded") {
        const response = await request(`/slots?model=${encodeURIComponent(activeEntry.id)}`)
          .then((res) => (res.ok ? (res.json() as Promise<LlamaSlot[]>) : undefined))
          .catch(() => undefined);
        if (Array.isArray(response) && response.some((slot) => slot.is_processing === true)) busyReason = `serving a request on ${activeEntry.id}`;
      }

      return {
        up: true,
        upstream: options.upstream,
        ...(activeEntry && { active: activeEntry.id }),
        inferencing: Boolean(busyReason),
        busy: Boolean(busyReason),
        ...(busyReason && { busyReason }),
        models,
      };
    };

    const post = async (action: "load" | "unload", model: string) => {
      const res = await request(`/models/${action}?wait=1`, 30_000, { model }).catch((error: Error) => {
        throw new StatusError(502, `could not reach llama server ${options.upstream}: ${error.message}`);
      });
      if (res.ok) return;
      const text = (await res.text()).trim();
      let message = text;
      try {
        const parsed = JSON.parse(text) as { error?: { message?: string } | string; message?: string };
        message = (typeof parsed.error === "string" ? parsed.error : parsed.error?.message) ?? parsed.message ?? text;
      } catch {}
      throw new StatusError(res.status === 404 ? 404 : 502, message || `llama server answered ${res.status}`);
    };

    const switchTo = async (model: string, opts?: { force?: boolean }) => {
      if (!(await ready())) throw new StatusError(502, `local llama server ${options.upstream} is not answering`);
      const current = await status();
      if (!current.up) throw new StatusError(502, `could not read presets from llama server ${options.upstream}`);
      const target = current.models.find((m) => m.id === model);
      if (!target) {
        const names = current.models.map((m) => m.id).join(", ");
        throw new StatusError(400, `unknown llama preset "${model}"${names ? `; available: ${names}` : ""}`);
      }
      if (target.status === "unloaded") {
        if (current.busy && !opts?.force)
          throw new StatusError(409, `${current.busyReason ?? `local llama server is busy on ${current.active}`}; wait or pass --force`);

        // A router at its model limit refuses to load another preset, so the idle one is unloaded first; wait=1 answers once its process has exited.
        if (current.active) await post("unload", current.active);
        await post("load", model);
      }

      // The router can say "loaded" before its worker is ready. Unlike /props, tokenization wakes a sleeping worker.
      const signal = AbortSignal.timeout(Math.ceil((options.wake?.waitSeconds ?? 120) * 1_000));
      while (!signal.aborted) {
        const res = await request("/tokenize", signal, { model, content: "." }).catch(() => undefined);
        if (res) {
          const text = await res.text();
          if (res.ok) return;
          if (res.status !== 503 && !(res.status === 500 && text.includes("Could not establish connection")))
            throw new StatusError(502, `llama /tokenize for "${model}" answered ${res.status}`);
        }
        await sleep(1000);
      }
      throw new StatusError(502, `timed out waiting for llama server to load "${model}"`);
    };

    return { prefix: "local/", status, switchTo };
  },
});
