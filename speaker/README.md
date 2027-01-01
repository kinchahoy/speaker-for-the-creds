# speaker

_AI-drafted_

Reference for running and configuring speaker. The [top-level README](../README.md) has the overview, a short trial and a table of where each setting is. The security model is at the end of this file.

## Before real keys go in

_AI-drafted_

- **Keep it on a trusted network.** Speaker has no TLS of its own. It listens on this machine only (`BIND=127.0.0.1`) unless `BIND=0.0.0.0` is set, which `init` does when agents or VMs on other machines must reach it. Use that only on a LAN or tailnet, or behind a reverse proxy, and never expose speaker directly to the public internet.
- **Set the owner password first.** `init` does it. In Docker, whoever opens `/admin` first sets it, so open it straight after `docker compose up`.
- **The password cannot be recovered.** A restart locks speaker until the owner signs in, unless an unlock option is set up (see [Unlocking after a restart](#unlocking-after-a-restart)). A restart also ends pending requests and live SSH or browser sessions.

## Running locally

_AI-drafted_

```sh
mise trust && mise install
mise run init speaker
```

Run once, on the machine that hosts speaker. It asks for the owner password, the address others reach this machine at (the LAN address, since `127.0.0.1` inside a VM is the VM itself) and whether there is a reverse proxy in front. It then creates the encrypted store and writes `~/speaker/.env`. Defaults: data in `~/.local/share/speaker`, web port 3000, secrets proxy 3128, SSH 2222; init does not check that the ports are free. If `~/speaker/.env` exists, init stops: edit it, or delete it to start over. For scripts:

```sh
printf '%s\n' "$PASSWORD" | mise run init speaker --yes --password-stdin --data-dir DIR --address IP
```

`--help` lists the other flags. Start speaker with `mise run speaker` and sign in at `PUBLIC_URL/admin` after every restart.

## Unlocking after a restart

_AI-drafted_

Speaker stays locked after each restart until the owner signs in. Setup (`mise run init speaker`, or `--unlock password|keyfile|tpm|keychain`) can add a second way in: a random 32-byte unlock key that opens the same encrypted store. The password always keeps working. Speaker looks for the key file (`UNLOCK_KEY_FILE`) every 2 seconds while locked, and the admin Account tab says that speaker unlocks itself after a restart and gives the file's path.

- **Password only:** most secure. Nothing on this machine can open the store, so sign in after each restart.
- **Key file:** the key sits in `~/.config/speaker/unlock/unlock.key` (mode 600). It protects a copied data folder or backup, but not against someone who can read this user's files. Keep the key out of backups.
- **TPM (Linux with systemd 250 or later):** the key is sealed to this machine's TPM in `/etc/credstore.encrypted/speaker-unlock`, and `speaker-unlock.service` (from `speaker/unlock/`) puts it in `/run/speaker/` (memory) at boot, before Docker. It protects against copied data and a removed disk, but not against theft of the whole machine. Setup runs the `sudo` commands after showing them. The service gives the key to uid 1000, the user speaker's container runs as.
- **Keychain (macOS, Linux desktop):** the key sits in the OS keychain, and a login item (`speaker/unlock.ts`) copies it to the key file at each login, waits until speaker unlocks, then deletes the file. Speaker unlocks when you log in. Windows and WSL are not supported; use the key file there.

Docker mounts the key file's folder (`UNLOCK_KEY_DIR` in `.env`) read-only at the same path. The second slot changes only at a password sign-in. To turn it off, unset `UNLOCK_KEY_FILE` and sign in once: speaker drops the slot. If a key fails to open the store, speaker logs `auto_unlock_failed` once and stays locked.

## Docker deployment

_AI-drafted_

`speaker/compose.yaml` builds the image from the repository root, keeps state in a named volume at `/data`, and runs read-only with `no-new-privileges` and all capabilities dropped except `SETUID` and `SETGID` (to run the browser broker and speaker as two users) and `SYS_CHROOT` (Chromium's own sandbox). `chrome-seccomp.json` is Docker's default profile plus `clone`, `unshare` and `setns`, so Chromium keeps its full sandbox.

```sh
mkdir -p ~/speaker && cp speaker/.env.example ~/speaker/.env && chmod 600 ~/speaker/.env   # set PUBLIC_URL first
mise run speaker:up                       # docker compose --env-file ~/speaker/.env up -d --build, from speaker/
cd speaker && docker compose --env-file ~/speaker/.env logs --tail=100 speaker
```

- The install folder (`~/speaker`, or `SPEAKER_HOME`) holds `.env` and `speaker/config.json`; compose mounts the `speaker/` folder (not the single file, so saving by rename works) at `/config` and sets `CONFIG_FILE=/config/config.json`. The container runs as uid 1000, so on Linux that folder should be owned by uid 1000, as a first user's home usually is. Every `docker compose` command here needs `--env-file ~/speaker/.env`. The keystore, grants and audit log stay in the `data` volume.
- The installer writes `PUBLIC_URL` to the install folder’s `.env`. Set it to the address the owner uses to open Speaker in a browser, including the scheme and port. For example, use `http://localhost:3000` locally or `https://speaker.example.com` behind a proxy. After changing `.env`, run `docker compose up -d --force-recreate`; a plain restart does not reload it.
- Compose binds `PORT` and `PROXY_PORT` to `127.0.0.1` and publishes `SSH_PORT` on every address. **When bottle runs on another machine**, publish `PROXY_PORT` on an address it can reach too (edit its `ports` line, as `compose.yaml`'s header shows), and keep both off the public internet. The SSH port never goes through a web reverse proxy.
- The image installs the newest release of each dependency; `docker compose build --build-arg LOCKED=1` installs the tested set in `pnpm-lock.yaml` instead. Chromium adds about 740 MB.
- Bring a reverse proxy for HTTPS. Raise its timeout above 120 s, because speaker holds waiting calls that long. Set `TRUSTED_PROXY` to its IP or Docker service name (speaker looks the name up again every 30 seconds); speaker then takes the last `X-Forwarded-For` entry from it and ignores that header from everyone else. External login middleware, if any, goes on `/admin` and its child paths only, so agents can still use their tokens.
- `GET /_speaker/health` answers 200 even when speaker is locked, with a body such as `{"ok":true,"locked":false,...}`. An uptime monitor can match the text `"locked":false` to detect a locked vault as well. Speaker does not answer 503 because that could make a reverse proxy drop `/admin`, where the owner unlocks.
- Run one replica. Keep the data volume outside every agent's file access. `audit.jsonl` rotates at 5 MiB: the old file becomes `audit.jsonl.1` and the one before it is replaced.

### Updating an existing install

1. If deploying through Herdr, run `hc machine login <host>` in a terminal and unlock the SSH key there if prompted. Check access with `hc exec --on <host> -- true`. The Speaker owner password is entered at `/admin` after the restart.
2. Let active Bottle runs finish. Restarting Speaker locks it, drops pending requests and ends SSH and browser sessions. Other live grants and enrolled agents return once the owner unlocks it. Pick the same Git revision for Speaker and Bottle. Back up the Speaker data volume and Bottle config, check the live config against the new revision, and prepare both updates before restarting. From the existing Speaker Compose directory, `docker compose build --build-arg LOCKED=1 speaker` builds with the tested lockfile. See [Bottle build and run](../bottle/README.md#build-and-run) and [Guest image](../bottle/README.md#guest-image) for its runtime, guest, and Pi tree.
3. Run `docker compose up -d speaker` from that directory, sign in at `/admin` to unlock Speaker, and start the updated Bottle service. Approve its existing host card; Bottle waits for that.
4. In `/admin`, expand the host under **Hosts** and check that it says **Connected**. Run a short Bottle task with the `sealed` template and check that its output reaches the run's `artifacts/` directory.

## Configuration and modular resources

_AI-drafted_

Speaker reads its configuration and encrypted credentials from these files:

- **`config.json`** (plain JSON, hot-reloaded; `CONFIG_FILE`, else `DATA_DIR/config.json`; Docker mounts the install folder's `speaker/` at `/config`): holds `resources`, `groups`, `tiers`, and `features` (optional parts; today only `{ "push": false }` to turn Web Push off).
- **`DATA_DIR/store.json`** (encrypted): holds `credentials` (keyed by `resourceCfg.credential ?? resourceId` so multiple resources on one account can share a token or rotating OAuth refresh token), speaker's `ssh` key, the proxy `ca`, and Web Push keys/subscriptions.
- **`speaker/presets.json`** and the `http` resources in `packs/*/pack.json`: starter resource configs for Setup's picker (`github`, `gitlab`, `slack`, `gcal`, `linear`, `anthropic`, `openai`, `openrouter`, `context7`).

A resource is one thing an agent can ask to use, such as an API or a shared folder. Each entry in `resources` declares its `kind`, which a self-contained `ResourceKind` module in `speaker/kinds/` implements:

| Kind | Configured in `resources` | Actions | Purpose |
| --- | --- | --- | --- |
| `http` | Yes | `read`, `write` | Reverse-proxied REST/MCP APIs (`baseUrl`) and `HTTPS_PROXY` CLI tokens (`hosts` + `env`). |
| `folder` | Yes | `read`, `write` | SFTP shares on an `ssh` resource, with `subpath` narrowing and `exclude` globs. |
| `ssh` | Yes | `run` | SSH targets with optional exact-length `argv` command allowlists. |
| `browser` | Yes | `use` | Chromium with private saved login or manual sign-in. |
| `secret` | Yes | `read` | Released single-line plain values (`GET /_speaker/secrets/<id>`). |
| `site` | Singleton | `connect` | Direct website egress (`site:<host>`) enforced by a sandbox host (`bottle`). |
| `ext`, `mcp` | Singleton | `use` | Pi extensions (`ext:<id>`) and stdio MCP servers (`mcp:<id>`) from `bottle/catalog.json`. |

(`host` is an internal singleton kind for sandbox host registration.)

A new kind is one file in `speaker/kinds/` plus its line in `kinds/index.ts`; its `blank` field is what Setup offers as a starting config. Parts that react to grants (the CLI proxy, the SSH jump server, the browser broker, Web Push, sandbox hosts) subscribe to the hooks in `speaker/features.ts` (`unlocked`, `request:created`, `grant:prepare`, `grant:granted`, `grant:changed`, `grant:ended`, `stop`) and add their own `/admin` routes; the list is in `core.ts`. An icon or a catalog section for a new kind still needs an edit in `ui.ts`, `catalog.ts` and `messages.md`.

## HTTP and MCP resources (`http`)

_AI-drafted_

An `http` resource exposes `baseUrl` (`$SPEAKER_URL/<id>/<path>`), `hosts` (`HTTPS_PROXY` CONNECT), or both:

```text
/obsidian/vault/note.md  → https://obsidian.example.com/vault/note.md
```

- **Policies and classification.** `readPolicy` is `open`, `ask` (default), or `never`, and `open` is not allowed when `hosts` is set. `writePolicy` is `ask` (default) or `never`. `read` defaults to `GET **`, `HEAD **`, `OPTIONS **`, plus MCP housekeeping (`initialize`, `tools/list`, etc.) and tools annotated `readOnlyHint: true` when `mcp: true` (MCP tools are discovered from the server and refreshed when listed). Everything else is `write`.
- **Resource-level controls:**
  - `ambientRead`: harmless identity/metadata routes (e.g. `GET api.github.com/user`) allowed whenever the agent holds *any* live grant on the resource, even scoped.
  - `policy` applies to every call, even with unscoped write access. For example, `query.branch=main` requires every value of `branch` to be `main`. The rule `body.project=*` requires the field to exist, and `body.project=!` requires it to be absent.
  - `credential`: optional ID in `store.json` `credentials` to share a key or OAuth refresh token across multiple resources.
- **Scopes (`scopes`).** Each scope declares a named parameter (`type`: `atom`, `slug` with optional `minSegments`, or `set`), `allow` rules, optional `example` and `hints`:
  - `git:<host>/{slot}` expands into Git Smart-HTTP routes for `{slot}` and `{slot}.git` (`read`: `info/refs?service=git-upload-pack` and `POST .../git-upload-pack`; `write`: `git-receive-pack`) so slugs that contain `/` never collide with REST API paths.
  - `{slot:urlencode}` matches one single URL-encoded path segment (for example GitLab `/api/v4/projects/{project:urlencode}/**`). `%2f` is rejected by `*` and `**` wildcards and matches only `{slot:urlencode}`.
  - `hints`: advice for a particular route, returned in the structured `403` refusal when a scoped call is blocked at an endpoint that serves many operations, such as `POST /graphql`.
- **Path hygiene.** Both the reverse proxy and CONNECT proxy reject `\`, `%5c`, `%2e`, `%00`, `//`, `.`, and `..` before matching, and strip hop-by-hop and method-override headers (`X-HTTP-Method-Override`, `X-HTTP-Method`, `X-Method-Override`). The reverse proxy also strips the caller's credentials and cookies, which on that path can contain speaker's own secrets. The CONNECT proxy forwards the `Authorization` and `Cookie` headers the agent's tool sends.
- **`AuthDriver`s (`speaker/kinds/http-auth/`):**
  - `none`: keyless APIs or MCP servers that speaker only gates.
  - `bearer`: `Authorization: Bearer <token>`.
  - `basic`: `Authorization: Basic` (`username` + `password`).
  - `header`: custom `headerName` with optional `prefix`.
  - `path`: secret URL segment inserted after `baseUrl` (redacted from upstream `Location` headers and `Speaker-Upstream-Path`).
  - `oauth2`: powered by `@modelcontextprotocol/client` (PKCE, `state`, `iss` validation, in-memory token cache, single-flight refresh). Supports **discovery mode** (`{ "type": "oauth2", "scopes"?: [...] }` for remote MCPs such as Linear) and **BYO client mode** (`authorizeUrl`, `tokenUrl`, `clientId`, `scopes`, with `clientSecret` and `refreshToken` in `store.json`). Owner authorization runs through `/admin/kinds/http/oauth/start` and `/admin/kinds/http/oauth/callback`.
  - `github_app`: signs a 60 s RS256 App JWT with `node:crypto` (`appId`, `installationId`, optional `apiBase`; `privateKeyPem` in `store.json`) and mints per-grant 1 h installation tokens scoped to `repo` (`contents`, `issues`, `pull_requests`, without `workflows: write`). Returns `nativelyScoped: ["repo"]`, which lifts `/graphql` scope blocks (`gh pr` works), and revokes the installation token when the grant ends.
- **`HTTPS_PROXY`, `with-proxy`, and `site:` coexistence.** When `hosts` and `env` are set on an `http` resource, each active grant gets a random `spk_<32-hex>` placeholder in `GET /_speaker/catalog`. The proxy on `PROXY_PORT` takes `CONNECT` with the agent's token (`http://agent:<token>@<speaker>:<PROXY_PORT>`), terminates TLS with speaker's CA, identifies the grant by matching the placeholder in `Authorization` (Bearer or Basic) or `auth.headerName`, validates the HTTP request with `matchHttpCall()`, swaps in the real credential in memory, and forwards over TLS. `enroll.sh` creates `${XDG_STATE_HOME:-$HOME/.local/state}/speaker/ca-bundle.pem` (system CA bundle + `ca.pem`) and `with-proxy` so direct agents pass proxy and CA variables per command instead of exporting them globally. If a request to `<host>` carries no `spk_` placeholder and the agent holds `site:<host>`, the proxy forwards the unauthenticated request (enforcing public DNS via `BlockList`) without consuming a scoped grant.
  Omit `PROXY_PORT` to run without the credential proxy. In Compose, also remove its corresponding `ports` entry. CLI-only resources are unavailable, and resources with a `baseUrl` still work through the regular HTTP API. Re-register Bottle to update its saved ports after changing this setting. Bottle still handles ordinary `site:` egress itself.
- **`demo`** is a built-in `http` resource with `readPolicy: "open"`, `writePolicy: "ask"`, and `/demo/check` answering `"credential":"accepted"`.
- **`GET /_speaker/help/<id>`** gives an agent a resource's notes and its own standing.
- `✧` **Writing `notes`.** Write each command once as a `speaker <id>/<path>` line. Agents that call speaker directly are shown the equivalent curl command. The `speaker-creds-notes` skill (`speaker-creds-notes/SKILL.md`) drafts them.

## SSH and folders (`ssh`, `folder`)

_AI-drafted_

SSH targets and shared folders are configured as `resources` of kind `ssh` and `folder` in `config.json` (Setup's **Resources** section manages them and offers an SSH host-key probe).

- **`ssh` (`kind: "ssh"`):** holds `host`, `port`, `account`, `hostKey`, `from`, and optional `allowedArgv` policy ceilings. Adding a target pins its host key, verifies that the credential authenticates, and refuses `root` unless confirmed. Adding or re-checking a target runs no remote commands. Add the line Setup shows to the target account's `authorized_keys` first: `from="<speaker's address>",restrict ssh-ed25519 AAAA… speaker`. Action: `run`; parameter: `argv`, an array of strings where `"*"` matches one single argument slot. With `argv` or `allowedArgv`, `jump.ts` parses each command and single-quotes it with `shell-quote`, and rejects `$VAR`, `;`, `|`, `&`, `>`, `<`. Without them the command runs as given. Interactive shells, `rsync`, and exec-style `scp` are always refused. A `run` grant with no `argv` or `allowedArgv` also allows SFTP (`sftp`, `scp`) as the target account.
- **`folder` (`kind: "folder"`):** holds `target` (referencing an `ssh` resource), `path`, and `exclude` (defaults to `[".env*", ".git/hooks/**", ".github/workflows/**", ".gitlab-ci.yml"]`). Actions: `read`, `write`; parameters: `subpath` (prefix slug narrowing the SFTP root to `path/subpath`) and `exclude` (globs unioned with the resource's `exclude` and enforced via Node's `path.posix.matchesGlob`). The target must expose the standard SSH SFTP subsystem (for example, OpenSSH with `Subsystem sftp internal-sftp`). The SFTP relay checks paths and handles on the target against the approved share, subpath, exclusions, and access mode; creating symlinks, commands, `rsync`, and legacy `scp -O` are refused. Existing symlinks are followed only when they resolve inside the share and not into an excluded path.
- **Asking and jump server:** Agents send a throwaway public key (`sshKey`) and ask for `<target>.run` or `<share>.read` / `<share>.write` (or structured JSON with `argv`, `subpath`, or `exclude`). Names are never listed to agents; an unknown name fails with `400` before reaching the owner. Speaker runs `jump.ts` on `SSH_PORT` only while an `ssh` or `folder` grant is active, with a fresh host key each start. The catalog lists commands and the pinned host key under `ssh`. Sessions are bound to the agent's enrolled address and key, refuse PTY/port/agent forwarding, and end on revoke, expiry, restart, or **End**. Mounting a share with `sshfs` lets an agent work on the files in place, but `grep -r`, `find`, and `git status` are slow because each file operation goes through speaker and back.

## Browser sites (`browser`) and released secrets (`secret`)

_AI-drafted_

For a website login, use a **browser** resource. Speaker runs Chromium outside Bottle and gives the agent a small set of commands. A **released secret** hands the value itself to the agent.

### Save a login and share one session

1. In **Setup → Resources**, add a browser site. Give it an ID such as `shop`. Set `startUrl` to the HTTPS page that contains the login form. List the hosts the site needs, including hosts for scripts and images.

   ```json
   { "kind": "browser", "startUrl": "https://shop.example/login", "domains": ["shop.example"] }
   ```

2. Enter the username and password in the two **Secret** fields below the JSON. Speaker encrypts both in the existing vault and binds them to that exact start URL. Changing the URL requires entering both fields again. Keep credentials out of the JSON.
3. The agent requests `shop.use`. Once the owner approves it, select **Open session** on the resource. Speaker starts a fresh browser and submits the saved login. **The browser stays private even if several agents have grants.**
4. In the live view, the owner completes any extra verification and checks the account. If the login form is still visible or the account is wrong, close the session. Otherwise choose **Share with** for the intended agent. Only that grant can control this session.

The grant clock starts at approval. The browser has its own lifetime of one hour, eight hours or one day from opening. Access ends at the earlier limit. Revoking the selected grant closes the shared session. The owner can also select **Close session** in Setup. Speaker discards the session on close and retains the encrypted login for next time.

**Prototype limits.** The form must accept a username and password together at the configured origin. Multi-page logins, redirects to a separate identity provider and passkeys may require manual sign-in. The website receives the credentials and controls what the account can do. Use a limited account when possible. Closing a browser cannot undo changes the agent made, such as inviting another user.

### Sign in manually

Leave both secret fields blank when creating the site. Once an agent asks for access, the owner can open the session and sign in through the live view. **Every agent with a grant for that site can see and control a manual session.** Check for existing grants and keep new requests pending until sign-in is complete.

### How Speaker runs the browser

Agents call `POST /_speaker/browser/<site>` with commands such as `{"args":["snapshot","-i"]}`. They can navigate within the allowed domains, read pages, take screenshots, click and type. They have no command for retrieving cookies, running JavaScript, invoking the credential provider or opening the debugging port. The audit records command names without arguments.

The [browser broker](browser-broker.ts) runs as a separate OS user. For a saved login it supplies one credential to the [agent-browser provider](browser-credential.ts) through a temporary private socket. A submitted form can lead to a second factor or an error, so only the owner can share the session. Speaker closes idle browsers after 15 minutes, and closes them when the site configuration changes, no agent needs access or Speaker stops.

Docker starts the broker on loopback. For a manual deployment, set `BROWSER_BROKER_URL` and a random `BROWSER_BROKER_TOKEN` of at least 32 characters. Run `node browser-broker.ts` from `speaker/` as the browser user with that token, `BROWSER_BROKER_PORT=3100` and `AGENT_BROWSER_EXECUTABLE_PATH` set to Chromium. Isolate the browser's debugging and streaming ports from other users. Saved logins require a loopback or HTTPS broker.

### Release a secret

Reserve `kind: "secret"` for values the agent needs to know, such as a guest Wi-Fi password. After approval of `<id>.read`, the agent fetches the value from `GET /_speaker/secrets/<id>`. Speaker records `secret_released`. Revocation cannot take back a value already delivered. For CLI tokens use an [HTTP resource](#http-and-mcp-resources-http) with `hosts` and `env`.

## Groups and tiers

_AI-drafted_

- **`groups` in `config.json`:** Each group has a `description` (optional one-line text) and `items` (shorthands or structured JSON grants; groups cannot contain other groups). An agent asks for `group:<name>` and the owner sees every expanded item on one card with individual checkboxes. `GET /_speaker/catalog` lists a group only if the agent may ask for every item in it (so direct agents never see groups containing `site:`, `mcp:`, or `ext:`).
- **`tiers` in `config.json`:** Maps `<resource>` or `<resource>.<action>` to `routine`, `notable`, or `sensitive` for card styling.

## Agents

_AI-drafted_

Agents start at `$SPEAKER_URL/` (or `/_speaker/help`), served without a token as `speaker-creds/SKILL.md`. To install it as a skill in a harness (Claude Code shown), download the served copy with this speaker's address filled in: `mkdir -p ~/.claude/skills/speaker-creds && curl -s $SPEAKER_URL/_speaker/help > ~/.claude/skills/speaker-creds/SKILL.md`.

Direct agents use plain HTTP, with no custom CLI. Each agent makes its own token and sends speaker only the SHA-256 hash (`tokenHash`; `enroll.sh` or any language can compute it). Speaker does not mint tokens for these agents, which keeps bearer tokens out of model transcripts.

### Grant wire format

Anywhere an agent, template, or group specifies capabilities (`want`, `groups.<name>.items`), speaker accepts:

- **Shorthand:** `<resource>.<action>` (`notes.read`, `notes.write`, `homelab.run`, `amazon.use`, `home_wifi.read`), `site:<host>`, `ext:<id>`, `mcp:<id>`, or `group:<name>`.
- **Structured JSON:** `{ "resource": "gitlab", "action": "write", "project": "myorg/payments", "max": 40 }`. Reserved keys are `resource`, `action`, and optional positive integer `max` (call budget); all other keys validate against the resource's declared parameters (`atom`, `slug`, `host`, `set`, `argv`).

| Item / grant | Grants | Who may ask |
| --- | --- | --- |
| `<id>.read`, `<id>.write` (`http`) | REST/MCP/proxy reads or writes, optionally narrowed by scope params and `max` | any |
| `<target>.run` (`ssh`) | SSH commands restricted by `argv`. Omitting `argv` also allows SFTP | any |
| `<share>.read`, `<share>.write` (`folder`) | SFTP share access, optionally restricted by `subpath` and `exclude` | any |
| `<id>.read` (`secret`), `<id>.use` (`browser`) | Released plain secret; logged-in browser commands | any |
| `site:<host>`, `site:*.<domain>` | Direct website egress from a VM | sandboxed |
| `mcp:<id>`, `ext:<id>` | In-VM MCP server or Pi extension from `bottle/catalog.json` | sandboxed |
| `{"resource":"schedule","action":"run","cron":["0","*/3","*","*","*"],"mode":"fresh","compactAt":"60000"}` | Ask to become a scheduled agent: `cron` is the five fields as an array (they contain spaces), `mode` is `fresh` (default) or `resume`, `compactAt` is optional tokens. It holds no secret. The sandbox host acts on the approved grant until it expires, and must list `schedule` in its `kinds`. | sandboxed |
| `group:<name>` | Every item in the group | any, if it may ask for all of them |

**Call limits.** Only HTTP, browser and secret grants accept `max`. For example, `"max": 1` allows one HTTP request, one browser command or one read of a secret. Speaker counts a call before sending it, so two simultaneous calls cannot use the last allowance. A failed upstream call counts. Reads covered by `ambientRead` are free while the grant is active. The grant ends when the allowance runs out. Restarting Speaker preserves the remaining allowance.

The following rules determine whether an existing grant covers a request.

- A write grant covers reads.
- An unrestricted parameter covers narrower values. In `argv`, `"*"` matches one argument. A request can include fewer members of a set or exclude more of them.
- A schedule defaults to `fresh`. Continuing a conversation with `resume` requires separate approval.
- A limited grant covers a request only if the request specifies a limit within the remaining allowance.

### Sandbox host connection

Speaker sends its current grants and request status over the host WebSocket. Bottle reports which grants are in effect. An agent that starts with a hosted-model prompt waits until Speaker confirms that its live grant covers that model. Speaker sends snapshots when grants change and periodically while connected. The owner inbox refreshes independently.

### Alerts on this device

In **Setup → Account → Approvals and failed runs**, the owner can turn on Web Push and select **Send test**. Each subscribed device receives approval requests and failures from scheduled Bottle runs. A failure alert shows the agent file's name and a short reason. Opening it shows the failures in **Activity**. Prompts, transcripts and raw errors stay out of failure alerts.

Speaker records each report as `scheduled_run_failed` even with notifications off. Delivery needs an active host connection and an unlocked Speaker. Bottle does not queue missed alerts.

### Enrolment, asking, and self-limiting

- **Enrolment:** The agent makes a random token, keeps it in `${XDG_STATE_HOME:-$HOME/.local/state}/speaker/header` (`curl -H @file`), and sends its SHA-256 hash, a label, an agent string, and an optional initial `want`. `enroll.sh` also downloads `ca.pem`, builds `ca-bundle.pem`, and writes `with-proxy`. Agents should send `Speaker-Agent: <task-id>` on calls so cards distinguish concurrent tasks. Sandboxed agents are created by their sandbox host instead.
- **Explicit requests:** `POST /_speaker/requests` with `{"want":[…],"reason":"…","duration":"2h"}` (plus `sshKey` when asking for `ssh`/`folder`), optionally with `Speaker-Wait: <seconds>` (at most 120). `GET /_speaker/requests/<id>` checks status. Posting identical items joins the pending card. Durations: `30m`, `1h`, `2h` (default), `1d`, `30d` (the owner can also grant `permanent`).
- **Intentional inline requests (`Speaker-Reason`):** Calling `$SPEAKER_URL/<resource>/<path>` or `/_speaker/browser/<id>` without a covering grant files a pending card **only** when the caller sends `Speaker-Reason: <one sentence>` (optionally paired with `Speaker-Wait`). Use `POST /_speaker/requests` for scoped grants. Calls without `Speaker-Reason` immediately return `403 approval_required` with the valid actions and parameters, and do not notify the owner.
- **Agent instructions.** Enrollment prints `GET /_speaker/catalog?format=text`. Speaker builds the guide from the agent's visible resources, current permissions and configured scope examples. Set `example` on a scope to show a concrete request. Use sample data that every agent allowed to see the resource may read.
- **Catalog and errors:** `GET /_speaker/catalog` lists available resources, groups, and requests. For each resource it gives the `actions`, `admissions`, `params`, placeholders, how to use `with-proxy`, SSH or the browser, and the grants the agent holds (marked `applying` until a sandbox host enforces them). Standard errors return `{ error, message, next?, tell_user? }`. Scope refusals return structured `403` JSON (`{ error: "denied", held, failed, need?, hint? }`). If the same agent is denied the same grant three times within 15 minutes, speaker locks out that request for 15 minutes (`retry_after`).

## The owner's side

_AI-drafted_

- **Agents, needs attention (WYSIWYS, "what you see is what you sign", cards):** Each request card names the agent, its source address, `key` + the first 8 characters of its token's fingerprint, the reason, and a duration. The selectable rows show the destination and scope, such as `project: myorg/payments` or **Any project**. When the agent already holds a narrower grant on the same resource, the card leaves wider items unticked by default. Sandbox host registrations appear as cards too. Cards warn when approving would combine private access with web egress. Pending requests wait until the owner decides them. They are held only in memory, so a restart clears them. Cards older than 2 hours are grayed.
- **Agents, current:** Active grants with **Extend** (one more span of the original length) and **Revoke**, SSH sessions with **End**, approved hosts, and per-agent counts (`requests`, `granted`, `denied`, `refused`, `blocked`; the last two turn red when non-zero; counts reset on restart). Live updates arrive over SSE.
- **Setup:** Unified **Resources** editor with a preset picker (`speaker/presets.json`), blank kind templates, JSON config editor, secret inputs, and per-kind actions (such as **Connect OAuth**, browser **Open**/**View**/**Close**, and SSH host-key tools), alongside **Groups** and **Owner security**. **Activity** shows recent audit lines.
- Scripted form posts need an `Origin` header matching `PUBLIC_URL`; sign-in answers `303` with the session cookie and allows 5 failures per 15 minutes.

### Owner API and the Herdr mod

The Herdr mod reads pending requests and counts active grants through `/admin/api`. Owner scripts can use the same approval and revocation paths as the web forms.

| Route | Does |
| --- | --- |
| `POST /admin/api/signin` `{ "password" }` | `{ token, publicUrl }`; same check, rate limit and unlock as the form; token lives in memory for 12 hours. With `"remember": true` and Setup's Herdr option on, also `{ viewToken, level }` (see below) |
| `GET /admin/api/pending` | `{ pending: [card] }` with `items` carrying `key`, `grant`, `label`, `params`, `wider`, `warning`, `risk`, and `tier` |
| `GET /admin/api/active` | `{ grants: [{ id, key, kind, who, item, grant, label, readOnly, scopeLabel?, params, expiresAt, summary, reach, warning?, risk? }] }` |
| `POST /admin/api/requests/<id>/approve` `{ "duration": "2h", "shown": ["notes.read"] }` | approves the displayed keys that are still pending (`204`) |
| `POST /admin/api/requests/<id>/deny` | denies the card (`204`) |
| `POST /admin/api/grants/<id>/revoke` | ends the grant (`204`) |
| `POST /admin/api/grants/<id>/extend` | extends the grant |
| `GET /admin/api/events` | server-sent events announcing changes |

To approve a card, put each displayed item’s `key` in the `shown` array. For example, if the owner saw only `notes.read`, a later addition to the card stays pending. Rebuild the Herdr mod with `mise run herdr:build` when updating Speaker so it sends these keys.

Every route except sign-in takes only `Authorization: Bearer <token>`. Finer decisions (unticking items, Setup) stay in `/admin`.

`✧` **Remembered tokens.** Setup has a three-level option, off by default: *Off*, *Herdr can always see requests*, *Herdr can see and decide*. Above Off, a sign-in with `"remember": true` also returns a long-lived **view token**. It is accepted only for `GET` on `pending`, `active` and `events`; anything else is refused with `403` and audited (`herdr_view_token_refused`). At the top level the returned `token` is itself long-lived (the **decide token**) and can do everything a 12-hour token can. Only their hashes are kept, inside the encrypted store, so they survive restarts. Lowering the level, changing the password or **Sign Herdr out** in Setup revokes them at once, and a new remembered sign-in replaces the old ones (one Herdr at a time). Issue and revoke are audited (`herdr_tokens_issued`, `herdr_tokens_revoked`).

**Installing the mod.** From the repository root: `mise run herdr:build` (`main.js` is built, not committed), then `ln -s "$PWD/herdr/mods/speaker" ~/.config/herdr-app/mods/speaker`, then `herdr-app check ~/.config/herdr-app/mods/speaker` (source is `herdr/mods/speaker/main.ts`). The mod does not place itself anywhere in the layout (`"place": "none"`). Copy `herdr/layouts/main-speaker.json` (Herdr's `main` plus a Speaker section under Agents in the sidebar) to `~/.config/herdr-app/layouts/`, or add `{"id":"speaker","type":"block","size":{"weight":0.6},"min":70,"content":{"mod":"speaker","props":{"part":"side"}}}` to the `sidebar-lists` column of another layout. For a key, add `"global": { "alt-s": "speaker.open" }` to `~/.config/herdr-app/keys.json`; the command palette has Speaker: approvals, new agent and sign in. In the inbox's Connections enter speaker's URL (a tailnet address that skips a reverse proxy's login works), bottle's control URL and, when bottle runs on another Herdr machine, that machine's name; then sign in.

**Using it.** The sidebar shows the waiting count and one row per bottle agent. Open the inbox to read why each agent is waiting. **Review in browser** (`r` for the first request) opens the matching approval card at the public address. Running agents show an access count. **Open in browser** opens the agent’s grants, expiry times, and revocation controls in `/admin`. The inbox also has **Join** and **Stop and archive** for running agents, **Open archive** for the last five finished agents, and **New agent** (`n`) for launching a template. The mod records recent calls in `~/.config/herdr-app/speaker.log`.

**Where Herdr saves tokens.** With remembered access enabled, Herdr stores a view token on Linux in `~/.config/herdr-app/speaker.view` (mode 0600). On macOS it uses the Keychain, and on Windows it uses DPAPI. On those two platforms, choosing *see and decide* saves the decide token instead.

**Known limitation.** Turning remembered access off prevents Speaker from issuing long-lived tokens. The current mod can still save the 12-hour sign-in token, including in the plain-text Linux file. Anyone who can read that token can approve requests until it expires or the session ends. Changing the owner password ends all sessions.

## Troubleshooting

_AI-drafted_

`mise run init check` tests Docker, ports, speaker and bottle in one go and names the fix for each failure. The symptoms below are what agents and the owner see. The quoted words are speaker's own messages (`messages.md`).

| Symptom | Cause | Fix |
| --- | --- | --- |
| "Speaker is locked" (`503`), or "Speaker restarted: sign in at /admin to unlock" | Speaker starts locked and every restart locks it again | Sign in at `PUBLIC_URL/admin`, or set up an unlock option ([Unlocking after a restart](#unlocking-after-a-restart)) |
| "Speaker has no owner password yet" | First run in Docker, before anyone opened `/admin` | Open `PUBLIC_URL/admin` and choose the password |
| "This token is not enrolled for this address" | The agent was never enrolled, was removed, or calls from another address than it enrolled from | Enroll again (`GET /_speaker/help`, step 1) |
| "The owner revoked this agent" | The owner pressed Revoke | Stop and tell the owner; do not enroll again unasked |
| "The owner has not approved this sandbox host yet" | `bottle register` ran but no one approved the card | Approve the host card in `/admin` |
| "This sandbox host token was registered from another address" | The host's address changed (new network, VPN, container) | `bottle register` again, then approve the new card |
| "`<item>` needs the owner's approval" | Nothing is wrong: the request waits for a card to be decided | Approve in `/admin`; the agent retries with `Speaker-Wait` |
| "no grant covers `<host>`" (proxy) | The agent holds no grant for that host | Ask for `<resource>.read`, `.write` or `site:<host>` |
| "`<service>` has no key configured yet" | The resource exists but its credential was never entered | Enter the key in `/admin` Setup |
| "`<service>` did not answer" | The upstream service is down or unreachable from speaker | Check the service and its `baseUrl` from the speaker machine |
| "Too many enrollments from this network" | More than 20 enrollments in 15 minutes | Wait a few minutes; enroll once per machine |
| Speaker will not start: address already in use | `PORT`, `PROXY_PORT` or `SSH_PORT` is held by another program | `mise run init check` names the port; stop that program, or change `.env` and recreate the container |

## Security model and design

_AI-drafted_

**Principles.** The owner grants everything: no agent, rule or timer creates or lengthens access, except reads of `http` resources the owner marked `readPolicy: "open"`. Agents never hold the owner's keys. Agents ask for the minimum, with a reason; groups make review easier, not access wider. One call should be enough when `Speaker-Reason` and `Speaker-Wait` are provided, and failures say what to do next (`403` scope refusals name `held`, `failed`, `need`, and `hint`). Speaker or the sandbox host enforces limits, not configuration on each target. Only settings, encrypted credentials, the append-only log (which never contains keys or request bodies) and the state below reach disk. Requests, sessions and counts are held in memory. Enrolled agents, sandbox host records (token hashes, in `hosts.json`), host approvals and live non-browser grants are saved in `state.json` and `hosts.json`, so they carry on after a restart and unlock. Agents ask again only for pending requests and sessions.

**Keys.** All values (`credentials` for `http` tokens/keys, OAuth `clientSecret` & `refreshToken`, `github_app` `privateKeyPem`, `secret` values, speaker's SSH key, the proxy CA) are sealed with one random data key (AES-256-GCM), wrapped by a key derived from the owner password (scrypt); no password hash is stored. Speaker starts **locked**: until the owner sets a password and signs in, agent, sandbox-host, proxy and certificate calls answer `503 locked` and `/admin` shows only sign-in. Values exist in clear only in memory. A copied disk or backup reveals no values. An attacker who takes over the running process can read them, so keep grants short and target accounts limited. Changing the password re-wraps the data key. A forgotten password means deleting `store.json` and entering every key again (and re-adding speaker's SSH key on targets); `config.json` holds no secret values and can be shared.

**Tokens and addresses.** Agent and sandbox-host tokens are random, stored as SHA-256 hashes and bound to the address they enrolled or registered from (the socket address, or the last `X-Forwarded-For` entry when the peer is `TRUSTED_PROXY`). Enrolment is unauthenticated but rate limited (20 per 15 minutes in total) and refuses malformed hashes and the empty token's hash. An agent stays valid while it holds a grant or called in the last 7 days. **Revoke agent** ends its token and grants; the token then answers `denied` ("stop"), and asking again takes a new token that reaches the owner as a new agent. On one laptop every local client shares one address, so there the address binding protects against accidents and keeps a record, but does not stop a hostile agent running as the owner.

**Approval.** Only `/admin`, behind the owner's sign-in (HttpOnly, SameSite=Strict session cookie, Secure over HTTPS) with same-origin checks (Fetch Metadata, or an `Origin` matching `PUBLIC_URL`); do not disable them or add wildcard origins. Network identity such as a tailnet login is never accepted as the owner, because agents on the owner's machines share it. Plain HTTP from another machine works, with a warning on the sign-in page. Card details from the agent are shown as claims; the source address and fingerprint are speaker's own. A direct agent running as the owner's user on the Herdr machine could read the mod's stored token.

**Changes to grants.** Speaker checks grants when the owner edits resources and when the vault unlocks. Removing a resource or a scope used by a grant ends that grant. For example, renaming `repo` to `project` revokes an existing grant for `repo=org/notes`. Speaker also revokes a grant if its destinations expand beyond those the owner approved. Changes to the rules inside an existing scope can still change what a grant allows. Revoke affected grants before widening those rules.

Speaker saves enrolled agents, revocations, host approvals and active non-browser grants in `DATA_DIR/state.json`. Pending requests and live SSH and browser sessions end on restart.

**Sandbox hosts.** A host (`bottle`) registers unauthenticated, which only adds a pending card, and the owner approves it. Approving removes any older host with the same name and address, with its tokens and agents. The host record and its approval are saved, so a restart needs only the owner's unlock. `bottle` does not stop when speaker is unreachable: grants drop after 30 seconds and agents wait. Per run the host creates an agent (the template's items become its first request), and speaker binds the agent's token to the host's address. The host keeps a WebSocket open to speaker, receives every grant and revocation (`proxyHosts` for `http` proxy hosts, `site`, `folder`, `mcp`, `ext`), applies it in the VM and reports what is in force. After 30 seconds without hearing from speaker, it drops its agents' grants. An extension's sites end with the extension's grant unless the agent asked for them itself.

`✧` **Host self-requests.** An approved host may also hold grants for itself, by kind: `http` and `secret` resources only (the kinds speaker proxies as a service; `site`, `ext`, `mcp`, `folder`, `schedule`, `ssh` and `browser` only mean something inside an agent VM). It sends `POST /_speaker/requests` with its host token and no `agentId`, the owner sees a card naming the host as the asker, and after approval the host calls `$SPEAKER_URL/<id>/<path>` (or `GET /_speaker/secrets/<id>`) with the same token. Durations are the normal ones, the grant shows on the host's row in **Agents** with **Revoke**, and audit events name `host` instead of `agent`.

**What agents can see.** Anyone who can reach speaker can enrol, so lists shown to agents are shown to the whole network. Listed resources (`http`, `secret`, `browser`) whose admission is not `never`/`unavailable` are shown; `ssh` and `folder` resources are never listed (names come from the owner or the task, and groups show only counts for hidden kinds). For `http` resources with `hosts` + `env`, agents only ever receive ephemeral per-grant `spk_` placeholders. Sandboxed agents also see the host's in-VM MCP servers and extensions.

**Proxy boundary.** Speaker keeps each reverse-proxied request on the resource's origin and under its base path. Before adding the credential it strips caller credentials, cookies, proxy identity, hop-by-hop headers, and method-override headers. It streams replies, returns upstream redirects without following them, and redacts a `path` credential from replies and logs. It checks read/write, `policy`, `ambientRead`, and scope parameters on every call. Response bodies stream through without filtering.

**Limits.** Speaker cannot stop an agent misusing access it was granted, and revocation cannot undo completed operations or reliably cancel a request already forwarded. Speaker checks every value of a repeated query parameter. It forwards the original request body, so an upstream that interprets duplicate JSON keys or letter case differently may read a different value. On `folder` shares, a change by another process between SFTP check and operation could escape the share. An agent with its own upstream credentials or a local vault mount bypasses speaker; remove those routes if speaker must control all access. For these reasons, keep grants short, upstream tokens least-privilege and target accounts limited. Everything is logged, and revoking takes one click.

## Deploy on Fly.io

_AI-drafted_

To run a personal HTTPS Speaker instance on Fly.io (~$3/mo, instant iPhone PWA push, reachable from Claude Code anywhere):

```sh
cp speaker/fly.toml.example speaker/fly.toml   # set `app` and `PUBLIC_URL`
fly apps create <your-app>
fly volumes create speaker_data --size 1 --region sjc -a <your-app>
fly secrets set ENROLL_TOKEN="$(openssl rand -hex 24)" -a <your-app>
fly deploy -c speaker/fly.toml
```

Open `https://<your-app>.fly.dev/admin` to set the owner password. Agents enrolling against a public URL must pass `SPEAKER_ENROLL_TOKEN` (sent as `Speaker-Enroll-Token`). `BROWSER_BROKER=0` disables Chromium so Speaker runs cleanly in 512 MB RAM; `TRUSTED_PROXY=fly` reads client IPs from `Fly-Client-IP`.
