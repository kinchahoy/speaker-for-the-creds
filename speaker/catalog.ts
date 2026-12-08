import type { Context } from 'hono'
import type { Agent, Core } from './core.ts'
import type { Approval, Request } from './engine.ts'
import { parseGrantInput } from './grants.ts'
import type { HttpConfig } from './kinds/http.ts'
import type { CompiledResource, GrantInput, GrantSpec } from './kinds/types.ts'
import { say } from './messages.ts'

// What an agent sees of its own standing: GET /_speaker/catalog, as JSON.

const aboutText = (raw?: Record<string, unknown>) =>
  typeof raw?.notes === 'string'
    ? raw.notes
        .replace(/^#.*$/gm, '')
        .trim()
        .split(/(?<=\.)\s|\n/)[0]
        ?.slice(0, 160)
    : undefined

export const visibleHttpResources = (core: Core, agent: Agent) => {
  if (!core.allowedKinds(agent).includes('http')) return []
  const mine = core.engine.grants(agent.id)
  return [...core.compiled.values()].filter((compiled) => {
    if (compiled.kind !== 'http') return false
    const raw = core.resources()[compiled.id]
    if (typeof raw?.baseUrl !== 'string') return false
    const held = mine.some((g) => g.grant.resource === compiled.id)
    if (held) return true
    return compiled.actions.some((a) => ['ask', 'open'].includes(compiled.admission(a, core.kindEnv).to))
  })
}

function resourceUsage(
  core: Core,
  agent: Agent,
  compiled: CompiledResource,
  heldGrants: Approval[],
  raw: Record<string, unknown> | undefined,
  base: string,
  jumpCommands: ReturnType<Core['jump']['commands']>,
) {
  if (compiled.kind === 'http' && raw) {
    const cfg = raw as unknown as HttpConfig
    const firstPlaceholder = heldGrants.find((g) => g.proxyPlaceholder)?.proxyPlaceholder
    const proxyGrants = cfg.env
      ? heldGrants
          .filter((g) => g.proxyPlaceholder)
          .map((g) => ({ key: g.key, env: { [cfg.env!]: g.proxyPlaceholder! } }))
      : []
    return {
      ...(cfg.baseUrl ? { url: `${base}/${compiled.id}`, help: `${base}/_speaker/help/${compiled.id}` } : {}),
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
  }
  if (compiled.kind === 'secret') return { url: `${base}/_speaker/secrets/${compiled.id}` }
  if (compiled.kind === 'browser')
    return {
      url: `${base}/_speaker/browser/${compiled.id}`,
      use: say('browser_use', { base, site: compiled.id }),
    }
  if (compiled.kind === 'ssh' || compiled.kind === 'folder') {
    const jump = jumpCommands.filter((j) => j.grant.resource === compiled.id)
    return jump.length ? { commands: jump.flatMap((j) => j.commands), knownHosts: jump[0].knownHosts } : undefined
  }
  return undefined
}

export function catalogView(core: Core, c: Context, agent: Agent, outcome: (request: Request) => object) {
  const { engine, connections, jump, baseOf, enforcementOf } = core
  const mine = engine.grants(agent.id)
  const allowed = new Set(core.allowedKinds(agent))
  const base = baseOf(c)
  const rawResources = core.resources()
  const compiledMap = core.compiledResources()
  const requests = [...engine.requests.values()].filter((request) => request.subject === agent.id)
  const ssh = jump.commands(agent.id, new URL(base).hostname.replace(/^\[|\]$/g, ''))

  const resources = [...core.compiled.values()].flatMap((compiled) => {
    if (core.kinds[compiled.kind]?.singleton || !allowed.has(compiled.kind)) return []
    const heldGrants = mine.filter((g) => g.grant.resource === compiled.id)
    if (!compiled.listed && !heldGrants.length) return []
    const admissions = Object.fromEntries(compiled.actions.map((a) => [a, compiled.admission(a, core.kindEnv).to]))
    if (!heldGrants.length && Object.values(admissions).every((to) => to === 'never' || to === 'unavailable')) return []

    const raw = Object.hasOwn(rawResources, compiled.id) ? rawResources[compiled.id] : undefined
    const cfg = compiled.kind === 'http' ? (raw as unknown as HttpConfig | undefined) : undefined
    const about = aboutText(raw)
    const howToUse = heldGrants.length ? resourceUsage(core, agent, compiled, heldGrants, raw, base, ssh) : undefined
    return [
      {
        id: compiled.id,
        kind: compiled.kind,
        title: compiled.title,
        actions: compiled.actions,
        admissions,
        params: compiled.params,
        held: heldGrants.map((g) => ({
          id: g.id,
          key: g.key,
          grant: g.grant,
          expiresAt: g.expiresAt,
          ...(g.remaining !== undefined ? { remaining: g.remaining } : {}),
          ...(g.proxyPlaceholder ? { proxyPlaceholder: g.proxyPlaceholder } : {}),
          ...(enforcementOf(g) === 'enforced' ? {} : { applying: true }),
        })),
        ...(about ? { about } : {}),
        ...(cfg?.mcp ? { mcp: true } : {}),
        ...(cfg?.baseUrl ? { hasBaseUrl: true } : {}),
        ...(cfg?.hosts?.length ? { hosts: cfg.hosts } : {}),
        ...(cfg?.env ? { env: cfg.env } : {}),
        ...(compiled.kind === 'browser' ? { open: core.browser.live(compiled.id) } : {}),
        ...(howToUse && Object.keys(howToUse).length ? { howToUse } : {}),
      },
    ]
  })

  const groups = Object.fromEntries(
    Object.entries(core.groups).flatMap(([name, group]) => {
      const parsed: { item: GrantInput; specs: GrantSpec[] }[] = []
      for (const item of group.items) {
        try {
          const specs = parseGrantInput(item, compiledMap, core.groups)
          if (!specs.every((s) => allowed.has(compiledMap[s.resource]?.kind ?? ''))) return []
          parsed.push({ item, specs })
        } catch {
          return []
        }
      }
      const hidden = (k: string) =>
        parsed.filter((p) => p.specs.some((s) => compiledMap[s.resource]?.kind === k)).length
      const sshCount = hidden('ssh')
      const folders = hidden('folder')
      return [
        [
          name,
          sshCount || folders
            ? {
                ...group,
                items: parsed
                  .filter((p) => !p.specs.some((s) => ['ssh', 'folder'].includes(compiledMap[s.resource]?.kind ?? '')))
                  .map((p) => p.item),
                also: say('also', { ssh: sshCount, folders }),
              }
            : group,
        ],
      ]
    }),
  )

  const reported = connections.get(agent.host ?? '')?.catalog
  const offered = (kind: 'ext' | 'mcp', list: { id: string }[] = []) =>
    Object.fromEntries(
      list.map(({ id, ...rest }) => {
        const grant = mine.find((g) => g.grant.resource === kind && g.grant.params.id === id)
        return [id, { ...rest, ...(grant ? { state: 'granted', until: grant.expiresAt } : { state: 'ask' }) }]
      }),
    )

  return {
    agent: {
      kind: agent.host ? 'sandboxed' : 'direct',
      status: mine.length ? 'active' : requests.some((r) => engine.statusOf(r) === 'pending') ? 'pending' : 'idle',
    },
    resources,
    grants: mine.map((grant) => ({
      id: grant.id,
      item: grant.item,
      key: grant.key,
      grant: grant.grant,
      expiresAt: grant.expiresAt,
      ...(grant.remaining !== undefined ? { remaining: grant.remaining } : {}),
      ...(grant.proxyPlaceholder ? { proxyPlaceholder: grant.proxyPlaceholder } : {}),
      ...(enforcementOf(grant) === 'enforced' ? {} : { applying: true }),
    })),
    ...(agent.host ? { extensions: offered('ext', reported?.extensions), mcp: offered('mcp', reported?.mcps) } : {}),
    ssh,
    groups,
    requests: requests.map((request) => ({ ...outcome(request), want: request.want, reason: request.reason })),
  }
}

/**
 * The catalog as a few plain lines, grouped by kind of access: what `enroll.sh` prints, so even a small model sees at
 * once what it may ask for here and how. `GET /_speaker/catalog?format=text`.
 */
export function offerText(view: ReturnType<typeof catalogView>, base: string) {
  const apis: { id: string; about: string; held: boolean }[] = []
  const mcps: { id: string; about: string; held: boolean }[] = []
  const tokens: { id: string; env: string; hosts: string[]; held: boolean }[] = []
  const plain: { id: string; about: string; held: boolean }[] = []
  const browsers: { id: string; open: boolean; held: boolean }[] = []
  for (const r of view.resources) {
    const held = r.held.length > 0
    const about = r.about ?? ''
    if (r.kind === 'http') {
      if (r.mcp) mcps.push({ id: r.id, about, held })
      else if (r.hasBaseUrl) apis.push({ id: r.id, about, held })
      if (r.hosts?.length) tokens.push({ id: r.id, env: r.env ?? '', hosts: r.hosts, held })
    } else if (r.kind === 'secret') {
      plain.push({ id: r.id, about, held })
    } else if (r.kind === 'browser') {
      browsers.push({ id: r.id, open: Boolean(r.open), held })
    }
  }
  return say('offer', {
    base,
    apis,
    mcps,
    tokens,
    plain,
    browsers,
    groups: Object.entries(view.groups).map(([name, g]) => ({ name, description: g.description ?? '' })),
  })
}
