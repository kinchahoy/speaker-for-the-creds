import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import {
  discoverOAuthServerInfo,
  exchangeAuthorization,
  refreshAuthorization,
  registerClient,
  startAuthorization,
  type AuthorizationServerMetadata,
  type OAuthClientInformationMixed,
} from '@modelcontextprotocol/client'
import type { Context } from 'hono'
import { getCookie } from 'hono/cookie'
import { HTTPException } from 'hono/http-exception'
import { z } from 'zod'
import { idSchema } from '../../grants.ts'
import { httpResourceMeta, type AuthDriver, type ResolvedAuth } from '../types.ts'

const oauth2Schema = z
  .object({
    type: z.literal('oauth2'),
    scopes: z.array(z.string().min(1)).optional(),
    authorizeUrl: z.url().optional(),
    tokenUrl: z.url().optional(),
    clientId: z.string().optional(),
  })
  .check((ctx) => {
    const c = ctx.value
    const hasAny = c.authorizeUrl !== undefined || c.tokenUrl !== undefined || c.clientId !== undefined
    const hasAll = c.authorizeUrl !== undefined && c.tokenUrl !== undefined && c.clientId !== undefined
    if (hasAny && !hasAll)
      ctx.issues.push({ code: 'custom', input: c, message: 'Set authorizeUrl, tokenUrl, and clientId together' })
  })

type OAuth2Config = z.infer<typeof oauth2Schema>
type Target = {
  serverUrl: string
  metadata?: AuthorizationServerMetadata
  clientInformation: OAuthClientInformationMixed
  resource?: string
  dynamicClient?: Record<string, string>
}
type PendingState = Target & {
  id: string
  credId: string
  sessionHash: string
  codeVerifier: string
  redirectUrl: string
  expiresAt: number
}

const sessionHashOf = (c: Context): string | undefined => {
  const session = getCookie(c, 'speaker_session')
  return session ? createHash('sha256').update(session).digest('hex') : undefined
}
const sameHash = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b))

const pending = new Map<string, PendingState>()
const tokenCache = new Map<string, { accessToken: string; expiresAt: number; refreshToken: string }>()
const inflight = new Map<string, Promise<ResolvedAuth>>()

const asAuth = (accessToken: string): ResolvedAuth => ({
  proxySecret: accessToken,
  apply: (headers) => headers.set('authorization', `Bearer ${accessToken}`),
})

const clientInfo = (clientId: string, clientSecret?: string): OAuthClientInformationMixed => ({
  client_id: clientId,
  ...(clientSecret ? { client_secret: clientSecret } : {}),
})

async function oauthTarget(
  id: string,
  cfg: OAuth2Config,
  secrets: Record<string, string>,
  baseUrl?: string,
  redirectUrl?: string,
): Promise<Target> {
  if (cfg.authorizeUrl && cfg.tokenUrl) {
    const cid = cfg.clientId || secrets.clientId
    if (!cid) throw new HTTPException(400, { message: `OAuth2 resource "${id}" is missing clientId` })
    return {
      serverUrl: cfg.tokenUrl,
      metadata: {
        issuer: new URL(cfg.authorizeUrl).origin,
        authorization_endpoint: cfg.authorizeUrl,
        token_endpoint: cfg.tokenUrl,
        response_types_supported: ['code'],
      },
      clientInformation: clientInfo(cid, secrets.clientSecret),
    }
  }
  if (!baseUrl) throw new HTTPException(400, { message: `OAuth2 discovery requires baseUrl on "${id}"` })
  const info = await discoverOAuthServerInfo(baseUrl)
  const resource = info.resourceMetadata?.resource ?? baseUrl
  if (secrets.clientId || !redirectUrl) {
    return {
      serverUrl: info.authorizationServerUrl,
      metadata: info.authorizationServerMetadata,
      clientInformation: clientInfo(secrets.clientId ?? '', secrets.clientSecret),
      resource,
    }
  }
  const reg = await registerClient(info.authorizationServerUrl, {
    metadata: info.authorizationServerMetadata,
    clientMetadata: {
      redirect_uris: [redirectUrl],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      client_name: 'speaker-creds',
    },
    scope: cfg.scopes?.join(' '),
  })
  return {
    serverUrl: info.authorizationServerUrl,
    metadata: info.authorizationServerMetadata,
    clientInformation: reg,
    resource,
    dynamicClient: { clientId: reg.client_id, ...(reg.client_secret ? { clientSecret: reg.client_secret } : {}) },
  }
}

export const oauth2Auth = {
  type: 'oauth2',
  schema: oauth2Schema,
  secretsSchema: z.object({
    clientSecret: z.string().optional(),
    refreshToken: z.string().optional(),
    clientId: z.string().optional(),
  }),
  ready: (_cfg, secrets) => Boolean(secrets.refreshToken),
  setupActions: (id, _cfg, secrets) => [
    {
      label: secrets.refreshToken ? 'Reconnect OAuth' : 'Connect OAuth',
      href: `/admin/kinds/http/oauth/start?id=${encodeURIComponent(id)}`,
      method: 'GET',
      tone: secrets.refreshToken ? 'secondary' : 'primary',
    },
  ],
  adminRoutes(admin, env) {
    admin.get('/kinds/http/oauth/start', async (c) => {
      if (!env.isUnlocked()) throw new HTTPException(409, { message: 'Unlock speaker first' })
      const sessionHash = sessionHashOf(c)
      if (!sessionHash) throw new HTTPException(401, { message: 'Sign in at /admin' })
      const parsedId = idSchema.safeParse(c.req.query('id'))
      const id = parsedId.success ? parsedId.data : ''
      const resources = env.resources()
      const meta = id && Object.hasOwn(resources, id) ? httpResourceMeta(resources[id]) : undefined
      if (!meta || meta.auth.type !== 'oauth2') throw new HTTPException(404, { message: 'Unknown OAuth2 resource' })
      const cfg = meta.auth as OAuth2Config
      const credId = meta.credential ?? id
      if (!idSchema.safeParse(credId).success) throw new HTTPException(400, { message: 'Invalid credential id' })
      const redirectUrl = `${env.publicUrl.replace(/\/$/, '')}/admin/kinds/http/oauth/callback`
      const now = Date.now()
      for (const [k, v] of pending) if (v.expiresAt <= now) pending.delete(k)
      const state = randomBytes(24).toString('base64url')
      const scope = cfg.scopes?.join(' ')
      try {
        const target = await oauthTarget(id, cfg, env.secretsOf(credId), meta.baseUrl, redirectUrl)
        const { authorizationUrl, codeVerifier } = await startAuthorization(target.serverUrl, {
          metadata: target.metadata,
          clientInformation: target.clientInformation,
          redirectUrl,
          scope,
          state,
          ...(target.resource ? { resource: target.resource } : {}),
        })
        pending.set(state, {
          ...target,
          id,
          credId,
          sessionHash,
          codeVerifier,
          redirectUrl,
          expiresAt: now + 600_000,
        })
        return c.redirect(authorizationUrl.toString(), 302)
      } catch (err) {
        if (err instanceof HTTPException) throw err
        throw new HTTPException(400, { message: (err as Error).message })
      }
    })

    admin.get('/kinds/http/oauth/callback', async (c) => {
      if (!env.isUnlocked()) throw new HTTPException(409, { message: 'Unlock speaker first' })
      const sessionHash = sessionHashOf(c)
      if (!sessionHash) throw new HTTPException(401, { message: 'Sign in at /admin' })
      const { state, code, iss, error, error_description } = c.req.query()
      const entry = state ? pending.get(state) : undefined
      if (!entry || entry.expiresAt <= Date.now()) {
        if (state) pending.delete(state)
        throw new HTTPException(400, { message: 'Invalid or expired OAuth state' })
      }
      if (!sameHash(entry.sessionHash, sessionHash))
        throw new HTTPException(400, { message: 'Invalid or expired OAuth state' })
      pending.delete(state!)
      const resources = env.resources()
      const meta =
        idSchema.safeParse(entry.id).success && Object.hasOwn(resources, entry.id)
          ? httpResourceMeta(resources[entry.id])
          : undefined
      if (
        !idSchema.safeParse(entry.credId).success ||
        !meta ||
        meta.auth.type !== 'oauth2' ||
        (meta.credential ?? entry.id) !== entry.credId
      )
        throw new HTTPException(400, { message: 'OAuth2 resource is no longer configured' })
      if (error) {
        if (iss && entry.metadata?.issuer && iss !== entry.metadata.issuer)
          throw new HTTPException(400, { message: 'OAuth issuer mismatch' })
        throw new HTTPException(400, { message: error_description || error })
      }
      if (!code) throw new HTTPException(400, { message: 'Missing authorization code' })
      try {
        const tokens = await exchangeAuthorization(entry.serverUrl, {
          metadata: entry.metadata,
          clientInformation: entry.clientInformation,
          authorizationCode: code,
          iss,
          codeVerifier: entry.codeVerifier,
          redirectUri: entry.redirectUrl,
          ...(entry.resource ? { resource: entry.resource } : {}),
        })
        const nextSecrets = {
          ...env.secretsOf(entry.credId),
          ...entry.dynamicClient,
          ...(tokens.refresh_token ? { refreshToken: tokens.refresh_token } : {}),
        }
        await env.saveSecrets(entry.credId, nextSecrets)
        if (nextSecrets.refreshToken)
          tokenCache.set(entry.credId, {
            accessToken: tokens.access_token,
            expiresAt: Date.now() + (tokens.expires_in ?? 3600) * 1000,
            refreshToken: nextSecrets.refreshToken,
          })
        env.audit('oauth_connected', { resource: entry.id })
        return c.redirect('/admin?section=services', 303)
      } catch (err) {
        if (err instanceof HTTPException) throw err
        throw new HTTPException(400, { message: (err as Error).message })
      }
    })
  },
  async resolve({ id, cfg, secrets, saveSecrets, baseUrl, credId }) {
    const key = credId ?? id
    const cached = tokenCache.get(key)
    if (cached && cached.refreshToken === secrets.refreshToken && cached.expiresAt - Date.now() > 60_000)
      return asAuth(cached.accessToken)
    let job = inflight.get(key)
    if (!job) {
      job = (async () => {
        if (!secrets.refreshToken) throw new Error(`OAuth2 resource "${id}" has no refreshToken`)
        const target = await oauthTarget(id, cfg, secrets, baseUrl)
        const tokens = await refreshAuthorization(target.serverUrl, {
          metadata: target.metadata,
          clientInformation: target.clientInformation,
          refreshToken: secrets.refreshToken,
          ...(cfg.scopes?.length ? { scope: cfg.scopes.join(' ') } : {}),
          ...(target.resource ? { resource: target.resource } : {}),
        })
        const nextRefresh = tokens.refresh_token ?? secrets.refreshToken
        if (nextRefresh !== secrets.refreshToken) await saveSecrets({ ...secrets, refreshToken: nextRefresh })
        tokenCache.set(key, {
          accessToken: tokens.access_token,
          expiresAt: Date.now() + (tokens.expires_in ?? 3600) * 1000,
          refreshToken: nextRefresh,
        })
        return asAuth(tokens.access_token)
      })().finally(() => inflight.delete(key))
      inflight.set(key, job)
    }
    return job
  },
} satisfies AuthDriver<OAuth2Config> & { schema: typeof oauth2Schema }
