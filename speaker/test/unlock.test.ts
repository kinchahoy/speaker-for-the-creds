import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { createStore, openStore, WrongPassword } from '../store.ts'
import { start } from './fixture.ts'

const locked = async (call: (path: string) => Promise<Response>) =>
  ((await (await call('/_speaker/health')).json()) as { locked: boolean }).locked
const until = async (done: () => Promise<boolean>) => {
  for (let i = 0; i < 40 && !(await done()); i++) await sleep(250)
  return done()
}

test('the store opens with the password or the unlock key, and a wrong key fails', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'speaker-store-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, 'store.json')
  const key = randomBytes(32)
  const created = await createStore(path, 'password-one', { credentials: {}, ssh: { private: 'a', public: 'b' } })
  await created.setAutoKey(key)
  assert.equal((await openStore(path, 'password-one')).hasAuto, true)
  assert.equal((await openStore(path, key)).vault.ssh.private, 'a')
  await assert.rejects(openStore(path, randomBytes(32)), WrongPassword)
  await created.setAutoKey(undefined)
  await assert.rejects(openStore(path, key), /no unlock key slot/)
})

test('a locked speaker unlocks itself when the key file appears, ignores a wrong key, and signing in without the setting drops the slot', async (t) => {
  const keyDir = await mkdtemp(join(tmpdir(), 'speaker-key-'))
  t.after(() => rm(keyDir, { recursive: true, force: true }))
  const keyFile = join(keyDir, 'unlock.key')
  const key = randomBytes(32)
  await writeFile(keyFile, key)
  const first = await start(t, { env: { UNLOCK_KEY_FILE: keyFile } })
  await first.signIn()
  assert.ok((await first.audit()).some((e) => e.event === 'auto_unlock_set'))

  const second = await start(t, { dir: first.dir, env: { UNLOCK_KEY_FILE: keyFile } })
  assert.equal(await locked(second.call), true)
  await writeFile(keyFile, randomBytes(32))
  assert.ok(await until(async () => (await second.audit()).some((e) => e.event === 'auto_unlock_failed')))
  assert.equal(await locked(second.call), true, 'a wrong key stays locked')
  await sleep(50)
  await writeFile(keyFile, key)
  assert.ok(await until(async () => !(await locked(second.call))), 'the right key unlocks')
  assert.ok((await second.audit()).some((e) => e.event === 'auto_unlocked'))

  const third = await start(t, { dir: first.dir })
  await third.signIn()
  assert.ok((await third.audit()).some((e) => e.event === 'auto_unlock_removed'))
  await assert.rejects(openStore(join(first.dir, 'store.json'), key))
})
