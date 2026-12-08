// The approval engine. Everything asked of the owner is an Approval (one GrantSpec, one resource kind, one subject: an
// agent or a sandbox host) in one lifecycle (approvalTable). This file never inspects resource protocols; each
// CompiledResource provides admission, describe, onGranted, and onEnded.
import { randomBytes } from 'node:crypto'
import { HTTPException } from 'hono/http-exception'
import { canonicalGrantKey, durationNames, durations, formatScopeLabel, grantCovers, paramCovers } from './grants.ts'
import type {
  Admission,
  Approval as KindApproval,
  CardParamView,
  CompiledResource,
  GrantSpec,
  KindEnv,
  Refusal,
  Tier,
} from './kinds/types.ts'
import { type ApprovalEvent, approvalTable, transition } from './lifecycle.ts'

export type Duration = (typeof durationNames)[number] | 'permanent'
export type SubjectType = 'agent' | 'host'
export type { Admission, CardParamView, Refusal, Tier }

export type SubjectRules = {
  durations: readonly Duration[]
  wait: number
  field: 'agent' | 'host'
  exists(id: string): boolean
  who(id: string): { label: string; agent?: string; via?: string; source: string; key?: string; at?: number }
}

export type Approval = KindApproval & {
  item: string
  subjectType: SubjectType
  reason?: string
  proxyPlaceholder?: string
}

export type CardItem = {
  key: string
  grant: GrantSpec
  item: string
  kind: string
  title: string
  summary: string
  params: CardParamView[]
  escalates?: { fromAction: string; toAction: string }
  wider: boolean
  tier: Tier
  warning?: string
  hint?: string
  risk?: 'read/write' | 'secret' | 'SSH' | 'browser'
  scopeLabel?: string
  readOnly: boolean
}

export type RequestStatus = 'pending' | 'decided' | 'expired'
export type Request = {
  id: string
  subject: string
  type: SubjectType
  want: string[]
  reason: string
  duration: Duration
  trigger?: string
  as?: string
  template?: string
  approvals: string[]
  createdAt: number
  decidedAt?: number
}

// Three denials of the same grant key for the same subject within this window lock it until the window passes.
const denialLimit = 3
const denialWindow = 15 * 60_000
const keepDecided = 86_400_000

const broadWarning = (reach: string[]) => {
  const wide = reach.filter((host) => host.startsWith('*.') && !host.slice(2).includes('.'))
  return wide.length ? `very broad: ${wide.join(', ')} matches every host under it` : undefined
}

export function createEngine(env: {
  kindEnv: KindEnv
  subjects: Record<SubjectType, SubjectRules>
  tiers?: () => Record<string, Tier>
  hasEnv?: (resourceId: string) => boolean
  cardExtra?: (approval: Approval) => { warning?: string; hint?: string } | undefined
  onGranted?: (approval: Approval) => Promise<void> | void
  onEnded?: (approval: Approval) => Promise<void> | void
  audit(event: string, fields: Record<string, unknown>): void
  changed(): void
}) {
  const approvals = new Map<string, Approval>()
  const requests = new Map<string, Request>()
  const strikes = new Map<string, number[]>()
  const rid = () => randomBytes(16).toString('hex')
  const resourceOf = (resource: string): CompiledResource | undefined => env.kindEnv.resources()[resource]
  const rulesOf = (approval: Approval) => env.subjects[approval.subjectType]
  const named = (approval: Approval) => ({ [rulesOf(approval).field]: approval.subject })
  const live = (a: Approval) => a.state === 'granted' && (a.expiresAt === null || Date.parse(a.expiresAt) > Date.now())
  const grants = (subject?: string) =>
    [...approvals.values()].filter((a) => live(a) && (subject === undefined || a.subject === subject))

  const coveringGrant = (subject: string, grant: GrantSpec): Approval | undefined => {
    const compiled = resourceOf(grant.resource)
    return compiled ? grants(subject).find((a) => grantCovers(compiled, a, grant)) : undefined
  }
  const held = (subject: string, wanted: GrantSpec | GrantSpec[]): Approval | undefined => {
    const list = Array.isArray(wanted) ? wanted : [wanted]
    for (const g of list) {
      const match = coveringGrant(subject, g)
      if (match) return match
    }
    return undefined
  }

  const of = (request: Request) => request.approvals.flatMap((id) => approvals.get(id) ?? [])
  const pendingOf = (request: Request) => of(request).filter((a) => a.state === 'pending')
  const statusOf = (request: Request): RequestStatus =>
    pendingOf(request).length
      ? 'pending'
      : of(request).some((a) => a.state === 'expired' && a.grantedAt === undefined)
        ? 'expired'
        : 'decided'
  const outcomeOf = (request: Request) => {
    const all = of(request)
    const approved = all.filter((a) => a.grantedAt !== undefined)
    const ends = approved.map((a) => (a.expiresAt === null ? Infinity : Date.parse(a.expiresAt)))
    const items = (keep: (a: Approval) => boolean) => all.filter(keep).map((a) => a.item)
    return {
      granted: items((a) => a.grantedAt !== undefined || a.state === 'open'),
      denied: items((a) => a.grantedAt === undefined && ['denied', 'revoked'].includes(a.state)),
      pending: items((a) => a.state === 'pending'),
      approved,
      expiresAt: ends.length ? (Math.max(...ends) === Infinity ? null : Math.max(...ends)) : undefined,
    }
  }

  let queue: Promise<unknown> = Promise.resolve()
  function serial<T>(operation: () => T | Promise<T>): Promise<T> {
    const result = queue.then(operation)
    queue = result.catch(() => undefined)
    return result
  }

  const strikeKey = (subject: string, key: string) => `${subject}\n${key}`
  const recentStrikes = (key: string) => (strikes.get(key) ?? []).filter((at) => Date.now() - at < denialWindow)
  const lockedUntil = (subject: string, key: string) => {
    const struck = recentStrikes(strikeKey(subject, key))
    return struck.length >= denialLimit ? struck[struck.length - 1] + denialWindow : undefined
  }
  const retryAfter = (subject: string, keys: string[]) => {
    const until = Math.max(0, ...keys.map((key) => lockedUntil(subject, key) ?? 0))
    return until ? new Date(until).toISOString() : undefined
  }

  function tierOf(a: Approval, desc: { risk?: CardItem['risk'] }, wider: boolean, warning?: string): Tier {
    const tiers = env.tiers?.() ?? {}
    const actionKey = `${a.grant.resource}.${a.grant.action}`
    for (const candidate of [a.key, actionKey, a.grant.resource]) {
      if (Object.hasOwn(tiers, candidate)) return tiers[candidate]
    }
    const prefix = Object.keys(tiers)
      .filter((k) => a.key.startsWith(k))
      .sort((x, y) => y.length - x.length)[0]
    if (prefix) return tiers[prefix]
    const base: Tier =
      a.kind === 'ssh' || a.kind === 'secret' || a.kind === 'host'
        ? 'sensitive'
        : desc.risk === 'read/write' || desc.risk === 'browser'
          ? 'notable'
          : 'routine'
    return !warning && !wider ? base : base === 'routine' ? 'notable' : 'sensitive'
  }

  function describeApproval(a: Approval) {
    const compiled = resourceOf(a.grant.resource)
    const desc = compiled ? compiled.describe(a.grant, env.kindEnv, a.subject) : { summary: a.key, reach: [] }
    const existing = grants(a.subject).filter((g) => g.grant.resource === a.grant.resource)
    const covered = compiled ? existing.some((g) => grantCovers(compiled, g, a.grant)) : false
    let escalates: CardItem['escalates']
    if (compiled && existing.length && !covered) {
      const targetIdx = compiled.actions.indexOf(a.grant.action)
      const lower = existing
        .map((g) => ({ action: g.grant.action, idx: compiled.actions.indexOf(g.grant.action) }))
        .filter((x) => x.idx !== -1 && x.idx < targetIdx)
        .sort((x, y) => y.idx - x.idx)[0]
      if (lower) escalates = { fromAction: lower.action, toAction: a.grant.action }
    }
    const params: CardParamView[] = compiled
      ? Object.entries(compiled.params).map(([name, spec]) => {
          const val = a.grant.params[name]
          let was: string | string[] | undefined
          if (!covered && existing.length) {
            for (const g of existing) {
              const prev = g.grant.params[name]
              if (prev === undefined) continue
              const widenedToAny = val === undefined
              const widenedVal =
                val !== undefined && JSON.stringify(val) !== JSON.stringify(prev) && paramCovers(spec, val, prev)
              if (widenedToAny || widenedVal) {
                was = prev
                break
              }
            }
          }
          return {
            name,
            type: spec.type,
            ...(val !== undefined ? { value: val } : {}),
            ...(spec.example !== undefined ? { example: spec.example } : {}),
            ...(was !== undefined ? { was } : {}),
          }
        })
      : []
    const wider =
      Boolean(escalates) ||
      params.some((p) => p.was !== undefined) ||
      (a.grant.action === 'write' &&
        Boolean(compiled) &&
        params.some((p) => p.value === undefined && !compiled!.params[p.name]?.required))
    const extra = env.cardExtra?.(a)
    const warning =
      extra?.warning ??
      broadWarning(desc.reach) ??
      (desc.doors?.includes('raw-secret-released')
        ? 'agent receives the value'
        : escalates || params.some((p) => p.was !== undefined)
          ? 'wider than held'
          : undefined)
    const hint =
      extra?.hint ??
      (desc.doors?.includes('raw-secret-released')
        ? 'Revoking stops further reads but cannot take back a value already read.'
        : undefined)
    const tier = tierOf(a, desc, wider, warning)
    const readOnly = (a.kind === 'http' || a.kind === 'folder') && a.grant.action === 'read'
    return {
      compiled,
      desc,
      params,
      escalates,
      wider,
      tier,
      warning,
      hint,
      readOnly,
      scopeLabel: formatScopeLabel(a.grant),
    }
  }

  function settle(request: Request) {
    if (request.decidedAt !== undefined || pendingOf(request).length) return
    request.decidedAt = Date.now()
    const { granted, denied } = outcomeOf(request)
    env.audit(`request_${statusOf(request)}`, {
      request: request.id,
      [env.subjects[request.type].field]: request.subject,
      from: 'pending',
      granted,
      denied,
    })
  }

  function end(approval: Approval, event: Exclude<ApprovalEvent, 'grant' | 'extend' | 'open'>, why?: string) {
    const was = approval.state
    approval.state = transition('approval', approvalTable, was, event)
    if (was === 'granted')
      env.audit(`grant_${approval.state}`, {
        grant: approval.id,
        ...named(approval),
        item: approval.item,
        ...(why ? { why } : {}),
      })
    const compiled = resourceOf(approval.grant.resource)
    void Promise.resolve(compiled?.onEnded?.(approval, env.kindEnv)).catch(() => undefined)
    void Promise.resolve(env.onEnded?.(approval)).catch(() => undefined)
  }

  function applyGrant(approval: Approval, duration: Duration, at: number) {
    const compiled = resourceOf(approval.grant.resource)
    const desc = compiled
      ? compiled.describe(approval.grant, env.kindEnv, approval.subject)
      : { summary: approval.key, reach: [] }
    const replaced = grants(approval.subject).filter((old) => old.key === approval.key && old.id !== approval.id)
    Object.assign(approval, {
      expiresAt: duration === 'permanent' ? null : new Date(at + durations[duration]).toISOString(),
      grantedMs: duration === 'permanent' ? undefined : durations[duration],
      grantedAt: at,
      reach: desc.reach,
      doors: desc.doors?.length ? [...desc.doors] : undefined,
      ...(env.hasEnv?.(approval.grant.resource) && !approval.proxyPlaceholder
        ? { proxyPlaceholder: `spk_${randomBytes(16).toString('hex')}` }
        : {}),
    })
    approval.state = transition('approval', approvalTable, approval.state, 'grant')
    for (const previous of replaced) end(previous, 'revoke', 'replaced')
  }

  function request(
    type: SubjectType,
    subject: string,
    grantsInput: GrantSpec[],
    input: {
      want?: string[]
      reason: string
      duration: Duration
      trigger?: string
      as?: string
      template?: string
    },
  ) {
    const seen = new Set<string>()
    const entries: { grant: GrantSpec; key: string; compiled?: CompiledResource }[] = []
    for (const g of grantsInput) {
      const compiled = resourceOf(g.resource)
      const key = canonicalGrantKey(g, compiled?.params)
      if (seen.has(key)) continue
      seen.add(key)
      entries.push({ grant: g, key, compiled })
    }
    const reqKeys = entries.map((e) => e.key).sort()
    const existing = [...requests.values()].find((r) => {
      if (r.subject !== subject || statusOf(r) !== 'pending') return false
      const rk = of(r)
        .map((a) => a.key)
        .sort()
      return rk.length === reqKeys.length && rk.every((k, i) => k === reqKeys[i])
    })
    if (existing) {
      if (input.reason) Object.assign(existing, { reason: input.reason, duration: input.duration })
      return existing
    }
    const req: Request = {
      id: rid(),
      subject,
      type,
      want: [...new Set(input.want ?? entries.map((e) => e.key))],
      reason: input.reason,
      duration: input.duration,
      trigger: input.trigger,
      as: input.as,
      template: input.template,
      approvals: [],
      createdAt: Date.now(),
    }
    for (const { grant, key, compiled } of entries) {
      const admission: Admission = lockedUntil(subject, key)
        ? { to: 'never' }
        : compiled
          ? compiled.admission(grant.action, env.kindEnv)
          : { to: 'unavailable', why: `Unknown resource "${grant.resource}"` }
      if (admission.to === 'unavailable')
        env.audit('request_unavailable', { [env.subjects[type].field]: subject, item: key, why: admission.why })
      const approval: Approval = {
        id: rid(),
        kind: compiled?.kind ?? grant.resource,
        subjectType: type,
        subject,
        grant,
        key,
        item: key,
        state: 'pending',
        requestId: req.id,
        expiresAt: null,
        reach: [],
        ...(grant.max !== undefined ? { remaining: grant.max } : {}),
        reason: input.reason,
        uses: 0,
        lastUsedAt: null,
      }
      if (admission.to !== 'ask')
        approval.state = transition('approval', approvalTable, 'pending', admission.to === 'open' ? 'open' : 'deny')
      approvals.set(approval.id, approval)
      req.approvals.push(approval.id)
    }
    requests.set(req.id, req)
    const rules = env.subjects[type]
    env.audit('request_created', {
      request: req.id,
      [rules.field]: subject,
      items: entries.map((e) => e.key),
      reason: input.reason,
      trigger: input.trigger,
    })
    settle(req)
    env.changed()
    return req
  }

  // Grants the ticked items (applying any inline narrowing overrides) and denies the other shown ones.
  function decide(
    id: string,
    approved: string[],
    shown: string[],
    duration: Duration,
    overrides?: Map<string, GrantSpec>,
  ) {
    return serial(async () => {
      const req = requests.get(id)
      if (!req) throw new HTTPException(404, { message: 'Request not found' })
      if (statusOf(req) !== 'pending') throw new HTTPException(409, { message: `Request is already ${statusOf(req)}` })
      const rules = env.subjects[req.type]
      if (!rules.exists(req.subject)) throw new HTTPException(409, { message: 'Its subject was removed' })
      const span = (rules.durations as readonly string[]).includes(duration) ? duration : rules.durations[0]
      const pending = pendingOf(req).filter((a) => shown.includes(a.key))
      const yes = pending.filter((a) => approved.includes(a.key))
      const no = pending.filter((a) => !approved.includes(a.key))
      if (!pending.length) throw new HTTPException(409, { message: 'None of the shown items are pending' })
      const at = Date.now()
      for (const a of yes) {
        const narrowed = overrides?.get(a.key)
        if (narrowed) {
          const compiled = resourceOf(narrowed.resource)
          const nextKey = canonicalGrantKey(narrowed, compiled?.params)
          a.grant = narrowed
          a.key = nextKey
          a.item = nextKey
          a.remaining = narrowed.max
        }
        applyGrant(a, span, at)
      }
      for (const a of no) {
        strikes.set(strikeKey(a.subject, a.key), [...recentStrikes(strikeKey(a.subject, a.key)), Date.now()])
        end(a, 'deny')
      }
      try {
        await Promise.all(
          yes.map(async (a) => {
            try {
              await resourceOf(a.grant.resource)?.onGranted?.(a, env.kindEnv)
              await env.onGranted?.(a)
            } finally {
              env.audit('grant_created', {
                grant: a.id,
                ...named(a),
                item: a.item,
                expiresAt: a.expiresAt,
                ...(a.doors?.length ? { doors: a.doors } : {}),
              })
            }
          }),
        )
      } finally {
        settle(req)
        env.changed()
      }
    })
  }

  const grantById = (id: string) => {
    const approval = approvals.get(id)
    if (!approval || !live(approval)) throw new HTTPException(404, { message: 'Grant not found' })
    return approval
  }
  function extend(id: string) {
    const approval = grantById(id)
    if (approval.expiresAt === null || approval.grantedMs === undefined)
      throw new HTTPException(409, { message: 'Nothing to extend' })
    approval.state = transition('approval', approvalTable, approval.state, 'extend')
    approval.expiresAt = new Date(
      Math.max(Date.parse(approval.expiresAt), Date.now()) + approval.grantedMs,
    ).toISOString()
    env.audit('grant_extended', { grant: id, ...named(approval), expiresAt: approval.expiresAt })
    env.changed()
  }
  function revoke(id: string) {
    end(grantById(id), 'revoke')
    env.changed()
  }
  function endSubject(subject: string) {
    for (const a of [...approvals.values()])
      if (a.subject === subject && ['pending', 'granted'].includes(a.state)) end(a, 'revoke')
    for (const [id, r] of requests) if (r.subject === subject) requests.delete(id)
    env.changed()
  }

  // After a Setup change, unavailable/never items end, and so does a grant whose reach grew beyond what was approved.
  function reconcile() {
    for (const a of [...approvals.values()]) {
      if (!['pending', 'granted'].includes(a.state)) continue
      const compiled = resourceOf(a.grant.resource)
      if (!compiled) {
        end(a, 'revoke', `${a.grant.resource} was removed`)
        const req = requests.get(a.requestId)
        if (req) settle(req)
        continue
      }
      const admission = compiled.admission(a.grant.action, env.kindEnv)
      const reach = compiled.describe(a.grant, env.kindEnv, a.subject).reach
      const why =
        admission.to === 'unavailable'
          ? admission.why
          : admission.to === 'never'
            ? 'the owner never grants it now'
            : a.state === 'granted' && reach.some((r) => !a.reach.includes(r))
              ? `it now reaches ${reach.filter((r) => !a.reach.includes(r)).join(', ')}`
              : undefined
      if (!why) continue
      end(a, 'revoke', why)
      const req = requests.get(a.requestId)
      if (req) settle(req)
    }
    env.changed()
  }

  function sweep() {
    let ended = false
    for (const a of [...approvals.values()])
      if (a.state === 'granted' && !live(a)) {
        end(a, 'expire')
        ended = true
      }
    for (const [id, req] of requests) {
      if (statusOf(req) === 'pending') {
        if (Date.now() - req.createdAt < env.subjects[req.type].wait) continue
        for (const a of pendingOf(req)) end(a, 'expire')
        settle(req)
      } else if (Date.now() - (req.decidedAt ?? req.createdAt) >= keepDecided) {
        requests.delete(id)
        for (const a of of(req)) if (a.state !== 'granted') approvals.delete(a.id)
      }
    }
    if (ended) env.changed()
  }

  const cards = () =>
    [...requests.values()]
      .filter((r) => statusOf(r) === 'pending')
      .sort((a, b) => a.createdAt - b.createdAt)
      .map((r) => ({
        id: r.id,
        subject: r.subject,
        type: r.type,
        who: env.subjects[r.type].who(r.subject),
        reason: r.reason,
        trigger: r.trigger,
        as: r.as,
        template: r.template,
        duration: env.subjects[r.type].durations.includes(r.duration) ? r.duration : env.subjects[r.type].durations[0],
        durations: env.subjects[r.type].durations,
        want: r.want,
        items: pendingOf(r).map((a): CardItem => {
          const info = describeApproval(a)
          return {
            key: a.key,
            grant: a.grant,
            item: a.item,
            kind: a.kind,
            title: info.compiled?.title ?? a.grant.resource,
            summary: info.desc.summary,
            params: info.params,
            ...(info.escalates ? { escalates: info.escalates } : {}),
            wider: info.wider,
            tier: info.tier,
            ...(info.warning ? { warning: info.warning } : {}),
            ...(info.hint ? { hint: info.hint } : {}),
            ...(info.desc.risk ? { risk: info.desc.risk } : {}),
            ...(info.scopeLabel ? { scopeLabel: info.scopeLabel } : {}),
            readOnly: info.readOnly,
          }
        }),
        createdAt: r.createdAt,
      }))

  return {
    approvals,
    requests,
    serial,
    live,
    grants,
    coveringGrant,
    held,
    statusOf,
    outcomeOf,
    lockedUntil,
    retryAfter,
    request,
    decide,
    extend,
    revoke,
    endSubject,
    reconcile,
    sweep,
    cards,
    describe: (a: Approval) => {
      const info = describeApproval(a)
      return {
        ...info.desc,
        text: info.desc.summary,
        tier: info.tier,
        ...(info.warning ? { warning: info.warning } : {}),
        ...(info.hint ? { hint: info.hint } : {}),
      }
    },
    whoOf: (a: Approval) => rulesOf(a).who(a.subject),
  }
}
export type Engine = ReturnType<typeof createEngine>
