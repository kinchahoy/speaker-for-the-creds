import { z } from 'zod'
import type { AuthDriver, ResolvedAuth } from '../types.ts'

const badHeaderNames = new Set([
  'host',
  'cookie',
  'connection',
  'content-length',
  'transfer-encoding',
  'proxy-authorization',
])

const driver = <S extends z.ZodObject>(d: AuthDriver<z.infer<S>> & { schema: S }) => d

export const noneAuth = driver({
  type: 'none',
  schema: z.object({ type: z.literal('none') }),
  ready: () => true,
  resolve: async () => ({ apply() {} }),
})

export const bearerToken = (token: string): ResolvedAuth => ({
  proxySecret: token,
  apply: (headers) => headers.set('authorization', `Bearer ${token}`),
})

export const bearerAuth = driver({
  type: 'bearer',
  schema: z.object({ type: z.literal('bearer') }),
  secretsSchema: z.object({ token: z.string().min(1) }),
  ready: (_cfg, secrets) => Boolean(secrets.token),
  resolve: async ({ secrets }) => bearerToken(secrets.token),
})

export const basicAuth = driver({
  type: 'basic',
  schema: z.object({ type: z.literal('basic'), username: z.string().default('') }),
  secretsSchema: z.object({ password: z.string().min(1) }),
  ready: (_cfg, secrets) => Boolean(secrets.password),
  resolve: async ({ cfg, secrets }) => {
    const encoded = Buffer.from(`${cfg.username}:${secrets.password}`).toString('base64')
    return {
      proxySecret: secrets.password,
      apply(headers) {
        headers.set('authorization', `Basic ${encoded}`)
      },
    }
  },
})

export const headerAuth = driver({
  type: 'header',
  schema: z.object({
    type: z.literal('header'),
    headerName: z
      .string()
      .regex(/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/)
      .refine((name) => !badHeaderNames.has(name.toLowerCase()), 'Disallowed header name'),
    prefix: z.string().default(''),
  }),
  secretsSchema: z.object({ value: z.string().min(1) }),
  ready: (_cfg, secrets) => Boolean(secrets.value),
  resolve: async ({ cfg, secrets }) => ({
    proxySecret: secrets.value,
    apply(headers) {
      headers.set(cfg.headerName, `${cfg.prefix}${secrets.value}`)
    },
  }),
})

export const pathAuth = driver({
  type: 'path',
  schema: z.object({ type: z.literal('path') }),
  secretsSchema: z.object({ segment: z.string().min(1) }),
  ready: (_cfg, secrets) => Boolean(secrets.segment),
  resolve: async ({ secrets }) => ({
    proxySecret: secrets.segment,
    apply(_headers, url) {
      const seg = encodeURIComponent(secrets.segment)
      url.pathname = `/${seg}${url.pathname === '/' ? '' : url.pathname}`
    },
  }),
})
