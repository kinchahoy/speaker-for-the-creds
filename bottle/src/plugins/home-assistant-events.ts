import { setTimeout as sleep } from "node:timers/promises";
import { EventSourceParserStream } from "eventsource-parser/stream";
import { z } from "zod";
import { idSchema } from "../../../speaker/grants.ts";
import type { Subscribe } from "../standing.ts";
import { Template } from "../grants.ts";
import { definePlugin } from "../plugin.ts";

// One restricted connection per event. Only the owner-provided mapping crosses into the scheduler.
async function listen(subscribe: Subscribe, event: string, wake: () => void, signal: AbortSignal) {
  while (!signal.aborted) {
    try {
      const response = await subscribe(`stream?restrict=${event}`);
      if (!response.ok || !response.body || !response.headers.get("content-type")?.startsWith("text/event-stream")) {
        await response.body?.cancel();
        throw new Error(`expected an event stream, got HTTP ${response.status}`);
      }
      const stream = response.body.pipeThrough(new TextDecoderStream()).pipeThrough(new EventSourceParserStream({ maxBufferSize: 1024 * 1024 }));
      for await (const { data } of stream) {
        if (signal.aborted) return;
        if (data !== "ping" && JSON.parse(data)?.event_type === event) wake();
      }
      throw new Error("stream closed");
    } catch (error) {
      if (signal.aborted) return;
      console.error(`Home Assistant ${event}: ${(error as Error).message}. Reconnecting in 10s`);
      await sleep(10_000, undefined, { ref: false });
    }
  }
}

export default definePlugin({
  schema: z.strictObject({ resource: idSchema, events: z.record(idSchema, Template.shape.id).refine((x) => Object.keys(x).length > 0) }),
  create({ resource, events }) {
    const entries = Object.entries(events);
    const reason = `Wake Bottle agents on Home Assistant events: ${entries.map(([event, id]) => `${event} → ${id}`).join(", ")}`;
    return {
      trigger: ({ watch, wake }) =>
        watch(resource, reason, (subscribe, signal) => {
          for (const [event, id] of entries) void listen(subscribe, event, () => void wake(id, event), signal);
        }),
    };
  },
});
