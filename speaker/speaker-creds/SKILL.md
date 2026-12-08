---
name: speaker-creds
description: "Get timeboxed, owner-approved access through speaker-creds: HTTP APIs, MCP servers, CLI tokens (HTTPS_PROXY), SSH hosts, shared folders, plain secrets, and signed-in browsers. Use when a task needs an API key, token, SSH, folder, signed-in site, or hits 401/403."
---

# speaker-creds

`speaker-creds` (`$SPEAKER_URL`) holds the owner's keys and proxies requests so real credentials stay off this machine. Keep your bearer token out of output. *(Inside a bottle VM, use `request_capability` and `speaker` instead of this page.)*

## 1. Enroll once per machine

**With a POSIX shell:**
```sh
curl -fsSL "$SPEAKER_URL/_speaker/enroll.sh" | sh -s -- "<task in <=8 words>" "<model · app>"
```
This writes `${XDG_STATE_HOME:-$HOME/.local/state}/speaker/header` (`Authorization: Bearer <token>`, mode 600), `ca-bundle.pem`, and the `with-proxy` wrapper, then prints what this speaker offers.

**Without `sh` (WASM, Python, JS, PowerShell):** generate 32 random hex bytes `t`, keep `Authorization: Bearer <t>` private (valid only from your IP), `POST {"label":"<task>","agent":"<model · app>","tokenHash":"<sha256-hex(t)>"}` to `$SPEAKER_URL/_speaker/agents`, then `GET $SPEAKER_URL/_speaker/catalog?format=text` with that `Authorization` header.

Pick one short task ID for this session (e.g. `notes-sync-4f9a`) and send `Speaker-Agent: <task-id>` on every call so the owner can tell tasks apart on approval cards.

## 2. Call or ask

```sh
H="${XDG_STATE_HOME:-$HOME/.local/state}/speaker/header"

# Ask explicitly (recommended; Speaker-Wait holds up to 120s for the owner's decision):
curl -s -m 70 -H @"$H" -H 'Speaker-Agent: <task-id>' -H 'Speaker-Wait: 60' \
  -H 'content-type: application/json' \
  -d '{"want":["<resource>.read"],"reason":"<one sentence>","duration":"2h"}' \
  "$SPEAKER_URL/_speaker/requests"

# Or ask inline on an HTTP call (Speaker-Reason is required to file a card; optional Speaker-Grant narrows it):
curl -s -m 70 -H @"$H" -H 'Speaker-Agent: <task-id>' \
  -H 'Speaker-Reason: <one sentence>' -H 'Speaker-Wait: 60' \
  "$SPEAKER_URL/<resource>/<path>"

# Once granted, call directly:
curl -s -H @"$H" -H 'Speaker-Agent: <task-id>' "$SPEAKER_URL/<resource>/<path>"
```

Each entry in `want` is either:
- **Shorthand:** `"<resource>.<action>"` (e.g. `notes.read`, `notes.write`, `github.read`, `homelab.run`, `amazon.use`, `home_wifi.read`), `"site:<host>"`, `"ext:<id>"`, `"mcp:<id>"`, or `"group:<name>"`.
- **Structured JSON** (for scoped or call-capped grants): `{"resource":"gitlab","action":"write","project":"myorg/payments","max":40}` — check `GET /_speaker/catalog` for each resource's `actions` and `params`.

Durations: `30m` | `1h` | `2h` | `1d` | `30d`. Posting the same items again joins an existing pending card.

| Need | Grant | How to use once granted |
| --- | --- | --- |
| HTTP API | `<id>.read` / `<id>.write` | Call `$SPEAKER_URL/<id>/<path>` (`GET /_speaker/help/<id>` for notes) |
| Remote MCP | `<id>.read` / `<id>.write` | Point MCP client at `$SPEAKER_URL/<id>` with your `Authorization` header |
| CLI token (`HTTPS_PROXY`) | `<id>.read` / `<id>.write` | Read placeholder (`spk_...`) from `GET /_speaker/catalog`, then run `~/.local/state/speaker/with-proxy <ENV>=<placeholder> <cmd>` (never export `HTTPS_PROXY` globally) |
| Plain secret | `<id>.read` | `GET $SPEAKER_URL/_speaker/secrets/<id>` (real value: keep out of files and output) |
| Signed-in browser | `<id>.use` | `POST $SPEAKER_URL/_speaker/browser/<id>` with `{"args":["snapshot","-i"]}` -> refs `@e1`, then `click @e1`, `fill @e2 <text>`, `type @e2 <text>`, `press <key>`, `scroll <dir> [px]`, `wait <@ref\|ms>`, `open <url>`, `back`, `forward`, `reload`, `get url\|title\|text [@ref]`, `screenshot` |
| SSH or shared folder | `<target>.run`, `<share>.read`/`.write` | Generate `~/.local/state/speaker/ssh_key` (`ed25519`, empty passphrase), pass `"sshKey":"<pub>"` in your request, save `knownHosts` once, and run the exact commands in `GET /_speaker/catalog` |
| Bundle | `group:<name>` | Grants all items in the group on one card |

`ssh` and `folder` names are unlisted — ask using the exact name from your task.

## 3. Self-limiting & errors

- **Single-call self-limiting:** Send `Speaker-Grant: <shorthand or JSON>` on an HTTP call to restrict that call to a narrower subset of a held grant.
- **Errors** return JSON `{ error, message, next?, tell_user? }` (scope refusals return `{ error: "denied", held, failed, need?, hint? }`):
  - `enroll` (401): missing or expired token (restarts clear grants) — enroll again.
  - `approval_required` (403; 401 for an unapproved sandbox host): `POST /_speaker/requests`, or retry with `Speaker-Reason` + `Speaker-Wait: 60`, or share `tell_user`. Calls without `Speaker-Reason` do not create an approval card.
  - `denied` (403): refused by owner, blocked by policy, or outside grant scope (`held`/`failed`/`need`/`hint` explain why). Respect `retry_after` if present.
  - Upstream `404` carries `Speaker-Upstream`, `Speaker-Upstream-Path`, and `Speaker-Note`.
  - `conflict` (409 on browser) / `locked` (503) / `no_key` (503): share `tell_user` so the owner can open, unlock, or configure it.
