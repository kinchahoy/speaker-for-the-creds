import { test } from "node:test";
import { accessBlock, askList, reply, type CatalogView } from "../guest/extensions/bottle-pi-interface/reply.ts";
import { briefing, SYSTEM_PROMPT } from "../src/pi.ts";

// The snapshot is the preview: read it to see what a model gets. After a wording change, rerun with --test-update-snapshots.
test("launch prompt", (t) => {
  const catalog = { extensions: { "ext-a": { note: "A note about ext-a." } }, mcps: {} } as unknown as Parameters<typeof briefing>[1];
  const agent = { name: "example", attended: false, prompt: "Sing me a song", folders: ["/space/current"] };
  const attended = briefing({ name: "example", attended: true }, catalog, []);
  const view: CatalogView = {
    resources: [
      {
        id: "notes",
        kind: "http",
        actions: ["read", "write"],
        admissions: { read: "ask", write: "ask" },
        held: [{ grant: { resource: "notes", action: "read", params: {} } }],
        about: "Notes.",
        hasBaseUrl: true,
      },
      {
        id: "TOKEN",
        kind: "http",
        actions: ["read", "write"],
        admissions: { read: "ask", write: "ask" },
        held: [],
        hosts: ["example.com"],
      },
      {
        id: "KEY",
        kind: "secret",
        actions: ["read"],
        admissions: { read: "ask" },
        held: [],
      },
    ],
    grants: [{ item: "site:example.com" }],
  };
  const access = [accessBlock(view), askList(view), reply({ status: "decided", granted: ["site:example.com", "notes.read"], denied: ["notes.write"] }, view)];
  const text = [SYSTEM_PROMPT, briefing(agent, catalog, ["ext-a"]), attended, ...access].join("\n\n-----\n\n");
  t.assert.fileSnapshot(`${text}\n`, new URL("./prompts.snapshot.md", import.meta.url).pathname, { serializers: [String] });
});
