import type { Agent, Core, Env, invalid } from '../core.ts'
import type { Context } from 'hono'
import type { Approval } from '../engine.ts'
import type { CompiledResource, GrantSpec } from './types.ts'

export type AgentRouteContext = {
  core: Core
  invalid: typeof invalid
  agentCaller: (c: Context<Env>) => Agent
  selfName: (c: Context) => string | undefined
  withAddress: (c: Context, text: string) => string
  requestInline: (
    c: Context<Env>,
    agent: Agent,
    spec: GrantSpec,
    compiled: CompiledResource,
    call: string,
    trigger: string,
  ) => Promise<{ grant: Approval; asked: true } | Response>
}
