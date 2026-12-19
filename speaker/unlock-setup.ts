// Setup's "how does speaker unlock after a restart" choice: where each answer saves the unlock key and which OS pieces
// it installs. The per-OS parts are all here. The password slot is never touched, so the password always still works.
import { execFile, spawn } from 'node:child_process'
import { mkdir, writeFile } from 'node:fs/promises'
import { homedir, platform } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { Entry } from '@napi-rs/keyring'
import * as p from '@clack/prompts'
import { answered, fail, ok } from './init.ts'

const run = promisify(execFile)
const here = import.meta.dirname

// Wording for the setup question; swap the text here.
export const UNLOCK_PROMPT = {
  message:
    'After a restart or update, how should Speaker unlock its keystore so your agents keep working? (Signing in to the admin page always needs your password.)',
  options: [
    { value: 'password', label: 'Password only', hint: 'safest; agents wait until you sign in via admin console once' },
    {
      value: 'keyfile',
      label: 'Key file',
      hint: 'Speaker becomes available immediately, but the key is saved on disk',
    },
    {
      value: 'tpm',
      label: 'TPM',
      hint: 'Speaker becomes available immediately, key in device TPM (best for servers when available)',
    },
    {
      value: 'keychain',
      label: 'Login keychain',
      hint: 'Speaker becomes available when you log into the device normally (best for personal computers)',
    },
  ],
  after:
    'This only unlocks the keystore so agents keep working. Signing in to the admin page still needs your password, and the password is your recovery if this stops working.',
} as const
export type Unlock = (typeof UNLOCK_PROMPT.options)[number]['value']
export const unlockChoices = UNLOCK_PROMPT.options.map((o) => o.value)

const unlockDir = (choice: Unlock) =>
  choice === 'tpm' ? '/run/speaker' : join(homedir(), '.config', 'speaker', 'unlock')
// The key file's folder and path, which speaker's .env and compose file point at.
export const unlockEnv = (choice: Unlock) =>
  choice === 'password'
    ? {}
    : { UNLOCK_KEY_DIR: unlockDir(choice), UNLOCK_KEY_FILE: join(unlockDir(choice), 'unlock.key') }

// Fails at once when this machine cannot do the choice.
export async function checkUnlock(choice: Unlock) {
  const os = platform()
  const wsl = process.env.WSL_DISTRO_NAME !== undefined
  if (choice === 'tpm') {
    if (os !== 'linux' || wsl) fail('the TPM choice needs Linux with systemd', 'choose the key file instead')
    const tpm = await run('systemd-analyze', ['has-tpm2']).then(
      (r) => r.stdout,
      (e) => e.stdout as string,
    )
    if (!/^(yes|partial)/m.test(tpm ?? '')) fail('systemd does not see a usable TPM 2.0', 'choose the key file instead')
    const version = Number((await run('systemctl', ['--version'])).stdout.match(/\d+/)?.[0])
    if (version < 250)
      fail(`systemd ${version} is too old for encrypted credentials (needs 250)`, 'choose the key file')
  }
  if (choice === 'keychain' && (os === 'win32' || wsl || !['darwin', 'linux'].includes(os)))
    fail('the keychain choice works on macOS and Linux desktops, not Windows or WSL', 'choose the key file instead')
}

// Saves the key and installs what unlocks with it. Called before the store is written, so a refusal changes nothing.
export async function saveUnlock(choice: Unlock, key: Buffer, dataDir: string, publicUrl: string) {
  if (choice === 'password') return
  const dir = unlockDir(choice)
  const file = join(dir, 'unlock.key')
  if (choice === 'keyfile' || choice === 'keychain') {
    await mkdir(dir, { recursive: true, mode: 0o700 })
    if (choice === 'keyfile') {
      await writeFile(file, key, { mode: 0o600 })
      return ok(`Saved the unlock key to ${file}. Keep it out of backups.`)
    }
    new Entry('speaker-unlock', dataDir).setPassword(key.toString('base64'))
    const login = [process.execPath, join(here, 'unlock.ts'), dataDir, file, publicUrl]
    if (platform() === 'darwin') {
      const plist = join(homedir(), 'Library', 'LaunchAgents', 'speaker.unlock.plist')
      const args = login.map((a) => `<string>${a}</string>`).join('')
      await mkdir(join(plist, '..'), { recursive: true })
      await writeFile(
        plist,
        `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>Label</key><string>speaker.unlock</string><key>ProgramArguments</key><array>${args}</array><key>RunAtLoad</key><true/></dict></plist>\n`,
      )
      await run('launchctl', ['bootstrap', `gui/${process.getuid!()}`, plist])
      return ok(
        `Saved the unlock key in the macOS keychain (service speaker-unlock, account ${dataDir}) and installed ${plist}, which hands it to speaker at each login.`,
      )
    }
    const unit = join(homedir(), '.config', 'systemd', 'user', 'speaker-unlock.service')
    await mkdir(join(unit, '..'), { recursive: true })
    await writeFile(
      unit,
      `[Unit]\nDescription=Hand speaker its unlock key\n\n[Service]\nType=oneshot\nExecStart=${login.join(' ')}\n\n[Install]\nWantedBy=default.target\n`,
    )
    await run('systemctl', ['--user', 'enable', '--now', 'speaker-unlock.service'])
    return ok(
      `Saved the unlock key in the desktop keyring (service speaker-unlock, account ${dataDir}) and installed ${unit}, which hands it to speaker at each login.`,
    )
  }
  const sealed = '/etc/credstore.encrypted/speaker-unlock'
  const unit = '/etc/systemd/system/speaker-unlock.service'
  const commands = [
    [
      'sudo',
      'sh',
      '-c',
      `mkdir -p /etc/credstore.encrypted && systemd-creds encrypt --with-key=tpm2 --name=speaker-unlock - ${sealed}`,
    ],
    ['sudo', 'install', '-m', '644', join(here, 'unlock', 'speaker-unlock.service'), unit],
    ['sudo', 'systemctl', 'enable', '--now', 'speaker-unlock.service'],
  ]
  p.log.info(
    `These run with sudo, the first one with the new key piped in (it is never written to disk unencrypted):\n${commands.map((c) => c.join(' ')).join('\n')}`,
  )
  if (!answered(await p.confirm({ message: 'Run them now?' })))
    fail('the TPM choice needs these commands', 'run setup again, or choose another way')
  for (const [i, [cmd, ...args]] of commands.entries()) {
    const child = spawn(cmd, args, { stdio: [i === 0 ? 'pipe' : 'inherit', 'inherit', 'inherit'] })
    child.stdin?.end(key)
    const [code] = await new Promise<[number | null]>((done) => child.on('close', (c) => done([c])))
    if (code !== 0) fail(`${cmd} ${args[0]} failed`, 'fix it and run setup again')
  }
  ok(`Sealed the unlock key to this machine's TPM in ${sealed}. At each boot ${unit} puts it in ${file} (memory only).`)
}
