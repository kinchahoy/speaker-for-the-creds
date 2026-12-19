import type { Hono } from 'hono'
import { agentError } from '../core.ts'
import type { Env } from '../core.ts'
import { say } from '../messages.ts'
import type { AgentRouteContext } from './agent-routes.ts'
import { z } from 'zod'
import type { ResourceKind } from './types.ts'

export const secretConfigSchema = z.object({
  title: z.string().max(120).optional(),
  notes: z.string().max(20_000).optional(),
})

export type SecretConfig = z.infer<typeof secretConfigSchema>

export const secretKind: ResourceKind<SecretConfig> = {
  kind: 'secret',
  title: 'Released secret',
  blank: { kind: 'secret', title: '' },
  where: 'speaker',
  agentRoutes: registerSecretRoutes,
  configSchema: secretConfigSchema,
  secretsSchema: z.object({
    value: z
      .string()
      .min(1)
      .regex(/^[^\r\n]+$/, 'A secret value must be a single line'),
  }),
  secretFieldRules: { '*': ['value'] },
  compile(id, cfg) {
    return {
      id,
      kind: 'secret',
      title: cfg.title ?? id,
      listed: true,
      where: 'speaker',
      isPrivate: true,
      actions: ['read'],
      params: {},
      admission: (_action, env) =>
        env.secretsOf(id).value ? { to: 'ask' } : { to: 'unavailable', why: `${id} has no value configured` },
      describe: () => ({
        summary: `GET /_speaker/secrets/${id}`,
        reach: ['released'],
        risk: 'secret',
        tier: 'sensitive',
      }),
      catalogUsage: (_agent, _grants, base) => ({ url: `${base}/_speaker/secrets/${id}` }),
    }
  },
}

function registerSecretRoutes(app: Hono<Env>, { core, selfName }: AgentRouteContext) {
  app.get('/_speaker/secrets/:id', (c) => {
    const caller = c.get('caller')
    const who = caller.role === 'agent' ? caller.agent : caller.host
    const id = c.req.param('id')
    const compiled = core.compiled.get(id)
    const value = core.secretsOf(id).value
    if (compiled?.kind !== 'secret' || !value)
      return agentError(c, 404, 'not_found', say('unknown_route'), { next: say('secrets_next') })
    const grant = core.engine.coveringGrant(who.id, { resource: id, action: 'read', params: {} })
    if (!grant)
      return agentError(c, 403, 'denied', say('secret_not_granted', { name: id }), { next: say('catalog_hint') })
    if (grant.remaining !== undefined && grant.remaining <= 0)
      return agentError(c, 403, 'denied', say('scope_max', { max: grant.grant.max ?? 0 }))
    if (grant.remaining !== undefined) grant.remaining--
    core.useOf(grant)
    if (caller.role === 'agent') core.useOf(caller.agent)
    core.audit('secret_released', {
      ...(caller.role === 'agent' ? { agent: who.id, as: selfName(c) } : { host: who.id }),
      secret: id,
    })
    return c.text(value, 200, { 'cache-control': 'no-store' })
  })
}
