import { z } from 'zod'
import type { AuthDriver } from '../types.ts'
import { githubAppAuth } from './github-app.ts'
import { oauth2Auth } from './oauth2.ts'
import { basicAuth, bearerAuth, headerAuth, noneAuth, pathAuth } from './static.ts'

export const httpAuthSchema = z.discriminatedUnion('type', [
  noneAuth.schema,
  bearerAuth.schema,
  basicAuth.schema,
  headerAuth.schema,
  pathAuth.schema,
  oauth2Auth.schema,
  githubAppAuth.schema,
])

export type HttpAuthConfig = z.infer<typeof httpAuthSchema>

export const authDrivers: Record<string, AuthDriver> = {
  none: noneAuth as unknown as AuthDriver,
  bearer: bearerAuth as unknown as AuthDriver,
  basic: basicAuth as unknown as AuthDriver,
  header: headerAuth as unknown as AuthDriver,
  path: pathAuth as unknown as AuthDriver,
  oauth2: oauth2Auth as unknown as AuthDriver,
  github_app: githubAppAuth as unknown as AuthDriver,
}

export const driverOf = (auth: { type: string }): AuthDriver | undefined =>
  Object.hasOwn(authDrivers, auth.type) ? authDrivers[auth.type] : undefined
