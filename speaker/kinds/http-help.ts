import type { Hono } from 'hono'
import type { Env } from '../core.ts'
import { say } from '../messages.ts'
import { notesForDirect } from '../notes-curl.ts'
import type { AgentRouteContext } from './agent-routes.ts'

export function registerHttpHelpRoutes(app: Hono<Env>, { core, agentCaller, withAddress, invalid }: AgentRouteContext) {
  app.get('/_speaker/help/:name', (c) => {
    const agent = agentCaller(c)
    const name = c.req.param('name')
    const raw = Object.hasOwn(core.resources(), name) ? core.resources()[name] : undefined
    const cfg = core.compiled.get(name)?.http?.config
    if (!raw || (!cfg && typeof raw.notes !== 'string')) throw invalid(say('unknown_service'), undefined, 404)
    const direct = !agent.host
    const notes = typeof raw.notes === 'string' ? (direct ? notesForDirect(raw.notes) : raw.notes).trim() : undefined
    if (!cfg) {
      return c.text(
        `${say('service_help', {
          name,
          direct: false,
          hasBaseUrl: false,
          hosts: undefined,
          env: '',
          readPaths: undefined,
          read: '',
          write: '',
          mcp: false,
          notes,
        })}\n`,
        200,
        { 'content-type': 'text/markdown; charset=utf-8' },
      )
    }
    const access = (write: boolean) => {
      const rule = write ? cfg.writePolicy : cfg.readPolicy
      const grants = core.engine
        .grants(agent.id)
        .filter(
          (g) =>
            g.grant.resource === name &&
            (write ? g.grant.action === 'write' : ['read', 'write'].includes(g.grant.action)),
        )
      const grant = grants.find((g) => Object.keys(g.grant.params).length === 0) ?? grants[0]
      return say('access', { rule, grant, item: `${name}.${write ? 'write' : 'read'}` })
    }
    const text = `${say('service_help', {
      name,
      direct,
      hasBaseUrl: Boolean(cfg.baseUrl),
      hosts: core.credentialProxy && cfg.env ? cfg.hosts?.join(', ') : undefined,
      env: cfg.env ?? '',
      readPaths: cfg.read?.join(', '),
      read: access(false),
      write: access(true),
      mcp: Boolean(cfg.mcp),
      notes,
    })}\n`
    return c.text(direct ? withAddress(c, text) : text, 200, { 'content-type': 'text/markdown; charset=utf-8' })
  })
}
