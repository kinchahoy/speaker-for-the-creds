# speaker-for-the-creds

- `✍︎` Agents are not allowed access to the underlying credential (e.g. your openrouter or homeassistant key), instead they need to ask you for a short lived credential that can be used to make calls similar to ones they would have, but are intermediated by Speaker for the creds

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

_AI-drafted from here on_

## How it works

[Speaker](speaker/README.md) stores credentials and checks each request against the access the owner approved. Agents can use ordinary clients such as `curl`, Git and SSH. For a website, the owner can [sign in privately and share a browser session](speaker/README.md#save-a-login-and-share-one-session) with one approved agent.

An agent can call Speaker directly or run inside [Bottle](bottle/README.md). Bottle runs Pi in a disposable VM with no network card. The host checks which connections the VM can make. The owner can review requests in `/admin`, on a [phone](speaker/README.md#alerts-on-this-device) or in [Herdr](speaker/README.md#owner-api-and-the-herdr-mod).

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

**Keep grants narrow and short.** A page can trick an agent into using access it already has. Avoid giving the same agent public web access and permission to read private data or make changes. See the [security model](speaker/README.md#security-model-and-design).

Speaker is intended for supervised use on a private network. Limits cover model calls, tokens, elapsed time and calls per grant. Dollar budgets and activity exports are [proposals](IDEAS.md).

## Try it in two minutes

The built-in `demo` service accepts reads and asks the owner to approve writes. It needs no API key. From the repository root, start Speaker with Docker or [mise](https://mise.jdx.dev).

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

Approve the card in `/admin` while the write waits. The call finishes. Revoke the grant and repeat the write to see a new card.

To connect an existing agent, give it `SPEAKER_URL` and ask it to read `$SPEAKER_URL/`. For a model SDK, add the provider key in **Setup**, set the SDK's base URL to `$SPEAKER_URL/<service>` and use the enrolled Speaker token as the API key. Speaker accepts both `Authorization: Bearer` and `x-api-key`.

## Getting started

The quickstart runs Speaker in Docker and Bottle on the same computer. Allow about 30 minutes, mostly for downloads. For separate computers, [deploy Speaker](speaker/README.md#docker-deployment) first and then [set up the Bottle host](bottle/README.md#host-setup).

The manual setup ran end to end on a 16 GB M2 MacBook Air with `llama-server`. The WSL quickstart test stopped before image download and agent launch. The Mac Llama app is untested.

Use Apple silicon macOS or Linux with `/dev/kvm` and membership in the `kvm` group. Install [mise](https://mise.jdx.dev) and Docker ([OrbStack](https://orbstack.dev) or Docker Desktop on macOS). Allow 20 GiB for Bottle, or about 60 GB with a local model. With 16 GB of RAM, expect one local agent at a time.

**1. Install tools** from the cloned repository.

```sh
mise trust && mise install
```

**2. Choose a model.** Start a local server now or choose a hosted provider during setup.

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

**3. Quickstart.** Keep the `local-folder` pack selected for the example in step 4. Run the same command at each stage. It skips completed steps and pauses for the owner to act in `/admin`.

```sh
mise run init quickstart    # asks the model server (127.0.0.1:9931 for Llama, 8080 for llama-server, none for hosted) and which packs
```

| Run | What it does | Then the owner |
| --- | --- | --- |
| 1st | Asks about the model and packs, writes the settings to `~/speaker`, then builds and starts speaker (a few minutes) | opens http://127.0.0.1:3000/admin and chooses a password |
| 2nd | Downloads the VM image (several GB; `mise run bottle build` builds it instead) and registers this computer with speaker | approves this computer at the link it prints |
| 3rd | Checks everything, and prints `ok` or the fix for each item | launches an agent (step 4) |

Run `mise run init check` to repeat the checks. By default, the owner [unlocks Speaker](speaker/README.md#unlocking-after-a-restart) after each restart. [Running without Docker](speaker/README.md#running-locally) leaves out the shared-folder service.

**4. Run the first agent.**

```sh
mise run bottle run -t sealed "Write a haiku about bottles to /output/haiku.txt, then write /output/DONE"
```

The `local-folder` pack supplies the `sealed` and `builder` templates. With a local model, `sealed` needs no approval. The default template, `builder`, asks for developer and research sites. The owner can approve those in `/admin`.

Pi opens in the terminal. Press `Ctrl-\` to detach and run `mise run bottle attach` to return. After Pi writes `/output/DONE`, run `mise run bottle ls` to find the [archive](bottle/README.md#archive). Open `artifacts/haiku.txt` for the result and `_control/transcript.html` for the conversation. Files in `/space/current` persist between runs in `~/agent-space/<agent name>`.

Next, add [resources](speaker/README.md#configuration-and-modular-resources) in **Setup**. For an existing installation, see [how to update Speaker and Bottle](speaker/README.md#updating-an-existing-install).

**Remove everything:** `docker compose -f speaker/compose.yaml down -v` (speaker and its stored keys), `rm -rf ~/.bottle ~/agent-space ~/speaker`, and `docker rmi bottle-guest`. Downloaded models stay in the Hugging Face or llama.cpp cache; delete them there.

## Where configuration lives

The install folder defaults to `~/speaker`. Set `SPEAKER_HOME` to change it.

| File in the install folder | What to change |
| --- | --- |
| `.env` | Ports, `PUBLIC_URL` and reverse proxy settings. See [the example](speaker/.env.example). |
| `speaker/config.json` | Resources, groups and tiers. Edit the file or use **Setup**. Speaker reloads changes within two seconds. |
| `bottle/config.json` | [Host settings](bottle/README.md#configjson), models and plugins. |
| `agents/<id>.md` | [Launch templates](bottle/README.md#templates-and-grants), including grants, limits and the initial prompt. |

Back up the install folder and the Docker `data` volume separately. The volume contains Speaker's encrypted vault, approvals and audit log. Bottle keeps run archives, sessions and VM disks in `~/.bottle`.

## Plugins and packs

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

For the VM image, edit the [extension and MCP catalog](bottle/catalog.json) or the [guest tool list](bottle/guest/locally-available-tools.md). See [how to rebuild the image](bottle/README.md#guest-image).

## Commands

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
