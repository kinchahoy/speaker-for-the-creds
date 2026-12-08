import { browserKind } from './browser.ts'
import { extKind, hostKind, mcpKind, siteKind } from './host-kinds.ts'
import { httpKind } from './http.ts'
import { folderKind, sshKind } from './jump.ts'
import { secretKind } from './secret.ts'
import type { ResourceKind } from './types.ts'

const erase = <Cfg>(kind: ResourceKind<Cfg>): ResourceKind => kind as unknown as ResourceKind

export const builtinKinds: Record<string, ResourceKind> = {
  http: erase(httpKind),
  ssh: erase(sshKind),
  folder: erase(folderKind),
  browser: erase(browserKind),
  secret: erase(secretKind),
  site: erase(siteKind),
  ext: erase(extKind),
  mcp: erase(mcpKind),
  host: erase(hostKind),
}
