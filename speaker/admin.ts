import { readFileSync } from 'node:fs'
import { type Context, Hono } from 'hono'
import { getCookie, setCookie } from 'hono/cookie'
import { csrf } from 'hono/csrf'
import { HTTPException } from 'hono/http-exception'
import { NONCE, secureHeaders, type SecureHeadersVariables } from 'hono/secure-headers'
import { streamSSE } from 'hono/streaming'
import { rateLimiter } from 'hono-rate-limiter'
import { z } from 'zod'
import {
  agentError,
  type Core,
  decisionSchema,
  groupDescriptionSchema,
  groupItemsSchema,
  idSchema,
  newPasswordSchema,
  type View,
} from './core.ts'
import type { CardItem } from './engine.ts'
import { formatScopeLabel, validateParam } from './grants.ts'
import type { GrantInput, GrantSpec, ParamSpec } from './kinds/types.ts'
import { pushSubscriptionSchema } from './push.ts'
import { WrongPassword } from './store.ts'
import { agents, browserPage, icons, layout, log, setPasswordPage, setup, signInPage } from './ui.ts'

const textLines = (text = '') =>
  text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)

const chipLabel = (grant: GrantSpec) =>
  grant.resource === 'site' && typeof grant.params.host === 'string'
    ? grant.params.host.replace(/^\*\./, '')
    : ['ext', 'mcp', 'host'].includes(grant.resource) && typeof grant.params.id === 'string'
      ? grant.params.id
      : grant.resource

const fmtVal = (v: string | string[] | undefined) => (v === undefined ? 'ANY' : Array.isArray(v) ? v.join(', ') : v)

const cardDiff = (item: CardItem) => {
  const parts = [
    ...(item.escalates ? [`action: ${item.escalates.fromAction} -> ${item.escalates.toAction}`] : []),
    ...item.params.filter((p) => p.was !== undefined).map((p) => `${p.name}: ${fmtVal(p.was)} -> ${fmtVal(p.value)}`),
  ]
  return parts.length ? parts.join('; ') : undefined
}

const parseNarrowValue = (type: ParamSpec['type'], raw: string): string | string[] => {
  if (type === 'set') return raw.split(/[\s,]+/).filter(Boolean)
  if (type === 'argv') {
    if (raw.startsWith('[') && raw.endsWith(']')) {
      try {
        const parsed = JSON.parse(raw) as unknown
        if (Array.isArray(parsed)) return parsed.map(String)
      } catch {
        // Fall through to whitespace splitting.
      }
    }
    return raw.split(/\s+/).filter(Boolean)
  }
  return raw
}

const parseGroupLine = (line: string): GrantInput => {
  if (!line.startsWith('{')) return line
  try {
    return JSON.parse(line) as GrantInput
  } catch {
    throw new HTTPException(400, { message: `Invalid JSON grant line: ${line}` })
  }
}

// Hono 5.0.0 declares this through a path that does not resolve, so declare it here.
declare module 'hono' {
  interface ContextVariableMap extends SecureHeadersVariables {}
}

export function adminApp(core: Core) {
  const admin = new Hono()
  admin.use(
    '*',
    secureHeaders({
      contentSecurityPolicy: {
        defaultSrc: ["'none'"],
        styleSrc: ["'self'", "'unsafe-inline'"],
        imgSrc: ["'self'"],
        scriptSrc: ["'self'", NONCE],
        connectSrc: ["'self'"],
        workerSrc: ["'self'"],
        manifestSrc: ["'self'"],
        formAction: ["'self'"],
        frameAncestors: ["'none'"],
        baseUri: ["'none'"],
      },
    }),
  )
  admin.use('*', async (c, next) => {
    c.header('cache-control', 'no-store')
    await next()
  })
  // Form posts and JSON clients alike must send an Origin matching PUBLIC_URL. Fetch Metadata identifies browser
  // same-origin requests even when TLS ends at a reverse proxy. Hono's csrf below stays as the backstop.
  const publicOrigin = new URL(core.config.PUBLIC_URL).origin
  admin.use('*', async (c, next) => {
    const origin = c.req.header('origin')
    const form = /^(application\/x-www-form-urlencoded|multipart\/form-data|text\/plain)/i.test(
      c.req.header('content-type') ?? '',
    )
    if (
      !['GET', 'HEAD', 'OPTIONS'].includes(c.req.method) &&
      (origin ? origin !== publicOrigin : form) &&
      c.req.header('sec-fetch-site') !== 'same-origin'
    )
      return c.text(
        `Cross-origin form post blocked. Open speaker at ${core.config.PUBLIC_URL}, or set PUBLIC_URL to this address and restart.`,
        403,
      )
    await next()
  })
  admin.use('*', csrf({ origin: publicOrigin }))
  const asset = (path: string) => readFileSync(new URL(import.meta.resolve(path)), 'utf8')
  const cached = (type: string, body: string) => (c: Context) =>
    c.body(body, 200, { 'content-type': `${type}; charset=utf-8`, 'cache-control': 'max-age=86400' })
  const lucide = asset('lucide-static/sprite.svg')
  const symbol = ([kind, [icon]]: [string, [string, number, string?]]) => {
    const found = lucide.match(new RegExp(`<symbol id="${icon}"[\\s\\S]*?</symbol>`))
    if (!found) throw new Error(`lucide-static has no icon named ${icon} (used for ${kind} in ui.ts)`)
    return found[0].replace(`"${icon}"`, `"i-${kind}"`)
  }
  const sprite = `<svg xmlns="http://www.w3.org/2000/svg"><defs>${Object.entries(icons).map(symbol).join('')}</defs></svg>`
  const appIcon = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 192 192"><rect width="192" height="192" rx="40" fill="#364fc7"/><g transform="translate(36 36) scale(5)" fill="none" stroke="#fff" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M2.586 17.414A2 2 0 0 0 2 18.828V21a1 1 0 0 0 1 1h3a1 1 0 0 0 1-1v-1a1 1 0 0 1 1-1h1a1 1 0 0 0 1-1v-1a1 1 0 0 1 1-1h.172a2 2 0 0 0 1.414-.586l.814-.814a6.5 6.5 0 1 0-4-4z"/><circle cx="16.5" cy="7.5" r=".5" fill="#fff"/></g></svg>`
  const manifest = JSON.stringify({
    name: 'Speaker for the creds',
    short_name: 'Speaker',
    start_url: '/admin',
    scope: '/admin',
    display: 'standalone',
    theme_color: '#364fc7',
    background_color: '#171923',
    icons: [{ src: '/admin/assets/icon.svg', sizes: 'any', type: 'image/svg+xml', purpose: 'any maskable' }],
  })
  const swScript = `self.addEventListener('push', (e) => {
  const data = e.data ? e.data.json() : {}
  e.waitUntil(self.registration.showNotification(data.title || 'Speaker', {
    body: data.body || '',
    tag: data.tag || 'speaker',
    renotify: true,
    icon: '/admin/assets/icon.svg',
    data: { url: data.url || '/admin' },
  }))
})
self.addEventListener('notificationclick', (e) => {
  e.notification.close()
  const url = e.notification.data?.url || '/admin'
  e.waitUntil(clients.matchAll({ type: 'window', includeUncontrolled: true }).then((list) => {
    const open = list.find((w) => w.url.includes('/admin'))
    if (open) return open.navigate(url).then(() => open.focus())
    return clients.openWindow(url)
  }))
})`
  admin.get('/assets/htmx.js', cached('text/javascript', asset('htmx.org/dist/htmx.min.js')))
  admin.get('/assets/idiomorph.js', cached('text/javascript', asset('idiomorph/dist/idiomorph-ext.min.js')))
  admin.get('/assets/sse.js', cached('text/javascript', asset('htmx-ext-sse/dist/sse.min.js')))
  admin.get('/assets/pico.css', cached('text/css', asset('@picocss/pico/css/pico.indigo.min.css')))
  admin.get('/assets/icons.svg', cached('image/svg+xml', sprite))
  admin.get('/assets/icon.svg', cached('image/svg+xml', appIcon))
  admin.get('/manifest.json', cached('application/manifest+json', manifest))
  admin.get('/sw.js', (c) =>
    c.body(swScript, 200, {
      'content-type': 'text/javascript; charset=utf-8',
      'cache-control': 'no-cache',
      'service-worker-allowed': '/admin',
    }),
  )
  const sessionLife = 12 * 3600_000
  const sessionCookie = 'speaker_session'
  const current = (id: string | undefined) => id !== undefined && (core.sessions.get(id) ?? 0) > Date.now()
  // Owner API tokens share the session map and lifetime, but are only ever accepted as a bearer token, never as the
  // cookie (and a cookie's id is never accepted as a bearer token).
  const apiTokens = new Set<string>()
  const signedIn = (c: Context) => {
    const id = getCookie(c, sessionCookie)
    return current(id) && !apiTokens.has(id as string)
  }
  const newSession = () => {
    const id = core.rid()
    core.sessions.set(id, Date.now() + sessionLife)
    return id
  }
  const signInLimit = rateLimiter({
    windowMs: 15 * 60_000,
    limit: 5,
    standardHeaders: 'draft-7',
    skipSuccessfulRequests: true,
    keyGenerator: (c) => core.sourceOf(c),
    message: 'Too many failed attempts; wait a few minutes.',
  })
  const passwordBody = z.object({ password: z.string() })
  const signIn = async (c: Context, password: string) => {
    try {
      await core.signIn(password)
    } catch (error) {
      if (!(error instanceof WrongPassword)) throw error
      core.audit('signin_failed', { source: core.sourceOf(c) })
      return false
    }
    core.audit('owner_signed_in')
    return true
  }
  const authPage = (c: Context, error?: string, status: 200 | 400 | 401 = 200) => {
    // Plain HTTP from another machine sends the password in clear. A page opened at localhost stays on this machine
    // even when speaker's container sees Docker's gateway as the source (a warning only; nothing is enforced here).
    const exposed =
      !core.baseOf(c).startsWith('https:') &&
      !/^(127\.|::1$)/.test(core.sourceOf(c)) &&
      !/^(localhost|127\.[\d.]+|\[::1\])$/.test(new URL(core.baseOf(c)).hostname)
    const moved = core.baseOf(c) === publicOrigin ? undefined : core.config.PUBLIC_URL
    return c.html(
      core.vault.state !== 'unset' ? signInPage(exposed, moved, error) : setPasswordPage(exposed, moved, error),
      status,
    )
  }
  const startSession = (c: Context) => {
    setCookie(c, sessionCookie, newSession(), {
      httpOnly: true,
      sameSite: 'Strict',
      secure: core.baseOf(c).startsWith('https:'),
      path: '/admin',
      maxAge: sessionLife / 1000,
    })
    return c.redirect('/admin', 303)
  }
  admin.post('/setup', signInLimit, async (c) => {
    const input = newPasswordSchema.safeParse(await c.req.parseBody())
    if (!input.success) return authPage(c, input.error.issues[0].message, 400)
    await core.createOwnerStore(input.data.password)
    core.audit('owner_password_set')
    return startSession(c)
  })
  admin.post('/signin', signInLimit, async (c) => {
    if (core.vault.state === 'unset') return c.redirect('/admin', 303)
    const { password } = passwordBody.parse(await c.req.parseBody())
    if (!(await signIn(c, password))) return authPage(c, 'Wrong password.', 401)
    return startSession(c)
  })
  // The owner API (the Herdr mod): the same sign-in, then bearer tokens only. The cookie is never accepted here, so a
  // browser page cannot ride the owner's session into it.
  const apiError = (c: Context, status: 401 | 404 | 409, message: string) =>
    agentError(c, status, status === 401 ? 'denied' : status === 404 ? 'not_found' : 'conflict', message)
  admin.post('/api/signin', signInLimit, async (c) => {
    if (core.vault.state === 'unset') return apiError(c, 409, 'Set the owner password at /admin first')
    const { password } = passwordBody.parse(await c.req.json())
    if (!(await signIn(c, password))) return apiError(c, 401, 'Wrong password')
    const token = newSession()
    apiTokens.add(token)
    return c.json({ token, publicUrl: core.config.PUBLIC_URL })
  })
  admin.use('/api/*', async (c, next) => {
    const token = c.req.header('authorization')?.match(/^Bearer (\S+)$/)?.[1]
    if (current(token) && apiTokens.has(token as string)) return await next()
    return apiError(c, 401, 'Sign in with POST /admin/api/signin and send Authorization: Bearer <token>')
  })
  const events = (c: Context) =>
    streamSSE(c, async (stream) => {
      // hono writes in order and drops writes made after the client has gone
      const send = () => void stream.writeSSE({ event: 'change', data: '{}' })
      const off = core.onChange(send)
      const ping = setInterval(() => void stream.write(': ping\n\n'), 25_000).unref()
      send()
      await new Promise<void>((done) => stream.onAbort(done))
      clearInterval(ping)
      off()
    })
  admin.get('/api/events', events)
  admin.get('/api/pending', (c) =>
    c.json({
      pending: core.engine.cards().map((card) => ({
        ...card,
        items: card.items.map((item) => {
          const diff = cardDiff(item)
          return {
            ...item,
            label: chipLabel(item.grant),
            ...(diff
              ? {
                  diff,
                  warning:
                    item.warning === 'wider than held'
                      ? `wider than held (${diff})`
                      : item.warning
                        ? `${item.warning} (${diff})`
                        : diff,
                }
              : {}),
          }
        }),
      })),
    }),
  )
  admin.get('/api/active', (c) => {
    const compiled = core.compiledResources()
    return c.json({
      grants: core.engine.grants().map((g) => {
        const res = compiled[g.grant.resource]
        const scopeLabel = formatScopeLabel(g.grant)
        return {
          id: g.id,
          key: g.key,
          kind: g.kind,
          subject: g.subject,
          who: core.engine.whoOf(g),
          item: g.item,
          grant: g.grant,
          label: chipLabel(g.grant),
          readOnly: (g.kind === 'http' || g.kind === 'folder') && g.grant.action === 'read',
          ...(scopeLabel ? { scopeLabel } : {}),
          params: res
            ? Object.entries(res.params).map(([name, spec]) => ({
                name,
                type: spec.type,
                ...(g.grant.params[name] !== undefined ? { value: g.grant.params[name] } : {}),
                ...(spec.example !== undefined ? { example: spec.example } : {}),
              }))
            : [],
          wider: false,
          expiresAt: g.expiresAt,
          grantedMs: g.grantedMs,
          ...core.engine.describe(g),
        }
      }),
    })
  })
  const pendingOf = (id: string) => {
    const request = core.engine.requests.get(id)
    return request ? core.engine.outcomeOf(request).pending : []
  }
  const decide = (
    id: string,
    items: string[],
    shown: string[],
    duration: z.infer<typeof decisionSchema.shape.duration> = '2h',
    overrides?: Map<string, GrantSpec>,
  ) => core.engine.decide(id, items, shown, duration, overrides)
  admin.post('/api/requests/:id/approve', async (c) => {
    const { duration } = decisionSchema.pick({ duration: true }).parse(await c.req.json())
    const items = pendingOf(c.req.param('id'))
    await decide(c.req.param('id'), items, items, duration)
    return c.body(null, 204)
  })
  admin.post('/api/requests/:id/deny', async (c) => {
    await decide(c.req.param('id'), [], pendingOf(c.req.param('id')))
    return c.body(null, 204)
  })
  const fields = async (c: Context) => await c.req.parseBody({ all: true })
  const redirect = (c: Context) => {
    if (!c.req.header('hx-request')) return c.redirect('/admin', 303)
    c.header('HX-Push-Url', 'false')
    return c.html(panel(core.view()))
  }
  for (const op of ['extend', 'revoke'] as const) {
    admin.post(`/api/grants/:id/${op}`, (c) => {
      core.engine[op](c.req.param('id'))
      return c.body(null, 204)
    })
    admin.post(`/grants/${op}`, async (c) => {
      for (const id of [z.object({ id: z.union([idSchema, z.array(idSchema)]) }).parse(await fields(c)).id].flat())
        core.engine[op](id)
      return redirect(c)
    })
  }
  admin.all('/api/*', (c) => apiError(c, 404, 'No such owner API route'))
  admin.use('*', async (c, next) => {
    if (signedIn(c)) return await next()
    if (c.req.method !== 'GET') return c.text('Sign in at /admin', 401)
    return c.req.path === '/admin' ? authPage(c) : c.redirect('/admin', 303)
  })
  admin.get('/log', async (c) => {
    const query = c.req.query()
    const { grant, agent, resource, service, target, share } = query
    const resFilter = resource ?? service
    const text = query.q?.trim().toLowerCase()
    const matches = (await core.readLog()).filter(
      (e) =>
        (!text || JSON.stringify(e).toLowerCase().includes(text)) &&
        (!grant || e.grant === grant) &&
        (!agent || e.agent === agent) &&
        (!target || e.target === target) &&
        (!share || e.share === share) &&
        (!resFilter ||
          e.resource === resFilter ||
          e.service === resFilter ||
          (Array.isArray(e.items) &&
            e.items.some((i) => String(i).startsWith(`${resFilter}.`) || String(i).includes(`:${resFilter}`)))),
    )
    const now = core.view(),
      ssh = core.jump.setup()
    const ids = (record: object) => Object.keys(record).map((id): [string, string] => [id, id])
    return c.html(
      layout(
        c.get('secureHeadersNonce'),
        'log',
        log(matches.slice(0, 500), matches.length, query, {
          agent: now.agents.map((a) => [a.id, a.title ? `${a.label} · ${a.title}` : a.label]),
          grant: now.grants.map((g) => [g.id, `${g.label} · ${g.item}`]),
          resource: ids(core.resources()),
          target: ids(ssh.targets),
          share: ids(ssh.shares),
        }),
        core.engine.cards().length,
      ),
    )
  })
  const panel = (view: View) => agents(view, core.groups, new Set(core.connections.keys()), core.resources())
  admin.get('/', (c) => {
    const section = c.req.query('section') ?? 'agents'
    const nonce = c.get('secureHeadersNonce')
    if (section === 'services' || section === 'groups' || section === 'resources' || section === 'setup') {
      const resources = core.resources()
      const data = {
        resources,
        compiled: core.compiledResources(),
        kinds: core.kinds,
        presets: core.presets,
        secretsOf: core.secretsOf,
        groups: core.groups,
        ssh: core.jump.setup(c.req.query('sshNote')),
        live: Object.fromEntries(
          Object.entries(resources)
            .filter(([, r]) => r.kind === 'browser')
            .flatMap(([site]) => {
              const until = core.browser.until(site)
              return until ? [[site, until]] : []
            }),
        ),
        brokerReady: core.browser.ready,
        error: c.req.query('error'),
      }
      return c.html(layout(nonce, 'services', setup(data), core.engine.cards().length))
    }
    const view = core.view()
    return c.html(layout(nonce, 'agents', panel(view), view.cards.length))
  })
  admin.get('/events', events)
  admin.get('/push/key', async (c) =>
    c.json({ publicKey: await core.vapidPublicKey(), count: core.pushSubscriptionCount() }),
  )
  admin.post('/push/subscribe', async (c) => {
    await core.addPushSubscription(pushSubscriptionSchema.parse(await c.req.json()))
    core.audit('push_subscribed')
    return c.body(null, 204)
  })
  admin.post('/push/unsubscribe', async (c) => {
    const { endpoint } = z.object({ endpoint: z.url() }).parse(await c.req.json())
    await core.removePushSubscription(endpoint)
    core.audit('push_unsubscribed')
    return c.body(null, 204)
  })
  admin.post('/push/test', async (c) => {
    await core.sendTestPush()
    core.audit('push_tested')
    return c.body(null, 204)
  })
  admin.get('/panel/agents', (c) => c.html(panel(core.view())))
  const save = (back: string, fn: (c: Context) => Promise<Response | void>) => async (c: Context) => {
    const [section, hash] = back.split('#')
    try {
      return (await fn(c)) ?? c.redirect(`/admin?section=${section}${hash ? `#${hash}` : ''}`, 303)
    } catch (err) {
      const msg =
        err instanceof z.ZodError
          ? (err.issues[0]?.message ?? err.message)
          : err instanceof HTTPException && [400, 409, 502].includes(err.status)
            ? err.message
            : undefined
      if (!msg) throw err
      return c.redirect(`/admin?section=${section}&error=${encodeURIComponent(msg)}${hash ? `#${hash}` : ''}`, 303)
    }
  }
  const asBadRequest = async <T>(fn: () => Promise<T> | T): Promise<T> => {
    try {
      return await fn()
    } catch (err) {
      if (err instanceof z.ZodError || err instanceof HTTPException) throw err
      throw new HTTPException(400, { message: (err as Error).message })
    }
  }
  admin.post(
    '/resources/save',
    save('services#setup-resources', async (c) => {
      const form = await fields(c)
      const id = idSchema.parse(form.id)
      let parsed: unknown
      try {
        parsed = JSON.parse(String(form.config ?? ''))
      } catch {
        throw new HTTPException(400, { message: 'Config must be valid JSON' })
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
        throw new HTTPException(400, { message: 'Config must be a JSON object' })
      const cfg = parsed as Record<string, unknown>
      const credId = typeof cfg.credential === 'string' ? cfg.credential : id
      const patch: Record<string, string> = {}
      for (const [k, v] of Object.entries(form)) {
        if (!k.startsWith('secret.')) continue
        const raw = Array.isArray(v) ? v[0] : v
        if (typeof raw === 'string' && raw.trim() !== '') patch[k.slice('secret.'.length)] = raw.trim()
      }
      const secretsPatch = Object.keys(patch).length ? { ...core.secretsOf(credId), ...patch } : undefined
      await asBadRequest(() => core.saveResource(id, cfg, secretsPatch))
    }),
  )
  admin.post(
    '/resources/delete',
    save('services#setup-resources', async (c) => {
      const id = idSchema.parse((await fields(c)).id)
      await asBadRequest(() => core.deleteResource(id))
    }),
  )
  admin.get('/browser/:site', (c) => {
    const site = c.req.param('site'),
      until = core.browser.until(site)
    if (!until) return c.redirect('/admin?section=services#setup-browsers', 303)
    return c.html(browserPage(c.get('secureHeadersNonce'), site, until))
  })
  admin.post(
    '/password',
    save('services#setup-password', async (c) => {
      const { current, ...next } = z
        .object({ current: z.string() })
        .and(newPasswordSchema)
        .parse(await fields(c))
      try {
        await core.checkPassword(current)
      } catch (error) {
        if (error instanceof WrongPassword) throw new HTTPException(400, { message: 'The current password is wrong' })
        throw error
      }
      await core.unlocked().setPassword(next.password)
      core.audit('owner_password_changed')
      // Every browser and owner-API session ends, this one included: sign in again with the new password.
      core.sessions.clear()
      apiTokens.clear()
      return c.redirect('/admin', 303)
    }),
  )
  admin.post(
    '/groups/save',
    save('groups#groups', async (c) => {
      const form = await fields(c)
      const id = idSchema.parse(form.id)
      const description = groupDescriptionSchema.parse(form.description ?? '')
      const rawLines = textLines(typeof form.items === 'string' ? form.items : '')
      const items = groupItemsSchema.min(1, 'List at least one item, one per line.').parse(rawLines.map(parseGroupLine))
      await asBadRequest(() => {
        core.parseWants(items)
        return undefined
      })
      core.groups[id] = { ...(description ? { description } : {}), items }
      await core.saveConfig()
      core.audit('group_saved', { group: id })
    }),
  )
  admin.post('/groups/delete', async (c) => {
    const id = idSchema.parse((await fields(c)).id)
    if (!Object.hasOwn(core.groups, id)) throw new HTTPException(404, { message: 'Unknown group' })
    delete core.groups[id]
    await core.saveConfig()
    core.audit('group_deleted', { group: id })
    return c.redirect('/admin?section=groups#groups', 303)
  })
  const hostById = (id: string) => {
    const host = core.hosts.get(id)
    if (!host) throw new HTTPException(404, { message: 'Unknown sandbox host' })
    return host
  }
  admin.post('/hosts/:id/approve', async (c) => {
    const host = hostById(c.req.param('id'))
    const request = [...core.engine.requests.values()].find(
      (r) => r.subject === host.id && core.engine.statusOf(r) === 'pending',
    )
    if (!request) throw new HTTPException(409, { message: 'This sandbox host is already approved' })
    const items = core.engine.outcomeOf(request).pending
    await core.engine.decide(request.id, items, items, 'permanent')
    return redirect(c)
  })
  admin.post('/hosts/:id/remove', (c) => {
    core.engine.endSubject(hostById(c.req.param('id')).id)
    return redirect(c)
  })
  admin.post('/agents/:id/revoke', (c) => {
    core.endAgent(c.req.param('id'))
    return redirect(c)
  })
  const parseNarrowOverrides = (form: Record<string, unknown>, reqId: string, approved: string[]) => {
    const req = core.engine.requests.get(reqId)
    if (!req) return undefined
    const compiled = core.compiledResources()
    const byKey = new Map<string, GrantSpec>()
    for (const aid of req.approvals) {
      const a = core.engine.approvals.get(aid)
      if (a && a.state === 'pending' && approved.includes(a.key)) byKey.set(a.key, a.grant)
    }
    const perKey = new Map<string, Record<string, string>>()
    for (const [field, val] of Object.entries(form)) {
      if (!field.startsWith('narrow.')) continue
      const rest = field.slice('narrow.'.length)
      const dot = rest.lastIndexOf('.')
      if (dot <= 0) continue
      const [key, param] = [rest.slice(0, dot), rest.slice(dot + 1)]
      const raw = Array.isArray(val) ? val[0] : val
      if (typeof raw !== 'string' || !raw.trim()) continue
      const entries = perKey.get(key) ?? {}
      entries[param] = raw.trim()
      perKey.set(key, entries)
    }
    if (!perKey.size) return undefined
    const overrides = new Map<string, GrantSpec>()
    for (const [key, fieldsMap] of perKey) {
      const baseGrant = byKey.get(key)
      if (!baseGrant) continue
      const res = compiled[baseGrant.resource]
      const nextParams = { ...baseGrant.params }
      for (const [param, raw] of Object.entries(fieldsMap)) {
        const spec = res?.params[param]
        if (!spec) throw new HTTPException(400, { message: `Unknown parameter "${param}" for "${baseGrant.resource}"` })
        try {
          nextParams[param] = validateParam(spec, parseNarrowValue(spec.type, raw))
        } catch (err) {
          throw new HTTPException(400, { message: (err as Error).message })
        }
      }
      overrides.set(key, { ...baseGrant, params: nextParams })
    }
    return overrides.size ? overrides : undefined
  }
  admin.post('/requests/:id/approve', async (c) => {
    const form = await fields(c)
    const { duration, items, shown } = decisionSchema.parse(form)
    const overrides = parseNarrowOverrides(form, c.req.param('id'), items)
    await decide(c.req.param('id'), items, shown, duration, overrides)
    return redirect(c)
  })
  admin.post('/requests/:id/deny', async (c) => {
    const { shown } = decisionSchema.pick({ shown: true }).parse(await fields(c))
    await decide(c.req.param('id'), [], shown)
    return redirect(c)
  })
  core.jump.routes(admin, fields, core.engine.reconcile)
  core.browser.routes(admin, fields)
  for (const kind of Object.values(core.kinds)) kind.adminRoutes?.(admin, core.kindEnv)
  admin.all('*', (c) => c.json({ error: 'admin_route_not_found' }, 404))
  return admin
}
