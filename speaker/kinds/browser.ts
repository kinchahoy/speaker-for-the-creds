import { z } from 'zod'
import { coversAny, hostPatternSchema, urlSchema } from '../grants.ts'
import type { ResourceKind } from './types.ts'

export const browserConfigSchema = z
  .object({
    title: z.string().max(120).optional(),
    startUrl: urlSchema,
    domains: z.array(hostPatternSchema).min(1),
  })
  .refine((site) => coversAny(site.domains, new URL(site.startUrl).hostname), {
    message: 'The start URL must be on one of the domains',
    path: ['startUrl'],
  })

export type BrowserConfig = z.infer<typeof browserConfigSchema>

export const browserKind: ResourceKind<BrowserConfig> = {
  kind: 'browser',
  title: 'Logged-in browser',
  where: 'speaker',
  configSchema: browserConfigSchema,
  compile(id, cfg) {
    return {
      id,
      kind: 'browser',
      title: cfg.title ?? id,
      listed: true,
      where: 'speaker',
      actions: ['use'],
      params: {},
      admission: () => ({ to: 'ask' }),
      describe: () => ({
        summary: `${cfg.startUrl} (${cfg.domains.join(', ')})`,
        reach: cfg.domains,
        doors: ['live-browser-session'],
        risk: 'browser',
      }),
    }
  },
}
