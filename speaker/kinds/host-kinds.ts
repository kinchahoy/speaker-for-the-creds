import { Cron } from 'croner'
import cronstrue from 'cronstrue'
import { z } from 'zod'
import { say } from '../messages.ts'
import type { CompiledResource, ParamSpec, ResourceKind } from './types.ts'

const singletonSchema = z.object({}).default({})
type SingletonCfg = z.infer<typeof singletonSchema>

const singleton = (opts: {
  kind: string
  title: string
  where: 'speaker' | 'host'
  listed: boolean
  actions: readonly [string, ...string[]]
  params: Record<string, ParamSpec>
  paramKey: 'host' | 'id'
  validateRequest?: ReturnType<ResourceKind<SingletonCfg>['compile']>['validateRequest']
  describe?: CompiledResource['describe']
  hostSnapshot?: CompiledResource['hostSnapshot']
}): ResourceKind<SingletonCfg> => ({
  kind: opts.kind,
  title: opts.title,
  where: opts.where,
  singleton: true,
  configSchema: singletonSchema,
  compile: (id) => ({
    id,
    kind: opts.kind,
    title: opts.title,
    listed: opts.listed,
    where: opts.where,
    actions: opts.actions,
    params: opts.params,
    admission: () => ({ to: 'ask' }),
    validateRequest: opts.validateRequest,
    describe:
      opts.describe ??
      ((grant) => {
        const target = String(grant.params[opts.paramKey] ?? '')
        const label = opts.kind === 'site' ? target : `${opts.kind}:${target}`
        return { summary: label, reach: [label] }
      }),
    ...(opts.where === 'host'
      ? {
          hostSnapshot:
            opts.hostSnapshot ?? ((approval) => ({ [opts.paramKey]: approval.grant.params[opts.paramKey] })),
        }
      : {}),
  }),
})

const inHostCatalog = (list: 'extensions' | 'mcps', what: string, kind: string) =>
  ((grant, agent, env) => {
    const id = String(grant.params.id ?? '')
    const items = (agent.host ? env.hostCatalog(agent.host)?.[list] : undefined) ?? []
    return items.some((entry) => entry.id === id)
      ? undefined
      : {
          message: say('not_offered', { item: `${kind}:${id}`, what, names: items.map((entry) => entry.id) }),
          next: say('catalog_hint'),
        }
  }) satisfies NonNullable<ReturnType<ResourceKind<SingletonCfg>['compile']>['validateRequest']>

export const siteKind = singleton({
  kind: 'site',
  title: 'Website egress',
  where: 'host',
  listed: true,
  actions: ['connect'],
  params: { host: { type: 'host', required: true } },
  paramKey: 'host',
})

export const extKind = singleton({
  kind: 'ext',
  title: 'Pi extension',
  where: 'host',
  listed: true,
  actions: ['use'],
  params: { id: { type: 'atom', required: true } },
  paramKey: 'id',
  validateRequest: inHostCatalog('extensions', 'Extensions', 'ext'),
  describe(grant, env, subject) {
    const id = String(grant.params.id ?? '')
    const hostId = subject ? env.agentById(subject)?.host : undefined
    const entry = hostId ? env.hostCatalog(hostId)?.extensions.find((e) => e.id === id) : undefined
    const sites = entry?.sites ?? []
    const item = `ext:${id}`
    return {
      summary: `${entry?.label ?? 'Pi extension'} · runs in the sandbox${sites.length ? ` · contacts ${sites.join(', ')}` : ''}`,
      reach: [item, ...sites],
    }
  },
})

export const mcpKind = singleton({
  kind: 'mcp',
  title: 'Host MCP server',
  where: 'host',
  listed: true,
  actions: ['use'],
  params: { id: { type: 'atom', required: true } },
  paramKey: 'id',
  validateRequest: inHostCatalog('mcps', 'MCP servers', 'mcp'),
  describe(grant, env, subject) {
    const id = String(grant.params.id ?? '')
    const hostId = subject ? env.agentById(subject)?.host : undefined
    const entry = hostId ? env.hostCatalog(hostId)?.mcps.find((m) => m.id === id) : undefined
    return {
      summary: `${entry?.label ?? 'MCP server'} · runs in the sandbox`,
      reach: [`mcp:${id}`],
    }
  },
})

export const hostKind = singleton({
  kind: 'host',
  title: 'Sandbox host',
  where: 'speaker',
  listed: false,
  actions: ['approve'],
  params: { id: { type: 'atom', required: true } },
  paramKey: 'id',
  describe: (grant) => {
    const label = `host:${String(grant.params.id ?? '')}`
    return { summary: label, reach: [label], tier: 'sensitive' }
  },
})

const cronOf = (grant: { params: Record<string, string | string[]> }) => [grant.params.cron].flat().join(' ')

// Holds no secret and proxies nothing: an approvable, expiring grant the sandbox host acts on (`cron` is five argv
// fields because params cannot hold spaces; `compactAt` is a digit string).
export const scheduleKind = singleton({
  kind: 'schedule',
  title: 'Scheduled agent',
  where: 'host',
  listed: true,
  actions: ['run'],
  params: {
    cron: { type: 'argv', required: true, example: ['0', '*/3', '*', '*', '*'] },
    mode: { type: 'atom', example: 'fresh' },
    compactAt: { type: 'atom', example: '60000' },
  },
  paramKey: 'id',
  hostSnapshot: (approval) => ({ ...approval.grant.params, mode: approval.grant.params.mode ?? 'fresh' }),
  validateRequest(grant) {
    const { cron, mode = 'fresh', compactAt } = grant.params
    try {
      if (!Array.isArray(cron) || cron.length !== 5) throw new Error('cron needs exactly 5 fields')
      new Cron(cron.join(' '), { paused: true })
    } catch (error) {
      return {
        message: `Invalid cron: ${(error as Error).message}`,
        next: 'cron is five fields: ["0","*/3","*","*","*"]',
      }
    }
    if (mode !== 'fresh' && mode !== 'resume')
      return { message: 'mode is "fresh" or "resume"', next: 'Default is fresh' }
    if (compactAt !== undefined && !/^[1-9]\d*$/.test(String(compactAt)))
      return { message: 'compactAt is a positive integer of tokens', next: 'For example "60000"' }
  },
  describe(grant) {
    const { mode = 'fresh', compactAt } = grant.params
    const every = cronstrue.toString(cronOf(grant), { verbose: false }).replace(/^At /, 'Run at ')
    const compact = compactAt ? `, compact at ${Math.round(Number(compactAt) / 1000)}k` : ''
    return { summary: `${every} (${mode})${compact}`, reach: [`schedule:${cronOf(grant)}`], tier: 'notable' }
  },
})
