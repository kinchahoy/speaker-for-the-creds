---
name: speaker-creds
description: "Get timeboxed, owner-approved access through speaker-creds: HTTP APIs (Obsidian, Home Assistant, ...), MCP servers, CLI tokens (GitHub), SSH hosts, shared folders, and signed-in browsers. Use when a task needs an API key, token, SSH, folder, signed-in site, or hits 401/403."
---

# speaker-creds

`speaker-creds` (`$SPEAKER_URL`) holds the owner's keys and proxies requests so real credentials stay off this machine. Keep your bearer token out of output. *(Inside a bottle VM, use `request_capability` and `speaker` instead of this page.)*

## 1. Enroll once per machine

**With a POSIX shell:**
```sh
curl -fsSL "$SPEAKER_URL/_speaker/enroll.sh" | sh -s -- "<task in <=8 words>" "<model · app>"
```
This writes `Authorization: Bearer <token>` to `${XDG_STATE_HOME:-$HOME/.local/state}/speaker/header` (mode 600) and prints what this speaker offers.

**Without `sh` (WASM, Python, JS, PowerShell):** generate 32 random hex bytes `t`, keep `Authorization: Bearer <t>` private (valid only from your IP), `POST {"label":"<task>","agent":"<model · app>","tokenHash":"<sha256-hex(t)>"}` to `$SPEAKER_URL/_speaker/agents`, then `GET $SPEAKER_URL/_speaker/catalog?format=text` with that `Authorization` header.

Pick one short task ID for this session (e.g. `obsidian-sync-4f9a`) and send it as `Speaker-Agent` on every call so the owner can tell tasks apart on approval cards.

## 2. Call or ask

```sh
H="${XDG_STATE_HOME:-$HOME/.local/state}/speaker/header"

# First call when you lack access (Speaker-Wait holds for that many seconds, up to 120, while the owner decides):
curl -s -m 70 -H @"$H" -H 'Speaker-Agent: <task-id>' \
  -H 'Speaker-Wait: 60' -H 'Speaker-Reason: <one sentence>' \
  "$SPEAKER_URL/<service>/<path>"

# Once granted, call directly:
curl -s -H @"$H" -H 'Speaker-Agent: <task-id>' "$SPEAKER_URL/<service>/<path>"
```

To request non-HTTP items — or several items on one card — `POST $SPEAKER_URL/_speaker/requests` with `-H @"$H" -H 'Speaker-Agent: <task-id>' -H 'Speaker-Wait: 60' -m 70` and `{"want":["<item>"],"reason":"<one sentence>","duration":"2h"}` (`30m` | `1h` | `2h` | `1d` | `30d`). Posting the same items again joins a pending card.

| Need | Item | How to use once granted |
| --- | --- | --- |
| HTTP API | `<service>.read` or `<service>.full` | Call `$SPEAKER_URL/<service>/<path>` (`GET /_speaker/help/<service>` for notes) |
| Remote MCP | `<service>.read` or `<service>.full` | Point MCP client at `$SPEAKER_URL/<service>` with your `Authorization` header |
| CLI token (`gh`, `git`) | `secret:<NAME>` | Run the one-time CA/git setup in `GET /_speaker/catalog`, put your bearer token into `<token>` in `HTTPS_PROXY`, and set `<ENV>`, `HTTPS_PROXY`, `SSL_CERT_FILE` on just that command |
| Plain secret (Wi-Fi, etc.) | `secret:<NAME>` (`release`) | `GET $SPEAKER_URL/_speaker/secrets/<NAME>` (real value: keep out of files and output) |
| Signed-in browser | `browser:<site>` | `POST $SPEAKER_URL/_speaker/browser/<site>` with `{"args":["snapshot","-i"]}` -> refs `@e1`, then `click @e1`, `fill @e2 <text>`, `type @e2 <text>`, `press <key>`, `scroll <dir> [px]`, `wait <@ref\|ms>`, `open <url>`, `back`, `forward`, `reload`, `get url\|title\|text [@ref]`, `screenshot` |
| SSH or shared folder | `ssh:<target>` or `folder:<share>[:rw]` | Generate `~/.local/state/speaker/ssh_key` (`ed25519`, empty passphrase), pass `"sshKey":"<pub>"` in your request, save `knownHosts` once, and run the exact `ssh`, `sshfs`, `scp`, or `sftp` lines in `GET /_speaker/catalog` |
| Bundle (>=3 items) | `group:<name>` | Grants all items in the group on one card |

`ssh:` and `folder:` names are unlisted — ask using the exact name from your task.

## 3. Narrow scopes & errors

- **Narrow a service grant** with `[conditions]`: `[METHOD] /path/*/**`, `tool=a,b`, `max=N`, and `body.x` / `query.x` / `arg.x` with `=v1,v2`, `=!` (absent), or `=*` (any). Examples: `notes.full[POST /lists/*/items body.list=shopping max=20]`, `mail.full[tool=search,send arg.to=!]`.
- **Errors** return JSON `{ error, message, next?, tell_user? }`:
  - `enroll` (401): missing or expired token (restarts clear grants) — enroll again.
  - `approval_required` (403; 401 for a sandbox host the owner has not approved): repeat with `Speaker-Wait: 60`, or share `tell_user`.
  - `denied` (403): refused by the owner, not granted, unavailable, revoked, or outside `[conditions]`. `message` says which; wait for `retry_after`, if given, before asking again.
  - Upstream `404` carries `Speaker-Upstream: <service>`, `Speaker-Upstream-Path`, and `Speaker-Note`.
  - `conflict` (409 on browser) / `locked` (503) / `no_key` (503): share `tell_user` so the owner can open, unlock, or configure it.
