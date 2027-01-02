import { setTimeout as sleep } from "node:timers/promises";
import { EventSourceParserStream } from "eventsource-parser/stream";
import { z } from "zod";
import { idSchema } from "../../../speaker/grants.ts";
import type { Agents } from "../agents.ts";
import { definePlugin } from "../plugin.ts";

// One restricted connection per event. Only the owner-provided mapping crosses into the scheduler.
async function listen(agents: Agents, resource: string, event: string, agent: string, signal: AbortSignal) {
  while (!signal.aborted) {
    try {
      const response = await agents.speaker.subscribe(resource, `stream?restrict=${event}`, signal);
      if (!response.ok || !response.body || !response.headers.get("content-type")?.startsWith("text/event-stream")) {
        await response.body?.cancel();
        throw new Error(`expected an event stream, got HTTP ${response.status}`);
      }
      const stream = response.body.pipeThrough(new TextDecoderStream()).pipeThrough(new EventSourceParserStream({ maxBufferSize: 1024 * 1024 }));
      for await (const { data } of stream) {
        if (signal.aborted) return;
        if (data !== "ping" && JSON.parse(data)?.event_type === event) void agents.wake(agent, event);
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
  schema: z.object({ resource: idSchema, events: z.record(idSchema, z.string().regex(/^[a-z0-9-]+$/)).refine((x) => Object.keys(x).length > 0) }).strict(),
  create({ resource, events }) {
    let asked = false;
    let stream: AbortController | undefined;
    const stop = () => {
      stream?.abort();
      stream = undefined;
    };
    return {
      hooks: {
        "host:reads"(agents, resources) {
          if (!resources) return stop();
          const allowed = resources.includes(resource);
          if (!asked && !allowed) {
            const reason = `Wake Bottle agents on Home Assistant events: ${Object.entries(events)
              .map(([event, id]) => `${event} → ${id}`)
              .join(", ")}`;
            void agents.speaker.request({ want: [`${resource}.read`], duration: "30d", reason }).catch((error: Error) => console.error(error.message));
          }
          asked = true;
          if (!allowed) return stop();
          if (stream) return;
          stream = new AbortController();
          for (const [event, id] of Object.entries(events)) void listen(agents, resource, event, id, stream.signal);
        },
        "service:stop": stop,
      },
    };
  },
});
