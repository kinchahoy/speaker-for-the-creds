// Logged-in browser sites. The owner can sign in by hand or confirm a saved login in the live view. Chromium
// runs as another OS user behind browser-broker.ts: this module only calls the broker and relays the live view. Nothing
// from the session persists: it ends when the owner closes it, its lifetime runs out, its setup changes, or speaker stops. A
// browser runs only while needed: it opens only while an agent asks for or holds the site, and closes when none does or
// after `idleLimit` without a command or live-view input.
import { upgradeWebSocket } from '@hono/node-server'
import type { Context, Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import WebSocket from 'ws'
import { z } from 'zod'
import { coversAny } from './grants.ts'
import { type BrowserState, browserTable, transition } from './lifecycle.ts'
import { say } from './messages.ts'

type BrowserSite = { startUrl: string; domains: string[] }
type Env = {
  broker?: { url: string; token: string }
  publicOrigin: string
  resources: () => Record<string, Record<string, unknown>>
  /** Whether an agent holds `browser:<site>` or has asked for it (a pending request). */
  wanted: (site: string) => boolean
  secretsOf(site: string): Record<string, string>
  granted(site: string, grant: string): boolean
  audit: (event: string, fields?: Record<string, unknown>) => void
}
type Session = {
  id: string
  grant?: string
  state: BrowserState
  until: number
  used: number
  port?: number
  setup: BrowserSite
}

export const brokerMissing =
  'Browser sites are not set up: set BROWSER_BROKER_URL and BROWSER_BROKER_TOKEN and start browser-broker.ts as the browser user'
export const lifetimes = { '1h': 3600_000, '8h': 28_800_000, '1d': 86_400_000 }
const idleLimit = 15 * 60_000
// What an agent may send: the command, then its arguments. No argument may look like a flag (agent-browser reads flags
// anywhere, so `--session` or `--profile` would escape the site), except snapshot's own -i and -c.
export const browserUsage = [
  'open <url>',
  'snapshot [-i] [-c]',
  'click <@ref>',
  'fill <@ref> <text>',
  'type <@ref> <text>',
  'press <key>',
  'scroll <up|down|left|right> [px]',
  'wait <@ref|ms>',
  'back',
  'forward',
  'reload',
  'screenshot',
  'get url|title|text [@ref]',
]
export const browserCommandSchema = z.object({ args: z.array(z.string().max(10_000)).min(1).max(10) })
const brokerReply = z.object({
  ok: z.boolean(),
  data: z.record(z.string(), z.unknown()).nullable(),
  error: z.unknown(),
  png: z.string().optional(),
})
// The live view's input: only mouse and keyboard events reach Chromium; anything else the page sends is dropped.
const inputSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('input_mouse'),
    eventType: z.enum(['mousePressed', 'mouseReleased', 'mouseMoved', 'mouseWheel']),
    x: z.number(),
    y: z.number(),
    button: z.enum(['none', 'left', 'middle', 'right']).optional(),
    clickCount: z.number().int().min(0).max(3).optional(),
    deltaX: z.number().optional(),
    deltaY: z.number().optional(),
  }),
  z.object({
    type: z.literal('input_keyboard'),
    eventType: z.enum(['keyDown', 'keyUp', 'char']),
    key: z.string().max(20).optional(),
    code: z.string().max(20).optional(),
    text: z.string().max(4).optional(),
    windowsVirtualKeyCode: z.number().int().min(0).max(255).optional(),
  }),
])

// Messages that are not JSON are dropped like any other unknown input.
export const parseJson = (text: string): unknown => {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

export function createBrowser(env: Env) {
  const sessions = new Map<string, Session>()
  const sites = (): Record<string, BrowserSite> => {
    const out: Record<string, BrowserSite> = Object.create(null)
    for (const [id, raw] of Object.entries(env.resources())) {
      if (raw?.kind === 'browser') out[id] = raw as BrowserSite
    }
    return out
  }
  const view = (site: string) => {
    const s = sessions.get(site)
    return s?.state === 'live' || s?.state === 'private' ? s : undefined
  }
  const access = (site: string, grant: string) => {
    const s = view(site)
    return s?.state === 'live' &&
      (!s.grant || s.grant === grant) &&
      s.until > Date.now() &&
      isDeepStrictEqual(sites()[site], s.setup)
      ? s.id
      : undefined
  }
  async function run(args: string[], screenshot = false, login?: { url: string; username: string; password: string }) {
    if (!env.broker) throw new HTTPException(503, { message: brokerMissing })
    const broker = new URL(env.broker.url)
    if (login && broker.protocol !== 'https:' && !['127.0.0.1', '[::1]', 'localhost'].includes(broker.hostname))
      throw new HTTPException(502, { message: 'Saved login needs a local or HTTPS browser broker.' })
    const response = await fetch(`${env.broker.url.replace(/\/$/, '')}/run`, {
      method: 'POST',
      redirect: 'error',
      headers: { authorization: `Bearer ${env.broker.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ args, screenshot, login }),
    }).catch(() => {
      throw new HTTPException(502, { message: 'Browser broker is unreachable' })
    })
    if (!response.ok)
      throw new HTTPException(502, { message: `Browser broker answered ${response.status}: ${await response.text()}` })
    return brokerReply.parse(await response.json())
  }
  // Why the command cannot run on this site, or undefined when it may.
  function check(site: string, args: string[]) {
    const [command, ...rest] = args
    const flag = rest.find((arg) => arg.startsWith('-') && !(command === 'snapshot' && ['-i', '-c'].includes(arg)))
    if (![...browserUsage.map((usage) => usage.split(' ')[0]), 'goto'].includes(command))
      return say('browser_unknown_command', { command })
    if (flag) return say('browser_flag', { flag })
    if (command === 'screenshot' && rest.length) return say('browser_screenshot_args')
    if (command === 'get' && !['url', 'title', 'text'].includes(rest[0])) return say('browser_get_args')
    if (command === 'open' || command === 'goto') {
      const url = URL.canParse(rest[0]) ? new URL(rest[0]) : undefined
      const domains = sites()[site].domains
      if (rest.length !== 1 || !url || !['http:', 'https:'].includes(url.protocol) || !coversAny(domains, url.hostname))
        return say('browser_open_args', { command, domains })
    }
    return undefined
  }
  async function open(site: string, life: number) {
    const setup = sites()[site]
    if (!setup) throw new HTTPException(404, { message: `There is no browser site ${site}` })
    if (!env.wanted(site))
      throw new HTTPException(409, {
        message: `No agent holds or is asking for browser:${site}; it opens once one does (here in Setup)`,
      })
    const { browserUrl, username, password } = env.secretsOf(site)
    if (browserUrl && (browserUrl !== setup.startUrl || !browserUrl.startsWith('https://') || !username || !password))
      throw new HTTPException(409, { message: 'Save the login again for this HTTPS start URL.' })
    // Recorded before the first await, so a second open (or a close) while this one runs is refused.
    const session: Session = {
      id: randomUUID(),
      state: transition('browser', browserTable, sessions.get(site)?.state ?? 'off', 'open'),
      until: Date.now() + life,
      used: Date.now(),
      setup: structuredClone(setup),
    }
    sessions.set(site, session)
    try {
      const opened = await run([
        '--session',
        session.id,
        '--idle-timeout',
        '0',
        '--allowed-domains',
        setup.domains.join(','),
        'open',
        setup.startUrl,
      ])
      if (!opened.ok) throw new HTTPException(502, { message: `Could not open ${site}: ${String(opened.error)}` })
      if (browserUrl) {
        const result = await run(['--session', session.id], false, { url: browserUrl, username, password })
        env.audit('browser_login_submitted', { site, ok: result.ok })
        if (!result.ok) throw new HTTPException(502, { message: String(result.error) })
      }
      const status = await run(['--session', session.id, 'stream', 'status'])
      session.port = z.number().int().parse(status.data?.port)
    } catch (error) {
      sessions.delete(site)
      await run(['--session', session.id, 'close']).catch(() => undefined)
      throw error
    }
    session.state = transition('browser', browserTable, session.state, browserUrl ? 'verify' : 'ready')
    env.audit('browser_opened', { site, until: new Date(session.until).toISOString() })
  }
  // The state changes at once (so the sweep never closes one twice); the broker call follows.
  async function close(site: string, why: string) {
    const session = sessions.get(site)
    transition('browser', browserTable, session?.state ?? 'off', 'close')
    sessions.delete(site)
    env.audit('browser_closed', { site, why })
    await run(['--session', session!.id, 'close'])
  }
  // Closes the sweep started; stop() waits for them.
  const closing = new Set<Promise<unknown>>()
  const closeQuietly = (site: string, why: string) => {
    const done = close(site, why)
      .catch((error) => env.audit('browser_close_failed', { site, why: String(error) }))
      .finally(() => closing.delete(done))
    closing.add(done)
  }
  // An agent command or live-view input keeps a session from closing as idle.
  const touch = (site: string) => void (sessions.has(site) && (sessions.get(site)!.used = Date.now()))
  // A session closes past its lifetime, when idle, when no agent needs it any more, or when its site changed.
  function sweep() {
    for (const [site, session] of sessions)
      if (session.state === 'opening') continue
      else if (session.grant && !env.granted(site, session.grant)) void closeQuietly(site, 'shared grant ended')
      else if (session.until <= Date.now()) void closeQuietly(site, 'expired')
      else if (Date.now() - session.used > idleLimit) void closeQuietly(site, 'idle')
      else if (!env.wanted(site)) void closeQuietly(site, 'no agent holds or asks for it')
      else if (!isDeepStrictEqual(sites()[site], session.setup)) void closeQuietly(site, 'setup changed')
  }

  function routes(admin: Hono, fields: (c: Context) => Promise<Record<string, unknown>>) {
    const back = '/admin/setup#setup-resources'
    admin.post('/browser/:site/open', async (c) => {
      const { life } = z.object({ life: z.enum(['1h', '8h', '1d']) }).parse(await fields(c))
      try {
        await open(c.req.param('site'), lifetimes[life])
      } catch (err) {
        if (err instanceof HTTPException && [404, 409, 502, 503].includes(err.status))
          return c.redirect(`/admin/setup?error=${encodeURIComponent(err.message)}#setup-resources`, 303)
        throw err
      }
      return c.redirect(`/admin/browser/${encodeURIComponent(c.req.param('site'))}`, 303)
    })
    admin.post('/browser/:site/share', async (c) => {
      const site = c.req.param('site')
      const { session, grant } = z.object({ session: z.string(), grant: z.string() }).parse(await fields(c))
      const s = view(site)
      if (
        s?.state !== 'private' ||
        s.id !== session ||
        s.until <= Date.now() ||
        !env.granted(site, grant) ||
        !isDeepStrictEqual(sites()[site], s.setup)
      )
        throw new HTTPException(409, { message: 'The private session or approval changed. Open the site again.' })
      s.grant = grant
      s.state = transition('browser', browserTable, s.state, 'ready')
      env.audit('browser_shared', { site, grant })
      return c.redirect(back, 303)
    })
    admin.post('/browser/:site/close', async (c) => {
      const site = c.req.param('site')
      if (view(site)) await close(site, 'closed by the owner')
      return c.redirect(back, 303)
    })
    // The live view. A WebSocket upgrade is a GET, so the admin same-origin check does not cover it: check Origin here.
    // The owner's cookie is checked by the sign-in gate in front of every admin route.
    admin.get(
      '/browser/:site/ws',
      async (c, next) => {
        if (c.req.header('origin') !== env.publicOrigin) return c.text('Cross-origin live view refused', 403)
        if (!view(c.req.param('site'))) return c.text('This site is not open', 409)
        await next()
      },
      upgradeWebSocket((c) => {
        const site = c.req.param('site') ?? ''
        const session = view(site)
        const state = session?.state
        let upstream: WebSocket | undefined
        return {
          onOpen(_event, ws) {
            const port = session?.port
            if (!port) return ws.close(1011, 'browser stream is closed')
            upstream = new WebSocket(`ws://127.0.0.1:${port}/?maxFps=10`)
            // Frames go to the page as binary JPEG.
            upstream.on('message', (data) => {
              const message = parseJson(String(data)) as { type?: string; data?: string } | undefined
              if (message?.type === 'frame' && message.data) ws.send(Buffer.from(message.data, 'base64'))
            })
            upstream.on('close', () => ws.close())
            upstream.on('error', () => ws.close(1011, 'browser stream failed'))
          },
          onMessage(event) {
            if (session !== view(site) || session?.state !== state) return
            const input = inputSchema.safeParse(parseJson(String(event.data)))
            if (!input.success || upstream?.readyState !== WebSocket.OPEN) return
            touch(site)
            upstream.send(JSON.stringify(input.data))
          },
          onClose: () => upstream?.close(),
        }
      }),
    )
  }

  return {
    ready: env.broker !== undefined,
    view,
    access,
    until: (site: string) => view(site)?.until,
    check,
    run,
    touch,
    open,
    close,
    sweep,
    routes,
    async stop() {
      await Promise.allSettled([...closing, ...[...sessions.keys()].map((site) => close(site, 'speaker stopped'))])
    },
  }
}
