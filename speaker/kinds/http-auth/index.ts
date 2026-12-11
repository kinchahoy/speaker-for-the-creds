import { z } from 'zod'
import type { AuthDriver } from '../types.ts'
import { githubAppAuth } from './github-app.ts'
import { oauth2Auth } from './oauth2.ts'
import { basicAuth, bearerAuth, headerAuth, noneAuth, pathAuth } from './static.ts'

const drivers = [bearerAuth, basicAuth, headerAuth, pathAuth, oauth2Auth, githubAppAuth]

export const httpAuthSchema = z.discriminatedUnion('type', [noneAuth.schema, ...drivers.map((driver) => driver.schema)])
export type HttpAuthConfig = z.infer<typeof httpAuthSchema>

export const authDrivers: Record<string, AuthDriver> = Object.fromEntries(
  [noneAuth, ...drivers].map((driver) => [driver.type, driver as unknown as AuthDriver]),
)

export const driverOf = (auth: { type: string }): AuthDriver | undefined =>
  Object.hasOwn(authDrivers, auth.type) ? authDrivers[auth.type] : undefined
