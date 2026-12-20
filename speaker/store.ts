// The encrypted store: one file holding a random data key, wrapped by a key scrypt derives from the owner's password,
// and every secret sealed with that data key (AES-256-GCM). A successful unwrap is the password check, so no password
// hash is stored. Clear values exist only in memory after unlock.
import { createCipheriv, createDecipheriv, randomBytes, scrypt } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import writeFile from 'write-file-atomic'
import { z } from 'zod'

export type PushSubscriptionRecord = { endpoint: string; keys: { p256dh: string; auth: string } }
export type Vault = {
  // Encrypted secret fields keyed by `credentialId = resourceCfg.credential ?? resourceId` so multiple resources on the
  // same account (e.g. gcal + gmail, or ha-todo + ha-power) can optionally share one secret or rotating OAuth refresh token.
  credentials: Record<string, Record<string, string>>
  // Speaker's SSH key for its targets.
  ssh: { private: string; public: string }
  // Certificate authority of the secrets proxy (PEM), made at first need.
  ca?: { cert: string; key: string }
  // Web Push VAPID keypair and device subscriptions for /admin PWA notifications.
  vapid?: { publicKey: string; privateKey: string }
  pushSubscriptions?: PushSubscriptionRecord[]
  // What Herdr may remember (Setup): a long-lived view token, and at 'decide' also a decide token. Only hashes are kept.
  herdr?: { level: 'view' | 'decide'; view?: string; decide?: string }
}
export type Store = {
  vault: Vault
  // Whether the file has the second slot: the data key sealed under an unlock key (see UNLOCK_KEY_FILE).
  hasAuto: boolean
  save(): Promise<void>
  setPassword(password: string): Promise<void>
  // Seals the same data key under a 32-byte unlock key, or drops that slot. The password slot is untouched.
  setAutoKey(key: Buffer | undefined): Promise<void>
}
export class WrongPassword extends Error {
  constructor() {
    super('Wrong password')
  }
}

const Sealed = z.object({ iv: z.string(), tag: z.string(), data: z.string() })
const Wrap = z.object({ salt: z.string(), key: Sealed })
type Sealed = z.infer<typeof Sealed>
type Wrap = z.infer<typeof Wrap>

const fail = (): never => {
  throw new Error('no unlock slot')
}
const derive = (password: string, salt: Buffer) =>
  new Promise<Buffer>((done, fail) =>
    scrypt(password.normalize('NFKC'), salt, 32, { N: 2 ** 17, r: 8, p: 1, maxmem: 256 * 2 ** 20 }, (error, key) =>
      error ? fail(error) : done(key),
    ),
  )
const seal = (key: Buffer, plain: Buffer | string): Sealed => {
  const iv = randomBytes(12),
    cipher = createCipheriv('aes-256-gcm', key, iv)
  const data = Buffer.concat([cipher.update(plain), cipher.final()])
  return { iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), data: data.toString('base64') }
}
const open = (key: Buffer, { iv, tag, data }: Sealed) => {
  const cipher = createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64'))
  cipher.setAuthTag(Buffer.from(tag, 'base64'))
  return Buffer.concat([cipher.update(Buffer.from(data, 'base64')), cipher.final()])
}
const wrapKey = async (password: string, dataKey: Buffer): Promise<Wrap> => {
  const salt = randomBytes(16)
  return { salt: salt.toString('base64'), key: seal(await derive(password, salt), dataKey) }
}

function store(path: string, dataKey: Buffer, vault: Vault, wrap: Wrap, auto?: Sealed): Store {
  const save = () =>
    writeFile(path, JSON.stringify({ ...wrap, auto, vault: seal(dataKey, JSON.stringify(vault)) }, null, 2), {
      mode: 0o600,
    })
  return {
    vault,
    save,
    get hasAuto() {
      return auto !== undefined
    },
    async setAutoKey(key) {
      auto = key && seal(key, dataKey)
      await save()
    },
    // Re-wraps the same data key under the new password; the sealed secrets are unchanged.
    async setPassword(password) {
      wrap = await wrapKey(password, dataKey)
      await save()
    },
  }
}

export async function createStore(path: string, password: string, vault: Vault): Promise<Store> {
  const dataKey = randomBytes(32)
  const created = store(path, dataKey, vault, await wrapKey(password, dataKey))
  await created.save()
  return created
}

// Throws WrongPassword unless the password (or the 32-byte unlock key) unwraps the data key.
export async function openStore(path: string, secret: string | Buffer): Promise<Store> {
  const file = Wrap.extend({ vault: Sealed, auto: Sealed.optional() }).parse(JSON.parse(await readFile(path, 'utf8')))
  if (typeof secret !== 'string' && !file.auto)
    throw new Error('no unlock key slot yet: sign in once with the password')
  let dataKey: Buffer
  try {
    dataKey =
      typeof secret === 'string'
        ? open(await derive(secret, Buffer.from(file.salt, 'base64')), file.key)
        : open(secret, file.auto ?? fail())
  } catch {
    throw new WrongPassword()
  }
  return store(path, dataKey, JSON.parse(open(dataKey, file.vault).toString('utf8')) as Vault, file, file.auto)
}
