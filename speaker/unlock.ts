// Login item for the keychain choice: `node unlock.ts <account> <key file> <speaker url>`. Puts the key from the OS
// keychain where speaker reads it, waits until speaker reports it is unlocked (2 minutes at most), then deletes the file.
import { writeFile, rm } from 'node:fs/promises'
import { setTimeout as sleep } from 'node:timers/promises'
import { Entry } from '@napi-rs/keyring'

const [account, keyFile, url] = process.argv.slice(2)
if (!account || !keyFile || !url) throw new Error('usage: node unlock.ts <account> <key file> <speaker url>')
const secret = new Entry('speaker-unlock', account).getPassword()
if (!secret) throw new Error(`no unlock key in the keychain for ${account}`)
await writeFile(keyFile, Buffer.from(secret, 'base64'), { mode: 0o600 })
try {
  for (const end = Date.now() + 120_000; Date.now() < end; await sleep(2_000)) {
    const health = await fetch(`${url}/_speaker/health`).then(
      (r) => r.json() as Promise<{ locked: boolean }>,
      () => undefined,
    )
    if (health?.locked === false) break
  }
} finally {
  await rm(keyFile, { force: true })
}
