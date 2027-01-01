import { registerHttpHelpRoutes } from './http-help.ts'
import { z } from 'zod'
import { covers, envNameSchema, hostPatternSchema, idSchema, mcpReadMethods, urlSchema } from '../grants.ts'
import { authDrivers, driverOf, httpAuthSchema } from './http-auth/index.ts'
import { type Approval, type GrantSpec, type KindEnv, type ParamSpec, type ResourceKind } from './types.ts'

const scopeDefSchema = z.object({
  type: z.enum(['atom', 'slug', 'set']).default('atom'),
  minSegments: z.number().int().min(1).optional(),
  example: z.union([z.string(), z.array(z.string())]).optional(),
  allow: z.array(z.string().min(1)).min(1),
  hints: z.record(z.string(), z.string()).optional(),
})

const httpConfigSchema = z
  .object({
    title: z.string().max(120).optional(),
    credential: idSchema.optional(),
    baseUrl: urlSchema.optional(),
    hosts: z.array(hostPatternSchema).min(1).optional(),
    env: envNameSchema.optional(),
    mcp: z.boolean().optional(),
    auth: httpAuthSchema,
    readPolicy: z.enum(['open', 'ask', 'never']).default('ask'),
    writePolicy: z.enum(['ask', 'never']).default('ask'),
    read: z.array(z.string()).optional(),
    ambientRead: z.array(z.string()).optional(),
    policy: z.array(z.string()).optional(),
    // Fail closed for old policies until the owner replaces them with explicit absence rules.
    targets: z.never({ error: 'Replace targets with explicit field=! rules before loading this policy' }).optional(),
    scopes: z.record(idSchema, scopeDefSchema).default({}),
    notes: z.string().max(20_000).optional(),
  })
  .refine((c) => Boolean(c.baseUrl || c.hosts?.length), 'Set baseUrl, hosts, or both')
  .refine((c) => !(c.hosts?.length && c.readPolicy === 'open'), 'readPolicy "open" is not allowed when hosts is set')

type HttpConfig = z.infer<typeof httpConfigSchema>

type Bindings = Record<string, string | string[]>
type FieldRule = { src: 'body' | 'query' | 'arg'; path: string; op: '=' | 'absent' | 'any'; values: string[] }
type RouteRule = { method?: string; host?: string; segs: string[] }
type GitRule = { host: string; slot: string }
type RuleSet = { routes: RouteRule[]; gits: GitRule[]; fields: FieldRule[]; tools: string[] }

export type HttpCall = {
  method: string
  host?: string
  path: string
  query?: Record<string, string | string[]>
  body?: { json: unknown }
  mcp?: boolean
  mcpReadOnlyTools?: ReadonlySet<string>
}

export type MatchResult =
  | { ok: true; action: 'read' | 'write'; ambient?: boolean }
  | {
      ok: false
      reason: 'path_hygiene' | 'policy' | 'no_grant' | 'action' | 'budget' | 'scope'
      action: 'read' | 'write'
      failed?: string
      need?: string
      hint?: string
    }

const defaultRead = ['GET **', 'HEAD **', 'OPTIONS **']
const slotRe = /\{([^}]+)\}/g
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const splitPath = (p: string) => (p === '/' ? [] : p.slice(1).split('/'))
const scalar = (v: unknown) => typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean'

function parseRules(patterns: readonly string[]): RuleSet {
  const out: RuleSet = { routes: [], gits: [], fields: [], tools: [] }
  for (const raw of patterns) {
    const token = raw.trim()
    let m: RegExpExecArray | null
    if ((m = /^git:([^/\s]+)\/\{([a-zA-Z0-9_-]+)\}$/.exec(token))) {
      hostPatternSchema.parse(m[1])
      out.gits.push({ host: m[1].toLowerCase(), slot: m[2] })
    } else if ((m = /^tool=([^\s,]+(?:,[^\s,]+)*)$/.exec(token))) {
      out.tools.push(...m[1].split(','))
    } else if ((m = /^(body|query|arg)\.([^\s=]+)=(.+)$/.exec(token))) {
      const op = m[3] === '!' ? 'absent' : m[3] === '*' ? 'any' : '='
      out.fields.push({ src: m[1] as FieldRule['src'], path: m[2], op, values: op === '=' ? m[3].split(',') : [] })
    } else {
      const mm = /^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+(.+)$/.exec(token)
      const target = (mm ? mm[2] : token).trim()
      if (target === '**') {
        out.routes.push({ method: mm?.[1], segs: ['**'] })
        continue
      }
      const slash = target.indexOf('/')
      if (slash === -1) throw new Error(`Invalid HTTP rule "${raw}": missing path`)
      const host = slash === 0 ? undefined : target.slice(0, slash).toLowerCase()
      if (host && !host.includes('{')) hostPatternSchema.parse(host)
      const segs = splitPath(target.slice(slash))
      if (segs.slice(0, -1).includes('**')) throw new Error(`Invalid HTTP rule "${raw}": "**" must be trailing`)
      out.routes.push({ method: mm?.[1], host, segs })
    }
  }
  return out
}

function checkSlots(text: string, valid: Set<string>, where: string) {
  for (const [, inner] of text.matchAll(slotRe)) {
    const [slot, mod, extra] = inner.split(':')
    if (extra !== undefined || (mod !== undefined && mod !== 'urlencode'))
      throw new Error(`Invalid placeholder "{${inner}}" in ${where}`)
    if (!valid.has(slot)) throw new Error(`Undeclared placeholder "{${slot}}" in ${where}`)
  }
}

const substitute = (text: string, bindings: Bindings) =>
  text.replace(slotRe, (full, inner: string) => {
    const [slot, mod] = inner.split(':')
    const val = bindings[slot]
    return typeof val === 'string' ? (mod === 'urlencode' ? encodeURIComponent(val) : val) : full
  })

function hygieneOk(path: string): boolean {
  if (!path.startsWith('/') || /\\|%5c|%2e|%00|\0|\/\//i.test(path)) return false
  return splitPath(path).every((seg) => {
    if (seg === '.' || seg === '..') return false
    try {
      const dec = decodeURIComponent(seg)
      return dec !== '.' && dec !== '..'
    } catch {
      return false
    }
  })
}

function matchSegExpr(pat: string, seg: string, bindings: Bindings): boolean {
  let re = '^'
  let idx = 0
  for (const m of pat.matchAll(slotRe)) {
    re += esc(pat.slice(idx, m.index)).replaceAll('\\*', '[^/,]*')
    const [slot, mod] = m[1].split(':')
    const val = bindings[slot]
    if (typeof val !== 'string') return false
    re += esc(mod === 'urlencode' ? encodeURIComponent(val) : val)
    idx = m.index + m[0].length
  }
  return new RegExp(`${re}${esc(pat.slice(idx)).replaceAll('\\*', '[^/,]*')}$`).test(seg)
}

function matchRoute(
  rule: RouteRule,
  method: string,
  host: string,
  segs: string[],
  bindings: Bindings,
  allowCatchAllEncodedSlash = false,
): boolean {
  if (rule.method && rule.method !== method) return false
  if (rule.host && (!host || !covers(rule.host, host))) return false
  let ri = 0
  for (const p of rule.segs) {
    if (p === '**')
      return (allowCatchAllEncodedSlash && rule.segs.length === 1) || segs.slice(ri).every((s) => !/%2f/i.test(s))
    const m = /^\{([a-zA-Z0-9_-]+)(?::(urlencode))?\}$/.exec(p)
    if (m) {
      const val = bindings[m[1]]
      if (val === undefined) return false
      if (m[2] === 'urlencode') {
        if (typeof val !== 'string' || ri >= segs.length) return false
        if (segs[ri++].replace(/%2f/gi, '%2F') !== encodeURIComponent(val)) return false
      } else if (Array.isArray(val)) {
        if (ri >= segs.length || /%2f/i.test(segs[ri]) || !val.includes(segs[ri++])) return false
      } else {
        for (const part of val.split('/')) {
          if (ri >= segs.length || /%2f/i.test(segs[ri]) || segs[ri++] !== part) return false
        }
      }
      continue
    }
    if (ri >= segs.length || /%2f/i.test(segs[ri])) return false
    if (p !== '*' && !matchSegExpr(p, segs[ri], bindings)) return false
    ri++
  }
  return ri === segs.length
}

function matchGit(
  git: GitRule,
  method: string,
  host: string,
  segs: string[],
  query: Record<string, string | string[]>,
  bindings: Bindings | undefined,
  allowWrite: boolean,
): boolean {
  if (!host || !covers(git.host, host)) return false
  const isRefs = method === 'GET' && segs.at(-2) === 'info' && segs.at(-1) === 'refs'
  const isUp =
    (isRefs && query.service === 'git-upload-pack') || (method === 'POST' && segs.at(-1) === 'git-upload-pack')
  const isDown =
    allowWrite &&
    ((isRefs && query.service === 'git-receive-pack') || (method === 'POST' && segs.at(-1) === 'git-receive-pack'))
  if (!isUp && !isDown) return false
  const repo = segs.slice(0, isRefs ? -2 : -1)
  if (!repo.length || repo.some((s) => /%2f/i.test(s))) return false
  if (!bindings) return true
  const val = bindings[git.slot]
  if (typeof val !== 'string') return false
  const expected = val.split('/')
  const withGit = [...expected.slice(0, -1), `${expected.at(-1)}.git`]
  return [expected, withGit].some((c) => c.length === repo.length && c.every((part, i) => part === repo[i]))
}

function walkPath(root: unknown, keys: string[]): [boolean, unknown] | undefined {
  let at = root
  for (const key of keys) {
    if (Array.isArray(at)) return undefined
    if (typeof at !== 'object' || at === null || !Object.hasOwn(at, key)) return [false, undefined]
    at = (at as Record<string, unknown>)[key]
  }
  return [true, at]
}

function matchFieldValue(pattern: string, val: unknown, bindings: Bindings): boolean {
  if (!scalar(val)) return false
  const text = String(val)
  const exact = /^\{([a-zA-Z0-9_-]+)\}$/.exec(pattern)
  if (exact) {
    const bound = bindings[exact[1]]
    return Array.isArray(bound) ? bound.includes(text) : bound === text
  }
  return matchSegExpr(pattern, text, bindings)
}

function fieldOk(rule: FieldRule, root: unknown, bindings: Bindings): boolean {
  const field = walkPath(root, rule.src === 'query' ? [rule.path] : rule.path.split('.'))
  if (!field) return false // A path through an array cannot establish absence.
  const [present, value] = field
  if (rule.op === 'any') return present
  if (rule.op === 'absent') return !present
  if (!present || (Array.isArray(value) && value.length === 0)) return false
  return (Array.isArray(value) ? value : [value]).every((v) => rule.values.some((p) => matchFieldValue(p, v, bindings)))
}

function checkRuleSet(
  set: RuleSet,
  req: HttpCall,
  host: string,
  segs: string[],
  bindings: Bindings,
  allowGitWrite: boolean,
  allowCatchAllEncodedSlash = false,
): boolean {
  const query = req.query ?? {}
  if (set.routes.length || set.gits.length) {
    const hit =
      set.routes.some((r) => matchRoute(r, req.method, host, segs, bindings, allowCatchAllEncodedSlash)) ||
      set.gits.some((g) => matchGit(g, req.method, host, segs, query, bindings, allowGitWrite))
    if (!hit) return false
  }
  const fields = set.fields
  if (!fields.filter((r) => r.src === 'query').every((f) => fieldOk(f, query, bindings))) return false
  const bodyFields = fields.filter((r) => r.src === 'body')
  if (
    bodyFields.length &&
    (req.body?.json === undefined || !bodyFields.every((f) => fieldOk(f, req.body?.json, bindings)))
  )
    return false
  const argFields = fields.filter((r) => r.src === 'arg')
  if (set.tools.length || argFields.length) {
    if (!req.mcp || req.body?.json === undefined) return false
    const msgs = Array.isArray(req.body.json) ? req.body.json : [req.body.json]
    for (const msg of msgs as { method?: unknown; params?: { name?: unknown; arguments?: unknown } }[]) {
      if (typeof msg?.method !== 'string') return false
      if (msg.method.startsWith('notifications/') || mcpReadMethods.has(msg.method)) continue
      if (msg.method !== 'tools/call') return false
      if (set.tools.length && !set.tools.some((t) => matchFieldValue(t, msg.params?.name, bindings))) return false
      if (!argFields.every((f) => fieldOk(f, msg.params?.arguments, bindings))) return false
    }
  }
  return true
}

function compilePolicy(cfg: HttpConfig) {
  const mcp = Boolean(cfg.mcp)
  const defaultHost = cfg.baseUrl ? new URL(cfg.baseUrl).hostname : ''
  const read = parseRules(cfg.read ?? defaultRead)
  const ambient = cfg.ambientRead?.length ? parseRules(cfg.ambientRead) : undefined
  const policy = cfg.policy?.length ? parseRules(cfg.policy) : undefined
  const scopes = Object.entries(cfg.scopes).map(([key, def]) => ({
    key,
    allow: parseRules(def.allow),
    hints: Object.entries(def.hints ?? {}).map(([rule, hint]) => [parseRules([rule]), hint] as const),
  }))
  const gits = scopes.flatMap(({ allow }) => allow.gits)

  function classifyAction(req: HttpCall, host: string, segs: string[]): 'read' | 'write' {
    if (mcp && req.method === 'DELETE') return 'read'
    if (mcp && req.method === 'POST') {
      if (req.body?.json === undefined) return 'write'
      const msgs = Array.isArray(req.body.json) ? req.body.json : [req.body.json]
      const allRead = (msgs as { method?: unknown; params?: { name?: unknown } }[]).every((m) => {
        if (typeof m?.method !== 'string') return false
        if (m.method.startsWith('notifications/') || mcpReadMethods.has(m.method)) return true
        return (
          m.method === 'tools/call' &&
          typeof m.params?.name === 'string' &&
          Boolean(req.mcpReadOnlyTools?.has(m.params.name))
        )
      })
      return allRead ? 'read' : 'write'
    }
    if (gits.some((g) => matchGit(g, req.method, host, segs, req.query ?? {}, undefined, true)))
      return gits.some((g) => matchGit(g, req.method, host, segs, req.query ?? {}, undefined, false)) ? 'read' : 'write'
    if (checkRuleSet(read, req, host, segs, {}, false, true)) return 'read'
    if (ambient && checkRuleSet(ambient, req, host, segs, {}, false)) return 'read'
    return 'write'
  }

  const hasBody = (rules?: RuleSet) =>
    rules && (rules.tools.length > 0 || rules.fields.some((field) => field.src !== 'query'))
  function needsBody(grants: readonly Approval[]) {
    return (
      mcp ||
      Boolean(
        hasBody(read) ||
        hasBody(ambient) ||
        hasBody(policy) ||
        scopes.some(({ key, allow }) => hasBody(allow) && grants.some(({ grant }) => grant.params[key] !== undefined)),
      )
    )
  }

  function match(grant: Approval | GrantSpec | undefined, req: HttpCall, nativelyScoped?: string[]): MatchResult {
    if (!hygieneOk(req.path)) return { ok: false, reason: 'path_hygiene', action: 'write', failed: req.path }
    const host = (req.host ?? defaultHost).toLowerCase()
    const segs = splitPath(req.path)
    const action = classifyAction(req, host, segs)
    const failed = `${req.method} ${host ? `${host}${req.path}` : req.path}`
    if (gits.length && Array.isArray(req.query?.service) && req.path.endsWith('/info/refs'))
      return { ok: false, reason: 'policy', action: 'write', failed }
    if (policy && !checkRuleSet(policy, req, host, segs, {}, true))
      return { ok: false, reason: 'policy', action, failed }
    if (!grant) return { ok: false, reason: 'no_grant', action, failed }
    const spec = 'grant' in grant ? grant.grant : grant
    const remaining = 'grant' in grant ? grant.remaining : undefined
    if (remaining !== undefined && remaining <= 0) return { ok: false, reason: 'budget', action, failed }
    if (ambient && checkRuleSet(ambient, req, host, segs, {}, false)) return { ok: true, action: 'read', ambient: true }
    if (action === 'write' && spec.action !== 'write')
      return { ok: false, reason: 'action', action, failed, need: `${spec.resource}.write` }
    for (const { key: scopeKey, allow, hints } of scopes) {
      const val = spec.params[scopeKey]
      if (val === undefined || nativelyScoped?.includes(scopeKey)) continue
      const bindings: Bindings = { [scopeKey]: val }
      if (!checkRuleSet(allow, req, host, segs, bindings, spec.action === 'write')) {
        const hint = hints.find(([rules]) => checkRuleSet(rules, req, host, segs, bindings, false))
        return {
          ok: false,
          reason: 'scope',
          action,
          failed,
          need: `${spec.resource}.${spec.action}`,
          ...(hint ? { hint: substitute(hint[1], bindings) } : {}),
        }
      }
    }
    return { ok: true, action }
  }
  return { match, needsBody }
}

export function matchHttpCall(cfg: HttpConfig, grant: Approval | GrantSpec | undefined, req: HttpCall) {
  return compilePolicy(cfg).match(grant, req)
}

function httpResource(id: string, cfg: HttpConfig) {
  const policy = compilePolicy(cfg)
  const credId = cfg.credential ?? id
  const driver = authDrivers[cfg.auth.type]
  const ready = (env: KindEnv) => driver.ready(cfg.auth, env.secretsOf(credId))
  const resolveAuth = (env: KindEnv, grant?: Approval) => {
    if (!ready(env)) throw new Error(`${id} has no credentials configured`)
    return driver.resolve({
      id,
      cfg: cfg.auth,
      secrets: env.secretsOf(credId),
      saveSecrets: (next) => env.saveSecrets(credId, next),
      grant,
      baseUrl: cfg.baseUrl,
      credId,
    })
  }
  return {
    config: cfg,
    ...policy,
    ready,
    resolveAuth,
    async authorize(env: KindEnv, grant: Approval, call: HttpCall) {
      const auth = await resolveAuth(env, grant)
      return { auth, result: policy.match(grant, call, auth.nativelyScoped) }
    },
    end: (approval: Approval, env: KindEnv) =>
      driver.onEnded?.({ id, cfg: cfg.auth, secrets: env.secretsOf(credId), grant: approval }),
  }
}

export type HttpResource = ReturnType<typeof httpResource>

export const httpKind: ResourceKind<HttpConfig> = {
  kind: 'http',
  title: 'HTTP / MCP service',
  blank: {
    kind: 'http',
    title: '',
    baseUrl: 'https://api.example.com',
    auth: { type: 'bearer' },
    readPolicy: 'ask',
    writePolicy: 'ask',
  },
  where: 'both',
  agentRoutes: registerHttpHelpRoutes,
  configSchema: httpConfigSchema,
  compile(id, cfg) {
    const params: Record<string, ParamSpec> = {}
    for (const [key, def] of Object.entries(cfg.scopes)) {
      const valid = new Set([key])
      for (const rule of def.allow) checkSlots(rule, valid, `${id}.scopes.${key}.allow`)
      for (const [hk, hm] of Object.entries(def.hints ?? {})) {
        checkSlots(hk, valid, `${id}.scopes.${key}.hints`)
        checkSlots(hm, valid, `${id}.scopes.${key}.hints`)
      }
      params[key] =
        def.type === 'set'
          ? { type: 'set', mode: 'include', ...(def.example !== undefined ? { example: [def.example].flat() } : {}) }
          : def.type === 'slug'
            ? {
                type: 'slug',
                ...(def.minSegments !== undefined ? { minSegments: def.minSegments } : {}),
                ...(typeof def.example === 'string' ? { example: def.example } : {}),
              }
            : { type: 'atom', ...(typeof def.example === 'string' ? { example: def.example } : {}) }
    }
    const http = httpResource(id, cfg)
    return {
      http,
      id,
      kind: 'http',
      title: cfg.title ?? id,
      listed: true,
      where: 'both',
      isPrivate: cfg.auth.type !== 'none',
      actions: cfg.writePolicy === 'never' ? ['read'] : ['read', 'write'],
      params,
      admission(action, env) {
        const policy = action === 'write' ? cfg.writePolicy : cfg.readPolicy
        if (policy === 'never') return { to: 'never' }
        if (!cfg.baseUrl && (!env.cliProxy || !cfg.env))
          return { to: 'unavailable', why: `${id} needs the credential proxy and an env name` }
        if (!http.ready(env)) return { to: 'unavailable', why: `${id} has no credentials configured` }
        return { to: policy }
      },
      describe(grant, env) {
        const hosts = env.cliProxy && cfg.env ? (cfg.hosts ?? []) : []
        return {
          summary: cfg.baseUrl ?? (hosts.length ? hosts.join(', ') : id),
          reach: [...(cfg.baseUrl ? [cfg.baseUrl] : []), ...hosts],
          risk: grant.action === 'write' ? 'read/write' : undefined,
          readOnly: grant.action === 'read',
          tier: grant.action === 'write' ? 'notable' : 'routine',
        }
      },
      catalogUsage(agent, heldGrants, base) {
        const firstPlaceholder = heldGrants.find((g) => g.proxyPlaceholder)?.proxyPlaceholder
        const proxyGrants = cfg.env
          ? heldGrants
              .filter((g) => g.proxyPlaceholder)
              .map((g) => ({ key: g.key, env: { [cfg.env!]: g.proxyPlaceholder! } }))
          : []
        return {
          ...(cfg.baseUrl ? { url: `${base}/${id}`, help: `${base}/_speaker/help/${id}` } : {}),
          ...(cfg.env && firstPlaceholder
            ? {
                env: { [cfg.env]: firstPlaceholder },
                ...(agent.host
                  ? {}
                  : {
                      command: `\${XDG_STATE_HOME:-$HOME/.local/state}/speaker/with-proxy ${cfg.env}=${firstPlaceholder} <command>`,
                    }),
              }
            : {}),
          ...(proxyGrants.length > 1 ? { grants: proxyGrants } : {}),
        }
      },
      async prepareGrant(approval, env) {
        await http.resolveAuth(env, approval)
      },
      onEnded: http.end,
      hostSnapshot: (approval) => (approval.proxyPlaceholder && cfg.hosts?.length ? { proxyHosts: cfg.hosts } : {}),
    }
  },
  secretsSchemaFor: (cfg) => driverOf(cfg.auth)?.secretsSchema,
  ready: (cfg, secrets) => driverOf(cfg.auth)?.ready(cfg.auth, secrets) ?? true,
  setupBadges: (cfg) => [
    ...(cfg.readPolicy && cfg.readPolicy !== 'ask'
      ? [{ letter: 'R', value: cfg.readPolicy, warn: cfg.readPolicy === 'open' }]
      : []),
    ...(cfg.writePolicy && cfg.writePolicy !== 'ask' ? [{ letter: 'W', value: cfg.writePolicy }] : []),
  ],
  secretFieldRules: Object.fromEntries(
    Object.entries(authDrivers).map(([k, d]) => [k, d.secretsSchema ? Object.keys(d.secretsSchema.shape) : []]),
  ),
  setupActions: (id, cfg, secrets) => driverOf(cfg.auth)?.setupActions?.(id, cfg.auth, secrets) ?? [],
  adminRoutes(admin, env) {
    for (const d of Object.values(authDrivers)) d.adminRoutes?.(admin, env)
  },
}
