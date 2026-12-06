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

Speaker ships with a built-in `demo` service (no real keys; reads are open, writes need approval). From the repository root, with [mise](https://mise.jdx.dev):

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
curl -s -H "$H" -H 'Speaker-Wait: 60' --max-time 70 -d '{}' $SPEAKER_URL/demo/note
```

The write pauses and a card appears in `/admin`. Approve it and the call finishes; revoke the grant and the next write fails again. Any agent with `curl` does the same after reading `$SPEAKER_URL/`. Direct agents use standard HTTP with client-hashed `tokenHash` (or `enroll.sh`) rather than a custom CLI, so any POSIX shell, WASM, Python, JS, or PowerShell agent can call `$SPEAKER_URL/` directly with no setup.

## What works today

_AI-drafted_

| Outcome | State | Notes |
| --- | --- | --- |
| Approve, deny, extend, or revoke access in real time | Done | `/admin` (live updates), plus the Herdr mod. |
| Approve from a phone | Done | `/admin` installs as an iOS Home Screen PWA with Web Push alerts. |
| Approve from the terminal | Done | The Herdr mod (`herdr/mods/speaker`): sidebar, inbox window, agent list, launch. |
| Start a sandboxed agent from a template | Done | `sealed`, `builder`, `trusted`, `cron`; one card. |
| Use an API or MCP server without seeing its key | Done | Read and write are separate grants. |
| Use a token (such as GitHub's) without seeing it | Done | Speaker's proxy swaps a placeholder for the real token, only for allowed hosts. |
| Run SSH commands or mount a folder, scoped and revocable | Done | Through speaker's SSH/SFTP jump server. |
| Use a website the owner logged in to by hand | Done | Headless Chromium as a separate OS user, allowlisted commands. |
| Ask for more access mid-task | Done | The agent waits, or is told when the owner decides. |
| Cap what an agent can spend | Partial | Model-request and runtime limits; no token or dollar budget yet. |
| Review what an agent did | Partial | Activity log and per-agent counts; no export yet. |

Ready for supervised use on a private network, not yet for long unattended runs. Check real upstream URLs, TLS, private routing and the approval flow before relying on it.

## Getting started

_AI-drafted_

Needs Linux or macOS with `mise`, Docker (to build the guest image) and `/dev/kvm` on Linux. Optional: `sshd` on SSH targets, `sshfs` for direct agents mounting folders.

```sh
mise trust && mise install
mise run init speaker      # owner password, and the address others reach this machine at
mise run speaker           # keeps running: use a second terminal
mise run init bottle       # host checks, speaker's URL, the model server (or none)
```

`init` runs once: it writes the settings file and prints the next steps, and stops if the file exists (later changes are edits to it). `--help` lists flags for scripts.

1. Open `PUBLIC_URL/admin` and sign in; speaker stays locked after each restart until the owner does. On iOS over HTTPS, **Share → Add to Home Screen**, then enable push under **Setup → Owner security**.
2. In **Setup**, add services, secrets, SSH targets, shares and browser sites ([speaker's README](speaker/README.md)).
3. **Direct agent:** give it `SPEAKER_URL` and tell it to read `$SPEAKER_URL/`.
4. **Sandboxed agent:** `mise run bottle build` and `mise run bottle register`, approve the host card, then `mise run bottle run "<prompt>"` ([bottle's README](bottle/README.md#build-and-run)). A hosted model first needs its key on its speaker service (such as `openrouter`).
5. **Herdr (optional):** install the mod as in [speaker's README](speaker/README.md#owner-api-and-the-herdr-mod).

## Where configuration lives

_AI-drafted_

| What | Where | Holds |
| --- | --- | --- |
| How speaker runs | `speaker/.env` (from `speaker/.env.example`) | Ports, `PUBLIC_URL`, `DATA_DIR`, `TRUSTED_PROXY`, browser broker |
| What speaker offers | `/admin` Setup | Services, groups, secrets, SSH targets, shares, browser sites (`DATA_DIR/store.json` encrypted; `DATA_DIR/config.json` plain, hot-reloaded) |
| bottle | `~/.bottle/config.json` (from `bottle/config.example.json`) | Host, ports, speaker's URL, `modules`, templates |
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
- **Token usage and telemetry from bottled agents.** OpenTelemetry (`gen_ai.*`) token and cost reporting from bottle's model door (Langfuse, Phoenix, Grafana), with hard spend caps later.
- **Agent questions on the approval surface.** Mid-run questions from unattended agents (`ask_user_question` or checkpoints) through the same `/admin` inbox and Web Push as permission cards.
- **Local shares without `sshd`.** A "local" SSH target where speaker serves a share on its own machine by running `sftp-server` itself behind the same per-operation filter, so a share on the speaker machine needs no `sshd`, key or target account. The target list would show each target's reach (its account, or "local: speaker's own access" and its mounts).
- **Single-call approvals for high-risk writes.** If a real use case justifies the friction, approve one concrete write or diff rather than a time window.
