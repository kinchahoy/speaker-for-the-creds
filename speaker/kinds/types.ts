// Shared contract for modular ResourceKinds, AuthDrivers, grants, and cards.
import type { Hono } from 'hono'
import type { z } from 'zod'
import type { ApprovalState } from '../lifecycle.ts'
import type { Env } from '../core.ts'
import type { AgentRouteContext } from './agent-routes.ts'
import type { HttpResource } from './http.ts'

export type ParamSpec =
  | { type: 'atom'; label?: string; example?: string; required?: boolean }
  | { type: 'slug'; label?: string; example?: string; minSegments?: number; prefix?: boolean; required?: boolean }
  | { type: 'host'; label?: string; example?: string; required?: boolean }
  | { type: 'set'; mode?: 'include' | 'exclude'; label?: string; example?: string[]; required?: boolean }
  | { type: 'argv'; label?: string; example?: string[]; required?: boolean }

export type GrantSpec = {
  resource: string
  action: string
  params: Record<string, string | string[]>
  max?: number
}

export type GrantInput = string | ({ resource: string; action: string; max?: number } & Record<string, unknown>)

export type SetupAction = {
  label: string
  href: string
  method?: 'GET' | 'POST'
  tone?: 'primary' | 'secondary'
}

export type Tier = 'routine' | 'notable' | 'sensitive'
export type Admission = { to: 'ask' } | { to: 'open' } | { to: 'never' } | { to: 'unavailable'; why: string }
export type Refusal = { message: string; next: string }

export type Approval = {
  id: string
  kind: string
  subject: string
  grant: GrantSpec
  key: string
  state: ApprovalState
  requestId: string
  expiresAt: string | null
  grantedMs?: number
  grantedAt?: number
  reach: string[]
  remaining?: number
  proxyPlaceholder?: string
  parentGrantId?: string
  uses: number
  lastUsedAt: number | null
}

export type AgentInfo = {
  id: string
  status: 'enrolled' | 'revoked'
  label: string
  agent: string
  source: string
  host?: string
  sshKey?: string
  launched?: string[]
  template?: string
}

export type HostCatalog = {
  mcps: { id: string; label: string; tools: string[] }[]
  extensions: { id: string; label: string; description: string; tools: string[]; sites: string[] }[]
}

export type CardParamView = {
  name: string
  // undefined means unscoped (`ANY`).
  value?: string | string[]
}

export type ResolvedAuth = {
  apply(headers: Headers, url: URL): void
  proxySecret?: string
  nativelyScoped?: string[]
}

export type AuthDriver<Cfg = unknown> = {
  type: string
  schema: z.ZodObject
  secretsSchema?: z.ZodObject<Record<string, z.ZodType<string | undefined>>>
  ready(cfg: Cfg, secrets: Record<string, string>): boolean
  resolve(ctx: {
    id: string
    cfg: Cfg
    secrets: Record<string, string>
    saveSecrets(next: Record<string, string>): Promise<void>
    grant?: Approval
    baseUrl?: string
    credId?: string
  }): Promise<ResolvedAuth>
  onEnded?(ctx: { id: string; cfg: Cfg; secrets: Record<string, string>; grant: Approval }): Promise<void>
  setupActions?(id: string, cfg: Cfg, secrets: Record<string, string>): SetupAction[]
  adminRoutes?(admin: Hono, env: KindEnv): void
}

export type CompiledResource = {
  id: string
  kind: string
  title: string
  listed: boolean
  where: 'speaker' | 'host' | 'both'
  // Ordered from least to greatest authority (e.g. ['read', 'write']).
  actions: readonly [string, ...string[]]
  params: Record<string, ParamSpec>
  admission(action: string, env: KindEnv): Admission
  validateRequest?(grant: GrantSpec, agent: AgentInfo, env: KindEnv): Refusal | undefined
  describe(
    grant: GrantSpec,
    env: KindEnv,
    subject?: string,
  ): {
    summary: string
    reach: string[]
    risk?: 'read/write' | 'secret' | 'SSH' | 'browser'
    readOnly?: boolean
    tier?: Tier
  }
  isPrivate?: boolean
  catalogUsage?(
    agent: AgentInfo,
    grants: Approval[],
    baseUrl: string,
    env: KindEnv,
  ): Record<string, unknown> | undefined
  http?: HttpResource
  prepareGrant?(approval: Approval, env: KindEnv): Promise<void> | void
  onEnded?(approval: Approval, env: KindEnv): Promise<void> | void
  hostSnapshot?(approval: Approval, env: KindEnv): Record<string, unknown>
}

export type KindEnv = {
  cliProxy: boolean
  publicUrl: string
  isUnlocked: () => boolean
  secretsOf: (credId: string) => Record<string, string>
  saveSecrets: (credId: string, next: Record<string, string>) => Promise<void>
  audit: (event: string, fields?: Record<string, unknown>) => void
  agentById: (id: string) => AgentInfo | undefined
  hostCatalog: (hostId: string) => HostCatalog | undefined
  configOf: (id: string) => Record<string, unknown> | undefined
}

export type ResourceKind<Cfg = unknown> = {
  kind: string
  title: string
  where: 'speaker' | 'host' | 'both'
  // Singleton kinds (`site`, `ext`, `mcp`, `host`) exist implicitly with id === kind and take no config.json entry.
  singleton?: boolean
  // The starting JSON Setup offers for a new resource of this kind.
  blank?: Record<string, unknown>
  configSchema: z.ZodType<Cfg>
  secretsSchema?: z.ZodObject<Record<string, z.ZodType<string>>>
  secretsSchemaFor?(cfg: Cfg): z.ZodObject<Record<string, z.ZodType<string | undefined>>> | undefined
  ready?(cfg: Cfg, secrets: Record<string, string>): boolean
  setupBadges?(cfg: Cfg): { letter: string; value: string; warn?: boolean }[]
  secretFieldRules?: Record<string, string[]>
  compile(id: string, cfg: Cfg, allResources: Record<string, unknown>): CompiledResource
  setupActions?(id: string, cfg: Cfg, secrets: Record<string, string>): SetupAction[]
  agentRoutes?(api: Hono<Env>, ctx: AgentRouteContext): void
  adminRoutes?(admin: Hono, env: KindEnv): void
}
