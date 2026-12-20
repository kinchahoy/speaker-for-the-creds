// SFTP relay over ssh2's SFTPWrapper. The context keeps the relay explicit about the active grant and share.
import { posix } from 'node:path'
import ssh2, { type Attributes, type Client, type Connection, type SFTPWrapper, type Stats } from 'ssh2'
import { type Approval } from './engine.ts'
import { type SessionState } from './lifecycle.ts'
import { say } from './messages.ts'
import type { FolderConfig, SshConfig } from './kinds/jump.ts'
type Target = SshConfig

const { OPEN_MODE, STATUS_CODE } = ssh2.utils.sftp
const emptyAttrs: Attributes = { mode: 0, uid: 0, gid: 0, size: 0, atime: 0, mtime: 0 }
const pathParts = (p: string) => posix.normalize(`/${p}`).split('/').filter(Boolean)

function isExcluded(relPath: string, patterns: readonly string[]): boolean {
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

export type RelaySession = {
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
export type SftpScope = { grant: Approval; alias: string; target: Target; share?: FolderConfig }
type SftpRelayContext = {
  audit(event: string, fields: Record<string, unknown>): void
  createSession(agent: string, source: string, close: (why?: string) => void): RelaySession
  closeSession(session: RelaySession): void
  authorize(name: string): SftpScope | undefined
  connectTarget(target: Target): Promise<Client>
  beginSession(session: RelaySession, grant: Approval, what: string, fields: Record<string, unknown>): void
}

export function handleSftpRelay(
  ctx: SftpRelayContext,
  agent: string,
  source: string,
  conn: Connection,
  sftp: SFTPWrapper,
) {
  const { audit, createSession, closeSession, authorize, connectTarget, beginSession } = ctx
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

  // A reply to a request whose agent already hung up (say, an unmount while the target is still answering) would throw
  // "Not connected" from a callback and take speaker down; drop it instead.
  for (const m of ['status', 'handle', 'data', 'name', 'attrs'] as const) {
    const send = sftp[m].bind(sftp) as (...a: unknown[]) => boolean
    sftp[m] = ((...a: unknown[]) => {
      try {
        return send(...a)
      } catch (err) {
        if ((err as Error).message !== 'Not connected') throw err
        return false
      }
    }) as never
  }
  const replyErr = (id: number, err: Error & { code?: number }) =>
    sftp.status(id, typeof err.code === 'number' ? err.code : STATUS_CODE.FAILURE, err.message)
  const refuse = (id: number, message: string, code: number = STATUS_CODE.PERMISSION_DENIED) => {
    audit('ssh_refused', { session: active.id, agent, ...active.fields, why: message })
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
    isExcludeAncestor(rel, m.exclude) || (m.subpath ? isExcludeAncestor(posix.join(m.subpath, rel), m.exclude) : false)

  async function mount(name: string): Promise<Mounted | string> {
    const scope = authorize(name)
    if (!scope) return say('sftp_no_grant', { name })
    const { grant, alias, target, share } = scope
    const readOnly = share !== undefined && grant.grant.action !== 'write'
    const params = grant.grant.params
    const subpath = share && typeof params.subpath === 'string' ? params.subpath : undefined
    const shareRoot = share ? (subpath ? posix.join(share.path, subpath) : share.path) : undefined
    const exclude = share
      ? [...new Set([...share.exclude, ...(Array.isArray(params.exclude) ? params.exclude : [])])]
      : []
    if (subpath && isExcluded(subpath, exclude)) return say('sftp_excluded')
    const client = (targetClient = await connectTarget(target))
    if (active.state === 'closed') return (client.destroy(), say('sftp_ended'))
    let remote: SFTPWrapper
    try {
      remote = await new Promise<SFTPWrapper>((done, fail) =>
        client.sftp((err, channel) => (err ? fail(err) : done(channel))),
      )
    } catch (error) {
      client.destroy()
      return say('sftp_subsystem_failed', { alias, why: (error as Error).message })
    }
    let root = '/'
    if (share && shareRoot) {
      try {
        root = await remoteRealpath(remote, shareRoot)
        if (subpath) {
          const base = await remoteRealpath(remote, share.path)
          if (!root.startsWith(base.endsWith('/') ? base : `${base}/`)) return (client.destroy(), say('sftp_outside'))
        }
        const attrs = await new Promise<Stats>((done, fail) =>
          remote.stat(root, (err, stats) => (err ? fail(err) : done(stats))),
        )
        if (!attrs.isDirectory()) return (client.destroy(), say('sftp_outside'))
      } catch {
        return (client.destroy(), say('sftp_outside'))
      }
    }
    beginSession(active, grant, `sftp ${name}`, share ? { share: name, target: alias, readOnly } : { target: alias })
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
      mounted ?? (await (mounting ??= mount(comps[0][0]).catch((err) => ((mounting = undefined), Promise.reject(err)))))
    if (typeof m === 'string') return ((mounting = undefined), refuse(id, m))
    if (comps.some((c) => c[0] !== m.name)) return refuse(id, say('sftp_one_share', m))
    if (op.write && m.readOnly) return refuse(id, say('sftp_read_only'))
    const rests = comps.map((c) => c.slice(1))
    const onTargetPath = (rest: string[]) => posix.join(m.root, ...rest)
    if (!m.absolute && !op.rootOk && rests.some((r) => !r.length)) return refuse(id, say('sftp_share_itself'))
    const resolvedRels: string[] = []
    if (!m.absolute) {
      const prefix = m.root.endsWith('/') ? m.root : `${m.root}/`
      const isRename = op.name === 'rename'
      for (const rest of rests) {
        const rawRel = rest.join('/')
        if (rest.length && (excluded(m, rawRel) || (isRename && excludedAncestor(m, rawRel))))
          return refuse(id, say('sftp_excluded'))
        const check = onTargetPath(!rest.length || op.follow ? rest : rest.slice(0, -1))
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
    audit('ssh_file', {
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
