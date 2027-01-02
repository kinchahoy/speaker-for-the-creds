# bottle

_AI-drafted_

Bottle runs Pi in disposable [microsandbox](https://github.com/superradcompany/microsandbox) VMs. The owner approves access in [Speaker](../speaker/README.md#security-model-and-design). Bottle enforces those grants on the host.

## Host setup

For a single computer, follow the [quickstart](../README.md#getting-started). To add a host to an existing Speaker installation, check [network access](../speaker/README.md#docker-deployment) first. The host needs hardware virtualization, Docker for image builds and 20 GiB free. On Linux, add the account to the `kvm` group and log in again. Run these commands as the account that will own the archives.

```sh
mise trust && mise install   # once, from the repository root
mise run init bottle
mise run init packs         # install the agent templates
```

`init bottle` checks the host, asks for Speaker’s URL and the model server, then writes `bottle/config.json` in the [install folder](../README.md#where-configuration-lives). Edit an existing config directly. For unattended setup, pass the server address and model ID.

```sh
mise run init bottle --yes --speaker-url http://192.168.1.10:3000 --model-endpoint 192.168.1.20:8080 --model my-model
```

Setup normally lists models at `/v1/models`. With `--yes`, pass `--model` when the server lists several. To configure a sleeping or offline model server, supply both `--model my-model` and `--context-window 65536` with the model's actual ID and context size. Setup then skips model discovery. Bottle still checks the server when an agent starts. The `--link` flag links `bottle` into `~/.local/bin`.

Bottle stores its host token and active runs in `state/`, archives in `output/`, Pi in `pi/`, VM disks in `microsandbox/` and logs in `bottle.log`. These paths are relative to `~/.bottle` (mode 700) or `$BOTTLE_HOME`. The Unix socket path limits `$BOTTLE_HOME/microsandbox` or its override `MSB_HOME` to 50 characters. Set `BOTTLE_CONFIG` to use another config file.

### config.json

| Key | Meaning |
| --- | --- |
| `bindHost` | Loopback, RFC1918 or Tailscale IPv4 for the control API. The API trusts any peer that can reach it, so keep it private. |
| `controlPort`, `guestPort`, `maxAgents`, `guestImage` | Bottle's two ports (distinct), concurrent agents (1 to 3), the guest image tag. |
| `speaker.url` | Speaker's address from this machine (bottle, not the VM, calls it): `http://127.0.0.1:<port>` when speaker runs here. |
| `speaker.proxyPort`, `speaker.sshPort` | Speaker's `PROXY_PORT` and `SSH_PORT`. `bottle register` learns and writes them. |
| `stateRoot`, `outputRoot` | Existing writable absolute directories. |
| `piRoot` | Existing absolute directory holding the Pi tree (`bottle build pi` writes it; see Guest image). bottle mounts it read-only at `/opt/pi` in every VM and reads `plugins.manifest` from it. |
| `agentSpace` | Optional folder holding each agent's persistent space; see Folders under Templates and grants. |
| `modelHost` | The name the VM reaches every model at (`model.internal`); the model door behind it serves each model source. |
| `plugins` | The optional parts this bottle runs, one block each; a plugin is on when its block is there. See Plugins. |
| `roles` | Optional names an agent can ask for instead of a model, each pointing at a model id or alias: `{ "local-best": "muse", "local-fast": "qwen435b" }`. To move every agent on a role to a new model, change its line and restart bottle. An agent that names a model directly keeps that model. |
| `agentsDir` | Folder of agent files, one `<id>.md` per launch template; default `<install folder>/agents`. See below. |
| `idleStopMinutes` | Default 10. A service started by `bottle run` stops after this many idle minutes. A starting or running agent, a schedule or a configured event listener keeps it up. |

### Plugins

The owner enables a host plugin by adding its block to `plugins` in `config.json`. A [pack](../README.md#plugins-and-packs) lists the plugins it needs. Pi extensions and MCP servers run inside the VM and appear in `catalog.json`.

| Plugin | Options | What it does |
| --- | --- | --- |
| `hosted-models` | `providers: [{ id, service, models, api, modelScoped }]` | Hosted models through speaker `http` resources; `api` is `openai-completions` (default) or `anthropic-messages`. `modelScoped: true` requests `{ resource, action: "write", model }` instead of `<service>.write`. An OpenRouter model may carry `openRouterRouting` (a preference Pi sends; not enforced). |
| `local-model` | `upstream`, `models`, optional `wake` | A model server on the owner's machines. `upstream` is a literal loopback, RFC1918 or Tailscale IPv4 `host:port` (or `localhost`). Before a launch on it, no `/v1/models` answer in 2 seconds fails the launch. `wake: { command, waitSeconds: 180 }` runs the command once for a server that sleeps (for example a Home Assistant webhook) and waits; it also runs when a call cannot reach the server. `apiKey` is sent as a bearer token to a server that demands one (Unsloth Studio, `llama-server --api-key`); it stays on the host, in `config.json`. Needs no grant. |
| `local-llama` | as `local-model` | A llama.cpp router-mode server (`llama-server --models-preset`). Lists its presets and switches the loaded one, unloading an idle model first, with `bottle model [name]` or when an agent launches on another one (`--force` if busy, `--json`); the Herdr mod shows it under Local servers. Before launch it asks the selected worker to tokenize one character. If the worker is still loading, Bottle waits up to `wake.waitSeconds` (120 seconds without wake) before failing the launch. |
| `home-assistant-events` | `resource`, `events` | [Wake an agent on a Home Assistant event](#home-assistant-events) through Speaker. |
| `herdr` | `{}` | A detached agent opens as a tab in the Herdr app (see Build and run). Needs `hc` on `PATH`. |
| `transcript-export` | `{}` | Pi's HTML transcript in the archive's `_control`. |

Each model needs an `id`. The display label defaults to that ID. Optional fields are `label`, a short `alias` unique across plugins, and `contextWindow` in tokens. Pi assumes 128k when the size is unknown. Use `local-model` for an OpenAI-compatible endpoint. Only `local-llama` manages llama.cpp presets. A role such as `local-best` lets agent files keep the same name when the owner changes providers.

**Adding a host plugin.** Define it in [src/plugins](src/plugins) and register it in [config.ts](src/config.ts). The registry determines the order. A plugin can provide any combination of these features.

- A **model source** lists models, configures Pi and routes calls. The [local provider helper](src/plugins/local-model.ts) shares authentication, health checks and startup. Context discovery and model switching are optional. A starting agent holds the same model lock as a running one.
- A **trigger** calls `wake` with an agent ID. The [built-in clock](src/standing.ts) follows each file's schedule. [Home Assistant](src/plugins/home-assistant-events.ts) also supplies the event name from the owner's mapping. Its `watch` helper requests a read grant once and closes the streams when access ends. Each trigger tells Bottle when to stay awake and how to stop.
- A **hook** runs at service start or stop, before or after launch or archival, or when the CLI detaches. A failing before hook stops the action. [plugin.ts](src/plugin.ts) lists the [hookable](https://github.com/unjs/hookable) callbacks.

## Build and run

```sh
mise run bottle build      # or `pull`: the prebuilt images from GHCR, much faster
mise run bottle register   # prints the approve link for speaker's /admin
mise run bottle serve      # optional, foreground; `bottle run` otherwise starts bottle on demand
mise run bottle down       # stop now; otherwise bottle stops 10 minutes after its last agent
```

`register` names the host after the machine (`--name` overrides). Registering again leaves the old entry until the new one is approved.

**`bottle` on PATH.** `init --link` links `~/.local/bin/bottle`; by hand, `ln -s "$PWD/bottle/src/cli.ts" ~/.local/bin/bottle` from the repository root. Outside the repository it needs a global Node (`mise use -g node@latest`). The Herdr mod needs it.

```sh
bottle run "Write a greeting to /output/greeting.txt"   # attaches to Pi; template defaults to builder
bottle run -d "…"                 # detached: prints the attach command and returns
bottle run -t sealed -m qwen      # no prompt: Pi opens and waits
bottle ls                         # live agents, then recent finished ones with archive folders
bottle attach [<id>]              # id, prefix or name; restarts Pi if it was quit
bottle stop [<id>]                # stop and archive
bottle templates [--json]         # templates, models, and whether the local server answers
bottle help run
```

The control API (`/api/state`, `/api/agents`, `/api/agents/<id>/close`) answers in speaker's error shape; there is no status page. VMs are named `bottle-<id>`, and startup removes ones a crash left behind.

Ctrl-\ (or closing the terminal) detaches and leaves Pi running; Ctrl-] leaves the VM terminal. [zmx](https://zmx.sh), running in the VM, holds Pi's terminal session. Attaching again, from anywhere, redraws the screen and refills the terminal's own scrollback (10,000 lines). Several terminals can be attached at once, and the one typing sets the size. `zmx history pi` in the VM prints it as text. `/quit` ends only Pi: `attach` restarts it on the same session, `stop` archives. A one-shot agent writes `/output/DONE` when complete. Errors exit 1 (runtime) or 2 (usage).

**Attended or unattended.** Attached `run` is attended; `run -d` or no terminal is unattended (`--attended` / `--unattended` override). An attended agent gets `ask_user_question`; an unattended one is told nobody is at the terminal.

**Agent states** in `bottle ls`: `starting`, `awaiting-grant` (a prompted agent on a hosted model waits for the model's service card), `idle`, `busy`, `reconfiguring` (Pi restarting with new MCP servers or extensions), `pi-down` (a restart failed; `stop` still exports), `start-failed` (Pi never started), `closing`, `done` (Pi wrote `/output/DONE`); finished agents show `archived` or `failed-archive` (work folder kept).

**Across reboots**, a systemd user unit:

```ini
# ~/.config/systemd/user/bottle.service
[Unit]
Description=bottle
After=network-online.target

[Service]
ExecStart=/usr/bin/mise -C <repo> run bottle serve
Restart=on-failure

[Install]
WantedBy=default.target
```

Then `systemctl --user enable --now bottle` and `loginctl enable-linger $USER`; logs with `journalctl --user -u bottle -f`.

**In the Herdr app.** With the `herdr` plugin on, a detached agent opens as a tab in a **bottle** space (`hc run --bg --no-parent --name pi-<id> … -- bottle attach <id>`) that closes with the agent. Herdr names a new space after its first terminal's folder, so rename it "bottle" once. If Herdr runs on another machine (such as WSL seen from Windows), name it (`hc machine ls`) in the speaker mod's Settings. For the + menu, add to `~/.config/herdr-app/programs.json`:

```json
{ "programs": { "bottle": { "name": "Pi (sandbox)", "run": ["bottle", "run"] } } }
```

## Templates and grants

Each launch template is an agent file, `<id>.md` in `agentsDir` (`mise run init packs` copies them from the packs). Its YAML frontmatter holds `label`, `limits`, `want`, `duration`, optional `model` (role, id or alias); the id is the filename. The body is the default prompt: `bottle run -t <id>` with no prompt argument uses it. Optional fields for standing agents (agents that run on a schedule), checked at startup: `schedule` (5-field cron), `mode` (`fresh` or `resume`), `compactAt` (tokens), `until` (date). `bottle templates` re-reads the files each time; a bad file stops bottle at startup, naming it. `want` lists items (`site:pypi.org`, `ext:<id>`, `notes.read`, `<share>.read`, `group:<name>`, or structured JSON grants such as `{ "resource": "gitlab", "action": "write", "project": "myorg/app" }` from speaker's config); with `label` and `duration` it becomes the agent's first request, one card. `limits` sets CPU, memory, disk, `maxRuntimeHours` (the deadline), optional `maxModelRequests`, and optional `maxModelTokens`. Calls past either of these two caps get a 429. `workGiB` only checks for free space at launch, so enforce disk quotas on the host filesystem.

| Shipped template | Adds |
| --- | --- |
| `sealed` | The agent space, nothing else. No network. |
| `builder` | Plus groups `developer` (package registries, GitHub downloads, Context7) and `research`. Up to 72 hours, 1500 model requests. |
| `trusted` | Plus `parallel-search.read`. |
| `life`, `brief` | Examples of standing agents: a `schedule` and a prompt body. |

Each of the first three is a superset of the one before. Writes (`.write`, `.run`, write tokens) are in no template; the agent asks mid-run. `bottle run` defaults to `builder`. Model: `-m`, then the template's `model`, then the first model in module order (see Plugins: hosted models before local ones; `init` sets each template's `model` to the local model it was given).

**Folders.** Every folder besides the agent space is a speaker `folder` resource: speaker holds the credentials for it and bottle holds none. `bottle run -f <share>[:rw]` (repeatable; Extra folders in the Herdr mod) adds `<share>.read` (or `<share>.write`) to the launch card, and a template asks for one with `<share>.read` / `<share>.write` (or a structured grant with `subpath` / `exclude`) in `want`. Once granted, bottle (not Pi) mounts it over `sshfs` through speaker's jump server: read-only at `/input/<share>` (with `-o ro` as a second guard), `.write` at `/space/<share>`, unmounted when the grant ends. Speaker enforces any approved `subpath` and `exclude` globs on every SFTP operation; every file operation is audited. Folders and SSH targets are defined in speaker's Setup ([SSH and folders](../speaker/README.md#ssh-and-folders-ssh-folder)). **Agent space.** With `agentSpace` set (the example: `~/agent-space`), every agent gets `<agentSpace>/<agent name, slugged>` (made at launch) read-write at `/space/current`, and the whole `agentSpace` read-only at `/input/archived-ignore`; its briefing says to keep its work and state in `current` and to read `archived-ignore` only when clearly needed. The folder follows the launch name (`--name`, else the template id), so relaunching an agent by the same name gives it its state back. Every agent can read every other agent's folder.

**Extensions without sites** in `want` (`ext:<id>` entries whose catalog entry lists no sites) load at launch without a card, since the owner wrote the template and started it; they last the whole run and are not revocable grants. Everything else, including a hosted model's resource, goes to speaker. Always loaded (`/opt/pi/extensions`): pi-loop-police, pi-token-speed, proper-base, pi-subagents (2 children, same VM and policy).

**How grants arrive.** Snapshots from speaker replace the live grants. Sites, `http` `proxyHosts`, and folders apply at once; an `mcp:` or `ext:` grant applies when Pi restarts at its next idle point on the same session (the launch prompt is not replayed), and one message then names new tools, expected tools that did not load, and removals. So a one-shot unattended agent may run its first turn without those tools; approve unattended launches promptly. After a restart bottle waits up to 60 seconds for Pi to load; if Pi does not stay up the agent goes to `pi-down` with the tail of `/run/pi.err`. After 30 seconds without hearing from speaker, bottle drops all its agents' grants until it reconnects.

**Asking without waiting.** `request_capability` files a request and answers at once ("Filed as request <id>." or the decision). A guest loop reads speaker's catalog every 5 s and sends one `[speaker]` message for each change to the agent's access: a decision (including the template's launch request) once in force, a grant the owner gives in `/admin`, a revoke or an expiry, followed by what the agent now holds. What it last told the agent survives Pi restarts. The briefing ends with what the agent holds, what waits for the owner, the notes of each held service and a one-line-per-item list of what it can ask for, so the agent can ask for everything in one call on its first turn.

**Tool declarations.** Every declared tool's definition is sent with every model call, so large ones are declared later or shortened: `subagent` and the web tools are declared once the agent calls their packages' own loaders (`subagents_enable`, `web_enable`), and long tool descriptions are declared as one line with the original in `/work/.tools/<name>.md`. Tools an `ext:` grant brings mid-session are declared at once.

`✧` **Standing agents.** An agent file with `schedule` runs on its own, unattended, under the file's id. `mode` is `fresh` (default: a new Pi session each run) or `resume` (Pi's session lives in the agent space, at `/space/current/.pi/session.jsonl`, so each run continues the same conversation; this needs `agentSpace`). `compactAt` is a token count: Pi compacts its context past it (the model needs a `contextWindow` in the bottle config; `bottle run --compact-at <n>` sets it for one run). `until` is the last day the file runs. Once a minute bottle re-reads the files and starts each one whose cron matches; a run still going is not doubled up, and a missed minute is not made up. The file's body goes into Pi's system prompt (so compaction never drops it), and the first message of each run says which run it is and how the last three went, from the archive. All runs of one file share one speaker identity (`<stateRoot>/standing.json`, private), so what the owner approved once carries over. A live agent can ask for this itself: a `schedule` grant (`{"resource":"schedule","action":"run","cron":["0","*/3","*","*","*"],"mode":"fresh"}`). When the owner approves, bottle writes `<agentsDir>/<agent-name>.md` from the agent's template and original launch prompt (refused if the agent had no launch prompt or that file exists), keeps the agent's speaker identity, and the current run ends as usual. When Speaker confirms the grant has ended, Bottle deletes the schedule file it created. If Speaker is unreachable for 30 seconds, Bottle suspends access but keeps the schedule file. A bottle started by `bottle run` never idles out while any agent file has a `schedule`. Two live agents cannot share a name (they would share `/space/current`).

**Scheduled run alerts.** Bottle tells Speaker when a scheduled run fails to start, ends without a regular `/output/DONE` file or fails to archive. The owner can [turn on Web Push](../speaker/README.md#alerts-on-this-device) to receive these alerts. Check `bottle ls` and the run's `_control/` folder for details. For a failure before the VM starts, check the Bottle service log.

An agent can write `DONE` even when its answer is wrong. Bottle checks completion only. Missed schedule times, overlapping runs that Bottle skips and outages of the host connection produce no alert.

### Home Assistant events

Suppose a new task arrives in an inbox. A Home Assistant automation can fire a custom event named `inbox_ready`. Bottle starts the owner's `life.md` immediately. Life reads the inbox through its own grants. The event carries no instructions into the VM.

**1. Restrict the stream in Speaker.** Add an HTTP resource named `ha-events` in **Setup**. Replace the example URL and set `credential` to the existing Home Assistant credential ID. Home Assistant [requires an administrator for this stream](https://github.com/home-assistant/core/blob/dev/homeassistant/components/api/__init__.py). The token stays in Speaker. The policy below allows only the named event, even for an unscoped read grant.

```json
{
  "kind": "http",
  "title": "Home Assistant inbox events",
  "baseUrl": "https://homeassistant.example.com/api",
  "auth": { "type": "bearer" },
  "credential": "homeassistant",
  "readPolicy": "ask",
  "writePolicy": "never",
  "policy": ["GET /stream", "query.restrict=inbox_ready"]
}
```

**2. Map the event in Bottle.** Add this entry inside `plugins` in Bottle's config and restart Bottle. The value `life` names an existing owner-written agent file. It can also have a schedule.

```json
{
  "home-assistant-events": {
    "resource": "ha-events",
    "events": { "inbox_ready": "life" }
  }
}
```

**3. Approve the host request** for `ha-events.read` in Speaker. Bottle opens an outbound stream through Speaker for each mapped event. No inbound port is needed. Revoking the host's read grant stops listening. Restart Bottle to request access again.

**4. Choose the trigger in Home Assistant.** In the automation's actions, fire `inbox_ready` without event data. Match only the intended change. A trigger that also matches the agent's own writes could run it repeatedly. Avoid subscribing directly to broad events such as `state_changed`.

Run `bottle ls` to check the result. An event uses the usual standing identity, run limits, grants, session mode and `until` date. Bottle ignores events while that agent is starting or running. It reconnects if the stream drops. Missed events are not replayed, so keep a schedule for time-sensitive checks.

### catalog.json

`bottle/catalog.json` lists `mcps` and `extensions` the guest image provides, so it must match the image built from `guest/`. bottle sends it to speaker on every connection, and agents see it in `GET /_speaker/catalog`.

- **`mcp:<id>`:** an in-VM stdio server: `transport: "stdio"`, absolute `command`, `args`, `tools` and `write`. Granting adds it to Pi's `mcp.json` at the next restart. The shipped catalog has none. Remote MCP servers are speaker services, not catalog entries.
- **`ext:<id>`:** `guestPath` (`/opt/pi/plugins/<name>`), the `tools` to declare (Pi's `--tools` is an allowlist, so unlisted tools stay hidden), `sites` it contacts (added to the same card and ended with the extension), optional `note` and `files` (`{ "<name>.json": {…} }` written to `~/.pi/agent/` in the guest; it cannot replace Pi's own files).
- At startup bottle checks every `guestPath` against the Pi tree's `<piRoot>/plugins.manifest` and stops naming a wrong one.

**Adding an extension:** pin the npm package in `guest/pi-package.json` (packages declaring a `pi` extension are linked into `/opt/pi/plugins/<name>`, except `ALWAYS_ON` ones in the Dockerfile, which go to `/opt/pi/extensions`), run `bottle build pi`, add the entry to `catalog.json`, then reload with `pkill -HUP -f "bottle/src/server.ts"`. A bad catalog is refused and the old one stays; running agents keep theirs.

### Guest image

`guest/Dockerfile` has two targets. The default builds a Debian slim system image in four layers: apt packages; mise with Node and uv; Playwright's Chromium (also used by agent-browser); the other tools plus uv's CPython. Every tool comes from [`guest/locally-available-tools.md`](guest/locally-available-tools.md), one line per command with its source and purpose; the build fails if a named command is missing, and a stripped copy (without build tags, package-only lines, or the plumbing section) ships at `/opt/locally-available-tools.md` for Pi to read. To add a tool, add a line there. Python is uv only; agent-browser runs Chromium with `--no-sandbox` (the VM is the sandbox) and the system certificate bundle.

The `pi` target is only the Pi tree: Pi and its extensions in one pnpm project (`guest/pi-package.json`), plus `plugins.manifest`. bottle mounts `piRoot` read-only at `/opt/pi` in every VM, and `/usr/local/bin/pi` links into it; Pi's own state stays in `~/.pi`. A Pi or extension update is `bottle build pi` (no 4 GB `msb load`), then restart agents; `bottle build guest` rebuilds the system image alone, `bottle build` both.

`bottle build` uses `docker buildx` for the host architecture (`PI_GUEST_PLATFORMS=linux/amd64,linux/arm64` for both system images), then loads the image into microsandbox; it needs internet and about 10 GiB, and the first build takes over 10 minutes. Any OCI image with Node, git, curl, `socat`, `sshfs`, `zmx`, `openssh-client` and `ca-certificates` works as `guestImage`: `docker save <image> | msb load --tag <guestImage>`. `bottle pull` fetches the prebuilt images from GHCR; bottle itself never pulls on its own.

**In a container.** If you run bottle in a container of your own (none ships here), it needs no Docker: build the `pi` target as an image (`docker build --target pi -t bottle-pi guest`) and mount it into the bottle service with a compose `type: image` volume (`source: bottle-pi`, `target: /srv/bottle/pi`, read-only), then set `piRoot` to that target. The root-owned, world-readable tree is enough, since bottle only reads it. A Pi update is then a new `bottle-pi` image and a container restart; the system image is loaded into microsandbox only when it changes.

## Models

Any program in the VM can call `http://model.internal` (or the configured `modelHost`). Bottle adds the local server’s API key on the host. For both `local-model` and `local-llama`, guests can use only `/v1/chat/completions`, `/v1/completions`, `/v1/responses`, `/v1/embeddings` and `/v1/models`. The host can still load and unload models and check which slots are busy.

A hosted provider is a speaker `http` resource (presets `openrouter`, `anthropic`, `openai`): add it and enter its key once in speaker's Setup, set the `hosted-models` provider's `service` to its resource id and launch with `-m <id>/<model>`. The agent's first request asks for `<service>.write` (or `{ "resource": "<service>", "action": "write", "model": "<model>" }` when `modelScoped: true` is set on the provider, paired with a `model` scope on the speaker resource). The grant is bottle's, so the agent's access list leaves it out. A prompted agent waits until Speaker confirms that a live grant covers the chosen model, then starts Pi. Pi's key in `models.json` is a dummy; the model door sends the call to `$SPEAKER_URL/<service>/…` with the agent's token, and speaker adds the real key and audits.

## The VM and its doors

Each agent runs in a microsandbox VM (built on libkrun; Linux needs only `/dev/kvm`). It was the one option found that provides all of the following from one Node library on Linux and macOS: a guest with no network device, routes from vsock (the VM-to-host socket) to unix sockets, terminal exec and resource limits.

The guest can reach the outside only through its "doors": host unix sockets on vsock ports, which `socat` exposes in the guest as localhost ports. Each socket is in a private folder under `$XDG_RUNTIME_DIR`.

- **Egress proxy** (`HTTP_PROXY`, `HTTPS_PROXY`): one per agent, deciding each request from the live grants. A host listed in an active `http` grant's `proxyHosts` goes through speaker's proxy as the agent: bottle holds the token, the guest only a placeholder, and the guest trusts speaker's certificate (fetched at launch; a locked speaker fails the launch). An allowed `site:` goes direct (public IPv4 only); unauthenticated requests without a speaker placeholder to a host that is also covered by `site:` pass through speaker's proxy under the `site:` grant. bottle never terminates TLS and never sees a credential. If speaker's proxy is unreachable, bottle refuses the request and does not send it directly. Anything else gets a 403.
- **Model door** logs calls in `model-calls.jsonl` and checks `maxModelRequests` and `maxModelTokens` before each call. Token totals depend on usage reported by the provider. Concurrent calls can exceed the token limit before their replies arrive.
- **Speaker door** (`SPEAKER_URL`) adds the agent’s token to calls to Speaker’s agent API. Bottle reserves hosted model services for the model door and excludes them from the guest’s credential proxy.
- **Control channel** for Pi's status reports, and a raw door to speaker's SSH jump server (`ProxyCommand socat - VSOCK-CONNECT:2:<port>`) used by `folder` mounts and `ssh` (`.run`) grants, with a throwaway ed25519 key per agent, root-only in the guest.

## Archive

The guest runs Pi as root. It mounts read-only shares under `/input`, writable shares under `/space` and the host’s read-only configuration at `/etc/bottle`. Files in `/work` are temporary.

The agent saves files for the owner in `/output`. Bottle keeps them under `artifacts/` in a folder named for the run, such as `<outputRoot>/2026-12-01_0827--morning-brief--0b810357`. The owner deletes archives by hand.

When a run ends, Bottle stops Pi, exports the HTML transcript if enabled, then shuts down the VM before reading guest files. Bottle hashes regular files in `artifacts/` and records links without following them. It reads up to 4 KiB from a regular `/output/DONE` file to get the first line of the summary.

The archive’s `_control/` folder contains the run summary (`agent.json`), grant and policy events, the file hashes (`manifest.json`) and the model log (`model-calls.jsonl`). Each model log entry includes up to 8 MiB of the request and 32 MiB of the reply. Bottle checks the Pi session and HTML transcript separately. It skips any file larger than 256 MiB, any symbolic link and any other non-regular file. Check `policy-events.jsonl` for skipped copies.

After a successful archive, Bottle removes the temporary work folder. If archiving fails, it keeps that folder for the owner. On SIGINT or SIGTERM, Bottle archives open agents before exiting. In a container, `BOTTLE_HOST_OUTPUT` tells Herdr where to open the archive on the host.

## Security boundary

Trusted: the host, bottle, the sandbox runtime, the image, and every peer that can reach the control API. The API has no login, so restrict access to it with host networking. Not trusted: the guest, model decisions, downloaded code, files, remote tool output.

- bottle enforces expiry, revocation, network access and folder permissions independently of Pi. The egress proxy is a high-value host process; a guest client that ignores the proxy settings gets no network.
- Every approved destination can receive anything the guest can read. Placeholders protect credential values, not misuse of granted authority. If an attacker took over bottle, they could use a credential through speaker only while the grant is active, and only on its `proxyHosts` and allowed routes. Every use would be logged, and they could not copy the credential.
- Stdio MCP servers and extensions run in the VM with access to guest data: never put raw secrets in their command, args or config files.
- Request and token caps (`maxModelRequests`, `maxModelTokens`) do not bound GPU load or one generation's length past the cap check. Review artifacts before running them; archives may hold private content.

## Troubleshooting

`mise run check` and `mise run test` cover configuration, network policy, templates, the speaker channel and the secret route against a real speaker proxy; they do not boot a guest. bottle runs on macOS, where folder mounts (FUSE in the guest) are not yet verified. Not verified anywhere: many concurrent VMs, terminal resize.

| Symptom | Cause |
| --- | --- |
| Startup stops on microsandbox storage | The folder or a parent is group- or world-writable (sticky ones like `/tmp` are fine); `chmod` the named directory |
| `speaker.token is missing` | Register the host first |
| Guest request returns 403 | Not granted, expired or revoked; the agent asks for the capability |
| Launch fails: "speaker's proxy certificate is unavailable" | Speaker is locked |
| bottle shows speaker as not connected after a speaker restart | Speaker is locked; sign in at `/admin` (host approvals survive restarts) |
