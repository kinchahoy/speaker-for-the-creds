import { browserKind } from './browser.ts'
import { extKind, hostKind, mcpKind, scheduleKind, siteKind } from './host-kinds.ts'
import { httpKind } from './http.ts'
import { folderKind, sshKind } from './jump.ts'
import { secretKind } from './secret.ts'
import type { ResourceKind } from './types.ts'

const erase = <Cfg>(kind: ResourceKind<Cfg>): ResourceKind => kind as unknown as ResourceKind

export const builtinKinds: Record<string, ResourceKind> = {
  http: erase(httpKind),
  secret: erase(secretKind),
  browser: erase(browserKind),
  folder: erase(folderKind),
  ssh: erase(sshKind),
  site: erase(siteKind),
  ext: erase(extKind),
  mcp: erase(mcpKind),
  host: erase(hostKind),
  schedule: erase(scheduleKind),
}
