import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync, verify } from 'node:crypto'
import { once } from 'node:events'
import { createServer, type RequestListener } from 'node:http'
import type { AddressInfo } from 'node:net'
import { text } from 'node:stream/consumers'
import test, { type TestContext } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { ownerPassword, start } from './fixture.ts'

async function upstream(t: TestContext, handle: RequestListener) {
  const server = createServer(handle).listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}

test('the owner connects OAuth, then an approved agent uses rotating credentials', async (t) => {
  let verifierHash = ''
  const refreshes: (string | null)[] = []
  const received: (string | undefined)[] = []
  const url = await upstream(t, async (req, res) => {
    const json = (body: object) => res.setHeader('content-type', 'application/json').end(JSON.stringify(body))
    switch (req.url) {
      case '/.well-known/oauth-protected-resource':
        return json({ resource: `${url}/mcp`, authorization_servers: [url] })
      case '/.well-known/oauth-authorization-server':
        return json({
          issuer: url,
          authorization_endpoint: `${url}/authorize`,
          token_endpoint: `${url}/token`,
          registration_endpoint: `${url}/register`,
          response_types_supported: ['code'],
          code_challenge_methods_supported: ['S256'],
          authorization_response_iss_parameter_supported: true,
        })
      case '/register':
        return json({ ...JSON.parse(await text(req)), client_id: 'client', client_secret: 'secret' })
      case '/token': {
        const params = new URLSearchParams(await text(req))
        if (params.get('grant_type') === 'authorization_code') {
          assert.equal(params.get('code'), 'code')
          assert.equal(createHash('sha256').update(params.get('code_verifier')!).digest('base64url'), verifierHash)
        } else {
          refreshes.push(params.get('refresh_token'))
          await sleep(25)
        }
        const n = refreshes.length
        return json({
          access_token: `access-${n}`,
          refresh_token: `refresh-${n}`,
          token_type: 'Bearer',
          expires_in: n < 2 ? 1 : 3600,
        })
      }
      case '/mcp/ping':
        received.push(req.headers.authorization)
        return json({ ok: true })
      default:
        return res.writeHead(404).end()
    }
  })
  const f = await start(t)
  const oauth = '/admin/kinds/http/oauth'
  await f.saveResource('remote', { kind: 'http', baseUrl: `${url}/mcp`, auth: { type: 'oauth2' } })
  assert.equal((await f.call(`${oauth}/start?id=remote`)).status, 303)
  const connect = async (issuer = url) => {
    const res = await f.call(`${oauth}/start?id=remote`, { headers: { cookie: f.cookie() } })
    assert.equal(res.status, 302)
    const location = new URL(res.headers.get('location')!)
    assert.equal(location.searchParams.get('code_challenge_method'), 'S256')
    verifierHash = location.searchParams.get('code_challenge')!
    const nonce = res.headers.getSetCookie().find((cookie) => cookie.startsWith('speaker_oauth='))!
    assert.match(nonce, /HttpOnly.*SameSite=Lax|SameSite=Lax.*HttpOnly/i)
    const query = new URLSearchParams({ code: 'code', state: location.searchParams.get('state')!, iss: issuer })
    return { path: `${oauth}/callback?${query}`, cookie: nonce.split(';')[0] }
  }

  const wrong = await connect('https://other.example')
  assert.equal((await f.call(wrong.path, { headers: { cookie: wrong.cookie } })).status, 400)
  const callback = await connect()
  const otherOwner = await f.post('/admin/signin', { password: ownerPassword })
  assert.equal(
    (await f.call(callback.path, { headers: { cookie: otherOwner.headers.getSetCookie()[0].split(';')[0] } })).status,
    400,
  )
  const finish = () => f.call(callback.path, { headers: { cookie: callback.cookie } })
  assert.equal((await finish()).headers.get('location'), '/admin/setup')
  assert.equal((await finish()).status, 400)

  const agent = await f.enrol()
  const id = await agent.ask(['remote.read'])
  await f.decide(id, 'approve')
  assert.deepEqual(
    (await Promise.all([agent.as('/remote/ping'), agent.as('/remote/ping')])).map((r) => r.status),
    [200, 200],
  )
  assert.deepEqual(refreshes, ['refresh-0', 'refresh-1'])
  assert.deepEqual(received, ['Bearer access-2', 'Bearer access-2'])
})

test('GitHub App approval is retryable after mint failure and revokes the provider token', async (t) => {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
  let available = false
  let minted = 0
  const revoked = Promise.withResolvers<string | undefined>()
  const url = await upstream(t, async (req, res) => {
    if (req.url === '/app/installations/67890/access_tokens' && req.method === 'POST') {
      if (!available) return res.writeHead(503).end()
      const [header, payload, signature] = req.headers.authorization!.slice(7).split('.')
      assert.equal(JSON.parse(Buffer.from(payload, 'base64url').toString()).iss, '12345')
      assert.ok(
        verify('RSA-SHA256', Buffer.from(`${header}.${payload}`), publicKey, Buffer.from(signature, 'base64url')),
      )
      const info = JSON.parse(await text(req))
      assert.deepEqual(info.repositories, ['notes'])
      assert.equal(info.permissions.contents, 'write')
      minted++
      return res
        .setHeader('content-type', 'application/json')
        .end(JSON.stringify({ token: 'installation-token', repositories: [{ full_name: 'org/notes' }] }))
    }
    if (req.url === '/installation/token' && req.method === 'DELETE') {
      revoked.resolve(req.headers.authorization)
      return res.writeHead(204).end()
    }
    assert.equal(req.url, '/repos/org/notes/issues')
    assert.equal(req.headers.authorization, 'Bearer installation-token')
    return res.end('ok')
  })
  const f = await start(t)
  await f.saveResource(
    'github',
    {
      kind: 'http',
      baseUrl: url,
      auth: { type: 'github_app', appId: '12345', installationId: '67890', apiBase: url },
      scopes: { repo: { type: 'slug', minSegments: 2, allow: ['/repos/{repo}/**'] } },
    },
    { privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString() },
  )
  const agent = await f.enrol()
  const request = await agent.ask([{ resource: 'github', action: 'write', repo: 'org/notes' }])
  const key = 'github.write[repo=org/notes]'
  const failure = await f.form(`/requests/${request}/approve`, { duration: '1h', items: key, shown: key })
  assert.equal(failure.status, 502)
  assert.equal((await f.grants()).length, 0)
  assert.equal((await f.cards())[0].id, request)
  assert.ok(!(await f.audit()).some((entry) => entry.event === 'grant_created' && entry.item === key))
  available = true
  await f.decide(request, 'approve')
  const result = await agent.as('/github/repos/org/notes/issues', f.json({ title: 'Example' }))
  assert.equal(result.status, 200)
  assert.equal(minted, 1)
  await f.revoke(key)
  assert.equal(await revoked.promise, 'Bearer installation-token')
})
