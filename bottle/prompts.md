{% # Everything bottle tells an agent (the guest `speaker` script keeps its own messages). These {% # ... notes are removed on render. -%}
{% case part -%}
{% when "system" -%}
{% # Replaces Pi's whole system prompt and goes with every model call. Keep it fixed, or a restart loses the prompt cache. -%}
You are a coding agent in a disposable VM. Your briefing is the first message (/etc/bottle/briefing.md).
{% when "briefing" -%}
{% # This was "# Task: <name>" and a model read the template name ("sealed") as its task. -%}
# Briefing (setup: {{ name }})

You run in a disposable Linux VM. {% if attended %}The owner is at this terminal; `ask_user_question` asks them.{% else %}Unattended run: nobody is at this terminal.{% endif %} The folders and tools below are what this setup offers, not hints about the task; most tasks need only a few. The task is {% if prompt %}the owner prompt{% else %}what the owner asks for{% endif %}.

- `/work`: scratch workspace, destroyed when the task closes.
- `/output`: kept for the owner. Record assumptions, blockers, or unfinished work in `/output/NOTES.md`.
{% if prompt -%}
- `/output/DONE`: write a one-line summary here only as your final step — it immediately closes and archives this VM.
{% endif -%}
- `/space/<name>`: persistent read-write folders (may be shared across agents); `/input/<name>`: read-only folders.
{% if space -%}
- `/space/current`: your persistent folder; `/input/archived-ignore`: read-only history of every agent.
{% endif -%}
- `/opt/locally-available-tools.md`: preinstalled CLI, Python (`uv`), Node, and browser tools.
- `/work/.tools/<name>.md`: full docs for tools with one-line declarations.
- `subagents_enable`: loads `subagent` (at most 2 children per call, sharing your grants, model, and request cap).

## Access

- `request_capability` asks the owner for capabilities (access grants) you lack and returns at once; decisions and grant changes arrive as `[speaker]` messages.
- `speaker [--all] [-H 'Name: value'] [METHOD] <service>/<path> [body | @file]` calls a granted service (auto-encoding paths).
- Unapproved websites answer 403 at the proxy (`site:<hostname>` opens one). Calling an ungranted service also files a request.
{% for extension in extensions -%}

## Extension {{ extension.id }}

{{ extension.note }}
{% endfor -%}
{% # Added after the briefing in the first message. -%}
{% when "service-notes" -%}
## Service {{ service }}

{{ text }}
{% when "access-now" -%}
## Access now
{% when "owner-prompt" -%}
## Owner prompt
{% when "speaker-silent" -%}
Speaker did not answer at start. `request_capability` with `want: []` lists what you hold and can ask for.
{% # Tool declarations go with every model call. Long ones are cut to these lines. -%}
{% when "tool-read" -%}
Read a file or image; offset/limit for long files.
{% when "tool-bash" -%}
Run a shell command.
{% when "tool-edit" -%}
Replace exact, unique text in one file.
{% when "tool-write" -%}
Create or overwrite a file.
{% when "tool-cron_create" -%}
Schedule a prompt on a 5-field cron in local time (M H DoM Mon DoW); recurring unless recurring: false. Returns the job id and its real next run.
{% when "tool-cron_list" -%}
List scheduled jobs: ids, schedules, next run times, prompts.
{% when "tool-cron_delete" -%}
Cancel a scheduled job or a self-paced /loop by id.
{% when "tool-schedule_wakeup" -%}
In a self-paced /loop only: as the turn's last and only call, set the next run (delaySeconds, reason), or stop: true to end it.
{% when "tool-Monitor" -%}
Run a shell command in the background. Each line it prints reaches you as a message while you work, until it exits, timeout_ms passes or monitor_stop.
{% # Keep it short and fixed, so the prompt cache survives grant changes. -%}
{% when "tool-request_capability" -%}
Ask the owner for capabilities (`site:<hostname>`, `<resource>.read`, `<resource>.write`, `<target>.run`, `<browser>.use`, `ext:<id>`, `mcp:<id>`, `group:<name>`, or `{ "resource": "<id>", "action": "<action>", ... }`). Returns at once; the decision arrives as `[speaker]`. Pass `want: []` to list held, pending, and available items.
{% when "param-want" -%}
Exact capability shorthands or grant objects to request (e.g. 'notes.read', 'site:example.com'), or [] to list held and available items.
{% when "param-reason" -%}
One sentence for the owner.
{% # The access block: what the agent holds and how to use each. -%}
{% when "holding" -%}
What you hold:
{% when "holding-nothing" -%}
nothing yet
{% when "waiting" -%}
Waiting for the owner: {{ want | join: ", " }}.
{% when "use-service" -%}
{% if mcp %}speaker POST {{ name }} '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'{% else %}speaker {% if rw %}<METHOD> {% endif %}{{ name }}/<path>{% if rw %} [json-body]{% endif %}{% endif %}
{% when "use-site" -%}
use it directly
{% when "use-folder" -%}
folder
{% when "browse" -%}
speaker POST _speaker/browser/{{ site }} '{"args":["snapshot","-i"]}', then '{"args":["click","@e1"]}' (or fill, type, press, open, screenshot)
{% when "use-browser" -%}
{{ how }}{% unless open %} (not open yet: the owner opens it){% endunless %}
{% when "use-secret" -%}
{% if released %}speaker _speaker/secrets/{{ name }}{% else %}{{ variable }}={{ value }} <command> (for {{ hosts | join: ", " }}){% if git != "" %} · {{ git }}{% endif %}{% endif %}
{% # What can be asked for. -%}
{% when "ask" -%}
You can ask for:
{{ list }}
{% when "about-secret" -%}
{% if hosts.size > 0 %}a token for {{ hosts | join: ", " }}{% else %}a value you read yourself{% endif %}
{% when "about-browser" -%}
a website the owner signed in to
{% when "ask-always" -%}
site:<hostname>: HTTPS/HTTP access to a host (or *.domain)
<share>.read or <share>.write: mount a named shared folder at /input/<share> or /space/<share>
<target>.run: run commands on a named SSH host
{% # request_capability's replies and the later [speaker] messages. -%}
{% when "filed" -%}
{% if already %}Already waiting for the owner{% else %}Filed{% endif %} as request {{ id }}. The decision arrives as a `[speaker]` message.
{% when "not-requested-fields" -%}
Not requested: reason and duration are required when want is not empty.
{% when "not-requested" -%}
Not requested: {{ why }}
{% when "news" -%}
[speaker] {{ lines }}
{% when "granted-head" -%}
Granted: {{ item }}{% if until != "" %} until {{ until }} UTC{% endif %}
{% when "granted-site" -%}
{{ head }}. Requests to {{ host }} now go through.
{% when "granted-released" -%}
{{ head }}. Read it with: speaker _speaker/secrets/{{ name }} (keep the value out of files and output).
{% when "granted-secret" -%}
{{ head }}. Run commands as {{ name }}={{ value }} <command> (speaker swaps in the real token for {{ hosts | join: " and " }}).{% if git != "" %} {{ git }}{% endif %}
{% when "granted-folder" -%}
Granted: {{ share }}.{% if rw %}write{% else %}read{% endif %}, read-{% if rw %}write{% else %}only{% endif %}{% if until != "" %} until {{ until }} UTC{% endif %}, at /{% if rw %}space{% else %}input{% endif %}/{{ share }}.
{% when "granted-ssh" -%}
{{ head }}. Run commands with: {% if command != "" %}{{ command }}{% else %}(speaker gave no command line){% endif %}
{% when "granted-restart" -%}
{{ head }}. Its tools ({% if tools.size > 0 %}{{ tools | join: ", " }}{% else %}its tools{% endif %}) load when Pi restarts at your next pause; a message follows.
{% when "granted-browser" -%}
{{ head }}. A website the owner signed in to: {{ how }}.
{% when "granted-service" -%}
{{ head }}. {% if mcp %}It is an MCP server: speaker POST {{ service }} '{"jsonrpc":"2.0","id":1,"method":"initialize",...}', then tools/list and tools/call.{% else %}Call it with: speaker {% if full %}[METHOD] {% endif %}{{ service }}/<path>{% if full %} [json-body]{% endif %}{% endif %}{% if help != "" %}
{{ help }}{% endif %}
{% when "granted-other" -%}
{{ head }}.
{% when "denied" -%}
Denied: {{ item }}.
{% when "decided-nothing" -%}
The owner answered but granted and denied nothing.
{% when "late" -%}
Not in force yet after 2 minutes: {{ late | join: ", " }}.
{% when "request-lost" -%}
Speaker no longer knows request {{ id }} for {{ want | join: ", " }} (it restarted, or the request is over a day old); it will not be decided.
{% when "request-expired" -%}
The request for {{ want | join: ", " }} expired undecided.
{% # index.ts does not wake an idle agent for a line that starts "Ended:". -%}
{% when "ended" -%}
Ended: {{ ended | join: ", " }}.
{% # After a restart that changed ext:/mcp: grants. -%}
{% when "restarted" -%}
Pi restarted because your grants changed.
{% when "restart-available" -%}
Now available: {% if loaded.size > 0 %}{{ loaded | join: ", " }}{% else %}no new tools{% endif %} (from {{ added | join: ", " }}).
{% when "restart-missing" -%}
Did not load: {{ missing | join: ", " }}.
{% when "restart-removed" -%}
Removed: {{ gone | join: ", " }}.
{% # HTTP error bodies the guest gets from bottle's doors. -%}
{% when "http-site" -%}
{{ host }} is not approved for this task. To get access, call request_capability with site:{{ host }}.
{% when "http-one-host" -%}
this door reaches one host only; send a path that starts with a single /
{% when "http-too-big" -%}
a request through this door is at most 256 MiB
{% when "http-unreachable" -%}
{{ host }} is unreachable: {{ why }}
{% when "http-speaker-path" -%}
this speaker path is not available to a sandboxed task
{% when "http-speaker-path-next" -%}
Available: <service>/<path>, /_speaker/catalog, /_speaker/help/<service>, /_speaker/secrets/<name>, /_speaker/requests, POST /_speaker/browser/<site>
{% when "http-no-model" -%}
no model source serves {{ path }}
{% when "http-model-cap" -%}
model request limit {{ limit }} reached; the owner can raise it
{% when "http-model-token-cap" -%}
model token limit {{ limit }} reached; the owner can raise it
{% when "http-hosted-path" -%}
a hosted model path stays under /hosted/{{ id }}/
{% endcase -%}
