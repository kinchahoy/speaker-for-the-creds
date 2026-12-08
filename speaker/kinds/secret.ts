import { z } from 'zod'
import type { ResourceKind } from './types.ts'

export const secretConfigSchema = z.object({
  title: z.string().max(120).optional(),
  notes: z.string().max(20_000).optional(),
})

export type SecretConfig = z.infer<typeof secretConfigSchema>

export const secretKind: ResourceKind<SecretConfig> = {
  kind: 'secret',
  title: 'Released secret',
  where: 'speaker',
  configSchema: secretConfigSchema,
  secretsSchema: z.object({
    value: z
      .string()
      .min(1)
      .regex(/^[^\r\n]+$/, 'A secret value must be a single line'),
  }),
  compile(id, cfg) {
    return {
      id,
      kind: 'secret',
      title: cfg.title ?? id,
      listed: true,
      where: 'speaker',
      actions: ['read'],
      params: {},
      admission: (_action, env) =>
        env.secretsOf(id).value ? { to: 'ask' } : { to: 'unavailable', why: `${id} has no value configured` },
      describe: () => ({
        summary: `GET /_speaker/secrets/${id}`,
        reach: ['released'],
        doors: ['raw-secret-released'],
        risk: 'secret',
      }),
    }
  },
}
