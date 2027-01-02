// Real Speaker, Bottle control, and guest HTTP doors. The micro-VM itself is simulated by the fixture.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createServer, request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import type { Config } from "../src/config.ts";
import { egressDecision, listen as openDoor, modelDoor, proxyRoute, type Live } from "../src/sandbox.ts";
import { speakerClient, watchGrants, type Snapshot } from "../src/speaker.ts";
import { changeLines, known, type CatalogView } from "../guest/extensions/bottle-pi-interface/reply.ts";
import { control, startBottle, startSpeaker, listen, port, until } from "./fixture.ts";

test("a Bottle launch asks once, gets scoped access, and archives after revocation", async (t) => {
  const f = await startBottle(t);
  control(t, f.config, f.agents);
  const state = async () =>
    (await (await fetch(`http://127.0.0.1:${f.config.controlPort}/api/state`)).json()) as {
      agents: { id: string; pendingRequests: { id: string }[] }[];
      finished: { id: string; state: string }[];
    };
  const launch = await f.launch();
  const { agent, card, more, approve } = launch;
  assert.equal(more.length, 0);
  assert.deepEqual(card.items.map(({ item }) => item).sort(), [
    "RELEASED.read",
    "ext:notes",
    "llm.write[model=m]",
    "plain.read",
    "site:example.com",
    "svc.read[area=narrow]",
  ]);
  await until(async () => (await state()).agents[0]?.pendingRequests[0]?.id === card.id);
  assert.match(await readFile(join(agent.guestConfigDir, "briefing.md"), "utf8"), /disposable Linux VM/);
  for (const path of ["/plain/a", "/svc/narrow/b", "/_speaker/secrets/RELEASED"]) assert.equal((await f.guestCall(path)).status, 403);
  assert.equal(f.up.seen.length, 0);

  const catalog = async () => (await (await f.guestCall("/_speaker/catalog")).json()) as CatalogView;
  const before = known(await catalog());
  await approve();
  await until(() => agent.extRunning.includes("notes") && agent.state === "idle");
  assert.match(changeLines(before, await catalog()).join("\n"), /Granted: plain\.read/);

  // The guest command reads a real service, and the key appears only at the fake upstream.
  const { stdout } = await promisify(execFile)("sh", [new URL("../guest/rootfs/usr/local/bin/speaker", import.meta.url).pathname, "plain/a b"], {
    env: { ...process.env, SPEAKER_URL: f.doors.speaker },
    timeout: 5_000,
  });
  assert.equal(stdout, "upstream");
  assert.deepEqual(f.up.seen, [{ url: "/plain/a%20b", authorization: "Bearer plain-key" }]);
  assert.equal((await f.guestCall("/svc/narrow/b")).status, 200);
  assert.equal(await (await f.guestCall("/_speaker/secrets/RELEASED")).text(), "released-value");
  const other = await speakerClient(f.config, f.hostToken).createAgent("other", "m");
  const theirs = await speakerClient(f.config, f.hostToken).request({ agentId: other.id, want: ["plain.read"], reason: "test", duration: "30m" });
  for (const path of ["/svc/b", "/admin", "/llm/chat", `/_speaker/requests/${theirs.id}`]) assert.notEqual((await f.guestCall(path)).status, 200, path);

  assert.deepEqual(agent.live.proxyHosts, []);
  const hosted = (model: string) =>
    fetch(`${f.doors.model}/hosted/hosted/chat/completions`, {
      method: "POST",
      body: JSON.stringify({ model }),
    }).then((r) => r.status);
  assert.deepEqual([await hosted("other"), await hosted("m"), await hosted("m")], [403, 200, 429]);
  assert.equal(f.up.seen.at(-1)?.authorization, "Bearer llm-key");

  await f.speaker.form("/resources/save", {
    id: "git",
    config: JSON.stringify({ kind: "http", hosts: ["github.com"], env: "GH_TOKEN", auth: { type: "bearer" } }),
    "secret.token": "git-key",
  });
  const ask = await speakerClient(f.config, f.hostToken).request({
    agentId: agent.speakerAgentId,
    want: ["git.read"],
    reason: "clone",
    duration: "30m",
  });
  await f.speaker.decide(ask.id);
  await until(() => agent.live.proxyHosts.length > 0);
  const route = proxyRoute(agent.live);
  const egress = (host: string) => egressDecision(agent.live, route, host);
  assert.deepEqual(await Promise.all(["github.com", "example.com", "notes.example.com", "other.example"].map(egress)), [
    "speaker",
    "direct",
    "direct",
    "refuse",
  ]);

  const grants = (await f.speaker.owner("/active")) as { grants: { id: string; item: string }[] };
  const revoked = ["git.read", "site:example.com", "ext:notes", "plain.read"];
  for (const grant of grants.grants.filter(({ item }) => revoked.includes(item))) await f.speaker.owner(`/grants/${grant.id}/revoke`, {});
  await until(() => agent.extRunning.length === 0 && agent.live.proxyHosts.length === 0);
  assert.deepEqual(await Promise.all(["github.com", "example.com", "notes.example.com"].map(egress)), ["refuse", "refuse", "refuse"]);
  assert.equal((await f.guestCall("/plain/a")).status, 403);
  await symlink(agent.guestConfigDir + "/settings.json", join(agent.outputDir, "artifacts/DONE"));
  await symlink("/dev/null", agent.session.host);
  await f.agents.close(agent);
  assert.equal(existsSync(join(agent.outputDir, "_control/pi-session.jsonl")), false);
  assert.equal(JSON.parse(await readFile(join(agent.outputDir, "_control/agent.json"), "utf8")).done, false);
  assert.deepEqual((await state()).agents, []);
  assert.deepEqual(
    (await state()).finished.map(({ id, state }) => [id, state]),
    [[agent.id, "archived"]],
  );
});

test("a prompted hosted-model agent waits for Speaker's startup coverage before Pi starts", async (t) => {
  const f = await startBottle(t);
  const agent = await f.agents.create({ template: "work", prompt: "Summarize the work." });
  assert.equal(agent.state, "awaiting-grant");
  const [card] = await until(async () => (await f.speaker.pending()).length > 0).then(() => f.speaker.pending());
  assert.ok(card?.items.some(({ item }) => item === "llm.write[model=m]"));
  await f.speaker.decide(card!.id);
  await until(() => agent.state === "idle");
});

test("a scheduled run ending without DONE reports once through the approved host", async (t) => {
  const { agents, speaker } = await startBottle(t);
  await until(() => agents.speakerStatus().startsWith("connected"));
  const { file, id, ...template } = agents.templates()[0]!;
  assert.equal(agents.keepAlive(), false);
  await writeFile(file, `---\n${JSON.stringify({ ...template, schedule: "0 7 * * *" })}\n---\n`);
  assert.equal(agents.keepAlive(), true);
  await agents.wake(id);
  const agent = agents.list()[0]!;
  await agents.close(agent);
  const audit = () => readFile(join(speaker.dataDir, "audit.jsonl"), "utf8");
  await until(async () => (await audit()).includes("scheduled_run_failed"));
  const failures = (await audit())
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line))
    .filter((e) => e.event === "scheduled_run_failed");
  assert.deepEqual(
    failures.map(({ label, reason }) => [label, reason]),
    [["work", "Ended without DONE"]],
  );
});

test("Home Assistant events need a host grant and can only wake the configured agent", async (t) => {
  const { agents, speaker, up, hostToken } = await startBottle(t, { "home-assistant-events": { resource: "plain", events: { inbox_ready: "work" } } });
  assert.ok(agents.keepAlive());
  await until(async () => (await speaker.pending()).length === 1);
  await speaker.form("/resources/save", {
    id: "plain",
    config: JSON.stringify({
      kind: "http",
      baseUrl: `${up.url}/plain`,
      auth: { type: "bearer" },
      writePolicy: "never",
      policy: ["GET /stream", "query.restrict=inbox_ready"],
    }),
  });
  assert.equal(up.seen.length, 0);
  await speaker.decide((await speaker.pending())[0]!.id);
  await until(() => !!up.stream);
  const broad = await fetch(`${speaker.url}/plain/stream`, { headers: { authorization: `Bearer ${hostToken}` } });
  assert.equal(broad.status, 403);
  assert.deepEqual(up.seen, [{ url: "/plain/stream?restrict=inbox_ready", authorization: "Bearer plain-key" }]);
  up.stream!.write('data: {"event_type":"ignored"}\n\n');
  up.stream!.write('data: {"event_type":"inbox_ready","data":{"agent":"wrong","prompt":"injected"}}\n\n'.repeat(2));
  await until(() => agents.list().length > 0);
  const [agent] = agents.list();
  assert.equal(agent!.name, "work");
  assert.match(agent!.prompt!, /^Event run 1 of work \(inbox_ready\)/);
  assert.doesNotMatch(agent!.prompt!, /injected/);
  const { grants } = (await speaker.owner("/active")) as { grants: { item: string; id: string }[] };
  await speaker.owner(`/grants/${grants.find((g) => g.item === "plain.read")!.id}/revoke`, {});
  await until(() => up.stream!.destroyed);
  assert.equal(agents.list().length, 1);
  await agents.close(agent!);
});

test("the Bottle link drops stale grants and recovers", async (t) => {
  const sp = await startSpeaker(t);
  const token = await sp.host();
  const config = { speaker: { url: sp.url } } as Config;
  const client = speakerClient(config, token);
  const subject = await client.createAgent("a", "m");
  const asked = await client.request({ agentId: subject.id, want: ["site:example.com"], reason: "docs", duration: "30m" });
  await sp.decide(asked.id);
  const snapshots: Snapshot[] = [];
  const link = watchGrants(config, token, (s) => snapshots.push(s), undefined, { dropMs: 500, retryMs: 100 });
  t.after(link.stop);
  const granted = () => snapshots.at(-1)?.grants.length === 1;
  await until(granted);

  sp.cut();
  await until(() => snapshots.at(-1)?.grants.length === 0);
  await sp.heal();
  await until(granted);

  await sp.stop();
  await sp.start();
  // Locked after its restart: it says so itself.
  const why = ((await (await fetch(`${sp.url}/_speaker/hosts/self`, { headers: { authorization: `Bearer ${token}` } })).json()) as { message: string }).message;
  await until(() => link.status().includes(why));
  await sp.approveAgain();
  await until(() => link.status().startsWith("connected"));
  await sp.stop();
});

test("a local model wakes once and Bottle caps tokens across JSON and streaming replies", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "bottle-model-"));
  const woke = join(dir, "wake");
  const free = await listen(createServer());
  const upstreamPort = port(free);
  await new Promise<void>((done) => free.close(() => done()));
  let calls = 0;
  const model = createServer((req, res) => {
    if (req.url === "/v1/models") return res.end("{}");
    const usage = { total_tokens: 60 };
    if (++calls === 1) return res.setHeader("content-type", "application/json").end(JSON.stringify({ usage }));
    res.setHeader("content-type", "text/event-stream").write('data: {"usa');
    res.end(`ge":\r\ndata: ${JSON.stringify(usage)}}\r\n\r\ndata: [DONE]\n\n`);
  });
  const timer = setInterval(() => {
    if (existsSync(woke)) {
      clearInterval(timer);
      model.listen(upstreamPort, "127.0.0.1");
    }
  }, 10);
  t.after(() => {
    clearInterval(timer);
    model.closeAllConnections();
    model.close();
    return rm(dir, { recursive: true, force: true });
  });

  const config = {
    plugins: {
      "local-model": {
        upstream: `127.0.0.1:${upstreamPort}`,
        models: [{ id: "m", label: "M" }],
        wake: { command: `echo woke >> ${woke}`, waitSeconds: 6 },
      },
    },
  } as unknown as Config;
  const live: Live = { hosts: [], proxyHosts: [], shares: new Map(), events: [], modelRequests: 0, modelTokens: 0, maxModelTokens: 100, modelCapNoted: false };
  const socketPath = join(dir, "model.sock");
  const door = await openDoor(socketPath, modelDoor(config, live, { url: "http://127.0.0.1:1", agentToken: "t" }, join(dir, "calls.jsonl")));
  t.after(() => door.close());
  const call = (path = "/v1/chat/completions") =>
    new Promise<number>((resolve, reject) => {
      const req = request({ socketPath, path, method: "POST" }, (res) => res.resume().on("end", () => resolve(res.statusCode!)));
      req.on("error", reject).end("{}");
    });
  assert.equal(await call("http://127.0.0.1:1/v1"), 400, "the guest cannot choose another model host");
  assert.equal(await call("/models/unload"), 404);
  assert.equal(await call(), 200);
  assert.equal(await call(), 200);
  assert.equal(await call(), 429);
  assert.equal(await readFile(woke, "utf8"), "woke\n");
  assert.equal(live.modelTokens, 120);
  assert.equal(calls, 2);
});
