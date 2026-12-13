import { z } from 'zod'
import { absPathSchema, globSchema, idSchema } from '../grants.ts'
import { say } from '../messages.ts'
import type { AgentInfo, Refusal, ResourceKind } from './types.ts'

export const sshConfigSchema = z.object({
  title: z.string().max(120).optional(),
  host: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9.:_-]*$/, 'Use a host name or IP address'),
  port: z.number().int().min(1).max(65535).default(22),
  account: z.string().regex(/^[a-z_][a-z0-9_.-]*\$?$/i, 'Use a plain login name'),
  hostKey: z.string().min(1),
  from: z.string().regex(/^[0-9A-Za-z.:/*?!_-]+(,[0-9A-Za-z.:/*?!_-]+)*$/, 'Use comma-separated addresses'),
  allowedArgv: z.array(z.array(z.string().min(1)).min(1)).optional(),
})

export const defaultFolderExclude = ['.env*', '.git/hooks/**', '.github/workflows/**', '.gitlab-ci.yml']

export const folderConfigSchema = z.object({
  title: z.string().max(120).optional(),
  target: idSchema,
  path: absPathSchema,
  exclude: z.array(globSchema).default(defaultFolderExclude),
})

export type SshConfig = z.infer<typeof sshConfigSchema>
export type FolderConfig = z.infer<typeof folderConfigSchema>

const requireSshKey = (agent: AgentInfo): Refusal | undefined =>
  agent.sshKey ? undefined : { message: say('need_ssh_key'), next: say('need_ssh_key_next') }

const sshTarget = (target: SshConfig) => `${target.account}@${target.host}:${target.port}`

export const sshKind: ResourceKind<SshConfig> = {
  kind: 'ssh',
  title: 'SSH target',
  blank: { kind: 'ssh', title: '', host: '', port: 22, account: '', hostKey: '', from: '' },
  where: 'speaker',
  configSchema: sshConfigSchema,
  compile(id, cfg) {
    const at = sshTarget(cfg)
    return {
      id,
      kind: 'ssh',
      title: cfg.title ?? id,
      listed: false,
      where: 'speaker',
      isPrivate: true,
      actions: ['run'],
      params: { argv: { type: 'argv', example: ['journalctl', '-u', 'caddy', '-n', '*'] } },
      admission: () => ({ to: 'ask' }),
      validateRequest: (_grant, agent) => requireSshKey(agent),
      describe() {
        return { summary: at, reach: [at], risk: 'SSH', tier: 'sensitive' }
      },
    }
  },
}

export const folderKind: ResourceKind<FolderConfig> = {
  kind: 'folder',
  title: 'Shared folder',
  blank: { kind: 'folder', title: '', target: '', path: '/srv/data' },
  where: 'both',
  configSchema: folderConfigSchema,
  compile(id, cfg, allResources) {
    const rawTarget = Object.hasOwn(allResources, cfg.target) ? allResources[cfg.target] : undefined
    if (!rawTarget || (rawTarget as { kind?: string }).kind !== 'ssh')
      throw new Error(`Folder "${id}" references unknown SSH target "${cfg.target}"`)
    const target = sshConfigSchema.parse(rawTarget)
    const at = sshTarget(target)
    return {
      id,
      kind: 'folder',
      title: cfg.title ?? id,
      listed: false,
      where: 'both',
      isPrivate: true,
      actions: ['read', 'write'],
      params: {
        subpath: { type: 'slug', prefix: true, example: 'src' },
        exclude: { type: 'set', mode: 'exclude' },
      },
      admission: () => ({ to: 'ask' }),
      validateRequest: (_grant, agent) => requireSshKey(agent),
      describe(grant) {
        const sub = typeof grant.params.subpath === 'string' ? `/${grant.params.subpath}` : ''
        return {
          summary: `${cfg.target}:${cfg.path}${sub}`,
          reach: [`${at}:${cfg.path}${sub}`],
          risk: grant.action === 'write' ? 'read/write' : undefined,
          readOnly: grant.action === 'read',
          tier: grant.action === 'write' ? 'notable' : 'routine',
        }
      },
      hostSnapshot: (approval) => ({
        share: id,
        writable: approval.grant.action === 'write',
        subpath: approval.grant.params.subpath,
      }),
    }
  },
}
