import assert from "node:assert/strict";
import { createServer } from "node:http";
import test from "node:test";
import { localModel } from "../src/server.ts";
import { control, listen, port, startBottle } from "./fixture.ts";

test("local-llama discovers presets, locks on active slots and open agents, and switches via POST /models/load", async (t) => {
  let loaded = "qwen27b";
  let slotBusy = false;
  let probes = 0;
  const loadCalls: string[] = [];

  const llama = await listen(
    createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/tokenize") {
        let body = "";
        req.on("data", (chunk) => (body += chunk));
        return req.on("end", () => {
          assert.equal(JSON.parse(body).model, loaded);
          res.statusCode = [500, 503][probes++] ?? 200;
          res.end(res.statusCode === 500 ? "proxy error: Could not establish connection" : "{}");
        });
      }
      if (req.method === "GET" && (url.pathname === "/models" || url.pathname === "/v1/models")) {
        res.setHeader("content-type", "application/json");
        res.end(
          JSON.stringify({
            data: [
              {
                id: "qwen27b",
                source: "preset",
                status: { value: loaded === "qwen27b" ? "loaded" : "unloaded", active_requests: 0 },
              },
              {
                id: "flashnext",
                source: "preset",
                status: { value: loaded === "flashnext" ? "loaded" : "unloaded", active_requests: 0 },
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
      if (req.method === "POST" && url.pathname === "/models/unload") {
        loaded = "";
        res.end("{}");
        return;
      }
      if (req.method === "POST" && url.pathname === "/models/load") {
        // Like a router started with --models-max 1.
        if (loaded) {
          res.statusCode = 500;
          res.end(JSON.stringify({ error: { message: "model limit reached, try again later" } }));
          return;
        }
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

  // Switching succeeds when the server is idle.
  slotBusy = false;
  const okRes = await fetch(`${base}/api/local-model`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "flashnext" }),
  });
  assert.equal(okRes.status, 200);
  assert.equal(probes, 3, "wait for the selected worker after the router reports loaded");
  assert.deepEqual(loadCalls, ["flashnext"]);
  assert.equal(((await okRes.json()) as { active: string }).active, "flashnext");

  // An open bottle agent on local/flashnext locks switching to qwen27b and blocks launching a conflicting local model.
  f.config.roles = { "local-fast": "flash" };
  const starting = f.agents.create({ template: "work", model: "local-fast" });
  await assert.rejects(localModel(f.config, { model: "qwen27b" }, f.agents), /locked by work/);
  const agent = await starting;
  assert.equal(agent.model, "local/flashnext");
  const lockedRes = await fetch(`${base}/api/local-model`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "qwen27b" }),
  });
  assert.equal(lockedRes.status, 409);
  await assert.rejects(f.agents.create({ template: "work", model: "qwen" }), /locked to flashnext/);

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
