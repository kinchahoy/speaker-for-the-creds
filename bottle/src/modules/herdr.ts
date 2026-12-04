import { execFile } from "node:child_process";
import { z } from "zod";
import { defineModule } from "../module.ts";

/**
 * The Herdr app: a detached agent gets a tab in its "bottle" space, named pi-<id> (the Herdr mod looks for that name),
 * that closes when the agent ends. Needs `hc` on PATH.
 */
export default defineModule({
  schema: z.object({}).strict(),
  create: () => ({
    hooks: {
      "client:detached": (id, outputRoot) =>
        new Promise<void>((done) => {
          const labels = ["--label", "herdr.space=bottle", "--label", `herdr.tab=${id}`];
          const command = [process.execPath, `${import.meta.dirname}/../cli.ts`, "attach", id];
          execFile("hc", ["run", "--bg", "--no-parent", "--name", `pi-${id}`, "--cwd", outputRoot, ...labels, "--", ...command], (error) => {
            console.log(error ? `no Herdr tab: ${error.message}` : "It has a tab in Herdr's bottle space.");
            done();
          });
        }),
    },
  }),
});
