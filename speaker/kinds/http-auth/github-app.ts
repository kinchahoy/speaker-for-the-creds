import { sign } from 'node:crypto'
import { z } from 'zod'
import type { AuthDriver, ResolvedAuth } from '../types.ts'
import { singleFlight } from './single-flight.ts'
import { bearerToken } from './static.ts'

const githubAppSchema = z.object({
  type: z.literal('github_app'),
  appId: z.string().min(1),
  installationId: z.string().min(1),
  apiBase: z.url().optional(),
})

type GitHubAppConfig = z.infer<typeof githubAppSchema>

const cache = new Map<string, { token: string; expiresAt: number }>()
const refreshOnce = singleFlight<string>()
const defaultApiBase = 'https://api.github.com'
const b64 = (obj: object) => Buffer.from(JSON.stringify(obj)).toString('base64url')

function signAppJwt(appId: string, privateKeyPem: string): string {
  const now = Math.floor(Date.now() / 1000)
  const unsigned = `${b64({ alg: 'RS256', typ: 'JWT' })}.${b64({ iat: now, exp: now + 60, iss: appId })}`
  const sig = sign('RSA-SHA256', Buffer.from(unsigned), privateKeyPem).toString('base64url')
  return `${unsigned}.${sig}`
}

const asAuth = (token: string, scopedRepo: boolean): ResolvedAuth => ({
  ...bearerToken(token),
  nativelyScoped: scopedRepo ? ['repo'] : [],
})

const revokeToken = (apiBase: string, token: string) =>
  fetch(`${apiBase}/installation/token`, {
    method: 'DELETE',
    headers: {
      authorization: `Bearer ${token}`,
      accept: 'application/vnd.github+json',
      'user-agent': 'speaker-creds',
    },
    signal: AbortSignal.timeout(5_000),
  }).catch(() => undefined)

export const githubAppAuth = {
  type: 'github_app',
  schema: githubAppSchema,
  secretsSchema: z.object({ privateKeyPem: z.string().min(1) }),
  ready: (_cfg, secrets) => Boolean(secrets.privateKeyPem),
  async resolve({ id, cfg, secrets, grant }) {
    const key = grant?.id ?? id
    const repo = typeof grant?.grant.params.repo === 'string' ? grant.grant.params.repo : undefined
    const cached = cache.get(key)
    if (cached && cached.expiresAt - Date.now() > 60_000) return asAuth(cached.token, Boolean(repo))
    const token = await refreshOnce(key, async () => {
      const apiBase = (cfg.apiBase ?? defaultApiBase).replace(/\/$/, '')
      const jwt = signAppJwt(cfg.appId, secrets.privateKeyPem)
      const level = grant?.grant.action === 'write' ? 'write' : 'read'
      const repoName = repo?.split('/')[1]
      const body = {
        ...(repoName ? { repositories: [repoName] } : {}),
        permissions: { metadata: 'read', contents: level, issues: level, pull_requests: level },
      }
      const res = await fetch(`${apiBase}/app/installations/${encodeURIComponent(cfg.installationId)}/access_tokens`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${jwt}`,
          accept: 'application/vnd.github+json',
          'user-agent': 'speaker-creds',
          'content-type': 'application/json',
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(10_000),
      })
      if (!res.ok) throw new Error(`GitHub App token mint failed (${res.status}): ${await res.text()}`)
      const data = (await res.json()) as {
        token: string
        expires_at?: string
        repositories?: { full_name?: string }[]
      }
      if (repo && !data.repositories?.some((r) => r.full_name?.toLowerCase() === repo.toLowerCase())) {
        await revokeToken(apiBase, data.token)
        throw new Error(`GitHub App installation does not own "${repo}"`)
      }
      const expiresAt = data.expires_at ? Date.parse(data.expires_at) : Date.now() + 3600_000
      cache.set(key, { token: data.token, expiresAt })
      return data.token
    })
    return asAuth(token, Boolean(repo))
  },
  async onEnded({ cfg, grant }) {
    const cached = cache.get(grant.id)
    if (!cached) return
    cache.delete(grant.id)
    await revokeToken((cfg.apiBase ?? defaultApiBase).replace(/\/$/, ''), cached.token)
  },
} satisfies AuthDriver<GitHubAppConfig> & { schema: typeof githubAppSchema }
