# Plan: proxied services with free parameters

_AI-drafted, 2026-12-07. A temporary plan for review: delete it in the commit that builds or rejects it, and move at most three lines into the status file._

## Why

Per-repo GitHub access (and the same for GitLab, Obsidian folders, Home Assistant lists, MCP tools) should come from speaker's general config language, with no per-service code. The owner's decisions:

- A service's config can declare a **free parameter** that narrows access by path (or body field). The agent proposes the value; the card says when the value is effectively `*`.
- `gh pr` and `gh repo` use GraphQL, which reaches every repo. That is a **wide** use: an agent without wide access gets a configurable message pointing at what works instead.
- Workflow changes need full access; config can say so.
- Be sensible about threats. Injected text in READMEs and issues is what grants and the approval card are for, not something to design around here. `..` paths are unusual: refuse them with one check.
- Code knows protocols, config knows services. Test of the line: adding GitLab must not need code.

## What a real test showed (2026-12-07)

With a GitHub token held by a throwaway speaker and a fresh HOME, a direct agent ran `git clone`, `git push` to a branch, `gh pr create` and `gh api` on a private repo through the secret proxy (`speaker/proxy.ts`). `github.com` and `api.github.com` were the only hosts needed. Revoking stopped the next call. Rough edges: after a revoke the agent sees only a bare 403 (clients drop the body of a refused CONNECT); the catalog makes the agent fill `<token>` into `HTTPS_PROXY`, expand the certificate path, and find `GIT_SSL_CAINFO` in prose; a fresh HOME needs git `user.name`/`user.email`.

## Design

### 1. Proxied secrets become services

A proxied secret is today a separate kind (`secret:NAME`, stored with hosts and env, a placeholder swapped in by the CONNECT proxy). It becomes an ordinary service in `config.json` with two more fields, `hosts` and `env`, reached through the proxy instead of a speaker path. The proxy then uses the services' read/write split and condition checker. The `secret:` proxy kind and the GitHub hint hard-coded in `speaker/catalog.ts` go away; hints live in `notes`. Released secrets (the Wi-Fi-password kind) stay as they are.

`readPaths` becomes condition patterns rather than exact paths, so `git fetch` (`POST /<owner>/<repo>.git/git-upload-pack`) counts as a read: `github.read` fetches, `github.full` pushes. Existing plain entries keep working.

### 2. Free parameters

```json
"github": {
  "hosts": ["github.com", "api.github.com"],
  "env": "GH_TOKEN",
  "auth": { "type": "bearer", "secret": "github" },
  "params": { "repo": { "match": "[\\w.-]+/[\\w.-]+", "segments": 2 } },
  "scope": "/{repo}/** /{repo}.git/** /repos/{repo}/**",
  "wide": {
    "POST /graphql": "gh pr and gh repo use GraphQL, which reaches every repo. Under a repo grant use REST: gh api repos/{repo}/pulls -f title=... -f head=... -f base=main. Or ask for github.full without a repo."
  },
  "readPaths": ["POST /*/*/git-upload-pack"],
  "notes": "Run `gh auth setup-git` once; set git user.name and user.email. ...",
  "read": "ask", "write": "ask"
}
```

- The agent asks for `github.full[repo=me/foo]`. It learns each service's parameters from the catalog.
- **Values are filled into the parsed conditions, not into the text.** The template is parsed once (`{ path: ["repos", <repo>, "**"] }`) and the value fills the slot as a literal. A value can never add a rule, a wildcard, an "or" (comma) or an "absent" (`!`). speaker anchors the `match` regex (`^…$`).
- Parameters and raw conditions mix: `github.full[repo=me/foo max=50]`. Parameter names may not reuse `body.`, `query.`, `arg.`, `tool`, `max`.
- Request paths with an empty, `.` or `..` segment are refused before matching, in the proxy as in the services path.
- Grants stay readable (`github.full[repo=me/foo]`) and are not frozen: as today when a secret's hosts change (`speaker/admin.ts`, `reconcile`), editing a service's `hosts`, `params`, `scope` or `wide` ends its live grants.

### 3. The card says how wide a grant is

A parameter is **specific** when its value has the declared number of segments and none is `*`. A grant is **wide** when any parameter is missing or not specific, or when some pattern in `scope` does not use the parameter. The card reads "GitHub · full · me/foo", "· all of me's repos" (`repo=me`, one segment), or "· any repo" in warning style. The owner can edit the value on the card before approving.

### 4. Wide-only paths

`wide` lists paths that only an unscoped grant may use, each with the message an agent gets (a 403 with that text) when it tries them under a scoped grant. General: any service can mark paths that only make sense with full reach.

### Workflows

Config can require `full` for GitHub's REST routes for workflows and Actions. A workflow file inside a `git push` is invisible to speaker (packed). For that: store a fine-grained token without the Workflows permission. For agents that should edit CI, a second entry `github-ci` with a token that has it. Both are config.

## Other services, same shape

- **Home Assistant to-do:** `"params": {"list": {"match": "todo\\.[a-z0-9_]+"}}, "scope": "body.entity_id={list} body.area_id=! body.device_id=! body.label_id=!"`, grant `homeassistant:todo.full[list=todo.reminders_synced]`. The `!` lines close a likely gap in today's hand-written grant (a body with `area_id` or `device_id` may reach other lists; not confirmed against Home Assistant).
- **Obsidian:** a narrowed copy already works (`"obsidian:agent-me": {"baseUrl": ".../vault/agent-me"}`). Per folder: `"params": {"folder": {"match": "[\\w -]+(/[\\w -]+)*"}}, "scope": "/vault/{folder}/**"`. A search endpoint in `readPaths` still reads the whole vault.
- **GitLab:** `/api/v4/projects/me%2Ffoo/...` puts the repo in one encoded segment, which path conditions refuse on purpose. Either a parameter option `"encode": "one-segment"` (the matcher allows `%2F` only where a filled parameter produced it; general code) or numeric project ids. Decide at build time.
- **MCP:** `"scope": "tool={tool} arg.path={dir}"` works with today's language.
- **Folder shares:** `folder:docs[sub=reports]` could narrow the share root inside the jump server's realpath check (about 15 lines). Worth doing later.
- **Cannot be expressed in config:** SSH commands (shell strings are not paths), logged-in browser sites (a page makes arbitrary calls), S3 and other signed APIs (need signing code).

Item kinds (`site`, `secret`, `ssh`, `folder`, `mcp`, `browser`) stay separate: they are enforced in different places with different credentials. Only the `[k=v]` syntax and the card's breadth check are shared.

## Situations this is for

1. A small model asks for more than it needs (`github.full`, or `repo=me`). The card shows the breadth at a glance; the owner narrows or denies. The most common case.
2. A confused agent acts on the wrong repo. A per-repo grant refuses it with a clear message.
3. Every agent tries `gh pr create` first. Under a repo grant it gets the `wide` message pointing at REST, not a bare 403.
4. An agent "fixing CI" edits workflows, which would run Actions with the repo's secrets. Handled by the token's permissions and a `github-ci` entry.

## Rejected

- **A GitHub plugin (code):** the owner wants this in config.
- **Merging all item kinds into one shape:** branches on every consumer; harder to read.
- **Separate patterns per host:** the overlap needs a GitHub owner literally named `repos`.
- **Freezing the expanded scope into the grant:** ending grants on config change is simpler and already exists.
- **Raw conditions only (`github.full[/repos/me/foo/** /me/foo.git/**]`):** works without parameters, but small models must get every pattern right and the card shows raw paths.

## Also in scope (small, found by the test)

- The catalog gives ready-to-paste `export` lines per granted proxied service: proxy URL with the token filled in, certificate path expanded, `GIT_SSL_CAINFO` beside `SSL_CERT_FILE`.
- A refused CONNECT accepts the tunnel and answers the 403 inside it, so the agent sees speaker's message. (This changes when speaker refuses: owner to confirm.)
- The proxy strips the same method-override and hop-by-hop headers as the services path (one shared list).

## Touches and cost

`speaker/proxy.ts`, `core.ts` (service schema: `baseUrl` optional when `hosts` is set; enforcement of proxied services), `api.ts` (shared checker, header list), `items.ts` (parameters in `parseScope`), `catalog.ts`, `ui.ts` (the Secrets form folds into services; the card's breadth and value editing), `admin.ts` (reconcile on service edits), bottle's routing of proxied hosts (`agents.ts`, `sandbox.ts`), README and the example config. `read: "open"` together with `hosts` is refused (otherwise every agent gets the token on reads). A reviewer estimated 250–400 lines changed with roughly no net deletion.

Before building: tag `pre-service-params-<date>`. Check: the fast tests for what was touched, then one real run against a throwaway repo (`git push` to a branch, `gh api`, `gh pr create` refused with the `wide` message under a repo grant, and working under an unscoped grant). Migration by hand: templates' and groups' `secret:` items become service grants; the live install's config is edited by hand.

## For the reviewer

- Does the parameter design stay small, or is there a simpler shape with the same card behaviour?
- Is "wide" the right name and shape, or should it be a general per-path rule (`requires: unscoped`) in the condition language?
- Anything here that weakens a boundary (grants, token binding, secret handling, audit logging, same-origin checks, share containment)?
- Is the cost estimate right, and is there code this lets us delete that the plan does not mention?
