import { z } from 'zod'
import { covers, envNameSchema, hostPatternSchema, idSchema, mcpReadMethods, urlSchema } from '../grants.ts'
import { authDrivers, driverOf, httpAuthSchema } from './http-auth/index.ts'
import {
  registerHttpResource,
  type Approval,
  type CompiledResource,
  type GrantSpec,
  type ParamSpec,
  type ResourceKind,
} from './types.ts'

const scopeDefSchema = z.object({
  type: z.enum(['atom', 'slug', 'set']).default('atom'),
  minSegments: z.number().int().min(1).optional(),
  example: z.union([z.string(), z.array(z.string())]).optional(),
  resolve: z.record(idSchema, z.object({ get: z.string().min(1), pick: z.string().min(1) })).optional(),
  allow: z.array(z.string().min(1)).min(1),
  hints: z.record(z.string(), z.string()).optional(),
  doors: z.array(z.string()).optional(),
})

export const httpConfigSchema = z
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
    targets: z.array(z.array(z.string().regex(/^(body|query|arg)\./)).min(2)).optional(),
    scopes: z.record(idSchema, scopeDefSchema).default({}),
    unscopedDoors: z.array(z.string()).optional(),
    notes: z.string().max(20_000).optional(),
  })
  .refine((c) => Boolean(c.baseUrl || c.hosts?.length), 'Set baseUrl, hosts, or both')
  .refine((c) => !(c.hosts?.length && c.readPolicy === 'open'), 'readPolicy "open" is not allowed when hosts is set')

export type HttpConfig = z.infer<typeof httpConfigSchema>

type Bindings = Record<string, string | string[]>
type FieldRule = { src: 'body' | 'query' | 'arg'; path: string; op: '=' | 'absent' | 'any'; values: string[] }
type RouteRule = { method?: string; host?: string; segs: string[] }
type GitRule = { host: string; slot: string }
type RuleSet = { routes: RouteRule[]; gits: GitRule[]; fields: FieldRule[]; tools: string[] }

export type HttpCall = {
  method: string
  host?: string
  path: string
  query?: Record<string, string>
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
  query: Record<string, string>,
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

function walkPath(root: unknown, keys: string[]): [boolean, unknown] {
  let at = root
  for (const key of keys) {
    if (typeof at !== 'object' || at === null || Array.isArray(at) || !Object.hasOwn(at, key)) return [false, undefined]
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
  const [present, value] = walkPath(root, rule.src === 'query' ? [rule.path] : rule.path.split('.'))
  if (rule.op === 'any') return true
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
  targets: string[][] | undefined,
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
  const fields = [...set.fields]
  for (const group of targets ?? []) {
    if (!fields.some((f) => group.includes(`${f.src}.${f.path}`))) continue
    for (const member of group) {
      if (fields.some((f) => `${f.src}.${f.path}` === member)) continue
      const dot = member.indexOf('.')
      fields.push({
        src: member.slice(0, dot) as FieldRule['src'],
        path: member.slice(dot + 1),
        op: 'absent',
        values: [],
      })
    }
  }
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

function classifyAction(cfg: HttpConfig, req: HttpCall, host: string, segs: string[]): 'read' | 'write' {
  if (cfg.mcp && req.method === 'DELETE') return 'read'
  if (cfg.mcp && req.method === 'POST') {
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
  const gits = Object.values(cfg.scopes).flatMap((s) => parseRules(s.allow).gits)
  if (gits.some((g) => matchGit(g, req.method, host, segs, req.query ?? {}, undefined, true)))
    return gits.some((g) => matchGit(g, req.method, host, segs, req.query ?? {}, undefined, false)) ? 'read' : 'write'
  if (checkRuleSet(parseRules(cfg.read ?? defaultRead), req, host, segs, {}, undefined, false, true)) return 'read'
  if (cfg.ambientRead?.length && checkRuleSet(parseRules(cfg.ambientRead), req, host, segs, {}, undefined, false))
    return 'read'
  return 'write'
}

export function httpNeedsBody(cfg: HttpConfig, grant?: Approval | GrantSpec): boolean {
  if (cfg.mcp) return true
  const hasBody = (patterns?: string[]) =>
    Boolean(patterns && parseRules(patterns).fields.some((f) => f.src === 'body' || f.src === 'arg'))
  if (hasBody(cfg.policy)) return true
  const spec = grant && 'grant' in grant ? grant.grant : grant
  return Object.entries(cfg.scopes).some(([k, s]) => (!spec || spec.params[k] !== undefined) && hasBody(s.allow))
}

export function matchHttpCall(
  cfg: HttpConfig,
  grant: Approval | GrantSpec | undefined,
  req: HttpCall,
  opts: { nativelyScoped?: string[] } = {},
): MatchResult {
  if (!hygieneOk(req.path)) return { ok: false, reason: 'path_hygiene', action: 'write', failed: req.path }
  const host = (req.host ?? (cfg.baseUrl ? new URL(cfg.baseUrl).hostname : '')).toLowerCase()
  const segs = splitPath(req.path)
  const action = classifyAction(cfg, req, host, segs)
  const failed = `${req.method} ${host ? `${host}${req.path}` : req.path}`
  if (cfg.policy?.length && !checkRuleSet(parseRules(cfg.policy), req, host, segs, {}, cfg.targets, true))
    return { ok: false, reason: 'policy', action, failed }
  if (!grant) return { ok: false, reason: 'no_grant', action, failed }
  if (cfg.ambientRead?.length && checkRuleSet(parseRules(cfg.ambientRead), req, host, segs, {}, undefined, false))
    return { ok: true, action: 'read', ambient: true }
  const spec = 'grant' in grant ? grant.grant : grant
  const resolved = 'grant' in grant ? grant.resolved : undefined
  const remaining = 'grant' in grant ? grant.remaining : undefined
  if (action === 'write' && spec.action !== 'write')
    return { ok: false, reason: 'action', action, failed, need: `${spec.resource}.write` }
  if (remaining !== undefined && remaining <= 0) return { ok: false, reason: 'budget', action, failed }
  for (const [scopeKey, scopeDef] of Object.entries(cfg.scopes)) {
    const val = spec.params[scopeKey]
    if (val === undefined || opts.nativelyScoped?.includes(scopeKey)) continue
    const bindings: Bindings = { ...resolved, [scopeKey]: val }
    if (!checkRuleSet(parseRules(scopeDef.allow), req, host, segs, bindings, cfg.targets, spec.action === 'write')) {
      const hint = Object.entries(scopeDef.hints ?? {}).find(([pat]) =>
        checkRuleSet(parseRules([pat]), req, host, segs, bindings, undefined, false),
      )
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

export const httpKind: ResourceKind<HttpConfig> = {
  kind: 'http',
  title: 'HTTP / MCP service',
  where: 'both',
  configSchema: httpConfigSchema,
  compile(id, cfg) {
    parseRules(cfg.read ?? [])
    parseRules(cfg.ambientRead ?? [])
    parseRules(cfg.policy ?? [])
    const params: Record<string, ParamSpec> = {}
    for (const [key, def] of Object.entries(cfg.scopes)) {
      const valid = new Set([key, ...Object.keys(def.resolve ?? {})])
      for (const rule of def.allow) checkSlots(rule, valid, `${id}.scopes.${key}.allow`)
      parseRules(def.allow)
      for (const [rk, rv] of Object.entries(def.resolve ?? {}))
        checkSlots(rv.get, valid, `${id}.scopes.${key}.resolve.${rk}`)
      for (const [hk, hm] of Object.entries(def.hints ?? {})) {
        checkSlots(hk, valid, `${id}.scopes.${key}.hints`)
        parseRules([hk])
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
    const credId = cfg.credential ?? id
    const driver = driverOf(cfg.auth)
    const compiled: CompiledResource = {
      id,
      kind: 'http',
      title: cfg.title ?? id,
      listed: true,
      where: 'both',
      actions: cfg.writePolicy === 'never' ? ['read'] : ['read', 'write'],
      params,
      admission(action, env) {
        const policy = action === 'write' ? cfg.writePolicy : cfg.readPolicy
        if (policy === 'never') return { to: 'never' }
        if (!driver || !driver.ready(cfg.auth, env.secretsOf(credId)))
          return { to: 'unavailable', why: `${id} has no credentials configured` }
        return { to: policy }
      },
      describe(grant) {
        const active = Object.keys(grant.params).filter((k) => Object.hasOwn(cfg.scopes, k))
        const doors = active.length ? active.flatMap((k) => cfg.scopes[k].doors ?? []) : (cfg.unscopedDoors ?? [])
        return {
          summary: cfg.baseUrl ?? cfg.hosts?.join(', ') ?? id,
          reach: [...(cfg.baseUrl ? [cfg.baseUrl] : []), ...(cfg.hosts ?? [])],
          doors: [...new Set(doors)],
          risk: grant.action === 'write' ? 'read/write' : undefined,
        }
      },
      async onGranted(approval, env) {
        if (!driver) return
        const auth = await driver.resolve({
          id,
          cfg: cfg.auth,
          secrets: env.secretsOf(credId),
          saveSecrets: (next) => env.saveSecrets(credId, next),
          grant: approval,
          baseUrl: cfg.baseUrl,
          credId,
        })
        if (auth.nativelyScoped?.length && approval.doors?.length) {
          const rest = Object.keys(approval.grant.params).filter((k) => !auth.nativelyScoped?.includes(k))
          approval.doors = rest.flatMap((k) => cfg.scopes[k]?.doors ?? [])
        }
        const resolved: Record<string, string> = {}
        for (const [scopeKey, val] of Object.entries(approval.grant.params)) {
          const def = cfg.scopes[scopeKey]
          if (!def?.resolve) continue
          const bindings: Bindings = { ...resolved, [scopeKey]: val }
          for (const [resKey, resDef] of Object.entries(def.resolve)) {
            const url = new URL(substitute(resDef.get, bindings))
            const headers = new Headers()
            auth.apply(headers, url)
            try {
              const res = await fetch(url, { headers, signal: AbortSignal.timeout(5000), redirect: 'manual' })
              const [found, picked] = res.ok ? walkPath(await res.json(), resDef.pick.split('.')) : [false, undefined]
              if (found && picked !== undefined && picked !== null) {
                resolved[resKey] = String(picked)
                bindings[resKey] = resolved[resKey]
              } else
                env.audit('grant_resolve_failed', { grant: approval.id, resource: id, key: resKey, status: res.status })
            } catch (error) {
              env.audit('grant_resolve_failed', {
                grant: approval.id,
                resource: id,
                key: resKey,
                why: (error as Error).message,
              })
            }
          }
        }
        if (Object.keys(resolved).length) approval.resolved = resolved
      },
      async onEnded(approval, env) {
        await driver?.onEnded?.({ id, cfg: cfg.auth, secrets: env.secretsOf(credId), grant: approval })
      },
      hostSnapshot: () => (cfg.hosts?.length ? { proxyHosts: cfg.hosts } : {}),
    }
    registerHttpResource(compiled, cfg)
    return compiled
  },
  setupActions: (id, cfg, secrets) => driverOf(cfg.auth)?.setupActions?.(id, cfg.auth, secrets) ?? [],
  adminRoutes(admin, env) {
    for (const d of Object.values(authDrivers)) d.adminRoutes?.(admin, env)
  },
}
