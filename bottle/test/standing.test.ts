import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { startBottle } from "./fixture.ts";
import { identityStore, runBlock } from "../src/standing.ts";
import type { AgentFile } from "../src/grants.ts";

test("a standing run's first message counts the runs and sums up the last three", () => {
  const file = { id: "life", schedule: "0 */3 * * *" } as AgentFile;
  const run = (hour: number, done: boolean) => ({
    id: "x",
    name: "life",
    state: "archived",
    model: "m",
    startedAt: new Date(2026, 11, 18, hour, 30).toISOString(),
    closedAt: new Date(2026, 11, 18, hour, 34).toISOString(),
    modelRequests: 22,
    done,
    summary: "Filed the notes",
  });
  const text = runBlock(file, [run(10, true), run(7, false), run(4, true), run(1, true)], new Date(2026, 11, 18, 13, 30));
  const lines = text.split("\n");
  assert.match(lines[0]!, /^Scheduled run 5 of life \(on the hour, every 3 hours\), started 2026-12-18 13:30/);
  assert.equal(lines[2], "- #4 10:30, 4 min, DONE, 22 model calls: Filed the notes");
  assert.match(lines[3]!, /^- #3 07:30, 4 min, no DONE/);
  assert.equal(lines.length, 5);
});

test("a scheduled file's speaker identity is stored privately and dropped on request", () => {
  const store = identityStore(join(mkdtempSync(join(tmpdir(), "standing-")), "standing.json"));
  store.set("life", { speakerAgentId: "a1", agentToken: "t1" });
  assert.deepEqual(store.get("life"), { speakerAgentId: "a1", agentToken: "t1" });
  store.drop("life");
  assert.equal(store.get("life"), undefined);
});

test("compactAt fails at launch when the model has no contextWindow,", async (t) => {
  const f = await startBottle(t);
  await assert.rejects(f.agents.create({ template: "work", compactAt: 60_000 }), /needs a contextWindow/);
});
