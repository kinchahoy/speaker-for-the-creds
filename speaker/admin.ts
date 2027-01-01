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
  hash,
  same,
} from './core.ts'
import { formatScopeLabel } from './grants.ts'
import { mountOAuthCallback } from './kinds/http-auth/oauth2.ts'
import type { GrantInput } from './kinds/types.ts'
import { WrongPassword } from './store.ts'
import {
  agents,
  browserPage,
  chipLabel,
  icons,
  layout,
  log,
  logList,
  setPasswordPage,
  setup,
  signInPage,
} from './ui.ts'

const textLines = (text = '') =>
  text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)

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
  const herdrSaved = () => (core.vault.state === 'unlocked' ? core.vault.store.vault.herdr : undefined)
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
  const requestedCard = (c: Context) =>
    z
      .string()
      .regex(/^[0-9a-f]{32}$/)
      .safeParse(c.req.query('request')).data
  const authPage = (c: Context, error?: string, status: 200 | 400 | 401 = 200) => {
    // Plain HTTP from another machine sends the password in clear. A page opened at localhost stays on this machine
    // even when speaker's container sees Docker's gateway as the source (a warning only; nothing is enforced here).
    const exposed =
      !core.baseOf(c).startsWith('https:') &&
      !/^(127\.|::1$)/.test(core.sourceOf(c)) &&
      !/^(localhost|127\.[\d.]+|\[::1\])$/.test(new URL(core.baseOf(c)).hostname)
    const moved = core.baseOf(c) === publicOrigin ? undefined : core.config.PUBLIC_URL
    const request = requestedCard(c)
    const page = core.vault.state === 'unset' ? setPasswordPage : signInPage
    return c.html(page(c.get('secureHeadersNonce'), exposed, moved, error, request), status)
  }
  const startSession = (c: Context) => {
    setCookie(c, sessionCookie, newSession(), {
      httpOnly: true,
      sameSite: 'Strict',
      secure: core.baseOf(c).startsWith('https:'),
      path: '/admin',
      maxAge: sessionLife / 1000,
    })
    const request = requestedCard(c)
    return c.redirect(request ? `/admin#request-${request}` : '/admin', 303)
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
  const apiError = (c: Context, status: 401 | 403 | 404 | 409, message: string) =>
    agentError(
      c,
      status,
      status === 401 || status === 403 ? 'denied' : status === 404 ? 'not_found' : 'conflict',
      message,
    )
  admin.post('/api/signin', signInLimit, async (c) => {
    if (core.vault.state === 'unset') return apiError(c, 409, 'Set the owner password at /admin first')
    const { password, remember } = passwordBody.extend({ remember: z.boolean().optional() }).parse(await c.req.json())
    if (!(await signIn(c, password))) return apiError(c, 401, 'Wrong password')
    const level = herdrSaved()
    const persistent = remember && level?.level === 'decide'
    const token = persistent ? core.rid() + core.rid() : newSession()
    if (!persistent) apiTokens.add(token)
    if (!remember || !level) return c.json({ token, publicUrl: core.config.PUBLIC_URL })
    // Setup lets Herdr remember: long-lived tokens whose hashes are kept in the store. A new sign-in replaces the old ones.
    const viewToken = core.rid() + core.rid()
    level.view = hash(viewToken)
    if (persistent) level.decide = hash(token)
    await core.unlocked().save()
    core.audit('herdr_tokens_issued', { level: level.level, source: core.sourceOf(c) })
    return c.json({ token, viewToken, level: level.level, publicUrl: core.config.PUBLIC_URL })
  })
  // Remembered tokens: a view token reads only these three routes; a decide token does everything a session token does.
  const viewRoutes = new Set(['/admin/api/events', '/admin/api/pending', '/admin/api/active'])
  admin.use('/api/*', async (c, next) => {
    const token = c.req.header('authorization')?.match(/^Bearer (\S+)$/)?.[1]
    if (current(token) && apiTokens.has(token as string)) return await next()
    const saved = herdrSaved()
    const digest = token && hash(token)
    if (saved && digest) {
      if (saved.decide && same(saved.decide, digest)) return await next()
      if (saved.view && same(saved.view, digest)) {
        if (c.req.method === 'GET' && viewRoutes.has(c.req.path)) return await next()
        core.audit('herdr_view_token_refused', { path: c.req.path, source: core.sourceOf(c) })
        return apiError(c, 403, 'The view token cannot do this; sign in with the password')
      }
    }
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
        items: card.items.map((item) => ({ ...item, label: chipLabel(item.grant) })),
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
          item: g.key,
          grant: g.grant,
          label: chipLabel(g.grant),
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
  ) => core.engine.decide(id, items, shown, duration)
  admin.post('/api/requests/:id/approve', async (c) => {
    const { duration, shown } = decisionSchema.pick({ duration: true, shown: true }).parse(await c.req.json())
    await decide(c.req.param('id'), shown, shown, duration)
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
  mountOAuthCallback(admin, core.kindEnv, (session) => current(session) && !apiTokens.has(session))
  admin.use('*', async (c, next) => {
    if (signedIn(c)) return await next()
    if (c.req.method !== 'GET') return c.text('Sign in at /admin', 401)
    return c.req.path === '/admin' ? authPage(c) : c.redirect('/admin', 303)
  })
  const callEvents = new Set(['proxy', 'ssh_command', 'ssh_file', 'ssh_session', 'browser_command', 'secret_released'])
  const decisionEvents = new Set(['request_decided'])
  admin.get('/log', async (c) => {
    const query = c.req.query()
    const { grant, agent, resource, service, target, share, type } = query
    const resFilter = resource ?? service
    const text = query.q?.trim().toLowerCase()
    const base = (await core.readLog()).filter(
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
    const matches = base.filter(
      (e) =>
        !type ||
        (type === 'decisions'
          ? decisionEvents.has(e.event)
          : type === 'calls'
            ? callEvents.has(e.event)
            : e.event === type),
    )
    const now = core.view(),
      ssh = core.jump.setup()
    const ids = (record: object) => Object.keys(record).map((id): [string, string] => [id, id])
    const choices: Record<string, [string, string][]> = {
      agent: now.agents.map((a) => [a.id, a.title ? `${a.label} · ${a.title}` : a.label]),
      grant: now.grants.map((g) => [g.id, `${g.label} · ${g.item}`]),
      resource: ids(core.resources()),
      target: ids(ssh.targets),
      share: ids(ssh.shares),
    }
    const entries = matches.slice(0, 500)
    if (c.req.header('hx-target') === 'log-list') return c.html(logList(entries, matches.length, query, choices, true))
    return c.html(
      layout(
        c.get('secureHeadersNonce'),
        'log',
        log(entries, matches.length, query, choices),
        core.engine.cards().length,
      ),
    )
  })
  const panel = (view: View) => agents(view, core.groups, core.hostLink.online(), core.compiledResources())
  admin.get('/', (c) => {
    const view = core.view()
    return c.html(layout(c.get('secureHeadersNonce'), 'agents', panel(view), view.cards.length))
  })
  admin.get('/setup', (c) => {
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
      push: core.ownerConfig.features.push,
      autoUnlock: core.config.UNLOCK_KEY_FILE,
      herdr: (herdrSaved()?.level ?? 'off') as 'off' | 'view' | 'decide',
      hosts: core.view().hosts.filter((h) => h.grant),
      connected: core.hostLink.online(),
      error: c.req.query('error'),
    }
    return c.html(layout(c.get('secureHeadersNonce'), 'setup', setup(data), core.engine.cards().length))
  })
  admin.get('/events', events)
  admin.get('/panel/agents', (c) => c.html(panel(core.view())))
  const save = (back: string, fn: (c: Context) => Promise<Response | void>) => async (c: Context) => {
    try {
      return (await fn(c)) ?? c.redirect(`/admin/setup#${back}`, 303)
    } catch (err) {
      const msg =
        err instanceof z.ZodError
          ? (err.issues[0]?.message ?? err.message)
          : err instanceof HTTPException && [400, 409, 502].includes(err.status)
            ? err.message
            : undefined
      if (!msg) throw err
      return c.redirect(`/admin/setup?error=${encodeURIComponent(msg)}#${back}`, 303)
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
    save('setup-resources', async (c) => {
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
        if (typeof raw !== 'string') continue
        const value = cfg.kind === 'browser' && k === 'secret.password' ? raw : raw.trim()
        if (value) patch[k.slice('secret.'.length)] = value
      }
      const saved = core.secretsOf(credId)
      if (
        cfg.kind === 'browser' &&
        saved.browserUrl !== cfg.startUrl &&
        (saved.browserUrl || Object.keys(patch).length) &&
        !(patch.username && patch.password)
      )
        throw new HTTPException(400, {
          message: 'Enter both login fields for this URL, or leave both blank on a new site for manual sign-in.',
        })
      const secretsPatch = Object.keys(patch).length ? { ...saved, ...patch } : undefined
      await asBadRequest(() => core.saveResource(id, cfg, secretsPatch))
    }),
  )
  admin.post(
    '/resources/delete',
    save('setup-resources', async (c) => {
      const id = idSchema.parse((await fields(c)).id)
      await asBadRequest(() => core.deleteResource(id))
    }),
  )
  admin.get('/browser/:site', (c) => {
    const site = c.req.param('site')
    const session = core.browser.view(site)
    if (!session) return c.redirect('/admin/setup#setup-resources', 303)
    const grants = core.view().grants.filter((g) => g.kind === 'browser' && g.grant.resource === site)
    return c.html(browserPage(c.get('secureHeadersNonce'), site, session, grants))
  })
  const herdrRevoke = (why: string) => {
    const saved = herdrSaved()
    if (saved) {
      delete saved.view
      delete saved.decide
    }
    core.audit('herdr_tokens_revoked', { why })
  }
  admin.post(
    '/herdr',
    save('setup-password', async (c) => {
      const { level } = z.object({ level: z.enum(['off', 'view', 'decide']) }).parse(await fields(c))
      const store = core.unlocked()
      const before = store.vault.herdr?.level
      if (level === 'off') delete store.vault.herdr
      else store.vault.herdr = { ...store.vault.herdr, level }
      if (level !== 'decide') delete store.vault.herdr?.decide
      if (level === 'off') core.audit('herdr_tokens_revoked', { why: 'turned off' })
      else if (before === 'decide' && level === 'view') core.audit('herdr_tokens_revoked', { why: 'lowered to view' })
      await store.save()
    }),
  )
  admin.post(
    '/herdr/signout',
    save('setup-password', async () => {
      herdrRevoke('signed out in Setup')
      await core.unlocked().save()
    }),
  )
  admin.post(
    '/password',
    save('setup-password', async (c) => {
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
      herdrRevoke('password changed')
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
    save('groups', async (c) => {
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
    return c.redirect('/admin/setup#groups', 303)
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
    if (c.req.header('referer')?.includes('/admin/setup')) return c.redirect('/admin/setup#hosts', 303)
    return redirect(c)
  })
  admin.post('/agents/:id/revoke', (c) => {
    core.endAgent(c.req.param('id'))
    return redirect(c)
  })
  admin.post('/requests/:id/approve', async (c) => {
    const form = await fields(c)
    const { duration, items, shown } = decisionSchema.parse(form)
    try {
      await decide(c.req.param('id'), items, shown, duration)
    } catch (error) {
      if (error instanceof HTTPException && error.status === 502) return c.text(error.message, 502)
      throw error
    }
    return redirect(c)
  })
  admin.post('/requests/:id/deny', async (c) => {
    const { shown } = decisionSchema.pick({ shown: true }).parse(await fields(c))
    await decide(c.req.param('id'), [], shown)
    return redirect(c)
  })
  for (const feature of core.features) feature.adminRoutes?.(admin, fields)
  for (const kind of Object.values(core.kinds)) kind.adminRoutes?.(admin, core.kindEnv)
  admin.all('*', (c) => c.json({ error: 'admin_route_not_found' }, 404))
  return admin
}
