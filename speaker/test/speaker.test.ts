import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { createServer, request as httpRequest } from 'node:http'
import { createServer as httpsServer } from 'node:https'
import { connect, getCACertificates, setDefaultCACertificates } from 'node:tls'
import { once } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { existsSync, readdirSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { promisify } from 'node:util'
import WebSocket from 'ws'
import { type Fixture, freePort, ownerPassword, sha, start } from './fixture.ts'

const KEY = 'secret-only-the-upstream-should-see'
const run = promisify(execFile)
const body = async (response: Response) => (await response.json()) as Record<string, any>
const error = async (response: Response) => (await body(response)).error
const grant = async (f: Fixture, a: Awaited<ReturnType<Fixture['enrol']>>, ...want: Parameters<typeof a.ask>[0]) =>
  f.decide(await a.ask(want), 'approve')

test('owner setup, enrollment, scoped HTTP approval, and revocation', async (t) => {
  const f = await start(t, { env: { TRUSTED_PROXY: '127.0.0.1', PROXY_PORT: undefined } })
  const source = { 'x-forwarded-for': '100.64.0.7' }
  const agent = await f.enrol('notes agent', source)
  const as = (path: string, init?: RequestInit, headers?: Record<string, string>) =>
    agent.as(path, init, { ...source, ...headers })

  const demo = await as('/demo/check')
  assert.equal(demo.status, 200)
  assert.equal((await body(demo)).credential, 'accepted')
  assert.equal(await error(await agent.as('/demo/check')), 'enroll')
  const note = await as('/demo/note', f.json({}), { 'speaker-reason': 'Try the demo' })
  assert.equal(note.status, 403)
  await f.decide((await body(note)).request, 'approve')
  assert.equal((await as('/demo/note', f.json({}))).status, 200)
  assert.equal((await f.call('/_speaker/proxy/ca.pem')).status, 404)
  assert.equal((await f.post('/admin/resources/save', {}, { origin: 'https://elsewhere.example' })).status, 403)

  assert.equal(
    (
      await f.saveHttp(
        'notes',
        {
          readPolicy: 'open',
          read: ['POST /lookup', 'body.operation=lookup'],
          scopes: { folder: { type: 'slug', example: 'work', allow: ['POST /{folder}/**'] } },
        },
        KEY,
      )
    ).status,
    303,
  )
  const guide = await (await as('/_speaker/catalog?format=text')).text()
  assert.match(guide, /notes.read \(open\) or notes.write/)
  assert.ok(guide.includes('{"resource":"notes","action":"write","folder":"work"}'))
  assert.equal((await as('/notes/lookup', f.json({ operation: 'lookup' }))).status, 200)
  assert.equal(await error(await as('/notes/lookup', f.json({ operation: 'replace' }))), 'approval_required')
  assert.equal((await f.cards()).length, 0, 'a call without a reason does not notify the owner')

  const want = { resource: 'notes', action: 'write', folder: 'work', max: 2 }
  const ask = async () => {
    const response = await as(
      '/_speaker/requests',
      f.json({ want: [want], reason: 'Update work notes', duration: '1h' }),
    )
    assert.equal(response.status, 202)
    return (await body(response)).id as string
  }
  const denied = await ask()
  await f.decide(denied, 'deny')
  assert.equal(await error(await as('/notes/work/note', f.json({}))), 'approval_required')

  const approved = await ask()
  const html = await (await f.call('/admin', { headers: { cookie: f.cookie() } })).text()
  assert.match(html, /Update work notes/)
  assert.match(html, /folder: work/)
  assert.match(html, /2 calls max/)
  await f.decide(approved, 'approve')
  const wider = await as('/_speaker/requests', f.json({ want: ['notes.write'], reason: 'Any folder', duration: '1h' }))
  const widerId = (await body(wider)).id
  assert.ok((await f.cards()).find((card) => card.id === widerId)?.items[0].wider)
  await f.decide(widerId, 'deny')

  const call = (folder: string) => as(`/notes/${folder}/note`, f.json({}))
  assert.equal(await error(await call('personal')), 'denied')
  const allowed = await call('work')
  assert.equal(allowed.status, 200)
  assert.equal(f.seen.at(-1)?.headers.authorization, `Bearer ${KEY}`)
  assert.ok(!(await allowed.text()).includes(KEY))
  const last = await Promise.all([call('work'), call('work')])
  assert.deepEqual(last.map((res) => res.status).sort(), [200, 403])
  assert.ok(!(await f.grants()).some((g) => g.grant.resource === 'notes'), 'spent grants end')

  await f.decide(await ask(), 'approve')

  const active = (await f.grants()).find((g) => g.grant.resource === 'notes')!
  await f.revoke(active.key)
  assert.equal(await error(await call('work')), 'approval_required')

  const events = await f.audit()
  for (const event of ['request_decided', 'grant_created', 'proxy', 'grant_revoked'])
    assert.ok(
      events.some((entry) => entry.event === event && entry.agent === agent.id),
      event,
    )
  assert.ok(!JSON.stringify(events).includes(KEY))

  const restart = await start(t, { dir: f.dir })
  assert.equal(await error(await restart.call('/notes/work/note')), 'locked')
  await restart.signIn()
  const after = await restart.grants()
  assert.equal(after.length, 1, 'live non-revoked grants persist across restart')
  assert.ok(!after.some((g) => g.grant.resource === 'notes'), 'revoked grants stay revoked')
})

async function sandbox(f: Fixture) {
  const bearer = { authorization: 'Bearer host-token', 'content-type': 'application/json' }
  const registered = await f.call(
    '/_speaker/hosts',
    f.json({ name: 'box', kinds: ['site', 'schedule'], tokenHash: sha('host-token') }),
  )
  assert.equal((await f.form(`/hosts/${(await body(registered)).id}/approve`, {})).status, 303)
  const made = await f.call('/_speaker/hosts/agents', {
    method: 'POST',
    headers: bearer,
    body: '{"label":"pi","agent":"Test LLM · Pi on box"}',
  })
  const agent = (await body(made)) as { id: string; token: string }
  const as = (path: string, init: RequestInit = {}) =>
    f.call(path, { ...init, headers: { authorization: `Bearer ${agent.token}`, 'content-type': 'application/json' } })
  const ask = (want: Parameters<Awaited<ReturnType<Fixture['enrol']>>['ask']>[0]) =>
    f.call('/_speaker/requests', f.json({ agentId: agent.id, want, reason: 'test', duration: '1h' }, bearer))
  return { agent, as, ask }
}

async function viaProxy(
  f: Fixture,
  token: string,
  host: string,
  port: number,
  authorization: string,
  method = 'GET',
  path = '/',
  bodyText?: string,
  extraHeaders: Record<string, string> = {},
) {
  const ca = await (await f.call('/_speaker/proxy/ca.pem')).text()
  const connecting = httpRequest({
    port: f.proxyPort,
    host: '127.0.0.1',
    method: 'CONNECT',
    path: `${host}:${port}`,
    headers: { 'proxy-authorization': `Basic ${Buffer.from(`agent:${token}`).toString('base64')}` },
  }).end()
  const [answer, socket] = await once(connecting, 'connect')
  if (answer.statusCode !== 200) return answer.statusCode as number
  const tls = connect({ socket, servername: host, ca })
  const headers: Record<string, string> = { ...extraHeaders, authorization }
  if (bodyText !== undefined) {
    headers['content-type'] = 'application/json'
    headers['content-length'] = String(Buffer.byteLength(bodyText))
  }
  const sent = httpRequest({ createConnection: () => tls, host, port, method, path, headers })
  sent.end(bodyText)
  const [response] = await once(sent, 'response')
  tls.destroy()
  return response.statusCode as number
}

test('proxy.ts: site: pass-through coexistence with http grants blocks placeholders, disallowed methods, and private IPs', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'speaker-proxy-coexist-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const pem = (name: string) => join(dir, name)
  await run('openssl', [
    'req',
    '-x509',
    '-newkey',
    'ec',
    '-pkeyopt',
    'ec_paramgen_curve:P-256',
    '-nodes',
    '-days',
    '1',
    '-subj',
    '/CN=localhost',
    '-addext',
    'subjectAltName=DNS:localhost',
    '-keyout',
    pem('key'),
    '-out',
    pem('cert'),
  ])
  const identity = { key: await readFile(pem('key')), cert: await readFile(pem('cert')) }
  const originalCAs = getCACertificates('default')
  setDefaultCACertificates([...originalCAs, identity.cert.toString()])
  t.after(() => setDefaultCACertificates(originalCAs))
  const seenAuth: (string | undefined)[] = []
  const seenOverrideHeaders: string[][] = []
  const upstream = httpsServer(identity, (req, res) => {
    seenAuth.push(req.headers.authorization)
    seenOverrideHeaders.push(
      ['x-http-method-override', 'x-http-method', 'x-method-override'].filter((h) => h in req.headers),
    )
    res.end('ok')
  }).listen(0)
  t.after(() => {
    upstream.closeAllConnections()
    upstream.close()
  })
  await once(upstream, 'listening')
  const port = (upstream.address() as { port: number }).port

  const f = await start(t)
  const real = 'ghp_real_coexistence_secret'
  assert.equal(
    (
      await f.saveHttp(
        'GH',
        {
          baseUrl: undefined,
          hosts: ['localhost'],
          env: 'GH_TOKEN',
          scopes: { repo: { type: 'slug', minSegments: 2, allow: ['git:localhost/{repo}'] } },
        },
        real,
      )
    ).status,
    303,
  )
  const h = await sandbox(f)
  assert.equal((await h.as('/admin/api/pending')).status, 401)
  assert.equal((await h.ask([{ resource: 'GH', action: 'read', repo: 'org/repo' }, 'site:localhost'])).status, 202)
  await f.decide((await f.cards())[0].id, 'approve')
  const cat = (await (await h.as('/_speaker/catalog')).json()) as {
    resources: { id: string; howToUse?: { env?: Record<string, string> } }[]
  }
  const placeholder = cat.resources.find((r) => r.id === 'GH')?.howToUse?.env?.GH_TOKEN ?? ''
  assert.ok(placeholder.startsWith('spk_'))

  // Helper connecting to proxy using the sandboxed agent's token.
  const callProxy = (auth: string, method = 'GET', extraHeaders: Record<string, string> = {}) =>
    viaProxy(
      f,
      h.agent.token,
      'localhost',
      port,
      auth,
      method,
      method === 'GET' ? '/org/repo.git/info/refs?service=git-upload-pack' : '/org/repo.git/git-receive-pack',
      undefined,
      extraHeaders,
    )
  // Valid placeholder hits the http grant and swaps in the real secret, stripping method-override headers.
  assert.equal(
    await callProxy(`Bearer ${placeholder}`, 'GET', {
      'x-http-method-override': 'DELETE',
      'x-http-method': 'DELETE',
      'x-method-override': 'DELETE',
    }),
    200,
  )
  assert.deepEqual(seenAuth, [`Bearer ${real}`])
  assert.deepEqual(seenOverrideHeaders, [[]])
  // Direct reverse proxy (api.ts) strips the same method-override and hop-by-hop headers.
  assert.equal((await f.saveHttp('API', {}, real)).status, 303)
  const reqApiRes = await h.ask(['API.read'])
  assert.equal(reqApiRes.status, 202)
  const reqApi = ((await reqApiRes.json()) as { id: string }).id
  await f.decide(reqApi, 'approve')
  const apiRes = await h.as('/API/items', {
    headers: {
      'x-http-method-override': 'DELETE',
      'x-http-method': 'DELETE',
      'x-method-override': 'DELETE',
      'proxy-connection': 'keep-alive',
    },
  })
  assert.equal(apiRes.status, 200)
  const lastUpstream = f.seen.at(-1)!
  for (const hdr of ['x-http-method-override', 'x-http-method', 'x-method-override', 'proxy-connection']) {
    assert.equal(hdr in lastUpstream.headers, false, `${hdr} stripped`)
  }
  // Disallowed method for GH.read is refused and does NOT fall through to site:localhost.
  assert.equal(await callProxy(`Bearer ${placeholder}`, 'POST'), 403)
  // Any stale/unknown speaker placeholder (spk_...) is refused and never forwarded via site:localhost.
  assert.equal(await callProxy('Bearer spk_00000000000000000000000000000000', 'GET'), 403)
  // Unauthenticated / third-party header reaching site:localhost is blocked by private IP SSRF protection (127.0.0.1).
  assert.equal(await callProxy('Bearer user-supplied-token', 'GET'), 403)
  assert.deepEqual(seenAuth, [`Bearer ${real}`])

  assert.equal(
    await viaProxy(
      f,
      h.agent.token,
      'localhost',
      port,
      `Bearer ${placeholder}`,
      'GET',
      '/other/repo.git/info/refs?service=git-upload-pack',
    ),
    403,
  )
  await f.revoke('GH.read[repo=org/repo]')
  assert.equal(await callProxy(`Bearer ${placeholder}`), 403)
  assert.deepEqual(seenAuth, [`Bearer ${real}`])
})

// The dev Chromium from Playwright's cache; the broker runs as this same user here.
const chromium = () => {
  const cache = join(homedir(), '.cache/ms-playwright')
  const found = (existsSync(cache) ? readdirSync(cache) : [])
    .filter((name) => /^chromium-\d+$/.test(name))
    .map((name) => join(cache, name, 'chrome-linux64/chrome'))
    .findLast(existsSync)
  assert.ok(found, `No Chromium in ${cache}: run pnpm dlx playwright install chromium`)
  return found
}

test('a browser site: the owner signs in through the live view, then a granted agent drives it with allowlisted commands', async (t) => {
  // First: it throws when Chromium is missing, and a server already listening would keep the run alive.
  const executable = chromium()
  // A login form that sets a cookie and greets the signed-in user.
  const site = createServer((req, res) => {
    if (req.method === 'POST') {
      let form = ''
      req.on('data', (chunk) => (form += chunk))
      req.on('end', () => {
        const user = new URLSearchParams(form).get('username')
        res.writeHead(302, { 'set-cookie': `sid=${user}; HttpOnly`, location: '/home' }).end()
      })
      return
    }
    const user = /sid=(\w+)/.exec(req.headers.cookie ?? '')?.[1]
    res.writeHead(200, { 'content-type': 'text/html' })
    res.end(
      req.url === '/home'
        ? `<h1>${user ? `Welcome ${user}` : 'not signed in'}</h1>`
        : '<title>Login</title><form method=post action=/login><input name=username placeholder=username aria-label=username><input name=password type=password aria-label=password><button>Sign in</button></form>',
    )
  })
  site.listen(0, '127.0.0.1')
  await once(site, 'listening')
  const startUrl = `http://127.0.0.1:${(site.address() as { port: number }).port}/`
  const token = 'browser-broker-token-for-tests-0123456789'
  const port = await freePort()
  const broker = spawn('node', ['browser-broker.ts'], {
    cwd: new URL('..', import.meta.url),
    env: {
      ...process.env,
      BROWSER_BROKER_PORT: String(port),
      BROWSER_BROKER_TOKEN: token,
      AGENT_BROWSER_EXECUTABLE_PATH: executable,
    },
    stdio: ['ignore', 'pipe', 'inherit'],
  })
  t.after(() => {
    broker.kill()
    site.close()
  })
  await once(broker.stdout, 'data')
  const f = await start(t, { env: { BROWSER_BROKER_URL: `http://127.0.0.1:${port}`, BROWSER_BROKER_TOKEN: token } })
  assert.equal((await f.saveResource('shop', { kind: 'browser', startUrl, domains: ['127.0.0.1'] })).status, 303)
  // A saved login is tied to the exact HTTPS destination, even when both hosts are allowed.
  const config = { kind: 'browser', domains: ['one.example', 'two.example'], startUrl: 'https://one.example/login' }
  const credentials = { username: 'demo', password: 'only for the first site' }
  const saved = await f.saveResource('saved', config, credentials)
  assert.equal(saved.headers.get('location'), '/admin/setup#setup-resources')
  const moved = await f.saveResource('saved', { ...config, startUrl: 'https://two.example/login' })
  assert.match(moved.headers.get('location')!, /error=/)
  const plain = await f.saveResource('plain', { ...config, startUrl: 'http://one.example/login' }, credentials)
  assert.match(plain.headers.get('location')!, /error=/)
  // No browser runs without need: it opens only once an agent asks for the site.
  assert.match((await f.form('/browser/shop/open', { life: '1h' })).headers.get('location') ?? '', /[?&]error=/)
  const a = await f.enrol()
  const command = (args: string[], name = 'shop', more: Record<string, string> = {}) =>
    a.as(`/_speaker/browser/${name}`, f.json({ args }), more)
  assert.equal(
    await error(await command(['snapshot', '-i'], 'shop', { 'speaker-reason': 'check shop' })),
    'approval_required',
  )
  const opened = await f.form('/browser/shop/open', { life: '1h' })
  assert.deepEqual([opened.status, opened.headers.get('location')], [303, '/admin/browser/shop'])
  const page = await f.call('/admin/browser/shop', { headers: { cookie: f.cookie() } })
  assert.match(await page.text(), /<canvas/)
  const setupPage = await (await f.call('/admin/setup', { headers: { cookie: f.cookie() } })).text()
  assert.ok(!setupPage.includes(credentials.password))
  assert.match(setupPage, /id="setup-resources"[\s\S]*shop[\s\S]*Active /)

  // The live view: only from the public origin, with the owner's cookie.
  const view = (origin: string) =>
    new WebSocket(`${f.url.replace('http', 'ws')}/admin/browser/shop/ws`, { headers: { cookie: f.cookie(), origin } })
  const [, refused] = await once(
    view('http://evil.example').on('error', () => undefined),
    'unexpected-response',
  )
  assert.equal((refused as { statusCode: number }).statusCode, 403)
  const ws = view('http://localhost')
  const [frame] = (await once(ws, 'message')) as [Buffer]
  assert.deepEqual([...frame.subarray(0, 2)], [0xff, 0xd8], 'frames arrive as JPEG')
  const send = (message: object) => ws.send(JSON.stringify(message))
  const click = async (x: number, y: number) => {
    for (const eventType of ['mousePressed', 'mouseReleased'])
      send({ type: 'input_mouse', eventType, x, y, button: 'left', clickCount: 1 })
    await sleep(200)
  }
  const type = (text: string) => [...text].forEach((c) => send({ type: 'input_keyboard', eventType: 'char', text: c }))
  await click(100, 18)
  type('carol')
  send({ type: 'navigate', url: 'http://example.com/' }) // anything but input is dropped
  await click(285, 18)
  type('pw')
  const enter = { type: 'input_keyboard', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 }
  send({ ...enter, eventType: 'keyDown', text: '\r' })
  send({ ...enter, eventType: 'keyUp' })
  await sleep(1000)
  ws.close()

  // The owner approves; the agent's commands run, and their arguments never reach the log.
  await grant(f, a, 'shop.use')
  const snapshot = await command(['snapshot'])
  assert.match(await snapshot.text(), /Welcome carol/)
  assert.match(await (await command(['get', 'url'])).text(), /\/home$/)
  const shot = await command(['screenshot'])
  assert.equal(shot.headers.get('content-type'), 'image/png')
  assert.deepEqual([...new Uint8Array(await shot.arrayBuffer()).subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47])
  for (const args of [
    ['eval', '1'],
    ['fill', 'e1', '--session', 'other'],
    ['open', 'http://example.com/'],
  ])
    assert.equal((await command(args)).status, 400, args.join(' '))
  assert.equal((await command(['snapshot'], 'nowhere')).status, 404)
  assert.deepEqual((await a.catalog()).resources.find((r: { id: string }) => r.id === 'shop').open, true)

  assert.equal((await f.form('/browser/shop/close', {})).status, 303)
  assert.equal((await command(['snapshot'])).status, 409)
  await f.revoke('shop.use')
  assert.equal((await command(['snapshot'])).status, 403)
  const logged = (await f.audit()).filter((e) => e.event === 'browser_command')
  assert.deepEqual(
    logged.map((e) => e.command),
    ['snapshot', 'get', 'screenshot'],
  )
})

test('real-time SSE events, PWA assets, and Web Push subscriptions work end-to-end', async (t) => {
  const f = await start(t)
  // PWA manifest and service worker are served cleanly.
  const manifest = await f.call('/admin/manifest.json')
  assert.equal(manifest.status, 200)
  assert.equal((await manifest.json()).start_url, '/admin')
  const sw = await f.call('/admin/sw.js')
  assert.equal(sw.status, 200)
  assert.equal(sw.headers.get('service-worker-allowed'), '/admin')

  // Owner API SSE stream pushes an immediate change event when an agent files a request.
  const signInRes = await f.call('/admin/api/signin', f.json({ password: ownerPassword }))
  const { token } = (await signInRes.json()) as { token: string }
  const ac = new AbortController()
  const sseRes = await fetch(`${f.url}/admin/api/events`, {
    headers: { authorization: `Bearer ${token}` },
    signal: ac.signal,
  })
  assert.equal(sseRes.status, 200)
  assert.match(sseRes.headers.get('content-type') ?? '', /text\/event-stream/)
  const reader = sseRes.body!.getReader()
  const dec = new TextDecoder()
  const first = await reader.read()
  assert.match(dec.decode(first.value), /event: change/)
  const a = await f.enrol()
  await a.ask(['demo.write'])
  const second = await reader.read()
  assert.match(dec.decode(second.value), /event: change/)
  ac.abort()

  // Web Push VAPID key and subscription persist inside the encrypted store.
  const headers = { cookie: f.cookie(), origin: 'http://localhost', 'content-type': 'application/json' }
  const keyRes = await f.call('/admin/push/key', { headers: { cookie: f.cookie() } })
  assert.equal(keyRes.status, 200)
  const { publicKey, count } = (await keyRes.json()) as { publicKey: string; count: number }
  assert.ok(publicKey.length > 20)
  assert.equal(count, 0)
  const sub = { endpoint: 'https://push.example.test/sub/1', keys: { p256dh: 'p256dh-key', auth: 'auth-secret' } }
  assert.equal(
    (await f.call('/admin/push/subscribe', { method: 'POST', headers, body: JSON.stringify(sub) })).status,
    204,
  )
  assert.equal(
    ((await (await f.call('/admin/push/key', { headers: { cookie: f.cookie() } })).json()) as { count: number }).count,
    1,
  )
  assert.equal(
    (
      await f.call('/admin/push/unsubscribe', {
        method: 'POST',
        headers,
        body: JSON.stringify({ endpoint: sub.endpoint }),
      })
    ).status,
    204,
  )
  assert.equal(
    ((await (await f.call('/admin/push/key', { headers: { cookie: f.cookie() } })).json()) as { count: number }).count,
    0,
  )
})

test('an MCP service classifies readOnlyHint tools as .read and write/destructive tools as .write', async (t) => {
  const mcpServer = createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(chunk as Buffer)
    const text = Buffer.concat(chunks).toString('utf8')
    if (!text) return res.writeHead(202).end()
    const msg = JSON.parse(text) as { id?: number; method: string; params?: { name?: string } }
    if (msg.id === undefined) return res.writeHead(202).end()
    const result =
      msg.method === 'initialize'
        ? {
            protocolVersion: '2025-03-26',
            capabilities: { tools: {} },
            serverInfo: { name: 'fake-mcp', version: '1.0.0' },
          }
        : msg.method === 'tools/list'
          ? {
              tools: [
                { name: 'search', inputSchema: { type: 'object' }, annotations: { readOnlyHint: true } },
                {
                  name: 'delete_note',
                  inputSchema: { type: 'object' },
                  annotations: { readOnlyHint: false, destructiveHint: true },
                },
              ],
            }
          : { content: [{ type: 'text', text: `ran ${msg.params?.name}` }] }
    res
      .writeHead(200, { 'content-type': 'application/json' })
      .end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }))
  })
  mcpServer.listen(0, '127.0.0.1')
  await once(mcpServer, 'listening')
  t.after(() => mcpServer.close())
  const port = (mcpServer.address() as { port: number }).port

  const f = await start(t)
  assert.equal(
    (
      await f.saveResource('mcpbox', {
        kind: 'http',
        baseUrl: `http://127.0.0.1:${port}/mcp`,
        auth: { type: 'none' },
        mcp: true,
        readPolicy: 'ask',
        writePolicy: 'ask',
      })
    ).status,
    303,
  )
  const a = await f.enrol()
  await grant(f, a, 'mcpbox.read')
  const callTool = (name: string) =>
    a.as('/mcpbox', f.json({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: {} } }))
  assert.equal((await callTool('search')).status, 200)
  const blocked = await callTool('delete_note')
  assert.equal([blocked.status, await error(blocked)].join(), '403,approval_required')
  await grant(f, a, 'mcpbox.write')
  assert.equal((await callTool('delete_note')).status, 200)
})

test('schedule: an agent asks to become a scheduled agent; host approvals survive a restart', async (t) => {
  const f = await start(t)
  await f.signIn()
  const h = await sandbox(f)
  const want = { resource: 'schedule', action: 'run', cron: ['0', '*/3', '*', '*', '*'], compactAt: '60000' }
  assert.equal((await h.ask([{ ...want, cron: ['x', '*', '*', '*', '*'] }])).status, 400)
  assert.equal((await h.ask([{ ...want, mode: 'sometimes' }])).status, 400)
  assert.equal((await h.ask([{ ...want, max: 1 }])).status, 400)
  const asked = await h.ask([want])
  assert.equal(asked.status, 202)
  const request = (await body(asked)).id
  const card = (await f.cards()).find((c) => c.id === request)
  assert.match(card?.items[0].summary ?? '', /every 3 hours.*\(fresh\).*compact at 60k/i)
  await f.decide(request, 'approve')
  const [grant] = (await f.grants()).filter((g) => g.kind === 'schedule')
  assert.deepEqual(grant.grant.params.cron, want.cron)

  const restart = await start(t, { dir: f.dir })
  await restart.signIn()
  assert.equal(
    (
      await restart.call('/_speaker/hosts/agents', {
        method: 'POST',
        headers: { authorization: 'Bearer host-token', 'content-type': 'application/json' },
        body: '{"label":"pi2","agent":"x"}',
      })
    ).status,
    201,
  )
})

test('host self-request: an approved host asks for an http resource for itself and calls it with its host token', async (t) => {
  const f = await start(t)
  await f.signIn()
  assert.equal((await f.saveHttp('wake', { readPolicy: 'open' }, KEY)).status, 303)
  await sandbox(f)
  const host = { authorization: 'Bearer host-token', 'content-type': 'application/json' }
  const ask = (want: string[]) =>
    f.call('/_speaker/requests', f.json({ want, reason: 'wake the GPU box', duration: '30d' }, host))
  assert.equal((await ask(['site:localhost'])).status, 400)
  const wake = () => f.call('/wake/trigger', { method: 'POST', headers: host, body: '{}' })
  assert.equal(await error(await wake()), 'approval_required')
  const asked = await ask(['wake.write'])
  assert.equal(asked.status, 202)
  const id = (await body(asked)).id
  const page = await (await f.call('/admin', { headers: { cookie: f.cookie() } })).text()
  assert.match(page, /Bottle host box/)
  assert.match(page, /The host itself asks/)
  await f.decide(id, 'approve')
  assert.equal((await f.call(`/_speaker/requests/${id}`, { headers: host })).status, 200)
  const called = await wake()
  assert.equal(called.status, 200)
  assert.equal(f.seen.at(-1)?.headers.authorization, `Bearer ${KEY}`)
  assert.ok((await f.audit()).some((e) => e.event === 'proxy' && e.host && !e.agent))
})

test('Herdr remembered tokens: view-only at "view", decide at "decide", revoked when lowered, kept across a restart', async (t) => {
  const f = await start(t)
  const signIn = async (remember = true) =>
    (await (await f.call('/admin/api/signin', f.json({ password: ownerPassword, remember }))).json()) as Record<
      string,
      string
    >
  const get = async (token: string, path: string) =>
    (await f.call(`/admin/api${path}`, { headers: { authorization: `Bearer ${token}` } })).status
  const post = async (token: string, path: string) =>
    (await f.call(`/admin/api${path}`, f.json({}, { authorization: `Bearer ${token}` }))).status

  assert.equal((await signIn()).viewToken, undefined, 'off: only the 12-hour token')

  assert.equal((await f.form('/herdr', { level: 'view' })).status, 303)
  const seeing = await signIn()
  assert.equal(seeing.level, 'view')
  assert.equal(await get(seeing.viewToken, '/pending'), 200)
  assert.equal(await post(seeing.viewToken, '/requests/none/deny'), 403)
  assert.equal(await get(seeing.viewToken, '/nothing'), 403)

  assert.equal((await f.form('/herdr', { level: 'decide' })).status, 303)
  const deciding = await signIn()
  assert.notEqual(await post(deciding.token, '/requests/none/deny'), 401)
  assert.notEqual(await post(deciding.token, '/requests/none/deny'), 403)
  assert.equal(await get(deciding.viewToken, '/pending'), 200)

  const restart = await start(t, { dir: f.dir })
  await restart.signIn()
  const again = await restart.call('/admin/api/pending', { headers: { authorization: `Bearer ${deciding.token}` } })
  assert.equal(again.status, 200, 'tokens survive a restart')

  assert.equal((await f.form('/herdr', { level: 'view' })).status, 303)
  assert.equal(await get(deciding.token, '/pending'), 401, 'lowering revokes the decide token')
  assert.equal(await get(deciding.viewToken, '/pending'), 200)
  assert.equal((await f.form('/herdr', { level: 'off' })).status, 303)
  assert.equal(await get(deciding.viewToken, '/pending'), 401, 'off revokes the view token')
})
