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
import { browserCommandSchema, browserUsage, parseJson } from './browser.ts'
import { catalogView, offerText, visibleHttpResources } from './catalog.ts'
import {
  type Agent,
  agentError,
  type Core,
  enrollSchema,
  type Env,
  type Host,
  hash,
  hostAgentSchema,
  hostSchema,
  idSchema,
  invalid,
  noCounts,
  requestSchema,
  same,
  titleSchema,
  demoSecret,
} from './core.ts'
import type { Approval, Request } from './engine.ts'
import { canonicalGrantKey, type ErrorFields, grantCovers, grantInputSchema, hostPatternSchema } from './grants.ts'
import { type HttpConfig, httpNeedsBody, matchHttpCall, type MatchResult } from './kinds/http.ts'
import type { CompiledResource, GrantInput, GrantSpec, ResolvedAuth } from './kinds/types.ts'
import { say } from './messages.ts'
import { hopAndOverrideHeaders } from './proxy.ts'
import { frontPage } from './ui.ts'

export type SpeakerApi = ReturnType<typeof agentApi>

export function agentApi(app: Hono<Env>, core: Core, admin: Hono) {
  const startedAt = new Date().toISOString()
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
  const selfName = (c: Context) => {
    const name = c.req.header('speaker-agent')?.trim()
    return name && /^[\w .:@-]{1,60}$/.test(name) ? name : undefined
  }
  const tellUser = (c: Context, anchor: string) => say('approve', { base: core.baseOf(c), anchor })
  const withAddress = (c: Context, text: string) => {
    const base = core.baseOf(c)
    return text
      .replaceAll('$SPEAKER_URL', base)
      .replaceAll('$SPEAKER_PROXY_DEFAULT', `${new URL(base).hostname}:${core.config.PROXY_PORT}`)
  }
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
  const catalogHint = say('catalog_hint')
  const revokedReply = (c: Context<Env>) => agentError(c, 403, 'denied', say('revoked'), { next: say('revoked_next') })

  const auth: MiddlewareHandler<Env> = async (c, next) => {
    const token = /^Bearer +(\S+) *$/i.exec(c.req.header('authorization') ?? '')?.[1]
    if (!token) return unauthorized(c, 'enroll', say('no_token'), { next: say('no_token_next', { enrollNext }) })
    const digest = hash(token)
    const host = [...core.hosts.values()].find((item) => same(item.tokenHash, digest))
    if (host && host.source !== core.sourceOf(c))
      return unauthorized(c, 'register', say('host_moved'), { next: say('host_moved_next') })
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

  const hold = async (c: Context<Env>, settled: () => boolean) => {
    const raw = c.req.header('speaker-wait')?.trim()
    const wait = raw && /^\d+s?$/i.test(raw) ? Number.parseInt(raw, 10) : 0
    const until = Date.now() + Math.min(wait, 120) * 1000
    while (!(await core.engine.serial(settled)) && Date.now() < until && !c.req.raw.signal.aborted) await sleep(500)
  }

  function resolveGrants(want: GrantInput[], agent: Agent): GrantSpec[] {
    let parsed: GrantSpec[]
    try {
      parsed = core.parseWants(want)
    } catch (error) {
      throw invalid((error as Error).message, undefined, 400, catalogHint)
    }
    const allowed = new Set(core.allowedKinds(agent))
    const compiledMap = core.compiledResources()
    const deduped = new Map<string, GrantSpec>()
    for (const grant of parsed) {
      const compiled = compiledMap[grant.resource]
      if (!compiled) throw invalid(`Unknown resource "${grant.resource}"`, undefined, 400, catalogHint)
      const key = canonicalGrantKey(grant, compiled.params)
      if (!allowed.has(compiled.kind)) throw invalid(say('not_available', { item: key }), undefined, 400, catalogHint)
      const refused = compiled.validateRequest?.(grant, agent, core.kindEnv)
      if (refused) throw invalid(refused.message, undefined, 400, refused.next)
      deduped.set(key, grant)
    }
    return [...deduped.values()]
  }

  const applying = (request: Request) =>
    core.engine
      .outcomeOf(request)
      .approved.filter((grant) => core.engine.live(grant) && core.enforcementOf(grant) !== 'enforced')
  const outcome = (c: Context, request: Request) => {
    const status = core.engine.statusOf(request),
      { granted, denied, expiresAt } = core.engine.outcomeOf(request)
    const retry = core.engine.retryAfter(request.subject, denied)
    const waiting = applying(request).map((grant) => grant.item)
    return {
      id: request.id,
      status,
      granted: granted.filter((item) => !waiting.includes(item)),
      denied,
      ...(waiting.length ? { applying: waiting } : {}),
      ...(granted.length ? { expiresAt: expiresAt ? new Date(expiresAt).toISOString() : null } : {}),
      ...(retry ? { retry_after: retry } : {}),
      ...(status === 'pending'
        ? { next: say('pending_next'), tell_user: tellUser(c, `request-${request.id}`) }
        : status === 'expired'
          ? { next: say('expired_next') }
          : waiting.length
            ? { next: say('applying_next') }
            : {}),
    }
  }
  const settled = (request: Request) =>
    core.engine.statusOf(request) !== 'pending' &&
    !applying(request).some((grant) => !['mcp', 'ext'].includes(grant.kind))

  async function ask(c: Context<Env>, agent: Agent, input: z.infer<typeof requestSchema> & { template?: string }) {
    let grants: GrantSpec[]
    try {
      if (input.sshKey) {
        agent.sshKey = input.sshKey
        core.syncJump()
      }
      grants = resolveGrants(input.want, agent)
    } catch (error) {
      if (error instanceof HTTPException) core.tally(agent, 'refused', error.message)
      throw error
    }
    const request = core.engine.request('agent', agent.id, grants, {
      reason: input.reason,
      duration: input.duration,
      template: input.template,
      as: selfName(c),
    })
    await hold(c, () => settled(request))
    return core.engine.serial(() => outcome(c, request))
  }

  async function requestInline(
    c: Context<Env>,
    agent: Agent,
    wantSpec: GrantSpec,
    compiled: CompiledResource,
    call: string,
    trigger: string,
  ): Promise<{ grant: Approval; asked: true } | Response> {
    const key = canonicalGrantKey(wantSpec, compiled.params)
    const blocked = (why: string, error: 'denied' | 'approval_required', message: string, fields: ErrorFields) => {
      core.tally(agent, 'blocked', `${call}: ${why}`)
      return agentError(c, 403, error, message, { item: key, ...fields })
    }
    const admission = compiled.admission(wantSpec.action, core.kindEnv)
    if (admission.to === 'never') {
      const why = say('owner_blocks', { item: key })
      return blocked(why, 'denied', `${why[0].toUpperCase()}${why.slice(1)}`, {})
    }
    if (admission.to === 'unavailable') {
      const why = say('unavailable', { item: key, why: admission.why })
      return blocked(why, 'denied', `${why[0].toUpperCase()}${why.slice(1)}`, {})
    }
    const reason = c.req.header('speaker-reason')?.trim().slice(0, 500)
    if (!reason) {
      return blocked(`no grant for ${key}`, 'approval_required', say('needs_approval', { item: key }), {
        actions: compiled.actions,
        params: Object.keys(compiled.params),
        next: say('approval_required_next'),
      })
    }
    const refused = compiled.validateRequest?.(wantSpec, agent, core.kindEnv)
    if (refused) throw invalid(refused.message, undefined, 400, refused.next)
    const until = core.engine.lockedUntil(agent.id, key)
    if (until !== undefined)
      return blocked(
        `${key} denied by the owner, locked until ${new Date(until).toISOString()}`,
        'denied',
        say('owner_denied', { item: key }),
        { retry_after: new Date(until).toISOString() },
      )
    const request = core.engine.request('agent', agent.id, [wantSpec], {
      reason,
      duration: '2h',
      trigger,
      as: selfName(c),
    })
    await hold(c, () => core.engine.statusOf(request) !== 'pending')
    const grant = await core.engine.serial(() =>
      core.engine.grants(agent.id).find((g) => g.requestId === request.id && grantCovers(compiled, g, wantSpec)),
    )
    if (grant) return { grant, asked: true }
    return core.engine.statusOf(request) === 'decided'
      ? blocked(`no grant for ${key}`, 'denied', say('owner_denied', { item: key }), { request: request.id })
      : blocked(`no grant for ${key}`, 'approval_required', say('needs_approval', { item: key }), {
          request: request.id,
          next: say('needs_approval_next'),
          tell_user: tellUser(c, `request-${request.id}`),
        })
  }

  function parseSpeakerGrant(c: Context, resourceId: string): GrantSpec | undefined {
    const raw = c.req.header('speaker-grant')?.trim()
    if (!raw) return undefined
    let input: GrantInput
    try {
      input = raw.startsWith('{') ? (JSON.parse(raw) as GrantInput) : raw
    } catch {
      throw invalid('Speaker-Grant header must be valid JSON or a grant shorthand')
    }
    let specs: GrantSpec[]
    try {
      specs = core.parseWants([grantInputSchema.parse(input)])
    } catch (error) {
      throw invalid((error as Error).message, undefined, 400, catalogHint)
    }
    if (specs.length !== 1 || specs[0].resource !== resourceId)
      throw invalid(`Speaker-Grant must target "${resourceId}"`)
    return specs[0]
  }

  const json =
    <T>(): MiddlewareHandler<Env, string, { in: { json: T } }> =>
    (_c, next) =>
      next()
  const hostBody = hostSchema.pick({ name: true, kinds: true, tokenHash: true })
  const requestBody = requestSchema.extend({ agentId: idSchema.optional(), template: idSchema.optional() })
  const enrollmentLimit = rateLimiter<Env>({
    windowMs: 15 * 60_000,
    limit: 20,
    standardHeaders: 'draft-7',
    keyGenerator: () => 'enrollment',
    message: { error: 'rate_limited', message: say('rate_limited'), next: say('rate_limited_next') },
  })
  const markdown = { 'content-type': 'text/markdown; charset=utf-8', 'cache-control': 'max-age=3600' }

  const api = app
    .use('/_speaker/*', bodyLimit({ maxSize: 1024 * 1024 }))
    .get('/_speaker/health', (c) => c.json({ ok: true, startedAt }))
    .get('/_speaker/proxy/ca.pem', locked, async (c) =>
      c.text((await core.certificateAuthority()).cert, 200, { 'content-type': 'application/x-pem-file' }),
    )
    .use('/_speaker/help', etag())
    .get('/_speaker/help', (c) => c.text(withAddress(c, core.skill), 200, markdown))
    .get('/_speaker/enroll.sh', (c) => c.text(withAddress(c, core.enroll), 200, { 'content-type': 'text/plain' }))
    .get('/', (c) =>
      c.req.header('accept')?.includes('text/html')
        ? c.html(frontPage(withAddress(c, core.skill)))
        : c.text(withAddress(c, core.skill), 200, markdown),
    )
    .post('/_speaker/agents', locked, enrollmentLimit, async (c) => {
      const { tokenHash, want, reason, duration, sshKey, ...identity } = enrollSchema.parse(await c.req.json())
      if (core.agentByToken(tokenHash)) throw invalid(say('already_enrolled'))
      const source = core.sourceOf(c)
      const agent = newAgent(c, { ...identity, tokenHash, ...(sshKey ? { sshKey } : {}) })
      if (want.length) resolveGrants(want, agent)
      core.agents.set(agent.id, agent)
      core.audit('agent_enrolled', { agent: agent.id, source })
      const result = want.length ? await ask(c, agent, { want, reason: reason ?? '', duration, sshKey }) : undefined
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
                      sites: z.array(hostPatternSchema),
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
      const view = catalogView(core, c, agentCaller(c), (request) => outcome(c, request))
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
      const raw = Object.hasOwn(core.resources(), name) ? core.resources()[name] : undefined
      if (!raw || (raw.kind !== 'http' && typeof raw.notes !== 'string'))
        throw invalid(say('unknown_service'), undefined, 404)
      const direct = !agent.host
      const notes = typeof raw.notes === 'string' ? raw.notes.trim() : undefined
      if (raw.kind !== 'http') {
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
      const cfg = raw as unknown as HttpConfig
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
        hosts: cfg.hosts?.join(', '),
        env: cfg.env ?? '',
        readPaths: cfg.read?.join(', '),
        read: access(false),
        write: access(true),
        mcp: Boolean(cfg.mcp),
        notes,
      })}\n`
      return c.text(direct ? withAddress(c, text) : text, 200, { 'content-type': 'text/markdown; charset=utf-8' })
    })
    .get('/_speaker/secrets/:id', (c) => {
      const agent = agentCaller(c)
      const id = c.req.param('id')
      const compiled = core.compiled.get(id)
      const value = core.secretsOf(id).value
      if (compiled?.kind !== 'secret' || !value)
        return agentError(c, 404, 'not_found', say('unknown_route'), { next: say('secrets_next') })
      const grant = core.engine.coveringGrant(agent.id, { resource: id, action: 'read', params: {} })
      if (!grant) return agentError(c, 403, 'denied', say('secret_not_granted', { name: id }), { next: catalogHint })
      if (grant.remaining !== undefined && grant.remaining <= 0)
        return agentError(c, 403, 'denied', say('scope_max', { max: grant.grant.max ?? 0 }))
      if (grant.remaining !== undefined) grant.remaining--
      core.useOf(grant)
      core.useOf(agent)
      core.audit('secret_released', { agent: agent.id, as: selfName(c), secret: id })
      return c.text(value, 200, { 'cache-control': 'no-store' })
    })
    .post('/_speaker/browser/:id', async (c) => {
      const agent = agentCaller(c)
      const id = c.req.param('id')
      const compiled = core.compiled.get(id)
      if (compiled?.kind !== 'browser')
        return agentError(c, 404, 'not_found', say('no_browser_site', { site: id }), { next: catalogHint })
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
      const held = core.engine.coveringGrant(agent.id, spec)
      const gated = held
        ? { grant: held }
        : await requestInline(c, agent, spec, compiled, `browser ${id}`, `browser ${id} ${args[0]}`)
      if (gated instanceof Response) return gated
      if (gated.grant.remaining !== undefined && gated.grant.remaining <= 0)
        return agentError(c, 403, 'denied', say('scope_max', { max: gated.grant.grant.max ?? 0 }))
      if (!core.browser.ready)
        return agentError(c, 503, 'upstream_unavailable', say('browser_not_set_up'), {
          tell_user: say('browser_not_set_up_tell'),
        })
      if (!core.browser.live(id))
        return agentError(c, 409, 'conflict', say('browser_closed', { site: id }), {
          next: say('browser_closed_next'),
          tell_user: say('browser_closed_tell', { site: id, base: core.baseOf(c) }),
        })
      const result = await core.browser.run(['--session', id, ...args], args[0] === 'screenshot')
      core.browser.touch(id)
      if (gated.grant.remaining !== undefined) gated.grant.remaining--
      core.useOf(gated.grant)
      core.useOf(agent)
      core.audit('browser_command', { agent: agent.id, as: selfName(c), site: id, command: args[0], ok: result.ok })
      if (!result.ok) return agentError(c, 422, 'invalid', String(result.error), { next: say('browser_failed_next') })
      if (result.png) return c.body(Buffer.from(result.png, 'base64'), 200, { 'content-type': 'image/png' })
      const data = result.data ?? {}
      const text = [data.snapshot, data.text, data.url, data.title].find((value) => typeof value === 'string')
      return c.text(text ?? say('browser_ok', { command: args[0] }))
    })

  return api
    .all('/_speaker/*', (c) =>
      agentError(c, 404, 'not_found', say('unknown_route'), { next: say('unknown_route_next') }),
    )
    .all('*', async (c) => {
      const incoming = new URL(c.req.url)
      const [resourceId, ...parts] = incoming.pathname.slice(1).split('/')
      const raw = Object.hasOwn(core.resources(), resourceId) ? core.resources()[resourceId] : undefined
      const compiled = core.compiled.get(resourceId)
      const agent = agentCaller(c)
      const baseUrl = raw?.kind === 'http' && typeof raw.baseUrl === 'string' ? raw.baseUrl : undefined
      if (!baseUrl || !compiled) {
        const seen = visibleHttpResources(core, agent).map((r) => r.id)
        const held = seen.filter((id) => core.engine.grants(agent.id).some((g) => g.grant.resource === id))
        const typed = resourceId.toLowerCase()
        const near = typed && seen.find((id) => id.includes(typed) || typed.includes(id))
        return agentError(c, 404, 'not_found', say('no_such_service', { serviceId: resourceId, near }), {
          next: say('no_such_service_next', { held }),
        })
      }
      const cfg = raw as unknown as HttpConfig
      const method = c.req.method.toUpperCase()
      const path = `/${parts.join('/')}`
      const selfLimit = parseSpeakerGrant(c, resourceId)
      const liveGrants = core.engine.grants(agent.id).filter((g) => g.grant.resource === resourceId)
      const needsBody =
        !['GET', 'HEAD'].includes(method) &&
        (Boolean(cfg.mcp) || httpNeedsBody(cfg, selfLimit) || liveGrants.some((g) => httpNeedsBody(cfg, g)))

      let body: ReadableStream<Uint8Array> | ArrayBuffer | string | null = ['GET', 'HEAD'].includes(method)
        ? null
        : c.req.raw.body
      let jsonBody: unknown
      let mcpReadOnlyTools: ReadonlySet<string> | undefined
      if (cfg.mcp && method === 'POST') {
        if (Number(c.req.header('content-length') ?? 0) > 1_048_576)
          return agentError(c, 413, 'invalid', say('mcp_too_large'), { next: say('mcp_too_large_next') })
        const text = await c.req.text()
        if (Buffer.byteLength(text) > 1_048_576)
          return agentError(c, 413, 'invalid', say('mcp_too_large'), { next: say('mcp_too_large_next') })
        body = text
        jsonBody = parseJson(text)
        mcpReadOnlyTools = await core.mcpReadOnlyTools(resourceId, jsonBody)
      } else if (needsBody) {
        if (c.req.header('content-encoding'))
          return agentError(c, 403, 'denied', say('encoded_body'), { next: say('encoded_body_next') })
        const buf = await c.req.arrayBuffer()
        body = buf
        jsonBody = parseJson(new TextDecoder().decode(buf))
      }
      const query: Record<string, string> = {}
      for (const [key, value] of incoming.searchParams) query[key] ??= value
      const call = {
        method,
        path,
        query,
        ...(needsBody ? { body: { json: jsonBody } } : {}),
        mcp: Boolean(cfg.mcp && method === 'POST'),
        mcpReadOnlyTools,
      }

      const pre = matchHttpCall(cfg, undefined, call)
      if (!pre.ok && pre.reason === 'path_hygiene') {
        core.tally(agent, 'blocked', `${method} ${resourceId}: ${say('scope_encoded_path')}`)
        return agentError(c, 403, 'denied', say('scope_encoded_path'))
      }
      if (!pre.ok && pre.reason === 'policy') {
        core.tally(agent, 'blocked', `${method} ${resourceId}: ${pre.failed ?? path}`)
        return agentError(c, 403, 'denied', say('policy_refused', { failed: pre.failed ?? path }), {
          failed: pre.failed,
        })
      }
      const action = pre.action
      const admission = compiled.admission(action, core.kindEnv)
      if (admission.to === 'unavailable')
        return agentError(c, 503, 'no_key', say('no_key', { serviceId: resourceId }), {
          tell_user: say('no_key_tell', { serviceId: resourceId, base: core.baseOf(c) }),
        })
      if (admission.to === 'never') {
        const item = `${resourceId}.${action}`
        const why = say('owner_blocks', { item })
        core.tally(agent, 'blocked', `${method} ${resourceId}: ${why}`)
        return agentError(c, 403, 'denied', `${why[0].toUpperCase()}${why.slice(1)}`, { item })
      }

      const scopeRefusal = (held: GrantSpec, res: Extract<MatchResult, { ok: false }>) => {
        core.tally(agent, 'blocked', `${method} ${resourceId}: ${res.failed ?? res.reason}`)
        return c.json(
          {
            error: 'denied',
            held,
            ...(res.failed ? { failed: res.failed } : {}),
            ...(res.need ? { need: res.need } : {}),
            ...(res.hint ? { hint: res.hint } : {}),
          },
          403,
        )
      }

      const tryGrants = async (
        grants: Approval[],
      ): Promise<
        | { grant: Approval; auth: ResolvedAuth; ambient?: boolean }
        | { refusal: { held: GrantSpec; res: Extract<MatchResult, { ok: false }> } }
        | undefined
      > => {
        if (selfLimit) {
          const covering = grants.find((g) => grantCovers(compiled, g, selfLimit))
          if (!covering) return undefined
          const auth = await core.resolveHttpAuth(resourceId, covering)
          const res = matchHttpCall(cfg, selfLimit, call, { nativelyScoped: auth.nativelyScoped })
          if (!res.ok) return { refusal: { held: selfLimit, res } }
          if (!res.ambient && covering.remaining !== undefined && covering.remaining <= 0)
            return {
              refusal: {
                held: covering.grant,
                res: { ok: false, reason: 'budget', action, failed: `${method} ${path}` },
              },
            }
          return { grant: covering, auth, ambient: res.ambient }
        }
        let lastRefusal: { held: GrantSpec; res: Extract<MatchResult, { ok: false }> } | undefined
        for (const g of grants) {
          const auth = await core.resolveHttpAuth(resourceId, g)
          const res = matchHttpCall(cfg, g, call, { nativelyScoped: auth.nativelyScoped })
          if (res.ok) return { grant: g, auth, ambient: res.ambient }
          if (res.reason === 'scope' || res.reason === 'budget') lastRefusal = { held: g.grant, res }
        }
        return lastRefusal ? { refusal: lastRefusal } : undefined
      }

      let grant: Approval | undefined
      let resolvedAuth: ResolvedAuth | undefined
      let ambient = false
      let asked = false

      if (
        admission.to === 'open' &&
        (!selfLimit || (selfLimit.action === 'read' && !Object.keys(selfLimit.params).length))
      ) {
        resolvedAuth = await core.resolveHttpAuth(resourceId)
      } else {
        const match = await tryGrants(liveGrants)
        if (match && 'grant' in match) {
          ;({ grant, auth: resolvedAuth, ambient = false } = match)
        } else if (match && 'refusal' in match && !c.req.header('speaker-reason')?.trim()) {
          return scopeRefusal(match.refusal.held, match.refusal.res)
        } else {
          const wantSpec = selfLimit ?? { resource: resourceId, action, params: {} }
          const gated = await requestInline(
            c,
            agent,
            wantSpec,
            compiled,
            `${method} ${resourceId}`,
            `${method} ${path}`,
          )
          if (gated instanceof Response) return gated
          asked = true
          const recheck = await tryGrants([gated.grant])
          if (recheck && 'grant' in recheck) {
            ;({ grant, auth: resolvedAuth, ambient = false } = recheck)
          } else if (recheck && 'refusal' in recheck) {
            return scopeRefusal(recheck.refusal.held, recheck.refusal.res)
          } else {
            return agentError(c, 403, 'denied', say('owner_denied', { item: gated.grant.key }))
          }
        }
      }

      const target = new URL(baseUrl)
      const basePath = target.pathname.replace(/\/+$/, '')
      target.pathname = parts.length ? `${basePath}/${parts.join('/')}` : basePath || '/'
      target.search = incoming.search

      if (grant) {
        if (!ambient && grant.remaining !== undefined) grant.remaining--
        core.useOf(grant)
      }
      core.useOf(agent)

      const headers = new Headers(c.req.raw.headers)
      const connectionHeaders = (headers.get('connection') ?? '')
        .split(',')
        .map((header) => header.trim().toLowerCase())
        .filter(Boolean)
      for (const name of [...headers.keys()]) {
        const lower = name.toLowerCase()
        if (
          hopAndOverrideHeaders.has(lower) ||
          connectionHeaders.includes(lower) ||
          /^(authorization|cookie|host|content-length|transfer-encoding|x-forwarded-.*|x-auth-request-.*|x-speaker-.*|speaker-.*)$/.test(
            lower,
          )
        )
          headers.delete(name)
      }
      resolvedAuth.apply(headers, target)

      const start = Date.now()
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
        core.audit('upstream_failed', { service: resourceId, error: String(error), cause: String(error.cause ?? '') })
        failure = (error.cause as { code?: unknown } | undefined)?.code?.toString() ?? error.name
        return undefined
      })
      core.audit('proxy', {
        agent: agent.id,
        as: selfName(c),
        service: resourceId,
        method,
        path,
        status: upstream?.status ?? 502,
        latencyMs: Date.now() - start,
        grant: grant?.id ?? null,
        action,
      })
      if (!upstream)
        return agentError(c, 502, 'upstream_unavailable', say('upstream_down', { serviceId: resourceId, failure }), {
          next: say('upstream_down_next'),
        })
      const pathSecret = cfg.auth.type === 'path' ? resolvedAuth.proxySecret : undefined
      const location = upstream.headers.get('location')
      if (pathSecret && location) {
        const redacted = location
          .replaceAll(encodeURIComponent(pathSecret), '<redacted>')
          .replaceAll(pathSecret, '<redacted>')
        if (redacted !== location) upstream.headers.set('location', redacted)
      }
      upstream.headers.set('speaker-upstream', resourceId)
      if (asked && grant) upstream.headers.set('speaker-granted', grant.item)
      if (upstream.status >= 400) {
        const displayPath = pathSecret
          ? target.pathname.replaceAll(encodeURIComponent(pathSecret), '<secret>').replaceAll(pathSecret, '<secret>')
          : target.pathname
        upstream.headers.set('speaker-upstream-path', displayPath)
        if (cfg.notes)
          upstream.headers.set(
            'speaker-note',
            cfg.notes
              .replace(/\s+/g, ' ')
              .replace(/[^\x20-\x7e]/g, '?')
              .trim()
              .slice(0, 500),
          )
      }
      return upstream
    })
}
