---
name: access-and-creds
description: "Get owner-approved safe, controlled and timeboxed access through speaker-for-the-creds: local and remote APIs (Obsidian, Home Assistant, ...), MCP servers, SSH hosts, folders, logged-in websites, and secrets such as GitHub tokens. Use when a task needs access, a credential, API key, token, SSH or `gh` you lack, or a call returns 401 or 403."
metadata:
  version: "13"
---

# Speaker-for-the-creds instructions for agents

Speaker keeps and controls the owner's keys and makes calls for you, so you never need a key yourself. Your token is a temporary credential: keep it out of output. (Inside a bottle sandbox you have the `speaker` command and `request_capability` instead of this page.)

## Start

1. Enrol once per machine (label: the task in at most 8 words):
   `curl -s $SPEAKER_URL/_speaker/enroll.sh | sh -s -- "<label>" "<agent/model · app on machine>"`
2. Call what you need. `Speaker-Wait: 60` asks the owner if you lack access and holds the call until they decide:
   `curl -s -H @"${XDG_STATE_HOME:-$HOME/.local/state}/speaker/header" -H 'Speaker-Agent: <your name>' -H 'Speaker-Wait: 60' -H 'Speaker-Reason: <one sentence>' --max-time 70 "$SPEAKER_URL/<service>/<path>"`

- Name yourself once per task, a short name plus a nonce (`openssl rand -hex 3`), such as `tests-fix-3fa2c1`, and send it as `Speaker-Agent` on every call; the owner sees it on approval cards.
- Enrolling prints what the owner offers here, by kind; `GET $SPEAKER_URL/_speaker/catalog?format=text` prints it again (without `format`, as JSON with what you hold); `GET $SPEAKER_URL/_speaker/help/<service>` gives one service's usage.

## What you can get, and how

| You need | Ask for | Then |
| --- | --- | --- |
| An HTTP API (notes, home automation, models) | `<service>.read`, or `.full` to change things | Call `$SPEAKER_URL/<service>/<path>` as above |
| A remote MCP server | `<service>.read` (`.full` for tools that change things) | Point your MCP client at `$SPEAKER_URL/<service>` with your header file's `Authorization` |
| A token for a CLI (`gh`, `git`) | `secret:<NAME>` | See Secrets: speaker swaps the real token in on the way out |
| A one-time value (a Wi-Fi password) | `secret:<NAME>` marked `release` | `GET $SPEAKER_URL/_speaker/secrets/<NAME>`; keep it out of files and output |
| Commands on a machine | `ssh:<target>` | See Folders and SSH |
| Files in a folder | `folder:<share>` (`:rw` to change) | See Folders and SSH |
| A website the owner is signed in to | `browser:<site>` | See Browser sites |

Folder and SSH names are not listed: use the exact name from your task.

## When a call fails

Errors are JSON with `error`, `message`, and often `next` (the step that follows) and `tell_user` (a line for the user).
- `enroll`: no header file or unknown token. Enrol again.
- `approval_required`: the owner has not decided. Repeat with `Speaker-Wait: 60`.
- `denied`: the owner said no; `retry_after`, when present, is when speaker accepts a new request for it.
- A 404 with `Speaker-Upstream: <service>` is the service's own: a wrong path. `Speaker-Upstream-Path` shows the path speaker called; `Speaker-Note` has the owner's note for the service.

---

Reference. Read only the part you need.

## Set up (by hand)

The script above does this: `d="${XDG_STATE_HOME:-$HOME/.local/state}/speaker"`, make it mode 700; `t=$(openssl rand -hex 32)`; write `Authorization: Bearer $t` to `$d/header` (mode 600); POST `{"label","agent","tokenHash":sha256($t),"want":[]}` to `$SPEAKER_URL/_speaker/agents`. Then `GET $SPEAKER_URL/_speaker/catalog?format=text` with the header shows what is offered. On Windows do the same in PowerShell and call with `curl.exe -H "@$d\header"`. The token never leaves your machine, and works only from the address you enrolled from.

## Asking

A service call with `Speaker-Wait: 60` asks the owner for you. For several items, `POST $SPEAKER_URL/_speaker/requests` with `Speaker-Wait: 60` and `{"want":["<item>"],"reason":"<one sentence>","duration":"2h"}`. Items are as in the table above, plus `group:<name>` when you need three or more of a group's items. Durations: `30m`, `1h`, `2h`, `1d`, `30d`. Posting the same items again joins the pending request.

## Asking for a narrow scope

A service item may end in `[conditions]`, which the owner sees on the card. Tokens are space-separated: `[METHOD] /path/*/**`, `tool=a,b`, `max=N`, and `body.x`, `query.x`, `arg.x` with `=v1,v2`, `=!` (absent) or `=*` (anything). A call outside the scope answers `denied` naming the condition; ask again with a wider one.

- MCP: `mail.full[tool=search,send arg.labels=2026Job arg.to=!]`
- REST: `notes.full[POST /lists/*/items body.list=shopping max=20]`
- Paths and query: `notes.read[GET /vault/projects/** query.format=json]`

## Folders and SSH

Make a throwaway key once (`ssh-keygen -t ed25519 -N '' -f "$d/ssh_key"`) and send `"sshKey":"<ssh_key.pub>"` with your first request. After approval the catalog lists complete command lines under `ssh`: run its `knownHosts.save` once (with `<known_hosts>` as `"$d/known_hosts"`), then fill in `<key>`, `<known_hosts>`, `<command>`, `<file>`, `<path>`, `<mountpoint>`. Commands have no terminal (end a script with `'sh -s' <<'EOF'`). Folders: `sshfs`, else `sftp` or `scp` (not `rsync`, not `scp -O`). When a grant ends, the session stops.

## Secrets

Ask for `secret:<NAME>`. The catalog then shows `environment` (a placeholder, `HTTPS_PROXY`, `SSL_CERT_FILE`), the allowed hosts and the one-time `certificate` and `git` commands. Run those once, replace `<token>` in `HTTPS_PROXY` with the part of your header file after `Bearer `, and set the variables only on the command that needs them: `GH_TOKEN=<placeholder> HTTPS_PROXY=<value> SSL_CERT_FILE=<value> gh pr list`. Speaker swaps in the real token only for the allowed hosts. A secret marked `release` is read with `GET /_speaker/secrets/<NAME>`: the real value, so keep it out of files and output.

## Browser sites

A `browser:<site>` in the catalog's `browsers` is a website the owner signs in to by hand; you drive that session without seeing its login. `POST $SPEAKER_URL/_speaker/browser/<site>` with `{"args":["snapshot","-i"]}` answers the page as text with refs (`e1`); then `click <ref>`, `fill <ref> <text>`, `type <ref> <text>`, `press <key>`, `scroll <dir> [px]`, `wait <ref|ms>`, `open <url>` (only the site's domains), `back`, `forward`, `reload`, `get url|title|text [ref]`, or `screenshot` (a PNG). No argument may start with `-` (except snapshot's `-i`, `-c`). `conflict` means the owner has not opened the site.

## Other errors

`invalid`: fix the input (`next` says where to look). `not_found`: no such route or service. `rate_limited`: wait. `locked`: the owner has not signed in; tell the user. `no_key`: the service has no key; tell the user.
