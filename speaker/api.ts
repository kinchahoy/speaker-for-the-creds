import { randomBytes } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import { upgradeWebSocket } from '@hono/node-server'
import type { Context, Hono, MiddlewareHandler } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { etag } from 'hono/etag'
import { HTTPException } from 'hono/http-exception'
import { proxy } from 'hono/proxy'
import { rateLimiter } from 'hono-rate-limiter'
import { z } from 'zod'
import {
  type Agent,
  agentError,
  type Core,
  demoSecret,
  type Env,
  enrollSchema,
  type Host,
  hash,
  hostSchema,
  hostAgentSchema,
  titleSchema,
  idSchema,
  invalid,
  noCounts,
  requestSchema,
  same,
} from './core.ts'
import { browserCommandSchema, browserUsage, parseJson } from './browser.ts'
import { catalogView, offerText, visibleServices } from './catalog.ts'
import { frontPage } from './ui.ts'
import { say } from './messages.ts'
import type { Approval, Request } from './engine.ts'
import { type ErrorFields, failing, itemForms, kindOf, parseItem, type Scope } from './items.ts'

export type SpeakerApi = ReturnType<typeof agentApi>

export function agentApi(app: Hono<Env>, core: Core, admin: Hono) {
  // When this speaker started: a restart forgets every agent and grant, so errors and the health check say when.
  const startedAt = new Date().toISOString()
  // A new agent, bound to the address it enrolled from; the caller's fields never set id, status or source.
  const newAgent = (c: Context, fields: Pick<Agent, 'tokenHash' | 'label' | 'agent'> & Partial<Agent>): Agent => ({
    id: core.rid(),
    status: 'enrolled',
    source: core.sourceOf(c),
    createdAt: Date.now(),
    lastSeen: Date.now(),
    uses: 0,
    lastUsedAt: null,
    counts: noCounts(),
    ...fields,
  })
  // The name an agent gave itself for its task (Speaker-Agent: <name>-<nonce>): shown on cards and in the log so the
  // owner can tell callers apart. Self-reported, so it only labels; grants follow the token.
  const selfName = (c: Context) => {
    const name = c.req.header('speaker-agent')?.trim()
    return name && /^[\w .:@-]{1,60}$/.test(name) ? name : undefined
  }
  const tellUser = (c: Context, anchor: string) => say('approve', { base: core.baseOf(c), anchor })
  const withAddress = (c: Context, text: string) => text.replaceAll('$SPEAKER_URL', core.baseOf(c))
  const unauthorized = (
    c: Context,
    error: 'enroll' | 'register' | 'approval_required',
    message: string,
    fields: ErrorFields,
  ) => {
    c.header('www-authenticate', 'Bearer realm="speaker"')
    c.header('link', '</_speaker/help>; rel="help"')
    return agentError(c, 401, error, message, { ...fields, help: '/_speaker/help' })
  }
  // Until the owner has set a password and signed in (after every restart too), every agent, sandbox-host and proxy
  // call is refused: the same rule (lockNotice) gates the proxy and the certificate route.
  const locked: MiddlewareHandler<Env> = async (c, next) => {
    const notice = core.lockNotice(core.baseOf(c))
    if (notice)
      return agentError(c, 503, 'locked', notice.message, {
        next: say('locked_next'),
        tell_user: notice.tell_user,
      })
    await next()
  }
  const enrollNext = say('enroll_next')
  const revokedReply = (c: Context<Env>) =>
    agentError(c, 403, 'denied', say('revoked'), {
      next: say('revoked_next'),
    })
  // Resolves a bearer token to an approved sandbox host or an agent. Every token, host or agent, only works from the
  // address it registered or enrolled from.
  const auth: MiddlewareHandler<Env> = async (c, next) => {
    const token = /^Bearer +(\S+) *$/i.exec(c.req.header('authorization') ?? '')?.[1]
    if (!token)
      return unauthorized(c, 'enroll', say('no_token'), {
        next: say('no_token_next', { enrollNext }),
      })
    const digest = hash(token)
    const host = [...core.hosts.values()].find((item) => same(item.tokenHash, digest))
    if (host && host.source !== core.sourceOf(c))
      return unauthorized(c, 'register', say('host_moved'), {
        next: say('host_moved_next'),
      })
    if (host && core.hostGrant(host.id)) c.set('caller', { role: 'host', host })
    else if (host)
      return unauthorized(c, 'approval_required', say('host_unapproved'), {
        tell_user: tellUser(c, `host-${host.id}`),
      })
    else {
      const found = core.resolveAgent(token, core.sourceOf(c))
      if ('agent' in found) c.set('caller', { role: 'agent', agent: found.agent })
      else if (found.refused === 'revoked') return revokedReply(c)
      else
        return unauthorized(c, 'enroll', say('unknown_token', { startedAt }), {
          next: enrollNext,
          tell_user: say('restarted_tell', { startedAt }),
        })
    }
    await next()
  }
  const hostCaller = (c: Context<Env>) => {
    const caller = c.get('caller')
    if (caller.role !== 'host') throw invalid(say('need_host_token'))
    return caller.host
  }
  const agentCaller = (c: Context<Env>) => {
    const caller = c.get('caller')
    if (caller.role !== 'agent') throw invalid(say('need_agent_token'))
    return caller.agent
  }
  // Holds a call for up to `Speaker-Wait` seconds (max 120) until `settled`; without the header it answers at once.
  // Each look waits for a decision in progress, so a grant is seen only once it is in place.
  const hold = async (c: Context<Env>, settled: () => boolean) => {
    const raw = c.req.header('speaker-wait')?.trim()
    const wait = raw && /^\d+s?$/i.test(raw) ? Number.parseInt(raw, 10) : 0
    const until = Date.now() + Math.min(wait, 120) * 1000
    while (!(await core.engine.serial(settled)) && Date.now() < until && !c.req.raw.signal.aborted) await sleep(500)
  }
  const offered = (agent: Agent) =>
    Object.entries(core.groups).filter(([, group]) =>
      group.items.every((item) => core.allowedKinds(agent).includes(kindOf(item) ?? '')),
    )
  const catalogHint = say('catalog_hint')
  // Expands groups and asks each kind whether the name is real: one name the agent may not ask for fails the whole
  // call, with the names it may use (never shares or targets), before anything reaches the owner.
  function resolveItems(want: string[], agent: Agent) {
    const items = want.flatMap((item) => {
      if (kindOf(item) !== 'group') return [item]
      const group = offered(agent).find(([name]) => `group:${name}` === item)
      if (!group)
        throw invalid(
          say('not_offered', { item, what: 'Groups', names: offered(agent).map(([name]) => `group:${name}`) }),
          undefined,
          400,
          catalogHint,
        )
      return group[1].items
    })
    const kinds = core.allowedKinds(agent)
    const accepted = itemForms.filter((form) =>
      kinds.includes(/^(site|secret|ssh|folder|mcp|ext|group|browser):/.exec(form)?.[1] ?? 'service'),
    )
    for (const item of items) {
      const kind = kindOf(item) ?? ''
      if (!kinds.includes(kind)) throw invalid(say('not_available', { item }), accepted, 400, catalogHint)
      const refused = core.kinds[kind].validate(item, agent.id)
      if (refused) throw invalid(refused.message, undefined, 400, refused.next)
    }
    return [...new Set(items)]
  }
  const applying = (request: Request) =>
    core.engine
      .outcomeOf(request)
      .approved.filter((grant) => core.engine.live(grant) && core.enforcementOf(grant) !== 'enforced')
      .map((grant) => grant.item)
  const outcome = (c: Context, request: Request) => {
    const status = core.engine.statusOf(request),
      { granted, denied, expiresAt } = core.engine.outcomeOf(request)
    const retry = core.engine.retryAfter(request.subject, denied)
    const waiting = applying(request)
    return {
      id: request.id,
      status,
      granted: granted.filter((item) => !waiting.includes(item)),
      denied,
      ...(waiting.length ? { applying: waiting } : {}),
      ...(granted.length ? { expiresAt: expiresAt ? new Date(expiresAt).toISOString() : null } : {}),
      ...(retry ? { retry_after: retry } : {}),
      ...(status === 'pending'
        ? {
            next: say('pending_next'),
            tell_user: tellUser(c, `request-${request.id}`),
          }
        : status === 'expired'
          ? { next: say('expired_next') }
          : waiting.length
            ? { next: say('applying_next') }
            : {}),
    }
  }
  async function ask(c: Context<Env>, agent: Agent, input: z.infer<typeof requestSchema> & { template?: string }) {
    let items: string[]
    try {
      items = resolveItems(input.want, agent)
      if (input.sshKey) {
        agent.sshKey = input.sshKey
        core.syncJump()
      }
      if (!agent.sshKey && items.some((item) => ['ssh', 'folder'].includes(kindOf(item) ?? '')))
        throw invalid(say('need_ssh_key'), undefined, 400, say('need_ssh_key_next'))
    } catch (error) {
      // Turned away before the owner saw anything: the owner's page counts it.
      if (error instanceof HTTPException) core.tally(agent, 'refused', error.message)
      throw error
    }
    const request = core.engine.request('agent', agent.id, items, { ...input, as: selfName(c) })
    await hold(c, () => settled(request))
    return core.engine.serial(() => outcome(c, request))
  }
  // Decided, and in force on the sandbox. `mcp:` and `ext:` take effect when Pi is idle, which a held call prevents, so
  // only the others are waited for.
  const settled = (request: Request) =>
    core.engine.statusOf(request) !== 'pending' &&
    !applying(request).some((item) => !['mcp', 'ext'].includes(kindOf(item) ?? ''))
  // The one flow for a call that needs an item (Layer 2): the item's admission, then the agent's grant for any item in
  // `covers`; without one, a request for `item` (joined if already pending), held up to Speaker-Wait, then the grant
  // or what to do next. Resolves to the grant (undefined for an open item) or the refusal to answer with.
  async function gate(
    c: Context<Env>,
    agent: Agent,
    item: string,
    covers: string[],
    call: string,
    trigger: string,
  ): Promise<{ grant?: Approval; asked?: boolean } | Response> {
    const admission = core.kinds[kindOf(item) ?? ''].admission(item, agent.id)
    // `why` is the line on the owner's page; `message` is the agent's.
    const blocked = (why: string, error: 'denied' | 'approval_required', message: string, fields: ErrorFields) => {
      core.tally(agent, 'blocked', `${call}: ${why}`)
      return agentError(c, 403, error, message, { item, ...fields })
    }
    if (admission.to === 'open') return {}
    if (admission.to !== 'ask') {
      const why =
        admission.to === 'never' ? say('owner_blocks', { item }) : say('unavailable', { item, why: admission.why })
      return blocked(why, 'denied', `${why[0].toUpperCase()}${why.slice(1)}`, {})
    }
    const held = core.engine.held(agent.id, covers)
    if (held) return { grant: held }
    const until = core.engine.lockedUntil(agent.id, item)
    if (until !== undefined)
      return blocked(
        `${item} denied by the owner, locked until ${new Date(until).toISOString()}`,
        'denied',
        say('owner_denied', { item }),
        { retry_after: new Date(until).toISOString() },
      )
    const request = core.engine.request('agent', agent.id, [item], {
      reason: c.req.header('speaker-reason')?.trim().slice(0, 500) ?? '',
      duration: '2h',
      trigger,
      as: selfName(c),
    })
    await hold(c, () => core.engine.statusOf(request) !== 'pending')
    const grant = await core.engine.serial(() => core.engine.held(agent.id, covers))
    if (grant) return { grant, asked: true }
    return core.engine.statusOf(request) === 'decided'
      ? blocked(`no grant for ${item}`, 'denied', say('owner_denied', { item }), { request: request.id })
      : blocked(`no grant for ${item}`, 'approval_required', say('needs_approval', { item }), {
          request: request.id,
          next: say('needs_approval_next'),
          tell_user: tellUser(c, `request-${request.id}`),
        })
  }
  // Enrollment and registration are unauthenticated: one shared budget caps how many identities anyone can create.
  // Behind a reverse proxy every client shares one address anyway, so a per-address key would add nothing.
  const json =
    <T>(): MiddlewareHandler<Env, string, { in: { json: T } }> =>
    (_c, next) =>
      next()
  const hostBody = hostSchema.pick({ name: true, kinds: true, tokenHash: true })
  // `template`: the bottle template a sandbox host's launch request is for.
  const requestBody = requestSchema.extend({ agentId: idSchema.optional(), template: idSchema.optional() })
  const enrollmentLimit = rateLimiter<Env>({
    windowMs: 15 * 60_000,
    limit: 20,
    standardHeaders: 'draft-7',
    keyGenerator: () => 'enrollment',
    message: {
      error: 'rate_limited',
      message: say('rate_limited'),
      next: say('rate_limited_next'),
    },
  })
  const markdown = { 'content-type': 'text/markdown; charset=utf-8', 'cache-control': 'max-age=3600' }
  return (
    app
      // Speaker's own routes take small JSON; nobody gets to fill its memory, least of all before enrolling.
      .use('/_speaker/*', bodyLimit({ maxSize: 1024 * 1024 }))
      .get('/_speaker/health', (c) => c.json({ ok: true, startedAt }))
      .get('/_speaker/proxy/ca.pem', locked, async (c) =>
        c.text((await core.certificateAuthority()).cert, 200, { 'content-type': 'application/x-pem-file' }),
      )
      .use('/_speaker/help', etag())
      .get('/_speaker/help', (c) => c.text(withAddress(c, core.skill), 200, markdown))
      .get('/_speaker/enroll.sh', (c) => c.text(withAddress(c, core.enroll), 200, { 'content-type': 'text/plain' }))
      // The help itself on the front page too: agents whose fetch asks for HTML (browser-like tools) need no second call.
      .get('/', (c) =>
        c.req.header('accept')?.includes('text/html')
          ? c.html(frontPage(withAddress(c, core.skill)))
          : c.text(withAddress(c, core.skill), 200, markdown),
      )
      .post('/_speaker/agents', locked, enrollmentLimit, async (c) => {
        const { tokenHash, want, reason, duration, sshKey, ...identity } = enrollSchema.parse(await c.req.json())
        // A token enrols once (a hash alone proves nothing, and a revoked token stays dead); more access is asked for
        // with the token itself.
        if (core.agentByToken(tokenHash)) throw invalid(say('already_enrolled'))
        const source = core.sourceOf(c)
        const agent = newAgent(c, { ...identity, tokenHash })
        // Refuse unknown names before enrolling, so a bad first request leaves no token behind.
        if (want.length) resolveItems(want, agent)
        core.agents.set(agent.id, agent)
        core.audit('agent_enrolled', { agent: agent.id, source })
        const result = want.length ? await ask(c, agent, { want, reason: reason ?? '', duration, sshKey }) : undefined
        if (!result && sshKey) agent.sshKey = sshKey
        return c.json({ id: agent.id, ...(result ? { request: result } : { next: catalogHint }) }, 201)
      })
      .post('/_speaker/hosts', locked, enrollmentLimit, json<z.input<typeof hostBody>>(), async (c) => {
        const input = hostBody.parse(await c.req.json())
        const host: Host = {
          id: core.rid(),
          ...input,
          source: core.sourceOf(c),
          registeredAt: Date.now(),
        }
        core.audit('host_registered', { host: host.id, name: host.name })
        core.registerHost(host)
        return c.json(
          { id: host.id, status: 'pending' as const, proxyPort: core.config.PROXY_PORT, sshPort: core.config.SSH_PORT },
          201,
        )
      })
      .all('/_demo-upstream/*', async (c) => {
        if (c.req.header('authorization') !== `Bearer ${demoSecret}`)
          return c.json({ error: 'demo_credential_rejected' }, 401)
        const body = await c.req.text()
        return c.json({
          ok: true,
          credential: 'accepted',
          method: c.req.method,
          path: c.req.path,
          bodyBytes: Buffer.byteLength(body),
        })
      })
      .route('/admin', admin)
      .use('*', locked, auth)
      .get(
        '/_speaker/hosts/ws',
        async (c, next) => {
          hostCaller(c)
          await next()
        },
        upgradeWebSocket((c) => {
          const id = hostCaller(c).id
          return {
            onOpen: (_event, ws) => {
              core.connections.get(id)?.ws.close(1000, 'replaced')
              core.connections.set(id, { ws, applied: new Set() })
              ws.send(JSON.stringify(core.snapshot(id)))
            },
            onMessage: (event, ws) => {
              const connection = core.connections.get(id)
              if (connection?.ws !== ws) return
              const message = z
                .object({
                  type: z.literal('state'),
                  catalog: z.object({
                    mcps: z.array(z.object({ id: idSchema, label: z.string(), tools: z.array(z.string()) })),
                    extensions: z.array(
                      z.object({
                        id: idSchema,
                        label: z.string(),
                        description: z.string(),
                        tools: z.array(z.string()),
                        sites: z.array(
                          z.string().refine((host) => kindOf(`site:${host}`) === 'site', 'Not a site name'),
                        ),
                      }),
                    ),
                  }),
                  applied: z.array(z.string()),
                  titles: z.record(z.string(), titleSchema),
                })
                .parse(JSON.parse(String(event.data)))
              if (JSON.stringify(connection.catalog) !== JSON.stringify(message.catalog)) {
                connection.catalog = message.catalog
                core.audit('host_catalog', {
                  host: id,
                  mcps: message.catalog.mcps.length,
                  extensions: message.catalog.extensions.length,
                })
                core.engine.reconcile()
              }
              connection.applied = new Set(message.applied)
              core.setTitles(id, message.titles)
            },
            onClose: (_event, ws) => {
              if (core.connections.get(id)?.ws === ws) core.connections.delete(id)
            },
          }
        }),
      )
      .get('/_speaker/hosts/self', (c) => {
        const caller = c.get('caller')
        if (caller.role !== 'host') return agentError(c, 403, 'denied', say('host_route'))
        return c.json({ id: caller.host.id, name: caller.host.name, status: 'approved' as const })
      })
      .post('/_speaker/hosts/agents', json<z.input<typeof hostAgentSchema>>(), async (c) => {
        const host = hostCaller(c)
        const identity = hostAgentSchema.parse(await c.req.json())
        const token = randomBytes(32).toString('base64url')
        const agent = newAgent(c, { ...identity, tokenHash: hash(token), host: host.id })
        core.agents.set(agent.id, agent)
        core.audit('agent_created', {
          agent: agent.id,
          host: host.id,
          ...(agent.launched?.length ? { launched: agent.launched } : {}),
        })
        return c.json({ id: agent.id, token }, 201)
      })
      .delete('/_speaker/hosts/agents/:id', (c) => {
        const id = c.req.param('id')
        if (core.agentById(id)?.host !== hostCaller(c).id) throw invalid(say('agent_not_found'), undefined, 404)
        core.endAgent(id)
        return c.json({ ok: true })
      })
      .get('/_speaker/catalog', (c) => {
        const view = catalogView(core, c, agentCaller(c), offered(agentCaller(c)), (request) => outcome(c, request))
        return c.req.query('format') === 'text' ? c.text(offerText(view, core.baseOf(c))) : c.json(view)
      })
      .post('/_speaker/requests', json<z.input<typeof requestBody>>(), async (c) => {
        const caller = c.get('caller')
        const input = requestBody.parse(await c.req.json())
        let agent: Agent | undefined
        if (caller.role === 'host') {
          agent = input.agentId ? core.agentById(input.agentId) : undefined
          if (agent?.host !== caller.host.id) throw invalid(say('agent_not_found'), undefined, 404)
        } else {
          if (input.agentId && input.agentId !== caller.agent.id) throw invalid(say('only_itself'))
          if (input.template) throw invalid(say('host_template'))
          agent = caller.agent
        }
        const result = await ask(c, agent, input)
        return c.json(result, result.status === 'pending' ? 202 : 200)
      })
      // One request's outcome by id, held like POST with `Speaker-Wait`. Watching an open request this way never files a
      // new one, even after it was decided.
      .get('/_speaker/requests/:id', async (c) => {
        const caller = c.get('caller')
        const request = core.engine.requests.get(c.req.param('id'))
        const mine =
          request !== undefined &&
          (caller.role === 'host'
            ? core.agentById(request.subject)?.host === caller.host.id
            : request.subject === caller.agent.id)
        if (!request || !mine) throw invalid(say('no_request'), undefined, 404, say('no_request_next'))
        await hold(c, () => settled(request))
        const result = outcome(c, request)
        return c.json(result, result.status === 'pending' ? 202 : 200)
      })
      .get('/_speaker/help/:name', (c) => {
        const agent = agentCaller(c)
        const name = c.req.param('name')
        if (!Object.hasOwn(core.services, name)) throw invalid(say('unknown_service'), undefined, 404)
        const service = core.services[name]
        const access = (write: boolean) => {
          const rule = write ? service.write : service.read
          const grant = core.coverFor(agent.id, name, write)
          return say('access', { rule, grant, item: `${name}.${write ? 'full' : 'read'}` })
        }
        // A sandboxed agent (bottle) calls with its host's command and asks with its host's tool, so it gets neither line.
        const direct = !agent.host
        const text = `${say('service_help', {
          name,
          direct,
          readPaths: service.readPaths?.join(', '),
          read: access(false),
          write: access(true),
          mcp: service.mcp,
          notes: service.notes?.trim(),
        })}\n`
        return c.text(direct ? withAddress(c, text) : text, 200, { 'content-type': 'text/markdown; charset=utf-8' })
      })
      // A released secret: the owner approved `secret:NAME`, so the agent reads the value itself. Any other name is the same
      // 404 as an unknown route, so an agent learns nothing beyond the catalog.
      .get('/_speaker/secrets/:name', (c) => {
        const agent = agentCaller(c),
          name = c.req.param('name'),
          owned = Object.hasOwn(core.ownerSecrets(), name) ? core.ownerSecrets()[name] : undefined
        if (!owned?.release) return agentError(c, 404, 'not_found', say('unknown_route'), { next: say('secrets_next') })
        const grant = core.engine.held(agent.id, [`secret:${name}`])
        if (!grant) return agentError(c, 403, 'denied', say('secret_not_granted', { name }), { next: catalogHint })
        core.useOf(grant)
        core.useOf(agent)
        core.audit('secret_released', { agent: agent.id, as: selfName(c), secret: name })
        return c.text(owned.value, 200, { 'cache-control': 'no-store' })
      })
      // A logged-in browser site: an allowlisted command, gated like a service call (ask on use). Never the arguments in
      // the log: fill and type may carry what the agent writes into the page.
      .post('/_speaker/browser/:site', async (c) => {
        const agent = agentCaller(c),
          site = c.req.param('site')
        if (!Object.hasOwn(core.ownerConfig.browsers, site))
          return agentError(c, 404, 'not_found', say('no_browser_site', { site }), { next: catalogHint })
        const { args } = browserCommandSchema.parse(await c.req.json())
        const wrong = core.browser.check(site, args)
        if (wrong)
          throw invalid(
            wrong,
            browserUsage,
            400,
            ['click', 'fill', 'type'].includes(args[0]) ? say('browser_refs_next') : undefined,
          )
        const item = `browser:${site}`
        const gated = await gate(c, agent, item, [item], `browser ${site}`, `browser ${site} ${args[0]}`)
        if (gated instanceof Response) return gated
        if (!core.browser.ready)
          return agentError(c, 503, 'upstream_unavailable', say('browser_not_set_up'), {
            tell_user: say('browser_not_set_up_tell'),
          })
        if (!core.browser.live(site))
          return agentError(c, 409, 'conflict', say('browser_closed', { site }), {
            next: say('browser_closed_next'),
            tell_user: say('browser_closed_tell', { site, base: core.baseOf(c) }),
          })
        const result = await core.browser.run(['--session', site, ...args], args[0] === 'screenshot')
        core.browser.touch(site)
        if (gated.grant) core.useOf(gated.grant)
        core.useOf(agent)
        core.audit('browser_command', { agent: agent.id, as: selfName(c), site, command: args[0], ok: result.ok })
        if (!result.ok) return agentError(c, 422, 'invalid', String(result.error), { next: say('browser_failed_next') })
        if (result.png) return c.body(Buffer.from(result.png, 'base64'), 200, { 'content-type': 'image/png' })
        const data = result.data ?? {}
        const text = [data.snapshot, data.text, data.url, data.title].find((value) => typeof value === 'string')
        return c.text(text ?? say('browser_ok', { command: args[0] }))
      })
      .all('/_speaker/*', (c) =>
        agentError(c, 404, 'not_found', say('unknown_route'), { next: say('unknown_route_next') }),
      )
      .all('*', async (c) => {
        const incoming = new URL(c.req.url),
          [serviceId, ...parts] = incoming.pathname.slice(1).split('/')
        if (!Object.hasOwn(core.services, serviceId)) {
          // Only names this agent's own catalog shows.
          const caller = agentCaller(c),
            seen = visibleServices(core, caller).map(([id]) => id),
            held = seen.filter((id) => core.coverFor(caller.id, id, false)),
            typed = serviceId.toLowerCase(),
            near =
              typed && seen.find((id) => [id, id.split(':')[0]].some((n) => n.includes(typed) || typed.includes(n)))
          return agentError(c, 404, 'not_found', say('no_such_service', { serviceId, near }), {
            next: say('no_such_service_next', { held }),
          })
        }
        const service = core.services[serviceId],
          agent = agentCaller(c),
          method = c.req.method,
          path = `/${parts.join('/')}`
        let body: ReadableStream<Uint8Array> | ArrayBuffer | string | null = ['GET', 'HEAD'].includes(method)
          ? null
          : c.req.raw.body
        const trimmed = (p: string) => p.replace(/\/+$/, '')
        const readPost = method === 'POST' && service.readPaths?.some((p) => trimmed(p) === trimmed(path))
        let write = !['GET', 'HEAD', 'OPTIONS'].includes(method) && !readPost
        let detail = ''
        if (service.mcp && method === 'DELETE') write = false
        if (service.mcp && method === 'POST') {
          if (Number(c.req.header('content-length') ?? 0) > 1_048_576)
            return agentError(c, 413, 'invalid', say('mcp_too_large'), { next: say('mcp_too_large_next') })
          const text = await c.req.text()
          if (Buffer.byteLength(text) > 1_048_576)
            return agentError(c, 413, 'invalid', say('mcp_too_large'), { next: say('mcp_too_large_next') })
          body = text
          ;({ write, detail } = await core.mcpAccess(serviceId, text))
        }
        const item = `${serviceId}.${write ? 'full' : 'read'}`
        const secret = core.credentialOf(serviceId)
        if (secret === undefined)
          return agentError(c, 503, 'no_key', say('no_key', { serviceId }), {
            tell_user: say('no_key_tell', { serviceId, base: core.baseOf(c) }),
          })
        const covers = write ? [item] : [`${serviceId}.full`, item]
        // Scoped grants on this service count only when the agent holds no unscoped one: the call must satisfy one of them.
        const scoped =
          core.engine.held(agent.id, covers) || (!write && service.read === 'open')
            ? []
            : core.engine
                .grants(agent.id)
                .filter(({ item }) => covers.includes(parseItem(item).base) && parseItem(item).conditions !== undefined)
        let inScope: Approval | undefined
        if (scoped.length) {
          const scopes = scoped.map(({ item }) => core.scopeOf(item) as Scope)
          const needsBody = scopes.some(({ fields }) => fields.some(({ src }) => src === 'body'))
          // An encoded body cannot be checked, and most upstreams read `identity` (or an unknown value) as plain.
          if (needsBody && c.req.header('content-encoding'))
            return agentError(
              c,
              403,
              'denied',
              say('outside_scope', { item: scoped[0].item, why: say('encoded_body') }),
              {
                item,
                next: say('encoded_body_next'),
              },
            )
          if (needsBody && typeof body !== 'string' && !['GET', 'HEAD'].includes(method))
            body = await c.req.arrayBuffer()
          const text =
            typeof body === 'string' ? body : body instanceof ArrayBuffer ? new TextDecoder().decode(body) : undefined
          const query: Record<string, string> = {}
          for (const [key, value] of incoming.searchParams) query[key] ??= value
          const failures = scopes.map((scope, i) =>
            failing(scope, {
              method,
              path,
              query,
              uses: scoped[i].uses,
              mcp: service.mcp && method === 'POST',
              body: text === undefined ? undefined : { json: parseJson(text) },
            }),
          )
          inScope = scoped[failures.indexOf(undefined)]
          if (!inScope)
            return agentError(c, 403, 'denied', say('outside_scope', { item: scoped[0].item, why: failures[0] }), {
              item,
              next: say('outside_scope_next'),
            })
        }
        const gated = inScope
          ? { grant: inScope }
          : await gate(
              c,
              agent,
              item,
              covers,
              `${method} ${serviceId}`,
              `${method} ${detail ? `${path} · ${detail}` : path}`,
            )
        if (gated instanceof Response) return gated
        const { grant, asked } = gated
        const target = core.upstreamUrl(service, secret, parts, incoming.search)
        if (!target) return c.json({ error: 'invalid', message: say('bad_service_url') }, 400)
        if (grant) core.useOf(grant)
        core.useOf(agent)
        const headers = new Headers(c.req.raw.headers)
        const connectionHeaders = (headers.get('connection') ?? '')
          .split(',')
          .map((header) => header.trim())
          .filter(Boolean)
        for (const name of [...headers.keys()])
          if (
            /^(authorization|cookie|host|content-length|x-forwarded-.*|x-auth-request-.*|x-speaker-.*|speaker-.*|x-http-method-override|x-http-method|x-method-override|connection|keep-alive|proxy-authenticate|proxy-authorization|te|trailer|transfer-encoding|upgrade)$/i.test(
              name,
            ) ||
            connectionHeaders.includes(name)
          )
            headers.delete(name)
        core.applyCredential(service, secret, headers)
        const start = Date.now()
        // The network error's code (ENOTFOUND, ECONNREFUSED, a TLS or timeout code), never its message, which names the host.
        let failure: string | undefined
        const upstream = await proxy(target, {
          raw: c.req.raw,
          strictConnectionProcessing: true,
          method,
          headers,
          body,
          redirect: 'manual',
          signal: c.req.raw.signal,
        } as RequestInit).catch((error: Error) => {
          if (error instanceof HTTPException) throw error
          core.audit('upstream_failed', { service: serviceId, error: String(error), cause: String(error.cause ?? '') })
          failure = (error.cause as { code?: unknown } | undefined)?.code?.toString() ?? error.name
          return undefined
        })
        core.audit('proxy', {
          agent: agent.id,
          as: selfName(c),
          service: serviceId,
          method,
          path,
          ...(detail ? { mcp: detail } : {}),
          status: upstream?.status ?? 502,
          latencyMs: Date.now() - start,
          grant: grant?.id ?? null,
          rule: service[write ? 'write' : 'read'],
        })
        if (!upstream)
          return agentError(c, 502, 'upstream_unavailable', say('upstream_down', { serviceId, failure }), {
            next: say('upstream_down_next'),
          })
        const location = upstream.headers.get('location')
        if (service.auth.type === 'path' && location?.includes(secret))
          upstream.headers.set('location', location.replaceAll(secret, '<redacted>'))
        // Tells the agent this answer is the service's own (a 404 here is a wrong path, not a refusal), and that the call
        // it held with Speaker-Wait was granted.
        upstream.headers.set('speaker-upstream', serviceId)
        if (asked && grant) upstream.headers.set('speaker-granted', grant.item)
        // Where the call really went, and the owner's notes for the service, only when the upstream answers an error.
        if (upstream.status >= 400) {
          upstream.headers.set(
            'speaker-upstream-path',
            target.pathname.replaceAll(encodeURIComponent(secret), '<secret>'),
          )
          if (service.notes)
            upstream.headers.set(
              'speaker-note',
              service.notes
                .replace(/\s+/g, ' ')
                .replace(/[^\x20-\x7e]/g, '?')
                .trim()
                .slice(0, 500),
            )
        }
        return upstream
      })
  )
}
