import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { execFile, spawn } from 'node:child_process'
import { createServer, request as httpRequest } from 'node:http'
import { createServer as httpsServer } from 'node:https'
import { connect, getCACertificates, setDefaultCACertificates } from 'node:tls'
import { once } from 'node:events'
import { mkdir, mkdtemp, symlink, readFile, rm, writeFile } from 'node:fs/promises'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { homedir, tmpdir, userInfo } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { promisify } from 'node:util'
import WebSocket from 'ws'
import { canonicalGrantKey, grantCovers, parseGrantInput } from '../grants.ts'
import { httpConfigSchema, httpKind, matchHttpCall, type HttpCall } from '../kinds/http.ts'
import { folderKind, sshKind } from '../kinds/jump.ts'
import { siteKind } from '../kinds/host-kinds.ts'
import type { Approval, CompiledResource, GrantSpec } from '../kinds/types.ts'
import { createCa, createProxy } from '../proxy.ts'
import { type Fixture, freePort, ownerPassword, sha, start } from './fixture.ts'

const KEY = 'secret-only-the-upstream-should-see'
const presets = JSON.parse(readFileSync(new URL('../presets.json', import.meta.url), 'utf8')) as Record<
  string,
  Record<string, unknown>
>
const body = async (response: Response) => (await response.json()) as Record<string, any>
const error = async (response: Response) => (await body(response)).error
const notes = async (t: TestContext) => {
  const f = await start(t)
  assert.equal((await f.saveHttp('notes', {}, KEY)).status, 303)
  return f
}
// The agent asks for items, the owner approves exactly those, and the agent holds them.
const grant = async (f: Fixture, a: Awaited<ReturnType<Fixture['enrol']>>, ...want: Parameters<typeof a.ask>[0]) =>
  f.decide(await a.ask(want), 'approve')

test('an approved agent reaches the upstream with the real key, never sees it, and a write needs .write', async (t) => {
  const f = await notes(t)
  const a = await f.enrol()
  // Without Speaker-Reason, an ungranted call returns approval_required without creating a card.
  const noReason = await a.as('/notes/things?q=1')
  assert.equal([noReason.status, await error(noReason)].join(), '403,approval_required')
  assert.equal((await f.cards()).length, 0)

  // With Speaker-Reason, the inline call creates a pending card carrying Speaker-Agent (never forwarded upstream).
  const first = await a.as(
    '/notes/things?q=1',
    {},
    { 'speaker-agent': 'notes-reader-3fa2c1', 'speaker-reason': 'list notes' },
  )
  assert.equal(first.status, 403)
  const firstBody = await body(first)
  assert.equal(firstBody.error, 'approval_required')
  assert.equal(f.seen.length, 0)
  assert.equal((await f.cards())[0].as, 'notes-reader-3fa2c1')
  assert.ok((await (await f.call('/_speaker/health')).json()).startedAt)
  await f.decide(firstBody.request, 'approve', ['notes.read'])

  const read = await a.as('/notes/things?q=1')
  assert.equal(read.status, 200)
  assert.deepEqual([f.seen[0].url, f.seen[0].headers.authorization], ['/base/things?q=1', `Bearer ${KEY}`])
  assert.equal(f.seen[0].headers['speaker-agent'], undefined)
  assert.equal(f.seen[0].headers['speaker-reason'], undefined)
  assert.ok(![...read.headers.values(), await read.text(), JSON.stringify(await a.catalog())].join().includes(KEY))

  const writeNoReason = await a.as('/notes/x', { method: 'PUT', body: '{}' })
  assert.equal(await error(writeNoReason), 'approval_required')
  // Speaker-Wait accepts a trailing "s" (e.g. "5s") and holds until approved when Speaker-Reason is provided.
  const waiting = a.as(
    '/notes/x',
    { method: 'PUT', body: '{}' },
    { 'speaker-reason': 'update note', 'speaker-wait': '5s' },
  )
  await sleep(50)
  const writeCard = (await f.cards()).find((c) => c.items.some((i) => i.item === 'notes.write'))!
  assert.ok(writeCard)
  await f.decide(writeCard.id, 'approve')
  assert.equal((await waiting).status, 200)

  // What enrolling prints: only non-empty sections, the resource with what it is for, and the unlisted footer.
  const offer = await (await a.as('/_speaker/catalog?format=text')).text()
  assert.match(offer, /^APIs: ask for <name>\.read/)
  assert.match(offer, /^- notes.*\(you hold it\)$/m)
  assert.match(offer, /^Unlisted: <target>\.run \(ssh\) and <share>\.read\/\.write \(folder\)/m)
  assert.doesNotMatch(offer, /none offered here|Signed-in websites/)
})

test('an unknown service names only what the agent holds, and an upstream 404 says which path was tried, without the key', async (t) => {
  const f = await notes(t)
  assert.equal((await f.saveHttp('notes', { notes: 'Use /v1' }, KEY)).status, 303)
  assert.equal((await f.saveHttp('vault', {}, KEY)).status, 303)
  const a = await f.enrol()
  await grant(f, a, 'notes.read')
  const unknown = await body(await a.as('/zzz/x'))
  assert.equal(unknown.next, 'You hold: notes. GET /_speaker/catalog')
  assert.match((await body(await a.as('/notess/x'))).message, /did you mean "notes"/)
  const ok = await a.as('/notes/ok')
  assert.deepEqual([ok.status, ok.headers.get('speaker-note')], [200, null])
  const missing = await a.as('/notes/missing')
  assert.deepEqual(
    [missing.status, missing.headers.get('speaker-upstream-path'), missing.headers.get('speaker-note')],
    [404, '/base/missing', 'Use /v1'],
  )
  assert.ok(![...missing.headers.values()].join().includes(KEY))
})

test('a denied request keeps the call refused, and asking again does not get through', async (t) => {
  const f = await notes(t)
  const a = await f.enrol()
  await f.decide(await a.ask(['notes.read']), 'deny')
  await a.ask(['notes.read'])
  const refused = await a.as('/notes/x')
  assert.equal(refused.status, 403)
  assert.deepEqual(await f.grants(), [])
  assert.equal(f.seen.length, 0)
})

test('revoking a grant, expiry, and revoking the agent each stop calls at once', async (t) => {
  const f = await notes(t)
  const a = await f.enrol()
  const reads = async () => (await a.as('/notes/x')).status
  await grant(f, a, 'notes.read')
  assert.equal(await reads(), 200)
  await f.revoke('notes.read')
  assert.equal(await reads(), 403)

  await grant(f, a, 'notes.read')
  assert.equal(await reads(), 200)
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 61 * 60_000 })
  assert.equal(await reads(), 403)
  t.mock.timers.reset()

  await grant(f, a, 'notes.write')
  assert.equal(await reads(), 200)
  assert.equal((await f.form(`/agents/${a.id}/revoke`, {})).status, 303)
  assert.deepEqual(await f.grants(), [])
  const gone = await a.as('/notes/x')
  assert.equal([gone.status, await error(gone)].join(), '403,denied')
})

test('a credential-sharing resource uses its parent credential inside its baseUrl, and refuses path climbing', async (t) => {
  const f = await start(t)
  assert.equal(
    (
      await f.saveHttp(
        'whole',
        { baseUrl: `${f.upstreamUrl}/base`, readPolicy: 'never', writePolicy: 'never' },
        'whole-key',
      )
    ).status,
    303,
  )
  assert.equal(
    (
      await f.saveHttp('whole-part', {
        credential: 'whole',
        baseUrl: `${f.upstreamUrl}/base/sub/one`,
        readPolicy: 'open',
        writePolicy: 'never',
      })
    ).status,
    303,
  )
  const a = await f.enrol()
  // The parent alone is closed to agents; the sub-resource is open for reads using the parent's credential.
  assert.equal((await a.as('/whole/sub/one')).status, 403)
  assert.equal((await a.as('/whole-part')).status, 200)
  assert.deepEqual([f.seen[0].url, f.seen[0].headers.authorization], ['/base/sub/one', 'Bearer whole-key'])
  assert.equal((await a.as('/whole-part/x?q=1')).status, 200)
  assert.equal(f.seen[1].url, '/base/sub/one/x?q=1')
  // Invalid resource config redirects back to setup with ?error= and saves nothing.
  const bad = await f.saveResource('bad-url', {
    kind: 'http',
    baseUrl: 'ftp://127.0.0.1/base',
    auth: { type: 'bearer' },
  })
  assert.match(bad.headers.get('location') ?? '', /[?&]error=/)
  // Encoded dot segments cannot climb out of the sub-resource path.
  const climb = await a.as('/whole-part/%2e%2e/%2e%2e/secret')
  assert.ok(climb.status >= 400 && f.seen.length === 2, `climbing out answered ${climb.status}`)
  // Deleting whole keeps the shared credential while whole-part references it; deleting whole-part drops it.
  assert.equal((await f.form('/resources/delete', { id: 'whole' })).status, 303)
  assert.equal((await a.as('/whole-part')).status, 200)
  assert.equal((await f.form('/resources/delete', { id: 'whole-part' })).status, 303)
  assert.notEqual((await a.as('/whole-part')).status, 200)
})

test('a released secret is readable only while granted; an inserted one never; no value is logged or listed', async (t) => {
  const f = await start(t)
  const wifi = 'correct-horse-battery-staple'
  const inserted = 'inserted-secret-value'
  await f.saveResource('wifi', { kind: 'secret' }, { value: wifi })
  await f.saveHttp('GH_TOKEN', { baseUrl: undefined, hosts: ['github.com'], env: 'GH_TOKEN' }, inserted)
  const a = await f.enrol()
  const read = async (name = 'wifi') => a.as(`/_speaker/secrets/${name}`)
  assert.equal((await read()).status, 403)
  await grant(f, a, 'wifi.read')
  const ok = await read()
  assert.equal([ok.status, await ok.text()].join(), `200,${wifi}`)
  assert.equal((await read('GH_TOKEN')).status, 404)
  const seen = JSON.stringify([await a.catalog(), await f.audit(), await f.api('/active'), await f.api('/pending')])
  for (const value of [wifi, inserted]) assert.ok(!seen.includes(value))
  await f.revoke('wifi.read')
  assert.equal((await read()).status, 403)
})

// A sandbox host registered from this machine and approved, with its channel open; `agent` lives on it.
async function sandbox(t: TestContext, f: Fixture, kinds = ['site']) {
  const bearer = { authorization: 'Bearer host-token', 'content-type': 'application/json' }
  const registered = await f.call('/_speaker/hosts', f.json({ name: 'box', kinds, tokenHash: sha('host-token') }))
  assert.equal((await f.form(`/hosts/${(await body(registered)).id}/approve`, {})).status, 303)
  const ws = new WebSocket(`${f.url.replace('http', 'ws')}/_speaker/hosts/ws`, { headers: bearer })
  t.after(() => ws.terminate())
  const snapshots: { grants: { item: string }[]; requests: unknown[] }[] = []
  ws.on('message', (data) => snapshots.push(JSON.parse(String(data))))
  await once(ws, 'open')
  const until = async <T>(look: () => T | Promise<T>) => {
    for (let i = 0; i < 200; i++) {
      const found = await look()
      if (found) return found
      await sleep(25)
    }
    throw new Error('timed out waiting for the host channel')
  }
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
  return { ws, snapshots, until, agent, as, ask }
}

test('a sandbox host: one card for site, extension and service; approval delivers the grants, revoking or widening sites takes them away', async (t) => {
  const f = await notes(t)
  const h = await sandbox(t, f, ['site', 'ext'])
  const extension = { id: 'web', label: 'Web', description: 'Search', tools: ['s'], sites: ['a.example'] }
  const sendState = (sites: string[], applied: string[] = [], titles: Record<string, string> = {}) =>
    h.ws.send(
      JSON.stringify({ type: 'state', catalog: { mcps: [], extensions: [{ ...extension, sites }] }, applied, titles }),
    )
  sendState(['a.example'])
  await h.until(async () => Object.keys((await body(await h.as('/_speaker/catalog'))).extensions).length)
  assert.equal((await h.ask(['ext:web', 'site:b.example', 'notes.read'])).status, 202)
  const [card] = await h.until(async () => {
    const found = await f.cards()
    return found.length === 1 ? found : undefined
  })
  const items = ['ext:web', 'notes.read', 'site:b.example']
  assert.deepEqual(
    card.items
      .map((i) => i.item)
      .filter((i) => !i.startsWith('host:'))
      .sort(),
    items,
  )
  const extCard = card.items.find((i) => i.item === 'ext:web')!
  assert.match(extCard.summary, /a\.example/)
  await f.decide(card.id, 'approve')
  const delivered = () => h.snapshots.findLast((s) => s.grants.length)
  await h.until(delivered)
  assert.deepEqual(
    delivered()
      ?.grants.map((g) => g.item)
      .sort(),
    items,
  )
  const activeGrants = await f.grants()
  assert.deepEqual(
    activeGrants
      .map((g) => g.item)
      .filter((i) => !i.startsWith('host:'))
      .sort(),
    items,
  )
  assert.deepEqual(activeGrants.find((g) => g.item === 'ext:web')?.reach, ['ext:web', 'a.example'])
  // Widening an extension's declared sites in a later state update revokes its grant via reach invalidation.
  sendState(['a.example', 'c.example'], [], { [h.agent.id]: 'researching' })
  await h.until(() => !h.snapshots.at(-1)?.grants.some((g) => g.item === 'ext:web'))
  assert.equal((await f.form(`/agents/${h.agent.id}/revoke`, {})).status, 303)
  await h.until(() => h.snapshots.at(-1)?.grants.length === 0)
  assert.deepEqual(
    (await f.grants()).filter((g) => !g.item.startsWith('host:')),
    [],
  )
})

const run = promisify(execFile)
const noSshd = !(existsSync('/usr/sbin/sshd') && existsSync('/usr/bin/ssh-keygen')) && 'no sshd on this machine'

// Speaker in front of a throwaway non-root sshd standing in for a homelab host `box`, and an agent with its own key.
async function jump(t: TestContext) {
  const f = await start(t)
  const dir = await mkdtemp(join(tmpdir(), 'speaker-ssh-'))
  const user = userInfo().username
  const port = await freePort()
  t.after(() => rm(dir, { recursive: true, force: true }))
  const page = await (await f.call('/admin?section=services', { headers: { cookie: f.cookie() } })).text()
  const speakerKey = page.match(/ssh-ed25519 [A-Za-z0-9+/=]+ speaker/)?.[0]
  assert.ok(speakerKey, 'the setup page shows speaker’s public key')
  for (const name of ['host', 'agent'])
    await run('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', join(dir, name)])
  await writeFile(join(dir, 'keys'), `from="127.0.0.1",restrict ${speakerKey}\n`)
  const config = [`Port ${port}`, 'ListenAddress 127.0.0.1', `HostKey ${join(dir, 'host')}`, 'PidFile none']
  config.push(`AuthorizedKeysFile ${join(dir, 'keys')}`, 'StrictModes no', 'PasswordAuthentication no', 'UsePAM no')
  await writeFile(join(dir, 'sshd_config'), [...config, `AllowUsers ${user}`, 'LogLevel ERROR'].join('\n'))
  const daemon = spawn('/usr/sbin/sshd', ['-D', '-e', '-f', join(dir, 'sshd_config')], { stdio: 'inherit' })
  t.after(() => daemon.kill())
  for (let i = 0; i < 100 && (await run('nc', ['-z', '127.0.0.1', String(port)]).catch(() => null)) === null; i++)
    await sleep(50)
  await f.form('/ssh/targets/add', { alias: 'box', host: '127.0.0.1', port: String(port), account: user })
  const a = await f.enrol('ssh', {}, { sshKey: (await readFile(join(dir, 'agent.pub'), 'utf8')).trim() })
  // Runs the command line /catalog prints for an item (as the agent would, with its own key), filling `fill` in.
  const line = async (item: string, kind: string, fill: Record<string, string> = {}) => {
    const entry = (await a.catalog()).ssh.find((e: { item: string }) => e.item === item)
    await writeFile(join(dir, 'known_hosts'), `${entry.knownHosts.line}\n`)
    const filled = { '<key>': join(dir, 'agent'), '<known_hosts>': join(dir, 'known_hosts'), ...fill }
    const text = entry.commands.find((c: string) => c.startsWith(`${kind} `)).replace(/^(\w+) /, '$1 -F /dev/null ')
    return Object.entries(filled).reduce((l, [k, v]) => l.replaceAll(k, v), text)
  }
  const sh = (command: string) => run('sh', ['-c', command], { timeout: 12_000 })
  return { f, a, dir, user, line, sh }
}

test(
  'an approved ssh: grant runs a command through the jump server; a revoked one does not',
  { skip: noSshd },
  async (t) => {
    const { f, a, user, line, sh } = await jump(t)
    await grant(f, a, 'box.run')
    const ssh = async () => sh(await line('box.run', 'ssh', { '<command>': 'echo ran-as $(id -un)' }))
    assert.equal((await ssh()).stdout.trim(), `ran-as ${user}`)
    await f.revoke('box.run')
    await assert.rejects(ssh())
  },
)

test(
  'a folder grant is sftp inside its share: reads work, outside paths and read-only writes do not',
  { skip: noSshd },
  async (t) => {
    const { f, a, dir, line, sh } = await jump(t)
    const world = join(dir, 'world')
    for (const name of ['pics', 'docs']) {
      await mkdir(join(world, name), { recursive: true })
      assert.equal((await f.form('/ssh/shares/save', { name, target: 'box', path: join(world, name) })).status, 303)
    }
    await writeFile(join(world, 'pics', 'hello.txt'), 'hello from pics\n')
    await writeFile(join(world, 'outside.txt'), 'not in any share\n')
    await symlink('../outside.txt', join(world, 'pics', 'escape'))
    await writeFile(join(dir, 'up.txt'), 'upload\n')
    assert.deepEqual((await a.catalog()).ssh, [], 'nothing before the grant')
    await grant(f, a, 'pics.read', 'docs.write')
    // One sftp session running `commands`; the exit code and what landed on disk are the outcome.
    const sftp = async (item: string, ...commands: string[]) => {
      await writeFile(join(dir, 'batch'), `${commands.join('\n')}\n`)
      const text = (await line(item, 'sftp', { '/<path>': '' })).replace(/^sftp /, `sftp -b ${join(dir, 'batch')} `)
      return sh(text).then(
        () => 0,
        (e: { code?: number }) => e.code ?? 1,
      )
    }
    const got = (name: string) => join(dir, name)
    assert.equal(await sftp('pics.read', `get /pics/hello.txt ${got('a')}`, `ls /pics`), 0)
    assert.equal(await readFile(got('a'), 'utf8'), 'hello from pics\n')
    for (const [name, remote] of [
      ['dotdot', '/pics/../outside.txt'],
      ['absolute', join(world, 'outside.txt')],
      ['symlink', '/pics/escape'],
    ])
      assert.notEqual(await sftp('pics.read', `get ${remote} ${got(name)}`), 0, name)
    for (const name of ['dotdot', 'absolute', 'symlink']) assert.equal(existsSync(got(name)), false, name)
    assert.notEqual(await sftp('pics.read', `put ${got('up.txt')} /pics/new.txt`), 0)
    assert.equal(existsSync(join(world, 'pics', 'new.txt')), false)
    assert.equal(await sftp('docs.write', `put ${got('up.txt')} /docs/new.txt`), 0)
    assert.equal(await readFile(join(world, 'docs', 'new.txt'), 'utf8'), 'upload\n')
    assert.notEqual(await sftp('docs.write', `put ${got('up.txt')} /docs/../pics/hijack.txt`), 0)
    assert.equal(existsSync(join(world, 'pics', 'hijack.txt')), false)
    await f.revoke('pics.read')
    assert.deepEqual(
      (await a.catalog()).ssh.map((e: { item: string }) => e.item),
      ['docs.write'],
    )
  },
)

test('a card that widens what the agent holds is marked as wider; a first request is not', async (t) => {
  const f = await start(t)
  await f.saveHttp('a', { scopes: { folder: { type: 'slug', allow: ['/sub/{folder}/**'] } } }, 'a-key')
  const a = await f.enrol()
  const first = await a.ask([{ resource: 'a', action: 'read', folder: 'one' }])
  const [plain] = await f.cards()
  assert.deepEqual(
    plain.items.map((i) => [i.item, i.wider]),
    [['a.read[folder=one]', false]],
  )
  await f.decide(first, 'deny')
  await grant(f, a, { resource: 'a', action: 'write', folder: 'one' })
  const wide = await a.ask(['a.write'])
  const [card] = await f.cards()
  assert.equal(card.id, wide)
  assert.deepEqual(
    card.items.map((i) => [i.item, i.wider]),
    [['a.write', true]],
  )
})

test('speaker serves nothing until the owner signs in after a restart, and grants do not survive it', async (t) => {
  const f = await notes(t)
  const a = await f.enrol()
  await grant(f, a, 'notes.read')
  assert.equal((await a.as('/notes/x')).status, 200)
  const r = await start(t, { dir: f.dir })
  const asAgent = (path: string, init: RequestInit = {}) =>
    r.call(path, { ...init, headers: { authorization: `Bearer anything` } })
  for (const response of [
    await asAgent('/notes/x'),
    await asAgent('/_speaker/catalog'),
    await r.call('/_speaker/hosts', r.json({})),
    await r.call('/_speaker/agents', r.json({})),
  ])
    assert.equal([response.status, await error(response)].join(), '503,locked')
  await r.signIn()
  const after = await r.call('/notes/x', { headers: { authorization: `Bearer ${a.token}` } })
  assert.notEqual(after.status, 200)
  assert.equal(r.seen.length, 0)
})

test("an agent's token used from another address is refused", async (t) => {
  const f = await start(t, { env: { TRUSTED_PROXY: '127.0.0.1' } })
  const a = await f.enrol('home', { 'x-forwarded-for': '100.64.0.7' })
  // A token enrols once: its hash alone gets nothing more.
  const again = await f.call(
    '/_speaker/agents',
    f.json({ label: 'x', agent: 'x', tokenHash: createHash('sha256').update(a.token).digest('hex') }),
  )
  assert.equal(again.status, 400)
  assert.equal((await a.as('/_speaker/catalog', {}, { 'x-forwarded-for': '100.64.0.7' })).status, 200)
  const away = await a.as('/_speaker/catalog', {}, { 'x-forwarded-for': '100.64.0.9' })
  assert.equal([away.status, await error(away)].join(), '401,enroll')
})

test('owner routes refuse another origin and accept the same origin, also behind a proxy', async (t) => {
  const f = await start(t)
  const input = {
    id: 'obsidian',
    config: JSON.stringify({
      kind: 'http',
      baseUrl: 'https://notes.example.com/api',
      auth: { type: 'bearer' },
      readPolicy: 'ask',
      writePolicy: 'never',
    }),
    'secret.token': 'k',
  }
  const cookie = f.cookie()
  const attempt = (origin: string | undefined, asJson: boolean, more: Record<string, string> = {}) =>
    f.call('/admin/resources/save', {
      method: 'POST',
      headers: {
        cookie,
        ...(origin ? { origin } : {}),
        ...(asJson ? { 'content-type': 'application/json' } : {}),
        ...more,
      },
      body: asJson ? JSON.stringify(input) : new URLSearchParams(input),
    })
  for (const asJson of [false, true])
    assert.equal(
      (
        await attempt('https://untrusted.example.com', asJson, {
          'x-forwarded-host': 'untrusted.example.com',
          'x-forwarded-proto': 'https',
          'sec-fetch-site': 'cross-site',
        })
      ).status,
      403,
    )
  assert.equal((await attempt(undefined, false)).status, 403)
  assert.equal((await attempt('http://localhost', false)).status, 303)
  assert.equal(
    (
      await attempt('https://speaker.example.com', false, {
        'sec-fetch-site': 'same-origin',
        'x-forwarded-proto': 'https',
      })
    ).status,
    303,
  )
})

test("a sandboxed agent's token reaches no owner route or other agent's request; a direct agent cannot ask for sandbox items", async (t) => {
  const f = await notes(t)
  const h = await sandbox(t, f)
  const other = await f.enrol('other')
  const theirs = await other.ask(['notes.read'])
  for (const response of [
    await h.as('/admin/api/pending'),
    await h.as(`/admin/requests/${theirs}/approve`, { method: 'POST' }),
    await h.as(`/_speaker/requests/${theirs}`),
  ])
    assert.ok([401, 403, 404].includes(response.status), `answered ${response.status}`)
  assert.equal((await f.grants()).filter((g) => !g.item.startsWith('host:')).length, 0)
  const site = await other.as('/_speaker/requests', f.json({ want: ['site:example.com'], reason: 'x' }))
  assert.equal([site.status, await error(site)].join(), '400,invalid')
})

test('every decision and proxied call is logged with who, what and the result, and no secret', async (t) => {
  const f = await notes(t)
  const a = await f.enrol('auditor')
  await f.decide(await a.ask(['notes.read']), 'approve')
  await a.as('/notes/x')
  await a.as('/notes/x', { method: 'PUT', body: '{}' })
  const denied = await a.ask(['notes.write'])
  await f.decide(denied, 'deny')
  await f.revoke('notes.read')
  const log = await f.audit()
  const has = (event: string, fields: object) =>
    log.some((e) => e.event === event && Object.entries(fields).every(([k, v]) => e[k] === v))
  assert.ok(has('agent_enrolled', { agent: a.id }))
  assert.ok(has('request_created', { agent: a.id }))
  assert.ok(has('grant_created', { agent: a.id, item: 'notes.read' }))
  assert.ok(has('proxy', { agent: a.id, service: 'notes', method: 'GET', status: 200 }))
  assert.ok(
    has('proxy', {
      agent: a.id,
      service: 'notes',
      method: 'GET',
      status: 200,
      grant: log.find((e) => e.event === 'grant_created')?.grant,
    }),
  )
  assert.ok(
    log.some((e) => e.request === denied && JSON.stringify(e.denied) === '["notes.write"]'),
    'the denial is recorded',
  )
  assert.ok(
    log.some((e) => e.event === 'grant_revoked' && e.agent === a.id && e.item === 'notes.read'),
    'the revoke is recorded',
  )
  assert.ok(!JSON.stringify(log).includes(KEY))
})

test('a wrong owner password is refused, and repeated failures are cut off even for the right one', async (t) => {
  const f = await start(t)
  for (let i = 0; i < 5; i++)
    assert.equal((await f.post('/admin/signin', { password: 'not the password' })).status, 401)
  assert.equal((await f.post('/admin/signin', { password: ownerPassword })).status, 429)
})

// CONNECT through speaker's proxy as the agent, then speak TLS (trusting speaker's certificate) to the target.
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

test('the proxy swaps an inserted secret’s placeholder for the real value, for its allowed host and only with the grant', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'speaker-tls-'))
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
  setDefaultCACertificates([...getCACertificates('default'), identity.cert.toString()])
  const received: unknown[] = []
  const upstream = httpsServer(identity, (req, res) => {
    received.push(req.headers.authorization)
    res.end('ok')
  }).listen(0)
  t.after(() => {
    upstream.closeAllConnections()
    upstream.close()
  })
  await once(upstream, 'listening')
  const port = (upstream.address() as { port: number }).port

  const f = await start(t)
  const real = 'ghp_real_token_only_the_upstream_should_see'
  assert.equal(
    (await f.saveHttp('GH', { baseUrl: undefined, hosts: ['localhost'], env: 'GH_TOKEN' }, real)).status,
    303,
  )
  const a = await f.enrol()
  const proxied = (host: string, method = 'GET') => viaProxy(f, a.token, host, port, `Bearer ${placeholder}`, method)
  let placeholder = ''
  assert.equal(await viaProxy(f, a.token, 'localhost', port, 'x'), 403, 'no grant, no tunnel')
  await grant(f, a, 'GH.read')
  placeholder = (await a.catalog()).resources.find((r: { id: string }) => r.id === 'GH').howToUse.env.GH_TOKEN
  assert.ok(!placeholder.includes(real))
  assert.equal(await proxied('localhost'), 200)
  assert.deepEqual(received, [`Bearer ${real}`])
  assert.equal(await proxied('localhost', 'POST'), 403, 'write method refused under .read grant')
  assert.equal(await proxied('example.org'), 403, 'a host the resource does not cover gets no tunnel')
  assert.deepEqual(received, [`Bearer ${real}`])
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
      AGENT_BROWSER_EXECUTABLE_PATH: chromium(),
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
  // No browser runs without need: it opens only once an agent asks for the site.
  assert.match((await f.form('/browser/shop/open', { life: '1h' })).headers.get('location') ?? '', /[?&]error=/)
  const a = await f.enrol()
  const command = (args: string[], name = 'shop', more: Record<string, string> = {}) =>
    a.as(`/_speaker/browser/${name}`, f.json({ args }), more)
  assert.equal(
    await error(await command(['snapshot', '-i'], 'shop', { 'speaker-reason': 'check shop' })),
    'approval_required',
  )
  // A failed open (nothing listens at the start URL) leaves the site closed, and it can be tried again.
  assert.equal(
    (await f.saveResource('dead', { kind: 'browser', startUrl: 'http://127.0.0.1:1/', domains: ['127.0.0.1'] })).status,
    303,
  )
  assert.equal(
    await error(await command(['snapshot', '-i'], 'dead', { 'speaker-reason': 'check dead' })),
    'approval_required',
  )
  for (let i = 0; i < 2; i++) {
    assert.match((await f.form('/browser/dead/open', { life: '1h' })).headers.get('location') ?? '', /[?&]error=/)
    assert.equal((await f.form('/browser/dead/close', {})).status, 409)
  }
  const opened = await f.form('/browser/shop/open', { life: '1h' })
  assert.deepEqual([opened.status, opened.headers.get('location')], [303, '/admin/browser/shop'])
  const page = await f.call('/admin/browser/shop', { headers: { cookie: f.cookie() } })
  assert.match(await page.text(), /<canvas/)
  const setupPage = await (await f.call('/admin?section=services', { headers: { cookie: f.cookie() } })).text()
  assert.match(setupPage, /id="setup-browsers"[\s\S]*shop[\s\S]*open, closes/)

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
  // Once no agent holds or asks for the site, an open browser closes by itself.
  assert.equal((await f.form('/browser/shop/open', { life: '1h' })).status, 303)
  for (const card of await f.cards()) await f.decide(card.id, 'deny')
  await f.revoke('shop.use')
  assert.equal((await command(['snapshot'])).status, 403)
  assert.ok((await f.audit()).some((e) => e.event === 'browser_closed' && e.why === 'no agent holds or asks for it'))
  const logged = (await f.audit()).filter((e) => e.event === 'browser_command')
  assert.deepEqual(
    logged.map((e) => e.command),
    ['snapshot', 'get', 'screenshot'],
  )
})

test('real-time SSE events, PWA assets, and Web Push subscriptions work end-to-end', async (t) => {
  const f = await notes(t)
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
  await a.ask(['notes.read'])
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

test('approval cards reflect 3-tier defaults, config overrides, clean icons, and private + web context notes', async (t) => {
  const f = await notes(t)
  assert.equal(
    (await f.saveHttp('homeassistant', { baseUrl: 'https://homeassistant.example.com/api' }, KEY)).status,
    303,
  )
  await f.saveResource('GH', { kind: 'secret' }, { value: 'tok' })
  const h = await sandbox(t, f, ['site'])
  assert.equal(
    (
      await h.ask([
        'notes.read',
        'notes.write',
        'homeassistant-todo.write',
        'homeassistant.write',
        'GH.read',
        'site:*.com',
      ])
    ).status,
    202,
  )
  const [card] = await f.cards()
  assert.deepEqual(Object.fromEntries(card.items.map((i) => [i.item, i.tier])), {
    'notes.read': 'routine',
    'notes.write': 'notable',
    'homeassistant-todo.write': 'routine',
    'homeassistant.write': 'sensitive',
    'GH.read': 'sensitive',
    'site:*.com': 'notable',
  })
  const adminHtml = async () => (await f.call('/admin', { headers: { cookie: f.cookie() } })).text()
  const html1 = await adminHtml()
  assert.match(html1, /class="mark tier-routine"[\s\S]*?#i-http"[\s\S]*?read notes/)
  assert.match(html1, /class="mark tier-notable"[\s\S]*?#i-http-rw"[\s\S]*?write notes/)
  assert.match(html1, /class="mark tier-routine"[\s\S]*?#i-http-rw"[\s\S]*?write homeassistant-todo/)
  assert.match(html1, /class="mark tier-sensitive"[\s\S]*?#i-http-rw"[\s\S]*?write homeassistant/)
  assert.match(html1, /class="mark tier-sensitive"[\s\S]*?#i-secret"[\s\S]*?read GH/)
  assert.match(html1, /Combines private access with web egress\./)
  assert.doesNotMatch(html1, /badge-warn/)

  // Keyless docs/search services + web sites stay calm with no cross-boundary note; private request after web grant notes it.
  await f.decide(card.id, 'deny')
  assert.equal((await h.ask(['context7.read', 'site:pypi.org'])).status, 202)
  await f.decide((await f.cards())[0].id, 'approve')
  assert.doesNotMatch(await adminHtml(), /class="context-note"/)
  assert.equal((await h.ask(['notes.read'])).status, 202)
  assert.match(await adminHtml(), /class="context-note"[\s\S]*?Agent already holds web egress\./)
  const svg = await (await f.call('/admin/assets/icons.svg', { headers: { cookie: f.cookie() } })).text()
  for (const id of ['i-http-rw', 'i-service-rw', 'i-folder-rw', 'i-info']) assert.ok(svg.includes(`id="${id}"`), id)
})

test('http.ts: gitlab nested slug + /api/v4 non-collision, %2F literal vs wildcard rejection, targets closure, git: macro, ambientRead, and hints', () => {
  const gitlab = httpConfigSchema.parse(presets.gitlab)
  const github = httpConfigSchema.parse(presets.github)
  const slack = httpConfigSchema.parse(presets.slack)
  const todo = httpConfigSchema.parse(presets['homeassistant-todo'])

  // 1. gitlab.com nested slug + /api/v4 non-collision & resolved project_id
  const gitlabApproval = {
    id: 'g-gitlab',
    kind: 'http',
    subject: 'a1',
    grant: { resource: 'gitlab', action: 'read', params: { project: 'group/sub/repo' } },
    key: 'gitlab.read[project=group/sub/repo]',
    state: 'granted',
    requestId: 'r1',
    expiresAt: null,
    reach: ['gitlab.com'],
    resolved: { project_id: '42' },
    uses: 0,
    lastUsedAt: null,
  } satisfies Approval
  assert.equal(
    matchHttpCall(gitlab, gitlabApproval, {
      method: 'GET',
      host: 'gitlab.com',
      path: '/api/v4/projects/group%2Fsub%2Frepo/issues',
    }).ok,
    true,
  )
  assert.equal(
    matchHttpCall(gitlab, gitlabApproval, {
      method: 'GET',
      host: 'gitlab.com',
      path: '/api/v4/projects/group%2fsub%2frepo/issues',
    }).ok,
    true,
  )
  assert.equal(
    matchHttpCall(gitlab, gitlabApproval, {
      method: 'GET',
      host: 'gitlab.com',
      path: '/api/v4/projects/42/merge_requests',
    }).ok,
    true,
  )
  for (const badPath of [
    '/api/v4/projects/group/sub/repo/issues',
    '/api/v4/projects/group%2Fsub%2Frepo/a%2Fb',
    '/api/v4/projects/group%2Fother/issues',
    '/api/v4/projects/99/issues',
    '/api/v4/projects',
    '/api/v4/users',
    '/group/sub/repo/raw/main/README.md',
  ]) {
    assert.equal(
      matchHttpCall(gitlab, gitlabApproval, { method: 'GET', host: 'gitlab.com', path: badPath }).ok,
      false,
      `gitlab should reject ${badPath}`,
    )
  }
  // A project slug cannot collide with /api/v4 REST endpoints even if named api/v4.
  const apiSlugGrant: GrantSpec = { resource: 'gitlab', action: 'read', params: { project: 'api/v4' } }
  assert.equal(
    matchHttpCall(gitlab, apiSlugGrant, { method: 'GET', host: 'gitlab.com', path: '/api/v4/projects' }).ok,
    false,
  )

  // 2. %2F literal vs wildcard rejection (*, **, non-urlencoded {slot})
  const wildCfg = httpConfigSchema.parse({
    baseUrl: 'https://api.example.com',
    auth: { type: 'bearer' },
    scopes: {
      repo: { type: 'slug', allow: ['/repos/{repo}/**', '/single/*/items'] },
    },
  })
  const wildGrant: GrantSpec = { resource: 'x', action: 'read', params: { repo: 'owner/name' } }
  assert.equal(matchHttpCall(wildCfg, wildGrant, { method: 'GET', path: '/repos/owner/name/issues' }).ok, true)
  assert.equal(matchHttpCall(wildCfg, wildGrant, { method: 'GET', path: '/repos/owner%2Fname/issues' }).ok, false)
  assert.equal(matchHttpCall(wildCfg, wildGrant, { method: 'GET', path: '/repos/owner/name/a%2Fb' }).ok, false)
  assert.equal(matchHttpCall(wildCfg, wildGrant, { method: 'GET', path: '/single/a%2Fb/items' }).ok, false)

  // 3. targets sibling auto-closure
  const todoGrant: GrantSpec = { resource: 'homeassistant-todo', action: 'write', params: { list: 'todo.shopping' } }
  assert.equal(
    matchHttpCall(todo, todoGrant, {
      method: 'POST',
      path: '/add_item',
      body: { json: { entity_id: 'todo.shopping' } },
    }).ok,
    true,
  )
  for (const sibling of ['area_id', 'device_id', 'label_id']) {
    assert.equal(
      matchHttpCall(todo, todoGrant, {
        method: 'POST',
        path: '/add_item',
        body: { json: { entity_id: 'todo.shopping', [sibling]: 'extra' } },
      }).ok,
      false,
      `sibling ${sibling} must be absent`,
    )
  }
  const slackGrant: GrantSpec = { resource: 'slack', action: 'write', params: { channel: 'C01234567' } }
  assert.equal(
    matchHttpCall(slack, slackGrant, {
      method: 'POST',
      path: '/chat.postMessage',
      body: { json: { channel: 'C01234567', text: 'hi' } },
    }).ok,
    true,
  )
  assert.equal(
    matchHttpCall(slack, slackGrant, {
      method: 'POST',
      path: '/chat.postMessage',
      query: { channel: 'C999' },
      body: { json: { channel: 'C01234567', text: 'hi' } },
    }).ok,
    false,
  )

  // 4. git: macro read vs write (including .git suffix and wrong-repo rejection)
  const ghRead: GrantSpec = { resource: 'github', action: 'read', params: { repo: 'owner/name' } }
  const ghWrite: GrantSpec = { resource: 'github', action: 'write', params: { repo: 'owner/name' } }
  for (const call of [
    { method: 'GET', host: 'github.com', path: '/owner/name/info/refs', query: { service: 'git-upload-pack' } },
    { method: 'GET', host: 'github.com', path: '/owner/name.git/info/refs', query: { service: 'git-upload-pack' } },
    { method: 'POST', host: 'github.com', path: '/owner/name/git-upload-pack' },
  ] satisfies HttpCall[]) {
    const res = matchHttpCall(github, ghRead, call)
    assert.deepEqual([res.ok, res.action], [true, 'read'])
  }
  const pushWithRead = matchHttpCall(github, ghRead, {
    method: 'POST',
    host: 'github.com',
    path: '/owner/name/git-receive-pack',
  })
  assert.deepEqual([pushWithRead.ok, pushWithRead.ok ? undefined : pushWithRead.reason], [false, 'action'])
  const pushRefsWithRead = matchHttpCall(github, ghRead, {
    method: 'GET',
    host: 'github.com',
    path: '/owner/name/info/refs',
    query: { service: 'git-receive-pack' },
  })
  assert.deepEqual([pushRefsWithRead.ok, pushRefsWithRead.ok ? undefined : pushRefsWithRead.reason], [false, 'action'])
  assert.equal(
    matchHttpCall(github, ghWrite, {
      method: 'POST',
      host: 'github.com',
      path: '/owner/name.git/git-receive-pack',
    }).ok,
    true,
  )
  assert.equal(
    matchHttpCall(github, ghWrite, {
      method: 'POST',
      host: 'github.com',
      path: '/other/repo/git-receive-pack',
    }).ok,
    false,
  )

  // 5. ambientRead: passes outside scope and without budget check when a grant exists, never without a grant
  assert.deepEqual(matchHttpCall(github, undefined, { method: 'GET', host: 'api.github.com', path: '/user' }), {
    ok: false,
    reason: 'no_grant',
    action: 'read',
    failed: 'GET api.github.com/user',
  })
  const exhaustedRead: Approval = {
    id: 'g-gh',
    kind: 'http',
    subject: 'a1',
    grant: { resource: 'github', action: 'read', params: { repo: 'owner/name' }, max: 1 },
    key: 'github.read[repo=owner/name,max=1]',
    state: 'granted',
    requestId: 'r2',
    expiresAt: null,
    reach: ['github.com', 'api.github.com'],
    remaining: 0,
    uses: 1,
    lastUsedAt: null,
  }
  assert.deepEqual(matchHttpCall(github, exhaustedRead, { method: 'GET', host: 'api.github.com', path: '/user' }), {
    ok: true,
    action: 'read',
    ambient: true,
  })
  assert.deepEqual(
    matchHttpCall(github, exhaustedRead, { method: 'GET', host: 'api.github.com', path: '/repos/owner/name' }).ok,
    false,
  )

  // 6. hints: interpolated scope refusal hints
  const ghHint = matchHttpCall(github, ghWrite, {
    method: 'POST',
    host: 'api.github.com',
    path: '/graphql',
  })
  assert.equal(ghHint.ok, false)
  if (!ghHint.ok) assert.match(ghHint.hint ?? '', /gh api repos\/owner\/name\/\.\.\./)
  const glHint = matchHttpCall(
    gitlab,
    { ...gitlabApproval, grant: { ...gitlabApproval.grant, action: 'write' } },
    {
      method: 'POST',
      host: 'gitlab.com',
      path: '/api/graphql',
    },
  )
  assert.equal(glHint.ok, false)
  if (!glHint.ok) assert.match(glHint.hint ?? '', /projects\/group%2Fsub%2Frepo\//)

  // Path hygiene & compile validation
  const hygiene = matchHttpCall(github, ghRead, {
    method: 'GET',
    host: 'api.github.com',
    path: '/repos/owner/name/%2e%2e',
  })
  assert.equal(hygiene.ok, false)
  if (!hygiene.ok) assert.equal(hygiene.reason, 'path_hygiene')
  assert.throws(() =>
    httpKind.compile(
      'bad',
      httpConfigSchema.parse({
        baseUrl: 'https://x.test',
        auth: { type: 'none' },
        scopes: { s: { allow: ['/{missing}/**'] } },
      }),
      {},
    ),
  )
})

test('scoped grants: two scoped items, calls inside and outside, refusal names condition, max= counts, revoking one narrows again', async (t) => {
  const f = await start(t)
  assert.equal(
    (
      await f.saveHttp(
        'notes',
        {
          scopes: {
            kind: { type: 'set', allow: ['POST /things', 'body.kind={kind}'] },
            folder: { type: 'slug', allow: ['GET /things/{folder}/**'] },
          },
        },
        KEY,
      )
    ).status,
    303,
  )
  const a = await f.enrol()
  const post = (kind: string) => a.as('/notes/things', f.json({ kind }))
  // Unknown scope parameter is refused before any card is shown.
  const refused = await a.as(
    '/_speaker/requests',
    f.json({ want: [{ resource: 'notes', action: 'read', host: 'a.com' }], reason: 'test' }),
  )
  assert.equal(refused.status, 400)
  assert.equal((await f.cards()).length, 0)

  await grant(
    f,
    a,
    { resource: 'notes', action: 'write', kind: ['a', 'b'], max: 2 },
    { resource: 'notes', action: 'read', folder: '7' },
  )
  assert.equal((await post('a')).status, 200)
  assert.equal((await a.as('/notes/things/7/x?y=1')).status, 200)
  const outside = await post('z')
  assert.equal(outside.status, 403)
  const message = await body(outside)
  assert.equal(message.error, 'denied')
  assert.equal(message.need, 'notes.write')
  assert.equal(message.failed, 'POST 127.0.0.1/things')
  // A Content-Encoding header does not get an unchecked body past its conditions.
  const encoded = await a.as('/notes/things', f.json({ kind: 'z' }), { 'content-encoding': 'identity' })
  assert.equal(encoded.status, 403)
  assert.equal((await post('b')).status, 200)
  const exhausted = await body(await post('a'))
  assert.equal(exhausted.error, 'denied')
  assert.equal(exhausted.held.max, 2)
  assert.equal((await a.as('/notes/other')).status, 403)
  await f.revoke('notes.read[folder=7]')
  assert.equal((await a.as('/notes/things/7/x')).status, 403)
  assert.equal(f.seen.length, 3)
})

test('inline phone narrowing on /admin/requests/:id/approve and escalation diff cards (was ... -> ANY)', async (t) => {
  const f = await start(t)
  assert.equal(
    (
      await f.saveHttp(
        'notes',
        {
          scopes: {
            folder: { type: 'slug', example: 'projects', allow: ['/vault/{folder}/**'] },
            tags: { type: 'set', example: ['work', 'personal'], allow: ['GET /vault/**', 'query.tag={tags}'] },
          },
        },
        KEY,
      )
    ).status,
    303,
  )
  const a = await f.enrol()
  const reqId = await a.ask(['notes.read'])
  const adminHtml = async () => (await f.call('/admin', { headers: { cookie: f.cookie() } })).text()
  const html1 = await adminHtml()
  assert.match(html1, /<mark>folder: ANY<\/mark>/)
  assert.match(html1, /name="narrow\.notes\.read\.folder"/)
  assert.match(html1, /name="narrow\.notes\.read\.tags"/)

  // Invalid narrowing input is rejected cleanly without granting.
  const badNarrow = await f.form(`/requests/${reqId}/approve`, {
    duration: '1h',
    items: ['notes.read'],
    shown: ['notes.read'],
    'narrow.notes.read.folder': '../escape',
  })
  assert.match(badNarrow.headers.get('location') ?? '', /[?&]error=/)
  assert.equal((await f.grants()).length, 0)

  // Approve with inline narrowing on both params (`slug` and comma/space-separated `set`).
  await f.decide(reqId, 'approve', ['notes.read'], {
    'narrow.notes.read.folder': 'projects/work',
    'narrow.notes.read.tags': 'urgent, inbox',
  })
  const [held] = await f.grants()
  assert.equal(held.key, 'notes.read[folder=projects/work,tags=inbox,urgent]')
  assert.deepEqual(held.grant.params, { folder: 'projects/work', tags: ['urgent', 'inbox'] })
  assert.equal((await a.as('/notes/vault/projects/work/a.md?tag=urgent')).status, 200)
  assert.equal((await a.as('/notes/vault/personal/b.md?tag=urgent')).status, 403)
  assert.equal((await a.as('/notes/vault/projects/work/a.md?tag=other')).status, 403)

  // Asking for unscoped notes.write while holding narrowed notes.read produces an escalation diff card (`was ... -> ANY`).
  await a.ask(['notes.write'])
  const [escCard] = await f.cards()
  const escItem = escCard.items[0]
  assert.equal(escItem.wider, true)
  assert.deepEqual(escItem.escalates, { fromAction: 'read', toAction: 'write' })
  assert.equal(escItem.diff, 'action: read -> write; folder: projects/work -> ANY; tags: urgent, inbox -> ANY')
  assert.equal(
    escItem.warning,
    'wider than held (action: read -> write; folder: projects/work -> ANY; tags: urgent, inbox -> ANY)',
  )
  const escHtml = await adminHtml()
  assert.match(escHtml, /<mark>action: read -> write<\/mark>/)
  assert.match(escHtml, /<mark>was projects\/work -> ANY<\/mark>/)
  assert.match(escHtml, /<mark>was urgent, inbox -> ANY<\/mark>/)
})

test('grants.ts grantCovers() covers actions, parameter algebra, ANY wildcards, and max budgets', () => {
  const res: CompiledResource = httpKind.compile(
    'svc',
    httpConfigSchema.parse({
      baseUrl: 'https://svc.example.com',
      auth: { type: 'bearer' },
      scopes: {
        env: { type: 'atom', allow: ['/{env}/**'] },
        path: { type: 'slug', allow: ['/{path}/**'] },
        tags: { type: 'set', allow: ['GET /**', 'query.tag={tags}'] },
      },
    }),
    {},
  )
  const app = (grant: GrantSpec, remaining?: number): Approval => ({
    id: 'a1',
    kind: 'http',
    subject: 'agent1',
    grant,
    key: canonicalGrantKey(grant, res.params),
    state: 'granted',
    requestId: 'r1',
    expiresAt: null,
    reach: [],
    ...(remaining !== undefined ? { remaining } : {}),
    uses: 0,
    lastUsedAt: null,
  })

  // Action hierarchy: write covers read; read does not cover write.
  assert.equal(
    grantCovers(res, app({ resource: 'svc', action: 'write', params: {} }), {
      resource: 'svc',
      action: 'read',
      params: {},
    }),
    true,
  )
  assert.equal(
    grantCovers(res, app({ resource: 'svc', action: 'read', params: {} }), {
      resource: 'svc',
      action: 'write',
      params: {},
    }),
    false,
  )

  // ANY (undefined param) covers scoped value, but scoped value does not cover ANY or a different value.
  assert.equal(
    grantCovers(res, app({ resource: 'svc', action: 'read', params: {} }), {
      resource: 'svc',
      action: 'read',
      params: { env: 'prod' },
    }),
    true,
  )
  assert.equal(
    grantCovers(res, app({ resource: 'svc', action: 'read', params: { env: 'prod' } }), {
      resource: 'svc',
      action: 'read',
      params: {},
    }),
    false,
  )
  assert.equal(
    grantCovers(res, app({ resource: 'svc', action: 'read', params: { env: 'prod' } }), {
      resource: 'svc',
      action: 'read',
      params: { env: 'dev' },
    }),
    false,
  )

  // Set (include) covers subsets; exclude set covers supersets; argv '*' wildcard matches any arg at that index; host *.example.com covers sub.example.com only.
  assert.equal(
    grantCovers(res, app({ resource: 'svc', action: 'read', params: { tags: ['a', 'b'] } }), {
      resource: 'svc',
      action: 'read',
      params: { tags: ['a'] },
    }),
    true,
  )
  assert.equal(
    grantCovers(res, app({ resource: 'svc', action: 'read', params: { tags: ['a'] } }), {
      resource: 'svc',
      action: 'read',
      params: { tags: ['a', 'b'] },
    }),
    false,
  )
  const folderRes = folderKind.compile(
    'docs',
    { target: 'box', path: '/srv/docs', exclude: ['.env*'] },
    {
      box: {
        kind: 'ssh',
        host: '127.0.0.1',
        account: 'u',
        hostKey: 'ssh-ed25519 AAAA',
        from: '127.0.0.1',
        sftp: '/usr/lib/sftp-server',
      },
    },
  )
  assert.equal(
    grantCovers(folderRes, app({ resource: 'docs', action: 'write', params: { subpath: 'a', exclude: ['.env*'] } }), {
      resource: 'docs',
      action: 'read',
      params: { subpath: 'a/b', exclude: ['.env*', 'secrets/**'] },
    }),
    true,
  )
  assert.equal(
    grantCovers(folderRes, app({ resource: 'docs', action: 'read', params: { exclude: ['.env*', 'extra'] } }), {
      resource: 'docs',
      action: 'read',
      params: { exclude: ['.env*'] },
    }),
    false,
  )
  const sshRes = sshKind.compile(
    'box',
    {
      host: '127.0.0.1',
      port: 22,
      account: 'u',
      hostKey: 'ssh-ed25519 AAAA',
      from: '127.0.0.1',
      sudo: false,
      home: '',
    },
    {},
  )
  assert.equal(
    grantCovers(sshRes, app({ resource: 'box', action: 'run', params: { argv: ['journalctl', '-u', '*'] } }), {
      resource: 'box',
      action: 'run',
      params: { argv: ['journalctl', '-u', 'caddy'] },
    }),
    true,
  )
  assert.equal(
    grantCovers(sshRes, app({ resource: 'box', action: 'run', params: { argv: ['journalctl', '-u', '*'] } }), {
      resource: 'box',
      action: 'run',
      params: { argv: ['journalctl', '-u', 'caddy', '-f'] },
    }),
    false,
  )
  const siteRes = siteKind.compile('site', {}, {})
  assert.equal(
    grantCovers(siteRes, app({ resource: 'site', action: 'connect', params: { host: '*.example.com' } }), {
      resource: 'site',
      action: 'connect',
      params: { host: 'api.example.com' },
    }),
    true,
  )
  assert.equal(
    grantCovers(siteRes, app({ resource: 'site', action: 'connect', params: { host: '*.example.com' } }), {
      resource: 'site',
      action: 'connect',
      params: { host: 'example.com' },
    }),
    false,
  )

  // Budget: remaining covers <= child.max, never covers unbounded child.
  assert.equal(
    grantCovers(res, app({ resource: 'svc', action: 'read', params: {} }, 3), {
      resource: 'svc',
      action: 'read',
      params: {},
      max: 2,
    }),
    true,
  )
  assert.equal(
    grantCovers(res, app({ resource: 'svc', action: 'read', params: {} }, 1), {
      resource: 'svc',
      action: 'read',
      params: {},
      max: 2,
    }),
    false,
  )
  assert.equal(
    grantCovers(res, app({ resource: 'svc', action: 'read', params: {} }, 5), {
      resource: 'svc',
      action: 'read',
      params: {},
    }),
    false,
  )

  // parseGrantInput validates shorthand, objects, and groups.
  const compiled = { svc: res }
  assert.equal(parseGrantInput('svc.read', compiled)[0].action, 'read')
  assert.throws(() => parseGrantInput('svc.unknown', compiled))
})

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
  setDefaultCACertificates([...getCACertificates('default'), identity.cert.toString()])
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
    (await f.saveHttp('GH', { baseUrl: undefined, hosts: ['localhost'], env: 'GH_TOKEN' }, real)).status,
    303,
  )
  const h = await sandbox(t, f, ['site'])
  assert.equal((await h.ask(['GH.read', 'site:localhost'])).status, 202)
  await f.decide((await f.cards())[0].id, 'approve')
  const cat = (await (await h.as('/_speaker/catalog')).json()) as {
    resources: { id: string; howToUse?: { env?: Record<string, string> } }[]
  }
  const placeholder = cat.resources.find((r) => r.id === 'GH')?.howToUse?.env?.GH_TOKEN ?? ''
  assert.ok(placeholder.startsWith('spk_'))

  // Helper connecting to proxy using the sandboxed agent's token.
  const callProxy = (auth: string, method = 'GET', extraHeaders: Record<string, string> = {}) =>
    viaProxy(f, h.agent.token, 'localhost', port, auth, method, '/', undefined, extraHeaders)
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

  // Also test proxy.ts unit behavior directly: an unauthenticated CONNECT to an unmatched host is refused when allowsSite is false.
  const ca = await createCa()
  const logs: string[] = []
  const unitProxy = createProxy({
    authenticate: () => ({ agent: 'a1' }),
    grants: () => [],
    allowsSite: (_agent, host) => host === 'public.example',
    ca: async () => ca,
    log: (ev) => logs.push(ev),
  })
  unitProxy.listen(0, '127.0.0.1')
  await once(unitProxy, 'listening')
  t.after(() => {
    unitProxy.closeAllConnections()
    unitProxy.close()
  })
  const unitPort = (unitProxy.address() as { port: number }).port
  const connectTo = (target: string) =>
    new Promise<number>((resolve) => {
      const req = httpRequest({
        port: unitPort,
        host: '127.0.0.1',
        method: 'CONNECT',
        path: `${target}:443`,
        headers: { 'proxy-authorization': `Basic ${Buffer.from('agent:tok').toString('base64')}` },
      }).end()
      req.once('connect', (res, sock) => {
        sock.destroy()
        resolve(res.statusCode ?? 0)
      })
    })
  assert.equal(await connectTo('denied.example'), 403)
  assert.equal(await connectTo('public.example'), 200)
  assert.ok(logs.includes('secret_proxy_refused'))
})

test('grant legibility: 2-column kind grid, pencil-off read-only, native site overflow & popovers, and owner API extend', async (t) => {
  const f = await start(t)
  await f.saveHttp('obsidian', {}, 'k')
  await f.saveHttp('obsidian-tasks', { credential: 'obsidian', baseUrl: `${f.upstreamUrl}/base/tasks` })
  await f.saveHttp('openrouter', {}, 'k')
  await sandbox(t, f, ['site'])
  const created = await f.call('/_speaker/hosts/agents', {
    ...f.json({ label: 'Life assistant', agent: 'Pi on box', template: 'life' }),
    headers: { authorization: 'Bearer host-token', 'content-type': 'application/json' },
  })
  assert.equal(created.status, 201)
  const { token: agentToken } = (await created.json()) as { id: string; token: string }
  const ask = await f.call('/_speaker/requests', {
    ...f.json({
      want: [
        'obsidian-tasks.write',
        'openrouter.read',
        'site:api.exa.ai',
        'site:*.wikipedia.org',
        'site:arxiv.org',
        'site:github.com',
        'site:lobste.rs',
      ],
      reason: 'test',
      duration: '1h',
    }),
    headers: { authorization: `Bearer ${agentToken}`, 'content-type': 'application/json' },
  })
  assert.equal(ask.status, 202)
  const [card] = await f.cards()
  const adminHtml = async () => (await f.call('/admin', { headers: { cookie: f.cookie() } })).text()
  const page1 = await adminHtml()
  assert.match(page1, /class="kgrid"/)
  assert.match(page1, /obsidian-tasks/)
  assert.match(page1, /openrouter<svg class="ic-ro"/)
  assert.match(page1, /<summary>\+1<\/summary>/)
  await f.decide(card.id, 'approve')
  const page2 = await adminHtml()
  assert.match(page2, /<span class="tbadge"[^>]*>life<\/span>/)
  assert.match(page2, /class="ibar"/)
  const svg = await (await f.call('/admin/assets/icons.svg', { headers: { cookie: f.cookie() } })).text()
  assert.ok(svg.includes('id="i-ro"'))
  const active = await f.grants()
  const g0 = active.find((g) => g.item === 'openrouter.read')!
  assert.equal(g0.kind, 'http')
  const { token } = (await (await f.call('/admin/api/signin', f.json({ password: ownerPassword }))).json()) as {
    token: string
  }
  const ext = await f.call(`/admin/api/grants/${g0.id}/extend`, {
    ...f.json({}),
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
  })
  assert.equal(ext.status, 204)
})
