// `mise run init packs`: installs packs (packs/<id>/pack.json) into the install folder: their resources into
// speaker/config.json, their agent files into agents/, their plugins into bottle/config.json. Every question has a flag.
import { spawnSync } from 'node:child_process'
import {
  appendFileSync,
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import * as p from '@clack/prompts'
import { answered, ask, fail, installDir, ok } from './init.ts'

type Pack = {
  title: string
  description: string
  plugins: string[]
  pluginConfig?: Record<string, unknown>
  resources: Record<string, Record<string, unknown>>
}
export type PackFlags = { yes?: boolean; dir?: string; packs?: string; folder?: string }

const packsDir = join(import.meta.dirname, '..', 'packs')
const readJson = (path: string) => JSON.parse(readFileSync(path, 'utf8'))
const writeJson = (path: string, value: unknown) => writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`)

// The local-folder pack: its SFTP server runs inside speaker's container (plugins/local-shared-folder). Make the
// shared folder, an sshd host key (pinned in the resource, mounted into the container) and turn the plugin on in .env.
async function placeFolder(pack: Pack, flags: PackFlags, dir: string) {
  const fallback = join(dir, 'shared')
  const path = resolve(
    (
      await ask(flags.folder, !!flags.yes, fallback, () =>
        p.text({
          message: 'Folder to share with agents (Enter keeps the default)',
          placeholder: fallback,
          defaultValue: fallback,
        }),
      )
    ).replace(/^~(?=\/|$)/, homedir()),
  )
  mkdirSync(path, { recursive: true })
  if (!existsSync(join(path, 'notes.md')))
    writeFileSync(join(path, 'notes.md'), 'Hello from the owner. Agents can read this file.\n')
  const keyDir = join(dir, 'local-shared-folder')
  const key = join(keyDir, 'ssh_host_ed25519_key')
  mkdirSync(keyDir, { recursive: true })
  if (!existsSync(key))
    spawnSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', '', '-f', key], { stdio: 'inherit' })
  // speaker's container starts sshd as root without the capability to read other users' private files.
  chmodSync(key, 0o644)
  const hostKey = readFileSync(`${key}.pub`, 'utf8').trim().split(' ').slice(0, 2).join(' ')
  const envFile = join(dir, '.env')
  const env = existsSync(envFile) ? readFileSync(envFile, 'utf8') : ''
  const add = [
    /^COMPOSE_FILE=/m.test(env) ? '' : 'COMPOSE_FILE=compose.yaml:../plugins/local-shared-folder/compose.yaml',
    path === fallback || /^SHARED_FOLDER=/m.test(env) ? '' : `SHARED_FOLDER=${path}`,
  ].filter(Boolean)
  if (add.length) appendFileSync(envFile, `${env && !env.endsWith('\n') ? '\n' : ''}${add.join('\n')}\n`)
  Object.assign(pack.resources['this-machine']!, { hostKey })
  return path
}

export async function initPacks(flags: PackFlags) {
  const dir = resolve((flags.dir ?? installDir()).replace(/^~(?=\/|$)/, homedir()))
  const packs: Record<string, Pack> = Object.fromEntries(
    readdirSync(packsDir).map((id) => [id, readJson(join(packsDir, id, 'pack.json'))]),
  )
  p.intro('packs setup')
  const chosen = flags.packs
    ? flags.packs.split(',')
    : flags.yes
      ? ['local-folder', 'openrouter']
      : answered(
          await p.multiselect({
            message: 'Packs to install (space selects, Enter confirms)',
            options: Object.entries(packs).map(([value, pack]) => ({
              value,
              label: pack.title,
              hint: pack.description.split('. ')[0],
            })),
            initialValues: ['local-folder', 'openrouter'],
            required: false,
          }),
        )
  for (const id of chosen) if (!packs[id]) fail(`unknown pack ${id}`, `use one of ${Object.keys(packs).join(', ')}`)

  const speakerFile = join(dir, 'speaker', 'config.json')
  const bottleFile = join(dir, 'bottle', 'config.json')
  const agentsDir = join(dir, 'agents')
  mkdirSync(join(dir, 'speaker'), { recursive: true })
  mkdirSync(agentsDir, { recursive: true })
  // A new config starts from the example (demo API, model services, groups); one that exists keeps what it has.
  const speaker = existsSync(speakerFile)
    ? readJson(speakerFile)
    : readJson(join(import.meta.dirname, 'config.example.json'))
  const bottle = existsSync(bottleFile) ? readJson(bottleFile) : undefined
  const model: string | undefined = bottle?.plugins['local-model']?.models[0]?.id
  const lines: string[] = []
  for (const id of chosen) {
    const pack = packs[id]!
    if (id === 'local-folder') lines.push(`shared folder: ${await placeFolder(pack, flags, dir)}`)
    for (const [name, resource] of Object.entries(pack.resources)) speaker.resources[name] ??= resource
    // Service plugins (top-level plugins/, next to speaker) are turned on in .env, not in bottle's config.
    const bottlePlugins = pack.plugins.filter((p) => !existsSync(join(packsDir, '..', 'plugins', p)))
    if (bottle) for (const plugin of bottlePlugins) bottle.plugins[plugin] ??= pack.pluginConfig?.[plugin] ?? {}
    const from = join(packsDir, id, 'agents')
    for (const file of existsSync(from) ? readdirSync(from) : []) {
      const to = join(agentsDir, file)
      if (existsSync(to)) continue
      // The chosen local model is each agent's default (a hosted one needs its key in speaker first; -m picks those).
      if (model)
        writeFileSync(to, readFileSync(join(from, file), 'utf8').replace(/^---\n/, `---\nmodel: local/${model}\n`))
      else copyFileSync(join(from, file), to)
    }
  }
  writeJson(speakerFile, speaker)
  if (bottle) writeJson(bottleFile, bottle)
  ok(
    `Installed ${chosen.join(', ') || 'no packs'}.\n  speaker resources: ${speakerFile}\n  agent files: ${agentsDir}\n  bottle plugins: ${bottle ? bottleFile : 'not set up yet (mise run init bottle, then this again)'}\n  ${lines.join('\n  ')}`,
  )
  if (chosen.includes('local-folder'))
    p.log.info('Restart speaker (mise run speaker:up) to start the folder server inside its container.')
  if (chosen.includes('openrouter'))
    p.log.info(
      'Paste your OpenRouter API key into the openrouter resource in /admin Setup, then launch with -m deepseek or -m kimi.',
    )
  p.outro('Packs are installed. Edit any of these files; speaker reloads its config within 2 seconds.')
}
