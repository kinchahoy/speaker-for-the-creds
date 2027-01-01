# speaker-for-the-creds

_AI-drafted, except the first bullet_

- `✍︎` Agents are not allowed access to the underlying credential (e.g. your openrouter or homeassistant key), instead they need to ask you for a short lived credential that can be used to make calls similar to ones they would have, but are intermediated by Speaker for the creds
- When an agent makes a request you can see what it wants, why and for how long, and approve or deny it on your phone, in your browser or inside Herdr
- Access is timebound and finegrained (e.g. read rights to your obsidian notes, one github repo, or a single folder over SFTP) and you can revoke it whenever you want
- Agents call APIs, git, SSH and MCPs like they normally would (e.g. plain curl or git push) with nothing extra to install
- Your real keys live on a machine you control, encrypted on disk and decrypted only in memory
- The owner can [sign in privately](speaker/README.md#save-a-login-and-share-one-session) and share a fresh browser with one approved agent
- Smaller open models get told what to ask for next when a call fails, so they can sort it out without you
- Agents you want to keep on a tight leash can run in Bottle-school, a throwaway VM that can only reach the services and websites you approved

_human-drafted_

*Speaker-for-the-creds* evolved out of my need to be able to give powerful access to my agents without giving them permanent always available access and to be able to ensure that the keys they have access to don't accidentally end up stored in places I'm not monitoring. This is especially difficult because I work a great deal with local open models, whose behaviors around access change greatly from model to model. 

At a high level speaker-for-the-creds makes it easy for agents to work with me to get timebound, finegrained permissions to my homelab (e.g. read rights to my obsidian notes, permission to modify my home assistant dashboards, personal databases etc.), external services (Github, billed MCPs etc.), browser access (i.e. safe one-off browser usage) as well as SSH or SFTP (limited to specific folders) access to my devices. It's designed to work well with the surfaces I care about: iOS, Tailscale and Herdr.

The basic trick is keeping true credentials in the speaker process (encrypted at rest, decrypted only in memory) and swapping credentials while proxying efficiently (simple service proxy for normal endpoints, TLS proxy for gh etc., SSH jump proxy for SSH & SFTP).

Speaker works closely with *Bottle-school* (battle-school but bottled agents get it? yeah not my finest naming moment) - which is a sandbox optimized to run local agents for personal tasks, with the ability to control what external services (including web access) and pi extensions the agent can access. I focused a fair bit on ensuring Qwen 3.8 27B agents can actually successfully obtain and use credentials meaningfully in token efficient ways.

Core design principles:
- Agents should not actually ever get true credentials that are an exfiltration risk (unless absolutely necessary)
- Agents should be able to token efficiently use granted endpoints like they normally would (i.e. I don't want every API called wrapped in MCP overhead)
- Smaller open models should get enough information when things go wrong to understand how to use the speaker endpoint correctly and efficiently
- Permission requests should be manageable by me with a UI that I find usable! I really don't want to be overloaded by unintelligible requests

Types of permissions this project handles well:
- Arbitrary API endpoints in a token efficient way (including but not limited to MCPs)
- HTTPS services (git, gh etc.)
- SSH and SFTP access
- Protecting web access (for bottled agents)
- Reasonably safe management of "the agent really needs a logged in browser" workflow 
- One time transfer of secrets like wifi passwords (no real protection there)

What this project hasn't solved yet:
- Full OAuth intermediation
- Weird prompt injection risks / concerns

_AI-drafted (based on my evolving guidance)_

**Speaker** encrypts API keys, tokens, SSH keys and saved browser logins in its vault. Each browser session is disposable. An agent asks for access, the owner approves the request (shown as a card) for a set time, and speaker adds the real credential as it forwards each call. **bottle** runs agents in throwaway micro-VMs with no network card, so an agent in one can reach only what its grants allow. Both enforce limits at the operating system and network level, because rules written in a prompt fail when an agent reads untrusted input. Agents need nothing installed: standard `curl`, `git`, `ssh`, `scp`, `sftp` and MCP clients work.

The project has three parts:

- [speaker](speaker/README.md): keys, the `/admin` web page, the proxies, grants, and its [security model](speaker/README.md#security-model-and-design).
- [bottle](bottle/README.md): runs the Pi coding agent in [microsandbox](https://github.com/superradcompany/microsandbox) micro-VMs.
- An optional Herdr mod (`herdr/mods/speaker`): shows the live inbox of requests in the owner's terminal.

Unbuilt ideas are in [IDEAS.md](IDEAS.md).

`✧` How the parts connect. A direct agent (one outside a VM) calls speaker itself. A bottled agent reaches speaker only through its VM's doors, the few socket connections that bottle serves on the host.

```mermaid
flowchart LR
  Owner([Owner]) -->|approve cards, /admin| Speaker
  Direct[Agent outside a VM] -->|ask, then HTTP, SSH or MCP| Speaker
  subgraph Host[bottle host]
    Bottle[bottle service]
    subgraph VM[Bottle VM, no network device]
      Pi[Pi agent]
    end
    Pi -->|egress proxy door| Bottle
    Pi -->|model door| Bottle
    Pi -->|speaker door| Bottle
    Pi -->|SSH door| Bottle
  end
  Bottle -->|host token, grants over WebSocket| Speaker
  Bottle -->|model calls| Models[Local or hosted models]
  Speaker -->|real credentials, proxy, SSH jump| Services[APIs, git, SSH hosts, folders, browser]
```

Known limit: speaker controls *when* and *where* an agent may act, not *what* it does inside an active grant. An agent that reads untrusted web content while it can read private data or write is still open to prompt injection and data exfiltration. Keep sensitive grants narrow and short, and do not combine them with public web access.

## Try it in two minutes

_AI-drafted_

Try Speaker in **2 minutes** with your own Claude Code, Codex, or LLM key (OpenRouter, Anthropic, OpenAI)—or in **~10 minutes** run the full stack locally on any 16 GB+ MacBook (or Linux box) with totally local inferencing ([Getting started](#getting-started)).

Speaker ships with a built-in `demo` HTTP resource, which needs no real keys. Reads are open and writes need approval. Start it with Docker or [mise](https://mise.jdx.dev):

```sh
docker compose -f speaker/compose.yaml up -d
# or build locally: docker compose -f speaker/compose.yaml up -d --build
# or without Docker: mise trust && mise install && mise run init speaker && mise run speaker
```

Open http://localhost:3000/admin and set the owner password. Then act as an agent from the same machine:

```sh
export SPEAKER_URL=http://localhost:3000
curl -s $SPEAKER_URL/_speaker/enroll.sh | sh -s -- "try the demo" "curl on this machine"
H=@"${XDG_STATE_HOME:-$HOME/.local/state}/speaker/header"
curl -s -H "$H" $SPEAKER_URL/demo/check            # open read: "credential":"accepted"
curl -s -H "$H" -H 'Speaker-Reason: try a demo write' -H 'Speaker-Wait: 60' --max-time 70 -d '{}' $SPEAKER_URL/demo/note
```

The write pauses and a card appears in `/admin`. Approve it and the call finishes; revoke the grant and the next write fails again. Once you add an `openrouter`, `anthropic`, or `openai` key in `/admin` Setup, standard SDKs and tools (such as Claude Code) work directly by pointing their base URL at `$SPEAKER_URL/<service>` with the enrolled speaker token as the API key (both `Authorization: Bearer` and `x-api-key` are accepted). Any agent with `curl` can also bootstrap itself after reading `$SPEAKER_URL/`.

## Status

_AI-drafted_

Ready for supervised use on a private network, not yet for long unattended runs. Before relying on it, check your real upstream URLs, TLS, private routing and the approval flow. Spending limits count model requests, model tokens, run time and calls per grant; there is no dollar limit. The activity log cannot be exported.

## Getting started

_AI-drafted; tested end to end on a 16 GB M2 MacBook Air with a fresh home folder, 2026-12-06, using `llama-server`. The `quickstart` command is newer: tried on Linux (WSL) on 2026-12-20, except its VM image download and launching an agent. The Llama app route has not been tried yet._

Pick the setup that fits:

| Setup | Command | Guide |
| --- | --- | --- |
| **Everything on one computer:** speaker, bottle and the starter packs | `mise run init quickstart` | the steps below |
| **Only speaker,** for agents that already run elsewhere, such as Claude Code | `docker compose -f speaker/compose.yaml up -d` | [Try it in two minutes](#try-it-in-two-minutes) |
| **Speaker on a server, bottle on another computer** | speaker in Docker on the server, `mise run init bottle` on the other | [speaker's README](speaker/README.md#docker-deployment), then [bottle's](bottle/README.md#host-setup) |

The quickstart takes about 30 minutes, most of it downloads. It runs speaker in its container and bottle with its VMs beside it, using a local or hosted model.

**Needs:** macOS on Apple silicon, or Linux with `/dev/kvm` (add the account to the `kvm` group); Docker (on macOS, [OrbStack](https://orbstack.dev) or Docker Desktop); [mise](https://mise.jdx.dev); about 20 GiB free for bottle, or about 60 GB with a local model; and a model, local or hosted (step 2). On 16 GB, expect one agent at a time with a local model.

**1. Tools.** In the cloned repository:

```sh
mise trust && mise install
```

**2. A model.** Start one now, since setup asks where it is. Pick one.

- **Local, on a Mac:** the [Llama](https://github.com/ggml-org/Llama-macOS) menu bar app (`brew install --cask llama-app`, or its DMG). Add the model `unsloth/Qwen4-35B-A3B-GGUF:IQ2_XXS` in the app, a download of about 23 GB. Its server is `127.0.0.1:9931`. It picks settings for your Mac; if memory runs short, add this to `~/.config/llama/models.user.ini`, using the section name the app wrote in `~/.config/llama/models.ini`, and restart the server:

  ```ini
  [unsloth/Qwen4-35B-A3B-GGUF:IQ2_XXS]
  ctx-size = 24576
  cache-type-k = q4_0
  cache-type-v = q4_0
  ```

- **Local, on Linux:** [llama.cpp](https://github.com/ggml-org/llama.cpp)'s `llama-server`, built for your GPU. Its server is `127.0.0.1:8080`:

  ```sh
  llama-server -hf unsloth/Qwen4-35B-A3B-GGUF:IQ2_XXS -c 24576 -fa on -ctk q4_0 -ctv q4_0 --port 8080
  ```

- **Hosted:** no local server. Answer `none` in step 3, then add the `openrouter` preset and your key in `/admin` Setup, and launch with `-m kimi`.

**3. Quickstart.** Run the same command three times. It skips what is already done, and stops when it needs the owner in `/admin`:

```sh
mise run init quickstart    # asks the model server (127.0.0.1:9931 for Llama, 8080 for llama-server, none for hosted) and which packs
```

| Run | What it does | Then the owner |
| --- | --- | --- |
| 1st | Asks about the model and packs, writes the settings to `~/speaker`, then builds and starts speaker (a few minutes) | opens http://127.0.0.1:3000/admin and chooses a password |
| 2nd | Downloads the VM image (several GB; `mise run bottle build` builds it instead) and registers this computer with speaker | approves this computer at the link it prints |
| 3rd | Checks everything, and prints `ok` or the fix for each item | launches an agent (step 4) |

Speaker is reachable only from this computer. `mise run init check` repeats the final check at any time.

Speaker keeps every key encrypted and stays locked after each restart until the owner signs in. To run speaker without Docker, use `mise run init speaker` and `mise run speaker`; the shared-folder starter needs the container.

**4. A first agent.**

```sh
mise run bottle run -t sealed "Write a haiku about bottles to /output/haiku.txt, then write /output/DONE"
```

Pi, the agent, opens in the terminal and works in a throwaway Linux VM with no network of its own. `Ctrl-\` detaches and leaves it running; `mise run bottle attach` comes back. The `sealed` template needs no approval. The default, `builder`, also asks for package registries, GitHub downloads, docs, and web search (`group:developer`, `group:research`): one card appears in `/admin`, and the agent waits until the owner approves it.

**Where the work goes.** Each run gets a folder, `~/.bottle/output/<date_time>--<name>--<id>/`. Its `artifacts/` is the VM's `/output`, so the agent's files appear there as it writes them. A run started with a prompt ends when the agent writes `/output/DONE` (its "finished" signal); bottle then stops the VM and adds `_control/`: the transcript (`transcript.html`), every model call and every grant. A run without a prompt waits for the owner until `mise run bottle stop` archives it. `mise run bottle ls` lists live agents, and finished agents with their folders. Anything an agent should keep between runs goes in `/space/current`, which is `~/agent-space/<agent name>` on this machine.

**Next.**

1. **Phone:** `/admin` installs as a Home Screen app with push alerts once speaker has an HTTPS address (`PUBLIC_URL` in `~/speaker/.env`); see [speaker's README](speaker/README.md).
2. In **Setup**, add resources from the preset picker (`speaker/presets.json` and the packs) or custom JSON (`http`, `ssh`, `folder`, `browser`, `secret`), plus groups.
3. **Direct agent** (Claude Code, Codex, any agent with `curl`): give it `SPEAKER_URL` and tell it to read `$SPEAKER_URL/`, as in [Try it in two minutes](#try-it-in-two-minutes).
4. **Herdr (optional):** install the mod as in [speaker's README](speaker/README.md#owner-api-and-the-herdr-mod).

For an existing installation, see [how to update Speaker and Bottle](speaker/README.md#updating-an-existing-install).

**Remove everything:** `docker compose -f speaker/compose.yaml down -v` (speaker and its stored keys), `rm -rf ~/.bottle ~/agent-space ~/speaker`, and `docker rmi bottle-guest`. Downloaded models stay in the Hugging Face or llama.cpp cache; delete them there.

## `✧` Install folder

One folder holds everything a person edits. It is `~/speaker/`, or `$SPEAKER_HOME`:

```text
~/speaker/
  .env                   how speaker runs: ports, PUBLIC_URL, TRUSTED_PROXY
  speaker/config.json    what speaker offers: resources (with notes), groups, tiers; no secrets
  bottle/config.json     bottle's host settings and plugins
  agents/                agent files, one <id>.md per launch template
```

Docker mounts `.env` and `speaker/` into the speaker container, so `speaker/config.json` is the file speaker reads and /admin Setup saves to. Speaker reloads it within 2 seconds of an edit. Files that nobody edits by hand are kept elsewhere: the encrypted keystore (secrets, grants, approvals) and the audit log are in Docker's `speaker_data` volume, and bottle keeps run archives, sessions and VM disks in `~/.bottle`. To back up the settings, copy the install folder. It never contains secrets.

## `✧` Plugins and packs

A **plugin** is code that adds an ability. There are three kinds: Pi extensions or MCP servers that run in the VM, bottle plugins on the host (a model source, the Herdr tab hook; see [bottle's README](bottle/README.md#plugins)), and service plugins that run next to or inside Speaker (`plugins/<id>/`, such as `local-shared-folder`). A **pack** is configuration that uses plugins: speaker resources with usage notes, agent files, and the plugins they need. Packs live in `packs/<id>/` as a `pack.json` (`title`, `description`, `plugins`, `resources`) and optional `agents/*.md`.

| Pack | Gives agents |
| --- | --- |
| `local-folder` | One folder on this machine, served from inside speaker's container (`shared-folder.read` / `.write`), and the `sealed`, `builder`, `trusted` and `folder-notes` agent files. Start here: it shows how a grant works. |
| `home-assistant` | Home Assistant to-do lists and the `homeassistant` API, and a `life` agent that checks in every three hours. |
| `obsidian` | An Obsidian vault over the Local REST API. |
| `morning-brief` | A weekday-morning digest agent (`brief`). |
| `openrouter` | `✧` Hosted models through OpenRouter (`-m deepseek` cheap, `-m kimi` strong), so no local model server is needed; the key goes in /admin Setup. Preselected with `local-folder`. |

`✧` **The shared folder (`local-shared-folder`).** The `local-folder` pack turns on a service plugin: speaker's container runs a stock OpenSSH server that listens only inside the container (127.0.0.1:2022), offers SFTP and nothing else, and is locked into one folder, `~/speaker/shared` by default. The server has no shell and no forwarding, and accepts only speaker's own key. Agents reach the folder only after the owner approves a `shared-folder.read` or `.write` request. To share a different folder, set `SHARED_FOLDER=/path` in the install folder's `.env` and run `mise run speaker:up` again. The plugin is on while `COMPOSE_FILE` in that `.env` lists `../plugins/local-shared-folder/compose.yaml` (`mise run init packs` adds it); remove that line and nothing of it runs or is mounted.

`mise run init packs` asks which to install (`--packs a,b` and `--yes` skip the question). It adds their resources to `speaker/config.json`, copies their agent files into `agents/`, switches on the plugins they list in `bottle/config.json`, and prints where each file went. A resource or agent file that already exists is left alone. An agent that calls speaker directly needs no pack and nothing installed.

## Where configuration lives

_AI-drafted_

| What | Where | Holds |
| --- | --- | --- |
| How speaker runs | `~/speaker/.env` (from `speaker/.env.example`) | Ports, `PUBLIC_URL`, `DATA_DIR`, `CONFIG_FILE`, `TRUSTED_PROXY` |
| What speaker offers | `~/speaker/speaker/config.json`, or /admin Setup (presets from `speaker/presets.json` and `packs/`) | Unified `resources` (`http`, `ssh`, `folder`, `browser`, `secret`), `groups`, and `tiers` (plain, hot-reloaded; `DATA_DIR/store.json` holds the encrypted `credentials`) |
| bottle | `~/speaker/bottle/config.json` (from `bottle/config.example.json`) | Host, ports, speaker's URL, `plugins`, `agentsDir` (agent files: template fields such as `limits.maxModelTokens` and `want`, plus the default prompt) |
| bottle's runs | `~/.bottle/output/`, `~/agent-space/`, `~/.bottle/microsandbox/` | One folder per finished agent; agents' persistent folders; the VM image and disks |
| Extensions and in-VM MCPs | `bottle/catalog.json` | Must match the Pi tree built from `bottle/guest/` |
| Guest tools | `bottle/guest/locally-available-tools.md` | One line per tool in the guest image |
| Herdr mod (optional) | Its Connections settings in Herdr | Speaker's URL, bottle's control URL, bottle's machine |

## Commands

_AI-drafted_

| Command | Purpose |
| --- | --- |
| `mise run init quickstart` | Set up everything on this computer |
| `mise run init speaker \| bottle \| packs` | Set up only that part |
| `mise run init check` | Test the setup and print the fix for each failure |
| `mise run install` / `install:locked` / `lock` | Install newest releases / install lockfile / update lockfile |
| `mise run check` / `test` / `format` | Typecheck, lint, format-check; run tests; format |
| `mise run speaker` / `speaker:up` | Run speaker locally / in its hardened container |
| `mise run bottle <command>` | `run`, `ls`, `attach`, `stop`, `templates`, `model`, `serve`, `down`, `register`, `build`; see [bottle's README](bottle/README.md#build-and-run) |
| `mise run bottle:logs` | Follow bottle's log |
