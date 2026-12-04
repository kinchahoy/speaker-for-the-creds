import { copyFileSync, existsSync } from "node:fs";
import { z } from "zod";
import { defineModule } from "../module.ts";
import { note } from "../sandbox.ts";

/** Pi's HTML transcript of the session, in the archive's `_control`. An exporter failure never stops the archive. */
export default defineModule({
  schema: z.object({}).strict(),
  create: () => ({
    hooks: {
      "agent:archive:before": async (agent, piRan) => {
        if (!piRan) return;
        await agent.guest.exec("pi --export /work/.pi-session/agent.jsonl /work/transcript.html || true");
        const transcript = `${agent.workDir}/transcript.html`;
        if (existsSync(transcript)) copyFileSync(transcript, `${agent.outputDir}/_control/transcript.html`);
        else note(agent.live, "Pi transcript export was unavailable during archival");
      },
    },
  }),
});
