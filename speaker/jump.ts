// SSH and folders: targets and shares (from unified resources) and an in-process ssh2 jump server. Speaker listens on
// SSH_PORT only while an SSH or over-SSH folder grant is active, authenticates agents by public key and source address,
// and relays allowed exec and SFTP operations to targets with speaker's key held only in memory.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { createSocket } from 'node:dgram'
import { once } from 'node:events'
import { writeFileSync } from 'node:fs'
import { userInfo } from 'node:os'
import type { Context, Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { newSshKey } from './sshkey.ts'
import ssh2, { type Client, type Connection, type Server, type ServerChannel, type SFTPWrapper } from 'ssh2'
import { type ParseEntry, parse, quote } from 'shell-quote'
import { z } from 'zod'
import { idSchema } from './grants.ts'
import { type FolderConfig, folderConfigSchema, type SshConfig, sshConfigSchema } from './kinds/jump.ts'
import type { Approval } from './engine.ts'
import type { Feature } from './features.ts'
import { sessionTable, transition } from './lifecycle.ts'
import { say } from './messages.ts'
import { handleSftpRelay, type RelaySession, type SftpScope } from './sftp-relay.ts'

const { Client: SshClient, Server: SshServer, utils } = ssh2

export type Target = SshConfig
export type Share = FolderConfig

// A refusal the owner reads on Setup: app.onError (server.ts) redirects an admin POST's 400 back there.
class SetupError extends HTTPException {
  constructor(message: string) {
    super(400, { message })
  }
}
export const fingerprint = (key: string) =>
  `SHA256:${createHash('sha256')
    .update(Buffer.from(key.split(/\s+/)[1], 'base64'))
    .digest('base64')
    .replace(/=+$/, '')}`
function matchArgv(cmd: string, patterns: readonly (readonly string[])[]): string[] | null {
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
type ActiveSession = RelaySession

export type SshSetup = {
  port?: number
  publicKey?: string
  note?: string
  targets: Record<string, Target & { line: string; fingerprint: string }>
  shares: Record<string, Share>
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
    // The local-shared-folder plugin's sshd trusts exactly this key, from this machine only.
    const file = process.env.SPEAKER_PUBLIC_KEY_FILE
    if (file) writeFileSync(file, `from="127.0.0.1",restrict ${key.public}\n`)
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
  async function checkLogin(target: Target, adding = false) {
    try {
      const client = await connectTarget(target)
      client.end()
    } catch (error) {
      const hint = adding ? ` Add this line to the account's authorized_keys: ${authorizedLine(target)}` : ''
      throw new SetupError(
        `SSH check failed for ${target.account}@${target.host}:${target.port}: ${(error as Error).message}.${hint}`,
      )
    }
  }
  async function recheck(form: Record<string, unknown>) {
    const { alias } = z.object({ alias: idSchema }).parse(form)
    const target = getTarget(alias)
    if (!target) throw new SetupError('Unknown target')
    await checkLogin(target)
    return `${alias}: host key matches and credentials work`
  }
  async function addTarget(form: Record<string, unknown>) {
    const { alias, host, port, account, from, confirmRoot } = z
      .object({
        alias: idSchema,
        host: sshConfigSchema.shape.host,
        port: z.coerce.number().pipe(sshConfigSchema.shape.port.unwrap()),
        account: sshConfigSchema.shape.account,
        from: z.string().trim().optional(),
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
    }
    await checkLogin(target, true)
    await env.saveResource(alias, { kind: 'ssh', ...target })
    env.audit('ssh_target_added', { target: alias, host, port, account })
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
    if (!getTarget(share.target)) throw new SetupError(`There is no target ${share.target}`)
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
      return Boolean(share && getTarget(share.target))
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
        item: approval.key,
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

  function authorizeSftp(agent: string, name: string): SftpScope | undefined {
    const grants = sshGrants(agent)
    const folders = grants.filter((g) => g.kind === 'folder' && g.grant.resource === name)
    const folder = folders.find((g) => g.grant.action === 'write') ?? folders.find((g) => g.grant.action === 'read')
    const share = folder && getShare(name)
    const alias = share?.target ?? name
    const target = getTarget(alias)
    if (!target) return undefined
    if (folder && share) return { grant: folder, alias, target, share }
    if (target.allowedArgv?.length) return undefined
    const grant = grants.find(
      (g) =>
        g.kind === 'ssh' &&
        g.grant.resource === name &&
        g.grant.action === 'run' &&
        !Array.isArray(g.grant.params.argv),
    )
    return grant ? { grant, alias, target } : undefined
  }

  const handleSftp = (agent: string, source: string, conn: Connection, sftp: SFTPWrapper) =>
    handleSftpRelay(
      {
        audit: env.audit,
        createSession,
        closeSession,
        authorize: (name) => authorizeSftp(agent, name),
        connectTarget,
        beginSession,
      },
      agent,
      source,
      conn,
      sftp,
    )

  // --- Start/stop jump server in line with grants ---
  async function startJump() {
    if (jump.state === 'on') return
    const hostKeys = newSshKey()
    const hostKey = hostKeys.public.trim().split(/\s+/).slice(0, 2).join(' ')
    const server = new SshServer({ hostKeys: [hostKeys.private], keepaliveInterval: 30_000 }, onConnection)
    const listening = once(server, 'listening')
    server.listen(env.port, env.host)
    await listening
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

  let chain: Promise<void> = Promise.resolve()
  const schedule = (task: () => Promise<void>) => {
    chain = chain
      .catch(() => undefined)
      .then(task)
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
    const posts: [string, boolean, (form: Record<string, unknown>) => unknown][] = [
      ['/ssh/targets/add', true, addTarget],
      ['/ssh/targets/from', true, setFrom],
      ['/ssh/targets/check', true, recheck],
      ['/ssh/targets/delete', true, (form) => deleteTarget(String(form.alias))],
      ['/ssh/shares/save', true, saveShare],
      ['/ssh/shares/delete', true, (form) => deleteShare(String(form.name))],
      [
        '/ssh/sessions/end',
        false,
        (form) => {
          const session = sessions.get(String(form.id))
          if (session) end(session, say('why_owner_ended'))
        },
      ],
    ]
    for (const [path, setup, fn] of posts)
      admin.post(path, async (c) => {
        const note = await fn(await fields(c))
        if (setup) changed()
        return c.redirect(
          setup
            ? `/admin/setup${typeof note === 'string' ? `?sshNote=${encodeURIComponent(note)}` : ''}#setup-resources`
            : '/admin',
          303,
        )
      })
  }

  const sync = () => void schedule(apply).catch(() => undefined)
  const ours = (approval: Approval) => approval.kind === 'ssh' || approval.kind === 'folder'
  async function stop() {
    clearTimeout(timer)
    for (const session of [...sessions.values()]) end(session, say('why_stopped'))
    await stopJump()
    speakerKey = undefined
  }
  const hooks: Feature['hooks'] = {
    unlocked: (vault) => start(vault.ssh),
    'grant:prepare': (approval) => (ours(approval) ? schedule(startJump) : undefined),
    'grant:changed': (approval) => {
      if (ours(approval)) sync()
    },
    stop,
  }

  return {
    hooks,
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
    stop,
  }
}
