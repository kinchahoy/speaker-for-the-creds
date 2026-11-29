import { randomBytes } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import { upgradeWebSocket } from '@hono/node-server'
import type { Context, Hono, MiddlewareHandler } from 'hono'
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
import { browserCommandSchema, browserUsage } from './browser.ts'
import { catalogView, visibleServices } from './catalog.ts'
import type { Approval, Request } from './engine.ts'
import { type ErrorFields, failing, itemForms, kindOf, parseItem, type Scope } from './items.ts'

const parseJson = (text: string): unknown => {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}
export type SpeakerApi = ReturnType<typeof agentApi>

export function agentApi(app: Hono<Env>, core: Core, admin: Hono) {
  // When this speaker started: a restart forgets every agent and grant, so errors and the health check say when.
  const startedAt = new Date().toISOString()
  // The name an agent gave itself for its task (Speaker-Agent: <name>-<nonce>): shown on cards and in the log so the
  // owner can tell callers apart. Self-reported, so it only labels; grants follow the token.
  const selfName = (c: Context) => {
    const name = c.req.header('speaker-agent')?.trim()
    return name && /^[\w .:@-]{1,60}$/.test(name) ? name : undefined
  }
  const tellUser = (c: Context, anchor: string) => `Ask the owner to approve at ${core.baseOf(c)}/admin#${anchor}`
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
        next: 'Wait until the owner has signed in, then repeat the call',
        tell_user: notice.tell_user,
      })
    await next()
  }
  const enrollNext = 'Enroll again with a new token: read "Set up" in GET /_speaker/help'
  const revokedReply = (c: Context<Env>) =>
    agentError(c, 403, 'denied', 'The owner revoked this agent', {
      next: 'Stop: the owner revoked this agent. Tell the user.',
    })
  // Resolves a bearer token to an approved sandbox host or an agent. Every token, host or agent, only works from the
  // address it registered or enrolled from.
  const auth: MiddlewareHandler<Env> = async (c, next) => {
    const token = /^Bearer +(\S+) *$/i.exec(c.req.header('authorization') ?? '')?.[1]
    if (!token)
      return unauthorized(c, 'enroll', 'No bearer token was sent', {
        next: `Send Authorization: Bearer <token>. ${enrollNext}`,
      })
    const digest = hash(token)
    const host = [...core.hosts.values()].find((item) => same(item.tokenHash, digest))
    if (host && host.source !== core.sourceOf(c))
      return unauthorized(c, 'register', 'This sandbox host token was registered from another address', {
        next: 'Register again: bottle register',
      })
    if (host && core.hostGrant(host.id)) c.set('caller', { role: 'host', host })
    else if (host)
      return unauthorized(c, 'approval_required', 'The owner has not approved this sandbox host yet', {
        tell_user: tellUser(c, `host-${host.id}`),
      })
    else {
      const found = core.resolveAgent(token, core.sourceOf(c))
      if ('agent' in found) c.set('caller', { role: 'agent', agent: found.agent })
      else if (found.refused === 'revoked') return revokedReply(c)
      else
        return unauthorized(
          c,
          'enroll',
          `This token is not enrolled for this address. Speaker started at ${startedAt}, and a restart forgets every agent and grant`,
          {
            next: enrollNext,
            tell_user: `Speaker restarted at ${startedAt}: earlier approvals are gone, so I am asking again`,
          },
        )
    }
    await next()
  }
  const hostCaller = (c: Context<Env>) => {
    const caller = c.get('caller')
    if (caller.role !== 'host') throw invalid('A sandbox host token is required here')
    return caller.host
  }
  const agentCaller = (c: Context<Env>) => {
    const caller = c.get('caller')
    if (caller.role !== 'agent') throw invalid('An agent token is required here')
    return caller.agent
  }
  // Holds a call for up to `Speaker-Wait` seconds (max 120) until `settled`; without the header it answers at once.
  // Each look waits for a decision in progress, so a grant is seen only once it is in place.
  const hold = async (c: Context<Env>, settled: () => boolean) => {
    const wait = z.coerce.number().catch(0).parse(c.req.header('speaker-wait'))
    const until = Date.now() + Math.min(wait, 120) * 1000
    while (!(await core.engine.serial(settled)) && Date.now() < until && !c.req.raw.signal.aborted) await sleep(500)
  }
  const offered = (agent: Agent) =>
    Object.entries(core.groups).filter(([, group]) =>
      group.items.every((item) => core.allowedKinds(agent).includes(kindOf(item) ?? '')),
    )
  const catalogHint = 'GET /_speaker/catalog'
  // Expands groups and asks each kind whether the name is real: one name the agent may not ask for fails the whole
  // call, with the names it may use (never shares or targets), before anything reaches the owner.
  function resolveItems(want: string[], agent: Agent) {
    const items = want.flatMap((item) => {
      if (kindOf(item) !== 'group') return [item]
      const group = offered(agent).find(([name]) => `group:${name}` === item)
      if (!group)
        throw invalid(
          `${item} is not something you can ask for. Groups you can ask for: ${
            offered(agent)
              .map(([name]) => `group:${name}`)
              .join(', ') || 'none'
          }.`,
          undefined,
          400,
          catalogHint,
        )
      return group[1].items
    })
    for (const item of items) {
      const kind = kindOf(item) ?? ''
      if (!core.allowedKinds(agent).includes(kind))
        throw invalid(`${item} is not available to this agent`, itemForms, 400, catalogHint)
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
            next: 'Repeat this call with Speaker-Wait: 60 to keep waiting for the owner',
            tell_user: tellUser(c, `request-${request.id}`),
          }
        : status === 'expired'
          ? { next: 'The owner did not decide in time. POST /_speaker/requests again if the task still needs it' }
          : denied.length
            ? { next: 'Stop asking for the denied items and tell the user' }
            : waiting.length
              ? { next: 'Granted; the sandbox is applying it. Retry what was blocked in a few seconds' }
              : {}),
    }
  }
  async function ask(c: Context<Env>, agent: Agent, input: z.infer<typeof requestSchema>) {
    let items: string[]
    try {
      items = resolveItems(input.want, agent)
      if (input.sshKey) {
        agent.sshKey = input.sshKey
        core.syncJump()
      }
      if (!agent.sshKey && items.some((item) => ['ssh', 'folder'].includes(kindOf(item) ?? '')))
        throw invalid(
          'ssh: and folder: items need "sshKey": one throwaway public key of yours (ssh-ed25519 …)',
          undefined,
          400,
          'Send "sshKey"; read "Folders and SSH" in GET /_speaker/help',
        )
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
      const why = admission.to === 'never' ? `the owner blocks ${item}` : `${item} is unavailable: ${admission.why}`
      return blocked(why, 'denied', `${why[0].toUpperCase()}${why.slice(1)}`, {
        next: 'Stop: the owner blocks this; do not request it.',
      })
    }
    const held = core.engine.held(agent.id, covers)
    if (held) return { grant: held }
    const until = core.engine.lockedUntil(agent.id, item)
    if (until !== undefined)
      return blocked(
        `${item} denied by the owner, locked until ${new Date(until).toISOString()}`,
        'denied',
        `The owner denied ${item}`,
        { next: 'Stop: the owner denied this request.', retry_after: new Date(until).toISOString() },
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
      ? blocked(`no grant for ${item}`, 'denied', `The owner denied ${item}`, {
          request: request.id,
          next: 'Stop: the owner denied this request.',
        })
      : blocked(`no grant for ${item}`, 'approval_required', `${item} needs the owner's approval`, {
          request: request.id,
          next: 'Repeat this call with Speaker-Wait: 60 (and Speaker-Reason: <one sentence>)',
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
  const requestBody = requestSchema.extend({ agentId: idSchema.optional() })
  const enrollmentLimit = rateLimiter<Env>({
    windowMs: 15 * 60_000,
    limit: 20,
    standardHeaders: 'draft-7',
    keyGenerator: () => 'enrollment',
    message: {
      error: 'rate_limited',
      message: 'Too many enrollments from this network',
      next: 'Wait a few minutes before enrolling again',
    },
  })
  const markdown = { 'content-type': 'text/markdown; charset=utf-8', 'cache-control': 'max-age=3600' }
  return (
    app
      .get('/_speaker/health', (c) => c.json({ ok: true, startedAt }))
      .get('/_speaker/proxy/ca.pem', locked, async (c) =>
        c.text((await core.certificateAuthority()).cert, 200, { 'content-type': 'application/x-pem-file' }),
      )
      .use('/_speaker/help', etag())
      .get('/_speaker/help', (c) => c.text(withAddress(c, core.skill), 200, markdown))
      .get('/_speaker/enroll.sh', (c) => c.text(withAddress(c, core.enroll), 200, { 'content-type': 'text/plain' }))
      .get('/', (c) =>
        c.req.header('accept')?.includes('text/html')
          ? c.html(
              '<!doctype html><meta charset="utf-8"><title>Speaker</title><p>Speaker gives AI agents owner-approved access to homelab APIs; agents never see the keys.</p><p>Owner: approve requests at <a href="/admin">/admin</a>.</p><p>Agents: <a href="/_speaker/help">/_speaker/help</a>.</p>',
            )
          : c.text(withAddress(c, core.skill), 200, markdown),
      )
      .post('/_speaker/agents', locked, enrollmentLimit, async (c) => {
        const { tokenHash, want, reason, duration, sshKey, ...identity } = enrollSchema.parse(await c.req.json())
        let agent = core.agentByToken(tokenHash)
        // A revoked token stays dead; asking again means a new token, which reaches the owner as a new agent.
        if (agent?.status === 'revoked') return revokedReply(c)
        const source = core.sourceOf(c)
        if (agent && agent.source !== source)
          throw invalid('This token is already enrolled from another address. Make a new token and enroll again')
        const created = !agent
        if (!agent) {
          const enrolling: Agent = {
            id: core.rid(),
            tokenHash,
            status: 'enrolled',
            ...identity,
            source,
            createdAt: Date.now(),
            lastSeen: Date.now(),
            uses: 0,
            lastUsedAt: null,
            counts: noCounts(),
          }
          // Refuse unknown names before enrolling, so a bad first request leaves no token behind.
          if (want.length) resolveItems(want, enrolling)
          agent = enrolling
          core.agents.set(agent.id, agent)
          core.audit('agent_enrolled', { agent: agent.id, source })
        }
        const result = want.length ? await ask(c, agent, { want, reason: reason ?? '', duration, sshKey }) : undefined
        if (!result && sshKey) agent.sshKey = sshKey
        return c.json(
          { id: agent.id, ...(result ? { request: result } : { next: 'GET /_speaker/catalog' }) },
          created ? 201 : 200,
        )
      })
      .post('/_speaker/hosts', locked, enrollmentLimit, json<z.input<typeof hostBody>>(), async (c) => {
        const input = hostBody.parse(await c.req.json())
        const host: Host = { id: core.rid(), ...input, source: core.sourceOf(c), registeredAt: Date.now() }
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
        if (caller.role !== 'host') return agentError(c, 403, 'denied', 'This route is for sandbox host tokens')
        return c.json({ id: caller.host.id, name: caller.host.name, status: 'approved' as const })
      })
      .post('/_speaker/hosts/agents', json<z.input<typeof hostAgentSchema>>(), async (c) => {
        const host = hostCaller(c)
        const identity = hostAgentSchema.parse(await c.req.json())
        const token = randomBytes(32).toString('base64url')
        const agent: Agent = {
          id: core.rid(),
          tokenHash: hash(token),
          status: 'enrolled',
          ...identity,
          source: core.sourceOf(c),
          host: host.id,
          createdAt: Date.now(),
          lastSeen: Date.now(),
          uses: 0,
          lastUsedAt: null,
          counts: noCounts(),
        }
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
        if (core.agentById(id)?.host !== hostCaller(c).id) throw invalid('Agent not found', undefined, 404)
        core.endAgent(id)
        return c.json({ ok: true })
      })
      .get('/_speaker/catalog', (c) =>
        c.json(catalogView(core, c, agentCaller(c), offered(agentCaller(c)), (request) => outcome(c, request))),
      )
      .post('/_speaker/requests', json<z.input<typeof requestBody>>(), async (c) => {
        const caller = c.get('caller')
        const input = requestBody.parse(await c.req.json())
        let agent: Agent | undefined
        if (caller.role === 'host') {
          agent = input.agentId ? core.agentById(input.agentId) : undefined
          if (agent?.host !== caller.host.id) throw invalid('Agent not found', undefined, 404)
        } else {
          if (input.agentId && input.agentId !== caller.agent.id) throw invalid('An agent requests only for itself')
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
        if (!request || !mine)
          throw invalid(
            'No such request (decided requests are kept for a day)',
            undefined,
            404,
            'POST /_speaker/requests',
          )
        await hold(c, () => settled(request))
        const result = outcome(c, request)
        return c.json(result, result.status === 'pending' ? 202 : 200)
      })
      .get('/_speaker/help/:name', (c) => {
        const agent = agentCaller(c)
        const name = c.req.param('name')
        if (!Object.hasOwn(core.services, name)) throw invalid('Unknown service', undefined, 404)
        const service = core.services[name]
        const until = (expiresAt: string | null) => (expiresAt === null ? 'with no end' : `until ${expiresAt} (UTC)`)
        const access = (write: boolean) => {
          const rule = write ? service.write : service.read
          if (rule === 'open') return 'open: needs no grant.'
          if (rule === 'never') return 'never granted by the owner. Do not ask for it.'
          const grant = core.coverFor(agent.id, name, write)
          return grant
            ? `granted ${until(grant.expiresAt)}.`
            : `needs \`${name}.${write ? 'full' : 'read'}\`; not granted yet.`
        }
        // An agent a sandbox host created (bottle) calls its host's door, $SPEAKER_URL in its sandbox, with a placeholder
        // token; a direct agent gets the address it used, like /_speaker/help, and uses its header file.
        const auth = agent.host ? 'the header `Authorization: Bearer $SPEAKER_TOKEN`' : 'your header file'
        const lines = [
          `# ${name}`,
          '',
          `- Call \`$SPEAKER_URL/${name}/<path>\` with ${auth}. Speaker sends \`<path>\` to the service's API root and adds the real credential. Send no other credentials.`,
          `- Read (GET, HEAD, OPTIONS${service.readPaths?.length ? `, POST to ${service.readPaths.join(', ')}` : ''}): ${access(false)}`,
          `- Everything else (\`${name}.full\`): ${access(true)}`,
          '- Without access, add `Speaker-Wait: 60` (and `Speaker-Reason: <one sentence>`). Speaker asks the owner and answers the call once they decide. Without that header, the call answers at once. `denied` is final.',
          ...(service.mcp
            ? [
                `- MCP server (streamable HTTP) at \`$SPEAKER_URL/${name}\`. Listing tools and read-only tools count as read. Other tool calls need full.`,
              ]
            : []),
          service.notes
            ? `\n${service.notes.trim()}`
            : '- No notes for this service. Use the upstream API documentation for paths.',
        ]
        const text = `${lines.join('\n')}\n`
        return c.text(agent.host ? text : withAddress(c, text), 200, { 'content-type': 'text/markdown; charset=utf-8' })
      })
      // A released secret: the owner approved `secret:NAME`, so the agent reads the value itself. Any other name is the same
      // 404 as an unknown route, so an agent learns nothing beyond the catalog.
      .get('/_speaker/secrets/:name', (c) => {
        const agent = agentCaller(c),
          name = c.req.param('name'),
          owned = Object.hasOwn(core.ownerSecrets(), name) ? core.ownerSecrets()[name] : undefined
        if (!owned?.release)
          return agentError(c, 404, 'not_found', 'Unknown route', { next: 'Read "Secrets" in GET /_speaker/help' })
        const grant = core.engine.held(agent.id, [`secret:${name}`])
        if (!grant)
          return agentError(c, 403, 'denied', `Not granted: ask for secret:${name} first`, { next: catalogHint })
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
          return agentError(c, 404, 'not_found', `There is no browser site ${site}`, { next: catalogHint })
        const { args } = browserCommandSchema.parse(await c.req.json())
        const wrong = core.browser.check(site, args)
        if (wrong)
          throw invalid(
            wrong,
            browserUsage,
            400,
            'Send {"args":["snapshot","-i"]} first: its refs are what click, fill and type take',
          )
        const item = `browser:${site}`
        const gated = await gate(c, agent, item, [item], `browser ${site}`, `browser ${site} ${args[0]}`)
        if (gated instanceof Response) return gated
        if (!core.browser.ready)
          return agentError(c, 503, 'upstream_unavailable', 'Browser sites are not set up on this speaker', {
            tell_user: `The owner sets up the browser broker (see speaker's README, "Browser sites")`,
          })
        if (!core.browser.live(site))
          return agentError(c, 409, 'conflict', `The owner has not opened ${site}`, {
            next: 'Wait, or tell the user',
            tell_user: `The owner has not opened ${site}; it opens from Setup at ${core.baseOf(c)}/admin?section=services#setup-browsers`,
          })
        const result = await core.browser.run(['--session', site, ...args], args[0] === 'screenshot')
        core.browser.touch(site)
        if (gated.grant) core.useOf(gated.grant)
        core.useOf(agent)
        core.audit('browser_command', { agent: agent.id, as: selfName(c), site, command: args[0], ok: result.ok })
        if (!result.ok)
          return agentError(c, 422, 'invalid', String(result.error), { next: 'Take a new snapshot and retry' })
        if (result.png) return c.body(Buffer.from(result.png, 'base64'), 200, { 'content-type': 'image/png' })
        const data = result.data ?? {}
        const text = [data.snapshot, data.text, data.url, data.title].find((value) => typeof value === 'string')
        return c.text(text ?? `ok: ${args[0]}`)
      })
      .all('/_speaker/*', (c) =>
        agentError(c, 404, 'not_found', 'Unknown route', { next: 'Read "Asking" in GET /_speaker/help' }),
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
          return agentError(c, 404, 'not_found', `Unknown service "${serviceId}"`, {
            next: `${held.length ? `You hold: ${held.join(', ')}. ` : ''}${near ? `Did you mean "${near}"? ` : ''}GET /_speaker/catalog`,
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
            return agentError(c, 413, 'invalid', 'MCP body too large', { next: 'Send a smaller MCP request' })
          const text = await c.req.text()
          if (Buffer.byteLength(text) > 1_048_576)
            return agentError(c, 413, 'invalid', 'MCP body too large', { next: 'Send a smaller MCP request' })
          body = text
          ;({ write, detail } = await core.mcpAccess(serviceId, text))
        }
        const item = `${serviceId}.${write ? 'full' : 'read'}`
        const secret = core.credentialOf(serviceId)
        if (secret === undefined)
          return agentError(c, 503, 'no_key', `${serviceId} has no key configured yet`, {
            tell_user: `The owner adds a key for ${serviceId} at ${core.baseOf(c)}/admin?section=services`,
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
              `outside ${parseItem(scoped[0].item).base}[…]: the body has a Content-Encoding`,
              {
                item,
                next: 'Send the body without a Content-Encoding header',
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
            return agentError(c, 403, 'denied', `outside ${parseItem(scoped[0].item).base}[…]: ${failures[0]}`, {
              item,
              next: 'Ask for a wider scope with POST /_speaker/requests',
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
        if (!target) return c.json({ error: 'invalid', message: 'Invalid service URL' }, 400)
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
          return agentError(
            c,
            502,
            'upstream_unavailable',
            `${serviceId} did not answer${failure ? ` (${failure})` : ''}`,
            {
              next: 'Try again shortly; if it keeps failing, tell the user',
            },
          )
        const location = upstream.headers.get('location')
        if (service.auth.type === 'path' && location?.includes(secret))
          upstream.headers.set('location', location.replaceAll(secret, '<redacted>'))
        // Tells the agent this answer is the service's own (a 404 here is a wrong path, not a refusal), and that the call
        // it held with Speaker-Wait was granted.
        upstream.headers.set('speaker-upstream', serviceId)
        if (asked && grant) upstream.headers.set('speaker-granted', grant.item)
        // Where the call really went, and the owner's notes for the service, only when the agent is in trouble: an error, or
        // an answer too long for the sandbox's `speaker` command to show (an unknown length counts as long).
        if (upstream.status >= 400)
          upstream.headers.set(
            'speaker-upstream-path',
            target.pathname.replaceAll(encodeURIComponent(secret), '<secret>'),
          )
        if (service.notes && (upstream.status >= 400 || !(Number(upstream.headers.get('content-length')) <= 6000)))
          upstream.headers.set(
            'speaker-note',
            service.notes
              .replace(/\s+/g, ' ')
              .replace(/[^\x20-\x7e]/g, '?')
              .trim()
              .slice(0, 500),
          )
        return upstream
      })
  )
}
