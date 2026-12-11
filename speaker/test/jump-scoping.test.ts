import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir, userInfo } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { promisify } from 'node:util'
import { freePort, start } from './fixture.ts'

const run = promisify(execFile)
const noSshd = !(existsSync('/usr/sbin/sshd') && existsSync('/usr/bin/ssh-keygen')) && 'no sshd on this machine'

// Speaker in front of a throwaway non-root sshd standing in for a homelab host `box`, and an agent with its own key.
async function jump(t: TestContext) {
  const f = await start(t)
  const dir = await mkdtemp(join(tmpdir(), 'speaker-ssh-'))
  const user = userInfo().username
  const port = await freePort()
  t.after(() => rm(dir, { recursive: true, force: true }))
  const page = await (await f.call('/admin/setup', { headers: { cookie: f.cookie() } })).text()
  const speakerKey = page.match(/ssh-ed25519 [A-Za-z0-9+/=]+ speaker/)?.[0]
  assert.ok(speakerKey, 'the setup page shows speaker’s public key')
  for (const name of ['host', 'agent'])
    await run('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', join(dir, name)])
  await writeFile(join(dir, 'keys'), `from="127.0.0.1",restrict ${speakerKey}\n`)
  const config = [`Port ${port}`, 'ListenAddress 127.0.0.1', `HostKey ${join(dir, 'host')}`, 'PidFile none']
  config.push(`AuthorizedKeysFile ${join(dir, 'keys')}`, 'StrictModes no', 'PasswordAuthentication no', 'UsePAM no')
  await writeFile(
    join(dir, 'sshd_config'),
    [...config, `AllowUsers ${user}`, 'Subsystem sftp internal-sftp', 'LogLevel ERROR'].join('\n'),
  )
  const daemon = spawn('/usr/sbin/sshd', ['-D', '-e', '-f', join(dir, 'sshd_config')], { stdio: 'inherit' })
  t.after(() => daemon.kill())
  for (let i = 0; i < 100 && (await run('nc', ['-z', '127.0.0.1', String(port)]).catch(() => null)) === null; i++)
    await sleep(50)
  assert.equal(
    (await f.form('/ssh/targets/add', { alias: 'box', host: '127.0.0.1', port: String(port), account: user })).status,
    303,
  )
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
  return { f, a, dir, line, sh }
}

test('an owner approves scoped SSH commands and SFTP folders, then revokes them', { skip: noSshd }, async (t) => {
  const { f, a, dir, line, sh } = await jump(t)
  const repo = join(dir, 'repo')
  const app = join(repo, 'app')
  const reads = join(dir, 'read-only')
  await mkdir(app, { recursive: true })
  await mkdir(reads)
  await writeFile(join(app, 'note.txt'), 'first version')
  await writeFile(join(app, '.env'), 'secret')
  await writeFile(join(repo, 'outside.txt'), 'outside scope')
  await writeFile(join(reads, 'readme.txt'), 'read-only')
  await symlink('../outside.txt', join(app, 'outside-link'))
  const upload = join(dir, 'upload')
  await writeFile(upload, 'new version')
  for (const [name, path] of [
    ['repo', repo],
    ['docs', reads],
  ])
    assert.equal((await f.form('/ssh/shares/save', { name, target: 'box', path })).status, 303)
  assert.deepEqual((await a.catalog()).ssh, [])

  await f.decide(
    await a.ask([
      { resource: 'box', action: 'run', argv: ['echo', '*'] },
      { resource: 'repo', action: 'write', subpath: 'app' },
      'docs.read',
    ]),
    'approve',
  )
  const grants = await f.grants()
  const key = (resource: string) => grants.find((g) => g.grant.resource === resource)!.key
  const ssh = (command: string) => line(key('box'), 'ssh', { '<command>': command })
  const command = await ssh('echo hello')
  assert.equal((await sh(command)).stdout.trim(), 'hello')
  await assert.rejects(sh(await ssh('printf hello')))
  await assert.rejects(sh(await ssh('echo too many arguments')))
  await f.revoke(key('box'))
  await assert.rejects(sh(command))

  const sftp = async (item: string, ...commands: string[]) => {
    const batch = join(dir, 'batch')
    await writeFile(batch, commands.join('\n') + '\n')
    const script = (await line(item, 'sftp', { '/<path>': '' })).replace(/^sftp /, `sftp -b ${batch} `)
    return sh(script)
  }
  await sftp('docs.read', `get /docs/readme.txt ${join(dir, 'copied')}`)
  assert.equal(await readFile(join(dir, 'copied'), 'utf8'), 'read-only')
  await assert.rejects(sftp('docs.read', `put ${upload} /docs/new.txt`))

  await sftp(key('repo'), `put ${upload} /repo/temp.txt`, 'rename /repo/temp.txt /repo/note.txt')
  assert.equal(await readFile(join(app, 'note.txt'), 'utf8'), 'new version')
  for (const remote of ['/repo/.env', '/repo/outside.txt', '/repo/outside-link'])
    await assert.rejects(sftp(key('repo'), `get ${remote} ${join(dir, 'refused')}`))
  assert.equal(existsSync(join(dir, 'refused')), false)
  await f.revoke(key('repo'))
  assert.deepEqual(
    (await a.catalog()).ssh.map((e: { item: string }) => e.item),
    ['docs.read'],
  )
})
