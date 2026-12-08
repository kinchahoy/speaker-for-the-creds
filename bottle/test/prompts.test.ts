import { test } from "node:test";
import { briefing, SYSTEM_PROMPT } from "../src/pi.ts";

// The snapshot is the preview: read it to see what a model gets. After a wording change, rerun with --test-update-snapshots.
test("launch prompt", (t) => {
  const catalog = { extensions: { "ext-a": { note: "A note about ext-a." } }, mcps: {} } as unknown as Parameters<typeof briefing>[1];
  const agent = { name: "example", attended: false, prompt: "Sing me a song", folders: ["/space/current"] };
  const attended = briefing({ name: "example", attended: true }, catalog, []);
  const text = [SYSTEM_PROMPT, briefing(agent, catalog, ["ext-a"]), attended].join("\n\n-----\n\n");
  t.assert.fileSnapshot(`${text}\n`, new URL("./prompts.snapshot.md", import.meta.url).pathname, { serializers: [String] });
});
