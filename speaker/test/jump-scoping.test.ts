import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { userInfo } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { promisify } from 'node:util'
import ssh2, { type SFTPWrapper } from 'ssh2'
import type { Approval } from '../engine.ts'
import { createJump, isExcluded, matchArgv } from '../jump.ts'
import { defaultFolderExclude } from '../kinds/jump.ts'
import { freePort } from './fixture.ts'

const { Client, utils } = ssh2
const run = promisify(execFile)
const noSshd = !(existsSync('/usr/sbin/sshd') && existsSync('/usr/bin/ssh-keygen')) && 'no sshd on this machine'

test('isExcluded matches default and custom globs at root and nested paths', () => {
  const pats = [...defaultFolderExclude, 'secrets/*.key']
  for (const p of [
    '.env',
    '/.env',
    '.env.local',
    'sub/.env.local',
    '.github/workflows/ci.yml',
    '.github/workflows',
    '.git/hooks/pre-commit',
    '.gitlab-ci.yml',
    'apps/web/.gitlab-ci.yml',
    'secrets/prod.key',
  ])
    assert.equal(isExcluded(p, pats), true, `expected excluded: ${p}`)

  for (const p of ['', '.', '/', 'src/index.ts', 'src/.index.ts.tmp', '.git/config', '.github/README.md'])
    assert.equal(isExcluded(p, pats), false, `expected allowed: ${p}`)
})

test('matchArgv enforces exact length, literal slots, * wildcards, and rejects shell metacharacters', () => {
  const patterns = [['journalctl', '-u', 'caddy', '-n', '*']]
  assert.deepEqual(matchArgv('journalctl -u caddy -n 50', patterns), ['journalctl', '-u', 'caddy', '-n', '50'])
  assert.deepEqual(matchArgv('journalctl -u "caddy" -n 50', patterns), ['journalctl', '-u', 'caddy', '-n', '50'])

  for (const bad of [
    '',
    '   ',
    'journalctl -u caddy -n 50 --no-pager',
    'journalctl -u nginx -n 50',
    'journalctl -u caddy -n 50; id',
    'journalctl -u caddy -n $(id)',
    'journalctl -u caddy -n $HOME',
    'journalctl -u caddy -n 50 | cat',
    'journalctl -u caddy -n 50 > /tmp/out',
    'journalctl -u caddy -n 50 &',
    'journalctl -u caddy -n *',
    'journalctl -u caddy -n # comment',
  ])
    assert.equal(matchArgv(bad, patterns), null, `expected rejected: ${bad}`)
})

const sftpCall = <T>(fn: (cb: (err: (Error & { code?: number }) | undefined, res: T) => void) => void) =>
  new Promise<T>((done, fail) => fn((err, res) => (err ? fail(err) : done(res))))

async function jumpHarness(
  t: TestContext,
  opts: {
    resources?: Record<string, Record<string, unknown>>
    grants?: Approval[]
  } = {},
) {
  const dir = await mkdtemp(join(tmpdirPath(), 'speaker-jump-scoping-'))
  const cleanups: (() => unknown)[] = [() => rm(dir, { recursive: true, force: true })]
  t.after(async () => {
    for (const fn of cleanups.reverse()) await fn()
  })
  const user = userInfo().username
  const sshdPort = await freePort()
  const jumpPort = await freePort()
  for (const name of ['host', 'agent', 'speaker'])
    await run('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', join(dir, name)])
  const speakerPub = (await readFile(join(dir, 'speaker.pub'), 'utf8')).trim()
  const speakerPriv = await readFile(join(dir, 'speaker'), 'utf8')
  const agentPub = (await readFile(join(dir, 'agent.pub'), 'utf8')).trim()
  const agentPriv = await readFile(join(dir, 'agent'), 'utf8')
  await writeFile(join(dir, 'keys'), `from="127.0.0.1",restrict ${speakerPub}\n`)
  await writeFile(
    join(dir, 'sshd_config'),
    [
      `Port ${sshdPort}`,
      'ListenAddress 127.0.0.1',
      `HostKey ${join(dir, 'host')}`,
      'PidFile none',
      `AuthorizedKeysFile ${join(dir, 'keys')}`,
      'StrictModes no',
      'PasswordAuthentication no',
      'UsePAM no',
      `AllowUsers ${user}`,
      'LogLevel ERROR',
    ].join('\n'),
  )
  const daemon = spawn('/usr/sbin/sshd', ['-D', '-e', '-f', join(dir, 'sshd_config')], { stdio: 'ignore' })
  cleanups.push(() => daemon.kill())
  for (let i = 0; i < 100 && (await run('nc', ['-z', '127.0.0.1', String(sshdPort)]).catch(() => null)) === null; i++)
    await sleep(50)

  const resources: Record<string, Record<string, unknown>> = { ...opts.resources }
  const grants: Approval[] = [...(opts.grants ?? [])]
  const audits: { event: string; fields: Record<string, unknown> }[] = []
  const jump = createJump({
    host: '127.0.0.1',
    port: jumpPort,
    agent: (id) => (id === 'a1' ? { id: 'a1', sshKey: agentPub, source: '127.0.0.1' } : undefined),
    grants: () => grants,
    resources: () => resources,
    saveResource: async (id, cfg) => {
      resources[id] = cfg
    },
    deleteResource: async (id) => {
      delete resources[id]
    },
    audit: (event, fields) => audits.push({ event, fields }),
    expire: () => undefined,
  })
  cleanups.push(() => jump.stop())
  await jump.start({ private: speakerPriv, public: speakerPub })
  await jump.addTarget({ alias: 'box', host: '127.0.0.1', port: String(sshdPort), account: user })

  const connect = () =>
    new Promise<InstanceType<typeof Client>>((done, fail) => {
      const c = new Client()
      c.once('ready', () => done(c))
        .once('error', fail)
        .connect({ host: '127.0.0.1', port: jumpPort, username: user, privateKey: agentPriv, hostVerifier: () => true })
    })

  const exec = async (cmd: string) => {
    const c = await connect()
    try {
      return await new Promise<{ code: number; stdout: string; stderr: string }>((done, fail) => {
        c.exec(cmd, (err, ch) => {
          if (err) return fail(err)
          let stdout = ''
          let stderr = ''
          ch.on('data', (d: Buffer) => (stdout += d.toString()))
          ch.stderr.on('data', (d: Buffer) => (stderr += d.toString()))
          ch.on('close', (code: number | null) => done({ code: code ?? 1, stdout, stderr }))
        })
      })
    } finally {
      c.end()
    }
  }

  return { dir, resources, grants, audits, jump, connect, exec }
}

function tmpdirPath() {
  return process.env.TMPDIR || '/tmp'
}

const approval = (
  id: string,
  kind: 'folder' | 'ssh',
  resource: string,
  action: string,
  params: Record<string, string | string[]> = {},
): Approval => ({
  id,
  subject: 'a1',
  subjectType: 'agent',
  kind,
  item: `${resource}.${action}`,
  key: `${resource}.${action}`,
  state: 'granted',
  requestId: 'r1',
  grant: { resource, action, params },
  expiresAt: null,
  reach: [],
  uses: 0,
  lastUsedAt: null,
})

test(
  'folder write with subpath and exclude blocks .env* and .github/workflows/** while allowing atomic file saves',
  { skip: noSshd },
  async (t) => {
    const { dir, grants, audits, jump, connect } = await jumpHarness(t)
    const repo = join(dir, 'repo')
    await mkdir(join(repo, 'app', 'src'), { recursive: true })
    await mkdir(join(repo, 'app', '.git', 'hooks'), { recursive: true })
    await writeFile(join(repo, 'app', '.env'), 'SECRET=1\n')
    await writeFile(join(repo, 'app', '.gitlab-ci.yml'), 'stages: []\n')
    await writeFile(join(repo, 'app', '.git', 'hooks', 'pre-commit'), '#!/bin/sh\n')
    await writeFile(join(repo, 'app', 'src', 'index.ts'), 'export const v = 1\n')
    await symlink('../.env', join(repo, 'app', 'src', 'env-link'))

    await jump.saveShare({ name: 'work', target: 'box', path: repo })
    grants.push(approval('g1', 'folder', 'work', 'write', { subpath: 'app', exclude: [...defaultFolderExclude] }))
    await jump.sync()

    const c = await connect()
    try {
      const sftp = await sftpCall<SFTPWrapper>((cb) => c.sftp(cb))

      // READDIR filters excluded entries out of /work
      const entries = await sftpCall<ssh2.FileEntry[]>((cb) => sftp.readdir('/work', cb))
      const names = entries.map((e) => e.filename)
      assert.ok(names.includes('src'), 'src visible')
      assert.equal(names.includes('.env'), false, '.env hidden')
      assert.equal(names.includes('.gitlab-ci.yml'), false, '.gitlab-ci.yml hidden')

      // Excluded paths fail with PERMISSION_DENIED (code 3)
      const { PERMISSION_DENIED } = utils.sftp.STATUS_CODE
      for (const bad of ['/work/.env', '/work/.gitlab-ci.yml', '/work/.git/hooks/pre-commit', '/work/src/env-link']) {
        await assert.rejects(
          sftpCall((cb) => sftp.open(bad, 'r', cb)),
          (err: { code?: number }) => err.code === PERMISSION_DENIED,
          `read ${bad} denied`,
        )
      }

      // Writing .github/workflows/ci.yml is blocked even when directory does not exist yet
      await assert.rejects(
        sftpCall((cb) => sftp.open('/work/.github/workflows/ci.yml', 'w', cb)),
        (err: { code?: number }) => err.code === PERMISSION_DENIED,
      )
      assert.equal(existsSync(join(repo, 'app', '.github', 'workflows', 'ci.yml')), false)

      // RENAME checks both source and destination against exclusions (and ancestor directories of slash patterns)
      await assert.rejects(
        sftpCall<void>((cb) => sftp.rename('/work/.env', '/work/foo.txt', (e) => cb(e ?? undefined, undefined))),
        (err: { code?: number }) => err.code === PERMISSION_DENIED,
      )
      assert.equal(existsSync(join(repo, 'app', '.env')), true)
      assert.equal(existsSync(join(repo, 'app', 'foo.txt')), false)
      await assert.rejects(
        sftpCall<void>((cb) =>
          sftp.rename('/work/src/index.ts', '/work/.github/workflows/ci.yml', (e) => cb(e ?? undefined, undefined)),
        ),
        (err: { code?: number }) => err.code === PERMISSION_DENIED,
      )
      await assert.rejects(
        sftpCall<void>((cb) => sftp.rename('/work/.git', '/work/.git2', (e) => cb(e ?? undefined, undefined))),
        (err: { code?: number }) => err.code === PERMISSION_DENIED,
      )
      assert.equal(existsSync(join(repo, 'app', '.git')), true)

      // Normal sshfs-style atomic save (write temp file + rename over target) succeeds
      const tmp = await sftpCall<Buffer>((cb) => sftp.open('/work/src/.index.ts.tmp', 'w', cb))
      const buf = Buffer.from('export const v = 2\n')
      await sftpCall<void>((cb) => sftp.write(tmp, buf, 0, buf.length, 0, (e) => cb(e ?? undefined, undefined)))
      await sftpCall<void>((cb) => sftp.close(tmp, (e) => cb(e ?? undefined, undefined)))
      await sftpCall<void>((cb) =>
        sftp.rename('/work/src/.index.ts.tmp', '/work/src/index.ts', (e) => cb(e ?? undefined, undefined)),
      )
      assert.equal(await readFile(join(repo, 'app', 'src', 'index.ts'), 'utf8'), 'export const v = 2\n')
      assert.ok(audits.some((a) => a.event === 'ssh_refused' && a.fields.why === 'Excluded path'))
    } finally {
      c.end()
    }
  },
)

test(
  'ssh argv allowlist enforces grant params and target allowedArgv ceiling and blocks interactive shell/sftp',
  { skip: noSshd },
  async (t) => {
    const { resources, grants, jump, connect, exec } = await jumpHarness(t)
    resources.box.allowedArgv = [
      ['echo', '*'],
      ['printf', '%s', '*'],
    ]
    grants.push(approval('g1', 'ssh', 'box', 'run', { argv: ['echo', '*'] }))
    await jump.sync()

    const ok = await exec('box echo hello-world')
    assert.equal(ok.code, 0)
    assert.equal(ok.stdout.trim(), 'hello-world')

    // Allowed by target.allowedArgv, NOT by grant.params.argv -> denied
    const notInGrant = await exec('box printf %s hi')
    assert.equal(notInGrant.code, 1)
    assert.match(notInGrant.stderr, /not allowed/)

    // Extra arg / shell operators / variable expansion -> denied
    for (const cmd of ['box echo a b', 'box echo a; id', 'box echo $(id)', 'box echo $HOME', 'box echo a | cat']) {
      const res = await exec(cmd)
      assert.equal(res.code, 1, cmd)
      assert.match(res.stderr, /not allowed/, cmd)
    }

    // Interactive shell and SFTP are refused on argv-scoped SSH grant
    const c = await connect()
    try {
      const shell = await new Promise<{ code: number; stderr: string }>((done, fail) => {
        c.shell(false, (err, ch) => {
          if (err) return fail(err)
          let stderr = ''
          ch.resume()
          ch.stderr.on('data', (d: Buffer) => (stderr += d.toString()))
          ch.on('close', (code: number | null) => done({ code: code ?? 1, stderr }))
        })
      })
      assert.equal(shell.code, 1)

      const sftp = await sftpCall<SFTPWrapper>((cb) => c.sftp(cb))
      await assert.rejects(
        sftpCall((cb) => sftp.opendir('/box', cb)),
        (err: { code?: number }) => err.code === utils.sftp.STATUS_CODE.PERMISSION_DENIED,
      )
    } finally {
      c.end()
    }
  },
)
