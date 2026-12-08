// SSH and folders: targets and shares (from unified resources) and an in-process ssh2 jump server. Speaker listens on
// SSH_PORT only while an SSH or over-SSH folder grant is active, authenticates agents by public key and source address,
// and relays allowed exec and SFTP operations to targets with speaker's key held only in memory.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { createSocket } from 'node:dgram'
import { once } from 'node:events'
import { createRequire } from 'node:module'
import { userInfo } from 'node:os'
import { posix } from 'node:path'
import type { Context, Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { text } from 'node:stream/consumers'
import { setTimeout as delay } from 'node:timers/promises'
import ssh2, {
  type Attributes,
  type Client,
  type ClientChannel,
  type Connection,
  type Server,
  type ServerChannel,
  type SFTPWrapper,
} from 'ssh2'
import { type ParseEntry, parse, quote } from 'shell-quote'
import { z } from 'zod'
import { idSchema } from './grants.ts'
import {
  defaultFolderExclude,
  type FolderConfig,
  folderConfigSchema,
  type SshConfig,
  sshConfigSchema,
} from './kinds/jump.ts'
import type { Approval } from './engine.ts'
import { type SessionState, sessionTable, transition } from './lifecycle.ts'
import { say } from './messages.ts'

const { Client: SshClient, Server: SshServer, utils } = ssh2
const { SFTP } = createRequire(import.meta.url)('ssh2/lib/protocol/SFTP.js') as {
  SFTP: new (...args: unknown[]) => SFTPWrapper & { _init(): void; push(d: Buffer | null): void }
}
const { OPEN_MODE, STATUS_CODE } = utils.sftp
const emptyAttrs: Attributes = { mode: 0, uid: 0, gid: 0, size: 0, atime: 0, mtime: 0 }

export type Target = SshConfig
export type Share = FolderConfig

// A refusal the owner reads on Setup: app.onError (server.ts) redirects an admin POST's 400 back there.
class SetupError extends HTTPException {
  constructor(message: string) {
    super(400, { message })
  }
}
const sh = (s: string) => (/^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replaceAll("'", `'\\''`)}'`)
export const fingerprint = (key: string) =>
  `SHA256:${createHash('sha256')
    .update(Buffer.from(key.split(/\s+/)[1], 'base64'))
    .digest('base64')
    .replace(/=+$/, '')}`
const pathParts = (p: string) => posix.normalize(`/${p}`).split('/').filter(Boolean)

export function isExcluded(relPath: string, patterns: readonly string[]): boolean {
  const clean = posix.normalize(`/${relPath}`).replace(/^\/+/, '')
  if (!clean) return false
  const parts = clean.split('/')
  const prefixes = parts.map((_, i) => parts.slice(0, i + 1).join('/'))
  return patterns.some((raw) => {
    const pat = raw.replace(/^\/+|\/+$/g, '')
    if (!pat) return false
    const matchers = pat.endsWith('/**') ? [pat, pat.slice(0, -3)] : [pat]
    return !pat.includes('/')
      ? parts.some((seg) => matchers.some((m) => posix.matchesGlob(seg, m)))
      : prefixes.some((pre) => matchers.some((m) => posix.matchesGlob(pre, m)))
  })
}

function isExcludeAncestor(relPath: string, patterns: readonly string[]): boolean {
  const clean = posix.normalize(`/${relPath}`).replace(/^\/+/, '')
  if (!clean) return false
  return patterns.some((raw) => {
    const pat = raw.replace(/^\/+|\/+$/g, '')
    if (!pat.includes('/')) return false
    const segs = pat.split('/')
    for (let i = 1; i < segs.length && !/[*?[]/.test(segs[i - 1]); i++) {
      if (clean === segs.slice(0, i).join('/')) return true
    }
    return false
  })
}

export function matchArgv(cmd: string, patterns: readonly (readonly string[])[]): string[] | null {
  let parsed: ParseEntry[]
  try {
    parsed = parse(cmd, () => {
      throw new Error('$VAR not allowed')
    })
  } catch {
    return null
  }
  if (!parsed.length || parsed.some((t) => typeof t !== 'string')) return null
  const tokens = parsed as string[]
  return patterns.some((pat) => tokens.length === pat.length && pat.every((p, i) => p === '*' || tokens[i] === p))
    ? tokens
    : null
}

type Env = {
  host: string
  port: number
  agent(id: string): { id: string; sshKey?: string; source: string } | undefined
  grants(): Approval[]
  resources(): Record<string, Record<string, unknown>>
  saveResource(id: string, cfg: Record<string, unknown>): Promise<void>
  deleteResource(id: string): Promise<void>
  audit(event: string, fields: Record<string, unknown>): void
  expire(): void
}
type ActiveSession = {
  id: string
  state: SessionState
  agent: string
  source: string
  started: number
  grant?: string
  what: string
  fields: Record<string, unknown>
  code?: number
  why?: string
  close(why?: string): void
}
export type SshSetup = {
  port?: number
  publicKey?: string
  note?: string
  targets: Record<string, Target & { line: string; fingerprint: string }>
  shares: Record<string, Share>
}

const probeScript = [
  'id -un',
  'echo "home=$HOME"',
  'sudo -n true >/dev/null 2>&1 && echo sudo=yes',
  'for p in "$(command -v sftp-server)" /usr/lib/openssh/sftp-server /usr/lib/ssh/sftp-server /usr/libexec/openssh/sftp-server /usr/libexec/sftp-server /usr/lib64/ssh/sftp-server /usr/lib/sftp-server /usr/local/libexec/sftp-server; do [ -x "$p" ] && echo "sftp=$p" && break; done',
].join('; ')

// Wraps an exec'd sftp-server channel in ssh2's SFTP client protocol handler (works even without Subsystem sftp).
function openSftpOnExec(client: Client, command: string): Promise<SFTPWrapper> {
  return new Promise((done, fail) => {
    client.exec(command, (err, stream: ClientChannel) => {
      if (err) return fail(err)
      const outgoing = { id: 0, state: 'open', window: 1 << 30, packetSize: 32768 }
      const shim = {
        _protocol: {
          _remoteIdentRaw: '',
          channelData(_id: number, chunk: Buffer) {
            outgoing.window = 1 << 30
            stream.write(chunk)
          },
          channelClose: () => stream.close(),
        },
      }
      const remote = new SFTP(shim, { type: 'session', incoming: { id: 0, state: 'open' }, outgoing })
      const onClose = () => fail(new Error(say('sftp_closed')))
      remote
        .once('ready', () => {
          remote.off('error', fail).off('close', onClose)
          done(remote)
        })
        .once('error', fail)
        .once('close', onClose)
      stream.on('data', (c: Buffer) => remote.push(c))
      stream.on('end', () => remote.push(null))
      stream.on('close', () => remote.emit('close'))
      remote._init()
    })
  })
}

export function createJump(env: Env) {
  const login = userInfo().username
  const sessions = new Map<string, ActiveSession>()
  const connections = new Set<Connection>()
  let speakerKey: { private: string; public: string } | undefined
  let jump: { state: 'off' } | { state: 'on'; server: Server; hostKey: string } = { state: 'off' }
  let timer: NodeJS.Timeout | undefined

  const targets = (): Record<string, Target> => {
    const out: Record<string, Target> = {}
    for (const [id, raw] of Object.entries(env.resources())) {
      if (raw?.kind === 'ssh') out[id] = raw as Target
    }
    return out
  }
  const shares = (): Record<string, Share> => {
    const out: Record<string, Share> = {}
    for (const [id, raw] of Object.entries(env.resources())) {
      if (raw?.kind === 'folder') out[id] = raw as Share
    }
    return out
  }
  const getTarget = (id: string): Target | undefined => {
    const raw = Object.hasOwn(env.resources(), id) ? env.resources()[id] : undefined
    return raw?.kind === 'ssh' ? (raw as Target) : undefined
  }
  const getShare = (id: string): Share | undefined => {
    const raw = Object.hasOwn(env.resources(), id) ? env.resources()[id] : undefined
    return raw?.kind === 'folder' ? (raw as Share) : undefined
  }

  async function start(key: { private: string; public: string }) {
    speakerKey = key
  }

  // --- Outbound ssh2 client to targets (speaker's private key stays in memory) ---
  function connectTarget(target: Target): Promise<Client> {
    if (!speakerKey) return Promise.reject(new SetupError('Speaker is locked'))
    const expected = Buffer.from(target.hostKey.split(/\s+/)[1] ?? '', 'base64')
    return new Promise((done, fail) => {
      const client = new SshClient()
      // Kept for the client's whole life: ssh2 re-emits socket errors here (a target that reboots mid-session), and an
      // error nobody listens for ends the process.
      client
        .once('ready', () => done(client))
        .on('error', (err: Error) => {
          client.destroy()
          fail(err)
        })
        .connect({
          host: target.host,
          port: target.port,
          username: target.account,
          privateKey: speakerKey!.private,
          readyTimeout: 10_000,
          hostVerifier: (key: Buffer) => key.length === expected.length && timingSafeEqual(key, expected),
        })
    })
  }
  async function onTarget(target: Target, command: string) {
    if (!speakerKey) throw new SetupError('Speaker is locked')
    let client: Client | undefined
    try {
      client = await connectTarget(target)
      const run = async () => {
        const stream = await new Promise<ClientChannel>((done, fail) =>
          client!.exec(command, (err, channel) => (err ? fail(err) : done(channel))),
        )
        const [stdout, stderr, [code]] = await Promise.all([text(stream), text(stream.stderr), once(stream, 'close')])
        if (code !== 0) throw new Error(stderr.trim() || `exit ${code ?? 'unknown'}`)
        return stdout
      }
      const timedOut = delay(30_000, undefined, { ref: false }).then(() => {
        throw new Error('Timed out')
      })
      return await Promise.race([run(), timedOut])
    } catch (error) {
      throw new SetupError(
        `Could not run a command as ${target.account}@${target.host}:${target.port}: ${(error as Error).message}`,
      )
    } finally {
      client?.end()
    }
  }
  const authorizedLine = (target: Target) => `from="${target.from}",restrict ${speakerKey?.public ?? ''}`

  // --- Targets and shares (Setup) ---
  function scanHostKey(host: string, port: number): Promise<string> {
    return new Promise((done, fail) => {
      const client = new SshClient()
      let found: string | undefined
      client
        .once('error', (err) => {
          client.destroy()
          if (!found) fail(new SetupError(`Could not read the host key of ${host}:${port}: ${err.message}`))
        })
        .once('close', () => {
          if (!found) fail(new SetupError(`Could not read the host key of ${host}:${port}: no key offered`))
        })
        .connect({
          host,
          port,
          username: 'probe',
          readyTimeout: 5000,
          algorithms: {
            serverHostKey: [
              'ssh-ed25519',
              'ecdsa-sha2-nistp256',
              'ecdsa-sha2-nistp384',
              'ecdsa-sha2-nistp521',
              'rsa-sha2-512',
              'rsa-sha2-256',
              'ssh-rsa',
            ],
          },
          hostVerifier: (key: Buffer) => {
            const k = utils.parseKey(key)
            if (!(k instanceof Error)) done((found = `${k.type} ${k.getPublicSSH().toString('base64')}`))
            return false
          },
        })
    })
  }
  const outgoingAddress = (host: string, port: number) =>
    new Promise<string>((done, fail) => {
      const socket = createSocket(host.includes(':') ? 'udp6' : 'udp4')
      socket.once('error', (error) => fail(new SetupError(`Cannot route to ${host}: ${error.message}`)))
      socket.connect(port, host, () => (done(socket.address().address), socket.close()))
    })
  async function probe(target: Target) {
    const lines = (await onTarget(target, `sh -c ${sh(probeScript)}`)).split('\n')
    if (lines[0] !== target.account) throw new SetupError(`Logged in as ${lines[0]}, not ${target.account}`)
    const value = (name: string) => lines.find((line) => line.startsWith(`${name}=`))?.slice(name.length + 1)
    return { home: value('home') ?? '', sudo: lines.includes('sudo=yes'), sftp: value('sftp') }
  }
  async function recheck(form: Record<string, unknown>) {
    const { alias } = z.object({ alias: idSchema }).parse(form)
    const target = getTarget(alias)
    if (!target) throw new SetupError('Unknown target')
    const key = await scanHostKey(target.host, target.port)
    if (key !== target.hostKey)
      throw new SetupError(
        `The host key of ${alias} changed (pinned ${fingerprint(target.hostKey)}, now ${fingerprint(key)}). Delete the target and add it again only if you expect that`,
      )
    const updated: Target = { ...target, ...(await probe(target)) }
    await env.saveResource(alias, { kind: 'ssh', ...updated })
    return `${alias}: reachable, host key matches${updated.sudo ? ', passwordless sudo works' : ''}${updated.sftp ? '' : ', no sftp-server'}`
  }
  async function addTarget(form: Record<string, unknown>) {
    const { alias, host, port, account, from, sftp, confirmRoot } = z
      .object({
        alias: idSchema,
        host: sshConfigSchema.shape.host,
        port: z.coerce.number().pipe(sshConfigSchema.shape.port.unwrap()),
        account: sshConfigSchema.shape.account,
        from: z.string().trim().optional(),
        sftp: z.string().trim().optional(),
        confirmRoot: z.literal('on').optional(),
      })
      .parse(form)
    if (Object.hasOwn(env.resources(), alias)) throw new SetupError(`Target ${alias} exists; delete it first`)
    if (account === 'root' && !confirmRoot)
      throw new SetupError('Refused: root has no limits. Tick "I understand" to use root anyway')
    const target: Target = {
      host,
      port,
      account,
      hostKey: await scanHostKey(host, port),
      from: from || (await outgoingAddress(host, port)),
      sudo: false,
      home: '',
    }
    Object.assign(
      target,
      await probe(target).catch((error: Error) => {
        throw new SetupError(
          error.message.startsWith('Could not run')
            ? `${error.message}. Add this line to that account's authorized_keys, then try again: ${authorizedLine(target)}`
            : error.message,
        )
      }),
    )
    if (sftp) target.sftp = sftp
    await env.saveResource(alias, { kind: 'ssh', ...target })
    env.audit('ssh_target_added', { target: alias, host, port, account, sudo: target.sudo, sftp: target.sftp ?? null })
  }
  async function setFrom(form: Record<string, unknown>) {
    const input = z.object({ alias: idSchema, from: sshConfigSchema.shape.from }).parse(form)
    const target = getTarget(input.alias)
    if (!target) throw new SetupError('Unknown target')
    await env.saveResource(input.alias, { ...target, kind: 'ssh', from: input.from })
  }
  async function deleteTarget(alias: string) {
    if (!getTarget(alias)) throw new SetupError('Unknown target')
    for (const [name, share] of Object.entries(shares())) if (share.target === alias) await env.deleteResource(name)
    await env.deleteResource(alias)
    env.audit('ssh_target_removed', { target: alias })
  }
  async function saveShare(form: Record<string, unknown>) {
    const { name, ...share } = folderConfigSchema.extend({ name: idSchema }).parse(form)
    const target = getTarget(share.target)
    if (!target) throw new SetupError(`There is no target ${share.target}`)
    await onTarget(target, `test -d ${sh(share.path)}`).catch(() => {
      throw new SetupError(`${share.path} is not a directory on ${share.target} for ${target.account}`)
    })
    await env.saveResource(name, { kind: 'folder', ...share })
    env.audit('ssh_share_saved', { share: name, target: share.target, path: share.path })
  }
  async function deleteShare(name: string) {
    if (!getShare(name)) throw new SetupError('Unknown share')
    await env.deleteResource(name)
    env.audit('ssh_share_removed', { share: name })
  }

  // --- What an item means for an agent ---
  const overSsh = (grant: Approval) => {
    if (grant.kind === 'ssh') return Boolean(getTarget(grant.grant.resource))
    if (grant.kind === 'folder') {
      const share = getShare(grant.grant.resource)
      return Boolean(share && getTarget(share.target)?.sftp)
    }
    return false
  }
  const sshGrants = (agentId?: string) =>
    env.grants().filter((grant) => overSsh(grant) && (agentId === undefined || grant.subject === agentId))
  const setup = (note?: string): SshSetup => ({
    port: env.port,
    publicKey: speakerKey?.public || undefined,
    note,
    targets: Object.fromEntries(
      Object.entries(targets()).map(([alias, target]) => [
        alias,
        { ...target, line: authorizedLine(target), fingerprint: fingerprint(target.hostKey) },
      ]),
    ),
    shares: shares(),
  })

  function commands(agentId: string, host: string) {
    if (jump.state === 'off') return []
    const known = `[${host}]:${env.port} ${jump.hostKey}`
    const options =
      '-o IdentitiesOnly=yes -o BatchMode=yes -o UserKnownHostsFile=<known_hosts> -o StrictHostKeyChecking=yes'
    const knownHosts = { line: known, save: `printf '%s\\n' '${known}' > <known_hosts>` }
    const at = `${login}@${host.includes(':') ? `[${host}]` : host}`
    const port = `-P ${env.port} -i <key> ${options}`
    return sshGrants(agentId).map((approval) => {
      const name = approval.grant.resource
      return {
        item: approval.item,
        grant: approval.grant,
        expiresAt: approval.expiresAt,
        knownHosts,
        commands:
          approval.kind === 'ssh'
            ? [
                `ssh -p ${env.port} -i <key> ${options} ${login}@${host} ${name} '<command>'`,
                `scp ${port} <file> ${at}:${name}/<absolute path on ${name}>`,
                `sftp ${port} ${at}:${name}/<absolute path on ${name}>`,
              ]
            : [
                `sshfs -p ${env.port} -o IdentityFile=<key> ${options} ${at}:${name} <mountpoint>`,
                `scp ${port} <file> ${at}:${name}/<path>`,
                `sftp ${port} ${at}:${name}/<path>`,
              ],
      }
    })
  }

  // --- Session lifecycle ---
  function createSession(agent: string, source: string, close: (why?: string) => void): ActiveSession {
    const session: ActiveSession = {
      id: randomBytes(8).toString('hex'),
      state: 'connecting',
      agent,
      source,
      started: Date.now(),
      what: 'connecting',
      fields: {},
      close,
    }
    sessions.set(session.id, session)
    return session
  }
  function beginSession(session: ActiveSession, grant: Approval, what: string, fields: Record<string, unknown>) {
    Object.assign(session, {
      state: transition('session', sessionTable, session.state, 'begin'),
      grant: grant.id,
      what,
      fields,
    })
    env.audit('ssh_session', {
      session: session.id,
      agent: session.agent,
      grant: grant.id,
      fingerprint: fingerprint(env.agent(session.agent)?.sshKey ?? ''),
      source: session.source,
      ...fields,
    })
  }
  function closeSession(session: ActiveSession) {
    if (!sessions.delete(session.id)) return
    const was = session.state
    session.state = transition('session', sessionTable, was, 'close')
    if (was === 'open')
      env.audit('ssh_session_end', {
        session: session.id,
        agent: session.agent,
        ...session.fields,
        code: session.code ?? null,
        why: session.why ?? (session.code === undefined ? 'disconnected' : 'finished'),
        ms: Date.now() - session.started,
      })
  }
  const end = (session: ActiveSession, why: string) => {
    session.why ??= why
    session.close(why)
    closeSession(session)
  }

  // --- Inbound ssh2 jump server ---
  function onConnection(conn: Connection, info: { ip: string }) {
    const source = info.ip.replace(/^::ffff:/, '')
    let agentId: string | undefined
    connections.add(conn)
    conn.on('close', () => connections.delete(conn))
    conn.on('error', () => undefined)
    conn.on('authentication', (ctx) => {
      if (ctx.method !== 'publickey' || ctx.username !== login) return ctx.reject(['publickey'])
      for (const id of new Set(sshGrants().map((g) => g.subject))) {
        const agent = env.agent(id)
        if (!agent?.sshKey || agent.source !== source) continue
        const key = utils.parseKey(agent.sshKey)
        if (key instanceof Error || ctx.key.algo !== key.type) continue
        const pub = key.getPublicSSH()
        if (ctx.key.data.length !== pub.length || !timingSafeEqual(ctx.key.data, pub)) continue
        if (!ctx.signature) return ctx.accept()
        if (ctx.blob && key.verify(ctx.blob, ctx.signature, ctx.hashAlgo)) return ((agentId = id), ctx.accept())
      }
      ctx.reject(['publickey'])
    })

    conn.on('ready', () => {
      conn.on('session', (accept, reject) => {
        if (!agentId || !sshGrants(agentId).length) return reject()
        const who = agentId
        const sess = accept()
        const refuse = (ch: ServerChannel, message: string, fields: Record<string, unknown> = {}) => {
          env.audit('ssh_refused', { agent: who, source, why: message, ...fields })
          ch.stderr.write(`${say('ssh_refusal', { message })}\n`)
          ch.exit(1)
          ch.close()
        }
        for (const ev of ['pty', 'x11', 'auth-agent'] as const) sess.on(ev, (_a: unknown, r: () => void) => r())
        sess.on('shell', (acceptShell) => refuse(acceptShell(), say('ssh_usage')))
        sess.on('exec', (acceptExec, _r, { command }) => {
          const ch = acceptExec()
          const grants = sshGrants(who)
          if (!grants.length) return refuse(ch, say('ssh_no_grant'))
          const word = /^\S*/.exec(command)?.[0] ?? ''
          const rest = command.slice(word.length).replace(/^\s+/, '')
          if (word === 'rsync' || word === 'scp')
            return refuse(ch, word === 'scp' ? say('ssh_no_scp') : say('ssh_no_rsync'), { command })
          if (!word) return refuse(ch, say('ssh_usage'))
          const matching = grants.filter(
            (g) => g.kind === 'ssh' && g.grant.resource === word && g.grant.action === 'run',
          )
          const target = getTarget(word)
          if (!matching.length || !target)
            return refuse(
              ch,
              grants.some((g) => g.kind === 'folder' && g.grant.resource === word)
                ? say('ssh_folder_only')
                : say('ssh_no_grant_for', { word }),
              { command },
            )
          if (!rest) return refuse(ch, say('ssh_no_interactive'), { target: word })
          const policyTokens = target.allowedArgv ? matchArgv(rest, target.allowedArgv) : undefined
          if (target.allowedArgv && !policyTokens)
            return refuse(ch, say('ssh_argv_denied'), { target: word, command: rest })
          let grant: Approval | undefined
          let tokens = policyTokens ?? undefined
          for (const g of matching) {
            if (!Array.isArray(g.grant.params.argv)) {
              grant = g
              break
            }
            const matched = matchArgv(rest, [g.grant.params.argv])
            if (matched) {
              grant = g
              tokens = matched
              break
            }
          }
          if (!grant) return refuse(ch, say('ssh_argv_denied'), { target: word, command: rest })
          const remoteCmd = tokens ? quote(tokens) : rest
          let targetClient: Client | undefined
          const active = createSession(who, source, (why) => {
            if (why) ch.stderr.write(`${say('ssh_ended', { why })}\n`)
            targetClient?.destroy()
            ch.destroy()
            conn.end()
          })
          beginSession(active, grant, `${word}: ${remoteCmd}`, { target: word, command: remoteCmd })
          ch.on('close', () => (targetClient?.end(), closeSession(active)))
          connectTarget(target)
            .then((client) => {
              if (active.state === 'closed') return client.destroy()
              targetClient = client
              client.exec(remoteCmd, (err, remote) => {
                if (err) return (ch.stderr.write(`${say('ssh_error', { why: err.message })}\n`), ch.exit(1), ch.close())
                ch.pipe(remote)
                remote.pipe(ch)
                remote.stderr.pipe(ch.stderr)
                remote.on('exit', (code: number | null) => ch.exit((active.code = code ?? 255)))
                remote.on('close', () => (ch.close(), client.end()))
              })
            })
            .catch(
              (err: Error) => (ch.stderr.write(`${say('ssh_error', { why: err.message })}\n`), ch.exit(1), ch.close()),
            )
        })
        sess.on('sftp', (acceptSftp) => handleSftp(who, source, conn, acceptSftp()))
      })
    })
  }

  // --- Filtering SFTP server over ssh2's SFTPWrapper ---
  function handleSftp(agent: string, source: string, conn: Connection, sftp: SFTPWrapper) {
    type Mounted = {
      name: string
      readOnly: boolean
      absolute: boolean
      root: string
      subpath?: string
      exclude: readonly string[]
      remote: SFTPWrapper
    }
    const dirs = new Map<string, string>()
    let targetClient: Client | undefined
    let mounted: Mounted | undefined
    let mounting: Promise<Mounted | string> | undefined
    const active = createSession(agent, source, () => (targetClient?.destroy(), sftp.destroy(), conn.end()))
    sftp.on('end', () => ((active.code ??= 0), targetClient?.end(), sftp.end()))
    sftp.on('close', () => (targetClient?.end(), closeSession(active)))

    const replyErr = (id: number, err: Error & { code?: number }) =>
      sftp.status(id, typeof err.code === 'number' ? err.code : STATUS_CODE.FAILURE, err.message)
    const refuse = (id: number, message: string, code: number = STATUS_CODE.PERMISSION_DENIED) => {
      env.audit('ssh_refused', { session: active.id, agent, ...active.fields, why: message })
      sftp.status(id, code, message)
      return undefined
    }
    const virtual = (m: Mounted, p: string) => {
      if (m.absolute) return `/${m.name}${p === '/' ? '' : p}`
      const prefix = m.root.endsWith('/') ? m.root : `${m.root}/`
      return p === m.root ? `/${m.name}` : p.startsWith(prefix) ? `/${m.name}/${p.slice(prefix.length)}` : undefined
    }
    const remoteRealpath = (remote: SFTPWrapper, p: string) =>
      new Promise<string>((done, fail) => remote.realpath(p, (err, abs) => (err ? fail(err) : done(abs))))
    const excluded = (m: Mounted, rel: string) =>
      isExcluded(rel, m.exclude) || (m.subpath ? isExcluded(posix.join(m.subpath, rel), m.exclude) : false)
    const excludedAncestor = (m: Mounted, rel: string) =>
      isExcludeAncestor(rel, m.exclude) ||
      (m.subpath ? isExcludeAncestor(posix.join(m.subpath, rel), m.exclude) : false)

    async function mount(name: string): Promise<Mounted | string> {
      const grants = sshGrants(agent)
      const folder =
        grants.find((g) => g.kind === 'folder' && g.grant.resource === name && g.grant.action === 'write') ??
        grants.find((g) => g.kind === 'folder' && g.grant.resource === name && g.grant.action === 'read')
      const share = folder && getShare(name)
      const sshGrant = grants.find(
        (g) =>
          g.kind === 'ssh' &&
          g.grant.resource === name &&
          g.grant.action === 'run' &&
          !Array.isArray(g.grant.params.argv) &&
          !getTarget(name)?.allowedArgv?.length,
      )
      const alias = share ? share.target : sshGrant ? name : undefined
      const target = alias === undefined ? undefined : getTarget(alias)
      if (alias === undefined || !target) return say('sftp_no_grant', { name })
      if (!target.sftp) return say('no_sftp', { alias })
      const readOnly = share ? folder.grant.action !== 'write' : false
      const subpath = share && typeof folder.grant.params.subpath === 'string' ? folder.grant.params.subpath : undefined
      const shareRoot = share ? (subpath ? posix.join(share.path, subpath) : share.path) : undefined
      const exclude = share
        ? [
            ...new Set([
              ...(share.exclude ?? defaultFolderExclude),
              ...(Array.isArray(folder.grant.params.exclude) ? folder.grant.params.exclude : []),
            ]),
          ]
        : []
      if (subpath && isExcluded(subpath, exclude)) return say('sftp_excluded')
      const serverCmd = shareRoot ? `${target.sftp} -d ${sh(shareRoot)}${readOnly ? ' -R' : ''}` : target.sftp
      targetClient = await connectTarget(target)
      if (active.state === 'closed') return (targetClient.destroy(), say('sftp_ended'))
      const remote = await openSftpOnExec(targetClient, serverCmd)
      let root = '/'
      if (share) {
        try {
          root = await remoteRealpath(remote, '.')
          const expected = await remoteRealpath(remote, shareRoot!)
          const base = subpath ? await remoteRealpath(remote, share.path) : expected
          const basePrefix = base.endsWith('/') ? base : `${base}/`
          if (root !== expected || (subpath && !root.startsWith(basePrefix)))
            return (targetClient.destroy(), say('sftp_outside'))
        } catch {
          return (targetClient.destroy(), say('sftp_outside'))
        }
      }
      beginSession(
        active,
        (share ? folder : sshGrant) as Approval,
        `sftp ${name}`,
        share ? { share: name, target: alias, readOnly } : { target: alias },
      )
      remote.on('close', () => sftp.end())
      return (mounted = { name, readOnly, absolute: !share, root, subpath, exclude, remote })
    }

    type PathOp = { name: string; write: boolean; follow: boolean; rootOk?: boolean }
    async function checkPaths(
      id: number,
      rawPaths: string[],
      op: PathOp,
    ): Promise<{ m: Mounted; targets: string[]; resolvedRels: string[] } | undefined> {
      const comps = rawPaths.map(pathParts)
      if (comps.some((c) => !c.length))
        return op.name === 'realpath'
          ? (sftp.name(id, [{ filename: '/', longname: '/', attrs: emptyAttrs }]), undefined)
          : refuse(id, say('sftp_name_share'))
      const m =
        mounted ??
        (await (mounting ??= mount(comps[0][0]).catch((err) => ((mounting = undefined), Promise.reject(err)))))
      if (typeof m === 'string') return ((mounting = undefined), refuse(id, m))
      if (comps.some((c) => c[0] !== m.name)) return refuse(id, say('sftp_one_share', m))
      if (op.write && m.readOnly) return refuse(id, say('sftp_read_only'))
      const rests = comps.map((c) => c.slice(1))
      const onTargetPath = (rest: string[]) => (m.absolute ? `/${rest.join('/')}` : rest.join('/') || '.')
      if (!m.absolute && !op.rootOk && rests.some((r) => !r.length)) return refuse(id, say('sftp_share_itself'))
      const resolvedRels: string[] = []
      if (!m.absolute) {
        const prefix = m.root.endsWith('/') ? m.root : `${m.root}/`
        const isRename = op.name === 'rename'
        for (const rest of rests) {
          const rawRel = rest.join('/')
          if (rest.length && (excluded(m, rawRel) || (isRename && excludedAncestor(m, rawRel))))
            return refuse(id, say('sftp_excluded'))
          const check = rest.length ? onTargetPath(op.follow ? rest : rest.slice(0, -1)) : '.'
          let resolved: string
          try {
            resolved = await remoteRealpath(m.remote, check)
          } catch (err) {
            return (replyErr(id, err as Error & { code?: number }), undefined)
          }
          if (!(resolved === m.root || resolved.startsWith(prefix))) return refuse(id, say('sftp_outside'))
          const resolvedBase = resolved === m.root ? '' : resolved.slice(prefix.length)
          const resolvedRel = !rest.length
            ? ''
            : op.follow
              ? resolvedBase
              : posix.join(resolvedBase, rest[rest.length - 1])
          if (resolvedRel && (excluded(m, resolvedRel) || (isRename && excludedAncestor(m, resolvedRel))))
            return refuse(id, say('sftp_excluded'))
          resolvedRels.push(resolvedRel)
        }
      }
      env.audit('ssh_file', {
        session: active.id,
        agent,
        ...active.fields,
        grant: active.grant,
        op: op.name,
        path: comps.map((c) => `/${c.join('/')}`).join(' -> '),
      })
      return { m, targets: rests.map(onTargetPath), resolvedRels }
    }

    const withPath = (
      id: number,
      paths: string[],
      op: PathOp,
      fn: (m: Mounted, targets: string[], resolvedRels: string[]) => void,
    ) =>
      void checkPaths(id, paths, op)
        .then((res) => res && fn(res.m, res.targets, res.resolvedRels))
        .catch((err: Error) => replyErr(id, err))
    const withHandle = (id: number, write: boolean, fn: (m: Mounted) => void) =>
      !mounted
        ? refuse(id, say('sftp_name_share'), STATUS_CODE.FAILURE)
        : write && mounted.readOnly
          ? refuse(id, say('sftp_read_only'))
          : fn(mounted)
    const statusCb = (id: number) => (err?: Error | null) => (err ? replyErr(id, err) : sftp.status(id, STATUS_CODE.OK))
    const attrsCb = (id: number) => (err: Error | undefined, stats: Attributes) =>
      err ? replyErr(id, err) : sftp.attrs(id, stats)
    const handleCb = (id: number) => (err: Error | undefined, handle: Buffer) =>
      err ? replyErr(id, err) : sftp.handle(id, handle)

    for (const [ev, msg] of [
      ['SYMLINK', () => say('sftp_no_symlink')],
      ['EXTENDED', (ext: unknown) => say('sftp_no_extension', { ext: String(ext) })],
    ] as const)
      sftp.on(ev, (id: number, arg: unknown) => refuse(id, msg(arg), STATUS_CODE.OP_UNSUPPORTED))

    type PathHandler = Omit<PathOp, 'name'> & {
      two?: boolean
      fn: (id: number, m: Mounted, t: string[], a: unknown, resolvedRels: string[]) => void
    }
    const pathOps: Record<string, PathHandler> = {
      STAT: { write: false, follow: true, rootOk: true, fn: (id, m, [t]) => m.remote.stat(t, attrsCb(id)) },
      LSTAT: { write: false, follow: false, rootOk: true, fn: (id, m, [t]) => m.remote.lstat(t, attrsCb(id)) },
      OPENDIR: {
        write: false,
        follow: true,
        rootOk: true,
        fn: (id, m, [t], _a, [rel]) =>
          m.remote.opendir(t, (err, h) =>
            err ? replyErr(id, err) : (dirs.set(h.toString('hex'), rel || '.'), sftp.handle(id, h)),
          ),
      },
      SETSTAT: { write: true, follow: true, fn: (id, m, [t], a) => m.remote.setstat(t, a as Attributes, statusCb(id)) },
      REMOVE: { write: true, follow: false, fn: (id, m, [t]) => m.remote.unlink(t, statusCb(id)) },
      MKDIR: { write: true, follow: false, fn: (id, m, [t], a) => m.remote.mkdir(t, a as Attributes, statusCb(id)) },
      RMDIR: { write: true, follow: false, fn: (id, m, [t]) => m.remote.rmdir(t, statusCb(id)) },
      RENAME: {
        write: true,
        follow: false,
        two: true,
        fn: (id, m, [x, y]) => {
          // SFTPv3 RENAME refuses to overwrite an existing file on OpenSSH sftp-server, breaking atomic saves; prefer posix-rename@openssh.com when supported.
          try {
            m.remote.ext_openssh_rename(x, y, statusCb(id))
          } catch {
            m.remote.rename(x, y, statusCb(id))
          }
        },
      },
    }
    for (const [ev, op] of Object.entries(pathOps))
      sftp.on(ev, (id: number, a: string, b: unknown) =>
        withPath(id, op.two ? [a, b as string] : [a], { name: ev.toLowerCase(), ...op }, (m, t, resolvedRels) =>
          op.fn(id, m, t, b, resolvedRels),
        ),
      )

    const handleOps: [string, boolean, (id: number, m: Mounted, h: Buffer, a: unknown, b: unknown) => void][] = [
      ['CLOSE', false, (id, m, h) => (dirs.delete(h.toString('hex')), m.remote.close(h, statusCb(id)))],
      ['FSTAT', false, (id, m, h) => m.remote.fstat(h, attrsCb(id))],
      ['FSETSTAT', true, (id, m, h, attrs) => m.remote.fsetstat(h, attrs as Attributes, statusCb(id))],
      [
        'READDIR',
        false,
        (id, m, h) =>
          m.remote.readdir(h, (e, list) => {
            if (e) return replyErr(id, e)
            const dir = dirs.get(h.toString('hex'))
            sftp.name(
              id,
              !m.absolute && dir !== undefined && m.exclude.length
                ? list.filter(
                    (x) =>
                      x.filename === '.' ||
                      x.filename === '..' ||
                      !excluded(m, dir === '.' ? x.filename : `${dir}/${x.filename}`),
                  )
                : list,
            )
          }),
      ],
      [
        'WRITE',
        true,
        (id, m, h, off, d) => m.remote.write(h, d as Buffer, 0, (d as Buffer).length, off as number, statusCb(id)),
      ],
    ]
    for (const [ev, write, fn] of handleOps)
      sftp.on(ev, (id: number, h: Buffer, a: unknown, b: unknown) => withHandle(id, write, (m) => fn(id, m, h, a, b)))

    sftp.on('REALPATH', (id, p) =>
      withPath(id, [p], { name: 'realpath', write: false, follow: true, rootOk: true }, (m, [t]) =>
        m.remote.realpath(t, (err, abs) => {
          if (err) return replyErr(id, err)
          const shown = virtual(m, abs)
          return shown === undefined
            ? refuse(id, say('sftp_outside'))
            : sftp.name(id, [{ filename: shown, longname: shown, attrs: emptyAttrs }])
        }),
      ),
    )
    sftp.on('OPEN', (id, p, flags, attrs) => {
      const write = (flags & ~OPEN_MODE.READ) !== 0
      withPath(id, [p], { name: write ? 'open (write)' : 'open', write, follow: true, rootOk: true }, (m, [t]) =>
        m.remote.open(t, flags, attrs, handleCb(id)),
      )
    })
    sftp.on('READLINK', (id, p) =>
      withPath(id, [p], { name: 'readlink', write: false, follow: false, rootOk: true }, (m, [t]) =>
        m.remote.readlink(t, (err, link) => {
          if (err) return replyErr(id, err)
          const shown = virtual(m, link) ?? link
          sftp.name(id, [{ filename: shown, longname: shown, attrs: emptyAttrs }])
        }),
      ),
    )
    // A read answers at most 256 KiB (OpenSSH's own ceiling; clients ask for 32 to 64 KiB and cope with short reads).
    sftp.on('READ', (id, h, off, asked) =>
      withHandle(id, false, (m) => {
        const len = Math.min(asked, 256 * 1024)
        m.remote.read(h, Buffer.allocUnsafe(len), 0, len, off, (err, n, buf) =>
          err ? replyErr(id, err) : n === 0 ? sftp.status(id, STATUS_CODE.EOF) : sftp.data(id, buf.subarray(0, n)),
        )
      }),
    )
  }

  // --- Start/stop jump server in line with grants ---
  async function startJump() {
    if (jump.state === 'on') return
    const hostKeys = utils.generateKeyPairSync('ed25519')
    const hostKey = hostKeys.public.trim().split(/\s+/).slice(0, 2).join(' ')
    const server = new SshServer({ hostKeys: [hostKeys.private], keepaliveInterval: 30_000 }, onConnection)
    server.listen(env.port, env.host)
    await once(server, 'listening')
    jump = { state: 'on', server, hostKey }
    env.audit('ssh_jump_started', { port: env.port })
  }
  async function stopJump() {
    if (jump.state === 'off') return
    const { server } = jump
    jump = { state: 'off' }
    for (const conn of connections) conn.end()
    await new Promise<void>((done) => server.close(() => done()))
    env.audit('ssh_jump_stopped', {})
  }

  let chain: Promise<unknown> = Promise.resolve()
  const sync = () => {
    chain = chain
      .catch(() => undefined)
      .then(apply)
      .catch((error: Error) => {
        env.audit('ssh_sync_failed', { error: error.message })
        throw error
      })
    return chain
  }
  async function apply() {
    if (!speakerKey) return
    const live = sshGrants()
    for (const session of [...sessions.values()])
      if (!live.some((grant) => grant.subject === session.agent && (!session.grant || grant.id === session.grant)))
        end(session, say('why_grant_ended'))
    clearTimeout(timer)
    if (!live.length) return stopJump()
    await startJump()
    const next = Math.min(...live.map((grant) => (grant.expiresAt === null ? Infinity : Date.parse(grant.expiresAt))))
    if (next !== Infinity) timer = setTimeout(env.expire, Math.max(next - Date.now(), 0) + 100).unref()
  }

  // --- Admin routes (Setup forms and End) ---
  function routes(admin: Hono, fields: (c: Context) => Promise<Record<string, unknown>>, changed: () => void) {
    const posts: [string, string | undefined, (form: Record<string, unknown>) => unknown][] = [
      ['/ssh/targets/add', 'services', addTarget],
      ['/ssh/targets/from', 'services', setFrom],
      ['/ssh/targets/check', 'services', recheck],
      ['/ssh/targets/delete', 'services', (form) => deleteTarget(String(form.alias))],
      ['/ssh/shares/save', 'services', saveShare],
      ['/ssh/shares/delete', 'services', (form) => deleteShare(String(form.name))],
      [
        '/ssh/sessions/end',
        undefined,
        (form) => {
          const session = sessions.get(String(form.id))
          if (session) end(session, say('why_owner_ended'))
        },
      ],
    ]
    for (const [path, section, fn] of posts)
      admin.post(path, async (c) => {
        const note = await fn(await fields(c))
        if (section) changed()
        return c.redirect(
          section
            ? `/admin?section=${section}${typeof note === 'string' ? `&sshNote=${encodeURIComponent(note)}` : ''}`
            : '/admin',
          303,
        )
      })
  }

  return {
    start,
    sync,
    setup,
    commands,
    routes,
    addTarget,
    setFrom,
    recheck,
    deleteTarget,
    saveShare,
    deleteShare,
    sessions: () =>
      [...sessions.values()]
        .filter((session) => session.state === 'open')
        .map(({ id, agent, what, started }) => ({ id, agent, what, started })),
    async stop() {
      clearTimeout(timer)
      for (const session of [...sessions.values()]) end(session, say('why_stopped'))
      await stopJump()
      speakerKey = undefined
    },
  }
}
