import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { lookup } from 'node:dns/promises'
import { appendFileSync, renameSync, statSync, unwatchFile, watchFile } from 'node:fs'
import { mkdir, readdir, readFile, stat } from 'node:fs/promises'
import { isIP } from 'node:net'
import { join, resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import type { Context } from 'hono'
import { HTTPException } from 'hono/http-exception'
import type { ContentfulStatusCode } from 'hono/utils/http-status'
import writeFile from 'write-file-atomic'
import { z } from 'zod'
import { createBrowser } from './browser.ts'
import { type Approval, createEngine, type Engine } from './engine.ts'
import {
  durationNames,
  errorBody,
  type ErrorCode,
  type ErrorFields,
  grantInputSchema,
  idSchema,
  parseGrantInput,
  urlSchema,
} from './grants.ts'
import { createEmitter, type Feature } from './features.ts'
import { createHostLink } from './host-link.ts'
import { createJump } from './jump.ts'
import { builtinKinds } from './kinds/index.ts'
import type { CompiledResource, GrantInput, GrantSpec, HostCatalog, KindEnv } from './kinds/types.ts'
import { say } from './messages.ts'
import { createPush } from './push.ts'
import { newSshKey } from './sshkey.ts'
import { createStore, openStore, type Store, type Vault } from './store.ts'

export { idSchema }

const sshKeySchema = z
  .string()
  .trim()
  .regex(/^(ssh-ed25519|ecdsa-sha2-nistp(256|384|521)) [A-Za-z0-9+/=]+( [^\r\n]*)?$/, say('bad_ssh_key'))
const durationSchema = z.enum(durationNames).default('2h')
const adminDurationSchema = z.enum([...durationSchema.unwrap().options, 'permanent']).default('2h')
const agentIdleLimit = 7 * 86_400_000

// Item kinds a sandbox host may declare it enforces.
const hostKinds = ['secret', 'site', 'folder', 'mcp', 'ext', 'schedule'] as const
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
const groupsSchema = z.record(idSchema, z.object({ description: groupDescriptionSchema, items: groupItemsSchema }))
export const hostSchema = z.object({
  id: idSchema,
  name: z.string().trim().min(1).max(100),
  kinds: z.array(z.enum(hostKinds)).max(hostKinds.length),
  tokenHash: hashSchema,
  source: z.string(),
  registeredAt: z.number(),
})
const reasonSchema = z.string().trim().min(1).max(500)

const identityFields = {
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
const identitySchema = z.object({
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
  startupNeeds: z.array(grantInputSchema).max(50).default([]),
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
  // Optional parts the owner can turn off.
  features: z.object({ push: z.boolean().default(true) }).prefault({}),
})
export const decisionSchema = z.object({
  duration: adminDurationSchema,
  items: listSchema.default([]),
  shown: listSchema,
})

type OwnerConfig = z.infer<typeof configSchema>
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
  startupNeeds?: GrantSpec[]
  sshKey?: string
  createdAt: number
  lastSeen: number
}

type GrantView = Approval & {
  item: string
  label: string
  agent: string
  detail: ReturnType<Engine['describe']>
}
type VaultState = { state: 'unset' } | { state: 'locked' } | { state: 'unlocked'; store: Store }
type AgentView = Agent & { sandboxHost?: string; requests: number; granted: number; denied: number }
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
      // Where the owner's config.json lives, if not in DATA_DIR: the install folder's speaker/ directory.
      CONFIG_FILE: z.string().optional(),
      PORT: z.coerce.number().int().min(1).max(65535).default(3000),
      BIND: z.enum(['127.0.0.1', '0.0.0.0']).default('127.0.0.1'),
      PUBLIC_URL: urlSchema,
      PROXY_PORT: z.coerce.number().int().min(1).max(65535).optional(),
      SSH_PORT: z.coerce.number().int().min(1).max(65535),
      ENROLL_TOKEN: z.string().min(16).optional(),
      TRUSTED_PROXY: z
        .string()
        .min(1)
        .refine(
          (value) =>
            value === 'fly' ||
            value
              .split(',')
              .map((s) => s.trim())
              .filter(Boolean)
              .every((entry) => z.union([z.ipv4(), z.ipv6(), z.hostname()]).safeParse(entry).success),
          'TRUSTED_PROXY must be "fly" or a comma-separated list of IPs/hostnames',
        )
        .optional(),
      // A file holding a 32-byte key that unlocks the store without the password (see the README).
      UNLOCK_KEY_FILE: z.string().min(1).optional(),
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
export const save = (path: string, value: unknown, mode = 0o600) =>
  writeFile(path, JSON.stringify(value, null, 2), { mode })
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

function compileResources(input: OwnerConfig['resources']) {
  const resources: OwnerConfig['resources'] = Object.fromEntries(
    Object.entries(input).map(([id, raw]) => {
      if (Object.hasOwn(builtinKinds, id) && builtinKinds[id].singleton) throw new Error(`Reserved resource id "${id}"`)
      const kind = Object.hasOwn(builtinKinds, raw.kind) ? builtinKinds[raw.kind] : undefined
      if (!kind || kind.singleton) throw new Error(`Unknown resource kind "${raw.kind}" on "${id}"`)
      const notes = typeof raw.notes === 'string' ? { notes: raw.notes } : {}
      return [id, { ...notes, ...(kind.configSchema.parse(raw) as Record<string, unknown>), kind: raw.kind }]
    }),
  )
  const compiled = new Map<string, CompiledResource>()
  for (const [id, kind] of Object.entries(builtinKinds))
    if (kind.singleton) compiled.set(id, kind.compile(id, {}, resources))
  for (const [id, cfg] of Object.entries(resources))
    compiled.set(id, builtinKinds[cfg.kind].compile(id, cfg, resources))
  return { resources, compiled }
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

  // Setup's preset picker: presets.json plus the http resources of every pack (packs/*/pack.json).
  const presets = ((await json(new URL('./presets.json', import.meta.url))) ?? {}) as Record<
    string,
    Record<string, unknown>
  >
  const packsDir = new URL('../packs/', import.meta.url)
  for (const pack of await readdir(packsDir, { withFileTypes: true }))
    for (const [id, resource] of Object.entries(
      (await json(new URL(`${pack.name}/pack.json`, packsDir)))?.resources ?? {},
    ))
      if ((resource as { kind?: string }).kind === 'http') presets[id] = resource as Record<string, unknown>
  const configFile = config.CONFIG_FILE ? resolve(config.CONFIG_FILE) : file('config.json')
  const starter = async () => {
    const example = await json(new URL('./config.example.json', import.meta.url))
    if (example.resources?.demo) example.resources.demo.baseUrl = `http://127.0.0.1:${config.PORT}/_demo-upstream`
    return example
  }
  const stored = await json(configFile)
  const ownerConfig = configSchema.parse(stored ?? (await starter()))
  const initial = compileResources(ownerConfig.resources)
  let { compiled } = initial
  const installResources = (next: ReturnType<typeof compileResources>) => {
    ownerConfig.resources = next.resources
    compiled = next.compiled
  }
  installResources(initial)
  // 0644: no secrets in it, and the owner edits it by hand from the install folder.
  const saveConfig = () => save(configFile, ownerConfig, 0o644)
  if (!stored) await saveConfig()
  const { groups } = ownerConfig
  const resourcesMap = (): Record<string, CompiledResource> => Object.fromEntries(compiled)

  const hostsFile = file('hosts.json')
  const storedHosts = z.array(hostSchema).parse(JSON.parse((await optionalFile(hostsFile)) ?? '[]'))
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
    engine.reconcile()
    await emit('unlocked', opened.vault)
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
  const ownerListeners = new Set<() => void>()
  const ownerChanged = () => {
    for (const listener of ownerListeners) listener()
  }
  const onChange = (listener: () => void) => {
    ownerListeners.add(listener)
    return () => void ownerListeners.delete(listener)
  }
  const hostLink = createHostLink({
    agentById,
    agents: enrolled,
    endAgent: (id) => endAgent(id),
    stored: storedHosts,
    file: hostsFile,
    engine: () => engine,
    kindEnv: () => kindEnv,
    resourceOf: (id) => compiled.get(id),
    titleSchema,
    runFailed: (failure) => void emit('run:failed', failure),
    audit: (event, fields) => audit(event, fields),
    ownerChanged,
  })
  const { hosts } = hostLink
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
  async function listMcpTools(id: string) {
    const http = compiled.get(id)?.http
    if (!http?.config.baseUrl) throw new Error('MCP resource missing baseUrl')
    const auth = await http.resolveAuth(kindEnv)
    const url = new URL(http.config.baseUrl)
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
  const flyProxy = config.TRUSTED_PROXY === 'fly'
  const proxyEntries =
    config.TRUSTED_PROXY && !flyProxy
      ? config.TRUSTED_PROXY.split(',')
          .map((s) => s.trim())
          .filter(Boolean)
      : []
  let proxyAddresses = new Set<string>()
  const resolveProxy = async () => {
    if (!proxyEntries.length) return
    const next = new Set<string>()
    for (const name of proxyEntries) {
      try {
        if (isIP(name)) next.add(name)
        else for (const { address } of await lookup(name, { all: true })) next.add(address)
      } catch (error) {
        audit('trusted_proxy_unresolved', { name, error: (error as NodeJS.ErrnoException).code ?? String(error) })
      }
    }
    if (next.size) proxyAddresses = next
  }
  await resolveProxy()
  const proxyTimer = proxyEntries.some((name) => !isIP(name)) ? setInterval(resolveProxy, 30_000).unref() : undefined
  const trusted = (peer: string | undefined) =>
    flyProxy ? true : peer === undefined ? config.TRUSTED_PROXY === undefined : proxyAddresses.has(peer)
  const ipSchema = z.union([z.ipv4(), z.ipv6()])
  const sourceOf = (c: Context) => {
    const peer = peerOf(c)
    if (peer === undefined) return 'unknown'
    if (!trusted(peer)) return peer
    if (flyProxy) {
      const flyIp = c.req
        .header('fly-client-ip')
        ?.trim()
        .replace(/^::ffff:/, '')
      const parsed = ipSchema.safeParse(flyIp).data
      if (parsed) return parsed
    }
    const last = c.req
      .header('x-forwarded-for')
      ?.split(',')
      .at(-1)
      ?.trim()
      .replace(/^::ffff:/, '')
    return ipSchema.safeParse(last).data ?? peer
  }
  const baseOf = (c: Context) => {
    const url = new URL(c.req.url)
    const proto = trusted(peerOf(c))
      ? z.enum(['http', 'https']).safeParse(c.req.header('x-forwarded-proto')).data
      : undefined
    return `${proto ?? url.protocol.slice(0, -1)}://${url.host}`
  }

  const hostOf = (agent: { host?: string }) => (agent.host ? hosts.get(agent.host) : undefined)
  // Singletons are enforced by a sandbox host, so an agent has them only if its host says so.
  const allowedKinds = (agent: Agent): string[] => [
    ...new Set([
      ...Object.values(builtinKinds).flatMap((kind) => (kind.singleton ? [] : [kind.kind])),
      ...(hostOf(agent)?.kinds ?? []),
    ]),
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
  const browser = createBrowser({
    broker: config.BROWSER_BROKER_URL
      ? { url: config.BROWSER_BROKER_URL, token: config.BROWSER_BROKER_TOKEN ?? '' }
      : undefined,
    publicOrigin: new URL(config.PUBLIC_URL).origin,
    secretsOf,
    granted: (site, id) =>
      engine.grants().some((a) => a.id === id && a.kind === 'browser' && a.grant.resource === site),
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
    cliProxy: config.PROXY_PORT !== undefined,
    isUnlocked: () => vault.state === 'unlocked',
    secretsOf,
    saveSecrets,
    audit,
    agentById,
    hostCatalog: hostLink.catalog,
    configOf: (id) => (Object.hasOwn(ownerConfig.resources, id) ? ownerConfig.resources[id] : undefined),
  }

  const engine = createEngine({
    kindEnv,
    resourceOf: (id) => compiled.get(id),
    tiers: () => ownerConfig.tiers,
    prepareGrant: async (approval) => {
      await emit('grant:prepare', approval)
    },
    cardExtra: hostLink.cardExtra,
    onGranted: (approval) => void emit('grant:granted', approval),
    onEnded: (approval) => void emit('grant:ended', approval),
    audit,
    grantChanged: (approval) => void emit('grant:changed', approval),
    requestCreated: (id) => void emit('request:created', id),
    changed() {
      hostLink.publish()
      ownerChanged()
    },
    subjects: {
      agent: {
        durations: [...durationNames, 'permanent'],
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
      host: hostLink.subject,
    },
  })

  async function saveResource(id: string, cfg: Record<string, unknown>, secrets?: Record<string, string>) {
    idSchema.parse(id)
    const kindName = z.string().parse(cfg.kind)
    const next = compileResources({ ...ownerConfig.resources, [id]: { ...cfg, kind: kindName } })
    const parsed = next.resources[id]
    const kind = builtinKinds[parsed.kind]

    if (secrets !== undefined) {
      const credId = typeof parsed.credential === 'string' ? parsed.credential : id
      let nextSecrets = secrets
      if (Object.keys(secrets).length > 0) {
        const schema = kind.secretsSchemaFor?.(parsed) ?? kind.secretsSchema
        if (schema)
          nextSecrets = Object.fromEntries(
            Object.entries(schema.parse(secrets)).filter((entry): entry is [string, string] => entry[1] !== undefined),
          )
      }
      if (kindName === 'browser' && nextSecrets.password) {
        if (new URL(String(parsed.startUrl)).protocol !== 'https:')
          throw new HTTPException(400, { message: 'A saved browser login requires an HTTPS start URL.' })
        nextSecrets.browserUrl = String(parsed.startUrl)
      }
      await saveSecrets(credId, nextSecrets)
    }

    installResources(next)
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
    installResources(compileResources(nextResources))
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

  // Refresh usage and session displays even when no approval changed.
  const ownerTimer = setInterval(() => {
    sweep()
    ownerChanged()
  }, 10_000).unref()

  // Reserve the call synchronously, after any credential lookup and before sending the request.
  const consume = (grant: Approval | undefined, agentId?: string, ambient = false) => {
    if (grant && !engine.live(grant)) return false
    for (const target of [grant, agentId && agentById(agentId)]) {
      if (!target) continue
      target.uses++
      target.lastUsedAt = Date.now()
    }
    if (!ambient && grant?.remaining !== undefined) {
      grant.remaining--
      ownerChanged()
    }
    return true
  }
  const view = (): View => ({
    hosts: [...hosts.values()].map((host) => ({ ...host, grant: hostLink.grant(host.id)?.id })),
    agents: enrolled().map((agent) => {
      const outcomes = [...engine.requests.values()].filter((r) => r.subject === agent.id).map(engine.outcomeOf)
      const items = (field: 'granted' | 'denied') => outcomes.flatMap((o) => o[field]).length
      return {
        ...agent,
        sandboxHost: hostOf(agent)?.name,
        requests: outcomes.length,
        granted: items('granted'),
        denied: items('denied'),
      }
    }),
    cards: engine.cards(),
    grants: engine
      .grants()
      .filter((grant) => grant.subjectType === 'agent' || grant.kind !== 'host')
      .map((grant) => {
        const agent = agentById(grant.subject)
        return {
          ...grant,
          item: grant.key,
          label: agent?.label ?? hosts.get(grant.subject)?.name ?? '',
          agent: agent?.agent ?? '',
          detail: engine.describe(grant),
        }
      }),
    sessions: jump.sessions(),
  })
  function endAgent(id: string) {
    const agent = agentById(id)
    if (!agent) throw new HTTPException(404, { message: 'Agent not found' })
    agent.status = 'revoked'
    engine.endSubject(id)
    audit('agent_revoked', { agent: id, label: agent.label })
  }

  const credentialProxy =
    config.PROXY_PORT === undefined
      ? undefined
      : (await import('./proxy.ts')).createCredentialProxy(config.PROXY_PORT, {
          unlocked,
          lockNotice,
          resolveAgent,
          grants: engine.grants,
          httpResource: (id) => compiled.get(id)?.http,
          kindEnv,
          mcpReadOnlyTools,
          audit,
          consume,
        })

  // List order is hook order. Delegation would join here, on 'grant:ended'.
  const features: Feature[] = [
    ...(credentialProxy
      ? [{ hooks: { 'grant:prepare': credentialProxy.prepareGrant, stop: credentialProxy.stop } }]
      : []),
    { hooks: jump.hooks, adminRoutes: (admin, fields) => jump.routes(admin, fields, engine.reconcile) },
    { hooks: { stop: browser.stop }, adminRoutes: browser.routes },
    createPush({
      enabled: () => ownerConfig.features.push,
      publicUrl: config.PUBLIC_URL,
      unlocked,
      store: () => (vault.state === 'unlocked' ? vault.store : undefined),
      cards: () => engine.cards(),
      audit,
    }),
    { hooks: hostLink.hooks },
  ]
  const emit = createEmitter(features)

  const stateFile = file('state.json')
  const persistState = () => {
    const snapshot = {
      agents: [...agents.values()],
      approvals: [...engine.approvals.values()].filter(
        (a) => (a.subjectType === 'agent' || a.subjectType === 'host') && a.kind !== 'browser' && engine.live(a),
      ),
    }
    try {
      writeFile.sync(stateFile, JSON.stringify(snapshot, null, 2), { mode: 0o600 })
    } catch {
      // Ignore if DATA_DIR was removed during teardown
    }
  }
  try {
    const savedState = (await json(stateFile)) as { agents?: Agent[]; approvals?: Approval[] } | undefined
    if (savedState) {
      for (const agent of savedState.agents ?? []) agents.set(agent.id, agent)
      for (const approval of savedState.approvals ?? []) {
        if (
          (approval.subjectType === 'host'
            ? hostLink.hosts.has(approval.subject)
            : approval.subjectType === 'agent' && agents.get(approval.subject)?.status === 'enrolled') &&
          approval.kind !== 'browser' &&
          compiled.has(approval.grant.resource) &&
          engine.live(approval)
        )
          engine.approvals.set(approval.id, approval)
      }
    }
  } catch (error) {
    audit('state_load_failed', { why: String(error) })
  }
  hostLink.askAll()
  ownerListeners.add(() => void persistState())

  const createOwnerStore = (password: string) =>
    engine.serial(async () => {
      if (vault.state !== 'unset') throw new HTTPException(409, { message: 'The owner password is already set' })
      await unlock(await createStore(storeFile, password, await newVault()))
    })
  // The unlock key file: 32 bytes, or undefined when no file is set. A set but unreadable file throws.
  const unlockKey = async () =>
    config.UNLOCK_KEY_FILE === undefined ? undefined : await readFile(config.UNLOCK_KEY_FILE)
  const signIn = async (password: string) => {
    const opened = await openStore(storeFile, password)
    if (vault.state === 'locked') await unlock(opened)
    // Keep the second slot in step with the config: this password sign-in is the only time it changes.
    const live = unlocked()
    const key = await unlockKey().catch(() => undefined)
    if (key?.length === 32) {
      await live.setAutoKey(key)
      audit('auto_unlock_set', { file: config.UNLOCK_KEY_FILE })
    } else if (config.UNLOCK_KEY_FILE === undefined && live.hasAuto) {
      await live.setAutoKey(undefined)
      audit('auto_unlock_removed')
    }
  }
  // While locked, look for the unlock key file every 2 s. A key that fails is reported once per file change.
  let failedAt = 0
  const autoTimer = setInterval(async () => {
    if (vault.state === 'unlocked') return clearInterval(autoTimer)
    if (vault.state !== 'locked' || !config.UNLOCK_KEY_FILE) return
    try {
      const { mtimeMs } = await stat(config.UNLOCK_KEY_FILE)
      if (mtimeMs === failedAt) return
      failedAt = mtimeMs
      const opened = await openStore(storeFile, (await unlockKey())!)
      if (vault.state === 'locked') {
        await unlock(opened)
        audit('auto_unlocked')
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') audit('auto_unlock_failed', { why: String(error) })
      else failedAt = 0
    }
  }, 2_000).unref()
  const checkPassword = (password: string) => openStore(storeFile, password)

  const reload = async (now: { mtimeMs: number }) => {
    if (!now.mtimeMs) return
    try {
      const next = configSchema.parse(await json(configFile))
      const resources = compileResources(next.resources)
      if (isDeepStrictEqual({ ...next, resources: resources.resources }, ownerConfig)) return
      for (const key of ['groups', 'tiers', 'features'] as const) {
        const target = ownerConfig[key] as Record<string, unknown>
        for (const name of Object.keys(target)) delete target[name]
        Object.assign(target, next[key])
      }
      installResources(resources)
      mcpTools.clear()
      engine.reconcile()
      audit('config_reloaded')
    } catch (error) {
      audit('config_reload_failed', { why: String(error) })
    }
  }
  watchFile(configFile, { interval: 2_000 }, reload).unref()

  return {
    config,
    skill,
    enroll,
    presets,
    ownerConfig,
    resources: () => ownerConfig.resources,
    get compiled() {
      return compiled
    },
    compiledResources: resourcesMap,
    groups,
    kinds: builtinKinds,
    kindEnv,
    hosts,
    features,
    agents,
    agentById,
    agentByToken,
    resolveAgent,
    persistState,
    engine,
    hostLink,
    sessions,
    readLog,
    mcpReadOnlyTools,
    jump,
    browser,
    credentialProxy,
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
    syncJump: jump.sync,
    allowedKinds,
    parseWants,
    consume,
    tally,
    hostGrant: hostLink.grant,
    registerHost: hostLink.register,
    sourceOf,
    baseOf,
    enforcementOf: hostLink.enforcement,
    view,
    endAgent,
    async stop() {
      clearInterval(ownerTimer)
      clearInterval(autoTimer)
      if (proxyTimer) clearInterval(proxyTimer)
      unwatchFile(configFile, reload)
      persistState()
      await emit('stop')
    },
  }
}
export type Core = Awaited<ReturnType<typeof createCore>>
