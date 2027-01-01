import type { Hono } from 'hono'
import { agentError, invalid } from '../core.ts'
import type { Env } from '../core.ts'
import { browserCommandSchema, browserUsage } from '../browser.ts'
import type { GrantSpec } from './types.ts'
import type { AgentRouteContext } from './agent-routes.ts'
import { z } from 'zod'
import { coversAny, hostPatternSchema, urlSchema } from '../grants.ts'
import { say } from '../messages.ts'
import type { ResourceKind } from './types.ts'

const browserConfigSchema = z
  .object({
    title: z.string().max(120).optional(),
    startUrl: urlSchema,
    domains: z.array(hostPatternSchema).min(1),
  })
  .refine((site) => coversAny(site.domains, new URL(site.startUrl).hostname), {
    message: 'The start URL must be on one of the domains',
    path: ['startUrl'],
  })

type BrowserConfig = z.infer<typeof browserConfigSchema>

export const browserKind: ResourceKind<BrowserConfig> = {
  kind: 'browser',
  title: 'Logged-in browser',
  blank: { kind: 'browser', title: '', startUrl: 'https://example.com', domains: ['example.com'] },
  where: 'speaker',
  agentRoutes: registerBrowserRoutes,
  configSchema: browserConfigSchema,
  secretsSchema: z.object({ username: z.string().min(1), password: z.string().min(1) }),
  ready: () => true, // Without a saved login the owner signs in by hand.
  compile(id, cfg) {
    return {
      id,
      kind: 'browser',
      title: cfg.title ?? id,
      listed: true,
      where: 'speaker',
      isPrivate: true,
      actions: ['use'],
      params: {},
      admission: () => ({ to: 'ask' }),
      describe: () => ({
        summary: `${cfg.startUrl} (${cfg.domains.join(', ')})`,
        reach: cfg.domains,
        risk: 'browser',
        tier: 'notable',
      }),
      catalogUsage: (_agent, _grants, base) => ({
        url: `${base}/_speaker/browser/${id}`,
        use: say('browser_use', { base, site: id }),
      }),
    }
  },
}

function registerBrowserRoutes(app: Hono<Env>, { core, agentCaller, selfName, requestInline }: AgentRouteContext) {
  app.post('/_speaker/browser/:id', async (c) => {
    const agent = agentCaller(c)
    const id = c.req.param('id')
    const compiled = core.compiled.get(id)
    if (compiled?.kind !== 'browser')
      return agentError(c, 404, 'not_found', say('no_browser_site', { site: id }), { next: say('catalog_hint') })
    const { args } = browserCommandSchema.parse(await c.req.json())
    const wrong = core.browser.check(id, args)
    if (wrong)
      throw invalid(
        wrong,
        browserUsage,
        400,
        ['click', 'fill', 'type'].includes(args[0]) ? say('browser_refs_next') : undefined,
      )
    const spec: GrantSpec = { resource: id, action: 'use', params: {} }
    const held = core.engine.coveringGrant(agent.id, { ...spec, max: 1 })
    const gated = held
      ? { grant: held }
      : await requestInline(c, agent, spec, compiled, `browser ${id}`, `browser ${id} ${args[0]}`)
    if (gated instanceof Response) return gated
    if (!core.browser.ready)
      return agentError(c, 503, 'upstream_unavailable', say('browser_not_set_up'), {
        tell_user: say('browser_not_set_up_tell'),
      })
    const session = core.browser.access(id, gated.grant.id)
    if (!session)
      return agentError(c, 409, 'conflict', say('browser_closed', { site: id }), {
        next: say('browser_closed_next'),
        tell_user: say('browser_closed_tell', { site: id, base: core.baseOf(c) }),
      })
    if (!core.consume(gated.grant, agent.id))
      return agentError(c, 403, 'denied', say('proxy_access_ended', { host: id }))
    const result = await core.browser.run(['--session', session, ...args], args[0] === 'screenshot')
    core.browser.touch(id)
    core.audit('browser_command', {
      agent: agent.id,
      as: selfName(c),
      site: id,
      grant: gated.grant.id,
      command: args[0],
      ok: result.ok,
    })
    if (
      core.browser.access(id, gated.grant.id) !== session ||
      gated.grant.state !== 'granted' ||
      (gated.grant.expiresAt && Date.parse(gated.grant.expiresAt) <= Date.now())
    )
      return agentError(c, 403, 'denied', say('proxy_access_ended', { host: id }))
    if (!result.ok) return agentError(c, 422, 'invalid', String(result.error), { next: say('browser_failed_next') })
    if (result.png) return c.body(Buffer.from(result.png, 'base64'), 200, { 'content-type': 'image/png' })
    const data = result.data ?? {}
    const text = [data.snapshot, data.text, data.url, data.title].find((value) => typeof value === 'string')
    return c.text(text ?? say('browser_ok', { command: args[0] }))
  })
}
