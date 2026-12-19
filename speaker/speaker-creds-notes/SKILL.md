---
name: speaker-creds-notes
description: "Write the `notes` text for one speaker-creds resource in config.json: the short how-to that every agent holding the resource reads. Use when adding a resource or preset, or when an agent needed retries to use one."
---

# `✧` speaker-creds-notes

Write `notes` for one resource. The reader is a small model that will copy the lines it is given and will not read API docs. Lines are written once, as `speaker` commands: speaker rewrites them into curl for agents that call it directly, so write nothing for them. Input: a resource id, and optionally a docs or OpenAPI URL.

## 1. Gather

1. The resource in `DATA_DIR/config.json` (or `speaker/presets.json`): `kind`, `baseUrl`, `hosts` + `env`, `mcp`, `read`, `readPolicy` / `writePolicy`, `scopes`. Note three things:
   - **Path prefix.** An agent's path is added to `baseUrl`. If `baseUrl` ends in `/api/services/todo`, the agent writes `<id>/get_items`, not the upstream path.
   - **What counts as read.** GET, HEAD, OPTIONS and the `read` list. Everything else needs `<id>.write`.
   - **How it is called.** `baseUrl`: `speaker <id>/<path>`. `hosts` + `env` and no `baseUrl`: the service's own CLI with the token variable. `mcp`: tool calls.
2. The service's API: the given URL, else its published OpenAPI or docs. Take only method, path, required headers, required body fields and the response shape of the calls picked in step 2.
3. `bottle/prompts.md` (parts `briefing`, `granted-*`) and `service_help` in `speaker/messages.md`: what the agent is already told. Do not repeat it.
4. Read-only probes are allowed when the owner is in the session: run each read line once through speaker to confirm it, including the bare `speaker <id>/` when `baseUrl` ends in a folder (does it list it?). Never run a write line. Without probes, say which lines are unverified in the report.

## 2. Pick the calls

List what an agent holding this resource is for (the title, the old notes and the grant scope say). Keep the 2 to 5 calls that cover it. Leave the rest of the API out; one closing pointer to a spec is enough when the service serves one.

Several resources over one service (a whole vault plus folder-scoped ones): each note stands alone with its own lines to copy, since an agent may hold only one of them. Keep the shared lines word for word the same across them, and end the narrow ones with one sentence naming the wider resource.

## 3. Write

Plain text, no heading, ASCII only, in this order:

```
<What it is, in the owner's terms. One sentence, 160 characters at most, no "e.g.".> <One sentence on the rule every call shares, if there is one.>
- <Task in 2-4 words>: <exact line to copy>
- <Task>: <exact line to copy>
  <What comes back, only if the agent must pick a field out of it.>
<Gotchas: one sentence each, the thing that fails and what to do instead.>
<What this resource cannot do, and where that lives instead.>
```

- A line to copy is complete: method, path under the id, every required header, a body with real field names. Placeholders are `<lower-case words>`; nothing else is left to fill in.
- For a file the agent will edit, give the read line as `speaker <id>/<path> > <local file>` and the write line as `@<local file>`.
- A body that is `@file` needs no Content-Type header when the extension is .md, .txt, .json, .html or .csv; other types and inline bodies are sent as JSON unless a `-H 'Content-Type: ...'` says otherwise.
- Put the most common call and its required header in the first 500 bytes: speaker replays those after a failed call.
- One way to do each task. Short common words. Say "the owner", not "you" for the human.

## 4. Never

- Secrets, tokens, real hostnames, LAN IPs, private domains, the owner's file or list names (use `<list>`).
- What speaker already says: the `speaker` flag syntax, how to ask for a grant, grant ids and expiry, that the credential is added.
- Why the resource is set up this way, or security reasoning. That is for the owner and belongs in the README.
- A call the grant cannot make (check `scopes` and the base path).

## 5. Check

- Size: budget 400 to 600 bytes, cap 800 (`printf %s "$notes" | wc -c`). First sentence 160 characters or less. Over 600 with every call needed is fine; over 800, drop the least used call (it can be asked about) rather than shorten the lines.
- Read only the notes plus the briefing, as a model that knows nothing about this service. For the main task, is there one line to copy with only `<placeholders>` to fill? Would the first try send the right method, header and body? If not, fix the line, do not add explanation.
- Every path, header and field is from the spec or a probe. Mark anything that is not with `(unverified)` in the report, not in the notes.

## 6. Report

Give the owner the old and new text with byte counts, the unverified items, and the JSON-escaped string to paste. Do not edit `config.json` or `presets.json` unless asked.
