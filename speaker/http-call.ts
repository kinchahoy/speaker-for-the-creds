import { parseJson } from './browser.ts'
import type { MatchResult } from './kinds/http.ts'
import type { Approval } from './kinds/types.ts'
import { say } from './messages.ts'

// Preserve repeated values for policy checks on both HTTP paths.
export function policyQuery(params: URLSearchParams) {
  const query: Record<string, string | string[]> = Object.create(null)
  for (const [key, value] of params) {
    const prev = query[key]
    if (Array.isArray(prev)) prev.push(value)
    else query[key] = prev === undefined ? value : [prev, value]
  }
  return query
}

export class PolicyBodyError extends Error {
  readonly status: 403 | 413
  constructor(status: 403 | 413, message: string) {
    super(message)
    this.status = status
  }
}

export async function readPolicyBody(
  chunks: AsyncIterable<Uint8Array>,
  encoding: unknown,
  length: unknown,
): Promise<{ bytes: Buffer; json: unknown }> {
  const limit = 1_048_576
  if (encoding) throw new PolicyBodyError(403, say('encoded_body'))
  if (Number(length) > limit) throw new PolicyBodyError(413, say('mcp_too_large'))
  const parts: Uint8Array[] = []
  let size = 0
  for await (const chunk of chunks) {
    size += chunk.length
    if (size > limit) throw new PolicyBodyError(413, say('mcp_too_large'))
    parts.push(chunk)
  }
  const bytes = Buffer.concat(parts)
  return { bytes, json: parseJson(bytes.toString('utf8')) }
}

export const httpRefusal = (grant: Approval['grant'], result: Extract<MatchResult, { ok: false }>) => ({
  error: 'denied',
  held: grant,
  failed: result.failed,
  need: result.need,
  hint: result.hint,
})

export const strippedHeaders = (connection = '') =>
  [
    ...connection
      .toLowerCase()
      .split(',')
      .map((name) => name.trim()),
    'connection',
    'proxy-connection',
    'proxy-authenticate',
    'proxy-authorization',
    'keep-alive',
    'upgrade',
    'te',
    'trailer',
    'trailers',
    'x-http-method-override',
    'x-http-method',
    'x-method-override',
  ].filter(Boolean)
