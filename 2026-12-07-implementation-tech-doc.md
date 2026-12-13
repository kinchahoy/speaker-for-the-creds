> **OUT OF DATE (marked 2026-12-13).** Mostly built, then changed by the 2026-12-11 simplification (`targets`, `doors` and `Speaker-Grant` are gone). Current behaviour: `speaker/README.md`.

# speaker-creds modular resources, OAuth 2.1, and capability delegation — implementation spec

_AI-drafted, 2026-12-07._

Concrete implementation specification for modular resource kinds, declarative resource configs, OAuth 2.1, and capability delegation across `speaker`, `bottle`, and `herdr/mods/speaker`. Backward compatibility is a non-goal: formats change cleanly in place and the single live install updates by hand.

## Terms

| Term | Meaning |
| --- | --- |
| **Resource & kind** | Something an agent can request access to (`gitlab`, `notes`, `homelab`). Its `kind` names the `ResourceKind` enforcement module that handles it (`http`, `folder`, `ssh`, `browser`, `secret`, `site`, `ext`, `mcp`). |
| **Resource config & preset** | A JSON entry under `resources.<id>` in `config.json` describing one resource in terms its `ResourceKind` understands. A **preset** (`speaker/presets.json`) is a starter resource config shipped out of the box. |
| **Grant engine & `ResourceKind`** | `engine.ts` tracks requests, approvals, expiry, call budgets, and revocation with zero protocol knowledge. Each `ResourceKind` compiles a resource config into `{ actions, params, describe }` and enforces live operations against grants. |
| **`AuthDriver`** | Sub-plugin inside the `http` kind (`none`, `bearer`, `basic`, `header`, `path`, `oauth2`, `github_app`) that resolves or mints upstream credentials without changing grant, scope, card, or audit code. |
| **Action, parameter, & `doors`** | An **action** (`read`, `write`, `run`, `use`, `connect`) says what the agent may do; **parameters** (`project`, `repo`, `calendar`, `subpath`, `exclude`, `argv`) narrow where it may act (`ANY` when omitted); **`doors`** are short audit tags recording protocol blind spots left open inside an allowed grant. |

---

## 1. Goals & Architectural Principles

1. **Two clean extension seams — modular `ResourceKind`s in TypeScript, modular `ResourceConfig`s in JSON:**
   - Adding a new **resource kind** (an enforcement protocol such as `http`, `folder`, `ssh`, `browser`, `secret`, `site`, or a future `postgres` / `smtp` proxy) takes **one self-contained TypeScript module** in `speaker/kinds/` plus one registry entry. `engine.ts`, `grants.ts`, `catalog.ts`, `admin.ts`, and `ui.ts` contain zero per-kind conditionals.
   - Adding a new **resource config or preset** of an existing kind (such as GitLab, GitHub, Slack, Google Calendar, Home Assistant, Linear MCP, or a workflow-safe repo folder share) takes **one self-contained JSON block** in `config.json` or `speaker/presets.json` — editable live in `/admin` with no container rebuild.
   - Inside the `http` kind, upstream credential schemes plug in through a sub-seam (`AuthDriver`: `none`, `bearer`, `basic`, `header`, `path`, `oauth2`, `github_app`), so provider-native downscoping (such as GitHub App installation tokens) composes underneath the same declarative `http` resource config.
2. **One root credential per provider in `store.json`; slice blast radius at runtime.** The owner connects an account once (one PAT, one OAuth login, or one GitHub App key). Speaker carves out `read` vs `write`, scope parameters (`project`, `repo`, `calendar`, `subpath`, `argv`), call budgets (`max`), and durations per grant. Unscoped access to a connected resource remains a one-string request (`"gitlab.write"`).
3. **Typed JSON grants on the wire; deterministic cards (*What The Owner Sees Is What Speaker Enforces*).** Requests, templates, groups, and subagent delegations already travel as JSON. Modeling grants as strict Zod-validated JSON objects (with `"<resource>.<action>"` string shorthand for unscoped asks) eliminates custom string grammars, double-escaping bugs for 27B/35B models, and card/evaluator drift. Every declared parameter renders explicitly on `/admin` and Herdr cards (`project: myorg/payments`, or **`project: ANY`** when omitted).
4. **Minimal `doors` accounting (~12 LOC, audit-only, zero UI).** Where a wire protocol leaves an uninspected avenue inside an allowed grant (opaque `git push` packfiles under a static PAT, interactive SSH shells, raw secret release, shared live browser profiles), the resource config or kind lists short `doors` tags (`["git-packfile-workflows"]`, `["all-repos", "graphql"]`, `["arbitrary-shell"]`). Speaker records active `doors` on the in-memory `Approval` and in `grant_created` audit log lines — clearing scope doors automatically when an `AuthDriver` closes them upstream (`nativelyScoped`) — with zero Setup, `/admin` card, or Herdr UI code.

---

## 2. Agreed Scope & Explicit Non-Goals

| Area | In Scope (Build) | Wholly Out of Scope (Cut) | Why |
| --- | --- | --- | --- |
| **Extensibility** | Generic `ResourceKind` registry, clean JSON + secret-fields `/admin` Setup editor (with optional per-kind Setup widget hook), unified `config.json` `resources` & `store.json` `credentials`, `presets.json` for all kinds | Custom `.cap` curly-brace DSL compiler, `/.well-known/agent.cap` probing, and recursive JSON-Schema HTML form generators | Pure JSON avoids ~150 lines of custom lexer/parser and ~150 lines of recursive form-builder code while working immediately. |
| **Grant format & cards** | Strict JSON grant objects + `"<id>.<action>"` shorthand; 5 built-in parameter types; canonical card rendering, inline phone narrowing inputs, and escalation diffs | Custom `cap:` URI scheme and indentation-sensitive Controlled-English PEG parser | Open models emit JSON schemas reliably; string micro-grammars inside JSON cause escaping bugs on `argv` arrays, globs, and multi-slash slugs. |
| **HTTP, CLI & Auth** | Unified `http` kind (`baseUrl`, `hosts`+`env` CONNECT proxy, `mcp`), `git:` smart-HTTP macro, `{slot:urlencode}`, `ambientRead`, `targets` sibling closure, grant-time `resolve`, `oauth2` (via `@modelcontextprotocol/client`), `github_app` minter (via `node:crypto`), safe per-command `speaker-with-proxy` | Response-buffering `earn` UUID provenance, `traits` ("lethal trifecta") card alarms, and `/_cap/<handle>` capability URLs | Grant-time `resolve` + remote MCPs cover real multi-step APIs without decompressing/buffering proxy response streams; `traits` fires false positives on normal coding tasks; capability URLs leak in logs and `git remote -v`. |
| **Non-HTTP kinds** | `folder` (`read < write` + `subpath` + `exclude` globs via `node:path` `posix.matchesGlob` in `jump.ts`), `ssh` (typed `argv` allowlists via `shell-quote` in `jump.ts`), `browser`, `secret` (released values), `site`/`ext`/`mcp`, and `maxTokens` caps on `bottle`'s model door | `folder.edit` ("no-delete/no-rename"), `wasm` / WIT host-import gating, local `speaker-sudo` / PAM binary, `$USD` per-model price tables, and `cap infer` trace learning | SFTP no-delete/no-rename breaks atomic saves on `sshfs` without stopping 0-byte `TRUNC`; `exclude` globs (`.git/**`, `.env*`, `.github/workflows/**`) solve the real risk cleanly. |
| **Delegation** | `grantCovers()` in Commit 1 (for `write -> read` satisfaction & card diffs); **`POST /_speaker/delegate` + Pi-in-`bottle` subagent hook bundled as an on-demand stage** (landed together only when wiring `pi-subagents`, never as uncalled dead plumbing) | Offline JWT/Biscuit delegation envelopes, Lean 4 formal verifier, OpenAPI/WIT generators, Lua/Starlark hooks | Single-instance in-memory grant tree handles local/homelab delegation; bundling `/_speaker/delegate` with its `pi-subagents` caller avoids ~80 lines of unused server code until hooked up. |

### 2.1 Capability Spectrum — Concrete Grants & Where Speaker Stops

Speaker is a **request-gate credential proxy**: it inspects outbound request metadata (host, method, path, query, JSON body, SFTP opcode, SSH `argv`), swaps credentials in memory, and forwards without rewriting or filtering upstream response bodies. Testing real grant requests from simple to extreme shows exactly what each mechanism covers and where the hard boundary sits:

| Requested Capability | Solved? | How Speaker Handles It (or Why It Does Not) |
| --- | --- | --- |
| **1. Whole SSH host or whole API** (`"homelab.run"`, `"obsidian.read"`) | **Yes** | Gate connection + inject credential in memory + enforce TTL; unscoped `homelab.run` (`argv: ANY`) records `doors: ["arbitrary-shell"]` in `audit.jsonl`. |
| **2. Single SSH diagnostic command** (`homelab.run` with `argv: ["journalctl", "-u", "caddy", "-n", "*"]`) | **Yes** | `ssh` kind blocks PTY/shell channels and executes exact-length single-quoted `argv` (`"*"` allows one single argument value, never open trailing flags; `;`, `$(...)`, and `IFS` injection impossible). |
| **3. Write to a repo folder without touching `.git`, CI, or `.env`** (`repo.write` excluding `.env*`, `.git/**`, `.github/workflows/**`) | **Yes** | `folder` kind SFTP filter (`node:path` `posix.matchesGlob`) keeps normal `sshfs` atomic saves working while protecting `.git/**` history, hiding `.env*`, and blocking `.github/workflows/**` edits before an opaque `git push` can pack them. |
| **4. GitHub-like repo (`repo: "me/foo"`) *without* sub-credential minting** (GitLab PAT/OAuth, Forgejo/Gitea, or GitHub PAT) | **Yes (with honest `doors`)** | **The 95% default.** Agent gets only `spk_<placeholder>` (never the real PAT). `git:` enforces `clone/fetch` (`read`) vs `push` (`write`) on `me/foo`; REST paths (`/repos/me/foo/**` or GitLab `{project:urlencode}` + grant-time `resolve` `{project_id}`) isolate REST calls; `ambientRead` permits `/user` probes. Cross-repo multiplexed endpoints (`POST /graphql`, `/search`) return 403 with a REST fallback `hint`, and opaque `git push` workflow edits surface in `doors`. |
| **5. GitHub repo (`repo: "me/foo"`) *with* sub-credential minting** (`github_app` `AuthDriver`) | **Yes (`doors` closed)** | Same `github` JSON spec, backed by `github_app`: speaker mints an ephemeral 1h GitHub installation token for `foo` *without* `workflows: write` (still kept in speaker, never exposed to the agent). `nativelyScoped: ["repo"]` lifts the `/graphql` block (`gh pr` works) and clears the workflow `door`. |
| **6. One Home Assistant to-do list or one Slack channel** (`list: "todo.shopping"`, `channel: "C123"`) | **Yes** | Request JSON body check (`body.entity_id`, `body.channel`) + `targets` auto-closure forcing forgotten alternate target fields (`area_id`, `device_id`, `label_id`, `query.channel`) to be absent. |
| **7. One Google Calendar or a remote OAuth MCP** (`calendar: "work"`, `linear.read`) | **Yes** | `oauth2` `AuthDriver` holds one encrypted refresh token in `store.json`; speaker slices access via `/calendars/{calendar}/**` path rules or MCP `readOnlyHint` + `tool=`/`arg.*` rules. |
| **8. "All Home Assistant power / kWh sensors"** *(gray: naming glob vs. response attribute)* | **Partial (by request glob only)** | **Possible:** Intrasegment `*` globs in config (`GET /states/sensor.*_kwh`, `GET /states/sensor.*_power`, `GET /history/period/*` with `query.filter_entity_id=sensor.*_kwh`), while blocking unfiltered `GET /states` (all-house state dump) and `POST /template`.<br>**Not in `http` proxy:** Filtering `GET /states` by inspecting *response* JSON `attributes.unit_of_measurement == "kWh"` requires response-rewriting projection logic (a small external view script or dedicated `ResourceKind`, not generic `http`). |
| **9. "Create email / PR drafts, never send or merge"** *(gray: route-split vs. field-split)* | **Partial (depends on upstream API)** | **Possible when routes differ:** Gmail `POST .../drafts` vs `POST .../messages/send` & `.../drafts/send` is cleanly enforced by `policy` or a `draft` scope.<br>**Fragile when multiplexed:** APIs where publishing is a nested mutation flag or a GraphQL mutation require `body.draft=true` pinning and cannot guard complex state transitions safely. |
| **10. "Calendar free/busy today, without seeing meeting titles or invitees"** *(gray: column projection)* | **Partial (only via upstream projection route)** | **Possible on Google Calendar:** Scoping `allow` to `POST /freeBusy` returns busy intervals without titles or Zoom links.<br>**Not possible on `/events`:** `GET /calendars/primary/events` returns full event bodies in one JSON payload; speaker does not scrub JSON columns out of responses. |
| **11. "Manage only container `plex` (or run `find`) over SSH"** *(gray: dangerous CLI flags)* | **Partial (exact `argv` only)** | `["docker", "restart", "plex"]` or `["docker", "logs", "--tail", "*", "plex"]` is sound because `argv` enforces exact length with explicit `"*"` single-value slots. Open-ended trailing flags (`docker run ...` -> `-v /:/host`, `find /var/log ...` -> `-exec sh`) escalate immediately to full host compromise and must never be modeled as safe prefixes. |
| **12. "`git push` to `me/foo`, only `feature/*` branches, never `.github/workflows`"** *(gray: binary stream framing, no `github_app`)* | **Partial (split across layers)** | Over HTTPS `POST .../git-receive-pack`, branch refs (`refs/heads/feature/*`) sit in the leading pkt-line header (inspectable only by a Git-aware module, not generic `http`), while `.github/workflows` file paths are buried inside zlib delta packfiles (uninspectable without unpacking the repo). Practical answer: upstream branch protection on `main` + `folder` share `exclude: [".github/workflows/**"]` + `doors` audit tag. |
| **13. "Send email only to `sam@example.com`, and don't leak secrets in the body"** *(gray: envelope vs. prose)* | **Partial (envelope yes; prose no)** | **Envelope solved:** `body.to=sam@example.com` + `targets` (`body.cc=!`, `body.bcc=!`) guarantees no other recipient.<br>**Body out of scope:** No deterministic proxy can verify that free-text prose does not summarize or encode private context already read by the model; mitigate with `max=3`, draft-only mode, and keeping private reads separate from untrusted inputs. |
| **14. "Cap spend at $2.00 and cheap models only"** *(gray: model gate vs. real-time `$USD`)* | **Partial (model + tokens yes; exact `$USD` no)** | `body.model=claude-haiku-4-5,...`, `max` calls, and `bottle`'s `maxModelTokens` enforce hard request/token bounds. Exact `$USD` across providers is deliberately omitted: non-OpenRouter APIs split input/cache/reasoning/output token rates that drift constantly, and parallel streaming calls only report `usage` at stream end. |
| **15. "Read/edit issues in one Linear team (`ENG`) or one Notion page tree over REST"** *(hard: stateful two-step bare UUIDs)* | **Partial / Unsolved over raw REST** | Listing (`GET /teams/ENG/issues`) names `ENG`, but edits (`PATCH /issues/<uuid>`, Notion `PATCH /v1/blocks/<uuid>`) carry bare opaque UUIDs with no team/parent in the request. Grant-time `resolve` cannot pre-enumerate dynamic children, and response-sniffing `earn` sets break on compression/SSE/restarts. Use an MCP server whose tool inputs require team/scope, or grant with `max=` and `doors`. |
| **16. "Use logged-in Amazon browser session to browse/cart, never click 'Place Order'"** *(hard: live DOM session)* | **Partial containment only (`doors`)** | `browser:amazon` confines Chromium to `domains: ["www.amazon.com"]` (blocking cross-site exfil), but `click @e14` acts on live accessibility refs in a stateful SPA where URLs and DOM IDs cannot soundly distinguish "Continue" from "Place Order". Treated as `sensitive` full-account reach on those domains. |
| **17. "Read-only SQL (or row-filtered SQL) over a database / query endpoint"** *(out of scope for proxy)* | **Upstream DB role only; proxy parsing Out of Scope** | Regexing `SELECT` on `POST /query` or wire Postgres fails on CTEs (`WITH d AS (DELETE ...) SELECT ...`), side-effect functions (`pg_terminate_backend`), and `COPY`. Coarse read-only works only by giving speaker credentials for a DB-enforced read-only role / `VIEW`; row/column filtering in speaker is out of scope. |
| **18. "Read `notes/` folder, except Markdown files with `#medical` in YAML frontmatter"** | **Out of Scope** | SFTP (`folder` kind) filters paths and opcodes (`exclude: ["medical/**"]`), not byte contents streamed across `OPEN`/`READ` handles. Move sensitive files into an excluded directory. |
| **19. "All emails to the owner from X before Y"** | **Out of Scope** | Cannot be enforced on requests: Gmail/JMAP `GET /messages?q=...` accepts arbitrary `OR` query syntax and returns bare message IDs whose follow-up `GET /messages/<id>` carries neither sender nor date; enforcing it requires parsing RFC 5322 MIME headers on responses, and quoted thread bodies still leak messages from third parties. |
| **20. "All Slacks the owner's boss sent across all channels"** | **Out of Scope** | Slack indexes history by channel (`conversations.history`), not sender. Answering this safely requires crawling channels or `search.messages`, parsing response JSON, filtering `msg.user == U_BOSS`, and redacting quoted replies from coworkers — an application ETL/view service, not a credential proxy. |

---

## 3. Unified Storage & Configuration Layout

`services`, `secrets`, `browsers` (in `config.json`) and `targets`/`shares` (formerly in a separate `ssh.json`) consolidate into one `resources` map in `DATA_DIR/config.json`, paired with encrypted credential bags (`vault.credentials[cfg.credential ?? id]`) in `DATA_DIR/store.json`.

### 3.1 `DATA_DIR/config.json` (plain, hot-reloaded)

```json
{
  "resources": {
    "demo": {
      "kind": "http",
      "title": "Built-in demo API",
      "baseUrl": "http://127.0.0.1:3000/_demo-upstream",
      "auth": { "type": "bearer" },
      "readPolicy": "open",
      "writePolicy": "ask"
    },
    "homelab": {
      "kind": "ssh",
      "host": "10.0.0.5",
      "port": 22,
      "account": "deploy",
      "hostKey": "ssh-ed25519 AAAAC3Nza...",
      "from": "10.0.0.1",
      "sudo": false,
      "home": "/home/deploy",
      "sftp": "/usr/lib/openssh/sftp-server"
    },
    "notes": {
      "kind": "folder",
      "target": "homelab",
      "path": "/srv/notes",
      "exclude": [".obsidian/plugins/**", ".trash/**"]
    },
    "home_wifi": {
      "kind": "secret",
      "title": "Guest Wi-Fi password"
    }
  },
  "groups": {
    "packages": {
      "description": "Install Python and npm packages.",
      "items": ["site:pypi.org", "site:files.pythonhosted.org", "site:registry.npmjs.org"]
    }
  },
  "tiers": {
    "homelab": "sensitive",
    "notes.read": "routine"
  }
}
```

### 3.2 `DATA_DIR/store.json` (`Vault` in `speaker/store.ts`)

```ts
export type Vault = {
  // Encrypted secret fields keyed by `credentialId = resourceCfg.credential ?? resourceId` so multiple resources on the
  // same account (e.g. gcal + gmail, or ha-todo + ha-power) can optionally share one secret or rotating OAuth refresh token.
  credentials: Record<string, Record<string, string>>
  ssh: { private: string; public: string }
  ca?: { cert: string; key: string }
  vapid?: { publicKey: string; privateKey: string }
  pushSubscriptions?: PushSubscriptionRecord[]
}
```

---

## 4. The Modular `ResourceKind` Contract (`speaker/kinds/types.ts`)

Every enforcement module implements `ResourceKind`. Neither `engine.ts` nor `ui.ts` imports concrete kinds; `core.ts` receives `kinds: Record<string, ResourceKind>` from `speaker/kinds/index.ts`.

### 4.1 Parameter Algebra (5 Built-In Types)

Every narrowing parameter declared by any resource kind uses one of five types. Validation, card rendering, inline narrowing fields, and `child <= parent` attenuation derive completely from this table:

| `ParamSpec.type` | Value shape | Validation rule | `paramCovers(parentVal, childVal)` | Example uses |
| --- | --- | --- | --- | --- |
| `'atom'` | `string` | `/^[^/*,\s\\%]{1,128}$/`, neither `.` nor `..` | `parentVal === childVal` | `calendar`, `channel`, `list`, `ext` id |
| `'slug'` | `string` | `'/'`-joined atoms (`seg(/seg)*`, normalized, no leading/trailing `/`, `.` or `..`). Optional `minSegments` (e.g. `2` for `owner/repo`) and `prefix: boolean`. | `prefix ? (c === p \|\| c.startsWith(p + '/')) : p === c` | GitLab `project` (`org/team/app`), GitHub `repo` (`minSegments: 2`), folder `subpath` (`prefix: true`) |
| `'host'` | `string` | Lowercase hostname or `*.domain.tld` | `covers(parentVal, childVal)` (`*.wikipedia.org` covers `en.wikipedia.org`) | `site` egress `host` |
| `'set'` | `string[]` | Non-empty array of atoms or globs (`max 32`). `mode: 'include' \| 'exclude'` (default `'include'`). | `include`: `c.every(x => p.includes(x))` (`c ⊆ p`)<br>`exclude`: `p.every(x => c.includes(x))` (`p ⊆ c`) | MCP `tools`, folder `exclude` globs (`mode: 'exclude'`) |
| `'argv'` | `string[]` | Non-empty array of strings (`max 32`, each `<= 256` chars, no `\0`); `"*"` matches any one single argument slot (no open trailing flags) | `c.length === p.length && p.every((v, i) => v === '*' \|\| c[i] === v)` | SSH command `argv` (`["journalctl", "-u", "caddy", "-n", "*"]`) |

### 4.2 TypeScript Interfaces

```ts
export type ParamSpec =
  | { type: 'atom'; label?: string; example?: string; required?: boolean }
  | { type: 'slug'; label?: string; example?: string; minSegments?: number; prefix?: boolean; required?: boolean }
  | { type: 'host'; label?: string; example?: string; required?: boolean }
  | { type: 'set'; mode?: 'include' | 'exclude'; label?: string; example?: string[]; required?: boolean }
  | { type: 'argv'; label?: string; example?: string[]; required?: boolean }

export type GrantSpec = {
  resource: string
  action: string
  params: Record<string, string | string[]>
  max?: number
}

export type SetupAction = { label: string; href: string; method?: 'GET' | 'POST'; tone?: 'primary' | 'secondary' }

export type CompiledResource = {
  id: string
  kind: string
  title: string
  listed: boolean
  where: 'speaker' | 'host' | 'both'
  // Ordered from least to greatest authority (e.g. ['read', 'write']).
  actions: readonly [string, ...string[]]
  params: Record<string, ParamSpec>
  admission(action: string, env: KindEnv): Admission
  // Extra request-time prerequisite check (e.g. agent must have registered an sshKey, or ext id must exist on host).
  validateRequest?(grant: GrantSpec, agent: Agent, env: KindEnv): Refusal | undefined
  // Card metadata, reach fingerprint (reconcile() revokes live grants if reach grows), & internal/audit open-door tags.
  describe(grant: GrantSpec, env: KindEnv): {
    summary: string
    reach: string[]
    doors?: string[]
    risk?: 'read/write' | 'secret' | 'SSH' | 'browser'
  }
  // Catalog usage details shown to the agent (howToUse only included when the agent holds a live grant).
  catalogUsage?(agent: Agent, grants: Approval[], baseUrl: string, env: KindEnv): Record<string, unknown>
  // Runs once when the owner approves (or delegates) a grant; may attach resolved constants onto approval.resolved.
  onGranted?(approval: Approval, env: KindEnv): Promise<void> | void
  onEnded?(approval: Approval, env: KindEnv): Promise<void> | void
  // Payload sent over WebSocket to bottle when `where` is 'host' or 'both'.
  hostSnapshot?(approval: Approval, env: KindEnv): Record<string, unknown>
}

export type ResourceKind<Cfg = unknown> = {
  kind: string
  title: string
  where: 'speaker' | 'host' | 'both'
  defaultListed: boolean
  // Singleton kinds (`site`, `ext`, `mcp`) exist implicitly with id === kind and take no config.json entry.
  singleton?: boolean
  configSchema: z.ZodType<Cfg>
  secretsSchema?: z.ZodObject<Record<string, z.ZodType<string>>>
  // Validates & compiles one resource config; throws a descriptive Error on invalid config (rejecting Setup save).
  compile(id: string, cfg: Cfg, allResources: Record<string, unknown>): CompiledResource
  setupActions?(id: string, cfg: Cfg, secrets: Record<string, string>): SetupAction[]
  adminRoutes?(admin: Hono, env: KindEnv): void
  agentRoutes?(api: Hono<Env>, env: KindEnv): void
  start?(env: KindEnv): Promise<void> | void
  stop?(): Promise<void> | void
}
```

### 4.3 How Modular Addition Works in Practice

- **Adding a new `ResourceKind` (e.g., `speaker/kinds/postgres.ts`):**
  1. Export a `ResourceKind` with `configSchema`, `secretsSchema` (`password`), `compile()` returning `actions: ['read', 'write']` and `params: { schema: { type: 'atom' } }`, and `start()/stop()` managing its wire proxy.
  2. Add `postgresKind` to `speaker/kinds/index.ts`.
  3. `/admin` Setup automatically provides a **Preset Picker + JSON Config editor + Secret inputs** validated by `configSchema`/`secretsSchema` (no recursive form generator needed; kinds like `ssh` and `browser` keep their small custom Setup action widgets via `setupActions`/`adminRoutes`), `GET /_speaker/catalog` advertises configured instances, cards render `schema: <val>` or `schema: ANY` with inline narrowing, and `grantCovers()` attenuates `write -> read` and `ANY -> public` with zero edits anywhere else.
- **Adding a new `ResourceConfig` or Preset (e.g., `gitlab` or `safe-workspace`):**
  1. Add an entry to `speaker/presets.json` (`{ "id": "gitlab", "kind": "http", "config": { ... } }`) or paste JSON into `/admin` Setup -> **Add Resource**.
  2. `kinds[cfg.kind].compile(id, cfg, resources)` validates every field and placeholder before saving `config.json`, then calls `engine.reconcile()`.

---

## 5. Grant Wire Format, Cards, & Subagent Delegation

### 5.1 Wire Format (`speaker/grants.ts`)

Anywhere an agent, template, or group specifies wanted capabilities (`POST /_speaker/requests`, `POST /_speaker/agents`, `POST /_speaker/delegate`, `Speaker-Grant` header, `groups.<name>.items`, `bottle` `Template.want`), speaker accepts `GrantInput`:

1. **String shorthands (for unscoped and singleton asks):**
   - `"<resource>.<action>"` -> `{ resource, action, params: {} }` (e.g. `"gitlab.read"`, `"gitlab.write"`, `"notes.write"`, `"homelab.run"`, `"amazon.use"`, `"home_wifi.read"`).
   - `"site:<host>"`, `"ext:<id>"`, `"mcp:<id>"` -> `{ resource: "site", action: "connect", params: { host } }` (and `action: "use", params: { id }` for `ext`/`mcp`).
   - `"group:<name>"` -> expands into the group's `GrantInput[]` before validation.
2. **Structured JSON grant object (for scoped or call-capped asks):**
   ```json
   {
     "resource": "gitlab",
     "action": "write",
     "project": "myorg/backend/payments",
     "max": 40
   }
   ```
   Reserved top-level keys are `resource`, `action`, and `max` (positive integer). Every other key is looked up in `compiled.params` and validated against its `ParamSpec`; unknown keys fail immediately with the list of valid parameters for `resource`.

Canonical serialization (`canonicalGrantKey(grant)`) sorts `params` keys alphabetically (and sorts `set` arrays) so request deduplication, strike keys, and card diffs have a unique normal form.

### 5.2 WYSIWYS Cards, Inline Narrowing, & Escalation Diffs (`/admin` & Herdr)

`engine.cards()` returns structured `CardItem` entries consumed by both `speaker/ui.ts` and `herdr/mods/speaker/main.ts` (zero lossy prose translation):

```ts
type CardParamView = {
  name: string
  type: ParamSpec['type']
  // undefined means unscoped (`ANY`)!
  value?: string | string[]
  example?: string
  // Previous value on an active narrower grant held by the same agent, if escalating.
  was?: string | string[]
}

type CardItem = {
  key: string               // canonicalGrantKey(grant)
  grant: GrantSpec
  title: string             // e.g. "GitLab (git + REST + glab)"
  summary: string           // e.g. "https://gitlab.com"
  params: CardParamView[]   // every declared param of the resource, in declaration order
  escalates?: { fromAction: string; toAction: string }
  wider: boolean            // true when escalating or when optional scope params are ANY on a write
  tier: Tier
}
```

On `/admin` (`speaker/ui.ts`):
- **Header line:** **`write gitlab`** (`GitLab (git + REST + glab)`).
- **Explicit `ANY` & inline phone narrowing:** For every parameter in `params`, if `value` is set, render `project: myorg/backend/payments`. If `value` is `undefined`, render an amber **`project: ANY`** badge alongside a compact inline `<input name="narrow.<key>.project" placeholder="mygroup/myproject">`. Submitting the card with a filled narrowing box rewrites the approved `GrantSpec` before `engine.decide()` grants it — letting the owner narrow an overly broad ask on a phone in one tap without rejecting and waiting for a model retry.
- **Escalation `diff`:** When the agent already holds a grant on `grant.resource` that does not cover `grant`, the card highlights the exact delta (`action: read -> write`, `project: myorg/payments -> ANY`) and leaves the checkbox unticked (`wider: true`).
- **`doors` stays out of the UI:** Active `doors` tags from `compiled.describe(grant)` are saved on `Approval.doors` and emitted once in `audit('grant_created', { ..., ...(doors?.length ? { doors } : {}) })`.

### 5.3 Generic Subsumption & Subagent Delegation (`POST /_speaker/delegate`)

`grants.ts` defines one 30-line `grantCovers(compiled: CompiledResource, parent: Approval, child: GrantSpec): boolean`:
1. `parent.grant.resource === child.resource`
2. `compiled.actions.indexOf(child.action) <= compiled.actions.indexOf(parent.grant.action)`
3. For every `[name, spec]` in `Object.entries(compiled.params)`:
   - Let `p = parent.grant.params[name]`, `c = child.params[name]`.
   - If `p === undefined`: covered (`ANY` covers any narrower or `ANY` child value; for `mode === 'exclude'`, omitted parent means `[]`, which `[] ⊆ (c ?? [])` satisfies).
   - Else if `c === undefined`: returns `false` (child cannot drop a constraint parent has).
   - Else: `paramCovers(spec, p, c)` must hold.
4. If `parent.remaining !== undefined`: `child.max !== undefined && child.max <= parent.remaining`.

**Build gating (avoiding dead server code):** `grantCovers()` (~30 LOC) lands in **Commit 1** because speaker uses it immediately to let wider grants (`gitlab.write`) satisfy narrower calls (`gitlab.read`) and to compute escalation diffs on cards. The child-token minting endpoint (`POST /_speaker/delegate`), linear wallet debit/refund plumbing, and the minimal `pi-subagents` hook in `bottle` (Section 7.1 #3) are bundled together as **Commit 6 (on-demand / parked until wired)** so speaker never carries ~80 lines of uncalled delegation plumbing without a live harness caller.

**Delegation lifecycle (`POST /_speaker/delegate`, ~80 LOC when enabled):**
- Authenticated by an active parent agent token:
  ```json
  {
    "label": "review-mr-42",
    "want": [
      { "resource": "gitlab", "action": "read", "project": "myorg/backend/payments", "max": 15 }
    ],
    "duration": "30m"
  }
  ```
- Speaker generates a fresh child agent token prefixed `spk_del_<64-hex>` (bound to the same `source` IP and `host` as the parent, with `parentId: parent.id`), verifies every requested item is covered by a live parent grant, **atomically debits** `child.max` from `parentGrant.remaining`, activates the child grants immediately (`expiresAt = min(parentGrant.expiresAt, now + duration)` — **zero owner prompt**), runs `compiled.onGranted` (inheriting `parentGrant.resolved` when params match!), and returns `{ id, token, grants, env }` (where `env` maps any `http` `env` names like `GH_TOKEN` to the child's per-grant `spk_<placeholder>`).
- **Linear refund & cascade revoke:**
  - `DELETE /_speaker/agents/self` (or child expiry/revocation) ends the child agent and refunds `childGrant.remaining` back to `parentGrant.remaining` if `parentGrant` is still live.
  - Revoking or expiring a parent grant (or parent agent) recursively revokes every child grant derived from `parentGrantId`.
- **Single-call self-limiting (`Speaker-Grant` header):**
  - On any HTTP call to `$SPEAKER_URL/<id>/*`, an agent holding a wider grant (such as `gitlab.write`) may attach `Speaker-Grant: gitlab.read` (or JSON `{"resource":"gitlab","action":"read","project":"myorg/foo"}`). Speaker checks `grantCovers(held, selfLimit)` and evaluates the request against `selfLimit` for that call alone.

---

## 6. Built-In `ResourceKind` Specifications

### 6.1 `http` Kind (`speaker/kinds/http.ts`) — REST, Streamable-HTTP MCP, & CLI `HTTPS_PROXY`

Proxied CLI secrets (`secret:NAME` with `hosts` + `env`) fold completely into `http` resources. An `http` resource exposes `baseUrl` (`$SPEAKER_URL/<id>/<path>`), `hosts` (`HTTPS_PROXY` CONNECT), or both.

#### Schema
```ts
const scopeDefSchema = z.object({
  type: z.enum(['atom', 'slug', 'set']).default('atom'),
  minSegments: z.number().int().min(1).optional(),
  example: z.string().optional(),
  // Optional one-shot GET lookup at grant approval time (e.g. resolving GitLab slug -> numeric project_id).
  resolve: z.record(idSchema, z.object({
    get: z.string(),     // URL template using this scope's parameter, e.g. "https://gitlab.com/api/v4/projects/{project:urlencode}"
    pick: z.string(),    // dotted JSON field path in 200 response, e.g. "id"
  })).optional(),
  // Rule patterns: "[METHOD] [<host>]/path/**", "git:<host>/{slot}", "tool=a,b", "body.x=...", "query.x=...", "arg.x=..."
  allow: z.array(z.string().min(1)).min(1),
  // Route-specific recovery hints returned in 403 responses when a scoped call hits a known wide endpoint.
  hints: z.record(z.string(), z.string()).optional(),
  doors: z.array(z.string()).optional(),
})

export const httpConfigSchema = z.object({
  title: z.string().max(120).optional(),
  credential: idSchema.optional(), // defaults to resource id; set to share a stored secret / rotating OAuth refresh token
  baseUrl: urlSchema.optional(),
  hosts: z.array(hostPatternSchema).min(1).optional(),
  env: envNameSchema.optional(),
  mcp: z.boolean().optional(),
  auth: httpAuthSchema, // discriminated union over registered AuthDrivers
  readPolicy: z.enum(['open', 'ask', 'never']).default('ask'),
  writePolicy: z.enum(['ask', 'never']).default('ask'),
  // Patterns classified as 'read' (defaults to ["GET **", "HEAD **", "OPTIONS **"] plus MCP readOnlyHint / mcpReadMethods).
  read: z.array(z.string()).optional(),
  // Harmless identity/metadata reads allowed whenever the agent holds ANY live grant on this resource, even scoped.
  ambientRead: z.array(z.string()).optional(),
  // Ceiling condition enforced on every call to this resource, even under unscoped `write`.
  policy: z.array(z.string()).optional(),
  // Mutually exclusive target field groups (e.g. ["body.to", "body.cc", "body.bcc"]): constraining any member forces unmentioned siblings to absent.
  targets: z.array(z.array(z.string().regex(/^(body|query|arg)\./)).min(2)).optional(),
  scopes: z.record(idSchema, scopeDefSchema).default({}),
  unscopedDoors: z.array(z.string()).optional(),
  notes: z.string().max(20_000).optional(),
}).refine(c => c.baseUrl || c.hosts, 'Set baseUrl, hosts, or both')
  .refine(c => !(c.hosts && c.readPolicy === 'open'), 'readPolicy "open" is not allowed when hosts is set')
```

#### Request Matching, Hygiene, & Primitives
1. **Path hygiene (both `api.ts` reverse proxy and `proxy.ts` CONNECT tunnel):**
   - Reject any request path containing `\`, `%5c`, `%2e`, `%00`, empty segments (`//` after normalization check), `.`, or `..` before matching.
   - Strip hop-by-hop headers and method-override headers (`X-HTTP-Method-Override`, `X-HTTP-Method`, `X-Method-Override`) identically in both proxies.
   - `%2f` (case-insensitive) inside a request path segment is **rejected against `*` and `**` wildcards**, and matches **only** an exact bound `{slot:urlencode}` segment (normalized to uppercase `%2F`). This supports GitLab's `/api/v4/projects/myorg%2Fapp/**` natively while preventing `%2f` path-smuggling past wildcards.
2. **Static pattern globs vs. literal slot substitution (never string concatenation):**
   - Static config patterns in `allow`, `read`, and `policy` support `**` (any trailing path segments) and `*` both as a full segment (`/repos/*/*`) and within a segment or field value (`GET /states/sensor.*_kwh`, `query.filter_entity_id=sensor.*_kwh`, where `*` matches `[^/,]*`).
   - Bound `{param}` values substitute directly into the compiled AST as **exact literal atoms/segments** (never re-parsed as globs): `slug` binds literal path segments (`["myorg", "backend", "payments"]`) and `atom`/`set` binds literal scalars, so a grant parameter can never inject wildcards.
   - `{param:urlencode}` substitutes `encodeURIComponent(val)` as **one** single literal path segment (`"myorg%2Fbackend%2Fpayments"`).
   - `compile()` verifies every `{slot}` referenced in `allow`, `resolve`, or `hints` is either the scope's own key or a key declared in its `resolve` block. Undeclared `{typo}` placeholders fail config validation immediately.
3. **`git:<host>/{slot}` protocol macro (~15 lines in `http.ts`):**
   - Expands into exact Git Smart-HTTP routes for `{slot}` and `{slot}.git`:
     - **Read:** `GET <host>/{slot}(.git)?/info/refs` (requiring `query.service=git-upload-pack`) and `POST <host>/{slot}(.git)?/git-upload-pack`.
     - **Write:** `GET <host>/{slot}(.git)?/info/refs` (requiring `query.service=git-receive-pack`) and `POST <host>/{slot}(.git)?/git-receive-pack`.
   - Because it matches *only* those exact suffixes, a multi-segment `project` slug on single-host `gitlab.com` (even `project: "api/v4"`) can **never** collide with `gitlab.com/api/v4/projects/**`.
4. **`targets` sibling auto-closure:**
   - For each group in `targets` (such as `["body.entity_id", "body.area_id", "body.device_id", "body.label_id"]`), if a compiled rule constrains at least one field in the group, every unmentioned sibling in that group automatically appends `op: 'absent'` (`=!`).
5. **Grant-time `resolve` (zero response-stream buffering):**
   - When a scoped grant with `resolve` is approved in `onGranted`, speaker authenticates one `GET` to the expanded `resolve.<key>.get` URL (5s timeout), extracts `pick`, and stores `approval.resolved[key] = String(val)`. If the upstream returns 404/403, `onGranted` records a clear warning note on the grant. At request time, `{project_id}` matches statically from `approval.resolved`.
6. **Evaluation order on every call:**
   1. Check `policy` ceiling (if configured).
   2. Classify call as `read` or `write` (`read` patterns, `git:` upload-pack, `ambientRead`, or MCP `readOnlyHint`/`mcpReadMethods`; everything else is `write`).
   3. Find live grants on `resource` covering the required action (`write` covers `read`).
   4. If call matches `ambientRead`, any live grant on `resource` (even scoped) allows it.
   5. Otherwise, at least one live grant must satisfy all active `scopes` (skipping path checks for any scope key listed in `resolvedAuth.nativelyScoped`) and have `remaining > 0`.
   6. **Intentional inline request syntax (no accidental card spam):** If no live grant covers a `$SPEAKER_URL/<id>/<path>` call, speaker files a pending approval card **only** when the caller explicitly sends **`Speaker-Reason: <one sentence>`** (with optional `Speaker-Grant` to request a narrowed scope and `Speaker-Wait: 60` to block for approval). Calls without `Speaker-Reason` never buzz the owner — they immediately return 403 `approval_required` naming the resource's actions/scopes and telling the agent to `POST /_speaker/requests` (or retry with `Speaker-Reason`).
   7. On scope refusal, return structured 403 JSON (~60 tokens):
      ```json
      {
        "error": "denied",
        "held": { "resource": "gitlab", "action": "write", "project": "myorg/payments" },
        "failed": "POST gitlab.com/api/graphql",
        "need": "gitlab.write",
        "hint": "GraphQL spans all projects. Under a project scope, use git or `glab api projects/myorg%2Fpayments/...`, or request unscoped gitlab."
      }
      ```

#### Default Behavior Without Sub-Credential Minting (95% of Endpoints)
Most upstream providers (GitLab, Forgejo/Gitea, Bitbucket, Slack, Home Assistant, Obsidian, Google OAuth, and GitHub when configured with a PAT or OAuth token) **cannot mint attenuated child credentials**. Every `http` spec is designed to work completely on its own without sub-credential minting (`nativelyScoped: []`):
1. **No raw credential exposure:** The agent receives only an ephemeral per-grant `spk_<32-hex>` placeholder (for `HTTPS_PROXY`) or calls `$SPEAKER_URL/<id>/...`, so it cannot bypass speaker to hit other routes directly.
2. **Decomposable routes enforced on the request:** `git:<host>/{slot}` gates Git Smart-HTTP clone/fetch vs push per repository; REST path patterns (plus grant-time `resolve` for numeric IDs like GitLab `project_id`) gate REST API operations; `ambientRead` keeps harmless `/user` startup probes working.
3. **Multiplexed query routes blocked with actionable `hints`:** Cross-resource endpoints whose payloads span the entire account (`POST /graphql`, global `/search`) are refused under scoped grants with a concrete `hint` steering the CLI or model to the equivalent URL-scoped `git` / REST calls.
4. **Irreducible blind spots recorded via `doors`:** Opaque binary streams inside an allowed route (such as `git push` packfiles modifying `.gitlab-ci.yml` or `.github/workflows`) are recorded on `Approval.doors` and in `grant_created` audit logs (and can be blocked on disk when paired with a `folder` share's `exclude` globs).

When an endpoint *does* support sub-credential minting (such as `github_app`), plugging in that `AuthDriver` returns `nativelyScoped: ["repo"]`, which automatically relaxes step 3 (`/graphql` succeeds) and omits the closed scope `doors` tag in step 4 — without writing two specs.

#### `HTTPS_PROXY` Placeholder Routing, `site:` Coexistence, & Direct-Agent CLI Wrapper
- **Per-grant placeholders:** When `env` is set (e.g. `GH_TOKEN`, `GITLAB_TOKEN`), each active grant gets a random token `spk_<32-hex>` exposed in `GET /_speaker/catalog`. `proxy.ts` inspects `Authorization` (Bearer and base64 Basic) plus `auth.headerName` (when `auth.type === 'header'`) to find which grant's placeholder was sent, checks that exact grant against the request, and swaps in `resolvedAuth.proxySecret`.
- **Coexistence with `site:<host>`:**
  - In `bottle/src/sandbox.ts`, `egressProxy` routes `CONNECT <host>:443` to `speaker/proxy.ts` whenever the agent holds *any* `http` grant covering `<host>` (`proxyHosts`); otherwise it checks `site:<host>` for direct public egress.
  - Inside `speaker/proxy.ts`, if a request to `<host>` carries **no** speaker placeholder (for example, `git clone https://github.com/public/repo` with no credentials) and the agent holds `site:<host>`, `proxy.ts` forwards the unauthenticated request (enforcing DNS public-IP lookup via `BlockList`) without requiring or consuming the scoped service grant.
- **Direct-agent CLI wrapper (`enroll.sh`):**
  - Never instruct a direct agent to `export HTTPS_PROXY` or `export SSL_CERT_FILE=.../ca.pem` globally (which routes non-service hosts to `proxy.ts` 403s and overwrites the OS CA bundle with a single-cert PEM).
  - Instead, `enroll.sh` downloads `ca.pem`, concatenates `(system CA bundle + ca.pem)` into `~/.local/state/speaker/ca-bundle.pem`, and writes `~/.local/state/speaker/with-proxy`:
    ```sh
    #!/bin/sh
    # Usage: ~/.local/state/speaker/with-proxy GH_TOKEN=<placeholder> gh repo view ...
    d="${XDG_STATE_HOME:-$HOME/.local/state}/speaker"
    export HTTPS_PROXY="http://agent:$(cat "$d/token")@${SPEAKER_PROXY_HOST}"
    export SSL_CERT_FILE="$d/ca-bundle.pem" GIT_SSL_CAINFO="$d/ca-bundle.pem" NODE_EXTRA_CA_CERTS="$d/ca.pem"
    exec env "$@"
    ```

---

### 6.2 Modular `AuthDriver`s Inside `http` (`speaker/kinds/http-auth/`)

```ts
export type ResolvedAuth = {
  apply(headers: Headers, url: URL): void
  proxySecret?: string
  nativelyScoped?: string[]
}

export type AuthDriver<Cfg = unknown> = {
  type: string
  schema: z.ZodObject<any>
  secretsSchema?: z.ZodObject<Record<string, z.ZodType<string>>>
  ready(cfg: Cfg, secrets: Record<string, string>): boolean
  resolve(ctx: { id: string; cfg: Cfg; secrets: Record<string, string>; saveSecrets(next: Record<string, string>): Promise<void>; grant?: Approval }): Promise<ResolvedAuth>
  onEnded?(ctx: { id: string; cfg: Cfg; secrets: Record<string, string>; grant: Approval }): Promise<void>
  setupActions?(id: string, cfg: Cfg, secrets: Record<string, string>): SetupAction[]
  adminRoutes?(admin: Hono, env: KindEnv): void
}
```

1. **Static drivers (`none`, `bearer`, `basic`, `header`, `path` — ~45 lines total):** Direct port of existing `applyCredential` and `upstreamUrl` in `core.ts`, plus `proxySecret` support for `bearer`, `basic`, and `header`.
2. **`oauth2` driver (`speaker/kinds/http-auth/oauth2.ts`, ~75 lines using `@modelcontextprotocol/client` v2.4):**
   - Reuses `@modelcontextprotocol/client`'s built-in `discoverOAuthServerInfo`, `registerClient`, `startAuthorization`, `exchangeAuthorization`, and `refreshAuthorization` (RFC 8414 metadata, RFC 9728 Protected Resource Metadata, PKCE, and RFC 9207 `iss` mix-up validation).
   - Supports two config shapes under `auth: { type: "oauth2", ... }`:
     - **Discovery mode (remote MCPs — Linear, Notion, Sentry, Cloudflare):** `{ type: "oauth2", scopes?: string[] }` (discovers endpoints from `baseUrl` and dynamically registers client metadata into `store.json`).
     - **BYO client mode (Google Calendar, Gmail, Slack):** `{ type: "oauth2", authorizeUrl, tokenUrl, clientId, scopes }` in `config.json`, with `clientSecret` and `refreshToken` in `store.json`.
   - Mounts `GET /admin/kinds/http/oauth/start?id=<service>` (generates PKCE verifier + random `state` tied to owner session, redirects to provider) and `GET /admin/kinds/http/oauth/callback` (verifies `state` and `iss`, exchanges code, saves `refreshToken` encrypted in `store.json`, redirects to `/admin?section=setup`).
   - In-memory access-token cache per service with single-flight `refreshAuthorization()` 60s before expiry.
3. **`github_app` driver (`speaker/kinds/http-auth/github-app.ts`, ~55 lines using built-in `node:crypto`):**
   - `config.json`: `{ type: "github_app", appId: "12345", installationId: "67890", apiBase?: "https://api.github.com" }`; `store.json` secret: `{ privateKeyPem: "-----BEGIN PRIVATE KEY-----..." }`.
   - `resolve()` signs a 60s RS256 App JWT directly via `node:crypto` `sign('RSA-SHA256', Buffer.from(`${hdr}.${payload}`), privateKeyPem).toString('base64url')` (avoiding `pnpm` strict-isolation issues on transitive `jose` and adding zero dependencies), then calls `POST /app/installations/{installationId}/access_tokens` with:
     - `repositories: [grant.params.repo.split('/')[1]]` (when `grant.params.repo` is set, verifying owner matches installation account)
     - `permissions`: `{ metadata: "read", contents: write ? "write" : "read", issues: write ? "write" : "read", pull_requests: write ? "write" : "read" }` (never requesting `workflows: "write"` unless an explicit `workflows: "allow"` parameter is configured and granted).
   - Caches `{ token, expiresAt }` keyed by `grant.id` (refreshing transparently if the speaker grant lasts > 1h), returns `nativelyScoped: grant.params.repo ? ['repo'] : []`, and calls `DELETE /installation/token` in `onEnded()`.

---

### 6.3 Complete Reference Presets (`speaker/presets.json`)

```json
{
  "github": {
    "kind": "http",
    "title": "GitHub (git + REST + gh)",
    "hosts": ["github.com", "api.github.com"],
    "env": "GH_TOKEN",
    "auth": { "type": "bearer" },
    "ambientRead": ["GET api.github.com/user", "GET api.github.com/rate_limit"],
    "scopes": {
      "repo": {
        "type": "slug",
        "minSegments": 2,
        "example": "owner/name",
        "allow": [
          "git:github.com/{repo}",
          "api.github.com/repos/{repo}/**"
        ],
        "hints": {
          "POST api.github.com/graphql": "gh pr and gh issue use GraphQL (all repos). With a PAT under a repo scope, use git and `gh api repos/{repo}/...`, ask for unscoped github.write, or switch github auth to github_app."
        },
        "doors": ["git-packfile-workflows"]
      }
    },
    "unscopedDoors": ["all-repos", "graphql"],
    "notes": "Run `gh auth setup-git` once so git uses GH_TOKEN."
  },
  "gitlab": {
    "kind": "http",
    "title": "GitLab (git + REST + glab)",
    "hosts": ["gitlab.com"],
    "env": "GITLAB_TOKEN",
    "auth": { "type": "bearer" },
    "ambientRead": ["GET gitlab.com/api/v4/user", "GET gitlab.com/api/v4/version"],
    "scopes": {
      "project": {
        "type": "slug",
        "minSegments": 2,
        "example": "mygroup/myproject",
        "resolve": {
          "project_id": { "get": "https://gitlab.com/api/v4/projects/{project:urlencode}", "pick": "id" }
        },
        "allow": [
          "git:gitlab.com/{project}",
          "gitlab.com/api/v4/projects/{project:urlencode}/**",
          "gitlab.com/api/v4/projects/{project_id}/**"
        ],
        "hints": {
          "POST gitlab.com/api/graphql": "GraphQL spans all projects. Under a project scope, use git or `glab api projects/{project:urlencode}/...`, or request unscoped gitlab."
        },
        "doors": ["git-packfile-ci"]
      }
    },
    "unscopedDoors": ["all-projects", "graphql"]
  },
  "slack": {
    "kind": "http",
    "title": "Slack Web API",
    "baseUrl": "https://slack.com/api",
    "auth": { "type": "bearer" },
    "read": ["GET **", "POST /conversations.history", "POST /conversations.replies", "POST /conversations.list", "POST /users.list"],
    "targets": [["body.channel", "query.channel"]],
    "scopes": {
      "channel": {
        "type": "atom",
        "example": "C01234567",
        "allow": ["POST /chat.postMessage", "POST /conversations.history", "POST /conversations.replies", "body.channel={channel}"]
      }
    }
  },
  "gcal": {
    "kind": "http",
    "title": "Google Calendar",
    "baseUrl": "https://www.googleapis.com/calendar/v3",
    "auth": {
      "type": "oauth2",
      "authorizeUrl": "https://accounts.google.com/o/oauth2/v2/auth",
      "tokenUrl": "https://oauth2.googleapis.com/token",
      "clientId": "",
      "scopes": ["https://www.googleapis.com/auth/calendar"]
    },
    "scopes": {
      "calendar": {
        "type": "atom",
        "example": "primary",
        "allow": ["/calendars/{calendar}/**"]
      }
    }
  },
  "homeassistant-todo": {
    "kind": "http",
    "title": "Home Assistant To-Do Lists",
    "baseUrl": "https://homeassistant.example.com/api/services/todo",
    "auth": { "type": "bearer" },
    "read": ["POST /get_items"],
    "targets": [["body.entity_id", "body.area_id", "body.device_id", "body.label_id"]],
    "scopes": {
      "list": {
        "type": "atom",
        "example": "todo.shopping",
        "allow": ["/**", "body.entity_id={list}"]
      }
    }
  },
  "obsidian": {
    "kind": "http",
    "title": "Obsidian Local REST API",
    "baseUrl": "https://obsidian.example.com",
    "auth": { "type": "bearer" },
    "read": ["GET **", "POST /search/**"],
    "scopes": {
      "folder": {
        "type": "slug",
        "example": "projects",
        "allow": ["/vault/{folder}/**"],
        "doors": ["vault-wide-search-if-read-includes-search"]
      }
    }
  },
  "linear": {
    "kind": "http",
    "title": "Linear (Remote MCP)",
    "baseUrl": "https://mcp.linear.app/mcp",
    "mcp": true,
    "auth": { "type": "oauth2" }
  }
}
```

---

### 6.4 `folder` & `ssh` Kinds (`speaker/kinds/jump.ts` + `speaker/jump.ts`)

`jump.ts` keeps its `ssh2` server and SFTP stream filter, refactored to read `resources` of kind `ssh` and `folder` and enforce two clean blast-radius upgrades (~55 lines using standard libraries):

1. **`folder` kind (`read` vs `write` + `subpath` + `exclude`):**
   - `defaultListed: false`, `where: 'both'`, `actions: ['read', 'write']`.
   - `configSchema`: `{ target: idSchema, path: absPathSchema, exclude: z.array(globSchema).default(['.env*', '.git/hooks/**', '.github/workflows/**', '.gitlab-ci.yml']) }`.
   - `params`:
     - `subpath`: `{ type: 'slug', prefix: true, example: 'src' }` — narrows the virtual SFTP root to `posix.join(cfg.path, subpath)`.
     - `exclude`: `{ type: 'set', mode: 'exclude' }` — unioned with `cfg.exclude` and checked via Node's built-in `path.posix.matchesGlob(relPath, pattern)`. Any SFTP operation touching a matched relative path returns `STATUS_CODE.PERMISSION_DENIED` (hiding `.env*` from reads, optionally protecting `.git/**`, and blocking `.github/workflows/**` tampering locally while keeping normal `sshfs` atomic saves working).
2. **`ssh` kind (`argv` via `shell-quote`):**
   - `defaultListed: false`, `where: 'speaker'`, `actions: ['run']`.
   - `configSchema`: existing `targetSchema` (`host`, `port`, `account`, `hostKey`, `from`, `sudo`, `home`, `sftp`) + optional `allowedArgv: z.array(z.array(z.string()))` policy ceiling.
   - `params`: `{ argv: { type: 'argv', example: ['journalctl', '-u', 'caddy', '-n', '*'] } }`.
   - **Enforcement in `jump.ts`:**
     - Agents invoke normal `ssh ... <target> <command>`. When `grant.params.argv` (or `cfg.allowedArgv`) is active, `jump.ts` **refuses interactive PTY/shell channels**, parses the command string via `shell-quote` (`parse(cmd, () => { throw new Error('$VAR not allowed') })`, rejecting any non-string `{ op }` token such as `|`, `;`, `&`, `>`, `<`, `(`, `)`), verifies the resulting `string[]` matches the approved `argv` length and slots (`"*"` matching one single argument), and executes `quote(tokens)` on the upstream target.
     - Unscoped `homelab.run` (`argv: ANY`) permits arbitrary commands and logs `doors: ["arbitrary-shell"]` (plus `"passwordless-sudo"` when `cfg.sudo` is true).

---

### 6.5 `browser`, `secret`, and Singleton Host Kinds (`site`, `ext`, `mcp`)

- **`browser` kind (`speaker/kinds/browser.ts`):** wraps `speaker/browser.ts`; `actions: ['use']`, `params: {}`, mounts `POST /_speaker/browser/:id` (keeping the existing agent path), `doors`: `["live-browser-session"]`.
- **`secret` kind (`speaker/kinds/secret.ts`):** for released plain values only (`home_wifi`, etc.); `actions: ['read']`, `params: {}`, `secretsSchema: z.object({ value: singleLineString })`, mounts `GET /_speaker/secrets/:id`, `doors`: `["raw-secret-released"]`.
- **Singleton host kinds (`speaker/kinds/host-kinds.ts`):**
  - `site`: `singleton: true`, `where: 'host'`, `actions: ['connect']`, `params: { host: { type: 'host', required: true } }`.
  - `ext` & `mcp`: `singleton: true`, `where: 'host'`, `actions: ['use']`, `params: { id: { type: 'atom', required: true } }` (`validateRequest` checks `agent.host` catalog).

---

## 7. Bottle & Herdr Integration

### 7.1 `bottle` Changes (`bottle/src/`)
1. **Unified proxy host snapshots (`speaker.ts`, `agents.ts`, `sandbox.ts`):**
   - WebSocket `Grant` snapshot replaces `secretHosts` with generic `proxyHosts?: string[]` emitted by `httpKind.hostSnapshot()` whenever an `http` grant has `hosts`.
   - `egressDecision` routes any hostname matching `unexpired(live.proxyHosts)` through `speaker/proxy.ts` (`decision === 'speaker'`), and any hostname matching `unexpired(live.hosts)` (`site:` grants) direct.
2. **Token spend budgets on the model door (`grants.ts`, `sandbox.ts`):**
   - `Template.limits` adds `maxModelTokens?: number` alongside `maxModelRequests`.
   - In `sandbox.ts` `forward()`, when `record` is set (`model-calls.jsonl`), extract `usage.total_tokens` from the final JSON body (or final SSE `data:` chunk containing `"usage"`), increment `live.modelTokens`, and refuse new model calls with HTTP 429 (`model token limit <N> reached; the owner can raise it`) once `live.modelTokens >= live.maxModelTokens`.
3. **Minimal Pi-in-`bottle` subagent hook (`sandbox.ts` + `bottle/guest/extensions/bottle-pi-interface/index.ts`, ~25 LOC, landed with `POST /_speaker/delegate`):**
   - **Host `speakerDoor` pass-through (~5 LOC in `bottle/src/sandbox.ts`):** Today `speakerDoor` overwrites every guest `Authorization` header with the VM's root `speaker.agentToken` (the guest only holds a placeholder in `SPEAKER_TOKEN`), and `speakerRequestAllowed` blocks unknown `/_speaker/*` routes. Allow `POST /_speaker/delegate` and `DELETE /_speaker/agents/self`, and when a guest request carries `Authorization: Bearer spk_del_<64-hex>`, forward that delegated header untouched instead of overwriting it with `speaker.agentToken` (while refusing `POST /_speaker/requests` on `spk_del_*` tokens so delegated subagents cannot buzz the owner to escalate). `HTTPS_PROXY` CLI calls (`gh`, `git`, `glab`) isolate inside the same VM automatically via the child grant's `spk_<placeholder>` in `GH_TOKEN` / `GITLAB_TOKEN` with zero changes to `egressProxy`.
   - **Guest `pi-subagents` wrapper (~20 LOC in `bottle-pi-interface/index.ts`):** `pi-subagents` is already in `ALWAYS_ON` (`bottle/guest/Dockerfile`). `bottle-pi-interface` wraps the `subagent` tool execution (adding an optional `grants?: GrantInput[]` parameter, defaulting when omitted to the read-only slice of the parent's active `http` grants so untrusted-input subagents drop write authority automatically):
     1. Before spawning the child `pi` process, `POST /_speaker/delegate` mints `{ token: "spk_del_...", env }`.
     2. Pass `SPEAKER_TOKEN: token` and `...env` (e.g. `GH_TOKEN`) into the child process's `env` only (leaving the parent Pi process's `process.env` untouched).
     3. In `finally` when the subagent finishes, call `DELETE /_speaker/agents/self` with `Authorization: Bearer ${token}` to revoke the child token and refund unused `max` calls to the parent.

### 7.2 Herdr Mod Compatibility (`herdr/mods/speaker/main.ts`)
The Herdr inbox card and active-agent `kindGrid` layout (`+` 2-column kind rows, muted text + `pencil-off.svg` for read-only, collapsible `web` `+N`, red/amber alert lines, duration chips, `a`/`d` hotkeys, and `Items…` deep-link to `/admin#request-<id>`) stay **visually identical** with ~15 lines of wiring adjustments:
1. **No dropped modular kinds:** `kindGrid` iterates `[...kindOrder, ...unknownKinds]` (mapping `http` -> `"service"` and `site` -> `"web"` labels) instead of `for (const k of kindOrder)` alone, so newly registered `ResourceKind` modules render automatically without rebuilding the Herdr mod.
2. **Server-supplied chip fields replace regex parsing:** `/admin/api/pending` and `/admin/api/active` include `{ label, readOnly, scopeLabel }` on each item alongside `warning` and `risk`. `tokEl` drops client-side `isRo` / `shortParts` string regexes, renders `scopeLabel` (`[myorg/payments]`, `[/src]`, `[journalctl…]`) in place of today's generic `[scoped]` tag, and surfaces escalation diffs (`was myorg/payments -> ANY`) through the existing `alerts` row and hover tooltip. Clicking **`Items…`** opens `/admin#request-<id>` whenever the owner wants per-item checkboxes or inline parameter narrowing.

---

## 8. File Map, Net Line Budget, & Staged Build Sequence

### 8.1 Target File Layout, Dependencies, & Estimated Line Delta

**Dependencies (`AGENTS.md` authorization):** Only one new package is added across the plan — `"shell-quote": "latest"` (plus `"@types/shell-quote": "latest"`) in `speaker/package.json` (and `pnpm-lock.yaml`) for Commit 5's `ssh` `argv` parser/quoter. Everything else uses Node 26 built-ins (`node:crypto` RS256 signing, `node:path` `posix.matchesGlob`) and already-installed direct dependencies (`zod` v4, `@modelcontextprotocol/client` v2.4, `liquidjs`).

**Agent-facing text rule:** All new or updated strings sent to agents live in `speaker/messages.md` (rendered via `say()` in `speaker/messages.ts`), `speaker/speaker-creds/SKILL.md`, and `bottle/prompts.md` (+ `bottle/test/prompts.snapshot.md`), never hardcoded inline in TypeScript handlers.

| File | Role | Est. Delta |
| --- | --- | --- |
| `speaker/kinds/types.ts` *(new)* | `ResourceKind`, `CompiledResource`, `ParamSpec`, `AuthDriver` types | +95 |
| `speaker/grants.ts` *(new, replaces `items.ts`)* | `GrantSpec` parser/normalizer, 5 `ParamSpec` validators, `grantCovers()`, `errorBody` | +160 / -211 |
| `speaker/kinds/http.ts` *(new)* | `http` kind compiler, host-qualified matcher, `git:` macro, `{slot:urlencode}`, `targets`, `resolve`, reverse-proxy & `proxy.ts` wiring | +240 |
| `speaker/kinds/http-auth/{static,oauth2,github-app}.ts` *(new)* | Static auth drivers, MCP-SDK `oauth2` driver, `node:crypto` `github_app` minter | +175 |
| `speaker/kinds/{jump,browser,secret,host-kinds,index}.ts` *(new)* | Thin `ResourceKind` wrappers over `jump.ts`, `browser.ts`, released secrets, and `site`/`ext`/`mcp` | +145 |
| `speaker/presets.json` *(new)* | Built-in presets (`github`, `gitlab`, `slack`, `gcal`, `homeassistant-todo`, `obsidian`, `linear`, `anthropic`, `openai`, `openrouter`, `context7`) | +145 (JSON) |
| `speaker/jump.ts` | Read `ssh`/`folder` from unified `resources`; add folder `subpath` + `exclude` globs (`posix.matchesGlob`); add SSH `argv` execution (`shell-quote`) | +55 / -75 |
| `speaker/proxy.ts` | Per-grant placeholder lookup (`Authorization` + `headerName`), `site:` unauthenticated pass-through, shared header stripping | +45 / -25 |
| `speaker/engine.ts` | Store `GrantSpec` + `remaining` + `parentGrantId` + `resolved`; structured `cards()`; cascade revoke & linear refund | +70 / -30 |
| `speaker/core.ts` & `speaker/api.ts` | Replace hardcoded kinds/services/secrets maps with `ResourceKind` registry; intentional `Speaker-Reason` gate; `POST /_speaker/delegate` | +95 / -290 |
| `speaker/admin.ts` & `speaker/ui.ts` | Preset picker + JSON/secrets Setup editor, WYSIWYS param/`ANY`/inline-narrowing/diff cards | +75 / -160 |
| `speaker/catalog.ts`, `speaker/messages.md`, `SKILL.md`, & `enroll.sh` | Generic `ResourceKind`-driven catalog; updated Liquid parts in `messages.md` & `SKILL.md`; safe `with-proxy` CA-bundle wrapper | +55 / -125 |
| `speaker/tsconfig.json`, `speaker/Dockerfile`, & `speaker/Dockerfile.dockerignore` | Add `kinds/**/*.ts` to `tsconfig` `include`, and allowlist/copy `speaker/kinds` + `speaker/presets.json` into the container image | +5 / -2 |
| `bottle/prompts.md`, `bottle/src/{grants,sandbox,agents,speaker}.ts`, & `herdr/mods/speaker/main.ts` | Updated `prompts.md` (+ snapshot), `proxyHosts`, `/_speaker/delegate` hook, `maxModelTokens`, Herdr structured card lines | +105 / -45 |
| **Total TypeScript code** | **Full modular kinds + OAuth 2.1 + `github_app` + `folder`/`ssh` scoping + delegation** | **~+1,295 / -941 (~+355 net LOC)** |

### 8.2 Six-Commit Build & Verification Sequence

Tag `pre-modular-resources-<date>` before Commit 1 so the pre-refactor baseline stays one command away.

1. **Commit 1 — `ResourceKind` registry, `grants.ts`, unified `config.json`/`store.json`, and Preset + JSON `/admin` Setup:**
   - Land `speaker/grants.ts`, `speaker/kinds/types.ts`, `speaker/kinds/index.ts`, generic `catalog.ts`, and the Preset Picker + JSON/secrets Setup editor, porting existing `http` (static auth), `jump`, `browser`, `secret`, and host kinds with parity behavior. Update `speaker/tsconfig.json` (`kinds/**/*.ts`), `speaker/Dockerfile`, and `speaker/Dockerfile.dockerignore` (`!speaker/kinds`, `!speaker/presets.json`).
   - *Check:* `mise run check && mise run test`; unlock `/admin`, load a preset, create/revoke a grant.
2. **Commit 2 — `http` kind full power + CLI `HTTPS_PROXY` unification + `with-proxy`:**
   - Fold `hosts` + `env` into `http`, delete old proxied-secret code and hardcoded `github.com` catalog hint, add `git:` macro, `{slot:urlencode}`, `ambientRead`, `policy`, `targets` auto-closure, grant-time `resolve`, `site:` coexistence, structured 403 hints, and `enroll.sh` `with-proxy`. Update `bottle` `proxyHosts`.
   - *Check:* Unit tests on `http.ts` (`gitlab.com` nested slug + `/api/v4` non-collision, `%2F` literal vs wildcard rejection, `targets` sibling closure, `site:github.com` unauthenticated clone coexistence); one real throwaway GitHub repo check (`clone`, `push`, `/graphql` hint).
3. **Commit 3 — `oauth2` and `github_app` `AuthDriver`s:**
   - Land `http-auth/oauth2.ts` (MCP SDK discovery + BYO OAuth2) and `http-auth/github-app.ts` (`node:crypto` RS256 JWT + installation token mint/revoke + `nativelyScoped: ['repo']`).
   - *Check:* Unit test token refresh/revocation mocks; one real OAuth connect in `/admin` (remote MCP or Google Calendar) and one `github_app` scoped `gh pr list` call verifying `/graphql` succeeds while workflows remain closed.
4. **Commit 4 — WYSIWYS cards, inline phone narrowing, & escalation diffs (`/admin` + Herdr):**
   - Render explicit parameter rows, `ANY` badges, inline narrowing inputs on `/admin`, and escalation diffs in `ui.ts` and `herdr/mods/speaker/main.ts`.
   - *Check:* Trigger an unscoped `gitlab.write` ask, narrow `project` inline on `/admin`, approve, then request unscoped `gitlab.write` to verify the escalation diff card.
5. **Commit 5 — `folder` (`subpath` + `exclude`), `ssh` (`argv` tuples via `shell-quote`), & `bottle` `maxModelTokens`:**
   - Enforce SFTP `subpath` chroot narrowing, `exclude` globs via `node:path` `posix.matchesGlob` (blocking `.env*` and `.github/workflows/**`), exact-length `argv` execution via `shell-quote` on `ssh` grants, and `maxModelTokens` on `bottle`'s model door.
   - *Check:* Fast integration test in `speaker.test.ts` mounting/accessing a temp SFTP share under `folder` `write` + `exclude` (verifying atomic file save works while `.github/workflows/ci.yml` write returns permission denied), running an allowlisted `ssh` `argv` tuple vs rejected shell operator / extra flag, and verifying `bottle` token-cap 429.
6. **Commit 6 *(Parked / On-Demand — land together when enabling subagent isolation)* — `POST /_speaker/delegate` + Pi-in-`bottle` `pi-subagents` hook (~105 LOC):**
   - Land `POST /_speaker/delegate` + `DELETE /_speaker/agents/self` (linear `max` debit/refund & tree cascade revocation), `Speaker-Grant` per-call self-limiting, `speakerDoor` `spk_del_*` pass-through in `bottle/src/sandbox.ts`, and the ~20-line `pi-subagents` wrapper in `bottle/guest/extensions/bottle-pi-interface/index.ts` (rebuilding only the Pi tree via `mise run bottle build pi`).
   - *Check:* Unit tests on linear quota exhaustion + refund and cascade revoke; one `bottle` run where Pi spawns a `pi-subagents` worker confirming the child can `read` an approved repo while a write attempt from the child is refused 403.
