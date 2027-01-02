import type { WSContext, WSEvents } from 'hono/ws'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import writeFile from 'write-file-atomic'
import type { Agent, Host } from './core.ts'
import type { Approval, Engine } from './engine.ts'
import type { Feature } from './features.ts'
import { durationNames, hostPatternSchema, idSchema } from './grants.ts'
import type { CompiledResource, GrantSpec, HostCatalog, KindEnv } from './kinds/types.ts'

const runFailure = z.object({
  type: z.literal('run_failed'),
  label: z.string().regex(/^[a-z0-9-]{1,255}$/),
  reason: z.enum(['Could not start', 'Ended without DONE', 'Could not archive']),
})
export type RunFailure = z.infer<typeof runFailure>

export function createHostLink(env: {
  agentById(id: string): Agent | undefined
  agents(): Agent[]
  endAgent(id: string): void
  stored: Host[]
  file: string
  engine(): Engine
  resourceOf(id: string): CompiledResource | undefined
  kindEnv(): KindEnv
  titleSchema: z.ZodType<string>
  audit(event: string, fields: Record<string, unknown>): void
  ownerChanged(): void
  runFailed(failure: RunFailure): void
}) {
  const hosts = new Map<string, Host>(env.stored.map((host) => [host.id, host]))
  const saveHosts = () => writeFile.sync(env.file, JSON.stringify([...hosts.values()], null, 2), { mode: 0o600 })
  const spec = (id: string): GrantSpec => ({ resource: 'host', action: 'approve', params: { id } })
  const grantOf = (id: string) => env.engine().coveringGrant(id, spec(id))
  const ask = (id: string) => env.engine().request('host', id, [spec(id)], { reason: '', duration: 'permanent' })
  /** Another registration of the same machine: approving one replaces the rest. */
  const twins = (host: Host) =>
    [...hosts.values()].filter((o) => o.id !== host.id && o.name === host.name && o.source === host.source)
  const connections = new Map<string, { ws: WSContext; catalog?: HostCatalog; applied: Set<string> }>()
  const state = z.object({
    type: z.literal('state'),
    catalog: z.object({
      mcps: z.array(z.object({ id: idSchema, label: z.string(), tools: z.array(z.string()) })),
      extensions: z.array(
        z.object({
          id: idSchema,
          label: z.string(),
          description: z.string(),
          tools: z.array(z.string()),
          sites: z.array(hostPatternSchema),
        }),
      ),
    }),
    applied: z.array(z.string()),
    titles: z.record(z.string(), env.titleSchema),
  })
  const incoming = z.discriminatedUnion('type', [state, runFailure])
  const belongs = (id: string, subject: string) => env.agentById(subject)?.host === id
  const snapshot = (id: string) => {
    const engine = env.engine()
    return {
      type: 'snapshot',
      hostReads: engine
        .grants(id)
        .filter(
          (a) =>
            a.kind === 'http' && engine.coveringGrant(id, { resource: a.grant.resource, action: 'read', params: {} }),
        )
        .map((a) => a.grant.resource),
      grants: engine.grants().flatMap((approval) => {
        const resource = env.resourceOf(approval.grant.resource)
        if (!belongs(id, approval.subject) || !resource || resource.where === 'speaker') return []
        return [
          {
            ...resource.hostSnapshot?.(approval, env.kindEnv()),
            id: approval.id,
            agentId: approval.subject,
            item: approval.key,
            grant: approval.grant,
            expiresAt: approval.expiresAt,
          },
        ]
      }),
      requests: [...engine.requests.values()]
        .filter((request) => belongs(id, request.subject))
        .map((request) => ({
          id: request.id,
          agentId: request.subject,
          status: engine.statusOf(request),
          what: engine.outcomeOf(request).pending.join(', '),
          reason: request.reason,
        })),
      ready: env
        .agents()
        .filter(
          (agent) =>
            agent.host === id &&
            agent.startupNeeds?.length &&
            agent.startupNeeds.every((grant) => engine.coveringGrant(agent.id, grant)),
        )
        .map((agent) => agent.id),
    }
  }
  const send = (id: string, ws: WSContext) => {
    if (ws.readyState === 1) ws.send(JSON.stringify(snapshot(id)))
  }
  const publish = () => {
    for (const [id, { ws }] of connections) send(id, ws)
  }
  // Bottle treats a silent link as disconnected and drops its grants.
  const heartbeat = setInterval(publish, 10_000).unref()

  function listen(id: string): WSEvents {
    return {
      onOpen(_event, ws) {
        if (!grantOf(id)) return ws.close(1008, 'host approval ended')
        connections.get(id)?.ws.close(1000, 'replaced')
        connections.set(id, { ws, applied: new Set() })
        send(id, ws)
        env.ownerChanged()
      },
      onMessage(event, ws) {
        const connection = connections.get(id)
        if (connection?.ws !== ws) return
        let message
        try {
          message = incoming.parse(JSON.parse(String(event.data)))
        } catch {
          return ws.close(1008, 'invalid host state')
        }
        if (message.type === 'run_failed') {
          env.audit('scheduled_run_failed', { host: id, label: message.label, reason: message.reason })
          return env.runFailed(message)
        }
        connection.applied = new Set(message.applied)
        for (const [agentId, title] of Object.entries(message.titles)) {
          const agent = env.agentById(agentId)
          if (agent?.host === id) agent.title = title
        }
        if (!isDeepStrictEqual(connection.catalog, message.catalog)) {
          connection.catalog = message.catalog
          env.audit('host_catalog', {
            host: id,
            mcps: message.catalog.mcps.length,
            extensions: message.catalog.extensions.length,
          })
          env.engine().reconcile()
        } else env.ownerChanged()
      },
      onClose(_event, ws) {
        if (connections.get(id)?.ws !== ws) return
        connections.delete(id)
        env.ownerChanged()
      },
    }
  }

  return {
    listen,
    publish,
    catalog: (id: string) => connections.get(id)?.catalog,
    online: () => new Set(connections.keys()),
    enforcement(approval: Approval): 'enforced' | 'sent' | 'host-offline' {
      const host = env.agentById(approval.subject)?.host
      if (!host || env.resourceOf(approval.grant.resource)?.where !== 'host') return 'enforced'
      const connection = connections.get(host)
      if (!connection) return 'host-offline'
      return connection.applied.has(approval.id) ? 'enforced' : 'sent'
    },
    hosts,
    grant: grantOf,
    register(host: Host) {
      hosts.set(host.id, host)
      ask(host.id)
      saveHosts()
    },
    /** Hosts still unapproved after a restart ask again. */
    askAll() {
      for (const id of hosts.keys()) if (!grantOf(id)) ask(id)
    },
    subject: {
      durations: [...durationNames, 'permanent'] as const,
      field: 'host' as const,
      exists: (id: string) => hosts.has(id),
      who(id: string) {
        const host = hosts.get(id)
        return { label: `Bottle host ${host?.name ?? id}`, source: host?.source ?? '', at: host?.registeredAt }
      },
    },
    cardExtra(approval: Approval) {
      const host = approval.kind === 'host' ? hosts.get(approval.subject) : undefined
      const replaces = host ? twins(host) : []
      if (!replaces.length) return undefined
      return {
        warning: replaces
          .map(
            (o) =>
              `Approving replaces the ${grantOf(o.id) ? 'approved' : 'pending'} host ${o.name} registered ${new Date(o.registeredAt).toISOString()}: it and its agents are removed.`,
          )
          .join(' '),
      }
    },
    hooks: {
      'grant:granted'(approval) {
        if (approval.kind !== 'host') return
        const host = hosts.get(approval.subject) as Host
        env.audit('host_approved', { host: host.id })
        for (const old of twins(host)) {
          env.engine().endSubject(old.id)
          env.audit('host_replaced', { host: old.id, by: host.id, name: old.name })
        }
        saveHosts()
      },
      'grant:ended'(approval) {
        const host = approval.kind === 'host' ? hosts.get(approval.subject) : undefined
        if (!host) return
        hosts.delete(host.id)
        for (const agent of env.agents()) if (agent.host === host.id) env.endAgent(agent.id)
        connections.get(host.id)?.ws.close(1008, 'removed')
        connections.delete(host.id)
        saveHosts()
        env.audit('host_removed', { host: host.id })
      },
      stop() {
        clearInterval(heartbeat)
        for (const { ws } of connections.values()) ws.close(1001, 'speaker stopped')
        connections.clear()
      },
    } satisfies Feature['hooks'],
  }
}
