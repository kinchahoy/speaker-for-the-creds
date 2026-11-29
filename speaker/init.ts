// `mise run init speaker`: first-time setup. Asks for the owner password and the address others reach this machine at,
// creates the encrypted store with speaker's own code and writes speaker/.env. Every question has a flag (`--help`).
import { existsSync } from 'node:fs'
import { chmod, mkdir, writeFile } from 'node:fs/promises'
import { homedir, networkInterfaces } from 'node:os'
import { join, resolve } from 'node:path'
import { styleText } from 'node:util'
import * as p from '@clack/prompts'
import { createCore, readConfig } from './core.ts'

const here = import.meta.dirname
// Successes get their own check mark, so they cannot be mistaken for a question's diamond.
export const ok = (message: string) => p.log.message(message, { symbol: styleText('green', '✓') })
export const fail = (what: string, fix: string): never => {
  throw new Error(`${what}. Fix: ${fix}`)
}
// Ends the run when the owner presses Ctrl-C at a prompt.
export const answered = <T>(value: T | symbol): Exclude<T, symbol> => {
  if (p.isCancel(value)) {
    p.cancel('Cancelled. Nothing was changed.')
    process.exit(1)
  }
  return value as Exclude<T, symbol>
}
// The flag if given, else the default under --yes, else the prompt.
export const ask = async <T, F extends T | undefined>(
  given: T | undefined,
  yes: boolean,
  fallback: F,
  prompt: () => Promise<NoInfer<T> | symbol>,
): Promise<T | F> => given ?? (yes ? fallback : (answered(await prompt()) as T))

const lanAddress = () =>
  Object.values(networkInterfaces())
    .flat()
    .find(
      (entry) =>
        entry?.family === 'IPv4' &&
        !entry.internal &&
        /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(entry.address),
    )?.address

async function ownerPassword(stdin: boolean | undefined, yes: boolean | undefined) {
  if (stdin) {
    let text = ''
    for await (const chunk of process.stdin) text += chunk
    return text.replace(/\r?\n$/, '')
  }
  if (yes) fail('--yes needs the owner password', 'pipe it in and pass --password-stdin')
  const first = answered(
    await p.password({
      message: 'Owner password (at least 8 characters)',
      validate: (v) => ((v ?? '').length < 8 ? 'Use at least 8 characters.' : undefined),
    }),
  )
  answered(
    await p.password({
      message: 'Repeat the password',
      validate: (v) => (v === first ? undefined : 'The two passwords differ.'),
    }),
  )
  return first
}

export type SpeakerFlags = {
  yes?: boolean
  dataDir: string
  port: string
  proxyPort: string
  sshPort: string
  address?: string
  publicUrl?: string
  trustedProxy?: string
  passwordStdin?: boolean
  envPath: string
}

export async function initSpeaker(flags: SpeakerFlags) {
  const { yes } = flags
  const envFile = resolve(flags.envPath)
  if (existsSync(envFile)) throw new Error(`already set up: edit ${envFile}, or delete it to start over`)
  const dataDir = resolve(flags.dataDir.replace(/^~(?=\/|$)/, homedir()))
  if (existsSync(join(dataDir, 'store.json')))
    fail(
      `${dataDir} already has a key store (store.json)`,
      'choose another --data-dir; deleting store.json there loses every stored key',
    )
  p.intro('speaker setup')

  const detected = lanAddress()
  const address = await ask(flags.address, !!yes, detected, () =>
    p.text({
      message: `Address agents and VMs use to reach this machine${detected ? ` (Enter keeps ${detected})` : ''}`,
      placeholder: detected,
      defaultValue: detected,
      validate: (v) => (v || detected ? undefined : 'Enter an address.'),
    }),
  )
  if (!address) return fail('no LAN address found', 'pass --address <ip or hostname>')

  const proxied =
    flags.trustedProxy !== undefined ||
    flags.publicUrl !== undefined ||
    (!yes && answered(await p.confirm({ message: 'Is speaker behind a reverse proxy?', initialValue: false })))
  let publicUrl = `http://${address}:${flags.port}`
  let trustedProxy: string | undefined
  if (proxied) {
    publicUrl =
      (
        await ask(flags.publicUrl, !!yes, undefined, () =>
          p.text({ message: 'URL you open in the browser', placeholder: 'https://speaker.example.com' }),
        )
      )?.replace(/\/$/, '') ?? fail('--yes with a reverse proxy needs the browser URL', 'pass --public-url')
    trustedProxy =
      (await ask(flags.trustedProxy, !!yes, undefined, () =>
        p.text({
          message: "The reverse proxy's IP address or name, such as its Docker service (TRUSTED_PROXY)",
          placeholder: 'traefik',
        }),
      )) || fail('a reverse proxy needs its address or name', 'pass --trusted-proxy <ip or name>')
  }

  const password = await ownerPassword(flags.passwordStdin, yes)
  const env = {
    DATA_DIR: dataDir,
    PORT: flags.port,
    PUBLIC_URL: publicUrl,
    // Other machines and VMs reach speaker only when it listens beyond this machine.
    BIND: /^(127\.|localhost$)/.test(address) ? '127.0.0.1' : '0.0.0.0',
    PROXY_PORT: flags.proxyPort,
    SSH_PORT: flags.sshPort,
    ...(trustedProxy ? { TRUSTED_PROXY: trustedProxy } : {}),
  }
  const config = (() => {
    try {
      return readConfig(env)
    } catch (error) {
      return fail(`these settings are not valid:\n${(error as Error).message}`, 'correct the flag or answer')
    }
  })()

  // The owner's store comes from speaker's own code: the same vault and password wrapping the first /admin visit makes.
  await mkdir(dataDir, { recursive: true, mode: 0o700 })
  const core = await createCore(config)
  try {
    await core.createOwnerStore(password)
  } finally {
    await core.jump.stop()
  }
  const lines = Object.entries(env).map(([k, v]) => `${k}=${v}`)
  await writeFile(envFile, `# Written by \`mise run init speaker\`.\n${lines.join('\n')}\n`, { mode: 0o600 })
  await chmod(envFile, 0o600)
  ok(`Wrote ${envFile} and the encrypted store in ${dataDir}.`)
  p.log.info(
    `Start speaker with: ${envFile === join(here, '.env') ? 'mise run speaker' : `cd ${here} && node --env-file=${envFile} server.ts`}\nThen sign in at ${publicUrl}/admin with the owner password. Speaker stays locked until the owner does, after every restart.`,
  )
  if (trustedProxy)
    p.log.warn(
      `Behind a reverse proxy, open ports ${flags.proxyPort} (secrets proxy) and ${flags.sshPort} (SSH) on this machine directly: the proxy cannot carry them. Also raise its timeout above 120 s, since speaker holds requests for up to 120 s.`,
    )
  p.outro('Speaker is set up.')
}
