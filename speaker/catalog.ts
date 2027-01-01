import type { Context } from 'hono'
import type { Agent, Core } from './core.ts'
import type { Approval, Request } from './engine.ts'
import { parseGrantInput } from './grants.ts'
import type { GrantInput, GrantSpec } from './kinds/types.ts'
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
    if (!compiled.http?.config.baseUrl) return false
    const held = mine.some((g) => g.grant.resource === compiled.id)
    if (held) return true
    return compiled.actions.some((a) => ['ask', 'open'].includes(compiled.admission(a, core.kindEnv).to))
  })
}

export function catalogView(core: Core, c: Context, agent: Agent, outcome: (request: Request) => object) {
  const { engine, hostLink, jump, baseOf, enforcementOf } = core
  const mine = engine.grants(agent.id)
  const allowed = new Set(core.allowedKinds(agent))
  const base = baseOf(c)
  const rawResources = core.resources()
  const compiledMap = core.compiledResources()
  const requests = [...engine.requests.values()].filter((request) => request.subject === agent.id)
  const ssh = jump.commands(agent.id, new URL(base).hostname.replace(/^\[|\]$/g, ''))
  const grantView = (g: Approval) => ({
    id: g.id,
    key: g.key,
    grant: g.grant,
    expiresAt: g.expiresAt,
    ...(g.remaining !== undefined ? { remaining: g.remaining } : {}),
    ...(g.proxyPlaceholder ? { proxyPlaceholder: g.proxyPlaceholder } : {}),
    ...(enforcementOf(g) === 'enforced' ? {} : { applying: true }),
  })

  const resources = [...core.compiled.values()].flatMap((compiled) => {
    if (core.kinds[compiled.kind]?.singleton || !allowed.has(compiled.kind)) return []
    const heldGrants = mine.filter((g) => g.grant.resource === compiled.id)
    if (!compiled.listed && !heldGrants.length) return []
    const admissions = Object.fromEntries(compiled.actions.map((a) => [a, compiled.admission(a, core.kindEnv).to]))
    if (!heldGrants.length && Object.values(admissions).every((to) => to === 'never' || to === 'unavailable')) return []

    const raw = Object.hasOwn(rawResources, compiled.id) ? rawResources[compiled.id] : undefined
    const cfg = compiled.http?.config
    const proxyHosts = core.credentialProxy && cfg?.env ? cfg.hosts : undefined
    const about = aboutText(raw)
    const howToUse = heldGrants.length ? compiled.catalogUsage?.(agent, heldGrants, base, core.kindEnv) : undefined
    return [
      {
        id: compiled.id,
        kind: compiled.kind,
        title: compiled.title,
        actions: compiled.actions,
        admissions,
        params: compiled.params,
        held: heldGrants.map(grantView),
        ...(about ? { about } : {}),
        ...(cfg?.mcp ? { mcp: true } : {}),
        ...(cfg?.baseUrl ? { hasBaseUrl: true } : {}),
        ...(proxyHosts?.length ? { hosts: proxyHosts, env: cfg?.env } : {}),
        ...(compiled.kind === 'browser'
          ? { open: heldGrants.some((g) => core.browser.access(compiled.id, g.id)) }
          : {}),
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

  const reported = hostLink.catalog(agent.host ?? '')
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
    grants: mine.map((grant) => ({ ...grantView(grant), item: grant.key })),
    ...(agent.host ? { extensions: offered('ext', reported?.extensions), mcp: offered('mcp', reported?.mcps) } : {}),
    ssh,
    groups,
    requests: requests.map((request) => ({ ...outcome(request), want: request.want, reason: request.reason })),
  }
}

/** Enrollment uses the same filtered resources and permissions as the agent's JSON catalog. */
export function offerText(view: ReturnType<typeof catalogView>, base: string) {
  const resources = view.resources
    .filter((r) => r.kind === 'browser' || r.kind === 'secret' || r.kind === 'http')
    .map((r) => {
      const available = r.actions.filter((action) => r.admissions[action] === 'ask' || r.admissions[action] === 'open')
      const ask = available.find((action) => r.admissions[action] === 'ask')
      const scoped = Object.fromEntries(
        Object.entries(r.params).flatMap(([key, p]) => (p.example === undefined ? [] : [[key, p.example]])),
      )
      return {
        ...r,
        held: r.held.map((g) => g.key).join(', '),
        actions: available.map((action) => ({ name: `${r.id}.${action}`, open: r.admissions[action] === 'open' })),
        example:
          ask && Object.keys(scoped).length ? JSON.stringify({ resource: r.id, action: ask, ...scoped }) : undefined,
      }
    })
  return say('offer', {
    base,
    resources,
    sandboxed: view.agent.kind === 'sandboxed',
    groups: Object.entries(view.groups).map(([name, g]) => ({ name, description: g.description ?? '' })),
  })
}
