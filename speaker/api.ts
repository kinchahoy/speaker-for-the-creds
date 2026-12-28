import { randomBytes } from 'node:crypto'
import { Readable } from 'node:stream'
import type { ReadableStream as NodeReadableStream } from 'node:stream/web'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { upgradeWebSocket } from '@hono/node-server'
import { serveStatic } from '@hono/node-server/serve-static'
import type { Context, Hono, MiddlewareHandler } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { compress } from 'hono/compress'
import { etag } from 'hono/etag'
import { HTTPException } from 'hono/http-exception'
import { proxy } from 'hono/proxy'
import { rateLimiter } from 'hono-rate-limiter'
import { z } from 'zod'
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
  demoSecret,
} from './core.ts'
import type { Approval, Request } from './engine.ts'
import { canonicalGrantKey, type ErrorFields, grantCovers } from './grants.ts'
import { consumeHttpGrant, hopAndOverrideHeaders, httpRefusal, PolicyBodyError, readPolicyBody } from './http-call.ts'
import type { MatchResult } from './kinds/http.ts'
import type { CompiledResource, GrantInput, GrantSpec, ResolvedAuth } from './kinds/types.ts'
import { say } from './messages.ts'
import { notesForDirect } from './notes-curl.ts'
import { clayFiles, clays, frontPage } from './ui.ts'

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
      .replaceAll(
        '$SPEAKER_PROXY_DEFAULT',
        core.credentialProxy ? `${new URL(base).hostname}:${core.credentialProxy.port}` : '',
      )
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
    const token =
      /^Bearer +(\S+) *$/i.exec(c.req.header('authorization') ?? '')?.[1] ?? c.req.header('x-api-key')?.trim()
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
    const waiting = applying(request).map((grant) => grant.key)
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
    // Items a live grant already covers need no new card (a standing agent asks again on every run).
    const held = grants.flatMap((g) => core.engine.coveringGrant(agent.id, g) ?? [])
    grants = grants.filter((g) => !core.engine.coveringGrant(agent.id, g))
    if (!grants.length) return { id: 'held', status: 'granted' as const, granted: held.map((a) => a.key), denied: [] }
    const request = core.engine.request('agent', agent.id, grants, {
      reason: input.reason,
      duration: input.duration,
      template: input.template,
      as: selfName(c),
    })
    await hold(c, () => settled(request))
    return core.engine.serial(() => outcome(c, request))
  }

  // A host asks for itself, only for kinds speaker proxies as a service.
  async function askAsHost(c: Context<Env>, host: Host, input: z.infer<typeof requestSchema>) {
    const compiledMap = core.compiledResources()
    const grants = core.parseWants(input.want).filter((g, i, all) => {
      const compiled = compiledMap[g.resource]
      if (!compiled) throw invalid(`Unknown resource "${g.resource}"`, undefined, 400, catalogHint)
      if (!['http', 'secret'].includes(compiled.kind)) throw invalid(say('host_self_kinds', { item: g.resource }))
      return (
        all.findIndex(
          (o) => canonicalGrantKey(o, compiledMap[o.resource].params) === canonicalGrantKey(g, compiled.params),
        ) === i
      )
    })
    const held = grants.flatMap((g) => core.engine.coveringGrant(host.id, g) ?? [])
    const fresh = grants.filter((g) => !core.engine.coveringGrant(host.id, g))
    if (!fresh.length) return { id: 'held', status: 'granted' as const, granted: held.map((a) => a.key), denied: [] }
    const request = core.engine.request('host', host.id, fresh, { reason: input.reason, duration: input.duration })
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

  const json =
    <T>(): MiddlewareHandler<Env, string, { in: { json: T } }> =>
    (_c, next) =>
      next()
  const hostBody = hostSchema.pick({ name: true, kinds: true, tokenHash: true })
  const requestBody = requestSchema.extend({ agentId: idSchema.optional(), template: idSchema.optional() })
  const enrollGuard: MiddlewareHandler<Env> = async (c, next) => {
    const expected = core.config.ENROLL_TOKEN
    if (!expected) return await next()
    const provided =
      c.req.header('speaker-enroll-token')?.trim() ??
      /^Bearer +(\S+) *$/i.exec(c.req.header('authorization') ?? '')?.[1]
    if (!provided || !same(hash(provided), hash(expected)))
      return agentError(c, 401, 'denied', 'Enrollment requires a valid Speaker-Enroll-Token header')
    await next()
  }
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
    .get('/_speaker/health', (c) => c.json({ ok: true, locked: core.vault.state !== 'unlocked', startedAt }))
    .get('/_speaker/proxy/ca.pem', locked, async (c) => {
      if (!core.credentialProxy) return agentError(c, 404, 'not_found', 'The credential proxy is disabled')
      return c.text((await core.credentialProxy.certificateAuthority()).cert, 200, {
        'content-type': 'application/x-pem-file',
      })
    })
    .use('/_speaker/help', etag())
    .get('/_speaker/help', (c) => c.text(withAddress(c, core.skill), 200, markdown))
    .get('/_speaker/enroll.sh', (c) => c.text(withAddress(c, core.enroll), 200, { 'content-type': 'text/plain' }))
    .get('/_speaker/clay', (c) => c.html(frontPage(withAddress(c, core.skill), clays.castle)))
    .get('/_speaker/clay/2', (c) => c.html(frontPage(withAddress(c, core.skill), clays.comedy)))
    .get(
      `${clayFiles}/:file{(three/build|three/examples/jsm|claymation/skills/claymation/assets)/.+\\.js}`,
      compress(),
      serveStatic({
        root: fileURLToPath(new URL('./node_modules', import.meta.url)),
        rewriteRequestPath: (path) => path.slice(clayFiles.length),
        onFound: (_path, c) => c.header('cache-control', 'max-age=86400'),
      }),
    )
    .get('/', (c) => {
      const accept = c.req.header('accept') ?? ''
      const dest = c.req.header('sec-fetch-dest')
      const ua = c.req.header('user-agent') ?? ''
      const browser =
        accept.includes('text/html') &&
        (dest === 'document' ||
          (!dest &&
            /^Mozilla\/5\.0\b/.test(ua) &&
            !/(curl|wget|python|node|undici|httpie|claude|anthropic|openai|bot|fetch|spider|crawler|go-http|headless)/i.test(
              ua,
            )))
      return browser ? c.html(frontPage(withAddress(c, core.skill))) : c.text(withAddress(c, core.skill), 200, markdown)
    })
    .post('/_speaker/agents', locked, enrollGuard, enrollmentLimit, async (c) => {
      const { tokenHash, want, reason, duration, sshKey, ...identity } = enrollSchema.parse(await c.req.json())
      if (core.agentByToken(tokenHash)) throw invalid(say('already_enrolled'))
      const source = core.sourceOf(c)
      const agent = newAgent(c, { ...identity, tokenHash, ...(sshKey ? { sshKey } : {}) })
      if (want.length) resolveGrants(want, agent)
      core.agents.set(agent.id, agent)
      void core.persistState()
      core.audit('agent_enrolled', { agent: agent.id, source })
      const result = want.length ? await ask(c, agent, { want, reason: reason ?? '', duration, sshKey }) : undefined
      return c.json({ id: agent.id, ...(result ? { request: result } : { next: catalogHint }) }, 201)
    })
    .post('/_speaker/hosts', locked, enrollGuard, enrollmentLimit, json<z.input<typeof hostBody>>(), async (c) => {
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
        {
          id: host.id,
          status: 'pending' as const,
          proxyPort: core.credentialProxy?.port,
          sshPort: core.config.SSH_PORT,
        },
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
      upgradeWebSocket((c) => core.hostLink.listen(hostCaller(c).id)),
    )
    .get('/_speaker/hosts/self', (c) => {
      const caller = c.get('caller')
      if (caller.role !== 'host') return agentError(c, 403, 'denied', say('host_route'))
      return c.json({ id: caller.host.id, name: caller.host.name, status: 'approved' as const })
    })
    .post('/_speaker/hosts/agents', json<z.input<typeof hostAgentSchema>>(), async (c) => {
      const host = hostCaller(c)
      const { startupNeeds, ...identity } = hostAgentSchema.parse(await c.req.json())
      const token = randomBytes(32).toString('base64url')
      const agent = newAgent(c, {
        ...identity,
        tokenHash: hash(token),
        host: host.id,
        startupNeeds: core.parseWants(startupNeeds),
      })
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
      if (caller.role === 'host' && !input.agentId) {
        if (input.template) throw invalid(say('host_template'))
        const result = await askAsHost(c, caller.host, input)
        return c.json(result, result.status === 'pending' ? 202 : 200)
      }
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
          ? request.subject === caller.host.id || core.agentById(request.subject)?.host === caller.host.id
          : request.subject === caller.agent.id)
      if (!request || !mine) throw invalid(say('no_request'), undefined, 404, say('no_request_next'))
      await hold(c, () => settled(request))
      const result = outcome(c, request)
      return c.json(result, result.status === 'pending' ? 202 : 200)
    })

  const routeContext = { core, agentCaller, selfName, withAddress, requestInline, invalid }
  for (const kind of Object.values(core.kinds)) kind.agentRoutes?.(api, routeContext)

  return api
    .all('/_speaker/*', (c) =>
      agentError(c, 404, 'not_found', say('unknown_route'), { next: say('unknown_route_next') }),
    )
    .all('*', async (c) => {
      const incoming = new URL(c.req.url)
      const [resourceId, ...parts] = incoming.pathname.slice(1).split('/')
      const compiled = core.compiled.get(resourceId)
      const http = compiled?.http
      const caller = c.get('caller')
      const agent = caller.role === 'agent' ? caller.agent : undefined
      const subject = caller.role === 'agent' ? caller.agent : caller.host
      const blockedTally = (message: string) => agent && core.tally(agent, 'blocked', message)
      const baseUrl = http?.config.baseUrl
      if (!baseUrl || !http || !compiled) {
        const seen = agent ? visibleHttpResources(core, agent).map((r) => r.id) : []
        const held = seen.filter((id) => core.engine.grants(subject.id).some((g) => g.grant.resource === id))
        const typed = resourceId.toLowerCase()
        const near = typed && seen.find((id) => id.includes(typed) || typed.includes(id))
        return agentError(c, 404, 'not_found', say('no_such_service', { serviceId: resourceId, near }), {
          next: say('no_such_service_next', { held }),
        })
      }
      const cfg = http.config
      const method = c.req.method.toUpperCase()
      const path = `/${parts.join('/')}`
      const liveGrants = core.engine.grants(subject.id).filter((g) => g.grant.resource === resourceId)
      const needsBody = !['GET', 'HEAD'].includes(method) && http.needsBody(liveGrants)

      let body: RequestInit['body'] = ['GET', 'HEAD'].includes(method) ? null : c.req.raw.body
      let jsonBody: unknown
      let mcpReadOnlyTools: ReadonlySet<string> | undefined
      if (needsBody) {
        try {
          const chunks = c.req.raw.body
            ? Readable.fromWeb(c.req.raw.body as NodeReadableStream<Uint8Array>)
            : Readable.from([])
          const parsed = await readPolicyBody(chunks, c.req.header('content-encoding'), c.req.header('content-length'))
          body = new Uint8Array(parsed.bytes)
          jsonBody = parsed.json
          if (cfg.mcp && method === 'POST') mcpReadOnlyTools = await core.mcpReadOnlyTools(resourceId, jsonBody)
        } catch (error) {
          if (!(error instanceof PolicyBodyError)) throw error
          return error.status === 413
            ? agentError(c, 413, 'invalid', error.message, { next: say('mcp_too_large_next') })
            : agentError(c, 403, 'denied', error.message, { next: say('encoded_body_next') })
        }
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

      const pre = http.match(undefined, call)
      if (!pre.ok && pre.reason === 'path_hygiene') {
        blockedTally(`${method} ${resourceId}: ${say('scope_encoded_path')}`)
        return agentError(c, 403, 'denied', say('scope_encoded_path'))
      }
      if (!pre.ok && pre.reason === 'policy') {
        blockedTally(`${method} ${resourceId}: ${pre.failed ?? path}`)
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
        blockedTally(`${method} ${resourceId}: ${why}`)
        return agentError(c, 403, 'denied', `${why[0].toUpperCase()}${why.slice(1)}`, { item })
      }

      const scopeRefusal = (held: GrantSpec, res: Extract<MatchResult, { ok: false }>) => {
        blockedTally(`${method} ${resourceId}: ${res.failed ?? res.reason}`)
        return c.json(httpRefusal(held, res), 403)
      }

      const tryGrants = async (
        grants: Approval[],
      ): Promise<
        | { grant: Approval; auth: ResolvedAuth; ambient?: boolean }
        | { refusal: { held: GrantSpec; res: Extract<MatchResult, { ok: false }> } }
        | undefined
      > => {
        let lastRefusal: { held: GrantSpec; res: Extract<MatchResult, { ok: false }> } | undefined
        for (const g of grants) {
          const { auth, result: res } = await http.authorize(core.kindEnv, g, call)
          if (res.ok) return { grant: g, auth, ambient: res.ambient }
          if (res.reason === 'scope' || res.reason === 'budget') lastRefusal = { held: g.grant, res }
        }
        return lastRefusal ? { refusal: lastRefusal } : undefined
      }

      let grant: Approval | undefined
      let resolvedAuth: ResolvedAuth | undefined
      let ambient = false
      let asked = false

      if (admission.to === 'open') {
        resolvedAuth = await http.resolveAuth(core.kindEnv)
      } else {
        const match = await tryGrants(liveGrants)
        if (match && 'grant' in match) {
          ;({ grant, auth: resolvedAuth, ambient = false } = match)
        } else if (match && 'refusal' in match) {
          return scopeRefusal(match.refusal.held, match.refusal.res)
        } else if (!agent) {
          return agentError(c, 403, 'approval_required', say('needs_approval', { item: `${resourceId}.${action}` }), {
            next: say('host_self_next'),
          })
        } else {
          const wantSpec = { resource: resourceId, action, params: {} }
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

      if (grant) consumeHttpGrant(grant, ambient, () => core.useOf(grant))
      if (agent) core.useOf(agent)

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
          /^(authorization|x-api-key|cookie|host|content-length|transfer-encoding|x-forwarded-.*|x-auth-request-.*|x-speaker-.*|speaker-.*)$/.test(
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
        ...(agent ? { agent: agent.id, as: selfName(c) } : { host: subject.id }),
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
      if (asked && grant) upstream.headers.set('speaker-granted', grant.key)
      if (upstream.status >= 400) {
        const displayPath = pathSecret
          ? target.pathname.replaceAll(encodeURIComponent(pathSecret), '<secret>').replaceAll(pathSecret, '<secret>')
          : target.pathname
        upstream.headers.set('speaker-upstream-path', displayPath)
        if (cfg.notes)
          upstream.headers.set(
            'speaker-note',
            (agent?.host ? cfg.notes : withAddress(c, notesForDirect(cfg.notes)))
              .replace(/\s+/g, ' ')
              .replace(/[^\x20-\x7e]/g, '?')
              .trim()
              .slice(0, 500),
          )
      }
      return upstream
    })
}
