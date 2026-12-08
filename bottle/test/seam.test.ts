// Real paths across the seam between bottle and speaker. Only the micro-VM is stood in for; see fixture.ts.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { execFile } from "node:child_process";
import { createServer, request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { setTimeout as sleep } from "node:timers/promises";
import type { Config } from "../src/config.ts";
import { egressDecision, listen as openDoor, modelDoor, proxyRoute, type Live } from "../src/sandbox.ts";
import { speakerClient, watchGrants, type Snapshot } from "../src/speaker.ts";
import { bottleSsh, changeLines, known, type CatalogView } from "../guest/extensions/bottle-pi-interface/reply.ts";
import { control, startBottle, startSpeaker, listen, port, until } from "./fixture.ts";

/** What bottle asks for the fixture's hosted model hosted/m: its provider service, scoped to that model's calls. */
const llm = "llm.write[model=m]";
const svcNarrow = "svc.read[area=narrow]";

const text = async (response: Response) => [response.status, await response.text()] as const;

test("a call from inside the sandbox reaches its service with the real key only after the owner approves the launch card", async (t) => {
  const f = await startBottle(t);
  const { agent, card, more, approve } = await f.launch();
  assert.equal(more.length, 0, "one card for the whole launch");
  const refused = [["/plain/a", "/svc/narrow/b", "/_speaker/secrets/RELEASED"].map((path) => f.guestCall(path).then((r) => r.status))].flat();
  assert.deepEqual(await Promise.all(refused), [403, 403, 403]);
  assert.deepEqual(f.up.seen, [], "nothing reached the upstream before approval");

  await approve();
  // `RELEASED.read` is `where: 'speaker'`, so speaker enforces it directly and omits it from host snapshots.
  await until(() => agent.grants.length === card.items.length - 1);
  assert.deepEqual(await text(await f.guestCall("/plain/a")), [200, "upstream"]);
  assert.deepEqual(await text(await f.guestCall("/svc/narrow/b")), [200, "upstream"]);
  assert.deepEqual(f.up.seen, [
    { url: "/plain/a", authorization: "Bearer plain-key" },
    { url: "/svc/narrow/b", authorization: "Bearer svc-key" },
  ]);
  assert.equal((await f.guestCall("/_speaker/catalog")).status, 200);
  assert.equal((await f.guestCall("/_speaker/help/plain")).status, 200);
  assert.deepEqual(await text(await f.guestCall("/_speaker/secrets/RELEASED")), [200, "released-value"]);
  // A browser command passes the door (speaker answers it: there is no site x).
  const browse = await fetch(`${f.doors.speaker}/_speaker/browser/x`, {
    method: "POST",
    headers: { authorization: "Bearer guest-dummy", "content-type": "application/json" },
    body: JSON.stringify({ args: ["snapshot", "-i"] }),
  });
  assert.equal(browse.status, 404);

  // What stays closed: the parent of the granted scope, speaker's admin, the hosted model's service,
  // another agent's records, and the rest of speaker's own routes.
  const other = await speakerClient(f.config, f.hostToken).createAgent("other", "m");
  const theirs = await speakerClient(f.config, f.hostToken).request({ agentId: other.id, want: ["plain.read"], reason: "x", duration: "30m" });
  for (const path of ["/svc/b", "/admin", "/llm/chat", `/_speaker/requests/${theirs.id}`, "/_speaker/hosts/self", "/_speaker/help"])
    assert.notEqual((await f.guestCall(path)).status, 200, path);
  assert.equal(f.up.seen.length, 2);
});

test("launching creates one card with the template's items; approving puts them in force in bottle, revoking removes them", async (t) => {
  const f = await startBottle(t);
  const { agent, card, approve } = await f.launch();
  assert.deepEqual(card.items.map(({ item }) => item).sort(), ["RELEASED.read", "ext:notes", llm, "plain.read", "site:example.com", svcNarrow].sort());
  await approve();
  const route = proxyRoute(agent.live as Live);
  await until(() => agent.extRunning.includes("notes") && agent.state === "idle");
  assert.equal(await egressDecision(agent.live, route, "example.com"), "direct");
  assert.equal(await egressDecision(agent.live, route, "notes.example.com"), "direct");
  assert.equal(await egressDecision(agent.live, route, "evil.test"), "refuse");

  const { grants } = (await f.speaker.owner("/active")) as { grants: { id: string; item: string }[] };
  for (const grant of grants.filter(({ item }) => ["site:example.com", "ext:notes"].includes(item))) await f.speaker.owner(`/grants/${grant.id}/revoke`, {});
  await until(() => agent.extRunning.length === 0 && agent.state === "idle");
  assert.equal(await egressDecision(agent.live, route, "example.com"), "refuse");
  assert.equal(await egressDecision(agent.live, route, "notes.example.com"), "refuse");
  assert.deepEqual(agent.grants.map(({ item }) => item).sort(), [llm, "plain.read", svcNarrow].sort());
});

test("without word from speaker the grants are dropped and come back with it; a locked speaker is not a reason to stop", async (t) => {
  const sp = await startSpeaker(t);
  const token = await sp.host();
  const config = { speaker: { url: sp.url } } as Config;
  const client = speakerClient(config, token);
  const subject = await client.createAgent("a", "m");
  const asked = await client.request({ agentId: subject.id, want: ["site:example.com"], reason: "docs", duration: "30m" });
  await sp.decide(asked.id);
  const snapshots: Snapshot[] = [];
  let gone = "";
  const link = watchGrants(config, token, (s) => snapshots.push(s), undefined, { dropMs: 500, retryMs: 100, stopMs: 1_000, onGone: (why) => (gone = why) });
  t.after(link.stop);
  const granted = () => snapshots.at(-1)?.grants.length === 1;
  await until(granted);

  sp.cut();
  await until(() => snapshots.at(-1)?.grants.length === 0);
  await sp.heal();
  await until(granted);

  await sp.stop();
  await sp.start();
  // Locked after its restart: it says so itself, and bottle waits past the stop time without stopping.
  const why = ((await (await fetch(`${sp.url}/_speaker/hosts/self`, { headers: { authorization: `Bearer ${token}` } })).json()) as { message: string }).message;
  await until(() => link.status().includes(why));
  await sleep(1_300);
  assert.equal(gone, "");
  await sp.approveAgain();
  await until(() => link.status().startsWith("connected"));
});

test("a speaker that stays down for the stop time stops bottle", async (t) => {
  const sp = await startSpeaker(t);
  const token = await sp.host();
  let gone = "";
  const link = watchGrants({ speaker: { url: sp.url } } as Config, token, () => {}, undefined, { retryMs: 100, stopMs: 400, onGone: (why) => (gone = why) });
  t.after(link.stop);
  await until(() => link.status().startsWith("connected"));
  await sp.stop();
  await until(() => gone !== "");
});

test("a local model that cannot be reached is woken once and the call is sent again; hosted calls run under bottle's grant and count against the cap", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "bottle-wake-"));
  const woke = join(dir, "woke");
  const free = await listen(createServer());
  const upstreamPort = port(free);
  free.close();
  // The model server starts once the wake command has run; the command waits for it to answer.
  const timer = setInterval(() => existsSync(woke) && !model.listening && void model.listen(upstreamPort, "127.0.0.1"), 20);
  const model = createServer((req, res) => void req.resume().on("end", () => res.end("woken")));
  t.after(() => (clearInterval(timer), model.closeAllConnections(), model.close()));
  const config = {
    modelHost: "model.internal",
    modules: {
      "local-model": {
        upstream: `127.0.0.1:${upstreamPort}`,
        models: [{ id: "m", label: "M" }],
        wake: { command: `echo x >> ${woke}; sleep 0.3`, waitSeconds: 10 },
      },
    },
  } as unknown as Config;
  const live: Live = { hosts: [], proxyHosts: [], shares: new Map(), events: [], modelRequests: 0, modelTokens: 0, modelCapNoted: false };
  const door = await listen(createServer(modelDoor(config, live, { url: "http://127.0.0.1:1", agentToken: "t" }, join(dir, "calls.jsonl"))));
  t.after(() => door.close());
  const ask = () => fetch(`http://127.0.0.1:${port(door)}/v1/chat/completions`, { method: "POST", body: "{}" }).then(text);
  assert.deepEqual(
    [await ask(), await ask()],
    [
      [200, "woken"],
      [200, "woken"],
    ],
  );
  assert.equal(readFileSync(woke, "utf8"), "x\n");

  // A request line that names another host is refused: the door reaches the model server only.
  let reached = 0;
  const other = await listen(createServer((_req, res) => void (reached++, res.end())));
  const socketPath = join(dir, "model.sock");
  const guarded = await openDoor(socketPath, modelDoor(config, live, { url: "http://127.0.0.1:1", agentToken: "t" }, join(dir, "calls.jsonl")));
  t.after(() => (other.close(), guarded.close()));
  const named = (path: string) =>
    new Promise<number>((done) => void request({ socketPath, path, method: "POST" }, (res) => done(res.resume().statusCode ?? 0)).end("{}"));
  assert.deepEqual([await named(`http://127.0.0.1:${port(other)}/v1`), await named(`//127.0.0.1:${port(other)}/v1`), reached], [400, 400, 0]);

  const f = await startBottle(t);
  const { agent, approve } = await f.launch();
  await approve();
  await until(() => agent.grants.some(({ item }) => item === llm));
  const hosted = (model: string) =>
    fetch(`${f.doors.model}/hosted/hosted/chat/completions`, { method: "POST", body: JSON.stringify({ model }) }).then((r) => r.status);
  // The grant covers the agent's own model only; a refused call still counts against the cap.
  assert.deepEqual([await hosted("other"), await hosted("m"), await hosted("m")], [403, 200, 429]);
  assert.deepEqual(f.up.seen, [{ url: "/llm/chat/completions", authorization: "Bearer llm-key" }]);
  assert.equal(agent.live.modelRequests, 2);
});

test("the guest's speaker command prints a granted body, marks a cut, encodes the path, passes headers, and answers a call that is not granted in one line", async (t) => {
  const f = await startBottle(t);
  const { agent, approve } = await f.launch();
  await approve();
  await until(() => agent.grants.some(({ item }) => item === "plain.read"));
  const run = (max: string, ...args: string[]) =>
    promisify(execFile)("sh", [new URL("../guest/rootfs/usr/local/bin/speaker", import.meta.url).pathname, ...args], {
      env: { ...process.env, SPEAKER_URL: f.doors.speaker, SPEAKER_MAX: max },
    }).catch((failed: { stdout: string }) => failed);
  const help = await run("6000", "--help");
  assert.equal((help as { code?: number }).code ?? 0, 0);
  assert.match(help.stdout, /^usage: speaker/);
  assert.equal((await run("6000", "plain/a")).stdout, "upstream");
  assert.match((await run("3", "plain/a")).stdout, /^ups\n\[cut: 5 of 8 bytes not shown/);
  assert.equal((await run("6000", "-H", "accept: text/x-test", "plain/a b[1]é")).stdout, "upstream");
  assert.deepEqual(f.up.seen.at(-1), { url: "/plain/a%20b%5B1%5D%C3%A9", authorization: "Bearer plain-key", accept: "text/x-test" });
  assert.match((await run("6000", "PUT", "plain/a", "{}")).stdout, /^not granted: plain\.write \(request (?:not filed|\w+) is with the owner\)\n$/);
});

test("the control API's state has what the Herdr mod reads", async (t) => {
  const f = await startBottle(t);
  control(t, f.config, f.agents);
  const state = async () => (await fetch(`http://127.0.0.1:${f.config.controlPort}/api/state`)).json() as Promise<Record<string, any>>;
  const { agent } = await f.launch();
  await until(async () => (await state()).agents[0]?.pendingRequests.length === 1);
  const open = (await state()).agents[0];
  assert.equal(open.id, agent.id);
  for (const field of ["name", "state", "model", "speakerAgentId", "outputDir"]) assert.equal(typeof open[field], "string", field);
  assert.deepEqual(Object.keys(open.pendingRequests[0]).sort(), ["id", "reason", "what"]);

  await f.agents.close(agent);
  const after = await state();
  assert.deepEqual(after.agents, []);
  assert.equal(typeof after.speaker, "string");
  assert.deepEqual([after.finished[0].id, after.finished[0].state, after.finished[0].model], [agent.id, "archived", agent.model]);
});

test("the guest learns of its launch request's decision from speaker's catalog", async (t) => {
  const f = await startBottle(t);
  const { agent, approve } = await f.launch();
  const catalog = async () => (await (await fetch(`${f.doors.speaker}/_speaker/catalog`)).json()) as CatalogView;
  const atStart = known(await catalog());
  assert.deepEqual(
    Object.values(atStart.pending).map((items) => [...items].sort()),
    [["RELEASED.read", "ext:notes", llm, "plain.read", "site:example.com", svcNarrow].sort()],
  );
  assert.deepEqual(changeLines(atStart, await catalog()), []);
  await approve();
  await until(async () => (await catalog()).grants?.every((grant) => !grant.applying || grant.item.startsWith("ext:")) ?? false);
  const decided = await catalog();
  assert.match(changeLines(atStart, decided).join("\n"), /^Granted: plain\.read until .*\nGranted: svc\.read\[area=narrow\]/);
  await f.agents.close(agent);
});

test("http resources with proxyHosts route through speaker's proxy and coexist with site grants", async (t) => {
  const f = await startBottle(t);
  await f.speaker.form("/resources/save", {
    id: "gh",
    config: JSON.stringify({
      kind: "http",
      hosts: ["github.com", "api.github.com"],
      env: "GH_TOKEN",
      auth: { type: "bearer" },
      readPolicy: "ask",
      writePolicy: "ask",
    }),
    "secret.token": "gh-secret",
  });
  const { agent, approve } = await f.launch();
  await approve();
  const route = proxyRoute(agent.live as Live);
  await until(() => agent.grants.some(({ item }) => item === "site:example.com"));

  const req = await speakerClient(f.config, f.hostToken).request({
    agentId: agent.speakerAgentId,
    want: ["gh.read"],
    reason: "clone",
    duration: "30m",
  });
  await f.speaker.decide(req.id);
  await until(() => agent.live.proxyHosts.some((entry) => entry.name === "gh"));

  assert.equal(await egressDecision(agent.live, route, "github.com"), "speaker");
  assert.equal(await egressDecision(agent.live, route, "api.github.com"), "speaker");
  assert.equal(await egressDecision(agent.live, route, "example.com"), "direct");
  assert.equal(await egressDecision(agent.live, route, "evil.test"), "refuse");

  const { grants } = (await f.speaker.owner("/active")) as { grants: { id: string; item: string }[] };
  const ghGrant = grants.find(({ item }) => item === "gh.read")!;
  await f.speaker.owner(`/grants/${ghGrant.id}/revoke`, {});
  await until(() => agent.live.proxyHosts.length === 0);
  assert.equal(await egressDecision(agent.live, route, "github.com"), "refuse");
});

test("modelDoor tracks usage.total_tokens from JSON and SSE replies and refuses with 429 at maxModelTokens", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "bottle-tokens-"));
  let call = 0;
  const upstreamModel = await listen(
    createServer((req, res) => {
      call += 1;
      req.resume().on("end", () => {
        if (call === 1) {
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify({ id: "1", usage: { prompt_tokens: 20, completion_tokens: 40, total_tokens: 60 } }));
        } else {
          res.setHeader("content-type", "text/event-stream");
          res.end(
            `data: ${JSON.stringify({ id: "2", choices: [{ delta: { content: "hi" } }] })}\n\n` +
              `data: ${JSON.stringify({ id: "2", choices: [], usage: { prompt_tokens: 15, completion_tokens: 25, total_tokens: 40 } })}\n\n` +
              `data: [DONE]\n\n`,
          );
        }
      });
    }),
  );
  t.after(() => upstreamModel.close());

  const config = {
    modelHost: "model.internal",
    modules: {
      "local-model": {
        upstream: `127.0.0.1:${port(upstreamModel)}`,
        models: [{ id: "m", label: "M" }],
      },
    },
  } as unknown as Config;
  const live: Live = {
    hosts: [],
    proxyHosts: [],
    shares: new Map(),
    events: [],
    modelRequests: 0,
    modelTokens: 0,
    maxModelTokens: 100,
    modelCapNoted: false,
  };
  const door = await listen(createServer(modelDoor(config, live, { url: "http://127.0.0.1:1", agentToken: "t" }, join(dir, "calls.jsonl"))));
  t.after(() => door.close());

  const ask = () => fetch(`http://127.0.0.1:${port(door)}/v1/chat/completions`, { method: "POST", body: "{}" });
  const first = await ask();
  assert.equal(first.status, 200);
  await first.text();
  assert.equal(live.modelTokens, 60);

  const second = await ask();
  assert.equal(second.status, 200);
  await second.text();
  assert.equal(live.modelTokens, 100);

  const third = await ask();
  assert.equal(third.status, 429);
  assert.deepEqual(await third.json(), { error: { message: "model token limit 100 reached; the owner can raise it" } });
});

test("bottleSsh rewrites key, known_hosts, and adds the guest ssh config", () => {
  assert.equal(
    bottleSsh("ssh -i <key> -o UserKnownHostsFile=<known_hosts> -p 2222 target@jump"),
    "ssh -F /run/speaker/ssh_config -i /run/speaker/ssh_key -o UserKnownHostsFile=/run/speaker/known_hosts -p 2222 target@jump",
  );
});
