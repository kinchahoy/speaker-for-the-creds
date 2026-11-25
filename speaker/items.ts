// The item grammar speaker and bottle share: what an item looks like, how long a grant may last, and how a host
// pattern matches a host. Pure functions only; both packages import this file.

// A service is `name` or a scope `name:scope` (the part before the colon is the service whose key it uses); the other
// kinds' prefixes can never be a scope's parent, so `site:x.read` stays a site.
export const kindPrefixes = ['site', 'secret', 'ssh', 'folder', 'mcp', 'ext', 'group', 'host', 'browser']
// Items are strings; the pattern table doubles as the list of accepted forms in error messages.
export const itemPatterns = {
  service: new RegExp(`^(?!(?:${kindPrefixes.join('|')}):)[a-zA-Z0-9_-]+(:[a-zA-Z0-9_-]+)?\\.(read|full)$`),
  site: /^site:(\*\.)?[a-zA-Z0-9.-]+$/,
  secret: /^secret:[A-Za-z0-9_-]+$/,
  ssh: /^ssh:[a-zA-Z0-9_-]+$/,
  folder: /^folder:[a-zA-Z0-9_-]+(:rw)?$/,
  mcp: /^mcp:[a-zA-Z0-9_-]+$/,
  ext: /^ext:[a-zA-Z0-9_-]+$/,
  group: /^group:[a-zA-Z0-9_-]+$/,
  // A logged-in browser site the owner set up and opens by hand (see browser.ts).
  browser: /^browser:[a-zA-Z0-9_-]+$/,
  // A sandbox host's own registration (`host:<id>`); only a sandbox host asks for it, by registering.
  host: /^host:[a-zA-Z0-9_-]+$/,
}
export type ItemKind = keyof typeof itemPatterns
export const itemForms = [
  '<service>.read',
  '<service>.full',
  '<service>:<scope>.read',
  'site:<host>',
  'secret:<NAME>',
  'ssh:<target>',
  'folder:<share>[:rw]',
  'mcp:<id>',
  'ext:<id>',
  'group:<name>',
  'browser:<site>',
]
// A service or secret item may end in `[<conditions>]` (see parseScope); everything that keys on the kind or the name uses `base`.
export const parseItem = (item: string) => {
  const match = /^([^[]*)\[(.*)\]$/s.exec(item)
  return { base: match ? match[1] : item, conditions: match?.[2] }
}
export const kindOf = (item: string) => {
  const { base, conditions } = parseItem(item)
  const kind = (Object.entries(itemPatterns) as [ItemKind, RegExp][]).find(([, pattern]) => pattern.test(base))?.[0]
  return conditions === undefined || kind === 'service' || kind === 'secret' ? kind : undefined
}

// How long a request may ask for; the owner may also grant `permanent`.
export const durations = { '30m': 1800_000, '1h': 3600_000, '2h': 7200_000, '1d': 86_400_000, '30d': 2_592_000_000 }
export const durationNames = Object.keys(durations) as [keyof typeof durations, ...(keyof typeof durations)[]]

// A host pattern is a host (`api.example.com`) or a wildcard over its subdomains (`*.example.com`, which does not
// match `example.com` itself).
export const covers = (pattern: string, host: string) => {
  const [p, h] = [pattern.toLowerCase(), host.toLowerCase()]
  return p.startsWith('*.') ? h.length > p.length - 1 && h.endsWith(p.slice(1)) : p === h
}
export const coversAny = (patterns: readonly string[], host: string) =>
  patterns.some((pattern) => covers(pattern, host))

// The one shape of every error speaker and bottle answer: a code, a human sentence, and the next step or what to tell
// the user when there is one. (Only bottle's model endpoint differs: it answers in the OpenAI shape Pi expects.)
export type ErrorCode =
  | 'invalid'
  | 'not_found'
  | 'denied'
  | 'conflict'
  | 'rate_limited'
  | 'locked'
  | 'no_key'
  | 'enroll'
  | 'register'
  | 'approval_required'
  | 'upstream_unavailable'
  | 'internal_error'
export type ErrorFields = { next?: string; tell_user?: string; [field: string]: unknown }
export const errorBody = (error: ErrorCode, message: string, fields: ErrorFields = {}) => ({
  error,
  message,
  ...fields,
})

// MCP JSON-RPC methods that only read or manage the protocol session; tools/call is classified per tool.
export const mcpReadMethods = new Set([
  'initialize',
  'ping',
  'tools/list',
  'resources/list',
  'resources/templates/list',
  'resources/read',
  'prompts/list',
  'prompts/get',
  'completion/complete',
  'logging/setLevel',
])

// Conditions: space-separated tokens, double quotes group a value with spaces. `[METHOD] /path/*/**` (any one path
// token), `host=a,b` (secrets), `tool=a,b` (MCP), `max=N`, and `body.x`, `query.x`, `arg.x` (MCP tool arguments) with
// `=v1,v2`, `="exact"`, `<=N`, `>=N`, `=!` (must be absent) or `=*` (anything).
export type Field = {
  src: 'body' | 'query' | 'arg'
  path: string
  op: '=' | '<=' | '>=' | 'absent' | 'any'
  values: string[]
  implied?: true
}
export type Scope = {
  where: { method?: string; segs: string[] }[]
  hosts?: string[]
  tools?: string[]
  max?: number
  fields: Field[]
  strict?: string[]
}
export const parseScope = (text: string): Scope | string => {
  const scope: Scope = { where: [], fields: [] }
  let method: string | undefined
  for (const token of text.match(/(?:[^\s"]|"[^"]*")+/g) ?? []) {
    let m: RegExpExecArray | null
    if (/^(GET|POST|PUT|PATCH|DELETE)$/.test(token) && !method) method = token
    else if (token.startsWith('/') && [-1, token.length - 2].includes(token.indexOf('**'))) {
      scope.where.push({ method, segs: token.slice(1).split('/') })
      method = undefined
    } else if (method) return `${method} must be followed by a path`
    else if ((m = /^(host|tool)=([^\s",]+(?:,[^\s",]+)*)$/.exec(token)))
      scope[m[1] === 'host' ? 'hosts' : 'tools'] = m[2].split(',')
    else if ((m = /^max=(\d+)$/.exec(token))) scope.max = Number(m[1])
    else if ((m = /^(body|query|arg)\.([^\s"=<>]+)(<=|>=|=)(.+)$/.exec(token))) {
      const [, src, path, sign, value] = m,
        quoted = /^"[^"]*"$/.exec(value)
      const list = quoted ? [value.slice(1, -1)] : value.split(',')
      const op = quoted || sign !== '=' || !['!', '*'].includes(value) ? sign : value === '!' ? 'absent' : 'any'
      if (op !== '=' && op !== 'absent' && op !== 'any' && list.length !== 1) return `${token}: ${op} takes one value`
      scope.fields.push({ src, path, op, values: list } as Field)
    } else return `unknown condition ${token}`
  }
  if (method) return `${method} must be followed by a path`
  return scope.where.length || scope.hosts || scope.tools || scope.max !== undefined || scope.fields.length
    ? scope
    : 'empty conditions'
}
export const phrase = ({ op, values }: Field) =>
  op === '='
    ? `one of ${values.join(', ')}`
    : op === 'absent'
      ? 'absent'
      : op === 'any'
        ? 'anything or absent'
        : `${op} ${values[0]}`

const scalar = (value: unknown) => ['string', 'number', 'boolean'].includes(typeof value)
const holds = ({ op, values }: Field, present: boolean, value: unknown) => {
  if (op === 'any') return true
  if (op === 'absent') return !present
  if (!present) return false
  if (op === '=')
    return (
      (Array.isArray(value) ? value.length > 0 : true) &&
      [value].flat().every((v) => scalar(v) && values.includes(String(v)))
    )
  if (!scalar(value)) return false
  const [a, b] = [String(value), values[0]]
  const date = /^\d{4}-\d\d-\d\d/
  if (date.test(a) && date.test(b))
    return op === '<=' ? a.slice(0, 10) <= b.slice(0, 10) : a.slice(0, 10) >= b.slice(0, 10)
  const [x, y] = [Number(a), Number(b)]
  return (
    a.trim() !== '' && b.trim() !== '' && Number.isFinite(x) && Number.isFinite(y) && (op === '<=' ? x <= y : x >= y)
  )
}
// A dotted path is walked with hasOwn; array indexes are not supported. A query name is one key.
const lookup = (field: Field, root: unknown): [boolean, unknown] => {
  let at = root
  for (const key of field.src === 'query' ? [field.path] : field.path.split('.')) {
    if (typeof at !== 'object' || at === null || Array.isArray(at) || !Object.hasOwn(at, key)) return [false, undefined]
    at = (at as Record<string, unknown>)[key]
  }
  return [true, at]
}
const pathMatches = (segs: string[], path: string) => {
  const parts = path.slice(1).split('/'),
    rest = segs.at(-1) === '**',
    fixed = rest ? segs.slice(0, -1) : segs
  return (
    (rest ? parts.length >= fixed.length : parts.length === fixed.length) &&
    fixed.every((seg, i) => seg === '*' || seg === parts[i])
  )
}
export type Call = {
  method: string
  path: string
  host?: string
  uses?: number
  query?: Record<string, string>
  // The parsed JSON body: `{ json: undefined }` when it is not JSON; absent when there is no body or it is not checked.
  body?: { json: unknown }
  mcp?: boolean
}
// The first condition a call fails, or undefined when the scope covers it.
export const failing = (scope: Scope, call: Call): string | undefined => {
  if (scope.where.length && /%2f|%5c|%2e/i.test(call.path)) return 'path has encoded / \\ or .'
  if (
    scope.where.length &&
    !scope.where.some((w) => (!w.method || w.method === call.method) && pathMatches(w.segs, call.path))
  )
    return `${call.method} ${call.path} is not an allowed path`
  if (scope.hosts && !coversAny(scope.hosts, call.host ?? '')) return `host must be one of ${scope.hosts.join(', ')}`
  const bad = (src: Field['src'], root: unknown) => {
    for (const field of scope.fields.filter((f) => f.src === src)) {
      const [present, value] = lookup(field, root)
      if (!holds(field, present, value)) return `${src}.${field.path} must be ${phrase(field)}`
    }
  }
  const wrong = bad('query', call.query ?? {})
  if (wrong) return wrong
  if (call.body) {
    if (call.body.json === undefined && scope.fields.some((f) => f.src === 'body')) return 'body must be JSON'
    const wrongBody = bad('body', call.body.json)
    if (wrongBody) return wrongBody
  }
  if (call.mcp) {
    const messages = call.body?.json === undefined ? [undefined] : [call.body.json].flat()
    for (const message of messages as (
      | { method?: unknown; params?: { name?: unknown; arguments?: unknown } }
      | undefined
    )[]) {
      const method = message?.method
      if (typeof method !== 'string') return 'body must be JSON-RPC'
      if (method.startsWith('notifications/') || mcpReadMethods.has(method)) continue
      const arg = scope.fields.filter((f) => f.src === 'arg')
      if (method !== 'tools/call') {
        if (scope.tools || arg.length) return `MCP method ${method} is not allowed`
        continue
      }
      if (scope.tools && !scope.tools.includes(String(message?.params?.name)))
        return `tool must be one of ${scope.tools.join(', ')}`
      const wrongArg = bad('arg', message?.params?.arguments)
      if (wrongArg) return wrongArg
    }
  }
  if (scope.max !== undefined && (call.uses ?? 0) >= scope.max) return `max=${scope.max} calls reached`
}
