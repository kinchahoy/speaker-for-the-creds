import { randomBytes, timingSafeEqual } from 'node:crypto'
import {
  discoverOAuthServerInfo,
  exchangeAuthorization,
  refreshAuthorization,
  registerClient,
  startAuthorization,
  type AuthorizationServerMetadata,
  type OAuthClientInformationMixed,
  type OAuthTokens,
} from '@modelcontextprotocol/client'
import type { Hono } from 'hono'
import { getCookie, setCookie, deleteCookie } from 'hono/cookie'
import { HTTPException } from 'hono/http-exception'
import { z } from 'zod'
import { idSchema } from '../../grants.ts'
import type { AuthDriver, KindEnv, ResolvedAuth } from '../types.ts'
import { singleFlight } from './single-flight.ts'
import { bearerToken } from './static.ts'

const oauth2Schema = z
  .object({
    type: z.literal('oauth2'),
    scopes: z.array(z.string().min(1)).optional(),
    authorizeUrl: z.url().optional(),
    tokenUrl: z.url().optional(),
    clientId: z.string().optional(),
  })
  .refine(({ authorizeUrl, tokenUrl, clientId }) => {
    const count = [authorizeUrl, tokenUrl, clientId].filter((value) => value !== undefined).length
    return count === 0 || count === 3
  }, 'Set authorizeUrl, tokenUrl, and clientId together')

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
  session: string
  nonce: string
  codeVerifier: string
  redirectUrl: string
  expiresAt: number
}

const sameHash = (a: string, b: string) => {
  const left = Buffer.from(a)
  const right = Buffer.from(b)
  return left.length === right.length && timingSafeEqual(left, right)
}

const callback = '/kinds/http/oauth/callback'
const cookie = 'speaker_oauth'

function oauthResource(env: KindEnv, id: string) {
  const raw = env.configOf(id)
  if (raw?.kind !== 'http') return
  const cfg = oauth2Schema.safeParse(raw.auth)
  const credId = idSchema.safeParse(raw.credential ?? id)
  if (cfg.success && credId.success)
    return { cfg: cfg.data, credId: credId.data, baseUrl: typeof raw.baseUrl === 'string' ? raw.baseUrl : undefined }
}

const pending = new Map<string, PendingState>()
const tokenCache = new Map<string, { accessToken: string; expiresAt: number; refreshToken: string }>()
const refreshOnce = singleFlight<ResolvedAuth>()

function rememberToken(key: string, refreshToken: string, tokens: OAuthTokens) {
  tokenCache.set(key, {
    accessToken: tokens.access_token,
    expiresAt: Date.now() + (tokens.expires_in ?? 3600) * 1000,
    refreshToken,
  })
}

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
      const session = getCookie(c, 'speaker_session')
      if (!session) throw new HTTPException(401, { message: 'Sign in at /admin' })
      const id = c.req.query('id') ?? ''
      const resource = oauthResource(env, id)
      if (!resource) throw new HTTPException(404, { message: 'Unknown OAuth2 resource' })
      const { cfg, credId, baseUrl } = resource
      const redirectUrl = `${env.publicUrl.replace(/\/$/, '')}/admin${callback}`
      const now = Date.now()
      for (const [k, v] of pending) if (v.expiresAt <= now) pending.delete(k)
      const state = randomBytes(24).toString('base64url')
      const nonce = randomBytes(24).toString('base64url')
      const scope = cfg.scopes?.join(' ')
      try {
        const target = await oauthTarget(id, cfg, env.secretsOf(credId), baseUrl, redirectUrl)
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
          session,
          nonce,
          codeVerifier,
          redirectUrl,
          expiresAt: now + 600_000,
        })
        setCookie(c, cookie, nonce, {
          httpOnly: true,
          sameSite: 'Lax',
          secure: new URL(env.publicUrl).protocol === 'https:',
          path: `/admin${callback}`,
          maxAge: 600,
        })
        return c.redirect(authorizationUrl.toString(), 302)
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
      return bearerToken(cached.accessToken)
    return refreshOnce(key, async () => {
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
      rememberToken(key, nextRefresh, tokens)
      return bearerToken(tokens.access_token)
    })
  },
} satisfies AuthDriver<OAuth2Config> & { schema: typeof oauth2Schema }

export function mountOAuthCallback(admin: Hono, env: KindEnv, isSessionLive: (session: string) => boolean): void {
  admin.get(callback, async (c) => {
    if (!env.isUnlocked()) throw new HTTPException(409, { message: 'Unlock speaker first' })
    const nonce = getCookie(c, cookie)
    const { state, code, iss, error, error_description } = c.req.query()
    const entry = state ? pending.get(state) : undefined
    if (!entry || entry.expiresAt <= Date.now()) {
      if (state) pending.delete(state)
      throw new HTTPException(400, { message: 'Invalid or expired OAuth state' })
    }
    if (!nonce || !sameHash(entry.nonce, nonce) || !isSessionLive(entry.session))
      throw new HTTPException(400, { message: 'Invalid or expired OAuth state' })
    pending.delete(state!)
    deleteCookie(c, cookie, { path: `/admin${callback}` })
    if (oauthResource(env, entry.id)?.credId !== entry.credId)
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
      if (nextSecrets.refreshToken) rememberToken(entry.credId, nextSecrets.refreshToken, tokens)
      env.audit('oauth_connected', { resource: entry.id })
      return c.redirect('/admin/setup', 303)
    } catch (err) {
      if (err instanceof HTTPException) throw err
      throw new HTTPException(400, { message: (err as Error).message })
    }
  })
}
