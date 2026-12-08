// Grant wire format, parameter algebra (5 ParamSpec types), canonical keys, subsumption, and shared schemas.
import { z } from 'zod'
import type { Approval, CompiledResource, GrantInput, GrantSpec, ParamSpec } from './kinds/types.ts'

// How long a request may ask for; the owner may also grant `permanent`.
export const durations = { '30m': 1800_000, '1h': 3600_000, '2h': 7200_000, '1d': 86_400_000, '30d': 2_592_000_000 }
export const durationNames = Object.keys(durations) as [keyof typeof durations, ...(keyof typeof durations)[]]

// A host pattern is a host (`api.example.com`) or a wildcard over its subdomains (`*.example.com`, which does not
// match `example.com` itself).
export const covers = (pattern: string, host: string) => {
  const [p, h] = [pattern.toLowerCase(), host.toLowerCase()]
  return p.startsWith('*.') ? h.length > p.length - 1 && h.endsWith(p.slice(1)) : p === h
}
export const coversAny = (patterns: readonly string[], host: string) =>
  patterns.some((pattern) => covers(pattern, host))

// The one shape of every error speaker and bottle answer.
export type ErrorCode =
  | 'invalid'
  | 'not_found'
  | 'denied'
  | 'conflict'
  | 'rate_limited'
  | 'locked'
  | 'no_key'
  | 'enroll'
  | 'register'
  | 'approval_required'
  | 'upstream_unavailable'
  | 'internal_error'
export type ErrorFields = { next?: string; tell_user?: string; [field: string]: unknown }
export const errorBody = (error: ErrorCode, message: string, fields: ErrorFields = {}) => ({
  error,
  message,
  ...fields,
})

// MCP JSON-RPC methods that only read or manage the protocol session; tools/call is classified per tool.
export const mcpReadMethods = new Set([
  'initialize',
  'ping',
  'tools/list',
  'resources/list',
  'resources/templates/list',
  'resources/read',
  'prompts/list',
  'prompts/get',
  'completion/complete',
  'logging/setLevel',
])

const hostPatternRe = /^(\*\.)?[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?)*$/
const atomRe = /^[^/*,\s\\%\0]{1,128}$/
const setItemRe = /^[^\s,\\%\0]{1,128}$/

export const idSchema = z
  .string()
  .regex(/^[a-zA-Z0-9_-]{1,64}$/)
  .refine((id) => !['__proto__', 'constructor', 'prototype'].includes(id))

export const hostPatternSchema = z
  .string()
  .max(253)
  .regex(hostPatternRe, 'Allowed hosts look like api.github.com or *.example.org')

export const urlSchema = z.url().refine((value) => {
  const url = new URL(value)
  return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password && !url.search && !url.hash
}, 'Use an HTTP(S) URL without credentials, query, or fragment')

export const envNameSchema = z
  .string()
  .regex(/^[A-Za-z_][A-Za-z0-9_]*$/, 'An environment variable name uses letters, numbers and _')

export const absPathSchema = z.string().regex(/^\/[^\0\r\n]*$/, 'Use an absolute path on the target')

export const globSchema = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[^\0\r\n]+$/, 'Glob must be a single line')
  .refine((g) => !g.startsWith('/') && !g.split('/').includes('..'), 'Glob must be relative without ..')

export const grantInputSchema: z.ZodType<GrantInput> = z.union([
  z.string().trim().min(1).max(500),
  z
    .object({
      resource: idSchema,
      action: idSchema,
      max: z.number().int().positive().optional(),
    })
    .catchall(z.unknown()),
])

const isAtom = (value: string) => atomRe.test(value) && value !== '.' && value !== '..'

export function validateParam(spec: ParamSpec, value: unknown): string | string[] {
  switch (spec.type) {
    case 'atom': {
      if (typeof value !== 'string' || !isAtom(value))
        throw new Error('Expected a non-empty atom without /, *, or spaces')
      return value
    }
    case 'slug': {
      if (typeof value !== 'string') throw new Error('Expected a slash-separated slug')
      const norm = value.replace(/^\/+|\/+$/g, '')
      if (!norm || norm.length > 512) throw new Error('Expected a non-empty slug')
      const segs = norm.split('/')
      if (!segs.every(isAtom)) throw new Error('Slug contains an invalid segment')
      if (spec.minSegments !== undefined && segs.length < spec.minSegments)
        throw new Error(`Slug must have at least ${spec.minSegments} segments`)
      return norm
    }
    case 'host': {
      if (typeof value !== 'string') throw new Error('Expected a hostname or *.domain.tld pattern')
      const norm = value.trim().toLowerCase()
      const parsed = hostPatternSchema.safeParse(norm)
      if (!parsed.success) throw new Error(parsed.error.issues[0]?.message ?? 'Invalid host pattern')
      return norm
    }
    case 'set': {
      if (!Array.isArray(value) || value.length === 0 || value.length > 32)
        throw new Error('Expected a non-empty list of up to 32 entries')
      for (const entry of value) {
        if (typeof entry !== 'string') throw new Error('Set entries must be strings')
        if (spec.mode === 'exclude') {
          const parsed = globSchema.safeParse(entry)
          if (!parsed.success) throw new Error(parsed.error.issues[0]?.message ?? 'Invalid exclude glob')
        } else if (
          !setItemRe.test(entry) ||
          entry.startsWith('/') ||
          entry === '.' ||
          entry.split('/').includes('..')
        ) {
          throw new Error(`Invalid set entry "${entry}"`)
        }
      }
      return [...new Set(value as string[])]
    }
    case 'argv': {
      if (!Array.isArray(value) || value.length === 0 || value.length > 32)
        throw new Error('Expected a non-empty argv array of up to 32 arguments')
      for (let i = 0; i < value.length; i++) {
        const arg = value[i]
        if (typeof arg !== 'string' || (i === 0 && arg.length === 0) || arg.length > 256 || arg.includes('\0'))
          throw new Error('Each argv element must be a string up to 256 characters without NUL')
      }
      return [...(value as string[])]
    }
  }
}

export function paramCovers(spec: ParamSpec, parentVal: string | string[], childVal: string | string[]): boolean {
  switch (spec.type) {
    case 'atom':
      return typeof parentVal === 'string' && typeof childVal === 'string' && parentVal === childVal
    case 'slug':
      return (
        typeof parentVal === 'string' &&
        typeof childVal === 'string' &&
        (spec.prefix ? childVal === parentVal || childVal.startsWith(`${parentVal}/`) : parentVal === childVal)
      )
    case 'host':
      return typeof parentVal === 'string' && typeof childVal === 'string' && covers(parentVal, childVal)
    case 'set': {
      if (!Array.isArray(parentVal) || !Array.isArray(childVal)) return false
      return spec.mode === 'exclude'
        ? parentVal.every((x) => childVal.includes(x))
        : childVal.every((x) => parentVal.includes(x))
    }
    case 'argv':
      return (
        Array.isArray(parentVal) &&
        Array.isArray(childVal) &&
        childVal.length === parentVal.length &&
        parentVal.every((v, i) => v === '*' || childVal[i] === v)
      )
  }
}

const singletonPrefix = /^(site|ext|mcp|host):(.+)$/
const actionShorthand = /^([a-zA-Z0-9_-]+)\.([a-zA-Z0-9_-]+)$/

function buildGrant(
  compiledMap: Record<string, CompiledResource>,
  resource: string,
  action: string,
  rawParams: Record<string, unknown>,
  max?: number,
): GrantSpec {
  const compiled = compiledMap[resource]
  if (!compiled) throw new Error(`Unknown resource "${resource}"`)
  if (!compiled.actions.includes(action))
    throw new Error(`Unknown action "${action}" for "${resource}" (valid: ${compiled.actions.join(', ')})`)
  if (max !== undefined && (!Number.isInteger(max) || max <= 0)) throw new Error('max must be a positive integer')
  const validKeys = Object.keys(compiled.params)
  const params: Record<string, string | string[]> = {}
  for (const [key, raw] of Object.entries(rawParams)) {
    if (raw === undefined) continue
    if (!Object.hasOwn(compiled.params, key))
      throw new Error(
        `Unknown parameter "${key}" for "${resource}"${validKeys.length ? ` (valid: ${validKeys.join(', ')})` : ' (takes no parameters)'}`,
      )
    params[key] = validateParam(compiled.params[key], raw)
  }
  for (const [name, spec] of Object.entries(compiled.params)) {
    if (spec.required && params[name] === undefined)
      throw new Error(`Missing required parameter "${name}" for "${resource}.${action}"`)
  }
  return { resource, action, params, ...(max !== undefined ? { max } : {}) }
}

export function parseGrantInput(
  input: GrantInput,
  compiledMap: Record<string, CompiledResource>,
  groups?: Record<string, { items: GrantInput[] }>,
  inGroup = false,
): GrantSpec[] {
  if (typeof input === 'string') {
    const s = input.trim()
    if (s.startsWith('group:')) {
      if (inGroup) throw new Error('Groups cannot contain groups')
      const name = s.slice('group:'.length)
      const group = groups && Object.hasOwn(groups, name) ? groups[name] : undefined
      if (!group) throw new Error(`Unknown group "${name}"`)
      return group.items.flatMap((item) => parseGrantInput(item, compiledMap, groups, true))
    }
    const singleton = singletonPrefix.exec(s)
    if (singleton) {
      const [, kind, target] = singleton
      if (kind === 'site') return [buildGrant(compiledMap, 'site', 'connect', { host: target })]
      const action = kind === 'host' ? (compiledMap.host?.actions[0] ?? 'use') : 'use'
      return [buildGrant(compiledMap, kind, action, { id: target })]
    }
    const dot = actionShorthand.exec(s)
    if (dot) return [buildGrant(compiledMap, dot[1], dot[2], {})]
    throw new Error(`Invalid grant shorthand "${s}"`)
  }
  if (typeof input === 'object' && input !== null) {
    const { resource, action, max, ...rest } = input
    if (typeof resource !== 'string' || typeof action !== 'string')
      throw new Error('Grant object requires string "resource" and "action"')
    return [buildGrant(compiledMap, resource, action, rest, max)]
  }
  throw new Error('Grant input must be a string or object')
}

const singletonKey = (grant: GrantSpec) => {
  const keys = Object.keys(grant.params)
  if (keys.length !== 1) return undefined
  if (grant.resource === 'site' && typeof grant.params.host === 'string') return `site:${grant.params.host}`
  if (
    (grant.resource === 'ext' || grant.resource === 'mcp' || grant.resource === 'host') &&
    typeof grant.params.id === 'string'
  )
    return `${grant.resource}:${grant.params.id}`
  return undefined
}

export function canonicalGrantKey(grant: GrantSpec, paramsSpec?: Record<string, ParamSpec>): string {
  const keys = Object.keys(grant.params)
  const singleton = grant.max === undefined ? singletonKey(grant) : undefined
  if (singleton) return singleton
  const parts: string[] = []
  for (const k of keys.sort((a, b) => a.localeCompare(b))) {
    const v = grant.params[k]
    if (Array.isArray(v)) {
      const isArgv = paramsSpec ? paramsSpec[k]?.type === 'argv' : k === 'argv'
      parts.push(`${k}=${isArgv ? JSON.stringify(v) : [...v].sort().join(',')}`)
    } else {
      parts.push(`${k}=${v}`)
    }
  }
  if (grant.max !== undefined) parts.push(`max=${grant.max}`)
  const base = `${grant.resource}.${grant.action}`
  return parts.length ? `${base}[${parts.join(',')}]` : base
}

export function grantCovers(compiled: CompiledResource, parent: Approval, child: GrantSpec): boolean {
  if (parent.grant.resource !== child.resource || compiled.id !== child.resource) return false
  const parentIdx = compiled.actions.indexOf(parent.grant.action)
  const childIdx = compiled.actions.indexOf(child.action)
  if (parentIdx === -1 || childIdx === -1 || childIdx > parentIdx) return false
  for (const [name, spec] of Object.entries(compiled.params)) {
    const p = parent.grant.params[name]
    const c = child.params[name]
    if (p === undefined) continue
    if (c === undefined) return false
    if (!paramCovers(spec, p, c)) return false
  }
  if (parent.remaining !== undefined && (child.max === undefined || child.max > parent.remaining)) return false
  return true
}

export function formatScopeLabel(grant: GrantSpec): string | undefined {
  const keys = Object.keys(grant.params)
  const parts: string[] = []
  if (!singletonKey(grant)) {
    for (const k of keys.sort((a, b) => a.localeCompare(b))) {
      const v = grant.params[k]
      if (Array.isArray(v)) {
        parts.push(k === 'argv' ? v.join(' ') : v.length <= 2 ? v.join(',') : `${v[0]},+${v.length - 1}`)
      } else {
        parts.push(k === 'subpath' ? `/${v}` : v)
      }
    }
  }
  if (grant.max !== undefined) parts.push(`max=${grant.max}`)
  if (!parts.length) return undefined
  const text = parts.join(' · ')
  return `[${text.length > 32 ? `${text.slice(0, 31)}…` : text}]`
}
