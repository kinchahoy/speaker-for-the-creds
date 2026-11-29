// Speaker's HTTP server: the agent and sandbox-host API with the service proxy (api.ts), the owner's admin pages
// (admin.ts), and the secrets proxy (proxy.ts), all over the in-memory state in core.ts.
import { once } from 'node:events'
import { serve } from '@hono/node-server'
import { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { WebSocketServer } from 'ws'
import { z } from 'zod'
import { adminApp } from './admin.ts'
import { agentApi } from './api.ts'
import { agentError, createCore, type Env, readConfig } from './core.ts'
import { IllegalTransition } from './lifecycle.ts'

export { readConfig }
export const wss = new WebSocketServer({ noServer: true })

export async function createApp(config: ReturnType<typeof readConfig>) {
  const core = await createCore(config)
  const app = new Hono<Env>()
  app.onError((error, c) => {
    // A Setup form that is refused comes back as the Setup page with the reason, not as a bare error body.
    const reason =
      error instanceof z.ZodError
        ? `${error.issues[0].path.join('.')}: ${error.issues[0].message}`
        : error instanceof HTTPException && [400, 409, 502].includes(error.status)
          ? error.message
          : undefined
    if (reason && c.req.method === 'POST' && /^\/admin\/(?!api\/|signin|setup)/.test(c.req.path))
      return c.redirect(`/admin?section=services&error=${encodeURIComponent(reason)}`, 303)
    if (error instanceof HTTPException) {
      // Agent routes and the owner API answer in JSON; admin pages keep their plain-text messages.
      if (error.res || (c.req.path.startsWith('/admin') && !c.req.path.startsWith('/admin/api/')))
        return error.getResponse()
      return agentError(c, error.status, 'invalid', error.message)
    }
    if (error instanceof IllegalTransition) return agentError(c, 409, 'conflict', error.message)
    // A malformed body from an authenticated agent counts as refused on the owner's page.
    const caller = c.get('caller')
    if ((error instanceof z.ZodError || error instanceof SyntaxError) && caller?.role === 'agent')
      core.tally(
        caller.agent,
        'refused',
        error instanceof z.ZodError ? z.prettifyError(error).replaceAll('\n', ' ') : 'Body is not valid JSON',
      )
    if (error instanceof z.ZodError)
      return agentError(c, 400, 'invalid', 'The request body is invalid', {
        next: 'Fix the listed fields and repeat the call',
        fields: error.issues.map((issue) => ({
          path: issue.path.join('.'),
          message: issue.message,
          ...('values' in issue ? { accepted: issue.values } : {}),
        })),
      })
    if (error instanceof SyntaxError)
      return agentError(c, 400, 'invalid', 'Body is not valid JSON', { next: 'Send a JSON body' })
    core.audit('request_failed', { type: error.name, message: error.message })
    return agentError(c, 500, 'internal_error', 'Speaker failed on this call', {
      tell_user: 'Speaker hit an internal error; the owner can find the cause in its log',
    })
  })
  // Clock-driven transitions apply before every request.
  app.use('*', async (_c, next) => {
    core.sweep()
    await next()
  })
  agentApi(app, core, adminApp(core))
  core.proxy.listen(config.PROXY_PORT, config.BIND)
  await once(core.proxy, 'listening')
  return Object.assign(app, {
    proxy: core.proxy,
    stop: async () => void (await Promise.all([core.jump.stop(), core.browser.stop()])),
  })
}

if (import.meta.main) {
  const config = (() => {
    try {
      return readConfig()
    } catch (error) {
      if (!(error instanceof z.ZodError)) throw error
      console.error(`speaker: fix the environment and restart:\n${z.prettifyError(error)}`)
      process.exit(1)
    }
  })()
  const app = await createApp(config)
  // Stop the jump server with speaker (left running, it keeps SSH_PORT and blocks the next start), and close
  // every browser session.
  for (const signal of ['SIGINT', 'SIGTERM'] as const)
    process.once(signal, () => void app.stop().finally(() => process.exit(0)))
  serve({ fetch: app.fetch, port: config.PORT, hostname: config.BIND, websocket: { server: wss } }, (info) =>
    console.log(JSON.stringify({ time: new Date().toISOString(), event: 'listening', port: info.port })),
  )
}
