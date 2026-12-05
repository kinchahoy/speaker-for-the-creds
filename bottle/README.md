# bottle

_AI-drafted_

bottle runs the Pi coding agent in disposable [microsandbox](https://github.com/superradcompany/microsandbox) micro-VMs with no network card. Speaker approves access; bottle applies each grant inside the VM. What the project is for and where every setting lives are in the [top-level README](../README.md); the grant model is in [speaker's security model](../speaker/README.md#security-model-and-design).

## Host setup

_AI-drafted_

Needs hardware virtualization, Docker (image builds) and 20 GiB free. Linux: add the account to the `kvm` group and log in again. Run bottle as the account that holds its config and archives.

```sh
mise trust && mise install   # once, from the repository root
mise run init bottle
```

`init` is for the first time only. It checks the host, asks for speaker's URL and the model server (`host:port`, then the model), writes `~/.bottle/config.json` from `config.example.json` and prints the next steps: `build`, `register`, approving the host card in speaker's `/admin`, then `run`. If `config.json` exists, init stops: edit it (ports and the image tag live there), or delete it to start over. If speaker is on another machine, run `mise run init speaker` there first. For scripts:

```sh
mise run init bottle --yes --speaker-url http://192.168.1.10:3000 --model-endpoint 192.168.1.20:8080 --model my-model
```

Other flags: `--model` (needed under `--yes` when the server lists several) and `--link` (links `bottle` into `~/.local/bin`); `--help` lists them.

Everything bottle keeps is in `~/.bottle` (mode 700), or `$BOTTLE_HOME` (at most 60 characters: microsandbox keeps unix sockets under it): `config.json`; `state/` (`speaker.token`, this host's login, and running agents' work folders); `output/` (one archive per finished agent); `pi/` (the Pi tree, below); `microsandbox/` (guest image, VM disks; `MSB_HOME` moves these roughly 20 GiB); `bottle.log`. `BOTTLE_CONFIG` selects another config file. The repository holds only code, `catalog.json` and the guest image recipe.

### config.json

| Key | Meaning |
| --- | --- |
| `bindHost` | Loopback, RFC1918 or Tailscale IPv4 for the control API. It trusts any peer that reaches it: keep it private. |
| `speaker.url` | Speaker's address as the VM reaches it; on one machine use the LAN address, not `127.0.0.1`. |
| `speaker.proxyPort`, `speaker.sshPort` | Speaker's `PROXY_PORT` and `SSH_PORT`. `bottle register` learns and writes them. |
| `stateRoot`, `outputRoot` | Existing writable absolute directories. |
| `piRoot` | Existing absolute directory holding the Pi tree (`bottle build pi` writes it; see Guest image). bottle mounts it read-only at `/opt/pi` in every VM and reads `plugins.manifest` from it. |
| `modelHost` | The name the VM reaches every model at (`model.internal`); the model door behind it serves each model source. |
| `modules` | The optional parts this bottle runs, one block each, in hook order; a module is on when its block is there. See Modules. |
| `templates` | Launch templates; see below. |

### Modules

Each module is one file in `src/modules/`. It can add a model source (the models it offers, Pi's provider entry, where the model door sends its calls, the speaker grant a model needs) and hook lifecycle points: `service:start|stop`, `agent:launch:before|after`, `agent:archive:before|after` and, in the CLI, `client:detached`. A `before` hook that throws stops the action. Hooks run through [hookable](https://github.com/unjs/hookable).

| Module | Options | What it does |
| --- | --- | --- |
| `hosted-models` | `providers: [{ id, service, models, api }]` | Hosted models through speaker services; `api` is `openai-completions` (default) or `anthropic-messages`. An OpenRouter model may carry `openRouterRouting` (a preference Pi sends; not enforced). |
| `local-model` | `upstream`, `models`, optional `wake` | A model server on the owner's machines. `upstream` is a literal loopback, RFC1918 or Tailscale IPv4 `host:port` (or `localhost`). Before a launch on it, no `/v1/models` answer in 2 seconds fails the launch. `wake: { command, waitSeconds: 180 }` runs the command once for a server that sleeps (for example a Home Assistant webhook) and waits; it also runs when a call cannot reach the server. Needs no grant. |
| `transcript-export` | `{}` | Pi's HTML transcript in the archive's `_control`. |
| `herdr` | `{}` | A detached agent opens as a tab in the Herdr app (see Build and run). Needs `hc` on `PATH`. |

A model entry has `id`, `label`, an optional `alias` (lowercase letters, digits, dashes, unique across modules) and an optional `contextWindow` when the real window differs from Pi's 128k default.

## Build and run

_AI-drafted_

`init` prints these as its next steps:

```sh
mise run bottle build
mise run bottle register   # prints the approve link
mise run bottle serve      # foreground; `bottle run` otherwise starts bottle on demand,
                           # stopping it 10 minutes after its last agent
```

`register` names the host after the machine (`--name` overrides). Registering again leaves the old entry until the new one is approved.

**`bottle` on PATH.** `init --link` links `~/.local/bin/bottle`; by hand, `ln -s "$PWD/bottle/src/cli.ts" ~/.local/bin/bottle` from the repository root. Outside the repository it needs a global Node (`mise use -g node@latest`). The Herdr mod needs it.

```sh
bottle run "Write a greeting to /output/greeting.txt"   # attaches to Pi; template defaults to builder
bottle run -d "…"                 # detached: prints the attach command and returns
bottle run -t sealed -m qwen      # no prompt: Pi opens and waits
bottle ls                         # live agents, then recent finished ones with archive folders
bottle attach [<id>]              # id, prefix or name; restarts Pi if it was quit
bottle stop [<id>]
bottle help run
```

The control API (`/api/state`, `/api/agents`, `/api/agents/<id>/close`) answers in speaker's error shape; there is no status page. VMs are named `bottle-<id>`, and startup removes ones a crash left behind.

Ctrl-\ (or closing the terminal) detaches and leaves Pi running; Ctrl-] leaves the VM terminal. Pi's terminal is held by [zmx](https://zmx.sh) in the VM: attaching again, from anywhere, redraws the screen and refills the terminal's own scrollback (10,000 lines), and several terminals can be attached at once (the one typing sets the size). `zmx history pi` in the VM prints it as text. `/quit` ends only Pi: `attach` restarts it on the same session, `stop` archives. A one-shot agent writes `/output/DONE` when complete. Errors exit 1 (runtime) or 2 (usage).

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

**In the Herdr app.** With the `herdr` module on, a detached agent opens as a tab in a **bottle** space (`hc run --bg --no-parent --name pi-<id> … -- bottle attach <id>`) that closes with the agent. Herdr names a new space after its first terminal's folder, so rename it "bottle" once. If Herdr runs on another machine (such as WSL seen from Windows), name it (`hc machine ls`) in the speaker mod's Settings. For the + menu, add to `~/.config/herdr-app/programs.json`:

```json
{ "programs": { "bottle": { "name": "Pi (sandbox)", "run": ["bottle", "run"] } } }
```

## Templates and grants

_AI-drafted_

`templates` in `config.json` is an array: `id`, `label`, `limits`, `want`, `duration`, optional `model` (id or alias). `want` lists items (`site:pypi.org`, `ext:pi-cc-loop`, `notes.read`, `folder:<share>`, `group:<name>` from speaker's config); with `label` and `duration` it becomes the agent's first request, one card. `limits` sets CPU, memory, disk, `maxRuntimeHours` (the deadline) and optional `maxModelRequests` (429 past it). `workGiB` is only a launch-time free-space check; enforce quotas on the host filesystem.

| Shipped template | Adds |
| --- | --- |
| `sealed` | The agent space, `pi-cc-monitor`, `pi-cc-loop`. No network. |
| `builder` | Plus groups `developer` (package registries, GitHub downloads, Context7) and `research`. Up to 72 hours, 1500 model requests. |
| `trusted` | Plus `parallel-search.read`. |
| `cron` | The agent space, loop extensions and `research`, asked for 30 days. Up to 168 hours, 3000 model requests. |

Each of the first three is a superset of the one before. Writes (`.full`, `ssh:`, write tokens) are in no template; the agent asks mid-run. `bottle run` defaults to `builder`. Model: `-m`, then the template's `model`, then the first configured. `bottle templates [--json]` lists templates and models and whether the local server answers, without a running bottle.

**Folders.** Every folder besides the agent space is a speaker share: speaker holds the access, bottle none. `bottle run -f <share>[:rw]` (repeatable; Extra folders in the Herdr mod) adds `folder:<share>` to the launch card, and a template asks for one with `folder:<share>` in `want`. Once granted, bottle mounts it over `sshfs` through speaker's jump server: read-only at `/input/<share>`, `:rw` at `/space/<share>`; it is revocable and every file operation is audited. Shares are defined in speaker's Setup (see speaker's README). **Agent space.** With `agentSpace` set (the example: `~/agent-space`), every agent gets `<agentSpace>/<agent name, slugged>` (made at launch) read-write at `/space/current`, and the whole `agentSpace` read-only at `/input/archived-ignore`; its briefing says to keep its work and state in `current` and to read `archived-ignore` only when clearly needed. The folder follows the launch name (`--name`, else the template id), so relaunching an agent by the same name gives it its state back. Every agent can read every other agent's folder.

**Later launches.** A launch request names its template, so its card can also approve that host's next 10 launches of the same template, items and duration (every item ticked). Each use is audited; speaker lists the remaining count under Hosts, where the owner revokes it.

**Extensions without sites** in `want` (such as `pi-cc-monitor`, `pi-cc-loop`) load at launch without a card, since the owner wrote the template and started it; they last the whole run and are not revocable grants. Everything else, including a hosted model's service, goes to speaker. Always loaded (`/opt/pi/extensions`): pi-loop-police, pi-token-speed, proper-base, pi-subagents (2 children, same VM and policy).

**How grants arrive.** Snapshots from speaker replace the live grants. Sites, secrets and folders apply at once; an `mcp:` or `ext:` grant applies when Pi restarts at its next idle point on the same session (the launch prompt is not replayed), and one message then names new tools, expected tools that did not load, and removals. So a one-shot unattended agent may run its first turn without them: approve unattended launches promptly. After a restart bottle waits up to 60 seconds for Pi to load; if Pi does not stay up the agent goes to `pi-down` with the tail of `/run/pi.err`. Silent from speaker for 30 seconds, bottle drops all its agents' grants until reconnected.

**Asking without waiting.** `request_capability` files a request and answers at once ("Filed as request <id>." or the decision). A guest loop reads speaker's catalog every 5 s and sends one `[speaker]` message for each change to the agent's access: a decision (including the template's launch request) once in force, a grant the owner gives in `/admin`, a revoke or an expiry, followed by what the agent now holds. What it last told the agent survives Pi restarts. The briefing ends with what the agent holds, what waits for the owner, the notes of each held service and a one-line-per-item list of what it can ask for, so the agent can ask for everything in one call on its first turn.

**Tool declarations.** Every declared tool goes with every model call, so heavy ones start small: `subagent` and the web tools are declared once the agent calls their packages' own loaders (`subagents_enable`, `web_enable`), and long descriptions (`Monitor`, the cron tools) are declared as one line with the original in `/work/.tools/<name>.md`. Tools an `ext:` grant brings mid-session are declared at once.

**Loops.** With `pi-cc-loop` and `pi-cc-monitor`, Pi wakes itself (`/loop`, cron jobs, `schedule_wakeup`, `Monitor`). Each scheduled wake starts from a fresh context: the model gets the session's opening (briefing, owner prompt), the current access list and the wake, not earlier wakes (the session file keeps them). Jobs run at most 0.2% of their period late (under 3 minutes for a daily job). bottle never archives for idleness; `/output/DONE` or the deadline ends the run. Example: `bottle run -d -t cron "Every weekday at 9:00, summarize new arXiv papers on X into /space/current/digest.md"`. Keep anything later runs need in the agent space.

### catalog.json

`bottle/catalog.json` lists `mcps` and `extensions` the guest image provides, so it must match the image built from `guest/`. bottle sends it to speaker on every connection, and agents see it in `GET /_speaker/catalog`.

- **`mcp:<id>`:** an in-VM stdio server: `transport: "stdio"`, absolute `command`, `args`, `tools` and `write`. Granting adds it to Pi's `mcp.json` at the next restart. The shipped catalog has none. Remote MCP servers are speaker services, not catalog entries.
- **`ext:<id>`:** `guestPath` (`/opt/pi/plugins/<name>`), the `tools` to declare (Pi's `--tools` is an allowlist, so unlisted tools stay hidden), `sites` it contacts (added to the same card and ended with the extension), optional `note` and `files` (`{ "<name>.json": {…} }` written to `~/.pi/agent/` in the guest; it cannot replace Pi's own files).
- At startup bottle checks every `guestPath` against the Pi tree's `<piRoot>/plugins.manifest` and stops naming a wrong one.

**Adding an extension:** pin the npm package in `guest/pi-package.json` (packages declaring a `pi` extension are linked into `/opt/pi/plugins/<name>`, except `ALWAYS_ON` ones in the Dockerfile, which go to `/opt/pi/extensions`), run `bottle build pi`, add the entry to `catalog.json`, then reload with `pkill -HUP -f "bottle/src/server.ts"`. A bad catalog is refused and the old one stays; running agents keep theirs.

### Guest image

`guest/Dockerfile` has two targets. The default builds a Debian slim system image in four layers: apt packages; mise with Node and uv; Playwright's Chromium (also used by agent-browser); the other tools plus uv's CPython. Every tool comes from [`guest/locally-available-tools.md`](guest/locally-available-tools.md), one line per command with its source and purpose; the build fails if a named command is missing, and the file ships in the image for Pi to read. To add a tool, add a line there. Python is uv only; agent-browser runs Chromium with `--no-sandbox` (the VM is the sandbox) and the system certificate bundle.

The `pi` target is only the Pi tree: Pi and its extensions in one pnpm project (`guest/pi-package.json`), plus `plugins.manifest`. It is not in the system image: bottle mounts `piRoot` read-only at `/opt/pi` in every VM (owned by root there), and `/usr/local/bin/pi` links into it. A Pi or extension update is therefore `bottle build pi` (a Docker build and a folder swap, no 4 GB `msb load`), then restart agents; `bottle build guest` rebuilds the system image alone, `bottle build` both. Pi's own state lives in `~/.pi` in the guest, not under `/opt/pi`, and nothing in bottle writes there, so the read-only mount takes nothing from agents; only an agent that tried to edit the installed Pi tree itself would now fail.

`bottle build` uses `docker buildx` for the host architecture (`PI_GUEST_PLATFORMS=linux/amd64,linux/arm64` for both system images), then loads the image into microsandbox; it needs internet and about 10 GiB, and the first build takes over 10 minutes. Any OCI image with Node, git, curl, `socat`, `sshfs`, `zmx`, `openssh-client` and `ca-certificates` works as `guestImage`: `docker save <image> | msb load --tag <guestImage>`. bottle never pulls.

**In a container.** The hardened bottle container needs no Docker: build the `pi` target as an image (`docker build --target pi -t bottle-pi guest`) and mount it into the bottle service with a compose `type: image` volume (`source: bottle-pi`, `target: /srv/bottle/pi`, read-only), then set `piRoot` to that target. The tree is root-owned and world-readable, which is all bottle needs from it (uid 1000 only reads it and passes the path to microsandbox). A Pi update is then a new `bottle-pi` image and a container restart; the system image is loaded into microsandbox only when it changes.

## Future options

_AI-drafted_

**Full split of the guest.** Move uv and Python (1.1 GB), Chromium (0.7 GB), the mise tools (0.6 GB) and Pi into separate read-only mounts, leaving a base of about 1.3 GB (Chromium's apt libraries stay in it). Updates get much faster. The cost: agents could no longer `uv pip install` into the default venv, `mise use -g` or `npm -g`, unless a writable overlay is added over those mounts.

**A low-security bottle.** Next to today's high-security one (a micro-VM per agent), run agents in containers (Docker or Podman, optionally gVisor; or LXC/Incus). Gains: ordinary Docker images and layers (no `msb load`) and a lighter agent. Costs: bottle needs the Docker socket or a privileged helper, which is host-root-equivalent; agents share the host kernel (gVisor adds a user-space kernel, but does not exist on macOS); the no-NIC, proxy-only egress design must be kept with `--network none` and bind-mounted sockets. Not planned now.

## Models

_AI-drafted_

The VM reaches models only at `http://model.internal`. Local models are forwarded to the `local-model` upstream. A hosted provider is a speaker service (starters `openrouter`, `anthropic`, `openai`): enter its key once in speaker's Setup, set the `hosted-models` provider's `service` to its id and launch with `-m <id>/<model>`. The agent's first request then includes `<service>.full[POST /chat/completions body.model=<model>]` (`/v1/messages` for Anthropic): the model's calls only, not the provider's whole API. The grant is bottle's, so the agent's access list leaves it out. A prompted agent waits for that card before Pi starts. Pi's key in `models.json` is a dummy; the model door sends the call to `$SPEAKER_URL/<service>/…` with the agent's token, and speaker adds the real key and audits.

## The VM and its doors

_AI-drafted_

Each agent runs in a microsandbox VM (libkrun; Linux needs only `/dev/kvm`). microsandbox was chosen over Gondolin, Firecracker and smolvm as the only option offering, from one Node library on Linux and macOS, a guest with no network device, vsock-to-unix-socket routes, terminal exec and resource limits.

The guest's only doors are host unix sockets on vsock ports, exposed by `socat` as localhost ports, each in a private folder under `$XDG_RUNTIME_DIR`:

- **Egress proxy** (`HTTP_PROXY`, `HTTPS_PROXY`): one per agent, deciding each request from the live grants. An allowed `site:` goes direct (public IPv4 only). A host bound to a granted `secret:` goes through speaker's proxy as the agent: bottle holds the token, the guest only a placeholder, and the guest trusts speaker's certificate (fetched at launch; a locked speaker fails the launch). bottle never terminates TLS and never sees a secret; if speaker's proxy is unreachable it refuses rather than sending directly. Anything else is 403.
- **Model door**: counts requests against `maxModelRequests` and logs each call to `model-calls.jsonl`.
- **Speaker door** (`SPEAKER_URL`): only speaker's agent-facing routes, with the agent's token added by bottle. It refuses the hosted providers' services, so every model call goes through the model door and is counted.
- **Control channel** for Pi's status reports, and a raw door to speaker's SSH jump server (`ProxyCommand socat - VSOCK-CONNECT:2:<port>`).
- **Folders:** bottle (not Pi) mounts a `folder:` grant over `sshfs` through speaker's jump server at `/input/<share>` (`:rw` at `/space/<share>`, `-o ro` as a second guard for read-only) and unmounts it when the grant ends. Each agent gets a throwaway ed25519 key, root-only in the guest. A grant exposes the whole share.

## Archive

_AI-drafted_

Mounts: `/input` read-only shares, `/space` read-write shares, `/work` scratch and the Pi session, `/output` kept artifacts, `/etc/bottle` trusted config. Pi runs as guest root. At close bottle stops Pi, exports the session and transcript, closes the VM, deletes the agent in speaker and removes the work tree. An archive holds `artifacts/` and `_control/` (`agent.json`, grant and policy events, a hashed `manifest.json`, `pi-session.jsonl`, `transcript.html`, `model-calls.jsonl`: one line per model call with status, timing, request and raw reply, cut at 8 and 32 MiB). The CLI, `bottle ls --json` and the control API name an archive by its folder under `outputRoot` (`2026-12-01_0827--morning-brief--0b810357`), so the name means the same inside a container and on the host; the state's `archives` gives the archive root as the bottle machine sees it (`outputRoot`, or `BOTTLE_HOST_OUTPUT` when bottle runs in a container), and the Herdr mod opens `<archives>/<name>`. `BOTTLE_HOST_OUTPUT` stays in bottle's process; it never reaches a VM. The owner deletes archives by hand. If archiving fails, bottle keeps the work tree. SIGINT or SIGTERM archives open agents first.

## Security boundary

_AI-drafted_

Trusted: the host, bottle, the sandbox runtime, the image, and every peer that can reach the control API (it has no login; restrict it by host networking). Not trusted: the guest, model decisions, downloaded code, files, remote tool output.

- bottle enforces expiry, revocation, network access and folder permissions independently of Pi. The egress proxy is a high-value host process; a guest client that ignores the proxy settings gets no network.
- Every approved destination can receive anything the guest can read. Placeholders protect secret values, not misuse of granted authority. If bottle were taken over, it could use a secret through speaker only while the grant is active, only to its hosts, all logged; it could not copy it.
- Stdio MCP servers and extensions run in the VM with access to guest data: never put raw secrets in their command, args or config files.
- Request caps do not bound GPU load, token use or one generation's length. Review artifacts before running them; archives may hold private content.

## Troubleshooting

_AI-drafted_

`mise run check` and `mise run test` cover configuration, network policy, templates, the speaker channel and the secret route against a real speaker proxy; they do not boot a guest. bottle runs on macOS (confirmed 2026-11-15); not yet verified there: folder mounts (FUSE in the guest). Not verified anywhere: many concurrent VMs, terminal resize.

| Symptom | Cause |
| --- | --- |
| Startup stops on microsandbox storage | The folder or a parent is group- or world-writable (sticky ones like `/tmp` are fine); `chmod` the named directory |
| `speaker.token is missing` | Register the host first |
| Guest request returns 403 | Not granted, expired or revoked; the agent asks for the capability |
| Launch fails: "speaker's proxy certificate is unavailable" | Speaker is locked |
| bottle stops after a speaker restart | Speaker asks the owner to approve every host again; approve within 5 minutes |
