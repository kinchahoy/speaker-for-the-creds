# speaker-for-the-creds

_human-drafted_

*Speaker-for-the-creds* evolved out of my need to be able to give powerful access to my agents without giving them permanent always available access and to be able to ensure that the keys they have access to don't accidentally end up stored in places I'm not monitoring. This is especially difficult because I work a great deal with local open models, whose behaviors around access change greatly from model to model. 

At a high level speaker-for-the-creds makes it easy for agents to work with me to get timebound, finegrained permissions to my homelab (e.g. read rights to my obsidian notes, permission to modify my home assistant dashboards, personal databases etc.), external services (Github, billed MCPs etc.), browser access (i.e. safe one-off browser usage) as well as SSH or SFTP (limited to specific folders) access to my devices. It's designed to work well with the surfaces I care about: iOS, Tailscale and Herdr.

The basic trick is keeping true credentials in the speaker process (encrypted at rest, decrypted only in memory) and swapping credentials while proxying efficiently (simple service proxy for normal endpoints, TLS proxy for gh etc., SSH jump proxy for SSH & SFTP).

Speaker works closely with *Bottle-school* (battle-school but bottled agents get it? yeah not my finest naming moment) - which is a sandbox optimized to run local agents for personal tasks, with the ability to control what external services (including web access) and pi extensions the agent can access. I focused a fair bit on ensuring Qwen 3.8 27B agents can actually successfully obtain and use credentials meaningfully in token efficient ways.

Core design principles:
- Agents should not actually ever get true credentials that are an exfiltration risk (unless absolutely necessary)
- Agents should be able to token efficiently use granted endpoints like they normally would (i.e. I don't want every API called wrapped in MCP overhead)
- Smaller open models should get enough information when things go wrong to understand how to use the speaker endpoint correctly and efficiently
- Permission requests should be managable by me with a UI that I find usable! I really don't want to be overloaded by unintelligible requests

Types of permissions this project handles well:
- Arbitrary API endpoints in a token efficient way (including but not limited to MCPs)
- HTTPS services (git, gh etc.)
- SSH and SFTP access
- Protecting web access (for bottled agents)
- Reasonably safe management of "the agent really needs a logged in browser" workflow 
- One time transfer of secrets like wifi passwords (no real protection there)

What this project hasn't solved yet:
- Full OAuth intermediation
- Wierd prompt injection risks / concerns

_AI-drafted (based on my evolving guidence)_

Agents get real work done in proportion to what they can reach, and the same reach is what they can leak or misuse when a prompt goes sideways. **speaker** holds every real API key, token, SSH login and browser session in a vault unlocked only in memory; agents ask for access, the owner approves a card for a set time, and speaker inserts the real credential on the way out. **bottle** runs agents in throwaway micro-VMs with no network card, so speaker's grants are their only doors. Both enforce OS and network boundaries rather than prompt rules, which fail whenever an agent reads untrusted input. Agents need nothing installed: standard `curl`, `git`, `ssh`, `scp`, `sftp` and MCP clients work.

The parts: [speaker](speaker/README.md) (keys, `/admin`, the proxies, grants, and its [security model](speaker/README.md#security-model-and-design)); [bottle](bottle/README.md) (the Pi coding agent in [microsandbox](https://github.com/superradcompany/microsandbox) micro-VMs); and an optional Herdr mod (`herdr/mods/speaker`) with the live inbox in the owner's terminal.

Names follow where they appear: discovery surfaces (such as the `speaker-creds` skill) include `-creds` so harnesses do not mistake speaker for audio tools, while wire paths, headers and the in-VM `speaker` command stay short. Host docs say **bottle**, guest prompts say **disposable Linux VM** so the model knows its runtime, and the VM's grant tool is `request_capability` so smaller models do not confuse capability grants with HTTP requests.

Known limit: speaker bounds *when* and *where* an agent may act, not *what* it does inside an active grant. Mixing untrusted web input with private reads or write access still leaves prompt injection and data exfiltration open; keep sensitive grants narrow, short and away from public web egress.

## Try it in two minutes

_AI-drafted_

Speaker ships with a built-in `demo` HTTP resource (no real keys; reads are open, writes need approval). From the repository root, with [mise](https://mise.jdx.dev):

```sh
mise trust && mise install
mise run init speaker      # choose a password
mise run speaker           # keeps running: use a second terminal
```

Open the `PUBLIC_URL` init printed, add `/admin`, and sign in. Then act as an agent from the same machine:

```sh
export SPEAKER_URL=http://localhost:3000   # the address init printed
curl -s $SPEAKER_URL/_speaker/enroll.sh | sh -s -- "try the demo" "curl on this machine"
H=@"${XDG_STATE_HOME:-$HOME/.local/state}/speaker/header"
curl -s -H "$H" $SPEAKER_URL/demo/check            # open read: "credential":"accepted"
curl -s -H "$H" -H 'Speaker-Reason: try a demo write' -H 'Speaker-Wait: 60' --max-time 70 -d '{}' $SPEAKER_URL/demo/note
```

The write pauses and a card appears in `/admin`. Approve it and the call finishes; revoke the grant and the next write fails again. Any agent with `curl` does the same after reading `$SPEAKER_URL/`. Direct agents use standard HTTP with client-hashed `tokenHash` (or `enroll.sh`) rather than a custom CLI, so any POSIX shell, WASM, Python, JS, or PowerShell agent can call `$SPEAKER_URL/` directly with no setup.

## What works today

_AI-drafted_

| Outcome | State | Notes |
| --- | --- | --- |
| Approve, deny, extend, or revoke access in real time | Done | `/admin` shows the access requested, its scope, and duration. The owner can approve selected items. |
| Approve from a phone | Done | `/admin` installs as an iOS Home Screen PWA with Web Push alerts. |
| See requests in Herdr | Done | The Herdr mod shows requests and access counts, opens the matching web card, and launches or attaches to agents. |
| Start a sandboxed agent from a template | Done | `sealed`, `builder`, `trusted`, `cron`; one card. |
| Use an API or MCP server without seeing its key | Done | `<resource>.read` and `<resource>.write` (or scoped JSON grants with `max` call budgets); supports static keys, `oauth2` (discovery + BYO), and `github_app`. |
| Use a CLI token (such as GitHub or GitLab) without seeing it | Done | `http` resources with `hosts` + `env` swap a per-grant placeholder for the real token through speaker's proxy (`with-proxy` directly, or `bottle` `proxyHosts`), only for allowed hosts and routes. |
| Run SSH commands or mount a folder, scoped and revocable | Done | Through speaker's SSH/SFTP jump server: `ssh` `argv` allowlists and `folder` `subpath` + `exclude` globs. |
| Use a website the owner logged in to by hand | Done | Headless Chromium as a separate OS user, allowlisted commands. |
| Ask for more access mid-task | Done | `POST /_speaker/requests` or inline HTTP calls with `Speaker-Reason` + `Speaker-Wait`. |
| Cap what an agent can spend | Partial | Model-request (`maxModelRequests`), model-token (`maxModelTokens`), runtime limits, and per-grant `max` call budgets; no dollar budget yet. |
| Review what an agent did | Partial | Activity log (including `doors` audit tags) and per-agent counts; no export yet. |

Ready for supervised use on a private network, not yet for long unattended runs. Check real upstream URLs, TLS, private routing and the approval flow before relying on it.

## Getting started

_AI-drafted; tested end to end on a 16 GB M2 MacBook Air with a fresh home folder, 2026-12-06_

The path below puts everything on one machine: speaker in its container, bottle and its VMs beside it, and a local model. About 30 minutes, most of it downloads. For speaker on a server and bottle elsewhere, see [speaker's README](speaker/README.md) and [bottle's](bottle/README.md#host-setup).

**Needs:** macOS on Apple silicon, or Linux with `/dev/kvm` (add the account to the `kvm` group); Docker (on macOS, [OrbStack](https://orbstack.dev) or Docker Desktop); [mise](https://mise.jdx.dev); about 20 GiB free; and a model: an OpenAI-compatible server such as llama.cpp's `llama-server`, or a hosted model's API key.

**1. Tools.** In the cloned repository:

```sh
mise trust && mise install
```

**2. Speaker.** Copy the settings as they are (speaker on `localhost:3000`, reachable only from this machine) and start the container:

```sh
cp speaker/.env.example speaker/.env
mise run speaker:up            # builds the image the first time (a few minutes)
```

Open http://localhost:3000/admin and choose the owner password. Speaker keeps every key encrypted and stays locked after each restart until the owner signs in here. Without Docker, `mise run init speaker` then `mise run speaker` runs it directly.

**3. A model.** Any OpenAI-compatible server. With llama.cpp, a model that fits a 16 GB Mac beside the container and one VM:

```sh
llama-server -hf unsloth/Qwen4-35B-A3B-GGUF:IQ2_XXS -c 24576 -fa on -ctk q4_0 -ctv q4_0 --port 8080
```

Lower `-c` (the context length) if the Mac runs short of memory. Hosted models instead: answer `none` below, then add the `openrouter` preset (and its key) in `/admin` Setup and launch with `-m kimi`.

**4. Bottle.** It checks the machine, writes `~/.bottle/config.json`, builds the VM image and introduces itself to speaker:

```sh
mise run init bottle --speaker-url http://127.0.0.1:3000 --model-endpoint 127.0.0.1:8080
mise run bottle build          # the VM image and the Pi agent: about 10 GB of disk, a few minutes
mise run bottle register       # prints a link: approve this machine in /admin
```

**5. A first agent.**

```sh
mise run bottle run -t sealed "Write a haiku about bottles to /output/haiku.txt, then write /output/DONE"
```

Pi, the agent, opens in the terminal and works in a throwaway Linux VM with no network of its own. `Ctrl-\` detaches and leaves it running; `mise run bottle attach` comes back. The `sealed` template needs no approval. The default, `builder`, also asks for package registries, GitHub downloads, docs, and web search (`group:developer`, `group:research`): one card appears in `/admin`, and the agent waits until the owner approves it.

**Where the work goes.** Each run gets a folder, `~/.bottle/output/<date>--<template>--<id>/`. Its `artifacts/` is the VM's `/output`, so the agent's files appear there as it writes them. A run started with a prompt ends when the agent writes `/output/DONE` (its "finished" signal); bottle then stops the VM and adds `_control/`: the transcript (`transcript.html`), every model call and every grant. A run without a prompt waits for the owner and is archived by `mise run bottle stop`. `mise run bottle ls` lists live and finished agents with their folders. Anything an agent should keep between runs goes in `/space/current`, which is `~/agent-space/<agent name>` on this machine.

**Next.**

1. **Phone:** `/admin` installs as a Home Screen app with push alerts once speaker has an HTTPS address (`PUBLIC_URL` in `speaker/.env`); see [speaker's README](speaker/README.md).
2. In **Setup**, add resources from `speaker/presets.json` or custom JSON (`http`, `ssh`, `folder`, `browser`, `secret`), plus groups.
3. **Direct agent** (Claude Code, Codex, any agent with `curl`): give it `SPEAKER_URL` and tell it to read `$SPEAKER_URL/`, as in [Try it in two minutes](#try-it-in-two-minutes).
4. **Herdr (optional):** install the mod as in [speaker's README](speaker/README.md#owner-api-and-the-herdr-mod).

For an existing installation, see [how to update Speaker and Bottle](speaker/README.md#updating-an-existing-install).

**Remove everything:** `docker compose -f speaker/compose.yaml down -v` (speaker and its stored keys), `rm -rf ~/.bottle ~/agent-space`, and `docker rmi bottle-guest`.

## Where configuration lives

_AI-drafted_

| What | Where | Holds |
| --- | --- | --- |
| How speaker runs | `speaker/.env` (from `speaker/.env.example`) | Ports, `PUBLIC_URL`, `DATA_DIR`, `TRUSTED_PROXY`, browser broker |
| What speaker offers | `/admin` Setup (`speaker/presets.json` for starters) | Unified `resources` (`http`, `ssh`, `folder`, `browser`, `secret`), `groups`, and `tiers` (`DATA_DIR/store.json` encrypted `credentials`; `DATA_DIR/config.json` plain, hot-reloaded) |
| bottle | `~/.bottle/config.json` (from `bottle/config.example.json`) | Host, ports, speaker's URL, `modules`, templates (`limits.maxModelTokens`, `want` with `<resource>.<action>` or JSON grants) |
| bottle's runs | `~/.bottle/output/`, `~/agent-space/`, `~/.bottle/microsandbox/` | One folder per finished agent; agents' persistent folders; the VM image and disks |
| Extensions and in-VM MCPs | `bottle/catalog.json` | Must match the Pi tree built from `bottle/guest/` |
| Guest tools | `bottle/guest/locally-available-tools.md` | One line per tool in the guest image |
| Herdr mod (optional) | Its Connections settings in Herdr | Speaker's URL, bottle's control URL, bottle's machine |

## Commands

_AI-drafted_

| Command | Purpose |
| --- | --- |
| `mise run init speaker \| bottle` | First-time setup |
| `mise run install` / `install:locked` / `lock` | Install newest releases / install lockfile / update lockfile |
| `mise run check` / `test` / `format` | Typecheck, lint, format-check; run tests; format |
| `mise run speaker` / `speaker:up` | Run speaker locally / in its hardened container |
| `mise run bottle <command>` | `run`, `ls`, `attach`, `stop`, `templates`, `serve`, `down`, `register`, `build`; see [bottle's README](bottle/README.md#build-and-run) |
| `mise run bottle:logs` | Follow bottle's log |

## Future work

_AI-drafted_

- **Standing profiles and remembered hosts.** Keep `store.json` locked on reboot until the owner signs in once, then restore approved hosts and narrow recurring profiles from the decrypted vault.
- **Token usage telemetry and dollar caps.** OpenTelemetry (`gen_ai.*`) reporting from bottle's model door (Langfuse, Phoenix, Grafana), complementing the existing `maxModelRequests` and `maxModelTokens` caps.
- **Agent questions on the approval surface.** Mid-run questions from unattended agents (`ask_user_question` or checkpoints) through the same `/admin` inbox and Web Push as permission cards.
- **Local shares without `sshd`.** A "local" SSH target where speaker serves a share on its own machine by running `sftp-server` itself behind the same per-operation filter, so a share on the speaker machine needs no `sshd`, key or target account. The target list would show each target's reach (its account, or "local: speaker's own access" and its mounts).
- **Single-call approvals for high-risk writes.** While agents can already self-limit a single call with `Speaker-Grant`, approving one concrete write or diff on the owner's card (rather than a time window) remains future work.
