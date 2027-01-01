---
name: speaker-creds
description: "Get timeboxed, owner-approved access through speaker-creds: HTTP APIs, MCP servers, CLI tokens (HTTPS_PROXY), SSH hosts, shared folders, plain secrets, and signed-in browsers. Use when a task needs an API key, token, SSH, folder, signed-in site, or hits 401/403."
---

# `✍︎` speaker-creds

Speaker for the creds lets you give agents time-limited access to resources and APIs without sharing the underlying credentials.

---

`speaker-creds` (`$SPEAKER_URL`) holds the owner's keys and proxies requests so real credentials stay off this machine. Keep your bearer token out of output. *(Inside a bottle VM, use `request_capability` and `speaker` instead.)*

## 1. Enroll once

```sh
curl -fsSL "$SPEAKER_URL/_speaker/enroll.sh" |
  sh -s -- "<task in <=8 words>" "<model · app>"
```

Writes `${XDG_STATE_HOME:-$HOME/.local/state}/speaker/header` (`Authorization: Bearer <token>`, mode 600), prints the catalog, and (if enabled) installs `ca-bundle.pem` + `with-proxy`. If `ENROLL_TOKEN` is set on the server, export `SPEAKER_ENROLL_TOKEN` first.

*No POSIX shell?* Generate 32 random hex bytes `t`, `POST {"label":"<task>","agent":"<model · app>","tokenHash":"<sha256-hex(t)>"}` to `$SPEAKER_URL/_speaker/agents`, then call `$SPEAKER_URL/_speaker/catalog?format=text` with `Authorization: Bearer <t>` (or `x-api-key: <t>`).

Send `Speaker-Agent: <short-task-id>` on every call so the owner can tell tasks apart on approval cards.

## 2. Request access and call a service

```sh
H="${XDG_STATE_HOME:-$HOME/.local/state}/speaker/header"

# Ask explicitly (recommended; Speaker-Wait holds up to 120s):
curl -s -m 70 -H @"$H" -H 'Speaker-Agent: <task-id>' \
  -H 'Speaker-Wait: 60' -H 'content-type: application/json' \
  -d '{"want":["<resource>.read"],"reason":"<one sentence>","duration":"2h"}' \
  "$SPEAKER_URL/_speaker/requests"

# Or call directly (add Speaker-Reason + Speaker-Wait to file a card inline):
curl -s -H @"$H" -H 'Speaker-Agent: <task-id>' \
  "$SPEAKER_URL/<resource>/<path>"
```

- **`want` items:** shorthand `"<resource>.<action>"` (e.g. `notes.read`, `github.write`, `homelab.run`, `amazon.use`), `"group:<name>"`, or scoped JSON `{"resource":"gitlab","action":"write","project":"org/app","max":40}`. Only HTTP, browser and secret grants support `max`.
- **Durations:** `30m` | `1h` | `2h` | `1d` | `30d`. Repeating the same items joins an existing pending card.

## 3. Resource reference

Fetch `GET /_speaker/catalog?format=text` for available actions and scoped examples on this installation. The JSON catalog includes usage details for held grants.

| Need | Grant | Usage |
| --- | --- | --- |
| HTTP API / LLM SDK | `<id>.read` / `.write` | `$SPEAKER_URL/<id>/<path>` (`GET /_speaker/help/<id>` for notes) |
| Remote MCP | `<id>.read` / `.write` | Point MCP client at `$SPEAKER_URL/<id>` with `Authorization` |
| CLI token (`HTTPS_PROXY`) | `<id>.read` / `.write` | Read `spk_...` from catalog, run `with-proxy <ENV>=<placeholder> <cmd>` |
| Plain secret | `<id>.read` | `GET $SPEAKER_URL/_speaker/secrets/<id>` (never log or write to disk) |
| Signed-in browser (wait for the owner to share a saved login) | `<id>.use` | `POST $SPEAKER_URL/_speaker/browser/<id>` with `{"args":["snapshot","-i"]}` → `click`, `fill`, `type`, `press`, `scroll`, `wait`, `open`, `get`, `screenshot` |
| SSH / folder | `<target>.run`, `<share>.read`/`.write` | Pass `"sshKey":"<ed25519-pub>"` in request; use exact commands from catalog (`ssh`/`folder` names are unlisted) |
| Bundle | `group:<name>` | Grants all items in the group on one card |

## 4. Troubleshooting

Errors return JSON `{ error, message, next?, tell_user? }`:

- `enroll` (`401`): missing or unknown token — enroll again.
- `approval_required` (`403`): `POST /_speaker/requests`, retry with `Speaker-Reason` + `Speaker-Wait: 60`, or share `tell_user`.
- `denied` (`403`): refused, blocked by policy, or outside scope (`held`/`failed`/`need`/`hint` explain why; honor `retry_after`).
- `conflict` (`409` browser) / `locked` (`503`) / `no_key` (`503`): share `tell_user` so the owner can open, unlock, or configure it.
- Upstream `404` includes `Speaker-Upstream`, `Speaker-Upstream-Path`, and `Speaker-Note`.
