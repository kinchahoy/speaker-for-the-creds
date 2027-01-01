import { z } from "zod";
import { definePlugin } from "../plugin.ts";

/** Pi's HTML transcript of the session, in the archive's `_control`. An exporter failure never stops the archive. */
export default definePlugin({
  schema: z.object({}).strict(),
  create: () => ({
    hooks: {
      "agent:archive:before": async (agent, piRan) => {
        if (!piRan) return;
        await agent.guest.exec(`pi --export ${agent.session.guest} /work/transcript.html || true`);
        agent.transcript = true;
      },
    },
  }),
});
