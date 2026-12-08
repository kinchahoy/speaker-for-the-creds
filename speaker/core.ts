import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { lookup } from 'node:dns/promises'
import { appendFileSync, renameSync, statSync, watchFile } from 'node:fs'
import { mkdir, readFile } from 'node:fs/promises'
import { isIP } from 'node:net'
import { join, resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import type { Context } from 'hono'
import { HTTPException } from 'hono/http-exception'
import type { ContentfulStatusCode } from 'hono/utils/http-status'
import type { WSContext } from 'hono/ws'
import writeFile from 'write-file-atomic'
import { z } from 'zod'
import { createBrowser } from './browser.ts'
import { type Approval, createEngine, type Engine } from './engine.ts'
import {
  covers,
  durationNames,
  errorBody,
  type ErrorCode,
  type ErrorFields,
  grantInputSchema,
  idSchema,
  parseGrantInput,
  urlSchema,
} from './grants.ts'
import { createJump } from './jump.ts'
import type { HttpConfig } from './kinds/http.ts'
import { driverOf } from './kinds/http-auth/index.ts'
import { builtinKinds } from './kinds/index.ts'
import type { CompiledResource, GrantInput, GrantSpec, HostCatalog, KindEnv, ResolvedAuth } from './kinds/types.ts'
import { say } from './messages.ts'
import { createCa, createProxy, Refusal } from './proxy.ts'
import { addSubscription, removeSubscription, sendPush, vapidKeys } from './push.ts'
import { newSshKey } from './sshkey.ts'
import { createStore, openStore, type PushSubscriptionRecord, type Store, type Vault } from './store.ts'

export { idSchema }

const sshKeySchema = z
  .string()
  .trim()
  .regex(/^(ssh-ed25519|ecdsa-sha2-nistp(256|384|521)) [A-Za-z0-9+/=]+( [^\r\n]*)?$/, say('bad_ssh_key'))
const durationSchema = z.enum(durationNames).default('2h')
const adminDurationSchema = z.enum([...durationSchema.unwrap().options, 'permanent']).default('2h')
const requestLifetime = 2 * 3600_000
const agentIdleLimit = 7 * 86_400_000

// Item kinds a sandbox host may declare it enforces.
const hostKinds = ['secret', 'site', 'folder', 'mcp', 'ext'] as const
// SHA-256 of the empty string: what a setup that never wrote its token file sends.
const emptyHash = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'
const hashSchema = z
  .string()
  .regex(/^[a-f0-9]{64}$/, say('bad_token_hash'))
  .refine((value) => value !== emptyHash, say('empty_token_hash'))

export const groupDescriptionSchema = z
  .string()
  .trim()
  .max(200)
  .regex(/^[^\r\n]*$/)
  .optional()
export const groupItemsSchema = z.array(
  grantInputSchema.refine(
    (item) => !(typeof item === 'string' && item.trim().startsWith('group:')),
    'Groups cannot contain groups',
  ),
)
export const groupsSchema = z.record(
  idSchema,
  z.object({ description: groupDescriptionSchema, items: groupItemsSchema }),
)
export const hostSchema = z.object({
  id: idSchema,
  name: z.string().trim().min(1).max(100),
  kinds: z.array(z.enum(hostKinds)).max(hostKinds.length),
  tokenHash: hashSchema,
  source: z.string(),
  registeredAt: z.number(),
})
const reasonSchema = z.string().trim().min(1).max(500)

export const identityFields = {
  label: { from: 'self', max: 200, say: 'name' },
  agent: { from: 'self', max: 120, say: 'says it is' },
  title: { from: 'self', max: 60, say: 'task' },
  source: { from: 'known', say: 'from' },
  via: { from: 'known', say: 'via' },
  key: { from: 'known', say: 'key' },
} as const
const selfReported = (field: 'label' | 'agent' | 'title') =>
  z
    .string()
    .trim()
    .min(1)
    .max(identityFields[field].max)
    .refine((text) => !/[\p{Cc}\p{Cf}]/u.test(text), say('invisible_characters'))
export const titleSchema = selfReported('title')
export const identitySchema = z.object({
  label: selfReported('label'),
  agent: selfReported('agent').default('unknown'),
})
export const hostAgentSchema = identitySchema.extend({
  launched: z
    .array(
      z
        .string()
        .trim()
        .regex(/^ext:[a-zA-Z0-9_-]{1,64}$/, say('launch_extensions')),
    )
    .max(50)
    .default([]),
  template: idSchema.optional(),
})
export const requestSchema = z.object({
  want: z.array(grantInputSchema).min(1).max(50),
  reason: reasonSchema,
  duration: durationSchema,
  sshKey: sshKeySchema.optional(),
})
export const enrollSchema = identitySchema
  .extend({
    tokenHash: hashSchema,
    want: z.array(grantInputSchema).max(50).default([]),
    reason: reasonSchema.optional(),
    duration: durationSchema,
    sshKey: sshKeySchema.optional(),
  })
  .refine((value) => value.want.length === 0 || value.reason, {
    message: say('reason_required'),
    path: ['reason'],
  })
const listSchema = z.union([z.string(), z.array(z.string())]).transform((value) => [value].flat())
export const newPasswordSchema = z
  .object({ password: z.string().min(8, 'Use at least 8 characters.'), confirm: z.string() })
  .refine((value) => value.password === value.confirm, { message: 'The two passwords differ.', path: ['confirm'] })

const tierNames = ['routine', 'notable', 'sensitive'] as const
export const configSchema = z.object({
  resources: z.record(idSchema, z.object({ kind: z.string() }).catchall(z.unknown())).default({}),
  groups: groupsSchema.default({}),
  tiers: z.record(z.string().min(1), z.enum(tierNames)).default({}),
})
export const decisionSchema = z.object({
  duration: adminDurationSchema,
  items: listSchema.default([]),
  shown: listSchema,
})

export type OwnerConfig = z.infer<typeof configSchema>
export type Group = z.infer<typeof groupsSchema>[string]
export type Host = z.infer<typeof hostSchema>
export type { HostCatalog }

type Usage = { uses: number; lastUsedAt: number | null }
type Counts = { refused: number; blocked: number; lastRefusal?: string }
export const noCounts = (): Counts => ({ refused: 0, blocked: 0 })

export type Agent = Usage & {
  counts: Counts
  id: string
  status: 'enrolled' | 'revoked'
  tokenHash: string
  label: string
  title?: string
  agent: string
  source: string
  host?: string
  launched?: string[]
  template?: string
  sshKey?: string
  createdAt: number
  lastSeen: number
}

type Enforcement = 'enforced' | 'sent' | 'host-offline'
export type GrantView = Approval & {
  label: string
  agent: string
  enforcement: Enforcement
  detail: ReturnType<Engine['describe']>
}
export type Connection = {
  ws: WSContext
  applied: Set<string>
  catalog?: HostCatalog
}
type VaultState = { state: 'unset' } | { state: 'locked' } | { state: 'unlocked'; store: Store }
type AgentView = Agent & { sandboxHost?: string; grants: number; requests: number; granted: number; denied: number }
export type View = {
  hosts: (Host & { grant?: string })[]
  agents: AgentView[]
  cards: ReturnType<Engine['cards']>
  grants: GrantView[]
  sessions: { id: string; agent: string; what: string; started: number }[]
}
export type LogEntry = { time: string; event: string; agent?: string; label?: string; [field: string]: unknown }

type Caller = { role: 'host'; host: Host } | { role: 'agent'; agent: Agent }
export type Env = { Variables: { caller: Caller } }
export const demoSecret = 'speaker-demo-credential-not-for-real-services'
export const hash = (value: string) => createHash('sha256').update(value).digest('hex')
export const same = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b))
export const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`

export function readConfig(environment: NodeJS.ProcessEnv = process.env) {
  return z
    .object({
      DATA_DIR: z.string().default('./data'),
      PORT: z.coerce.number().int().min(1).max(65535).default(3000),
      BIND: z.enum(['127.0.0.1', '0.0.0.0']).default('127.0.0.1'),
      PUBLIC_URL: urlSchema,
      PROXY_PORT: z.coerce.number().int().min(1).max(65535),
      SSH_PORT: z.coerce.number().int().min(1).max(65535),
      TRUSTED_PROXY: z.union([z.ipv4(), z.ipv6(), z.hostname()]).optional(),
      BROWSER_BROKER_URL: z.url().optional(),
      BROWSER_BROKER_TOKEN: z.string().min(32).optional(),
    })
    .refine((env) => !env.BROWSER_BROKER_URL === !env.BROWSER_BROKER_TOKEN, {
      message: 'Set both BROWSER_BROKER_URL and BROWSER_BROKER_TOKEN, or neither',
      path: ['BROWSER_BROKER_TOKEN'],
    })
    .parse(environment)
}

async function optionalFile(path: string | URL): Promise<string | undefined> {
  try {
    return await readFile(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}
export const save = (path: string, value: unknown) => writeFile(path, JSON.stringify(value, null, 2), { mode: 0o600 })
export const agentError = (
  c: Context,
  status: ContentfulStatusCode,
  error: ErrorCode,
  message: string,
  fields?: ErrorFields,
) => c.json(errorBody(error, message, fields), status)
export const invalid = (message: string, accepted?: string[], status: 400 | 404 = 400, next?: string) =>
  new HTTPException(status, {
    res: Response.json(
      errorBody(status === 404 ? 'not_found' : 'invalid', message, {
        ...(accepted ? { accepted } : {}),
        ...(next ? { next } : {}),
      }),
      { status },
    ),
    message,
  })

function compileResources(rawResources: Record<string, Record<string, unknown>>): Map<string, CompiledResource> {
  const next = new Map<string, CompiledResource>()
  for (const [kindName, kind] of Object.entries(builtinKinds)) {
    if (kind.singleton) next.set(kindName, kind.compile(kindName, {}, rawResources))
  }
  for (const [id, raw] of Object.entries(rawResources)) {
    const kindName = raw?.kind
    const kind =
      typeof kindName === 'string' && Object.hasOwn(builtinKinds, kindName) && !builtinKinds[kindName].singleton
        ? builtinKinds[kindName]
        : undefined
    if (!kind) throw new Error(`Unknown resource kind "${String(kindName)}" on "${id}"`)
    const parsed = kind.configSchema.parse(raw)
    next.set(id, kind.compile(id, parsed, rawResources))
  }
  return next
}

export async function createCore(config: ReturnType<typeof readConfig>) {
  const dataDir = resolve(config.DATA_DIR)
  const skill = await readFile(new URL('./speaker-creds/SKILL.md', import.meta.url), 'utf8')
  const enroll = await readFile(new URL('./speaker-creds/enroll.sh', import.meta.url), 'utf8')
  await mkdir(dataDir, { recursive: true, mode: 0o700 })
  const file = (name: string) => join(dataDir, name)
  const json = async (path: string | URL) => {
    const text = await optionalFile(path)
    return text === undefined ? undefined : JSON.parse(text)
  }

  const presets = ((await json(new URL('./presets.json', import.meta.url))) ?? {}) as Record<
    string,
    Record<string, unknown>
  >
  const configFile = file('config.json')
  const starter = async () => {
    const example = await json(new URL('./config.example.json', import.meta.url))
    if (example.resources?.demo) example.resources.demo.baseUrl = `http://127.0.0.1:${config.PORT}/_demo-upstream`
    return example
  }
  const stored = await json(configFile)
  const ownerConfig = configSchema.parse(stored ?? (await starter()))
  const saveConfig = () => save(configFile, ownerConfig)
  if (!stored) await saveConfig()
  const { groups } = ownerConfig
  const compiled = compileResources(ownerConfig.resources)
  const resourcesMap = (): Record<string, CompiledResource> => Object.fromEntries(compiled)

  const hostsFile = file('hosts.json')
  const storedHosts = z.array(hostSchema).parse(JSON.parse((await optionalFile(hostsFile)) ?? '[]'))
  const hosts = new Map<string, Host>(storedHosts.map((host) => [host.id, host]))
  const saveHosts = () => writeFile.sync(hostsFile, JSON.stringify([...hosts.values()], null, 2), { mode: 0o600 })

  const storeFile = file('store.json')
  let vault: VaultState = { state: (await optionalFile(storeFile)) === undefined ? 'unset' : 'locked' }
  const unlocked = () => {
    if (vault.state !== 'unlocked') throw new Error('Speaker is locked')
    return vault.store
  }
  const secretsOf = (credId: string): Record<string, string> =>
    vault.state === 'unlocked' && Object.hasOwn(vault.store.vault.credentials, credId)
      ? vault.store.vault.credentials[credId]
      : {}
  const saveSecrets = async (credId: string, next: Record<string, string>) => {
    const store = unlocked()
    if (Object.keys(next).length === 0) delete store.vault.credentials[credId]
    else store.vault.credentials[credId] = { ...next }
    await store.save()
  }
  const unlock = async (opened: Store) => {
    vault = { state: 'unlocked', store: opened }
    await jump.start(opened.vault.ssh)
  }
  const lockNotice = (base = config.PUBLIC_URL.replace(/\/$/, '')) =>
    vault.state === 'unlocked'
      ? undefined
      : vault.state === 'unset'
        ? { message: say('no_password'), tell_user: say('no_password_tell', { base }) }
        : { message: say('locked'), tell_user: say('locked_tell', { base }) }
  async function newVault(): Promise<Vault> {
    const created: Vault = { credentials: {}, ssh: newSshKey('speaker') }
    if (Object.hasOwn(ownerConfig.resources, 'demo')) created.credentials.demo = { token: demoSecret }
    return created
  }

  const sessions = new Map<string, number>()
  const agents = new Map<string, Agent>()
  const agentById = (id: string) => {
    const agent = agents.get(id)
    return agent?.status === 'enrolled' ? agent : undefined
  }
  const enrolled = () => [...agents.values()].filter((agent) => agent.status === 'enrolled')
  const agentByToken = (digest: string) => [...agents.values()].find((agent) => same(agent.tokenHash, digest))
  const resolveAgent = (
    token: string,
    source: string | undefined,
  ): { agent: Agent } | { refused: 'revoked' | 'unknown' } => {
    const agent = agentByToken(hash(token))
    if (agent?.status === 'revoked') return { refused: 'revoked' }
    if (!agent || agent.source !== source) return { refused: 'unknown' }
    agent.lastSeen = Date.now()
    return { agent }
  }
  const connections = new Map<string, Connection>()
  const rid = () => randomBytes(16).toString('hex')
  const tally = (agent: Agent, field: 'refused' | 'blocked', message: string) => {
    agent.counts[field]++
    agent.counts.lastRefusal = message
  }

  const auditFile = file('audit.jsonl')
  let auditBytes = statSync(auditFile, { throwIfNoEntry: false })?.size ?? 0
  const readLog = async (): Promise<LogEntry[]> =>
    (await Promise.all([`${auditFile}.1`, auditFile].map(optionalFile)))
      .flatMap((text) => (text ?? '').split('\n'))
      .flatMap((line) => {
        try {
          return [JSON.parse(line) as LogEntry]
        } catch {
          return []
        }
      })
      .reverse()
  const audit = (event: string, fields: Record<string, unknown> = {}) => {
    const who = typeof fields.agent === 'string' ? agentById(fields.agent) : undefined
    const entry: LogEntry = {
      time: new Date().toISOString(),
      event,
      ...fields,
      ...(who ? { label: who.label, agentName: who.agent } : {}),
    }
    const line = JSON.stringify(entry)
    console.log(line)
    appendFileSync(auditFile, `${line}\n`, { mode: 0o600 })
    if ((auditBytes += Buffer.byteLength(line) + 1) > 5 * 1024 * 1024) {
      renameSync(auditFile, `${auditFile}.1`)
      auditBytes = 0
    }
    if (['ssh_refused', 'secret_proxy_refused'].includes(event) && who)
      tally(who, 'blocked', String(fields.why ?? fields.reason))
  }

  const mcpTools = new Map<string, Set<string>>()
  async function resolveHttpAuth(id: string, grant?: Approval): Promise<ResolvedAuth> {
    const raw = ownerConfig.resources[id]
    if (raw?.kind !== 'http') throw new Error(`Resource "${id}" is not an http service`)
    const cfg = raw as unknown as HttpConfig
    const credId = cfg.credential ?? id
    const driver = driverOf(cfg.auth)
    if (!driver || !driver.ready(cfg.auth, secretsOf(credId))) throw new Error(`${id} has no credentials configured`)
    return driver.resolve({
      id,
      cfg: cfg.auth,
      secrets: secretsOf(credId),
      saveSecrets: (next) => saveSecrets(credId, next),
      grant,
      baseUrl: cfg.baseUrl,
      credId,
    })
  }
  async function listMcpTools(id: string) {
    const raw = ownerConfig.resources[id]
    if (raw?.kind !== 'http' || typeof raw.baseUrl !== 'string') throw new Error('MCP resource missing baseUrl')
    const auth = await resolveHttpAuth(id)
    const url = new URL(raw.baseUrl)
    const headers = new Headers()
    auth.apply(headers, url)
    const client = new Client({ name: 'speaker', version: '1' })
    const transport = new StreamableHTTPClientTransport(url, { requestInit: { headers, redirect: 'manual' } })
    const signal = AbortSignal.timeout(10_000)
    try {
      await client.connect(transport, { signal })
      const { tools } = await client.listTools({}, { signal })
      return new Set(tools.filter((tool) => tool.annotations?.readOnlyHint === true).map((tool) => tool.name))
    } finally {
      await transport.terminateSession().catch(() => undefined)
      await client.close().catch(() => undefined)
    }
  }
  async function mcpReadOnlyTools(id: string, body?: unknown): Promise<ReadonlySet<string>> {
    const msgs = body === undefined ? [] : Array.isArray(body) ? body : [body]
    if (msgs.some((m) => (m as { method?: unknown })?.method === 'tools/list')) mcpTools.delete(id)
    if (!mcpTools.has(id)) {
      try {
        const tools = await listMcpTools(id)
        mcpTools.set(id, tools)
        audit('mcp_tools_listed', { service: id, tools: tools.size })
      } catch {
        audit('mcp_tools_failed', { service: id })
      }
    }
    return mcpTools.get(id) ?? new Set()
  }

  const peerOf = (c: Context) =>
    (
      c.env as { incoming?: { socket?: { remoteAddress?: string } } } | undefined
    )?.incoming?.socket?.remoteAddress?.replace(/^::ffff:/, '')
  let proxyAddresses = new Set<string>()
  const resolveProxy = async (name = config.TRUSTED_PROXY) => {
    if (!name) return
    try {
      proxyAddresses = new Set(isIP(name) ? [name] : (await lookup(name, { all: true })).map(({ address }) => address))
    } catch (error) {
      audit('trusted_proxy_unresolved', { name, error: (error as NodeJS.ErrnoException).code ?? String(error) })
    }
  }
  await resolveProxy()
  if (config.TRUSTED_PROXY && !isIP(config.TRUSTED_PROXY)) setInterval(resolveProxy, 30_000).unref()
  const trusted = (peer: string | undefined) =>
    peer === undefined ? config.TRUSTED_PROXY === undefined : proxyAddresses.has(peer)
  const sourceOf = (c: Context) => {
    const peer = peerOf(c)
    if (peer === undefined) return 'unknown'
    if (!trusted(peer)) return peer
    const last = c.req
      .header('x-forwarded-for')
      ?.split(',')
      .at(-1)
      ?.trim()
      .replace(/^::ffff:/, '')
    return z.union([z.ipv4(), z.ipv6()]).safeParse(last).data ?? peer
  }
  const baseOf = (c: Context) => {
    const url = new URL(c.req.url)
    const proto = trusted(peerOf(c))
      ? z.enum(['http', 'https']).safeParse(c.req.header('x-forwarded-proto')).data
      : undefined
    return `${proto ?? url.protocol.slice(0, -1)}://${url.host}`
  }

  const hostOf = (agent: { host?: string }) => (agent.host ? hosts.get(agent.host) : undefined)
  const hostGrantSpec = (id: string): GrantSpec => ({ resource: 'host', action: 'approve', params: { id } })
  const hostGrant = (id: string) => engine.coveringGrant(id, hostGrantSpec(id))
  const allowedKinds = (agent: Agent): string[] => [
    ...new Set(['http', 'ssh', 'folder', 'browser', 'secret', ...(hostOf(agent)?.kinds ?? [])]),
  ]
  const parseWants = (wants: GrantInput[]): GrantSpec[] =>
    wants.flatMap((want) => parseGrantInput(want, resourcesMap(), ownerConfig.groups))

  const jump = createJump({
    host: config.BIND,
    port: config.SSH_PORT,
    agent: agentById,
    grants: () => engine.grants(),
    resources: () => ownerConfig.resources,
    saveResource: (id, cfg) => saveResource(id, cfg),
    deleteResource: (id) => deleteResource(id),
    audit,
    expire: () => sweep(),
  })
  const syncJump = () => void jump.sync().catch(() => undefined)
  const browser = createBrowser({
    broker: config.BROWSER_BROKER_URL
      ? { url: config.BROWSER_BROKER_URL, token: config.BROWSER_BROKER_TOKEN ?? '' }
      : undefined,
    publicOrigin: new URL(config.PUBLIC_URL).origin,
    resources: () => ownerConfig.resources,
    wanted: (site) =>
      [...engine.approvals.values()].some(
        (a) =>
          a.kind === 'browser' &&
          a.grant.resource === site &&
          (a.state === 'pending' || engine.grants(a.subject).some((g) => g.id === a.id)),
      ),
    audit,
  })

  const kindEnv: KindEnv = {
    publicUrl: config.PUBLIC_URL,
    isUnlocked: () => vault.state === 'unlocked',
    secretsOf,
    saveSecrets,
    audit,
    agentById,
    hostCatalog: (hostId) => connections.get(hostId)?.catalog,
    resources: resourcesMap,
  }

  const engine = createEngine({
    kindEnv,
    tiers: () => ownerConfig.tiers,
    hasEnv: (id) => {
      const r = ownerConfig.resources[id]
      return Boolean(r && typeof r.env === 'string' && r.env.length > 0)
    },
    cardExtra(approval) {
      if (approval.kind !== 'host') return undefined
      const host = hosts.get(approval.subject)
      if (!host) return undefined
      const replaces = [...hosts.values()].filter(
        (o) => o.id !== host.id && o.name === host.name && o.source === host.source,
      )
      return replaces.length
        ? {
            warning: replaces
              .map(
                (o) =>
                  `Approving replaces the ${hostGrant(o.id) ? 'approved' : 'pending'} host ${o.name} registered ${new Date(o.registeredAt).toISOString()}: it and its agents are removed.`,
              )
              .join(' '),
          }
        : undefined
    },
    async onGranted(approval) {
      if (approval.kind === 'ssh' || approval.kind === 'folder') await jump.sync()
      if (approval.kind === 'host') {
        const host = hosts.get(approval.subject) as Host
        audit('host_approved', { host: host.id })
        for (const old of [...hosts.values()])
          if (old.id !== host.id && old.name === host.name && old.source === host.source) {
            engine.endSubject(old.id)
            audit('host_replaced', { host: old.id, by: host.id, name: old.name })
          }
        saveHosts()
      }
    },
    onEnded(approval) {
      if (approval.kind !== 'host') return
      const host = hosts.get(approval.subject)
      if (!host) return
      hosts.delete(host.id)
      for (const agent of enrolled()) if (agent.host === host.id) endAgent(agent.id)
      connections.get(host.id)?.ws.close(1008, 'removed')
      saveHosts()
      audit('host_removed', { host: host.id })
    },
    audit,
    changed: () => push(),
    subjects: {
      agent: {
        durations: [...durationNames, 'permanent'],
        wait: requestLifetime,
        field: 'agent',
        exists: (id) => agentById(id) !== undefined,
        who(id) {
          const agent = agentById(id)
          return agent
            ? {
                label: agent.label,
                agent: agent.agent,
                via: hostOf(agent)?.name,
                source: agent.source,
                key: agent.tokenHash.slice(0, 8),
                at: agent.createdAt,
              }
            : { label: 'Unknown agent', source: '' }
        },
      },
      host: {
        durations: ['permanent'],
        wait: Number.POSITIVE_INFINITY,
        field: 'host',
        exists: (id) => hosts.has(id),
        who(id) {
          const host = hosts.get(id)
          return { label: `Sandbox host ${host?.name ?? id}`, source: host?.source ?? '', at: host?.registeredAt }
        },
      },
    },
  })

  async function saveResource(id: string, cfg: Record<string, unknown>, secrets?: Record<string, string>) {
    idSchema.parse(id)
    const kindName = cfg.kind
    const kind =
      typeof kindName === 'string' && Object.hasOwn(builtinKinds, kindName) && !builtinKinds[kindName].singleton
        ? builtinKinds[kindName]
        : undefined
    if (!kind) throw new HTTPException(400, { message: `Unknown resource kind "${String(kindName)}"` })
    const parsed = kind.configSchema.parse(cfg) as Record<string, unknown>
    const storedCfg = { kind: kind.kind, ...parsed }
    const nextResources = { ...ownerConfig.resources, [id]: storedCfg }
    const nextCompiled = compileResources(nextResources)

    if (secrets !== undefined) {
      const credId = typeof parsed.credential === 'string' ? parsed.credential : id
      let nextSecrets = secrets
      if (Object.keys(secrets).length > 0) {
        const schema = kind.kind === 'http' ? driverOf((parsed as HttpConfig).auth)?.secretsSchema : kind.secretsSchema
        if (schema)
          nextSecrets = Object.fromEntries(
            Object.entries(schema.parse(secrets)).filter((entry): entry is [string, string] => entry[1] !== undefined),
          )
      }
      await saveSecrets(credId, nextSecrets)
    }

    ownerConfig.resources[id] = storedCfg
    compiled.clear()
    for (const [k, v] of nextCompiled) compiled.set(k, v)
    mcpTools.delete(id)
    await saveConfig()
    audit('resource_saved', { resource: id, kind: kind.kind })
    engine.reconcile()
  }

  async function deleteResource(id: string) {
    if (!Object.hasOwn(ownerConfig.resources, id)) throw new HTTPException(404, { message: `Unknown resource "${id}"` })
    const removed = ownerConfig.resources[id]
    const nextResources = { ...ownerConfig.resources }
    delete nextResources[id]
    const nextCompiled = compileResources(nextResources)
    delete ownerConfig.resources[id]
    compiled.clear()
    for (const [k, v] of nextCompiled) compiled.set(k, v)
    mcpTools.delete(id)
    const credId = typeof removed.credential === 'string' ? removed.credential : id
    const stillUsed = Object.entries(nextResources).some(
      ([otherId, r]) => (typeof r.credential === 'string' ? r.credential : otherId) === credId,
    )
    if (!stillUsed && vault.state === 'unlocked' && Object.hasOwn(vault.store.vault.credentials, credId)) {
      delete vault.store.vault.credentials[credId]
      await vault.store.save()
    }
    await saveConfig()
    audit('resource_deleted', { resource: id })
    engine.reconcile()
  }

  function sweep() {
    const now = Date.now()
    for (const [id, end] of sessions) if (end <= now) sessions.delete(id)
    engine.sweep()
    browser.sweep()
    for (const agent of enrolled())
      if (now - agent.lastSeen > agentIdleLimit && !engine.grants(agent.id).length) agents.delete(agent.id)
  }

  const askHost = (id: string) => engine.request('host', id, [hostGrantSpec(id)], { reason: '', duration: 'permanent' })
  const registerHost = (host: Host) => {
    hosts.set(host.id, host)
    askHost(host.id)
    saveHosts()
  }

  const snapshot = (hostId: string) => ({
    type: 'snapshot',
    grants: engine
      .grants()
      .filter((grant) => {
        if (agentById(grant.subject)?.host !== hostId) return false
        const res = compiled.get(grant.grant.resource)
        return res !== undefined && res.where !== 'speaker'
      })
      .map((grant) => {
        const res = compiled.get(grant.grant.resource)!
        const snap = res.hostSnapshot?.(grant, kindEnv) ?? {}
        return {
          ...snap,
          id: grant.id,
          agentId: grant.subject,
          item: grant.item,
          grant: grant.grant,
          expiresAt: grant.expiresAt,
        }
      }),
    requests: [...engine.requests.values()]
      .filter((request) => agentById(request.subject)?.host === hostId)
      .map((request) => ({
        id: request.id,
        agentId: request.subject,
        status: engine.statusOf(request),
        what: engine.outcomeOf(request).pending.join(', '),
        reason: request.reason,
      })),
  })

  const eventListeners = new Set<() => void>()
  const onChange = (listener: () => void) => {
    eventListeners.add(listener)
    return () => void eventListeners.delete(listener)
  }
  const notifiedCards = new Set<string>(engine.cards().map((card) => card.id))
  function notifyNewCards() {
    const cards = engine.cards()
    const currentIds = new Set(cards.map((card) => card.id))
    for (const id of notifiedCards) if (!currentIds.has(id)) notifiedCards.delete(id)
    if (vault.state !== 'unlocked') return
    const opened = vault.store
    for (const card of cards) {
      if (notifiedCards.has(card.id)) continue
      notifiedCards.add(card.id)
      if (!opened.vault.pushSubscriptions?.length) continue
      const body = card.items.map((i) => i.item).join(', ')
      void sendPush(
        opened,
        config.PUBLIC_URL,
        {
          title: `${card.who.label} asks for access`,
          body: card.reason ? `${body} — ${card.reason}` : body,
          url: `/admin#request-${card.id}`,
          tag: `speaker-${card.id}`,
        },
        (endpoint, error) => audit('push_failed', { endpoint, error }),
      )
    }
  }
  function push() {
    syncJump()
    for (const [id, { ws }] of connections) ws.send(JSON.stringify(snapshot(id)))
    for (const listener of eventListeners) listener()
    notifyNewCards()
  }
  for (const id of hosts.keys()) askHost(id)

  const vapidPublicKey = async () => (await vapidKeys(unlocked())).publicKey
  const addPushSubscription = (sub: PushSubscriptionRecord) => addSubscription(unlocked(), sub)
  const removePushSubscription = (endpoint: string) => removeSubscription(unlocked(), endpoint)
  const pushSubscriptionCount = () =>
    vault.state === 'unlocked' ? (vault.store.vault.pushSubscriptions?.length ?? 0) : 0
  const sendTestPush = async () => {
    const opened = unlocked()
    if (!opened.vault.pushSubscriptions?.length) throw new HTTPException(409, { message: 'No push devices enabled' })
    const errors: string[] = []
    await sendPush(
      opened,
      config.PUBLIC_URL,
      {
        title: 'Speaker test notification',
        body: 'Push notifications are working on this device.',
        url: '/admin',
        tag: 'speaker-test',
      },
      (endpoint, error) => {
        errors.push(error)
        audit('push_failed', { endpoint, error })
      },
    )
    if (errors.length) throw new HTTPException(502, { message: `Push failed: ${errors[0]}` })
  }
  setInterval(() => {
    sweep()
    push()
  }, 10_000).unref()

  let authority: Promise<{ cert: string; key: string }> | undefined
  const certificateAuthority = () => {
    const opened = unlocked()
    authority ??= (async () => {
      if (!opened.vault.ca) {
        opened.vault.ca = await createCa()
        await opened.save()
      }
      return opened.vault.ca
    })().catch((error) => {
      authority = undefined
      throw error
    })
    return authority
  }
  const useOf = (target: Usage) => {
    target.uses++
    target.lastUsedAt = Date.now()
  }
  const enforcementOf = (grant: Approval): Enforcement => {
    const hostId = agentById(grant.subject)?.host
    const where = compiled.get(grant.grant.resource)?.where
    if (!hostId || where !== 'host') return 'enforced'
    const connection = connections.get(hostId)
    if (!connection) return 'host-offline'
    return connection.applied.has(grant.id) ? 'enforced' : 'sent'
  }
  const view = (): View => ({
    hosts: [...hosts.values()].map((host) => ({ ...host, grant: hostGrant(host.id)?.id })),
    agents: enrolled().map((agent) => {
      const outcomes = [...engine.requests.values()].filter((r) => r.subject === agent.id).map(engine.outcomeOf)
      const items = (field: 'granted' | 'denied') => outcomes.flatMap((o) => o[field]).length
      return {
        ...agent,
        sandboxHost: hostOf(agent)?.name,
        grants: engine.grants(agent.id).length,
        requests: outcomes.length,
        granted: items('granted'),
        denied: items('denied'),
      }
    }),
    cards: engine.cards(),
    grants: engine
      .grants()
      .filter((grant) => grant.subjectType === 'agent')
      .map((grant) => {
        const agent = agentById(grant.subject)
        return {
          ...grant,
          label: agent?.label ?? '',
          agent: agent?.agent ?? '',
          enforcement: enforcementOf(grant),
          detail: engine.describe(grant),
        }
      }),
    sessions: jump.sessions(),
  })
  const setTitles = (hostId: string, titles: Record<string, string>) => {
    for (const [id, title] of Object.entries(titles)) {
      const agent = agentById(id)
      if (agent?.host === hostId) agent.title = title
    }
  }
  function endAgent(id: string) {
    const agent = agentById(id)
    if (!agent) throw new HTTPException(404, { message: 'Agent not found' })
    agent.status = 'revoked'
    engine.endSubject(id)
    audit('agent_revoked', { agent: id, label: agent.label })
  }

  const proxy = createProxy({
    authenticate(token, source) {
      const notice = lockNotice()
      if (notice) throw new Refusal(503, say('proxy_locked', notice))
      const found = resolveAgent(token, source)
      if ('agent' in found) return { agent: found.agent.id }
      if (found.refused === 'revoked') throw new Refusal(403, say('proxy_revoked'))
      throw new Refusal(407, say('proxy_unknown_token'))
    },
    grants(agentId) {
      return engine
        .grants(agentId)
        .filter((a) => a.kind === 'http' && a.proxyPlaceholder)
        .flatMap((approval) => {
          const raw = ownerConfig.resources[approval.grant.resource]
          if (raw?.kind !== 'http') return []
          const cfg = raw as unknown as HttpConfig
          if (!cfg.hosts?.length) return []
          const credId = cfg.credential ?? approval.grant.resource
          const driver = driverOf(cfg.auth)
          if (!driver || !driver.ready(cfg.auth, secretsOf(credId))) return []
          return [
            {
              approval,
              cfg,
              hosts: cfg.hosts,
              placeholder: approval.proxyPlaceholder!,
              ...(cfg.auth.type === 'header' ? { headerName: cfg.auth.headerName.toLowerCase() } : {}),
              resolveAuth: () => resolveHttpAuth(approval.grant.resource, approval),
              readOnlyTools: (body?: unknown) =>
                cfg.mcp ? mcpReadOnlyTools(approval.grant.resource, body) : Promise.resolve(undefined),
            },
          ]
        })
    },
    allowsSite: (agentId, host) =>
      engine
        .grants(agentId)
        .some((a) => a.kind === 'site' && typeof a.grant.params.host === 'string' && covers(a.grant.params.host, host)),
    ca: certificateAuthority,
    log: audit,
    onGrantUsed(approval, agentId) {
      useOf(approval)
      const agent = agentById(agentId)
      if (agent) useOf(agent)
    },
  })

  const createOwnerStore = (password: string) =>
    engine.serial(async () => {
      if (vault.state !== 'unset') throw new HTTPException(409, { message: 'The owner password is already set' })
      await unlock(await createStore(storeFile, password, await newVault()))
    })
  const signIn = async (password: string) => {
    const opened = await openStore(storeFile, password)
    if (vault.state === 'locked') await unlock(opened)
  }
  const checkPassword = (password: string) => openStore(storeFile, password)

  watchFile(configFile, { interval: 2_000 }, async (now) => {
    if (!now.mtimeMs) return
    try {
      const next = configSchema.parse(await json(configFile))
      if (isDeepStrictEqual(next, ownerConfig)) return
      const nextCompiled = compileResources(next.resources)
      for (const key of ['resources', 'groups', 'tiers'] as const) {
        for (const name of Object.keys(ownerConfig[key])) delete ownerConfig[key][name]
        Object.assign(ownerConfig[key], next[key])
      }
      compiled.clear()
      for (const [k, v] of nextCompiled) compiled.set(k, v)
      mcpTools.clear()
      engine.reconcile()
      audit('config_reloaded')
    } catch (error) {
      audit('config_reload_failed', { why: String(error) })
    }
  }).unref()

  return {
    config,
    skill,
    enroll,
    presets,
    ownerConfig,
    resources: () => ownerConfig.resources,
    compiled,
    compiledResources: resourcesMap,
    groups,
    kinds: builtinKinds,
    kindEnv,
    hosts,
    agents,
    agentById,
    agentByToken,
    resolveAgent,
    engine,
    connections,
    sessions,
    readLog,
    mcpReadOnlyTools,
    resolveHttpAuth,
    jump,
    browser,
    proxy,
    get vault() {
      return vault
    },
    unlocked,
    secretsOf,
    saveSecrets,
    saveResource,
    deleteResource,
    saveConfig,
    lockNotice,
    createOwnerStore,
    signIn,
    checkPassword,
    audit,
    rid,
    sweep,
    onChange,
    vapidPublicKey,
    addPushSubscription,
    removePushSubscription,
    pushSubscriptionCount,
    sendTestPush,
    syncJump,
    snapshot,
    allowedKinds,
    parseWants,
    certificateAuthority,
    useOf,
    tally,
    hostGrant,
    registerHost,
    sourceOf,
    baseOf,
    enforcementOf,
    view,
    setTitles,
    endAgent,
  }
}
export type Core = Awaited<ReturnType<typeof createCore>>
