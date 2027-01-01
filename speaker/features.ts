// What a speaker feature is: hooks on grant and service events, and owner routes under /admin. The bottle counterpart is
// bottle/src/plugin.ts. core.ts holds the list.
import { createHooks } from 'hookable'
import type { Context, Hono } from 'hono'
import type { Approval } from './engine.ts'
import type { RunFailure } from './host-link.ts'
import type { Vault } from './store.ts'

export type Hooks = {
  unlocked: (vault: Vault) => void | Promise<void>
  'request:created': (requestId: string) => void
  'run:failed': (failure: RunFailure) => void
  'grant:prepare': (approval: Approval) => void | Promise<void>
  'grant:granted': (approval: Approval) => void
  'grant:changed': (approval: Approval) => void
  'grant:ended': (approval: Approval) => void
  stop: () => void | Promise<void>
}

export type Feature = {
  hooks?: Partial<Hooks>
  adminRoutes?(admin: Hono, fields: (c: Context) => Promise<Record<string, unknown>>): void
}

export function createEmitter(features: Feature[]) {
  const hooks = createHooks<Hooks>()
  for (const feature of features) if (feature.hooks) hooks.addHooks(feature.hooks)
  return hooks.callHookParallel.bind(hooks)
}
