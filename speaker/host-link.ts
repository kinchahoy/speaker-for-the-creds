import type { WSContext, WSEvents } from 'hono/ws'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import type { Agent } from './core.ts'
import type { Approval, Engine } from './engine.ts'
import { hostPatternSchema, idSchema } from './grants.ts'
import type { CompiledResource, HostCatalog, KindEnv } from './kinds/types.ts'

export function createHostLink(env: {
  agentById(id: string): Agent | undefined
  agents(): Agent[]
  approved(id: string): boolean
  engine(): Engine
  resourceOf(id: string): CompiledResource | undefined
  kindEnv(): KindEnv
  titleSchema: z.ZodType<string>
  audit(event: string, fields: Record<string, unknown>): void
  ownerChanged(): void
}) {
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
  const belongs = (id: string, subject: string) => env.agentById(subject)?.host === id
  const snapshot = (id: string) => {
    const engine = env.engine()
    return {
      type: 'snapshot',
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
        if (!env.approved(id)) return ws.close(1008, 'host approval ended')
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
          message = state.parse(JSON.parse(String(event.data)))
        } catch {
          return ws.close(1008, 'invalid host state')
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
    remove(id: string) {
      connections.get(id)?.ws.close(1008, 'removed')
      connections.delete(id)
    },
    stop() {
      clearInterval(heartbeat)
      for (const { ws } of connections.values()) ws.close(1001, 'speaker stopped')
      connections.clear()
    },
  }
}
