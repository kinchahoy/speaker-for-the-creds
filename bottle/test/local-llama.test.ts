import assert from "node:assert/strict";
import { createServer } from "node:http";
import test from "node:test";
import type { Config } from "../src/config.ts";
import { control, listen, port, startBottle } from "./fixture.ts";

test("local-llama discovers presets, locks on active slots and open agents, and switches via POST /models/load", async (t) => {
  let loaded = "qwen27b";
  let slotBusy = false;
  let idleMs = 600_000;
  const loadCalls: string[] = [];

  const llama = await listen(
    createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (req.method === "GET" && (url.pathname === "/models" || url.pathname === "/v1/models")) {
        res.setHeader("content-type", "application/json");
        res.end(
          JSON.stringify({
            data: [
              {
                id: "qwen27b",
                source: "preset",
                status: { value: loaded === "qwen27b" ? "loaded" : "unloaded", active_requests: 0, idle_ms: idleMs },
              },
              {
                id: "flashnext",
                source: "preset",
                status: { value: loaded === "flashnext" ? "loaded" : "unloaded", active_requests: 0, idle_ms: idleMs },
              },
              { id: "unsloth/cached-only:Q8_0", source: "cache", status: { value: "unloaded" } },
            ],
          }),
        );
        return;
      }
      if (req.method === "GET" && url.pathname === "/slots") {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify([{ id: 0, is_processing: slotBusy }]));
        return;
      }
      if (req.method === "POST" && url.pathname === "/models/load") {
        let raw = "";
        req.on("data", (chunk) => (raw += chunk));
        req.on("end", () => {
          const { model } = JSON.parse(raw) as { model: string };
          loadCalls.push(model);
          loaded = model;
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify({ success: true }));
        });
        return;
      }
      res.statusCode = 404;
      res.end();
    }),
  );
  t.after(() => llama.close());

  const f = await startBottle(t, {
    "local-llama": {
      upstream: `127.0.0.1:${port(llama)}`,
      cooldownSeconds: 300,
      models: [
        { id: "qwen27b", label: "Qwen 27B", alias: "qwen" },
        { id: "flashnext", label: "FlashNext", alias: "flash" },
      ],
    },
  });
  control(t, f.config, f.agents);
  const base = `http://127.0.0.1:${f.config.controlPort}`;

  const state = (await (await fetch(`${base}/api/state`)).json()) as { hasModelSwitcher: boolean };
  assert.equal(state.hasModelSwitcher, true);

  const initial = (await (await fetch(`${base}/api/local-model`)).json()) as {
    up: boolean;
    active?: string;
    lockReason?: string;
    models: { id: string; status: string }[];
  };
  assert.equal(initial.up, true);
  assert.equal(initial.active, "qwen27b");
  assert.equal(initial.lockReason, undefined);
  assert.deepEqual(
    initial.models.map((m) => m.id),
    ["qwen27b", "flashnext"],
  );

  // External in-flight slot blocks switching unless forced.
  slotBusy = true;
  const busyRes = await fetch(`${base}/api/local-model`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "flashnext" }),
  });
  assert.equal(busyRes.status, 409);
  assert.deepEqual(loadCalls, []);

  // Recent external usage within cooldownSeconds blocks switching unless forced.
  slotBusy = false;
  idleMs = 30_000;
  const recentRes = await fetch(`${base}/api/local-model`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "flashnext" }),
  });
  assert.equal(recentRes.status, 409);
  assert.deepEqual(loadCalls, []);

  // Idle switch succeeds once past cooldown.
  idleMs = 600_000;
  const okRes = await fetch(`${base}/api/local-model`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "flashnext" }),
  });
  assert.equal(okRes.status, 200);
  assert.deepEqual(loadCalls, ["flashnext"]);
  assert.equal(((await okRes.json()) as { active: string }).active, "flashnext");

  // An open bottle agent on local/flashnext locks switching to qwen27b and blocks launching a conflicting local model.
  const agent = await f.agents.create({ template: "work", model: "flash" });
  const lockedRes = await fetch(`${base}/api/local-model`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "qwen27b" }),
  });
  assert.equal(lockedRes.status, 409);
  await assert.rejects(f.agents.create({ template: f.config.templates[0]!.id, model: "qwen" }), /locked to flashnext/);

  // Force overrides the lock.
  const forcedRes = await fetch(`${base}/api/local-model`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "qwen27b", force: true }),
  });
  assert.equal(forcedRes.status, 200);
  assert.deepEqual(loadCalls, ["flashnext", "qwen27b"]);

  await f.agents.close(agent);
});

test("config refuses enabling both local-model and local-llama", async (t) => {
  const { validateConfig } = await import("../src/config.ts");
  const f = await startBottle(t);
  const bad = {
    ...f.config,
    piRoot: f.config.stateRoot,
    modules: {
      "local-model": { upstream: "127.0.0.1:8080", models: [{ id: "a", label: "A" }] },
      "local-llama": { upstream: "127.0.0.1:8080", models: [{ id: "b", label: "B" }] },
    },
  } as unknown as Config;
  assert.throws(() => validateConfig(bad), /either local-model or local-llama/);
});
