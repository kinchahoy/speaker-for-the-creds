{% # Everything speaker tells an agent, one part each. These {% # ... notes are removed on render. -%}
{% case part -%}
{% when "bad_body" -%}
The request body is invalid
{% when "bad_body_next" -%}
Fix the listed fields and repeat the call
{% when "bad_json" -%}
Body is not valid JSON
{% when "bad_json_next" -%}
Send a JSON body
{% when "internal" -%}
Speaker failed on this call
{% when "internal_tell" -%}
Speaker hit an internal error; check its log
{% when "approve" -%}
Approve at {{ base }}/admin#{{ anchor }}
{% when "locked_next" -%}
Wait until the owner has signed in, then repeat the call
{% when "enroll_next" -%}
Enroll again with a new token: read "1. Enroll once per machine" in GET /_speaker/help
{% when "revoked" -%}
The owner revoked this agent
{% when "revoked_next" -%}
Stop: the owner revoked this agent. Tell the owner.
{% when "no_token" -%}
No bearer token was sent
{% when "no_token_next" -%}
Send Authorization: Bearer <token>. {{ enrollNext }}
{% when "host_moved" -%}
This sandbox host token was registered from another address
{% when "host_moved_next" -%}
Register again: bottle register
{% when "host_unapproved" -%}
The owner has not approved this sandbox host yet
{% when "unknown_token" -%}
This token is not enrolled for this address. Speaker started at {{ startedAt }}, and a restart forgets every agent and grant
{% when "restarted_tell" -%}
Speaker restarted at {{ startedAt }}, clearing earlier approvals.
{% when "need_host_token" -%}
A sandbox host token is required here
{% when "need_agent_token" -%}
An agent token is required here
{% when "catalog_hint" -%}
GET /_speaker/catalog
{% when "not_offered" -%}
{{ item }} is not something you can ask for. {{ what }} you can ask for: {{ names | join: ", " | default: "none" }}.
{% when "not_available" -%}
{{ item }} is not available to this agent
{% when "need_ssh_key" -%}
SSH and folder grants need "sshKey": one throwaway public key of yours (ssh-ed25519 …)
{% when "need_ssh_key_next" -%}
Send "sshKey"; read "2. Call or ask" in GET /_speaker/help
{% when "pending_next" -%}
Repeat this call with Speaker-Wait: 60 to keep waiting for the owner
{% when "expired_next" -%}
The owner did not decide in time. POST /_speaker/requests again if the task still needs it
{% when "applying_next" -%}
Granted; the sandbox is applying it. Retry what was blocked in a few seconds
{% when "owner_blocks" -%}
the owner blocks {{ item }}
{% when "unavailable" -%}
{{ item }} is unavailable: {{ why }}
{% when "owner_denied" -%}
The owner denied {{ item }}
{% when "needs_approval" -%}
{{ item }} needs the owner's approval
{% when "needs_approval_next" -%}
Repeat this call with Speaker-Wait: 60 (and Speaker-Reason: <one sentence>)
{% when "approval_required_next" -%}
Ask via POST /_speaker/requests, or retry with Speaker-Reason: <one sentence> and Speaker-Wait: 60
{% when "policy_refused" -%}
{{ failed }} is blocked by resource policy
{% when "rate_limited" -%}
Too many enrollments from this network
{% when "rate_limited_next" -%}
Wait a few minutes before enrolling again
{% when "already_enrolled" -%}
This token is already enrolled. Ask with POST /_speaker/requests, or make a new token
{% when "agent_not_found" -%}
Agent not found
{% when "host_route" -%}
This route is for sandbox host tokens
{% when "only_itself" -%}
An agent requests only for itself
{% when "host_template" -%}
Only a sandbox host names a template
{% when "no_request" -%}
No such request (decided requests are kept for a day)
{% when "no_request_next" -%}
POST /_speaker/requests
{% when "unknown_service" -%}
Unknown service
{% when "access" -%}
{% if rule == "open" -%}
open: needs no grant.
{% elsif rule == "never" -%}
never granted by the owner.
{% elsif grant -%}
granted {% if grant.expiresAt %}until {{ grant.expiresAt }} (UTC){% else %}with no end{% endif %}.
{% else -%}
needs `{{ item }}`; not granted yet.
{% endif %}
{% when "service_help" -%}
{% # /_speaker/help/<service>. A sandboxed agent (not direct) gets no calling lines. -%}
# {{ name }}

{% if direct -%}
{% if hasBaseUrl -%}
- Call `$SPEAKER_URL/{{ name }}/<path>` with your header file; speaker forwards `<path>` with the real credential.
{% endif -%}
{% if hosts -%}
- Proxy hosts (`{{ hosts }}`): run CLI tools via `~/.local/state/speaker/with-proxy {{ env }}=<placeholder> <cmd>` (get `<placeholder>` from `GET /_speaker/catalog`).
{% endif -%}
- Read (GET, HEAD, OPTIONS{% if readPaths %}, {{ readPaths }}{% endif %}): {{ read }}
- Everything else (`{{ name }}.write`): {{ write }}
- Without access, ask via `POST $SPEAKER_URL/_speaker/requests` or add `Speaker-Reason: <one sentence>` and `Speaker-Wait: 60`. After `denied`, do not retry before `retry_after`, if one is given.
{% endif -%}
{% if mcp -%}
- MCP server (streamable HTTP) at `$SPEAKER_URL/{{ name }}`. Listing tools and read-only tools count as read. Other tool calls need write.
{% endif -%}
{% if notes %}
{{ notes }}{% else %}- No notes for this service. Use the upstream API documentation for paths.{% endif %}
{% when "unknown_route" -%}
Unknown route
{% when "secrets_next" -%}
Read "2. Call or ask" in GET /_speaker/help
{% when "secret_not_granted" -%}
Not granted: ask for {{ name }}.read first
{% when "no_browser_site" -%}
There is no browser site {{ site }}
{% when "browser_refs_next" -%}
Send {"args":["snapshot","-i"]} first: its @e1 refs feed click, fill and type
{% when "browser_not_set_up" -%}
Browser sites are not set up on this speaker
{% when "browser_not_set_up_tell" -%}
Set up the browser broker (see speaker/README.md, "Browser sites")
{% when "browser_closed" -%}
The owner has not opened {{ site }}
{% when "browser_closed_next" -%}
Wait, or tell the owner
{% when "browser_closed_tell" -%}
Open {{ site }} first at {{ base }}/admin?section=services#setup-browsers
{% when "browser_failed_next" -%}
Take a new snapshot and retry
{% when "browser_ok" -%}
ok: {{ command }}
{% when "unknown_route_next" -%}
Read "2. Call or ask" in GET /_speaker/help
{% when "no_such_service" -%}
Unknown service "{{ serviceId }}"{% if near %} (did you mean "{{ near }}"?){% endif %}
{% when "no_such_service_next" -%}
{% if held.size > 0 %}You hold: {{ held | join: ", " }}. {% endif %}GET /_speaker/catalog
{% when "mcp_too_large" -%}
MCP body too large
{% when "mcp_too_large_next" -%}
Send a smaller MCP request
{% when "no_key" -%}
{{ serviceId }} has no key configured yet
{% when "no_key_tell" -%}
Add a key for {{ serviceId }} at {{ base }}/admin?section=services
{% when "encoded_body" -%}
the body has a Content-Encoding
{% when "encoded_body_next" -%}
Send the body without a Content-Encoding header
{% when "outside_scope" -%}
outside {{ item }}: {{ why }}
{% when "outside_scope_next" -%}
Ask for a wider scope with POST /_speaker/requests
{% when "bad_service_url" -%}
Invalid service URL
{% when "upstream_down" -%}
{{ serviceId }} did not answer{% if failure %} ({{ failure }}){% endif %}
{% when "upstream_down_next" -%}
Try again shortly; if it keeps failing, tell the owner
{% when "bad_ssh_key" -%}
Send one ed25519 or ECDSA public key
{% when "bad_item" -%}
An item is one of: {{ forms | join: ", " }}
{% when "bad_token_hash" -%}
tokenHash must be 64 lowercase hex characters (SHA-256 of the token)
{% when "empty_token_hash" -%}
tokenHash is the hash of an empty token; write the token first
{% when "invisible_characters" -%}
Control and invisible formatting characters are not allowed
{% when "launch_extensions" -%}
Only extensions are given at launch
{% when "reason_required" -%}
reason is required with want
{% when "no_password" -%}
Speaker has no owner password yet
{% when "no_password_tell" -%}
Set an owner password at {{ base }}/admin
{% when "locked" -%}
Speaker is locked
{% when "locked_tell" -%}
Speaker restarted: sign in at {{ base }}/admin to unlock
{% when "scope_refused" -%}
{{ item }} is refused: {{ why }}
{% when "scope_refused_next" -%}
Read "3. Narrow scopes & errors" in the speaker skill, or GET /_speaker/help
{% when "unknown_name_next" -%}
Use the exact name your task or the owner gave you; read "2. Call or ask" in GET /_speaker/help
{% when "there_is_no" -%}
there is no {{ thing }} {{ name }}
{% when "service_has_no_key" -%}
{{ id }} has no key
{% when "proxy_locked" -%}
{{ message }}. {{ tell_user }}
{% when "proxy_revoked" -%}
The owner revoked this agent. Stop and tell the owner
{% when "proxy_unknown_token" -%}
Unknown token or address. Enroll again (read "1. Enroll once per machine" in GET /_speaker/help)
{% when "proxy_access_ended" -%}
speaker: your access to {{ host }} ended (revoked or expired). Check GET /_speaker/catalog.
{% when "proxy_unreachable" -%}
speaker: could not reach {{ host }}: {{ why }}
{% when "proxy_connect_only" -%}
speaker's proxy takes HTTPS CONNECT only
{% when "proxy_credentials" -%}
speaker: proxy credentials needed. Use http://agent:<your speaker token>@<speaker>:<proxy port>
{% when "proxy_no_grant" -%}
speaker: no grant covers {{ host }}. Ask for <resource>.read/.write or site:{{ host }} via POST /_speaker/requests (see GET /_speaker/catalog).
{% when "proxy_failed" -%}
speaker: proxy failed: {{ why }}
{% when "sftp_closed" -%}
The target sftp-server closed unexpectedly
{% when "unknown_name" -%}
There is no {% if kind == "ssh" %}SSH target{% else %}folder{% endif %} named {{ name }} that you can use.
{% when "share_no_sftp" -%}
the target of {{ name }} has no sftp-server
{% when "ssh_refusal" -%}
speaker: {{ message }}. Check GET /_speaker/catalog
{% when "ssh_usage" -%}
Name a target and a command: ssh … <target> <command>
{% when "ssh_no_grant" -%}
You have no active SSH or folder grant
{% when "ssh_no_scp" -%}
legacy scp (-O) is not supported here; use default scp, sftp or sshfs
{% when "ssh_no_rsync" -%}
rsync is not supported here; use sftp
{% when "ssh_folder_only" -%}
A folder grant allows sftp only: use sftp, scp or sshfs
{% when "ssh_no_grant_for" -%}
You have no SSH grant for "{{ word }}"
{% when "ssh_no_interactive" -%}
Give a command to run: interactive sessions are not available
{% when "ssh_argv_denied" -%}
Command is not allowed by this SSH grant
{% when "ssh_ended" -%}
speaker: the session ended: {{ why }}. Check GET /_speaker/catalog
{% when "ssh_error" -%}
speaker: {{ why }}
{% when "sftp_no_grant" -%}
You have no grant for "{{ name }}"
{% when "no_sftp" -%}
{{ alias }} has no sftp-server
{% when "sftp_ended" -%}
The session ended
{% when "sftp_name_share" -%}
Name a share first: paths start with <share>/
{% when "sftp_one_share" -%}
One share per session: this one is {{ name }}
{% when "sftp_read_only" -%}
This grant is read-only
{% when "sftp_share_itself" -%}
The share itself cannot be changed
{% when "sftp_outside" -%}
Outside the share
{% when "sftp_excluded" -%}
Excluded path
{% when "sftp_no_symlink" -%}
SFTP symlink is not supported
{% when "sftp_no_extension" -%}
SFTP extension {{ ext }} is not supported
{% when "why_grant_ended" -%}
its grant ended
{% when "why_owner_ended" -%}
ended by the owner
{% when "why_stopped" -%}
speaker stopped
{% when "browser_unknown_command" -%}
{{ command }} is not a browser command you can send
{% when "browser_flag" -%}
{{ flag }} is not allowed: no argument may start with -
{% when "browser_screenshot_args" -%}
screenshot takes no arguments
{% when "browser_get_args" -%}
get takes url, title or text
{% when "browser_open_args" -%}
{{ command }} takes one http(s) URL on {{ domains | join: ", " }}
{% when "scope_need_path" -%}
{{ method }} must be followed by a path
{% when "scope_unknown" -%}
unknown condition {{ token }}
{% when "scope_empty" -%}
empty conditions
{% when "condition" -%}
{% if op == "=" %}one of {{ values | join: ", " }}{% elsif op == "absent" %}absent{% else %}anything or absent{% endif %}
{% when "scope_encoded_path" -%}
path has encoded / \ or .
{% when "scope_path" -%}
{{ method }} {{ path }} is not an allowed path
{% when "scope_need_mcp" -%}
tool= and arg. need an MCP call
{% when "scope_field" -%}
{{ src }}.{{ path }} must be {{ must }}
{% when "scope_body_json" -%}
body must be JSON
{% when "scope_body_rpc" -%}
body must be JSON-RPC
{% when "scope_mcp_method" -%}
MCP method {{ method }} is not allowed
{% when "scope_tool" -%}
tool must be one of {{ tools | join: ", " }}
{% when "scope_max" -%}
max={{ max }} calls reached
{% when "git_hint" -%}
Run `gh auth setup-git` once so git takes its credentials from gh.
{% when "secret_read" -%}
GET {{ base }}/_speaker/secrets/{{ name }}
{% when "certificate" -%}
Run once: curl -s {{ base }}/_speaker/proxy/ca.pem -o "{{ ca }}". SSL_CERT_FILE is for gh. For git, set GIT_SSL_CAINFO to the same file, or run git config --global http.sslCAInfo "{{ ca }}".
{% when "also" -%}
{% if ssh %}{{ ssh }} SSH target{% if ssh > 1 %}s{% endif %}{% if folders %}, {% endif %}{% endif %}{% if folders %}{{ folders }} folder{% if folders > 1 %}s{% endif %}{% endif %}
{% when "browser_use" -%}
POST {{ base }}/_speaker/browser/{{ site }} {"args":["snapshot","-i"]}
{% when "offer" -%}
{% # The catalog as plain lines (?format=text, printed by enroll.sh). -%}
{% if apis.size > 0 -%}
APIs: ask for <name>.read (or .write to change things) via POST {{ base }}/_speaker/requests, or call {{ base }}/<name>/<path> with Speaker-Reason: <one sentence> and Speaker-Wait: 60.
{% for x in apis -%}
- {{ x.id }}{% if x.about %}: {{ x.about }}{% endif %}{% if x.held %} (you hold it){% endif %}
{% endfor -%}

{% endif -%}
{% if mcps.size > 0 -%}
MCP servers: ask for <name>.read (or .write) via POST {{ base }}/_speaker/requests with {"want":["<name>.read"],"reason":"..."}, then point your MCP client at {{ base }}/<name> with your Authorization header.
{% for x in mcps -%}
- {{ x.id }}{% if x.about %}: {{ x.about }}{% endif %}{% if x.held %} (you hold it){% endif %}
{% endfor -%}

{% endif -%}
{% if tokens.size > 0 -%}
CLI tokens (HTTPS_PROXY): ask for <name>.read (or .write) via POST {{ base }}/_speaker/requests; run with ~/.local/state/speaker/with-proxy <ENV>=<placeholder> <cmd>.
{% for x in tokens -%}
- {{ x.id }}{% if x.env %} ({{ x.env }}){% endif %}, for {{ x.hosts | join: ", " }}{% if x.held %} (you hold it){% endif %}
{% endfor -%}

{% endif -%}
{% if plain.size > 0 -%}
Plain secrets (read once granted): ask for <name>.read via POST {{ base }}/_speaker/requests with {"want":["<name>.read"],"reason":"..."}.
{% for x in plain -%}
- {{ x.id }}{% if x.about %}: {{ x.about }}{% endif %}{% if x.held %} (you hold it){% endif %}
{% endfor -%}

{% endif -%}
{% if browsers.size > 0 -%}
Signed-in websites: ask for <site>.use via POST {{ base }}/_speaker/requests with {"want":["<site>.use"],"reason":"..."}.
{% for x in browsers -%}
- {{ x.id }}{% unless x.open %} (not open now){% endunless %}{% if x.held %} (you hold it){% endif %}
{% endfor -%}

{% endif -%}
{% if groups.size > 0 -%}
Groups (several items on one card): ask for group:<name> via POST {{ base }}/_speaker/requests with {"want":["group:<name>"],"reason":"..."}.
{% for x in groups -%}
- {{ x.name }}{% if x.description %}: {{ x.description }}{% endif %}
{% endfor -%}

{% endif -%}
Unlisted: <target>.run (ssh) and <share>.read/.write (folder) — ask via POST {{ base }}/_speaker/requests with the exact name your task gives.
{% endcase -%}
