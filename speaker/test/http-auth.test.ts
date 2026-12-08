import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync, verify } from 'node:crypto'
import { once } from 'node:events'
import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import test from 'node:test'
import { githubAppAuth } from '../kinds/http-auth/github-app.ts'
import { oauth2Auth } from '../kinds/http-auth/oauth2.ts'
import { httpConfigSchema, httpKind } from '../kinds/http.ts'
import type { Approval } from '../kinds/types.ts'
import { start } from './fixture.ts'

const presets = JSON.parse(readFileSync(new URL('../presets.json', import.meta.url), 'utf8')) as Record<
  string,
  Record<string, unknown>
>

const readBody = (req: import('node:http').IncomingMessage) =>
  new Promise<string>((resolve) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
  })

test('presets: gcal and linear compile cleanly with oauth2', () => {
  for (const id of ['gcal', 'linear']) {
    const cfg = httpConfigSchema.parse(presets[id])
    const compiled = httpKind.compile(id, cfg, presets)
    assert.equal(compiled.id, id)
    assert.equal(compiled.kind, 'http')
    assert.deepEqual(
      httpKind.setupActions?.(id, cfg, {}).map((a) => a.label),
      ['Connect OAuth'],
    )
  }
})

test('oauth2: single-flight refresh and refresh-token rotation', async (t) => {
  let tokenHits = 0
  const srv = createServer(async (req, res) => {
    if (req.url !== '/token' || req.method !== 'POST') {
      res.statusCode = 404
      return res.end()
    }
    tokenHits++
    const body = new URLSearchParams(await readBody(req))
    assert.equal(body.get('grant_type'), 'refresh_token')
    assert.equal(body.get('refresh_token'), 'rt-initial')
    await new Promise((r) => setTimeout(r, 25))
    res.setHeader('content-type', 'application/json').end(
      JSON.stringify({
        access_token: 'at-rotated-1',
        token_type: 'Bearer',
        expires_in: 3600,
        refresh_token: 'rt-rotated-1',
      }),
    )
  }).listen(0, '127.0.0.1')
  await once(srv, 'listening')
  t.after(() => {
    srv.closeAllConnections()
    srv.close()
  })
  const base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`

  const cfg = oauth2Auth.schema.parse({
    type: 'oauth2',
    authorizeUrl: `${base}/authorize`,
    tokenUrl: `${base}/token`,
    clientId: 'cid-1',
    scopes: ['read'],
  })
  let saved: Record<string, string> = { refreshToken: 'rt-initial', clientSecret: 'sec-1' }
  let saveCalls = 0
  const saveSecrets = async (next: Record<string, string>) => {
    saveCalls++
    saved = next
  }

  const results = await Promise.all(
    Array.from({ length: 5 }, () => oauth2Auth.resolve({ id: 'sf-test', cfg, secrets: saved, saveSecrets })),
  )
  assert.equal(tokenHits, 1)
  assert.equal(saveCalls, 1)
  assert.equal(saved.refreshToken, 'rt-rotated-1')
  for (const r of results) {
    assert.equal(r.proxySecret, 'at-rotated-1')
    const h = new Headers()
    r.apply(h, new URL(`${base}/api`))
    assert.equal(h.get('authorization'), 'Bearer at-rotated-1')
  }

  // Subsequent resolve hits in-memory cache without another /token call.
  const cached = await oauth2Auth.resolve({ id: 'sf-test', cfg, secrets: saved, saveSecrets })
  assert.equal(cached.proxySecret, 'at-rotated-1')
  assert.equal(tokenHits, 1)
})

test('oauth2: discovery, start, callback state/iss checks, and end-to-end API call', async (t) => {
  let base = ''
  let lastChallenge = ''
  let lastRedirect = ''
  let registered = 0
  let apiAuth = ''
  const authCode = 'code-abc-123'

  const oauthServer = createServer(async (req, res) => {
    const u = new URL(req.url ?? '/', base)
    if (u.pathname === '/.well-known/oauth-protected-resource') {
      return res.setHeader('content-type', 'application/json').end(
        JSON.stringify({
          resource: `${base}/mcp`,
          authorization_servers: [base],
        }),
      )
    }
    if (u.pathname === '/.well-known/oauth-authorization-server') {
      return res.setHeader('content-type', 'application/json').end(
        JSON.stringify({
          issuer: base,
          authorization_endpoint: `${base}/authorize`,
          token_endpoint: `${base}/token`,
          registration_endpoint: `${base}/register`,
          response_types_supported: ['code'],
          code_challenge_methods_supported: ['S256'],
          authorization_response_iss_parameter_supported: true,
        }),
      )
    }
    if (u.pathname === '/register' && req.method === 'POST') {
      registered++
      const meta = JSON.parse(await readBody(req)) as { redirect_uris: string[] }
      return res.statusCode === 200
        ? res.setHeader('content-type', 'application/json').end(
            JSON.stringify({
              ...meta,
              client_id: 'dyn-cid',
              client_secret: 'dyn-sec',
            }),
          )
        : undefined
    }
    if (u.pathname === '/token' && req.method === 'POST') {
      const form = new URLSearchParams(await readBody(req))
      assert.equal(form.get('grant_type'), 'authorization_code')
      assert.equal(form.get('code'), authCode)
      assert.equal(form.get('redirect_uri'), lastRedirect)
      const verifier = form.get('code_verifier') ?? ''
      const expectedChallenge = createHash('sha256').update(verifier).digest('base64url')
      assert.equal(expectedChallenge, lastChallenge)
      return res.setHeader('content-type', 'application/json').end(
        JSON.stringify({
          access_token: 'at-live-1',
          token_type: 'Bearer',
          expires_in: 3600,
          refresh_token: 'rt-live-1',
        }),
      )
    }
    if (u.pathname === '/mcp/ping') {
      apiAuth = req.headers.authorization ?? ''
      return res.setHeader('content-type', 'application/json').end('{"pong":true}')
    }
    res.statusCode = 404
    res.end()
  }).listen(0, '127.0.0.1')
  await once(oauthServer, 'listening')
  t.after(() => {
    oauthServer.closeAllConnections()
    oauthServer.close()
  })
  base = `http://127.0.0.1:${(oauthServer.address() as AddressInfo).port}`

  const f = await start(t)
  await f.saveResource('linear', { kind: 'http', baseUrl: `${base}/mcp`, auth: { type: 'oauth2', scopes: ['read'] } })

  // Before connecting, setup page shows Connect OAuth.
  const setupBefore = await (await f.call('/admin?section=services', { headers: { cookie: f.cookie() } })).text()
  assert.match(setupBefore, /\/admin\/kinds\/http\/oauth\/start\?id=linear/)
  assert.match(setupBefore, /Connect OAuth/)

  // Unauthenticated callers cannot reach OAuth start or callback.
  const unauthStart = await f.call('/admin/kinds/http/oauth/start?id=linear')
  assert.equal(unauthStart.status, 303)
  assert.equal(unauthStart.headers.get('location'), '/admin')
  const unauthCb = await f.call('/admin/kinds/http/oauth/callback?code=x&state=y')
  assert.equal(unauthCb.status, 303)
  assert.equal(unauthCb.headers.get('location'), '/admin')

  // Start flow -> redirects to /authorize with PKCE + state.
  const startRes = await f.call('/admin/kinds/http/oauth/start?id=linear', { headers: { cookie: f.cookie() } })
  assert.equal(startRes.status, 302)
  const authUrl = new URL(startRes.headers.get('location')!)
  assert.equal(authUrl.origin + authUrl.pathname, `${base}/authorize`)
  assert.equal(authUrl.searchParams.get('code_challenge_method'), 'S256')
  assert.equal(authUrl.searchParams.get('client_id'), 'dyn-cid')
  lastChallenge = authUrl.searchParams.get('code_challenge') ?? ''
  lastRedirect = authUrl.searchParams.get('redirect_uri') ?? ''
  const state = authUrl.searchParams.get('state') ?? ''
  assert.ok(state.length >= 16)
  assert.equal(registered, 1)

  // Cross-session login CSRF rejected: another valid owner session cannot redeem session 1's state.
  const signin2 = await f.call('/admin/signin', {
    method: 'POST',
    headers: { origin: 'http://localhost' },
    body: new URLSearchParams({ password: 'owner-password-for-tests' }),
  })
  assert.equal(signin2.status, 303)
  const cookie2 = signin2.headers.getSetCookie()[0].split(';')[0]
  const crossSession = await f.call(
    `/admin/kinds/http/oauth/callback?code=${authCode}&state=${encodeURIComponent(state)}&iss=${encodeURIComponent(base)}`,
    { headers: { cookie: cookie2 } },
  )
  assert.equal(crossSession.status, 400)

  // Bad state rejected.
  const badState = await f.call('/admin/kinds/http/oauth/callback?code=x&state=bogus', {
    headers: { cookie: f.cookie() },
  })
  assert.equal(badState.status, 400)

  // Issuer mismatch rejected (and consumes state).
  const badIss = await f.call(
    `/admin/kinds/http/oauth/callback?code=${authCode}&state=${encodeURIComponent(state)}&iss=https://evil.example`,
    { headers: { cookie: f.cookie() } },
  )
  assert.equal(badIss.status, 400)

  // Replaying consumed state fails; start a fresh flow and complete it.
  const replay = await f.call(
    `/admin/kinds/http/oauth/callback?code=${authCode}&state=${encodeURIComponent(state)}&iss=${encodeURIComponent(base)}`,
    { headers: { cookie: f.cookie() } },
  )
  assert.equal(replay.status, 400)

  const startRes2 = await f.call('/admin/kinds/http/oauth/start?id=linear', { headers: { cookie: f.cookie() } })
  assert.equal(startRes2.status, 302)
  const authUrl2 = new URL(startRes2.headers.get('location')!)
  lastChallenge = authUrl2.searchParams.get('code_challenge') ?? ''
  const state2 = authUrl2.searchParams.get('state') ?? ''

  const cbRes = await f.call(
    `/admin/kinds/http/oauth/callback?code=${authCode}&state=${encodeURIComponent(state2)}&iss=${encodeURIComponent(base)}`,
    { headers: { cookie: f.cookie() } },
  )
  assert.equal(cbRes.status, 303)
  assert.equal(cbRes.headers.get('location'), '/admin?section=services')

  // Setup page now shows Reconnect OAuth.
  const setupAfter = await (await f.call('/admin?section=services', { headers: { cookie: f.cookie() } })).text()
  assert.match(setupAfter, /Reconnect OAuth/)

  // Replaying state2 fails (single-use).
  const replay2 = await f.call(
    `/admin/kinds/http/oauth/callback?code=${authCode}&state=${encodeURIComponent(state2)}&iss=${encodeURIComponent(base)}`,
    { headers: { cookie: f.cookie() } },
  )
  assert.equal(replay2.status, 400)

  // Agent can now use the connected OAuth2 service via speaker proxy.
  const agent = await f.enrol('oauth-agent')
  const reqId = await agent.ask(['linear.read'])
  await f.decide(reqId, 'approve')
  const apiRes = await agent.as('/linear/ping')
  assert.equal(apiRes.status, 200)
  assert.equal(apiAuth, 'Bearer at-live-1')
})

test('github_app: RS256 JWT verification, installation token minting/caching, nativelyScoped, and revocation onEnded', async (t) => {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const privateKeyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
  const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' }).toString()

  let mintCount = 0
  let lastMintBody: Record<string, unknown> | undefined
  const revokedTokens: string[] = []

  const gh = createServer(async (req, res) => {
    if (req.url === '/app/installations/67890/access_tokens' && req.method === 'POST') {
      mintCount++
      const auth = req.headers.authorization ?? ''
      assert.ok(auth.startsWith('Bearer '))
      const jwt = auth.slice('Bearer '.length)
      const [hdrB64, payloadB64, sigB64] = jwt.split('.')
      assert.ok(hdrB64 && payloadB64 && sigB64)
      const hdr = JSON.parse(Buffer.from(hdrB64, 'base64url').toString('utf8')) as { alg: string; typ: string }
      const payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8')) as {
        iss: string
        iat: number
        exp: number
      }
      assert.deepEqual(hdr, { alg: 'RS256', typ: 'JWT' })
      assert.equal(payload.iss, '12345')
      assert.equal(payload.exp - payload.iat, 60)
      assert.equal(
        verify('RSA-SHA256', Buffer.from(`${hdrB64}.${payloadB64}`), publicKeyPem, Buffer.from(sigB64, 'base64url')),
        true,
      )
      lastMintBody = JSON.parse(await readBody(req)) as Record<string, unknown>
      return res.setHeader('content-type', 'application/json').end(
        JSON.stringify({
          token: `ghs_minted_${mintCount}`,
          expires_at: new Date(Date.now() + 3600_000).toISOString(),
        }),
      )
    }
    if (req.url === '/installation/token' && req.method === 'DELETE') {
      revokedTokens.push(req.headers.authorization ?? '')
      res.statusCode = 204
      return res.end()
    }
    res.statusCode = 404
    res.end()
  }).listen(0, '127.0.0.1')
  await once(gh, 'listening')
  t.after(() => {
    gh.closeAllConnections()
    gh.close()
  })
  const apiBase = `http://127.0.0.1:${(gh.address() as AddressInfo).port}`

  const cfg = githubAppAuth.schema.parse({
    type: 'github_app',
    appId: '12345',
    installationId: '67890',
    apiBase,
  })
  const secrets = { privateKeyPem }
  const grant: Approval = {
    id: 'grant-gh-1',
    kind: 'http',
    subject: 'agent-1',
    grant: { resource: 'github', action: 'write', params: { repo: 'myorg/myrepo' } },
    key: 'github.write[repo=myorg/myrepo]',
    state: 'granted',
    requestId: 'req-1',
    expiresAt: null,
    reach: [apiBase],
    uses: 0,
    lastUsedAt: null,
  }

  const resolved1 = await githubAppAuth.resolve({
    id: 'github',
    cfg,
    secrets,
    saveSecrets: async () => undefined,
    grant,
  })
  assert.equal(mintCount, 1)
  assert.equal(resolved1.proxySecret, 'ghs_minted_1')
  assert.deepEqual(resolved1.nativelyScoped, ['repo'])
  assert.deepEqual(lastMintBody, {
    repositories: ['myrepo'],
    permissions: { metadata: 'read', contents: 'write', issues: 'write', pull_requests: 'write' },
  })
  const h = new Headers()
  resolved1.apply(h, new URL(`${apiBase}/graphql`))
  assert.equal(h.get('authorization'), 'Bearer ghs_minted_1')

  // Cached on second resolve for the same grant.
  const resolved2 = await githubAppAuth.resolve({
    id: 'github',
    cfg,
    secrets,
    saveSecrets: async () => undefined,
    grant,
  })
  assert.equal(mintCount, 1)
  assert.equal(resolved2.proxySecret, 'ghs_minted_1')

  // Revocation in onEnded deletes from cache and calls DELETE /installation/token.
  await githubAppAuth.onEnded!({ id: 'github', cfg, secrets, grant })
  assert.deepEqual(revokedTokens, ['Bearer ghs_minted_1'])

  // Resolving again mints a fresh token; unscoped read grant omits repositories and has empty nativelyScoped.
  const readGrant: Approval = {
    ...grant,
    id: 'grant-gh-2',
    grant: { resource: 'github', action: 'read', params: {} },
  }
  const resolved3 = await githubAppAuth.resolve({
    id: 'github',
    cfg,
    secrets,
    saveSecrets: async () => undefined,
    grant: readGrant,
  })
  assert.equal(mintCount, 2)
  assert.deepEqual(resolved3.nativelyScoped, [])
  assert.deepEqual(lastMintBody, {
    permissions: { metadata: 'read', contents: 'read', issues: 'read', pull_requests: 'read' },
  })

  // End-to-end check: httpKind.onEnded delegates to githubAppAuth.onEnded on grant revocation.
  const f = await start(t)
  await f.saveResource(
    'ghapp',
    {
      kind: 'http',
      baseUrl: apiBase,
      auth: { type: 'github_app', appId: '12345', installationId: '67890', apiBase },
      scopes: {
        repo: { type: 'slug', minSegments: 2, allow: ['/repos/{repo}/**'], doors: ['git-packfile-workflows'] },
      },
    },
    { privateKeyPem },
  )
  const agent = await f.enrol('gh-agent')
  const reqId = await agent.ask([{ resource: 'ghapp', action: 'write', repo: 'myorg/myrepo' }])
  await f.decide(reqId, 'approve')
  // Wait briefly for onGranted to mint and clear doors, then revoke and verify DELETE /installation/token.
  const active = await f.grants()
  assert.equal(active.length, 1)
  await f.revoke(active[0].key)
  await new Promise((r) => setTimeout(r, 50))
  assert.equal(revokedTokens.length, 2)
  assert.equal(revokedTokens[1], 'Bearer ghs_minted_3')
})
